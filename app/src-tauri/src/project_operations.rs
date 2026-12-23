use crate::project_manager::ProjectManager;
use crate::project_model::{PageTextOverride, ProjectState};
use crate::project_storage;
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

const EXTERNAL_PROJECT_UPDATE_EVENT: &str = "external-project-update";

#[derive(Clone, Serialize)]
pub struct ActiveProjectSnapshot {
    pub workspace_id: String,
    pub state: ProjectState,
}

#[derive(Clone, Serialize)]
struct ExternalProjectUpdate {
    workspace_id: String,
    base_last_modified: String,
    state: ProjectState,
    source: String,
}

pub(crate) fn active_workspace_id(manager: &ProjectManager) -> Result<String, String> {
    manager
        .active_workspace
        .borrow()
        .clone()
        .ok_or_else(|| "NO_ACTIVE_PROJECT".to_string())
}

pub(crate) fn require_workspace(
    manager: &ProjectManager,
    expected_workspace: &str,
) -> Result<(), String> {
    if manager.active_workspace.borrow().as_deref() != Some(expected_workspace) {
        return Err("PROJECT_CHANGED".to_string());
    }
    Ok(())
}

fn load_active_unlocked(
    app: &AppHandle,
    manager: &ProjectManager,
) -> Result<ActiveProjectSnapshot, String> {
    let workspace_id = active_workspace_id(manager)?;
    let workspace_dir = project_storage::get_workspace_dir(app, &workspace_id)?;
    let state = project_storage::load_state(&workspace_dir)?;
    Ok(ActiveProjectSnapshot {
        workspace_id,
        state,
    })
}

pub fn load_active_project(
    app: &AppHandle,
    manager: &ProjectManager,
) -> Result<ActiveProjectSnapshot, String> {
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    load_active_unlocked(app, manager)
}

pub fn save_frontend_state(
    app: &AppHandle,
    manager: &ProjectManager,
    workspace_id: Option<&str>,
    expected_last_modified: Option<&str>,
    state: ProjectState,
) -> Result<(), String> {
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    if let Some(workspace_id) = workspace_id {
        require_workspace(manager, workspace_id)?;
    }
    let current = load_active_unlocked(app, manager)?;
    if expected_last_modified.is_some_and(|expected| expected != current.state.last_modified) {
        return Err("STALE_PROJECT_STATE".to_string());
    }

    let incoming_modified = DateTime::parse_from_rfc3339(&state.last_modified).ok();
    let current_modified = DateTime::parse_from_rfc3339(&current.state.last_modified).ok();
    if incoming_modified
        .zip(current_modified)
        .is_some_and(|(incoming, stored)| incoming < stored)
    {
        return Err("STALE_PROJECT_STATE".to_string());
    }

    let workspace_dir = project_storage::get_workspace_dir(app, &current.workspace_id)?;
    project_storage::save_state(&workspace_dir, &state)
}

fn next_revision(previous: &str) -> String {
    let now = Utc::now();
    let minimum = DateTime::parse_from_rfc3339(previous)
        .ok()
        .and_then(|previous| previous.checked_add_signed(chrono::Duration::milliseconds(1)))
        .map(|minimum| minimum.with_timezone(&Utc));
    now.max(minimum.unwrap_or(now))
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn update_active_project<F>(
    app: &AppHandle,
    manager: &ProjectManager,
    expected_workspace: &str,
    expected_last_modified: &str,
    source: &str,
    update: F,
) -> Result<ActiveProjectSnapshot, String>
where
    F: FnOnce(&mut ProjectState) -> Result<(), String>,
{
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    // Revisions can coincide across two books. Compare the captured workspace
    // under the same lock as the read, mutation and write.
    require_workspace(manager, expected_workspace)?;
    let mut snapshot = load_active_unlocked(app, manager)?;

    if snapshot.state.last_modified != expected_last_modified {
        return Err(format!(
            "PROJECT_CONFLICT: expected {}, current {}",
            expected_last_modified, snapshot.state.last_modified
        ));
    }

    update(&mut snapshot.state)?;
    snapshot.state.synchronize_composition_sources();
    snapshot.state.last_modified = next_revision(expected_last_modified);
    let workspace_dir = project_storage::get_workspace_dir(app, &snapshot.workspace_id)?;
    project_storage::save_state(&workspace_dir, &snapshot.state)?;

    app.emit(
        EXTERNAL_PROJECT_UPDATE_EVENT,
        ExternalProjectUpdate {
            workspace_id: snapshot.workspace_id.clone(),
            base_last_modified: expected_last_modified.to_string(),
            state: snapshot.state.clone(),
            source: source.to_string(),
        },
    )
    .map_err(|error| error.to_string())?;

    Ok(snapshot)
}

pub fn replace_story_script(
    app: &AppHandle,
    manager: &ProjectManager,
    expected_workspace: &str,
    expected_last_modified: &str,
    language: Option<String>,
    script: String,
    source: &str,
) -> Result<ActiveProjectSnapshot, String> {
    validate_story_script(&script)?;
    update_active_project(
        app,
        manager,
        expected_workspace,
        expected_last_modified,
        source,
        move |state| {
            let updates_legacy_language = state.languages.is_empty()
                && language
                    .as_deref()
                    .map(|language| language == state.default_language_tag())
                    .unwrap_or(true);
            if updates_legacy_language {
                state.global_script = Some(script);
            } else {
                state.language_mut(language.as_deref())?.script = script;
            }
            Ok(())
        },
    )
}

pub fn set_page_text_position(
    app: &AppHandle,
    manager: &ProjectManager,
    expected_workspace: &str,
    expected_last_modified: &str,
    language: Option<String>,
    page_index: usize,
    offset_x: f64,
    offset_y: f64,
    source: &str,
) -> Result<ActiveProjectSnapshot, String> {
    update_active_project(
        app,
        manager,
        expected_workspace,
        expected_last_modified,
        source,
        move |state| {
            if page_index >= state.visible_images.len() {
                return Err(format!(
                    "PAGE_OUT_OF_RANGE: page {} does not exist",
                    page_index
                ));
            }
            let page_ids = crate::storyboard_assets::project_page_ids(state);
            if state.requires_page_composition(&page_ids[page_index]) {
                return Err("PAGE_REGION_TARGET_REQUIRED".to_string());
            }

            let max_x = f64::from(state.canvas_width);
            let max_y = f64::from(state.canvas_height);
            if !offset_x.is_finite()
                || !offset_y.is_finite()
                || offset_x.abs() > max_x
                || offset_y.abs() > max_y
            {
                return Err(format!(
                    "INVALID_TEXT_POSITION: offsets must stay within +/-{} x +/-{} px",
                    state.canvas_width, state.canvas_height
                ));
            }

            let updates_legacy_language = state.languages.is_empty()
                && language
                    .as_deref()
                    .map(|language| language == state.default_language_tag())
                    .unwrap_or(true);
            let override_entry = if updates_legacy_language {
                state
                    .page_text_overrides
                    .get_or_insert_with(Default::default)
                    .entry(page_index.to_string())
                    .or_insert_with(PageTextOverride::default)
            } else {
                state
                    .language_mut(language.as_deref())?
                    .page_text_overrides
                    .entry(page_index.to_string())
                    .or_insert_with(PageTextOverride::default)
            };
            override_entry.offset_x = Some(offset_x);
            override_entry.offset_y = Some(offset_y);
            Ok(())
        },
    )
}

fn promote_codex_image_candidate(
    workspace_dir: &std::path::Path,
    generated_image: &str,
) -> Result<bool, String> {
    let candidate = workspace_dir.join("codex-candidates").join(generated_image);
    let destination = workspace_dir.join(generated_image);
    if destination.exists() {
        if candidate.exists() {
            std::fs::remove_file(&candidate).map_err(|_| "CODEX_IMAGE_WRITE_FAILED".to_string())?;
        }
        return Ok(false);
    }
    std::fs::rename(&candidate, &destination)
        .map_err(|_| "CODEX_IMAGE_VARIANT_INVALID".to_string())?;
    Ok(true)
}

pub fn activate_codex_image_variant(
    app: &AppHandle,
    manager: &ProjectManager,
    expected_last_modified: &str,
    page_index: usize,
    source_image: String,
    generated_image: String,
    source: &str,
) -> Result<ActiveProjectSnapshot, String> {
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    let mut snapshot = load_active_unlocked(app, manager)?;
    if snapshot.state.last_modified != expected_last_modified {
        return Err(format!(
            "PROJECT_CONFLICT: expected {}, current {}",
            expected_last_modified, snapshot.state.last_modified
        ));
    }
    let current_image = snapshot
        .state
        .visible_images
        .get(page_index)
        .ok_or_else(|| format!("PAGE_OUT_OF_RANGE: {}", page_index))?;
    if current_image != &source_image {
        return Err("CODEX_IMAGE_SOURCE_CONFLICT".to_string());
    }
    let page_ids = crate::storyboard_assets::project_page_ids(&snapshot.state);
    if snapshot
        .state
        .requires_page_composition(&page_ids[page_index])
    {
        return Err("PAGE_REGION_TARGET_REQUIRED".to_string());
    }

    let workspace_dir = project_storage::get_workspace_dir(app, &snapshot.workspace_id)?;
    let destination = workspace_dir.join(&generated_image);
    let moved_candidate = promote_codex_image_candidate(&workspace_dir, &generated_image)?;

    snapshot.state.visible_images[page_index] = generated_image.clone();
    snapshot
        .state
        .image_adjustments
        .remove(&page_index.to_string());
    if !source_image.starts_with("blank://")
        && !snapshot
            .state
            .project_asset_sources()
            .contains(&source_image)
    {
        snapshot.state.trashed_images.push(source_image);
    }
    snapshot.state.normalize_artwork_trash();
    snapshot.state.last_modified = next_revision(expected_last_modified);
    if let Err(error) = project_storage::save_state(&workspace_dir, &snapshot.state) {
        if moved_candidate {
            let _ = std::fs::rename(
                &destination,
                workspace_dir
                    .join("codex-candidates")
                    .join(&generated_image),
            );
        }
        return Err(error);
    }

    app.emit(
        EXTERNAL_PROJECT_UPDATE_EVENT,
        ExternalProjectUpdate {
            workspace_id: snapshot.workspace_id.clone(),
            base_last_modified: expected_last_modified.to_string(),
            state: snapshot.state.clone(),
            source: source.to_string(),
        },
    )
    .map_err(|error| error.to_string())?;
    Ok(snapshot)
}

pub fn append_codex_image(
    app: &AppHandle,
    manager: &ProjectManager,
    expected_last_modified: &str,
    generated_image: String,
    source: &str,
) -> Result<usize, String> {
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    let mut snapshot = load_active_unlocked(app, manager)?;
    if snapshot.state.last_modified != expected_last_modified {
        return Err(format!(
            "PROJECT_CONFLICT: expected {}, current {}",
            expected_last_modified, snapshot.state.last_modified
        ));
    }

    let page_index = snapshot
        .state
        .insert_generated_image_page(generated_image.clone())?;
    let workspace_dir = project_storage::get_workspace_dir(app, &snapshot.workspace_id)?;
    let destination = workspace_dir.join(&generated_image);
    let moved_candidate = promote_codex_image_candidate(&workspace_dir, &generated_image)?;
    snapshot.state.last_modified = next_revision(expected_last_modified);
    if let Err(error) = project_storage::save_state(&workspace_dir, &snapshot.state) {
        if moved_candidate {
            let _ = std::fs::rename(
                &destination,
                workspace_dir
                    .join("codex-candidates")
                    .join(snapshot.state.visible_images[page_index].as_str()),
            );
        }
        return Err(error);
    }

    app.emit(
        EXTERNAL_PROJECT_UPDATE_EVENT,
        ExternalProjectUpdate {
            workspace_id: snapshot.workspace_id,
            base_last_modified: expected_last_modified.to_string(),
            state: snapshot.state,
            source: source.to_string(),
        },
    )
    .map_err(|error| error.to_string())?;
    Ok(page_index)
}

pub fn validate_story_script(script: &str) -> Result<(), String> {
    if script.trim().is_empty() {
        return Err("EMPTY_STORY_SCRIPT".to_string());
    }

    let mut invalid = Vec::new();
    for (index, line) in script.lines().enumerate() {
        let trimmed = line.trim();
        if !trimmed.starts_with('[') {
            continue;
        }
        let Some(end) = trimmed.find(']') else {
            continue;
        };
        let tag = &trimmed[1..end];
        let valid = crate::project_model::valid_story_region_tag(tag);
        if !valid {
            invalid.push(format!("line {}: [{}]", index + 1, tag));
        }
    }

    if invalid.is_empty() {
        Ok(())
    } else {
        Err(format!("INVALID_STORY_TAGS: {}", invalid.join(", ")))
    }
}

pub fn story_tag_sequence(script: &str) -> Vec<String> {
    script
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if !trimmed.starts_with('[') {
                return None;
            }
            let end = trimmed.find(']')?;
            Some(trimmed[..=end].to_string())
        })
        .collect()
}

pub fn active_project_from_app(app: &AppHandle) -> Result<ActiveProjectSnapshot, String> {
    let manager = app.state::<ProjectManager>();
    load_active_project(app, &manager)
}

pub(crate) fn active_project_for_workspace(
    app: &AppHandle,
    expected_workspace: &str,
) -> Result<ActiveProjectSnapshot, String> {
    let manager = app.state::<ProjectManager>();
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    require_workspace(&manager, expected_workspace)?;
    load_active_unlocked(app, &manager)
}

#[cfg(test)]
mod tests {
    use super::validate_story_script;

    #[test]
    fn workspace_checks_reject_a_missing_or_replaced_canvas() {
        let manager = crate::project_manager::ProjectManager::default();
        assert_eq!(
            super::active_workspace_id(&manager).unwrap_err(),
            "NO_ACTIVE_PROJECT"
        );
        manager
            .active_workspace
            .send_replace(Some("actual-workspace".to_string()));
        assert!(super::require_workspace(&manager, "actual-workspace").is_ok());
        assert_eq!(
            super::require_workspace(&manager, "old-workspace").unwrap_err(),
            "PROJECT_CHANGED"
        );
    }

    #[test]
    fn accepts_supported_bilingual_tags() {
        let script = "[封面]\n标题\n\n[Title]\n副标题\n\n[12]\n正文\n\n[作者]\n姓名";
        assert!(validate_story_script(script).is_ok());
    }

    #[test]
    fn rejects_unknown_tags_and_empty_scripts() {
        assert!(validate_story_script("[Unknown]\nText").is_err());
        assert!(validate_story_script("  ").is_err());
    }

    #[test]
    fn extracts_tags_in_document_order() {
        assert_eq!(
            super::story_tag_sequence("[Cover]\nA\n\n[1]\nB\n\n[Author]\nC"),
            vec!["[Cover]", "[1]", "[Author]"]
        );
    }
}
