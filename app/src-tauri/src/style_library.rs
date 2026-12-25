//! Portable immutable style snapshots shared by all Storybook windows.
mod metadata;
mod package;

use crate::instance_lock::{ensure_private_directory, lock_file, InstanceFileLock};
use crate::local_image_import::{prepare_verified_browser_image, PreparedImage, MAX_FILE_BYTES};
use crate::project_manager::ProjectManager;
use crate::project_model::ProjectState;
use crate::project_operations;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use package::{Manifest, Package, MANIFEST_FILE, PROMPT_FILE};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, Write};
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const MAX_NAME_UNITS: usize = 120;
const MAX_PROMPT_UNITS: usize = 8_000;
const MAX_PROMPT_BYTES: u64 = MAX_PROMPT_UNITS as u64 * 3 + 3;
const MAX_METADATA_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PACKAGE_BYTES: u64 = 384 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = MAX_PACKAGE_BYTES + 2 * 1024 * 1024;
const MAX_ASSET_BYTES: usize = 7_500_000;
const LIBRARY_DIRECTORY: &str = "style-library";
const PROFILE_INVALID: &str = "STYLE_PROFILE_INVALID";
const STORAGE_FAILED: &str = "STYLE_PROFILE_STORAGE_FAILED";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleProfileSummary {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) reference_count: usize,
    pub(crate) preview_available: bool,
    pub(crate) status: String,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
    pub(crate) revision: u32,
    pub(crate) prompt_sha256: String,
    pub(crate) generation_reference_filenames: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleProfileDetail {
    #[serde(flatten)]
    summary: StyleProfileSummary,
    prompt: String,
    references: [(); 0],
    generator: Option<Value>,
    validation: Option<Value>,
}

/// A library profile holds a reusable prompt and an optional generated sample.
pub(crate) struct StyleProfileDraft {
    pub(crate) name: String,
    pub(crate) prompt: String,
    pub(crate) status: String,
    pub(crate) preview: Option<Vec<u8>>,
    pub(crate) generator: Option<Value>,
    pub(crate) validation: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleProfileSaveCurrentRequest {
    workspace_id: String,
    expected_last_modified: String,
    name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleProfileApplyRequest {
    pub(crate) workspace_id: String,
    pub(crate) expected_last_modified: String,
    pub(crate) profile_id: String,
}

struct Library {
    root: PathBuf,
    profiles: PathBuf,
    // All windows use a stable, OS-backed exclusive lease. A crash releases it;
    // unpublished staging directories and tombstones are invisible to readers.
    _lock: InstanceFileLock,
}

impl Library {
    fn open(root: PathBuf) -> Result<Self, String> {
        ensure_private_directory(&root).map_err(|_| STORAGE_FAILED)?;
        let lock =
            lock_file(&root.join(".library.lock")).map_err(|_| "STYLE_LIBRARY_LOCK_FAILED")?;
        let profiles = root.join("profiles");
        ensure_private_directory(&profiles).map_err(|_| STORAGE_FAILED)?;
        recover_profiles(&profiles);
        Ok(Self {
            root: root.canonicalize().map_err(|_| STORAGE_FAILED)?,
            profiles,
            _lock: lock,
        })
    }

    fn for_app(app: &AppHandle) -> Result<Self, String> {
        let root = app
            .path()
            .app_local_data_dir()
            .map_err(|_| STORAGE_FAILED)?
            .join(LIBRARY_DIRECTORY);
        Self::open(root)
    }

    fn directory(&self, id: &str) -> Result<PathBuf, String> {
        if !package::valid_profile_id(id) {
            return Err("STYLE_PROFILE_ID_INVALID".into());
        }
        let path = self.profiles.join(id);
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.file_type().is_dir() => Ok(path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Err("STYLE_PROFILE_NOT_FOUND".into())
            }
            _ => Err(PROFILE_INVALID.into()),
        }
    }

    fn load(&self, id: &str) -> Result<LoadedProfile, String> {
        LoadedProfile::open(self.directory(id)?, id)
    }

    fn list(&self) -> Result<Vec<StyleProfileSummary>, String> {
        let mut profiles = Vec::new();
        for entry in fs::read_dir(&self.profiles).map_err(|_| STORAGE_FAILED)? {
            let entry = entry.map_err(|_| STORAGE_FAILED)?;
            let Ok(id) = entry.file_name().into_string() else {
                continue;
            };
            if !package::valid_profile_id(&id) {
                continue;
            }
            match self.load(&id).and_then(|profile| profile.summary()) {
                Ok(summary) => profiles.push(summary),
                Err(error) => log::warn!("Could not load a style profile: {error}"),
            }
        }
        profiles.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(profiles)
    }

    fn publish(&self, mut package: Package) -> Result<StyleProfileSummary, String> {
        // Imported UUIDs survive a portable round trip into another library.
        // A collision in this library gets a fresh UUID, preserving both snapshots.
        loop {
            match fs::symlink_metadata(self.profiles.join(&package.manifest.id)) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                Ok(_) => package.manifest.assign_distinct_id(),
                Err(_) => return Err(STORAGE_FAILED.into()),
            }
        }
        let summary = package.manifest.summary(package.prompt()?)?;
        let final_path = self.profiles.join(&summary.id);
        let staging = self.profiles.join(format!(".pending-{}", Uuid::new_v4()));
        create_private_directory(&staging)?;
        let result = (|| {
            write_new_file(&staging.join(PROMPT_FILE), &package.prompt_bytes)?;
            if let (Some(name), Some(bytes)) = (&package.manifest.preview, &package.preview_bytes) {
                write_new_file(&staging.join(name), bytes)?;
            }
            write_new_file(&staging.join(MANIFEST_FILE), &package.manifest.bytes()?)?;
            sync_directory(&staging);
            fs::rename(&staging, &final_path).map_err(|_| STORAGE_FAILED)?;
            sync_directory(&self.profiles);
            Ok(summary)
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&staging);
        }
        result
    }

    #[cfg(test)]
    fn import(&self, path: &Path) -> Result<StyleProfileSummary, String> {
        self.publish(read_import_package(path)?)
    }

    fn capture_export(&self, id: &str, path: &Path) -> Result<ExportSnapshot, String> {
        let destination = external_file_path(path)?;
        // The library is immutable except for its own publish/remove operations.
        if destination.starts_with(&self.root) {
            return Err("STYLE_PROFILE_EXPORT_PATH_INVALID".into());
        }
        let contents = match file_kind(&destination)? {
            FileKind::Markdown => {
                let profile = self.load(id)?;
                ExportContents::Markdown(profile.prompt)
            }
            FileKind::Profile => {
                let directory = self.directory(id)?;
                let manifest = package::read_current_manifest(&directory, id)?;
                let package = Package::capture_directory(&directory, manifest)?;
                ExportContents::Profile(package)
            }
        };
        Ok(ExportSnapshot {
            destination,
            contents,
        })
    }

    #[cfg(test)]
    fn export(&self, id: &str, path: &Path) -> Result<(), String> {
        self.capture_export(id, path)?.write()
    }

    fn remove(&self, id: &str) -> Result<(), String> {
        let directory = match self.directory(id) {
            Ok(path) => path,
            Err(error) if error == "STYLE_PROFILE_NOT_FOUND" => return Ok(()),
            Err(error) => return Err(error),
        };
        let tombstone = self.profiles.join(format!(".deleted-{}", Uuid::new_v4()));
        // Once the atomic rename is visible, no future operation can select the
        // removed ID. Existing book copies and in-flight snapshot reads are independent.
        fs::rename(directory, &tombstone).map_err(|_| STORAGE_FAILED)?;
        sync_directory(&self.profiles);
        if let Err(error) = fs::remove_dir_all(tombstone) {
            log::warn!(
                "Could not clean up a removed style profile: {}",
                error.kind()
            );
        }
        Ok(())
    }
}

fn recover_profiles(profiles: &Path) {
    // The caller holds the cross-process library lease. A matching directory
    // here can only be a previous unpublished write or a committed deletion.
    let Ok(entries) = fs::read_dir(profiles) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let interrupted = name
            .strip_prefix(".pending-")
            .or_else(|| name.strip_prefix(".deleted-"));
        if interrupted.is_some_and(package::valid_profile_id)
            && entry.file_type().is_ok_and(|kind| kind.is_dir())
        {
            let _ = fs::remove_dir_all(entry.path());
        } else if package::valid_profile_id(&name)
            && entry.file_type().is_ok_and(|kind| kind.is_dir())
        {
            if let Err(error) = package::migrate_directory(&entry.path(), &name) {
                log::warn!("Could not finish style profile migration: {error}");
            }
        }
    }
}

struct LoadedProfile {
    directory: PathBuf,
    manifest: Manifest,
    prompt: String,
}

impl LoadedProfile {
    fn open(directory: PathBuf, expected_id: &str) -> Result<Self, String> {
        let manifest = package::read_current_manifest(&directory, expected_id)?;
        let bytes = package::read_member(&directory, PROMPT_FILE, MAX_PROMPT_BYTES)?;
        let prompt = package::read_prompt(&bytes)?.to_owned();
        Ok(Self {
            directory,
            manifest,
            prompt,
        })
    }

    fn summary(&self) -> Result<StyleProfileSummary, String> {
        self.manifest.summary(&self.prompt)
    }

    fn detail(&self) -> Result<StyleProfileDetail, String> {
        Ok(StyleProfileDetail {
            summary: self.summary()?,
            prompt: self.prompt.clone(),
            references: [],
            generator: self.manifest.generator.clone(),
            validation: self.manifest.validation.clone(),
        })
    }

    fn capture_asset(&self, asset_id: &str) -> Result<CapturedImage, String> {
        if asset_id != "preview" {
            return Err("STYLE_PROFILE_ASSET_NOT_FOUND".into());
        }
        let path = self
            .manifest
            .preview
            .as_deref()
            .ok_or("STYLE_PROFILE_ASSET_NOT_FOUND")?;
        Ok(CapturedImage {
            bytes: package::read_member(&self.directory, path, MAX_FILE_BYTES)?,
            extension: package::image_extension(path).ok_or(PROFILE_INVALID)?,
            sha256: self
                .manifest
                .preview_sha256
                .clone()
                .ok_or(PROFILE_INVALID)?,
        })
    }

    fn capture_for_apply(self) -> Result<(String, Option<CapturedImage>), String> {
        if !package::meaningful_prompt(&self.prompt) {
            return Err("STYLE_PROFILE_EMPTY".into());
        }
        // The portable library has exactly one possible image: the generated
        // display sample. Keep the prompt and its declared preview in one read.
        let preview = self
            .manifest
            .preview
            .as_ref()
            .map(|_| self.capture_asset("preview"))
            .transpose()?;
        Ok((self.prompt, preview))
    }

    #[cfg(test)]
    fn asset(&self, asset_id: &str) -> Result<String, String> {
        self.capture_asset(asset_id)?.data_url()
    }
}

/// Capture under the library lease, then verify and generate the data URL after release.
struct CapturedImage {
    bytes: Vec<u8>,
    extension: &'static str,
    sha256: String,
}

pub(crate) struct VerifiedPresetSample(PreparedImage);

impl VerifiedPresetSample {
    pub(crate) fn into_image(self) -> PreparedImage {
        self.0
    }
}

impl CapturedImage {
    fn verified(self) -> Result<VerifiedPresetSample, String> {
        prepare_verified_browser_image(self.bytes, self.extension, &self.sha256)
            .map(VerifiedPresetSample)
            .map_err(|error| {
                if error == "IMAGE_IMPORT_HASH_MISMATCH" {
                    "STYLE_PROFILE_HASH_MISMATCH".to_owned()
                } else {
                    error
                }
            })
    }

    fn data_url(self) -> Result<String, String> {
        image_data_url(self.verified()?.into_image())
    }
}

fn image_data_url(image: PreparedImage) -> Result<String, String> {
    if image.bytes.len() <= MAX_ASSET_BYTES {
        let mime = if image.extension == "jpg" {
            "jpeg"
        } else {
            image.extension
        };
        return Ok(format!(
            "data:image/{mime};base64,{}",
            STANDARD.encode(image.bytes)
        ));
    }
    // Return a bounded display image while preserving the source bytes on disk.
    let decoded = image::load_from_memory(&image.bytes).map_err(|_| PROFILE_INVALID)?;
    let mut output = Cursor::new(Vec::new());
    decoded
        .thumbnail(1280, 1280)
        .write_to(&mut output, image::ImageFormat::Png)
        .map_err(|_| PROFILE_INVALID)?;
    let bytes = output.into_inner();
    if bytes.len() > MAX_ASSET_BYTES {
        return Err("STYLE_PROFILE_TOO_LARGE".into());
    }
    Ok(format!("data:image/png;base64,{}", STANDARD.encode(bytes)))
}

enum FileKind {
    Markdown,
    Profile,
}

enum ExportContents {
    Markdown(String),
    Profile(Package),
}

struct ExportSnapshot {
    destination: PathBuf,
    contents: ExportContents,
}

impl ExportSnapshot {
    fn write(self) -> Result<(), String> {
        match self.contents {
            ExportContents::Markdown(prompt) => atomic_export(&self.destination, |file| {
                file.write_all(prompt.as_bytes())
                    .map_err(|_| STORAGE_FAILED.into())
            }),
            ExportContents::Profile(package) => {
                atomic_export(&self.destination, |file| package.write_archive(file))
            }
        }
    }
}

fn read_import_package(path: &Path) -> Result<Package, String> {
    let path = external_file_path(path)?;
    match file_kind(&path)? {
        FileKind::Markdown => {
            let file = package::open_regular(&path, MAX_PROMPT_BYTES)?;
            let bytes = package::read_bounded(file, MAX_PROMPT_BYTES)?;
            Package::from_markdown(&path, &bytes)
        }
        FileKind::Profile => {
            Package::read_archive(package::open_regular(&path, MAX_ARCHIVE_BYTES)?)
        }
    }
}

fn file_kind(path: &Path) -> Result<FileKind, String> {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("md") => Ok(FileKind::Markdown),
        Some("scstyle") => Ok(FileKind::Profile),
        _ => Err("STYLE_PROFILE_FORMAT_INVALID".into()),
    }
}

/// External paths come from a selected open/save destination. Resolve the parent
/// before opening or replacing the leaf and reject traversal in the passed path.
fn external_file_path(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err("STYLE_PROFILE_PATH_INVALID".into());
    }
    let basename = path.file_name().ok_or("STYLE_PROFILE_PATH_INVALID")?;
    let parent = path
        .parent()
        .ok_or("STYLE_PROFILE_PATH_INVALID")?
        .canonicalize()
        .map_err(|_| "STYLE_PROFILE_PATH_INVALID")?;
    package::ensure_directory(&parent)?;
    Ok(parent.join(basename))
}

fn create_private_directory(path: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path).map_err(|_| STORAGE_FAILED.into())
}

fn new_file(path: &Path) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).map_err(|_| STORAGE_FAILED.into())
}

fn write_new_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = new_file(path)?;
    file.write_all(bytes).map_err(|_| STORAGE_FAILED)?;
    file.sync_all().map_err(|_| STORAGE_FAILED.into())
}

fn sync_directory(path: &Path) {
    #[cfg(unix)]
    let _ = File::open(path).and_then(|file| file.sync_all());
    #[cfg(not(unix))]
    let _ = path;
}

fn check_export_destination(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_file() => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err("STYLE_PROFILE_EXPORT_PATH_INVALID".into()),
    }
}

fn atomic_export(
    destination: &Path,
    write: impl FnOnce(&mut File) -> Result<(), String>,
) -> Result<(), String> {
    check_export_destination(destination)?;
    let parent = destination.parent().ok_or(STORAGE_FAILED)?;
    let temporary = parent.join(format!(".style-export-{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut file = new_file(&temporary)?;
        write(&mut file)?;
        file.sync_all().map_err(|_| STORAGE_FAILED)?;
        drop(file);
        check_export_destination(destination)?;
        fs::rename(&temporary, destination).map_err(|_| STORAGE_FAILED)?;
        sync_directory(parent);
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

pub(crate) fn list_profiles(app: &AppHandle) -> Result<Vec<StyleProfileSummary>, String> {
    Library::for_app(app)?.list()
}

pub(crate) fn save_profile_from_fit(
    app: &AppHandle,
    draft: StyleProfileDraft,
) -> Result<StyleProfileSummary, String> {
    let package = Package::from_draft(draft)?;
    Library::for_app(app)?.publish(package)
}

fn capture_book_style(state: &ProjectState, name: String) -> Result<StyleProfileDraft, String> {
    let board = state.storyboard.as_ref().ok_or("STYLE_PROFILE_EMPTY")?;
    if !package::meaningful_prompt(&board.style) {
        return Err("STYLE_PROFILE_EMPTY".into());
    }
    Ok(StyleProfileDraft {
        name,
        prompt: board.style.clone(),
        status: "text-only".into(),
        preview: None,
        generator: None,
        validation: None,
    })
}

fn save_current_profile(
    app: &AppHandle,
    request: StyleProfileSaveCurrentRequest,
) -> Result<StyleProfileSummary, String> {
    let draft = project_operations::read_active_project_revision(
        app,
        &request.workspace_id,
        &request.expected_last_modified,
        |state| capture_book_style(state, request.name),
    )?;
    save_profile_from_fit(app, draft)
}

pub(crate) fn apply_profile(
    app: &AppHandle,
    request: StyleProfileApplyRequest,
    source: &str,
) -> Result<ProjectState, String> {
    let (prompt, preview) = {
        let library = Library::for_app(app)?;
        library.load(&request.profile_id)?.capture_for_apply()?
    };
    let sample = preview.map(CapturedImage::verified).transpose()?;
    let manager = app.state::<ProjectManager>();
    let snapshot = project_operations::apply_style_profile(
        app,
        &manager,
        &request.workspace_id,
        &request.expected_last_modified,
        prompt,
        sample,
        source,
    )?;
    Ok(snapshot.state)
}

async fn blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|_| STORAGE_FAILED.to_string())?
}

#[tauri::command]
pub async fn style_profiles_list(app: AppHandle) -> Result<Vec<StyleProfileSummary>, String> {
    blocking(move || list_profiles(&app)).await
}

#[tauri::command]
pub async fn style_profile_get(
    app: AppHandle,
    profile_id: String,
) -> Result<StyleProfileDetail, String> {
    blocking(move || Library::for_app(&app)?.load(&profile_id)?.detail()).await
}

#[tauri::command]
pub async fn style_profile_asset(
    app: AppHandle,
    profile_id: String,
    asset_id: String,
) -> Result<String, String> {
    blocking(move || {
        let asset = {
            let library = Library::for_app(&app)?;
            library.load(&profile_id)?.capture_asset(&asset_id)?
        };
        asset.data_url()
    })
    .await
}

#[tauri::command]
pub async fn style_profile_import(
    app: AppHandle,
    path: String,
) -> Result<StyleProfileSummary, String> {
    blocking(move || {
        let package = read_import_package(Path::new(&path))?;
        Library::for_app(&app)?.publish(package)
    })
    .await
}

#[tauri::command]
pub async fn style_profile_export(
    app: AppHandle,
    profile_id: String,
    path: String,
) -> Result<(), String> {
    blocking(move || {
        let export = {
            let library = Library::for_app(&app)?;
            library.capture_export(&profile_id, Path::new(&path))?
        };
        export.write()
    })
    .await
}

#[tauri::command]
pub async fn style_profile_save_current(
    app: AppHandle,
    request: StyleProfileSaveCurrentRequest,
) -> Result<StyleProfileSummary, String> {
    blocking(move || save_current_profile(&app, request)).await
}

#[tauri::command]
pub async fn style_profile_apply(
    app: AppHandle,
    request: StyleProfileApplyRequest,
) -> Result<ProjectState, String> {
    blocking(move || apply_profile(&app, request, "style-library")).await
}

#[tauri::command]
pub async fn style_profile_remove(app: AppHandle, profile_id: String) -> Result<(), String> {
    blocking(move || Library::for_app(&app)?.remove(&profile_id)).await
}

#[cfg(test)]
mod tests;
