use crate::project_model::ProjectState;
use crate::project_versions::{ArtworkTransfer, VersionHistory, VersionKind};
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
    save_revision(workspace_dir, state, None)
}

pub(crate) fn save_revision(
    workspace_dir: &Path,
    state: &ProjectState,
    version: Option<(
        &mut VersionHistory,
        &ProjectState,
        Option<VersionKind>,
        Option<ArtworkTransfer>,
    )>,
) -> Result<(), String> {
    if let Some(storyboard) = &state.storyboard {
        storyboard_assets::validate_characters(&storyboard.characters)?;
    }
    state.validate_page_compositions()?;
    let mut projected = state.clone();
    projected.synchronize_composition_sources();
    let state_file = workspace_dir.join(PROJECT_STATE_FILENAME);
    let content = serde_json::to_string_pretty(&projected).map_err(|error| error.to_string())?;
    let pending = match version {
        Some((history, before, kind, artwork_transfer)) => history
            .record(before, &projected, kind, artwork_transfer)?
            .map(|id| (history, id)),
        None => None,
    };
    let temporary = workspace_dir.join(format!(".project-state-{}", Uuid::new_v4()));
    let result =
        std::fs::write(&temporary, content).and_then(|()| std::fs::rename(&temporary, state_file));
    if let Err(error) = result {
        let _ = std::fs::remove_file(&temporary);
        if let Some((history, id)) = pending {
            history.rollback(id);
        }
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
    let mut state: ProjectState =
        serde_json::from_str(&content).map_err(|error| error.to_string())?;
    state.validate_page_compositions()?;
    state.normalize_illustration_baselines();
    state.normalize_artwork_trash();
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

    #[test]
    fn storage_normalizes_legacy_trash_on_load_and_save_without_deleting_workspace_bytes() {
        let workspace = test_workspace();
        let mut state = ProjectState::default();
        state.visible_images = vec!["active.png".into()];
        state.trashed_images = (0..40).map(|index| format!("old-{index}.png")).collect();
        state
            .trashed_images
            .extend(["old-20.png".into(), "active.png".into()]);
        fs::write(workspace.join("old-0.png"), b"undo bytes").unwrap();
        fs::write(
            workspace.join("project.json"),
            serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();
        let loaded = load_state(&workspace).unwrap();
        assert_eq!(loaded.trashed_images.len(), 30);
        assert_eq!(loaded.trashed_images.last().unwrap(), "old-20.png");
        assert!(!loaded.trashed_images.contains(&"active.png".into()));
        save_state(&workspace, &state).unwrap();
        let saved: ProjectState =
            serde_json::from_slice(&fs::read(workspace.join("project.json")).unwrap()).unwrap();
        assert_eq!(saved.trashed_images, loaded.trashed_images);
        assert_eq!(
            fs::read(workspace.join("old-0.png")).unwrap(),
            b"undo bytes"
        );
        fs::remove_dir_all(workspace).unwrap();
    }

    #[test]
    fn illustration_baseline_load_normalizes_history_and_tracks_the_exact_frame_owner() {
        use crate::project_model::{
            PageClearContent, PageLayoutPreset, Storyboard, MAX_ILLUSTRATION_BASELINE_CHANGES,
        };
        use serde_json::json;

        let workspace = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        let reference = format!("style-ref-{}.png", "a".repeat(64));
        let old = Storyboard {
            page_ids: vec!["cover".into(), "body".into()],
            ..Default::default()
        };
        assert!(serde_json::to_value(&old)
            .unwrap()
            .get("illustration_baselines")
            .is_none());
        let mut manifest = serde_json::to_value(ProjectState {
            storyboard: Some(old),
            visible_images: vec!["cover.png".into(), "body.png".into()],
            ..Default::default()
        })
        .unwrap();
        let clauses: Vec<_> = (0..MAX_ILLUSTRATION_BASELINE_CHANGES + 2)
            .map(|i| format!("Clause {i}"))
            .collect();
        let mut raw_clauses: Vec<_> = clauses
            .iter()
            .map(|clause| json!(format!(" {clause} ")))
            .collect();
        raw_clauses.extend([
            json!("Clause 3"),
            json!(false),
            json!("bad\0value"),
            json!("x".repeat(501)),
        ]);
        manifest["storyboard"]["illustration_baselines"] = json!({
            "body": { "@page": { "reference": reference, "accepted_changes": raw_clauses }, "missing": 1 },
            "cover": { "@page": { "reference": "../../outside.png" } },
            "removed": { "@page": { "reference": reference } }
        });
        let state_file = workspace.path().join(super::PROJECT_STATE_FILENAME);
        fs::write(&state_file, serde_json::to_vec(&manifest).unwrap()).unwrap();
        let mut state = load_state(workspace.path()).unwrap();
        let board = state.storyboard.as_ref().unwrap();
        assert_eq!(board.illustration_baselines.len(), 1);
        assert_eq!(board.illustration_baselines["body"].len(), 1);
        let pin = board.illustration_baseline("body", None).unwrap().clone();
        assert_eq!(pin.reference, reference);
        assert_eq!(pin.accepted_changes, clauses[2..]);
        assert!(!pin.accepted_restyle);
        assert!(serde_json::to_value(&pin)
            .unwrap()
            .get("accepted_restyle")
            .is_none());

        state
            .set_page_layout("body", PageLayoutPreset::Columns)
            .unwrap();
        state
            .adopt_page_region_artwork("body", "image-1", "replacement.png", None)
            .unwrap();
        state
            .clear_page_content("body", PageClearContent::Artwork)
            .unwrap();
        save_state(workspace.path(), &state).unwrap();
        let mut reopened = load_state(workspace.path()).unwrap();
        let board = reopened.storyboard.as_ref().unwrap();
        assert_eq!(
            board.illustration_baseline("body", Some("image-1")),
            Some(&pin)
        );
        assert!(board
            .illustration_baseline("body", Some("image-2"))
            .is_none());
        assert!(board.illustration_baseline("body", None).is_none());

        reopened
            .set_page_layout_with_keep("body", PageLayoutPreset::Single, Some("image-2"))
            .unwrap();
        save_state(workspace.path(), &reopened).unwrap();
        let saved: serde_json::Value =
            serde_json::from_slice(&fs::read(state_file).unwrap()).unwrap();
        assert!(saved["storyboard"].get("illustration_baselines").is_none());
    }
}
