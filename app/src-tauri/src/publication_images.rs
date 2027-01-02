//! Streams rendered pages to a private staging area and only publishes a
//! complete image, archive, or folder at the selected destination.
use crate::{project_manager::ProjectManager, project_operations};
use image::ImageFormat;
use serde::Deserialize;
use std::{
    fs::{self, File},
    io::{self, Write},
    path::{Component, Path, PathBuf},
    sync::Mutex,
};
use tauri::{
    ipc::{InvokeBody, Request},
    AppHandle, Manager, Resource, ResourceId, Webview,
};
use tauri_plugin_fs::FsExt;
use tempfile::{Builder, NamedTempFile, TempDir};
use zip::{write::SimpleFileOptions, ZipWriter};

const MAX_IMAGE: usize = 64 * 1024 * 1024;
const MAX_EXPORT: u64 = 2 * 1024 * 1024 * 1024 - 8 * 1024 * 1024;
const INVALID: &str = "PUBLICATION_IMAGE_EXPORT_INVALID";
const CONFLICT: &str = "PUBLICATION_IMAGE_EXPORT_CONFLICT";
const TOO_LARGE: &str = "PUBLICATION_IMAGE_EXPORT_TOO_LARGE";

fn file_error(error: io::Error) -> String {
    if error.kind() == io::ErrorKind::AlreadyExists {
        return CONFLICT.into();
    }
    write_error(error)
}

fn write_error(error: impl std::fmt::Display) -> String {
    format!("PUBLICATION_IMAGE_EXPORT_WRITE_FAILED|{error}")
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Format {
    Png,
    Jpeg,
    Webp,
}

impl Format {
    fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpg",
            Self::Webp => "webp",
        }
    }

    fn matches(self, bytes: &[u8]) -> bool {
        let format = match self {
            Self::Png => ImageFormat::Png,
            Self::Jpeg => ImageFormat::Jpeg,
            Self::Webp => ImageFormat::WebP,
        };
        image::guess_format(bytes).ok() == Some(format)
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum Destination {
    Image { path: PathBuf },
    Zip { path: PathBuf },
    Folder { parent: PathBuf, name: String },
}

enum Stage {
    Image(NamedTempFile),
    Zip {
        writer: Box<ZipWriter<File>>,
        file: NamedTempFile,
    },
    Folder(TempDir),
}

#[derive(PartialEq, Eq)]
struct FileState {
    modified: Option<std::time::SystemTime>,
    length: u64,
    #[cfg(unix)]
    inode: u64,
    #[cfg(unix)]
    device: u64,
}

fn file_state(path: &Path) -> Result<Option<FileState>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {
            #[cfg(unix)]
            use std::os::unix::fs::MetadataExt;
            Ok(Some(FileState {
                modified: meta.modified().ok(),
                length: meta.len(),
                #[cfg(unix)]
                inode: meta.ino(),
                #[cfg(unix)]
                device: meta.dev(),
            }))
        }
        Ok(_) => Err(CONFLICT.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(file_error(error)),
    }
}

struct PendingExport {
    workspace_id: String,
    target: PathBuf,
    original: Option<FileState>,
    format: Format,
    pages: Vec<u32>,
    next: usize,
    bytes: u64,
    stage: Option<Stage>,
}

struct ImageExport(Mutex<PendingExport>);
impl Resource for ImageExport {}

fn directory_target(parent: &Path, name: &str) -> Result<PathBuf, String> {
    // Name a new child of the selected directory, including on Windows.
    if name.is_empty()
        || name.trim() != name
        || name.ends_with('.')
        || name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
        || !matches!(
            Path::new(name).components().collect::<Vec<_>>().as_slice(),
            [Component::Normal(_)]
        )
    {
        return Err(INVALID.into());
    }
    Ok(parent.canonicalize().map_err(file_error)?.join(name))
}

impl PendingExport {
    fn new(
        workspace_id: String,
        destination: Destination,
        format: Format,
        pages: Vec<u32>,
    ) -> Result<Self, String> {
        if pages.is_empty()
            || pages.len() > 10_000
            || pages[0] == 0
            || pages.last().is_some_and(|page| *page > 10_000)
            || pages.windows(2).any(|pair| pair[0] >= pair[1])
        {
            return Err(INVALID.into());
        }

        let mut temp = Builder::new();
        temp.prefix(".storybook-image-export-");
        let (target, original, stage) = match destination {
            Destination::Image { path } => {
                if pages.len() != 1 {
                    return Err(INVALID.into());
                }
                let (target, original, file) = stage_file(&path, format.extension(), &temp)?;
                (target, original, Stage::Image(file))
            }
            Destination::Zip { path } => {
                let (target, original, file) = stage_file(&path, "zip", &temp)?;
                let writer = Box::new(ZipWriter::new(file.reopen().map_err(file_error)?));
                (target, original, Stage::Zip { writer, file })
            }
            Destination::Folder { parent, name } => {
                let target = directory_target(&parent, &name)?;
                if file_state(&target)?.is_some() {
                    return Err(CONFLICT.into());
                }
                let directory = temp
                    .tempdir_in(target.parent().ok_or(INVALID)?)
                    .map_err(file_error)?;
                (target, None, Stage::Folder(directory))
            }
        };
        Ok(Self {
            workspace_id,
            target,
            original,
            format,
            pages,
            next: 0,
            bytes: 0,
            stage: Some(stage),
        })
    }

    fn append(&mut self, page: u32, bytes: &[u8]) -> Result<(), String> {
        if self.pages.get(self.next) != Some(&page) || !self.format.matches(bytes) {
            return Err(INVALID.into());
        }
        if bytes.len() > MAX_IMAGE || self.bytes + bytes.len() as u64 > MAX_EXPORT {
            return Err(TOO_LARGE.into());
        }
        let name = format!("page-{page:04}.{}", self.format.extension());
        let result = match self.stage.as_mut().ok_or(INVALID)? {
            Stage::Image(file) => file.write_all(bytes).map_err(file_error),
            Stage::Zip { writer, .. } => writer
                .start_file(
                    name,
                    SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored),
                )
                .map_err(write_error)
                .and_then(|()| writer.write_all(bytes).map_err(file_error)),
            Stage::Folder(directory) => (|| {
                let mut file = File::create_new(directory.path().join(name)).map_err(file_error)?;
                file.write_all(bytes).map_err(file_error)?;
                file.sync_all().map_err(file_error)
            })(),
        };
        if result.is_err() {
            // A failed append may have written only part of a page. This
            // staging area cannot subsequently be committed or retried.
            self.stage.take();
        }
        result?;
        self.next += 1;
        self.bytes += bytes.len() as u64;
        Ok(())
    }

    fn publish(&mut self) -> Result<PathBuf, String> {
        if self.next != self.pages.len() {
            return Err(INVALID.into());
        }
        let file = match self.stage.take().ok_or(INVALID)? {
            Stage::Image(file) => file,
            Stage::Zip { writer, file } => {
                writer
                    .finish()
                    .map_err(write_error)?
                    .sync_all()
                    .map_err(file_error)?;
                file
            }
            Stage::Folder(directory) => {
                rename_new_directory(directory.path(), &self.target).map_err(file_error)?;
                return Ok(self.target.clone());
            }
        };
        file.as_file().sync_all().map_err(file_error)?;
        let now = file_state(&self.target)?;
        if self.original != now {
            return Err(CONFLICT.into());
        }
        if now.is_some() {
            file.persist(&self.target)
        } else {
            file.persist_noclobber(&self.target)
        }
        .map_err(|error| file_error(error.error))?;
        Ok(self.target.clone())
    }
}

fn stage_file(
    path: &Path,
    extension: &str,
    temp: &Builder<'_, '_>,
) -> Result<(PathBuf, Option<FileState>, NamedTempFile), String> {
    let add_extension =
        path.extension().is_none() || path.extension().is_some_and(|ext| ext.is_empty());
    if !add_extension {
        let ext = path
            .extension()
            .and_then(|ext| ext.to_str())
            .ok_or(INVALID)?;
        if !ext.eq_ignore_ascii_case(extension)
            && !(extension == "jpg" && ext.eq_ignore_ascii_case("jpeg"))
        {
            return Err(INVALID.into());
        }
    }
    let path = if add_extension {
        path.with_extension(extension)
    } else {
        path.to_owned()
    };
    let parent = path
        .parent()
        .ok_or(INVALID)?
        .canonicalize()
        .map_err(file_error)?;
    let target = parent.join(path.file_name().ok_or(INVALID)?);
    // A dialog grant for a filename without an extension does not grant
    // replacement of a different, existing filename with an extension.
    let original = file_state(&target)?;
    if add_extension && original.is_some() {
        return Err(CONFLICT.into());
    }
    let file = temp.tempfile_in(parent).map_err(file_error)?;
    Ok((target, original, file))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn rename_new_directory(from: &Path, to: &Path) -> io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let from = CString::new(from.as_os_str().as_bytes())?;
    let to = CString::new(to.as_os_str().as_bytes())?;
    // The two C strings are NUL-terminated and live through this call. The
    // no-replacement flag also protects directories created during rendering.
    #[cfg(target_os = "macos")]
    let result = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) };
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "windows")]
fn rename_new_directory(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileW;
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>()
    };
    let (from, to) = (wide(from), wide(to));
    // MoveFileW does not replace an existing destination.
    let result = unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) };
    if result != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn rename_new_directory(_from: &Path, _to: &Path) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

#[tauri::command]
pub(crate) async fn begin_publication_images(
    app: AppHandle,
    webview: Webview,
    workspace_id: String,
    destination: Destination,
    format: Format,
    pages: Vec<u32>,
) -> Result<ResourceId, String> {
    project_operations::require_workspace(&app.state::<ProjectManager>(), &workspace_id)?;
    let granted_path = match &destination {
        Destination::Image { path } | Destination::Zip { path } => path,
        Destination::Folder { parent, .. } => parent,
    };
    if !app.fs_scope().is_allowed(granted_path) {
        return Err(INVALID.into());
    }
    let pending = tauri::async_runtime::spawn_blocking(move || {
        PendingExport::new(workspace_id, destination, format, pages)
    })
    .await
    .map_err(write_error)??;
    project_operations::require_workspace(&app.state::<ProjectManager>(), &pending.workspace_id)?;
    Ok(webview
        .resources_table()
        .add(ImageExport(Mutex::new(pending))))
}

#[tauri::command]
pub(crate) async fn append_publication_image(
    app: AppHandle,
    webview: Webview,
    request: Request<'_>,
) -> Result<(), String> {
    let number = |header| {
        request
            .headers()
            .get(header)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u32>().ok())
            .ok_or(INVALID)
    };
    let resource = number("x-storybook-export")?;
    let page = number("x-storybook-page")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(INVALID.into());
    };
    if bytes.len() > MAX_IMAGE {
        return Err(TOO_LARGE.into());
    }
    let bytes = bytes.to_vec();
    let export = webview
        .resources_table()
        .get::<ImageExport>(resource)
        .map_err(|_| INVALID)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut pending = export.0.lock().map_err(write_error)?;
        project_operations::require_workspace(
            &app.state::<ProjectManager>(),
            &pending.workspace_id,
        )?;
        pending.append(page, &bytes)
    })
    .await
    .map_err(write_error)?
}

#[tauri::command]
pub(crate) async fn finish_publication_images(
    app: AppHandle,
    webview: Webview,
    resource: ResourceId,
) -> Result<PathBuf, String> {
    let export = webview
        .resources_table()
        .take::<ImageExport>(resource)
        .map_err(|_| INVALID)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut pending = export.0.lock().map_err(write_error)?;
        project_operations::require_workspace(
            &app.state::<ProjectManager>(),
            &pending.workspace_id,
        )?;
        pending.publish()
    })
    .await
    .map_err(write_error)?
}

#[tauri::command]
pub(crate) async fn abort_publication_images(webview: Webview, resource: ResourceId) {
    let export = webview.resources_table().take::<ImageExport>(resource).ok();
    let _ = tauri::async_runtime::spawn_blocking(move || drop(export)).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Read};

    fn png() -> Vec<u8> {
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2, 2)
            .write_to(&mut bytes, ImageFormat::Png)
            .unwrap();
        bytes.into_inner()
    }

    #[test]
    fn missing_or_invalid_page_never_publishes_a_partial_zip() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("pages.zip");
        let mut export = PendingExport::new(
            "book".into(),
            Destination::Zip {
                path: target.clone(),
            },
            Format::Png,
            vec![2, 9],
        )
        .unwrap();
        export.append(2, &png()).unwrap();
        assert!(export.append(9, b"invalid").is_err());
        assert!(export.publish().is_err());
        assert!(!target.exists());
        drop(export);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn zip_uses_stable_page_numbers_and_does_not_replace_a_late_file() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("pages.zip");
        let mut export = PendingExport::new(
            "book".into(),
            Destination::Zip {
                path: target.clone(),
            },
            Format::Png,
            vec![2, 9],
        )
        .unwrap();
        for page in [2, 9] {
            export.append(page, &png()).unwrap();
        }
        export.publish().unwrap();
        let mut zip = zip::ZipArchive::new(File::open(&target).unwrap()).unwrap();
        assert_eq!(
            zip.file_names().collect::<Vec<_>>(),
            ["page-0002.png", "page-0009.png"]
        );
        let mut bytes = Vec::new();
        zip.by_index(0).unwrap().read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, png());

        let target = dir.path().join("page.png");
        let mut export = PendingExport::new(
            "book".into(),
            Destination::Image {
                path: target.clone(),
            },
            Format::Png,
            vec![1],
        )
        .unwrap();
        export.append(1, &png()).unwrap();
        fs::write(&target, b"another process").unwrap();
        assert_eq!(export.publish().unwrap_err(), CONFLICT);
        assert_eq!(fs::read(&target).unwrap(), b"another process");
    }

    #[test]
    fn folder_commits_whole_set_and_preserves_collisions() {
        let dir = tempfile::tempdir().unwrap();
        let destination = || Destination::Folder {
            parent: dir.path().to_owned(),
            name: "Pages".into(),
        };
        let target = dir.path().join("Pages");
        let mut export =
            PendingExport::new("book".into(), destination(), Format::Png, vec![4]).unwrap();
        export.append(4, &png()).unwrap();
        export.publish().unwrap();
        assert_eq!(fs::read(target.join("page-0004.png")).unwrap(), png());
        assert!(PendingExport::new("book".into(), destination(), Format::Png, vec![1]).is_err());
        assert!(directory_target(dir.path(), "../outside").is_err());
        assert!(directory_target(dir.path(), "nested\\outside").is_err());
    }
}
