use crate::project_manager::ProjectManager;
use crate::{local_server, project_operations, project_storage};
use image::{
    codecs::{png, webp},
    DynamicImage, GenericImageView, ImageDecoder, ImageEncoder, ImageFormat, ImageReader,
    RgbaImage,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Cursor, ErrorKind, Read, Write};
use std::path::Path;
use std::sync::Mutex;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;
use uuid::Uuid;

pub(crate) const MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_PIXELS: u64 = 64_000_000;
const MAX_DIMENSION: u32 = 16_384;
const MAX_FILES: usize = 200;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ImportStatus {
    New,
    Duplicate,
    Trashed,
}

#[derive(Debug, Serialize)]
pub struct ImportedImage {
    filename: String,
    width: u32,
    height: u32,
    status: ImportStatus,
}

#[derive(Debug, Serialize)]
pub struct ImportFailure {
    name: String,
    error: String,
}

#[derive(Debug, Default, Serialize)]
pub struct ImageImportResult {
    images: Vec<ImportedImage>,
    failures: Vec<ImportFailure>,
}

pub(crate) struct PreparedImage {
    pub(crate) bytes: Vec<u8>,
    pub(crate) extension: &'static str,
    width: u32,
    height: u32,
}

#[derive(Clone)]
struct CopiedArtwork {
    workspace_id: String,
    filename: String,
    width: u32,
    height: u32,
    pixels: [u8; 32],
    source: [u8; 32],
}

/// Serialize this application's clipboard operations and remember only a
/// possible source. Paste always reads the actual system clipboard first.
#[derive(Default)]
pub(crate) struct ArtworkClipboard(Mutex<Option<CopiedArtwork>>);

fn validate_dimensions(width: u32, height: u32) -> Result<(), String> {
    if width == 0
        || height == 0
        || width > MAX_DIMENSION
        || height > MAX_DIMENSION
        || u64::from(width) * u64::from(height) > MAX_PIXELS
    {
        return Err("IMAGE_IMPORT_DIMENSIONS".to_string());
    }
    Ok(())
}

fn encode_png(image: DynamicImage) -> Result<PreparedImage, String> {
    let (width, height) = image.dimensions();
    validate_dimensions(width, height)?;
    let mut output = Cursor::new(Vec::new());
    image
        .write_to(&mut output, ImageFormat::Png)
        .map_err(|_| "IMAGE_IMPORT_INVALID".to_string())?;
    let bytes = output.into_inner();
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("IMAGE_IMPORT_TOO_LARGE".to_string());
    }
    Ok(PreparedImage {
        bytes,
        extension: "png",
        width,
        height,
    })
}

pub(crate) fn prepare_image(bytes: Vec<u8>) -> Result<PreparedImage, String> {
    let (decoded, format) = decode_image(&bytes, None)?;
    let extension = match format {
        ImageFormat::Png => "png",
        ImageFormat::Jpeg => "jpg",
        ImageFormat::WebP => "webp",
        ImageFormat::Gif => "gif",
        ImageFormat::Bmp | ImageFormat::Tiff => "png",
        _ => return Err("IMAGE_IMPORT_UNSUPPORTED".to_string()),
    };
    let (width, height) = decoded.dimensions();

    // Keep browser-readable originals, including their color profiles and animation.
    // TIFF and BMP become PNG so the editor and exported publications can display them.
    if matches!(format, ImageFormat::Bmp | ImageFormat::Tiff) {
        return encode_png(decoded);
    }
    Ok(PreparedImage {
        bytes,
        extension,
        width,
        height,
    })
}

/// Check the raster type and dimensions without decoding its pixels. Used to
/// display existing browser-readable snapshots that already passed full import validation.
fn validate_browser_image_header(
    bytes: &[u8],
    expected_extension: &str,
) -> Result<(u32, u32), String> {
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("IMAGE_IMPORT_TOO_LARGE".into());
    }
    let expected_format = match expected_extension {
        "png" => ImageFormat::Png,
        "jpg" => ImageFormat::Jpeg,
        "webp" => ImageFormat::WebP,
        "gif" => ImageFormat::Gif,
        _ => return Err("IMAGE_IMPORT_UNSUPPORTED".into()),
    };
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| "IMAGE_IMPORT_INVALID")?;
    if reader.format() != Some(expected_format) {
        return Err("IMAGE_IMPORT_INVALID".into());
    }
    reader.limits(image_limits());
    let (width, height) = reader
        .into_dimensions()
        .map_err(|_| "IMAGE_IMPORT_INVALID")?;
    validate_dimensions(width, height)?;
    Ok((width, height))
}

/// Reuse original bytes that passed full image validation at snapshot creation.
/// The expected digest binds this fast path to that previously validated content.
pub(crate) fn prepare_verified_browser_image(
    bytes: Vec<u8>,
    extension: &'static str,
    expected_sha256: &str,
) -> Result<PreparedImage, String> {
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("IMAGE_IMPORT_TOO_LARGE".into());
    }
    if format!("{:x}", Sha256::digest(&bytes)) != expected_sha256 {
        return Err("IMAGE_IMPORT_HASH_MISMATCH".into());
    }
    let (width, height) = validate_browser_image_header(&bytes, extension)?;
    Ok(PreparedImage {
        bytes,
        extension,
        width,
        height,
    })
}

fn image_limits() -> image::Limits {
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_PIXELS * 4);
    limits
}

fn decode_image(
    bytes: &[u8],
    required_format: Option<ImageFormat>,
) -> Result<(DynamicImage, ImageFormat), String> {
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("IMAGE_IMPORT_TOO_LARGE".to_string());
    }
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| "IMAGE_IMPORT_INVALID".to_string())?;
    let format = reader
        .format()
        .ok_or_else(|| "IMAGE_IMPORT_UNSUPPORTED".to_string())?;
    if required_format.is_some_and(|required| required != format) {
        return Err("IMAGE_IMPORT_INVALID".to_string());
    }
    if !matches!(
        format,
        ImageFormat::Png
            | ImageFormat::Jpeg
            | ImageFormat::WebP
            | ImageFormat::Gif
            | ImageFormat::Bmp
            | ImageFormat::Tiff
    ) {
        return Err("IMAGE_IMPORT_UNSUPPORTED".to_string());
    }
    reader.limits(image_limits());
    let mut decoder = reader
        .into_decoder()
        .map_err(|_| "IMAGE_IMPORT_INVALID".to_string())?;
    let (width, height) = decoder.dimensions();
    validate_dimensions(width, height)?;
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut decoded =
        DynamicImage::from_decoder(decoder).map_err(|_| "IMAGE_IMPORT_INVALID".to_string())?;
    decoded.apply_orientation(orientation);
    Ok((decoded, format))
}

pub(crate) fn prepare_file(path: &Path) -> Result<PreparedImage, String> {
    let metadata = fs::metadata(path).map_err(|_| "IMAGE_IMPORT_READ_FAILED".to_string())?;
    if !metadata.is_file() {
        return Err("IMAGE_IMPORT_NOT_FILE".to_string());
    }
    if metadata.len() > MAX_FILE_BYTES {
        return Err("IMAGE_IMPORT_TOO_LARGE".to_string());
    }
    let file = File::open(path).map_err(|_| "IMAGE_IMPORT_READ_FAILED".to_string())?;
    prepare_image(read_bounded_file(file)?)
}

fn read_bounded_file(file: File) -> Result<Vec<u8>, String> {
    let metadata = file
        .metadata()
        .map_err(|_| "IMAGE_IMPORT_READ_FAILED".to_string())?;
    if !metadata.is_file() {
        return Err("IMAGE_IMPORT_NOT_FILE".to_string());
    }
    if metadata.len() > MAX_FILE_BYTES {
        return Err("IMAGE_IMPORT_TOO_LARGE".to_string());
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "IMAGE_IMPORT_READ_FAILED".to_string())?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("IMAGE_IMPORT_TOO_LARGE".to_string());
    }
    Ok(bytes)
}

fn validate_rgba(width: u32, height: u32, rgba: &[u8]) -> Result<(), String> {
    validate_dimensions(width, height)?;
    if rgba.len() as u64 != u64::from(width) * u64::from(height) * 4 {
        return Err("IMAGE_IMPORT_INVALID".to_string());
    }
    Ok(())
}

pub(crate) fn prepare_clipboard(
    width: u32,
    height: u32,
    rgba: &[u8],
) -> Result<PreparedImage, String> {
    validate_rgba(width, height, rgba)?;
    // Encode directly from the clipboard's RGBA buffer with the same PNG
    // defaults as image::DynamicImage::write_to; avoid another pixel copy.
    let mut bytes = Vec::new();
    png::PngEncoder::new(&mut bytes)
        .write_image(rgba, width, height, image::ExtendedColorType::Rgba8)
        .map_err(|_| "IMAGE_IMPORT_INVALID".to_string())?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("IMAGE_IMPORT_TOO_LARGE".to_string());
    }
    Ok(PreparedImage {
        bytes,
        extension: "png",
        width,
        height,
    })
}

pub(crate) fn persist_image(
    workspace: &Path,
    image: PreparedImage,
) -> Result<ImportedImage, String> {
    persist_prepared(workspace, image, false)
}

fn persist_prepared(
    workspace: &Path,
    image: PreparedImage,
    paste: bool,
) -> Result<ImportedImage, String> {
    let filename = format!("{:x}.{}", Sha256::digest(&image.bytes), image.extension);
    if paste
        && fs::symlink_metadata(workspace.join(&filename)).is_ok_and(|metadata| metadata.is_file())
    {
        // Ordinarily the content-addressed name is sufficient. For a paste,
        // also verify the actual existing file so a corrupt legacy asset
        // bearing that name cannot substitute different clipboard pixels.
        let file = local_server::open_project_artwork(workspace, &filename, false)
            .ok_or("IMAGE_IMPORT_WRITE_FAILED")?;
        let bytes = read_bounded_file(file).map_err(|_| "IMAGE_IMPORT_WRITE_FAILED".to_string())?;
        if bytes != image.bytes {
            return Err("IMAGE_IMPORT_WRITE_FAILED".to_string());
        }
    }
    persist_artwork(
        workspace,
        filename,
        image.width,
        image.height,
        &image.bytes,
        paste,
    )
}

fn persist_artwork(
    workspace: &Path,
    filename: String,
    width: u32,
    height: u32,
    bytes: &[u8],
    paste: bool,
) -> Result<ImportedImage, String> {
    let destination = workspace.join(&filename);
    let trash = workspace.join("trash");
    let physical_trash = fs::symlink_metadata(&trash).is_ok_and(|metadata| metadata.is_dir())
        && fs::symlink_metadata(trash.join(&filename)).is_ok_and(|metadata| metadata.is_file());
    let status = if !paste && physical_trash {
        ImportStatus::Trashed
    } else {
        match fs::symlink_metadata(&destination) {
            Ok(metadata) if metadata.is_file() => ImportStatus::Duplicate,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let temporary = workspace.join(format!(".image-import-{}", Uuid::new_v4()));
                let written = (|| {
                    let mut file = fs::OpenOptions::new()
                        .create_new(true)
                        .write(true)
                        .open(&temporary)?;
                    file.write_all(bytes)?;
                    drop(file);
                    fs::rename(&temporary, &destination)
                })();
                if written.is_err() {
                    let _ = fs::remove_file(&temporary);
                    return Err("IMAGE_IMPORT_WRITE_FAILED".to_string());
                }
                // A clipboard paste can use bytes that also exist in the old
                // physical trash folder. Publish a root asset and leave trash
                // history intact for the caller's project-state update.
                ImportStatus::New
            }
            _ => return Err("IMAGE_IMPORT_WRITE_FAILED".to_string()),
        }
    };
    Ok(ImportedImage {
        filename,
        width,
        height,
        status,
    })
}

fn import_files(workspace: &Path, paths: Vec<String>) -> Result<ImageImportResult, String> {
    if paths.len() > MAX_FILES {
        return Err("IMAGE_IMPORT_TOO_MANY".to_string());
    }
    let mut result = ImageImportResult::default();
    for path in paths {
        let path = Path::new(&path);
        match prepare_file(path).and_then(|image| persist_image(workspace, image)) {
            Ok(image) => result.images.push(image),
            Err(error) => result.failures.push(ImportFailure {
                name: path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                error,
            }),
        }
    }
    Ok(result)
}

impl CopiedArtwork {
    fn from_source(
        workspace_id: String,
        filename: String,
        source: &[u8],
        format: ImageFormat,
        rgba: &RgbaImage,
    ) -> Option<Self> {
        // The system clipboard holds a still raster. Never recover an animated
        // or multipage file just because its first frame resembles that raster.
        let still = match format {
            ImageFormat::Jpeg => true,
            ImageFormat::Png => png::PngDecoder::with_limits(Cursor::new(source), image_limits())
                .and_then(|decoder| decoder.is_apng())
                .is_ok_and(|animated| !animated),
            ImageFormat::WebP => webp::WebPDecoder::new(Cursor::new(source))
                .is_ok_and(|decoder| !decoder.has_animation()),
            _ => false,
        };
        still.then(|| Self {
            workspace_id,
            filename,
            width: rgba.width(),
            height: rgba.height(),
            pixels: Sha256::digest(rgba.as_raw()).into(),
            source: Sha256::digest(source).into(),
        })
    }

    fn matches_clipboard(&self, workspace_id: &str, width: u32, height: u32, rgba: &[u8]) -> bool {
        self.workspace_id == workspace_id
            && self.width == width
            && self.height == height
            && self.pixels == <[u8; 32]>::from(Sha256::digest(rgba))
    }

    /// Called under the project operation lock, after verifying the actual
    /// clipboard raster. A replaced or missing original falls back to PNG.
    fn restore(&self, workspace: &Path) -> Result<Option<ImportedImage>, String> {
        let Some(file) = local_server::open_project_artwork(workspace, &self.filename, true) else {
            return Ok(None);
        };
        let Ok(bytes) = read_bounded_file(file) else {
            return Ok(None);
        };
        if self.source != <[u8; 32]>::from(Sha256::digest(&bytes)) {
            return Ok(None);
        }
        persist_artwork(
            workspace,
            self.filename.clone(),
            self.width,
            self.height,
            &bytes,
            true,
        )
        .map(Some)
    }
}

fn require_import_workspace(manager: &ProjectManager, workspace_id: &str) -> Result<(), String> {
    project_operations::require_workspace(manager, workspace_id)
        .map_err(|_| "IMAGE_IMPORT_PROJECT_CHANGED".to_string())
}

fn write_clipboard(
    app: &AppHandle,
    workspace_id: &str,
    rgba: RgbaImage,
    copied: Option<CopiedArtwork>,
) -> Result<(), String> {
    let state = app.state::<ArtworkClipboard>();
    let mut recent = state.0.lock().unwrap_or_else(|error| error.into_inner());
    let manager = app.state::<ProjectManager>();
    // Wait for other clipboard operations before checking the active book.
    // The project operation lock is never held while the OS clipboard runs.
    project_operations::require_workspace(&manager, workspace_id)?;
    let (width, height) = rgba.dimensions();
    let image = tauri::image::Image::new_owned(rgba.into_raw(), width, height);
    app.clipboard()
        .write_image(&image)
        .map_err(|_| "IMAGE_COPY_CLIPBOARD_FAILED".to_string())?;
    *recent = copied;
    project_operations::require_workspace(&manager, workspace_id)
}

#[tauri::command]
pub async fn copy_project_artwork_to_clipboard(
    app: AppHandle,
    workspace_id: String,
    filename: String,
    from_trash: Option<bool>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = project_storage::get_workspace_dir_for_active(&app, &workspace_id)?;
        let file =
            local_server::open_project_artwork(&workspace, &filename, from_trash.unwrap_or(false))
                .ok_or("IMAGE_IMPORT_READ_FAILED")?;
        let bytes = read_bounded_file(file)?;
        let (image, format) = decode_image(&bytes, None)?;
        let rgba = image.into_rgba8();
        let copied =
            CopiedArtwork::from_source(workspace_id.clone(), filename, &bytes, format, &rgba);
        write_clipboard(&app, &workspace_id, rgba, copied)
    })
    .await
    .map_err(|_| "IMAGE_COPY_FAILED".to_string())?
}

fn rendered_png_bytes(body: &InvokeBody) -> Result<&[u8], String> {
    let InvokeBody::Raw(bytes) = body else {
        return Err("IMAGE_IMPORT_INVALID".to_string());
    };
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("IMAGE_IMPORT_TOO_LARGE".to_string());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn copy_rendered_page_to_clipboard(
    app: AppHandle,
    request: Request<'_>,
) -> Result<(), String> {
    let workspace_id = request
        .headers()
        .get("x-storybook-workspace")
        .and_then(|value| value.to_str().ok())
        .ok_or("PROJECT_CHANGED")?
        .to_owned();
    project_operations::require_workspace(&app.state::<ProjectManager>(), &workspace_id)?;
    let bytes = rendered_png_bytes(request.body())?.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        let (image, _) = decode_image(&bytes, Some(ImageFormat::Png))?;
        write_clipboard(&app, &workspace_id, image.into_rgba8(), None)
    })
    .await
    .map_err(|_| "IMAGE_COPY_FAILED".to_string())?
}

async fn in_workspace<F>(
    app: AppHandle,
    workspace_id: String,
    import: F,
) -> Result<ImageImportResult, String>
where
    F: FnOnce(&AppHandle, &Path) -> Result<ImageImportResult, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<ProjectManager>();
        let _guard = manager
            .operation_lock
            .lock()
            .map_err(|_| "PROJECT_LOCK_POISONED")?;
        require_import_workspace(&manager, &workspace_id)?;
        let workspace = project_storage::get_workspace_dir(&app, &workspace_id)?;
        import(&app, &workspace)
    })
    .await
    .map_err(|_| "IMAGE_IMPORT_FAILED".to_string())?
}

#[tauri::command]
pub async fn import_local_images(
    app: AppHandle,
    workspace_id: String,
    paths: Vec<String>,
) -> Result<ImageImportResult, String> {
    in_workspace(app, workspace_id, move |_, workspace| {
        import_files(workspace, paths)
    })
    .await
}

#[tauri::command]
pub async fn import_clipboard_image(
    app: AppHandle,
    workspace_id: String,
) -> Result<ImageImportResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<ProjectManager>();
        require_import_workspace(&manager, &workspace_id)?;
        let workspace = project_storage::get_workspace_dir(&app, &workspace_id)?;
        let (image, copied) = {
            let state = app.state::<ArtworkClipboard>();
            let recent = state.0.lock().unwrap_or_else(|error| error.into_inner());
            require_import_workspace(&manager, &workspace_id)?;
            let image = app
                .clipboard()
                .read_image()
                .map_err(|_| "IMAGE_IMPORT_CLIPBOARD_EMPTY")?;
            (image, recent.clone())
        };
        require_import_workspace(&manager, &workspace_id)?;
        validate_rgba(image.width(), image.height(), image.rgba())?;

        if let Some(copied) = copied.filter(|source| {
            source.matches_clipboard(&workspace_id, image.width(), image.height(), image.rgba())
        }) {
            let _guard = manager
                .operation_lock
                .lock()
                .map_err(|_| "PROJECT_LOCK_POISONED")?;
            require_import_workspace(&manager, &workspace_id)?;
            if let Some(image) = copied.restore(&workspace)? {
                return Ok(ImageImportResult {
                    images: vec![image],
                    failures: vec![],
                });
            }
        }

        // PNG encoding can be slow for large screenshots. Finish it before
        // taking the lock, then re-check the workspace for the atomic write.
        let prepared = prepare_clipboard(image.width(), image.height(), image.rgba())?;
        let _guard = manager
            .operation_lock
            .lock()
            .map_err(|_| "PROJECT_LOCK_POISONED")?;
        require_import_workspace(&manager, &workspace_id)?;
        Ok(ImageImportResult {
            images: vec![persist_prepared(&workspace, prepared, true)?],
            failures: vec![],
        })
    })
    .await
    .map_err(|_| "IMAGE_IMPORT_FAILED".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Workspace(std::path::PathBuf);
    impl Workspace {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("storybook-import-{}", Uuid::new_v4()));
            fs::create_dir_all(path.join("trash")).unwrap();
            Self(path)
        }
    }
    impl Drop for Workspace {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn png(color: u8) -> Vec<u8> {
        prepare_clipboard(2, 1, &[color, 0, 10, 255, 10, color, 30, 128])
            .unwrap()
            .bytes
    }

    #[test]
    fn batch_keeps_order_and_originals_while_reporting_individual_failures() {
        let source = Workspace::new();
        let destination = Workspace::new();
        let first = source.0.join("封面.JPEG");
        let second = source.0.join("第 2 页.png");
        let invalid = source.0.join("broken.png");
        fs::write(&first, png(1)).unwrap();
        fs::write(&second, png(2)).unwrap();
        fs::write(&invalid, b"not an image").unwrap();
        let result = import_files(
            &destination.0,
            [&second, &invalid, &first, &source.0]
                .map(|path| path.to_string_lossy().into_owned())
                .to_vec(),
        )
        .unwrap();
        assert_eq!(result.images.len(), 2);
        assert_eq!(result.failures.len(), 2);
        assert_eq!(result.failures[0].name, "broken.png");
        assert_eq!(result.failures[1].error, "IMAGE_IMPORT_NOT_FILE");
        for (imported, original) in result.images.iter().zip([&second, &first]) {
            assert!(imported.filename.ends_with(".png"));
            assert_eq!(
                fs::read(destination.0.join(&imported.filename)).unwrap(),
                fs::read(original).unwrap()
            );
        }
    }

    #[test]
    fn repeated_imports_and_trash_do_not_overwrite_or_duplicate_assets() {
        let workspace = Workspace::new();
        let first = persist_image(&workspace.0, prepare_image(png(1)).unwrap()).unwrap();
        assert_eq!(first.status, ImportStatus::New);
        let second = persist_image(&workspace.0, prepare_image(png(1)).unwrap()).unwrap();
        assert_eq!(first.filename, second.filename);
        assert_eq!(second.status, ImportStatus::Duplicate);
        fs::rename(
            workspace.0.join(&first.filename),
            workspace.0.join("trash").join(&first.filename),
        )
        .unwrap();
        let third = persist_image(&workspace.0, prepare_image(png(1)).unwrap()).unwrap();
        assert_eq!(third.status, ImportStatus::Trashed);
        assert!(!workspace.0.join(&first.filename).exists());
    }

    #[test]
    fn clipboard_alpha_and_tiff_are_readable_pngs() {
        let prepared = prepare_clipboard(2, 1, &[5, 10, 20, 0, 30, 40, 50, 128]).unwrap();
        let decoded = image::load_from_memory(&prepared.bytes).unwrap();
        assert_eq!(
            decoded.to_rgba8().as_raw(),
            &[5, 10, 20, 0, 30, 40, 50, 128]
        );
        assert_eq!(
            prepared.bytes,
            encode_png(decoded.clone()).unwrap().bytes,
            "Direct clipboard encoding preserves existing PNG-based asset identities"
        );
        let mut tiff = Cursor::new(Vec::new());
        decoded.write_to(&mut tiff, ImageFormat::Tiff).unwrap();
        let imported = prepare_image(tiff.into_inner()).unwrap();
        assert_eq!(
            image::guess_format(&imported.bytes).unwrap(),
            ImageFormat::Png
        );
        assert_eq!(
            image::load_from_memory(&imported.bytes).unwrap().to_rgba8(),
            decoded.to_rgba8()
        );
    }

    #[test]
    fn original_clipboard_raster_preserves_alpha_and_exif_orientation() {
        let bytes = png(7);
        let (image, format) = decode_image(&bytes, None).unwrap();
        assert_eq!(format, ImageFormat::Png);
        assert_eq!(image.to_rgba8().into_raw(), [7, 0, 10, 255, 10, 7, 30, 128]);

        let pixels = [
            255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0, 0, 0, 0, 255, 0, 255,
        ];
        let mut upright = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut upright, 95)
            .write_image(&pixels, 3, 2, image::ExtendedColorType::Rgb8)
            .unwrap();
        let mut oriented = Vec::new();
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut oriented, 95);
        // Little-endian TIFF IFD containing the EXIF orientation tag (rotate 90 CW).
        encoder
            .set_exif_metadata(vec![
                b'I', b'I', 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0,
                0, 0, 0,
            ])
            .unwrap();
        encoder
            .write_image(&pixels, 3, 2, image::ExtendedColorType::Rgb8)
            .unwrap();
        let (plain, _) = decode_image(&upright, None).unwrap();
        let (rotated, _) = decode_image(&oriented, None).unwrap();
        assert_eq!(rotated.dimensions(), (2, 3));
        assert_eq!(
            rotated.into_rgba8(),
            image::imageops::rotate90(&plain.into_rgba8())
        );
    }

    #[test]
    fn rendered_clipboard_only_accepts_bounded_raw_png() {
        let invalid_body = InvokeBody::Json(serde_json::json!([1, 2, 3]));
        assert_eq!(
            rendered_png_bytes(&invalid_body).unwrap_err(),
            "IMAGE_IMPORT_INVALID"
        );
        let body = InvokeBody::Raw(png(9));
        let (image, _) =
            decode_image(rendered_png_bytes(&body).unwrap(), Some(ImageFormat::Png)).unwrap();
        assert_eq!(image.dimensions(), (2, 1));
        let oversized_body = InvokeBody::Raw(vec![0; MAX_FILE_BYTES as usize + 1]);
        assert_eq!(
            rendered_png_bytes(&oversized_body).unwrap_err(),
            "IMAGE_IMPORT_TOO_LARGE"
        );
        let mut gif = Cursor::new(Vec::new());
        image.write_to(&mut gif, ImageFormat::Gif).unwrap();
        assert_eq!(
            decode_image(&gif.into_inner(), Some(ImageFormat::Png)).unwrap_err(),
            "IMAGE_IMPORT_INVALID"
        );
    }

    #[test]
    fn clipboard_restore_reuses_only_exact_workspace_pixels_and_unchanged_source() {
        let workspace = Workspace::new();
        let filename = "older-name.png";
        let original = png(12);
        fs::write(workspace.0.join(filename), &original).unwrap();
        let (decoded, format) = decode_image(&original, None).unwrap();
        let rgba = decoded.into_rgba8();
        let copied =
            CopiedArtwork::from_source("book-a".into(), filename.into(), &original, format, &rgba)
                .unwrap();
        assert!(copied.matches_clipboard("book-a", 2, 1, rgba.as_raw()));
        assert!(!copied.matches_clipboard("book-b", 2, 1, rgba.as_raw()));
        assert!(!copied.matches_clipboard("book-a", 1, 2, rgba.as_raw()));
        let mut external = rgba.as_raw().clone();
        external[7] = 255;
        assert!(!copied.matches_clipboard("book-a", 2, 1, &external));

        let retained = copied.restore(&workspace.0).unwrap().unwrap();
        assert_eq!(retained.filename, filename);
        assert_eq!(retained.status, ImportStatus::Duplicate);

        fs::rename(
            workspace.0.join(filename),
            workspace.0.join("trash").join(filename),
        )
        .unwrap();
        let mut state = crate::project_model::ProjectState::default();
        state.trashed_images.push(filename.into());
        project_storage::save_state(&workspace.0, &state).unwrap();
        let restored = copied.restore(&workspace.0).unwrap().unwrap();
        assert_eq!(restored.filename, filename);
        assert_eq!(restored.status, ImportStatus::New);
        assert_eq!(fs::read(workspace.0.join(filename)).unwrap(), original);
        assert_eq!(
            fs::read(workspace.0.join("trash").join(filename)).unwrap(),
            original
        );

        fs::write(workspace.0.join(filename), png(99)).unwrap();
        assert!(copied.restore(&workspace.0).unwrap().is_none());
        assert!(CopiedArtwork::from_source(
            "book-a".into(),
            "animated.gif".into(),
            &original,
            ImageFormat::Gif,
            &rgba
        )
        .is_none());
    }

    #[test]
    fn clipboard_png_can_recover_a_physical_trash_collision_without_changing_bulk_import() {
        let workspace = Workspace::new();
        let original = png(20);
        let first = persist_image(&workspace.0, prepare_image(original.clone()).unwrap()).unwrap();
        let trash = workspace.0.join("trash").join(&first.filename);
        fs::rename(workspace.0.join(&first.filename), &trash).unwrap();
        let decoded = image::load_from_memory(&original).unwrap().into_rgba8();
        let prepared = || prepare_clipboard(2, 1, decoded.as_raw()).unwrap();
        assert_eq!(
            persist_image(&workspace.0, prepared()).unwrap().status,
            ImportStatus::Trashed
        );
        let pasted = persist_prepared(&workspace.0, prepared(), true).unwrap();
        assert_eq!(pasted.status, ImportStatus::New);
        assert_eq!(pasted.filename, first.filename);
        assert_eq!(
            fs::read(workspace.0.join(&pasted.filename)).unwrap(),
            original
        );
        assert_eq!(fs::read(&trash).unwrap(), original);
        assert_eq!(
            persist_prepared(&workspace.0, prepared(), true)
                .unwrap()
                .status,
            ImportStatus::Duplicate
        );
        fs::write(workspace.0.join(&pasted.filename), png(21)).unwrap();
        assert_eq!(
            persist_prepared(&workspace.0, prepared(), true).unwrap_err(),
            "IMAGE_IMPORT_WRITE_FAILED"
        );
    }

    #[test]
    fn clipboard_workspace_check_rejects_a_switch_before_persistence() {
        let manager = ProjectManager::default();
        manager.active_workspace.send_replace(Some("book-a".into()));
        require_import_workspace(&manager, "book-a").unwrap();
        manager.active_workspace.send_replace(Some("book-b".into()));
        assert_eq!(
            require_import_workspace(&manager, "book-a").unwrap_err(),
            "IMAGE_IMPORT_PROJECT_CHANGED"
        );
        assert!(require_import_workspace(&manager, "book-b").is_ok());
    }

    #[test]
    fn rejects_corrupt_oversized_and_unbounded_inputs_before_publishing() {
        assert!(prepare_image(vec![]).is_err());
        let mut truncated = png(1);
        truncated.truncate(30);
        assert!(prepare_image(truncated).is_err());
        assert!(prepare_clipboard(2, 1, &[0; 4]).is_err());
        assert!(validate_dimensions(MAX_DIMENSION + 1, 1).is_err());
        assert!(validate_dimensions(MAX_DIMENSION, MAX_DIMENSION).is_err());
        let workspace = Workspace::new();
        let oversized = workspace.0.join("large.png");
        File::create(&oversized)
            .unwrap()
            .set_len(MAX_FILE_BYTES + 1)
            .unwrap();
        assert_eq!(
            prepare_file(&oversized).err().unwrap(),
            "IMAGE_IMPORT_TOO_LARGE"
        );
        assert!(import_files(&workspace.0, vec![String::new(); MAX_FILES + 1]).is_err());
    }

    #[test]
    fn previously_validated_browser_images_reuse_bytes_only_with_matching_hash_and_header() {
        let sample = image::RgbImage::from_pixel(4, 3, image::Rgb([40, 80, 120]));
        for (format, extension) in [
            (ImageFormat::Png, "png"),
            (ImageFormat::Jpeg, "jpg"),
            (ImageFormat::WebP, "webp"),
            (ImageFormat::Gif, "gif"),
        ] {
            let mut encoded = Cursor::new(Vec::new());
            sample.write_to(&mut encoded, format).unwrap();
            let bytes = prepare_image(encoded.into_inner()).unwrap().bytes;
            let sha256 = format!("{:x}", Sha256::digest(&bytes));
            let prepared =
                prepare_verified_browser_image(bytes.clone(), extension, &sha256).unwrap();
            assert_eq!(prepared.bytes, bytes);
            assert_eq!(prepared.extension, extension);
            assert_eq!((prepared.width, prepared.height), (4, 3));
            assert_eq!(
                prepare_verified_browser_image(bytes.clone(), extension, &"0".repeat(64))
                    .err()
                    .unwrap(),
                "IMAGE_IMPORT_HASH_MISMATCH"
            );
            let other_extension = if extension == "png" { "jpg" } else { "png" };
            assert!(prepare_verified_browser_image(bytes, other_extension, &sha256).is_err());
        }
        let mut gif = Cursor::new(Vec::new());
        sample.write_to(&mut gif, ImageFormat::Gif).unwrap();
        let mut oversized = gif.into_inner();
        // The GIF logical-screen dimensions are encoded directly in its header.
        oversized[6..8].copy_from_slice(&((MAX_DIMENSION + 1) as u16).to_le_bytes());
        let sha256 = format!("{:x}", Sha256::digest(&oversized));
        assert!(prepare_verified_browser_image(oversized, "gif", &sha256).is_err());
    }

    #[test]
    fn imported_assets_survive_source_removal_and_project_archive_round_trip() {
        let source = Workspace::new();
        let workspace = Workspace::new();
        let reopened = Workspace::new();
        let input = source.0.join("page.png");
        let pixels = png(5);
        fs::write(&input, &pixels).unwrap();
        let result =
            import_files(&workspace.0, vec![input.to_string_lossy().into_owned()]).unwrap();
        let filename = result.images[0].filename.clone();
        fs::remove_file(input).unwrap();
        let state = crate::project_model::ProjectState {
            visible_images: vec![filename.clone()],
            ..Default::default()
        };
        project_storage::save_state(&workspace.0, &state).unwrap();
        let archive = source.0.join("book.scproj");
        crate::project_archive::write(&workspace.0, archive.to_str().unwrap(), None, |_, _| {})
            .unwrap();
        crate::project_archive::extract(archive.to_str().unwrap(), &reopened.0).unwrap();
        assert_eq!(
            project_storage::load_state(&reopened.0)
                .unwrap()
                .visible_images,
            vec![filename.clone()]
        );
        assert_eq!(fs::read(reopened.0.join(filename)).unwrap(), pixels);
    }
}
