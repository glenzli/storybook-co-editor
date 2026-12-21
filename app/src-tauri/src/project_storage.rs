use crate::project_model::ProjectState;
use crate::storyboard_assets;
use crate::{project_manager::ProjectManager, project_operations};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

pub const PROJECT_STATE_FILENAME: &str = "project.json";

pub fn get_workspace_dir(app: &AppHandle, workspace_id: &str) -> Result<PathBuf, String> {
    let mut path = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    path.push("workspaces");
    path.push(workspace_id);
    Ok(path)
}

pub(crate) fn get_workspace_dir_for_active(
    app: &AppHandle,
    workspace_id: &str,
) -> Result<PathBuf, String> {
    let manager = app.state::<ProjectManager>();
    project_operations::require_workspace(&manager, workspace_id)?;
    get_workspace_dir(app, workspace_id)
}

pub fn save_state(workspace_dir: &Path, state: &ProjectState) -> Result<(), String> {
    if let Some(storyboard) = &state.storyboard {
        storyboard_assets::validate_characters(&storyboard.characters)?;
    }
    state.validate_page_compositions()?;
    let mut projected;
    let state = if state.page_compositions.is_empty() {
        state
    } else {
        projected = state.clone();
        projected.synchronize_composition_sources();
        &projected
    };
    let state_file = workspace_dir.join(PROJECT_STATE_FILENAME);
    let content = serde_json::to_string_pretty(state).map_err(|error| error.to_string())?;
    let temporary = workspace_dir.join(format!(".project-state-{}", Uuid::new_v4()));
    let result =
        std::fs::write(&temporary, content).and_then(|()| std::fs::rename(&temporary, state_file));
    if let Err(error) = result {
        let _ = std::fs::remove_file(&temporary);
        return Err(error.to_string());
    }
    Ok(())
}

pub fn load_state(workspace_dir: &Path) -> Result<ProjectState, String> {
    let state_file = workspace_dir.join(PROJECT_STATE_FILENAME);
    if !state_file.exists() {
        return Ok(ProjectState::default());
    }
    let content = std::fs::read_to_string(state_file).map_err(|error| error.to_string())?;
    let state: ProjectState = serde_json::from_str(&content).map_err(|error| error.to_string())?;
    state.validate_page_compositions()?;
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::{load_state, save_state};
    use crate::project_model::ProjectState;
    use std::fs;
    use uuid::Uuid;

    fn test_workspace() -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("storybook-storage-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn state_storage_round_trips_and_rejects_corrupt_json() {
        let workspace = test_workspace();
        let state = ProjectState {
            project_name: "Storage Contract".to_string(),
            ..ProjectState::default()
        };
        save_state(&workspace, &state).unwrap();
        assert_eq!(
            load_state(&workspace).unwrap().project_name,
            "Storage Contract"
        );

        fs::write(workspace.join("project.json"), b"{invalid").unwrap();
        assert!(load_state(&workspace).is_err());
        fs::remove_dir_all(workspace).unwrap();
    }
}
