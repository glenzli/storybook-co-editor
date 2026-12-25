use crate::local_image_import::PreparedImage;
use crate::project_manager::ProjectManager;
use crate::project_model::{PageTextOverride, ProjectState, Storyboard};
use crate::project_storage;
use crate::storyboard_assets;
use crate::style_library::VerifiedPresetSample;
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use std::collections::BTreeSet;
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

fn require_project_revision(state: &ProjectState, expected: &str) -> Result<(), String> {
    if state.last_modified != expected {
        return Err(format!(
            "PROJECT_CONFLICT: expected {}, current {}",
            expected, state.last_modified
        ));
    }
    Ok(())
}

/// Read a snapshot under the same revision guard used for native project writes.
/// The callback must not acquire another project lock.
pub(crate) fn read_active_project_revision<T>(
    app: &AppHandle,
    expected_workspace: &str,
    expected_last_modified: &str,
    read: impl FnOnce(&ProjectState) -> Result<T, String>,
) -> Result<T, String> {
    let manager = app.state::<ProjectManager>();
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    require_workspace(&manager, expected_workspace)?;
    let snapshot = load_active_unlocked(app, &manager)?;
    require_project_revision(&snapshot.state, expected_last_modified)?;
    read(&snapshot.state)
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

    require_project_revision(&snapshot.state, expected_last_modified)?;

    update(&mut snapshot.state)?;
    snapshot.state.synchronize_composition_sources();
    snapshot.state.last_modified = next_revision(expected_last_modified);
    let workspace_dir = project_storage::get_workspace_dir(app, &snapshot.workspace_id)?;
    project_storage::save_state(&workspace_dir, &snapshot.state)?;
    emit_external_project_update(app, &snapshot, expected_last_modified, source)?;
    Ok(snapshot)
}

fn emit_external_project_update(
    app: &AppHandle,
    snapshot: &ActiveProjectSnapshot,
    expected_last_modified: &str,
    source: &str,
) -> Result<(), String> {
    app.emit(
        EXTERNAL_PROJECT_UPDATE_EVENT,
        ExternalProjectUpdate {
            workspace_id: snapshot.workspace_id.clone(),
            base_last_modified: expected_last_modified.to_string(),
            state: snapshot.state.clone(),
            source: source.to_string(),
        },
    )
    .map_err(|error| error.to_string())
}

fn replace_applied_style(
    state: &mut ProjectState,
    prompt: String,
    preset_style_sample: Option<String>,
) {
    if let Some(board) = &mut state.storyboard {
        board.style = prompt;
        board.preset_style_sample = preset_style_sample;
    } else {
        state.storyboard = Some(Storyboard {
            page_ids: storyboard_assets::project_page_ids(state),
            style: prompt,
            preset_style_sample,
            ..Default::default()
        });
    }
}

fn persist_applied_style(
    workspace: &std::path::Path,
    mut state: ProjectState,
    expected_last_modified: &str,
    prompt: String,
    sample: Option<PreparedImage>,
) -> Result<ProjectState, String> {
    require_project_revision(&state, expected_last_modified)?;
    if !std::fs::symlink_metadata(workspace).is_ok_and(|metadata| metadata.is_dir()) {
        return Err("PROJECT_CHANGED".into());
    }
    let stored = sample
        .map(|sample| storyboard_assets::persist_reference_with_status(workspace, sample))
        .transpose()?;
    let filename = stored.as_ref().map(|(filename, _)| filename.clone());
    replace_applied_style(&mut state, prompt, filename);
    state.synchronize_composition_sources();
    state.last_modified = next_revision(expected_last_modified);
    if let Err(error) = project_storage::save_state(workspace, &state) {
        if let Some((filename, true)) = stored {
            // Only discard the asset created by this failed transaction. A
            // reused digest may already be a hand-saved reference in the book.
            let _ = std::fs::remove_file(
                workspace
                    .join(storyboard_assets::REFERENCE_DIRECTORY)
                    .join(filename),
            );
        }
        return Err(error);
    }
    Ok(state)
}

/// Adopt the verified generated display sample with the prompt in one project
/// revision. Earlier sample files remain available to workspace undo history.
pub(crate) fn apply_style_profile(
    app: &AppHandle,
    manager: &ProjectManager,
    expected_workspace: &str,
    expected_last_modified: &str,
    prompt: String,
    sample: Option<VerifiedPresetSample>,
    source: &str,
) -> Result<ActiveProjectSnapshot, String> {
    let _guard = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED".to_string())?;
    require_workspace(manager, expected_workspace)?;
    let mut snapshot = load_active_unlocked(app, manager)?;
    let directory = project_storage::get_workspace_dir(app, &snapshot.workspace_id)?;
    snapshot.state = persist_applied_style(
        &directory,
        snapshot.state,
        expected_last_modified,
        prompt,
        sample.map(VerifiedPresetSample::into_image),
    )?;
    emit_external_project_update(app, &snapshot, expected_last_modified, source)?;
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
            require_same_story_shape(state.story_script(language.as_deref())?, &script)?;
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

fn require_same_story_shape(current: &str, next: &str) -> Result<(), String> {
    fn body_labels(script: &str) -> BTreeSet<&str> {
        script
            .match_indices('[')
            .filter_map(|(start, _)| {
                let (tag, _) = script[start + 1..].split_once(']')?;
                if !crate::project_model::valid_story_region_tag(tag) {
                    return None;
                }
                // A caption slot does not create a new identity for its page.
                // Zero is the legacy numeric alias for front matter.
                let label = tag.split('.').next()?.trim_start_matches('0');
                (!label.is_empty() && label.bytes().all(|byte| byte.is_ascii_digit()))
                    .then_some(label)
            })
            .collect()
    }

    if crate::project_model::has_story_title(current) != crate::project_model::has_story_title(next)
        || body_labels(current) != body_labels(next)
    {
        return Err("STORY_SCRIPT_STRUCTURE_REQUIRES_EDITOR".into());
    }
    Ok(())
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

    fn reference_image(color: u8) -> crate::local_image_import::PreparedImage {
        let mut output = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(2, 2, image::Rgb([color, 0, 0]))
            .write_to(&mut output, image::ImageFormat::Png)
            .unwrap();
        crate::local_image_import::prepare_image(output.into_inner()).unwrap()
    }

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
    fn style_adoption_updates_only_prompt_and_preserves_existing_reference_bytes() {
        use crate::project_model::{ProjectState, Storyboard, StoryboardCharacter};
        use crate::storyboard_assets::{persist_reference, REFERENCE_DIRECTORY};
        let workspace = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        let old_reference = persist_reference(workspace.path(), reference_image(1)).unwrap();
        let character_reference = persist_reference(workspace.path(), reference_image(2)).unwrap();
        let board = Storyboard {
            source: "Manuscript".into(),
            scenes: [("body".into(), "Forest".into())].into(),
            page_ids: vec!["body".into()],
            style: "Old style".into(),
            references: vec![old_reference.clone()],
            characters: vec![StoryboardCharacter {
                id: "cat".into(),
                name: "Cat".into(),
                description: "A cat".into(),
                reference: Some(character_reference.clone()),
            }],
            ..Default::default()
        };
        let mut state = ProjectState {
            last_modified: "captured-revision".into(),
            storyboard: Some(board.clone()),
            ..ProjectState::default()
        };
        assert!(super::require_project_revision(&state, "stale-revision").is_err());
        assert!(super::require_project_revision(&state, "captured-revision").is_ok());
        super::replace_applied_style(&mut state, "New style".into(), None);
        let updated = state.storyboard.as_ref().unwrap();
        assert_eq!(updated.style, "New style");
        assert_eq!(updated.references, board.references);
        assert_eq!(updated.characters, board.characters);
        assert_eq!(updated.source, board.source);
        assert_eq!(updated.scenes, board.scenes);
        assert_eq!(updated.page_ids, board.page_ids);
        let directory = workspace.path().join(REFERENCE_DIRECTORY);
        assert_eq!(
            std::fs::read(directory.join(old_reference)).unwrap(),
            reference_image(1).bytes
        );
        assert_eq!(
            std::fs::read(directory.join(character_reference)).unwrap(),
            reference_image(2).bytes
        );
        assert_eq!(std::fs::read_dir(directory).unwrap().count(), 2);
    }

    #[test]
    fn preset_sample_switch_and_text_only_keep_all_six_curated_references() {
        use crate::project_model::{ProjectState, Storyboard};
        use crate::storyboard_assets::{persist_reference, reference_path};

        let directory = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        let workspace = directory.path();
        let curated = (1..=6)
            .map(|color| persist_reference(workspace, reference_image(color)).unwrap())
            .collect::<Vec<_>>();
        let legacy = ProjectState {
            last_modified: "legacy-revision".into(),
            storyboard: Some(Storyboard {
                style: "Preset A".into(),
                references: curated.clone(),
                ..Default::default()
            }),
            ..Default::default()
        };
        let first = super::persist_applied_style(
            workspace,
            legacy,
            "legacy-revision",
            "Preset A".into(),
            Some(reference_image(42)),
        )
        .unwrap();
        let a = first.storyboard.as_ref().unwrap();
        let a_sample = a.preset_style_sample.clone().unwrap();
        assert_eq!(a.references, curated);
        assert_eq!(
            a.effective_style_references(),
            std::iter::once(a_sample.clone())
                .chain(curated.iter().take(5).cloned())
                .collect::<Vec<_>>()
        );
        assert_eq!(
            std::fs::read(reference_path(workspace, &a_sample).unwrap()).unwrap(),
            reference_image(42).bytes
        );

        let revision = first.last_modified.clone();
        let second = super::persist_applied_style(
            workspace,
            first,
            &revision,
            "Preset B".into(),
            Some(reference_image(3)),
        )
        .unwrap();
        let b = second.storyboard.as_ref().unwrap();
        assert_eq!(b.style, "Preset B");
        assert_eq!(b.preset_style_sample.as_deref(), Some(curated[2].as_str()));
        assert_eq!(b.references, curated);
        let ordered = b.effective_style_references();
        assert_eq!(ordered.len(), 6);
        assert_eq!(ordered.first(), curated.get(2));
        assert_eq!(
            ordered.iter().filter(|name| *name == &curated[2]).count(),
            1
        );
        assert!(!ordered.contains(&a_sample));

        let revision = second.last_modified.clone();
        let text_only =
            super::persist_applied_style(workspace, second, &revision, "Only words".into(), None)
                .unwrap();
        let board = text_only.storyboard.unwrap();
        assert_eq!(board.style, "Only words");
        assert!(board.preset_style_sample.is_none());
        assert_eq!(board.effective_style_references(), curated);
        for (index, name) in board.references.iter().enumerate() {
            assert_eq!(
                std::fs::read(reference_path(workspace, name).unwrap()).unwrap(),
                reference_image(index as u8 + 1).bytes
            );
        }
    }

    #[test]
    fn preset_sample_staging_rolls_back_only_new_bytes_on_project_write_error() {
        use crate::project_model::ProjectState;
        use crate::storyboard_assets::{persist_reference, REFERENCE_DIRECTORY};

        let directory = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        let workspace = directory.path();
        let existing = persist_reference(workspace, reference_image(7)).unwrap();
        let references = workspace.join(REFERENCE_DIRECTORY);
        let state = ProjectState {
            last_modified: "captured".into(),
            ..Default::default()
        };
        assert!(super::persist_applied_style(
            workspace,
            state.clone(),
            "stale",
            "New preset".into(),
            Some(reference_image(8))
        )
        .is_err());
        assert_eq!(std::fs::read_dir(&references).unwrap().count(), 1);

        // An actual file rename failure after staging must leave no new asset.
        std::fs::create_dir(workspace.join(crate::project_storage::PROJECT_STATE_FILENAME))
            .unwrap();
        assert!(super::persist_applied_style(
            workspace,
            state.clone(),
            "captured",
            "New preset".into(),
            Some(reference_image(8))
        )
        .is_err());
        assert!(super::persist_applied_style(
            workspace,
            state,
            "captured",
            "Deduped preset".into(),
            Some(reference_image(7))
        )
        .is_err());
        assert_eq!(std::fs::read_dir(&references).unwrap().count(), 1);
        assert_eq!(
            std::fs::read(references.join(existing)).unwrap(),
            reference_image(7).bytes
        );
    }

    #[test]
    fn accepts_supported_bilingual_tags() {
        let script = "[封面]\n标题\n\n[Title]\n副标题\n\n[12]\n正文\n\n[作者]\n姓名";
        assert!(validate_story_script(script).is_ok());
    }

    #[test]
    fn legacy_script_replacement_accepts_wording_and_regions_but_guards_physical_shape() {
        let before = "[Cover] Before [Title] Front matter\n[1] One\n[3] Three";
        assert!(super::require_same_story_shape(before,
            "[封面] New [扉页] Title [扉页.2] Subtitle\n[1] New one [1.2] Sidebar\n[3] New three\n[作者] New byline"
        ).is_ok());
        assert!(super::require_same_story_shape(
            "[Cover] Cover [0.2] Caption [01] One [003.2] Three",
            "[Cover] Revised [000.1] Caption [1.1] One [001.3] Sidebar [3] Three",
        )
        .is_ok());
        for changed in [
            "[Title] Title\n[1] One [2] New\n[3] Three",
            "[Title] Title\n[1] One [099.2] New page caption\n[3] Three",
            "[Title] Title\n[1] One",
            "[Title] Title\n[1] One\n[4] Renumbered",
            "[Title] Title\n[1] One\n[04.1] Renumbered caption",
            "[1] One\n[3] Three",
        ] {
            assert_eq!(
                super::require_same_story_shape(before, changed).unwrap_err(),
                "STORY_SCRIPT_STRUCTURE_REQUIRES_EDITOR"
            );
        }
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
