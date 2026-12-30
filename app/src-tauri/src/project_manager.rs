use crate::app_instance::{self, canonical_open_project, canonical_save_project, ProjectFileLease};
use crate::conversation_store::{self, ConversationBinding};
use crate::project_archive;
use crate::project_model::{NewStorybookOptions, ProjectState};
use crate::project_operations;
use crate::project_storage;
use crate::project_versions::{ArtworkTransfer, VersionHistory, VersionKind};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::watch;
use uuid::Uuid;

pub struct ProjectManager {
    pub active_workspace: watch::Sender<Option<String>>,
    pub operation_lock: Mutex<()>,
    pub(crate) conversation_binding: Mutex<Option<ConversationBinding>>,
    pub(crate) version_history: Mutex<Option<VersionHistory>>,
    project_file: Mutex<Option<ProjectFileLease>>,
}

impl Default for ProjectManager {
    fn default() -> Self {
        Self {
            active_workspace: watch::channel(None).0,
            operation_lock: Mutex::new(()),
            conversation_binding: Mutex::new(None),
            version_history: Mutex::new(None),
            project_file: Mutex::new(None),
        }
    }
}

#[derive(Serialize)]
pub struct ProjectInfo {
    pub workspace_id: String,
    pub state: ProjectState,
}

fn prepare_file_lease(
    app: &AppHandle,
    current: Option<&ProjectFileLease>,
    path: &Path,
) -> Result<Option<ProjectFileLease>, String> {
    if current
        .map(|lease| lease.matches(path))
        .transpose()?
        .unwrap_or(false)
    {
        return Ok(None);
    }
    ProjectFileLease::acquire(app, PathBuf::from(path)).map(Some)
}

#[tauri::command]
pub fn create_project(
    app: AppHandle,
    manager: State<ProjectManager>,
    options: Option<NewStorybookOptions>,
) -> Result<ProjectInfo, String> {
    let state = ProjectState::new_storybook(options)?;
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    let mut file = manager
        .project_file
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")?;
    let workspace_id = Uuid::new_v4().to_string();
    let workspace_dir = project_storage::get_workspace_dir(&app, &workspace_id)?;

    std::fs::create_dir_all(&workspace_dir).map_err(|error| error.to_string())?;
    std::fs::create_dir_all(workspace_dir.join("images")).map_err(|error| error.to_string())?;
    std::fs::create_dir_all(workspace_dir.join("trash")).map_err(|error| error.to_string())?;

    project_storage::save_state(&workspace_dir, &state)?;
    *manager
        .version_history
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")? =
        Some(VersionHistory::open(&app, workspace_dir, None)?);
    conversation_store::activate_unsaved(&manager, &workspace_id);
    manager
        .active_workspace
        .send_replace(Some(workspace_id.clone()));
    *file = None;
    app_instance::publish_project(
        &app,
        Some(workspace_id.clone()),
        Some(state.project_name.clone()),
        None,
    );

    Ok(ProjectInfo {
        workspace_id,
        state,
    })
}

#[tauri::command]
pub async fn open_project(
    app: AppHandle,
    manager: State<'_, ProjectManager>,
    archive_path: String,
) -> Result<ProjectInfo, String> {
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    let mut file = manager
        .project_file
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")?;
    let canonical = canonical_open_project(Path::new(&archive_path))?;
    let replacement = prepare_file_lease(&app, file.as_ref(), &canonical)?;
    if canonical_open_project(Path::new(&archive_path))? != canonical {
        return Err("PROJECT_PATH_CHANGED".into());
    }
    let canonical_path = canonical
        .to_str()
        .ok_or("PROJECT_PATH_INVALID")?
        .to_string();
    let workspace_id = Uuid::new_v4().to_string();
    let workspace_dir = project_storage::get_workspace_dir(&app, &workspace_id)?;
    std::fs::create_dir_all(&workspace_dir).map_err(|error| error.to_string())?;

    project_archive::extract(&canonical_path, &workspace_dir)?;
    let state = project_storage::load_state(&workspace_dir)?;
    *manager
        .version_history
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")? =
        Some(VersionHistory::open(&app, workspace_dir, Some(&canonical))?);
    conversation_store::activate_saved(&app, &manager, &workspace_id, &canonical_path);
    manager
        .active_workspace
        .send_replace(Some(workspace_id.clone()));
    if let Some(replacement) = replacement {
        *file = Some(replacement);
    }
    app_instance::publish_project(
        &app,
        Some(workspace_id.clone()),
        Some(state.project_name.clone()),
        Some(canonical_path),
    );

    Ok(ProjectInfo {
        workspace_id,
        state,
    })
}

#[tauri::command]
pub async fn save_project(
    app: AppHandle,
    manager: State<'_, ProjectManager>,
    target_path: String,
    workspace_id: Option<String>,
) -> Result<(), String> {
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    if let Some(workspace_id) = workspace_id.as_deref() {
        project_operations::require_workspace(&manager, workspace_id)?;
    }
    let mut file = manager
        .project_file
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")?;
    let canonical = canonical_save_project(Path::new(&target_path))?;
    let replacement = prepare_file_lease(&app, file.as_ref(), &canonical)?;
    if canonical_save_project(Path::new(&target_path))? != canonical {
        return Err("PROJECT_PATH_CHANGED".into());
    }
    let canonical = if replacement.is_none() {
        file.as_ref().ok_or("PROJECT_LOCK_FAILED")?.path.clone()
    } else {
        canonical
    };
    let canonical_path = canonical
        .to_str()
        .ok_or("PROJECT_PATH_INVALID")?
        .to_string();
    let workspace_id = project_operations::active_workspace_id(&manager)?;
    let workspace_dir = project_storage::get_workspace_dir(&app, &workspace_id)?;
    let state = project_storage::load_state(&workspace_dir)?;
    project_archive::write(
        &workspace_dir,
        &canonical_path,
        state.storyboard.as_ref(),
        |current, total| {
            let _ = app.emit(
                "save-progress",
                serde_json::json!({ "current": current, "total": total }),
            );
        },
    )?;
    if let Some(history) = manager
        .version_history
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")?
        .as_mut()
    {
        history.saved_at(&canonical);
    }
    // Keep both file leases until the source conversation snapshot has been
    // forked or its deferred migration recorded. A failed archive write never
    // changes the existing binding or releases the current project's lease.
    conversation_store::project_saved(&app, &manager, &workspace_id, &canonical_path);
    crate::style_fit::project_saved(&app, &workspace_id, &canonical_path);
    if let Some(replacement) = replacement {
        *file = Some(replacement);
    }
    app_instance::publish_project(
        &app,
        Some(workspace_id),
        Some(state.project_name.clone()),
        Some(canonical_path),
    );
    Ok(())
}

#[tauri::command]
pub fn close_project(app: AppHandle, manager: State<ProjectManager>) -> Result<(), String> {
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    let mut file = manager
        .project_file
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")?;
    conversation_store::project_closed(&manager);
    *manager
        .version_history
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")? = None;
    manager.active_workspace.send_replace(None);
    *file = None;
    app_instance::publish_project(&app, None, None, None);
    Ok(())
}

#[tauri::command]
pub async fn update_project_state(
    app: AppHandle,
    state: ProjectState,
    workspace_id: Option<String>,
    expected_last_modified: Option<String>,
    version_kind: Option<VersionKind>,
    artwork_transfer: Option<ArtworkTransfer>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<ProjectManager>();
        project_operations::save_frontend_state(
            &app,
            &manager,
            workspace_id.as_deref(),
            expected_last_modified.as_deref(),
            state,
            version_kind,
            artwork_transfer,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn get_active_project_state(
    app: AppHandle,
    manager: State<ProjectManager>,
    workspace_id: String,
) -> Result<ProjectInfo, String> {
    // Read under the same lock as frontend CAS writes and native project mutations.
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    project_operations::require_workspace(&manager, &workspace_id)?;
    let workspace_dir = project_storage::get_workspace_dir(&app, &workspace_id)?;
    if !workspace_dir
        .join(project_storage::PROJECT_STATE_FILENAME)
        .is_file()
    {
        return Err("PROJECT_CHANGED".to_string());
    }
    Ok(ProjectInfo {
        workspace_id,
        state: project_storage::load_state(&workspace_dir)?,
    })
}
