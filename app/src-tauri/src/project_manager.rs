use crate::project_archive;
use crate::project_model::{NewStorybookOptions, ProjectState};
use crate::project_operations;
use crate::project_storage;
use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::watch;
use uuid::Uuid;

pub struct ProjectManager {
    pub active_workspace: watch::Sender<Option<String>>,
    pub operation_lock: Mutex<()>,
}

impl Default for ProjectManager {
    fn default() -> Self {
        Self {
            active_workspace: watch::channel(None).0,
            operation_lock: Mutex::new(()),
        }
    }
}

#[derive(Serialize)]
pub struct ProjectInfo {
    pub workspace_id: String,
    pub state: ProjectState,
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
    let workspace_id = Uuid::new_v4().to_string();
    let workspace_dir = project_storage::get_workspace_dir(&app, &workspace_id)?;

    std::fs::create_dir_all(&workspace_dir).map_err(|error| error.to_string())?;
    std::fs::create_dir_all(workspace_dir.join("images")).map_err(|error| error.to_string())?;
    std::fs::create_dir_all(workspace_dir.join("trash")).map_err(|error| error.to_string())?;

    project_storage::save_state(&workspace_dir, &state)?;
    manager
        .active_workspace
        .send_replace(Some(workspace_id.clone()));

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
    let workspace_id = Uuid::new_v4().to_string();
    let workspace_dir = project_storage::get_workspace_dir(&app, &workspace_id)?;
    std::fs::create_dir_all(&workspace_dir).map_err(|error| error.to_string())?;

    project_archive::extract(&archive_path, &workspace_dir)?;
    let state = project_storage::load_state(&workspace_dir)?;
    manager
        .active_workspace
        .send_replace(Some(workspace_id.clone()));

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
    let workspace_id = project_operations::active_workspace_id(&manager)?;
    let workspace_dir = project_storage::get_workspace_dir(&app, &workspace_id)?;
    let state = project_storage::load_state(&workspace_dir)?;
    project_archive::write(
        &workspace_dir,
        &target_path,
        state.storyboard.as_ref(),
        |current, total| {
            let _ = app.emit(
                "save-progress",
                serde_json::json!({ "current": current, "total": total }),
            );
        },
    )
}

#[tauri::command]
pub fn close_project(manager: State<ProjectManager>) -> Result<(), String> {
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    manager.active_workspace.send_replace(None);
    Ok(())
}

#[tauri::command]
pub fn update_project_state(
    app: AppHandle,
    manager: State<ProjectManager>,
    state: ProjectState,
    workspace_id: Option<String>,
    expected_last_modified: Option<String>,
) -> Result<(), String> {
    project_operations::save_frontend_state(
        &app,
        &manager,
        workspace_id.as_deref(),
        expected_last_modified.as_deref(),
        state,
    )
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
