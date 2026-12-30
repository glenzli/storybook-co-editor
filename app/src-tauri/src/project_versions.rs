mod snapshot;
#[cfg(test)]
mod tests;

use crate::app_instance::{canonical_save_project, ProjectFileLease};
use crate::project_manager::ProjectManager;
use crate::project_model::ProjectState;
use crate::{project_archive, project_operations, project_storage, storyboard_assets};
use chrono::Utc;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
pub(crate) use snapshot::VersionKind;
use snapshot::{ObjectCache, PageChange, Snapshot};
use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

pub(crate) const PORTABLE_DIR: &str = "storybook-versions-v1";
const RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT_MIB: u32 = 512;
const SPACE_LIMITS_MIB: [u32; 4] = [256, 512, 1024, 2048];
const MIB: u64 = 1024 * 1024;
const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(60);

pub(crate) struct VersionHistory {
    workspace: PathBuf,
    local_root: PathBuf,
    book_id: Uuid,
    archive: Option<PathBuf>,
    cache: ObjectCache,
    last_pruned: Option<Instant>,
    limit_mib: u32,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PinnedVersion {
    label: String,
    page_id: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VersionSummary {
    id: Uuid,
    at: i64,
    kind: VersionKind,
    changes: Vec<PageChange>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    page_ids: Vec<String>,
    pin: Option<PinnedVersion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    artwork_transfer: Option<ArtworkTransfer>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ArtworkLocation {
    page_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    region_id: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ArtworkTransferMode {
    Move,
    Swap,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ArtworkTransfer {
    mode: ArtworkTransferMode,
    from: ArtworkLocation,
    to: ArtworkLocation,
}

#[derive(Serialize, Deserialize)]
struct VersionIndexEntry {
    summary: VersionSummary,
    objects: BTreeSet<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VersionPreview {
    summary: VersionSummary,
    state: ProjectState,
    missing_assets: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VersionCatalog {
    versions: Vec<VersionSummary>,
    limit_mib: u32,
}

fn io_error(error: io::Error) -> String {
    format!("VERSION_HISTORY_IO|{error}")
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T, String> {
    let file = fs::File::open(path).map_err(io_error)?;
    serde_json::from_reader(file).map_err(|error| format!("VERSION_HISTORY_INVALID|{error}"))
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let bytes =
        serde_json::to_vec(value).map_err(|error| format!("VERSION_HISTORY_INVALID|{error}"))?;
    write_atomic(path, &bytes).map_err(io_error)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(parent)?;
    let temporary = parent.join(format!(".history-{}", Uuid::new_v4()));
    let result = fs::write(&temporary, bytes).and_then(|()| fs::rename(&temporary, path));
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

fn pinned_dir(workspace: &Path) -> PathBuf {
    workspace.join(PORTABLE_DIR).join("pins")
}
fn index_path(directory: &Path, id: Uuid) -> PathBuf {
    directory.join(format!("{id}.index"))
}
fn snapshot_path(directory: &Path, id: Uuid) -> PathBuf {
    directory.join(format!("{id}.json"))
}

fn read_index(directory: &Path) -> Result<Vec<VersionIndexEntry>, String> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(io_error(error)),
    };
    let mut index = Vec::new();
    for entry in entries {
        let entry = entry.map_err(io_error)?;
        let path = entry.path();
        if path
            .extension()
            .is_some_and(|extension| extension == "index")
            && entry.file_type().map_err(io_error)?.is_file()
        {
            if let Some(id) = path
                .file_stem()
                .and_then(|name| name.to_str())
                .and_then(|name| Uuid::parse_str(name).ok())
            {
                let item: VersionIndexEntry = read_json(&path)?;
                if item.summary.id != id {
                    return Err("VERSION_HISTORY_INVALID".into());
                }
                index.push(item);
            }
        }
    }
    index.sort_unstable_by(|left, right| {
        right
            .summary
            .at
            .cmp(&left.summary.at)
            .then(right.summary.id.cmp(&left.summary.id))
    });
    Ok(index)
}

fn write_entry(
    directory: &Path,
    summary: &VersionSummary,
    snapshot: &Snapshot,
) -> Result<(), String> {
    let id = summary.id;
    write_json(&snapshot_path(directory, id), snapshot)?;
    let result = write_json(
        &index_path(directory, id),
        &VersionIndexEntry {
            summary: summary.clone(),
            objects: snapshot.assets.values().cloned().collect(),
        },
    );
    if result.is_err() {
        let _ = fs::remove_file(snapshot_path(directory, id));
    }
    result
}

fn remove_entry(directory: &Path, id: Uuid) -> io::Result<()> {
    fs::remove_file(index_path(directory, id))?;
    match fs::remove_file(snapshot_path(directory, id)) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

pub(crate) fn portable_assets(workspace: &Path) -> Result<HashSet<String>, String> {
    Ok(read_index(&pinned_dir(workspace))?
        .into_iter()
        .flat_map(|entry| entry.objects)
        .filter(|name| snapshot::valid_object(name) || is_portable_artwork_name(workspace, name))
        .collect())
}

fn is_portable_artwork_name(workspace: &Path, name: &str) -> bool {
    // An existing legacy filename can be used for an identical image, avoiding
    // another copy in the ZIP. The regular artwork resolver checks the name.
    crate::local_server::open_project_artwork(workspace, name, false).is_some()
}

impl VersionHistory {
    pub fn open(
        app: &AppHandle,
        workspace: PathBuf,
        archive: Option<&Path>,
    ) -> Result<Self, String> {
        let root = app
            .path()
            .app_local_data_dir()
            .map_err(|error| error.to_string())?
            .join("version-history");
        Self::open_with_root(root, workspace, archive)
    }

    fn open_with_root(
        local_root: PathBuf,
        workspace: PathBuf,
        archive: Option<&Path>,
    ) -> Result<Self, String> {
        let marker = workspace.join(PORTABLE_DIR).join("book");
        let book_id = fs::read_to_string(&marker)
            .ok()
            .and_then(|raw| Uuid::parse_str(raw.trim()).ok())
            .unwrap_or_else(Uuid::new_v4);
        write_atomic(&marker, book_id.to_string().as_bytes()).map_err(io_error)?;
        let limit_mib = read_json::<u32>(&workspace.join(PORTABLE_DIR).join("limit.json"))
            .ok()
            .filter(|limit| SPACE_LIMITS_MIB.contains(limit))
            .unwrap_or(DEFAULT_LIMIT_MIB);
        Ok(Self {
            workspace,
            local_root,
            book_id,
            archive: archive.map(Path::to_path_buf),
            cache: ObjectCache::default(),
            last_pruned: None,
            limit_mib,
        })
    }

    fn local_dir(&self) -> PathBuf {
        // The book ID protects a replaced file at the same path. The location
        // keeps ordinary file copies and Save As branches from sharing drafts.
        let location = self.archive.as_deref().unwrap_or(&self.workspace);
        let key = Sha256::digest(location.as_os_str().as_encoded_bytes());
        self.local_root.join(format!("{}-{key:x}", self.book_id))
    }

    pub fn saved_at(&mut self, path: &Path) {
        if self.archive.as_deref() == Some(path) {
            return;
        }
        let previous = self.local_dir();
        let first_save = self.archive.is_none();
        self.archive = Some(path.to_path_buf());
        self.cache.clear();
        self.last_pruned = None;
        if first_save && previous.is_dir() {
            // The previous path is unique to this unsaved workspace.
            if let Err(error) = fs::rename(&previous, self.local_dir()) {
                eprintln!("Could not move the local version history after saving: {error}");
                self.archive = None;
            }
        }
    }

    fn snapshot(
        &mut self,
        state: &ProjectState,
        page_id: Option<&str>,
    ) -> Result<Snapshot, String> {
        let pool = self.local_dir().join("objects");
        let assets =
            self.cache
                .capture(&self.workspace, &pool, snapshot::sources(state, page_id))?;
        let mut state = state.clone();
        state.trashed_images.clear();
        Ok(Snapshot { state, assets })
    }

    pub fn record(
        &mut self,
        before: &ProjectState,
        after: &ProjectState,
        kind: Option<VersionKind>,
        artwork_transfer: Option<ArtworkTransfer>,
    ) -> Result<Option<Uuid>, String> {
        let Some((inferred, changes)) = snapshot::changes(before, after) else {
            return Ok(None);
        };
        if let Some(transfer) = &artwork_transfer {
            for endpoint in [&transfer.from, &transfer.to] {
                if !changes
                    .iter()
                    .any(|page| page.page_id == endpoint.page_id && page.content_changed)
                {
                    return Err("ARTWORK_TRANSFER_TARGET".to_owned());
                }
            }
        }
        let at = Utc::now().timestamp_millis();
        if self
            .last_pruned
            .is_none_or(|time| time.elapsed() >= MAINTENANCE_INTERVAL)
        {
            self.prune(at, u64::from(self.limit_mib) * MIB)?;
            self.last_pruned = Some(Instant::now());
        }
        let summary = VersionSummary {
            id: Uuid::new_v4(),
            at,
            kind: kind.unwrap_or(inferred),
            changes,
            page_ids: Vec::new(),
            pin: None,
            artwork_transfer,
        };
        let snapshot = self.snapshot(before, None)?;
        write_entry(&self.local_dir().join("auto"), &summary, &snapshot)?;
        Ok(Some(summary.id))
    }

    pub fn rollback(&self, id: Uuid) {
        let _ = remove_entry(&self.local_dir().join("auto"), id);
    }

    fn prune(&self, now: i64, budget: u64) -> Result<(), String> {
        let local = self.local_dir();
        let auto = local.join("auto");
        let pool = local.join("objects");
        let mut referenced = HashSet::new();
        let mut usage = 0u64;
        for entry in read_index(&auto)? {
            let id = entry.summary.id;
            let size = |path: &Path| fs::metadata(path).map_or(0, |metadata| metadata.len());
            let additional = entry
                .objects
                .iter()
                .filter(|name| snapshot::valid_object(name) && !referenced.contains(*name))
                .map(|name| size(&pool.join(name)))
                .fold(0, u64::saturating_add);
            let total = usage
                .saturating_add(additional)
                .saturating_add(size(&snapshot_path(&auto, id)))
                .saturating_add(size(&index_path(&auto, id)));
            if now.saturating_sub(entry.summary.at) >= RETENTION_MS
                || (usage != 0 && total > budget)
            {
                remove_entry(&auto, id).map_err(io_error)?;
            } else {
                usage = total;
                referenced.extend(entry.objects);
            }
        }
        if pool.is_dir() {
            for file in fs::read_dir(&pool).map_err(io_error)? {
                let file = file.map_err(io_error)?;
                let name = file.file_name();
                if file.file_type().map_err(io_error)?.is_file()
                    && name.to_str().is_some_and(|name| {
                        snapshot::valid_object(name) && !referenced.contains(name)
                    })
                {
                    fs::remove_file(file.path()).map_err(io_error)?;
                }
            }
        }
        Ok(())
    }

    fn list(&mut self) -> Result<Vec<VersionSummary>, String> {
        self.prune(
            Utc::now().timestamp_millis(),
            u64::from(self.limit_mib) * MIB,
        )?;
        self.last_pruned = Some(Instant::now());
        let mut items: Vec<_> = read_index(&self.local_dir().join("auto"))?
            .into_iter()
            .chain(read_index(&pinned_dir(&self.workspace))?)
            .map(|entry| entry.summary)
            .collect();
        items.sort_unstable_by(|left, right| right.at.cmp(&left.at).then(right.id.cmp(&left.id)));
        Ok(items)
    }

    fn set_limit(&mut self, limit_mib: u32) -> Result<(), String> {
        if !SPACE_LIMITS_MIB.contains(&limit_mib) {
            return Err("VERSION_HISTORY_LIMIT_INVALID".into());
        }
        write_json(
            &self.workspace.join(PORTABLE_DIR).join("limit.json"),
            &limit_mib,
        )?;
        self.limit_mib = limit_mib;
        self.last_pruned = None;
        Ok(())
    }

    fn load(&self, id: Uuid) -> Result<(VersionSummary, Snapshot), String> {
        let pinned = pinned_dir(&self.workspace);
        let auto = self.local_dir().join("auto");
        let entry = if index_path(&pinned, id).is_file() {
            &pinned
        } else {
            &auto
        };
        if !index_path(entry, id).is_file() {
            return Err("VERSION_HISTORY_NOT_FOUND".into());
        }
        let header: VersionIndexEntry = read_json(&index_path(entry, id))?;
        if header.summary.id != id || (header.summary.pin.is_some() != (entry == &pinned)) {
            return Err("VERSION_HISTORY_INVALID".into());
        }
        Ok((header.summary, read_json(&snapshot_path(entry, id))?))
    }

    fn preview(
        &self,
        id: Uuid,
        page_id: Option<&str>,
        region_id: Option<&str>,
        strict: bool,
    ) -> Result<VersionPreview, String> {
        let (summary, snapshot) = self.load(id)?;
        let pinned = summary.pin.is_some();
        let pinned_page = summary.pin.as_ref().and_then(|pin| pin.page_id.as_deref());
        if pinned_page.is_some() && page_id.is_some_and(|id| Some(id) != pinned_page) {
            return Err("VERSION_HISTORY_PAGE_SCOPE".into());
        }
        let local_pool = self.local_dir().join("objects");
        let lookup = if pinned { &self.workspace } else { &local_pool };
        let page_id = page_id.or(pinned_page);
        let names = match (page_id, region_id) {
            (Some(page), Some(region)) => snapshot::frame_sources(&snapshot.state, page, region),
            _ => snapshot::sources(&snapshot.state, page_id),
        };
        let (state, missing_assets) =
            snapshot.materialize(lookup, &self.workspace, names, pinned, strict)?;
        Ok(VersionPreview {
            summary,
            state,
            missing_assets,
        })
    }

    fn pin(
        &mut self,
        id: Option<Uuid>,
        page_id: Option<String>,
        label: String,
    ) -> Result<VersionSummary, String> {
        let label = label.trim();
        if label.is_empty() || label.chars().count() > 100 || label.chars().any(char::is_control) {
            return Err("VERSION_HISTORY_PIN_NAME".into());
        }
        let (mut summary, snapshot) = if let Some(id) = id {
            let (summary, snapshot) = self.load(id)?;
            if summary.pin.is_some() {
                return Err("VERSION_HISTORY_ALREADY_PINNED".into());
            }
            (summary, snapshot)
        } else {
            let current = project_storage::load_state(&self.workspace)?;
            let summary = VersionSummary {
                id: Uuid::new_v4(),
                at: Utc::now().timestamp_millis(),
                kind: VersionKind::Checkpoint,
                changes: Vec::new(),
                page_ids: Vec::new(),
                pin: None,
                artwork_transfer: None,
            };
            (summary, self.snapshot(&current, page_id.as_deref())?)
        };
        if page_id
            .as_ref()
            .is_some_and(|id| !storyboard_assets::project_page_ids(&snapshot.state).contains(id))
        {
            return Err("PAGE_NOT_FOUND".into());
        }
        let names = snapshot::sources(&snapshot.state, page_id.as_deref());
        let (mut state, _) = snapshot.materialize(
            &self.local_dir().join("objects"),
            &self.workspace,
            names,
            false,
            true,
        )?;
        if let Some(page_id) = page_id.as_deref() {
            snapshot::retain_one_page(&mut state, page_id)?;
            summary.changes.retain(|change| change.page_id == page_id);
        }
        summary.page_ids = page_id.as_ref().map_or_else(
            || storyboard_assets::project_page_ids(&state),
            |id| vec![id.clone()],
        );
        let assets = snapshot::sources(&state, page_id.as_deref())
            .into_iter()
            .map(|source| (source.clone(), source))
            .collect();
        let directory = pinned_dir(&self.workspace);
        summary.id = Uuid::new_v4();
        summary.pin = Some(PinnedVersion {
            label: label.to_string(),
            page_id,
        });
        write_entry(&directory, &summary, &Snapshot { state, assets })?;
        Ok(summary)
    }

    fn unpin(&self, id: Uuid) -> Result<(), String> {
        let directory = pinned_dir(&self.workspace);
        let entry: VersionIndexEntry = read_json(&index_path(&directory, id))?;
        if entry.summary.id != id || entry.summary.pin.is_none() {
            return Err("VERSION_HISTORY_NOT_FOUND".into());
        }
        remove_entry(&directory, id).map_err(io_error)
    }

    fn export(&self, id: Uuid, target: &Path) -> Result<(), String> {
        let (summary, snapshot) = self.load(id)?;
        if summary
            .pin
            .as_ref()
            .is_some_and(|pin| pin.page_id.is_some())
        {
            return Err("VERSION_HISTORY_PAGE_SCOPE".into());
        }
        let local_pool = self.local_dir().join("objects");
        let pinned = summary.pin.is_some();
        let lookup = if pinned { &self.workspace } else { &local_pool };
        let temp =
            crate::storyboard_jobs::TaskDirectory::create().map_err(|_| "VERSION_HISTORY_IO")?;
        let names = snapshot::sources(&snapshot.state, None);
        let (mut state, _) = snapshot.materialize(lookup, temp.path(), names, pinned, true)?;
        state.project_name = target
            .file_stem()
            .and_then(|name| name.to_str())
            .ok_or("PROJECT_PATH_INVALID")?
            .to_string();
        project_storage::save_state(temp.path(), &state)?;
        let path = target.to_str().ok_or("PROJECT_PATH_INVALID")?;
        project_archive::write_new(temp.path(), path, state.storyboard.as_ref())
    }
}

fn with_history<T>(
    manager: &ProjectManager,
    workspace_id: &str,
    handler: impl FnOnce(&mut VersionHistory) -> Result<T, String>,
) -> Result<T, String> {
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")?;
    project_operations::require_workspace(manager, workspace_id)?;
    let mut slot = manager
        .version_history
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")?;
    handler(slot.as_mut().ok_or("PROJECT_CHANGED")?)
}

#[tauri::command]
pub async fn list_project_versions(
    app: AppHandle,
    workspace_id: String,
) -> Result<VersionCatalog, String> {
    run_history(app, workspace_id, |history| {
        Ok(VersionCatalog {
            versions: history.list()?,
            limit_mib: history.limit_mib,
        })
    })
    .await
}

#[tauri::command]
pub async fn set_project_version_limit(
    app: AppHandle,
    workspace_id: String,
    limit_mib: u32,
) -> Result<(), String> {
    run_history(app, workspace_id, move |history| {
        history.set_limit(limit_mib)
    })
    .await
}

#[tauri::command]
pub async fn get_project_version(
    app: AppHandle,
    workspace_id: String,
    id: Uuid,
    page_id: Option<String>,
    region_id: Option<String>,
    strict: Option<bool>,
) -> Result<VersionPreview, String> {
    run_history(app, workspace_id, move |history| {
        history.preview(
            id,
            page_id.as_deref(),
            region_id.as_deref(),
            strict.unwrap_or(false),
        )
    })
    .await
}

#[tauri::command]
pub async fn pin_project_version(
    app: AppHandle,
    workspace_id: String,
    id: Option<Uuid>,
    page_id: Option<String>,
    label: String,
) -> Result<VersionSummary, String> {
    run_history(app, workspace_id, move |history| {
        history.pin(id, page_id, label)
    })
    .await
}

#[tauri::command]
pub async fn unpin_project_version(
    app: AppHandle,
    workspace_id: String,
    id: Uuid,
) -> Result<(), String> {
    run_history(app, workspace_id, move |history| history.unpin(id)).await
}

async fn run_history<T: Send + 'static>(
    app: AppHandle,
    workspace_id: String,
    handler: impl FnOnce(&mut VersionHistory) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        with_history(&app.state::<ProjectManager>(), &workspace_id, handler)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn export_project_version(
    app: AppHandle,
    workspace_id: String,
    id: Uuid,
    path: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<ProjectManager>();
        with_history(&manager, &workspace_id, |history| {
            let target = canonical_save_project(Path::new(&path))?;
            let _lease = ProjectFileLease::acquire(&app, target.clone())?;
            // An exported historical checkpoint is always a new editable copy.
            if target.exists() {
                return Err("VERSION_HISTORY_EXPORT_EXISTS".into());
            }
            history.export(id, &target)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}
