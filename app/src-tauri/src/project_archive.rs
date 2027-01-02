use crate::project_model::{ProjectState, Storyboard, ARTWORK_TRASH_LIMIT};
use crate::project_storage::PROJECT_STATE_FILENAME;
use crate::storyboard_assets::{self, REFERENCE_DIRECTORY};
use serde_json::Value;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;
use uuid::Uuid;
use walkdir::WalkDir;
use zip::write::FileOptions;
use zip::{ZipArchive, ZipWriter};

// Workspace-only provenance for old archives that carried miscellaneous files
// in the physical trash directory without listing them in the manifest.
const LEGACY_UNLISTED_TRASH: &str = ".storybook-legacy-unlisted-trash.json";

fn known_image_filename(filename: &str) -> bool {
    crate::codex_image_edit::valid_image_filename(filename)
        && Path::new(filename)
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|extension| {
                matches!(
                    extension.to_ascii_lowercase().as_str(),
                    "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "tif" | "tiff" | "avif"
                )
            })
}

fn legacy_image_location(name: &str) -> Option<(&str, &str)> {
    let (directory, filename) = name.split_once('/')?;
    (matches!(directory, "trash" | "images") && known_image_filename(filename))
        .then_some((directory, filename))
}

fn retained_project_artwork(state: &ProjectState) -> HashSet<String> {
    let mut retained = state.project_asset_sources();
    retained.extend(
        state
            .source_url_map
            .values()
            .filter(|source| {
                known_image_filename(source) || legacy_image_location(source).is_some()
            })
            .cloned(),
    );
    retained
}

fn raw_trash_names(manifest: &Value) -> HashSet<&str> {
    manifest["trashed_images"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}

fn unlisted_legacy_trash(
    workspace: &Path,
    manifest: &Value,
    retained: &HashSet<String>,
) -> Vec<String> {
    let listed = raw_trash_names(manifest);
    let mut names: Vec<_> = fs::read_dir(workspace.join("trash"))
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|filename| {
            let location = format!("trash/{filename}");
            known_image_filename(filename)
                && !listed.contains(filename.as_str())
                && !listed.contains(location.as_str())
                && !retained.contains(filename)
                && !retained.contains(&location)
                && !workspace.join(filename).exists()
        })
        .collect();
    names.sort();
    names
}

fn legacy_trash_compatibility(
    workspace: &Path,
    manifest: &Value,
    state: &ProjectState,
    retained: &HashSet<String>,
) -> Result<HashSet<String>, String> {
    let mut names: Vec<String> = match fs::read(workspace.join(LEGACY_UNLISTED_TRASH)) {
        Ok(content) => serde_json::from_slice(&content).map_err(|error| error.to_string())?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let names = unlisted_legacy_trash(workspace, manifest, retained);
            if workspace.join("trash").is_dir() {
                let bytes = serde_json::to_vec(&names).map_err(|error| error.to_string())?;
                fs::write(workspace.join(LEGACY_UNLISTED_TRASH), bytes)
                    .map_err(|error| error.to_string())?;
            }
            names
        }
        Err(error) => return Err(error.to_string()),
    };
    names.sort();
    names.dedup();
    let eligible: HashSet<_> = unlisted_legacy_trash(workspace, manifest, retained)
        .into_iter()
        .collect();
    Ok(names
        .into_iter()
        .filter(|filename| eligible.contains(filename))
        .take(ARTWORK_TRASH_LIMIT.saturating_sub(state.trashed_images.len()))
        .collect())
}

pub fn extract(archive_path: &str, workspace_dir: &Path) -> Result<(), String> {
    let file =
        File::open(archive_path).map_err(|error| format!("Failed to open archive: {}", error))?;
    let mut archive =
        ZipArchive::new(file).map_err(|error| format!("Failed to read archive: {}", error))?;

    for index in 0..archive.len() {
        let mut archived_file = archive.by_index(index).map_err(|error| error.to_string())?;
        let Some(enclosed_name) = archived_file.enclosed_name() else {
            continue;
        };
        if enclosed_name == Path::new(LEGACY_UNLISTED_TRASH) {
            continue;
        }
        let output_path = workspace_dir.join(enclosed_name);

        if archived_file.name().ends_with('/') {
            std::fs::create_dir_all(&output_path).map_err(|error| error.to_string())?;
            continue;
        }
        if let Some(parent) = output_path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let mut output_file = File::create(output_path).map_err(|error| error.to_string())?;
        std::io::copy(&mut archived_file, &mut output_file).map_err(|error| error.to_string())?;
    }

    // Capture which legacy files were never managed by the original manifest.
    // Once a listed file expires, shortening the manifest must not turn it
    // into a compatibility file on a later save of the same workspace.
    if let Ok(raw) = fs::read(workspace_dir.join(PROJECT_STATE_FILENAME)) {
        if let Ok(state) = serde_json::from_slice::<ProjectState>(&raw) {
            if let Some(sample) = state
                .storyboard
                .as_ref()
                .and_then(|board| board.preset_style_sample.as_deref())
            {
                storyboard_assets::verify_preset_sample(workspace_dir, sample)?;
            }
            if workspace_dir.join("trash").is_dir() {
                if let Ok(manifest) = serde_json::from_slice::<Value>(&raw) {
                    let names = unlisted_legacy_trash(
                        workspace_dir,
                        &manifest,
                        &retained_project_artwork(&state),
                    );
                    let bytes = serde_json::to_vec(&names).map_err(|error| error.to_string())?;
                    fs::write(workspace_dir.join(LEGACY_UNLISTED_TRASH), bytes)
                        .map_err(|error| error.to_string())?;
                }
            }
        }
    }

    Ok(())
}

pub fn write(
    workspace_dir: &Path,
    target_path: &str,
    storyboard: Option<&Storyboard>,
    on_progress: impl FnMut(usize, usize),
) -> Result<(), String> {
    write_archive(workspace_dir, target_path, storyboard, on_progress, false)
}

pub(crate) fn write_new(
    workspace_dir: &Path,
    target_path: &str,
    storyboard: Option<&Storyboard>,
) -> Result<(), String> {
    write_archive(workspace_dir, target_path, storyboard, |_, _| {}, true)
}

fn write_archive(
    workspace_dir: &Path,
    target_path: &str,
    storyboard: Option<&Storyboard>,
    mut on_progress: impl FnMut(usize, usize),
    create_only: bool,
) -> Result<(), String> {
    let state = crate::project_storage::load_state(workspace_dir)?;
    let raw =
        fs::read(workspace_dir.join(PROJECT_STATE_FILENAME)).map_err(|error| error.to_string())?;
    let mut manifest: Value = serde_json::from_slice(&raw).map_err(|error| error.to_string())?;
    let mut retained = retained_project_artwork(&state);
    retained.extend(state.trashed_images.iter().cloned());
    let pinned = crate::project_versions::portable_assets(workspace_dir)?;
    retained.extend(pinned.iter().cloned());
    let legacy_compatibility =
        legacy_trash_compatibility(workspace_dir, &manifest, &state, &retained)?;
    let normalized_trash =
        serde_json::to_value(&state.trashed_images).map_err(|error| error.to_string())?;
    let mut manifest_changed = manifest["trashed_images"] != normalized_trash;
    if manifest_changed {
        manifest["trashed_images"] = normalized_trash;
    }
    let baselines = state
        .storyboard
        .as_ref()
        .map(|board| &board.illustration_baselines)
        .filter(|baselines| !baselines.is_empty());
    if let Some(stored_board) = manifest
        .get_mut("storyboard")
        .and_then(Value::as_object_mut)
    {
        match baselines {
            Some(baselines) => {
                let normalized =
                    serde_json::to_value(baselines).map_err(|error| error.to_string())?;
                if stored_board.get("illustration_baselines") != Some(&normalized) {
                    stored_board.insert("illustration_baselines".into(), normalized);
                    manifest_changed = true;
                }
            }
            None => manifest_changed |= stored_board.remove("illustration_baselines").is_some(),
        }
    }
    let archived_manifest = if manifest_changed {
        serde_json::to_vec_pretty(&manifest).map_err(|error| error.to_string())?
    } else {
        raw
    };
    for composition in state.page_compositions.values() {
        for filename in composition
            .image_regions
            .iter()
            .filter_map(|region| region.source.as_deref())
            .chain(composition.decoration_sources())
        {
            if !std::fs::symlink_metadata(workspace_dir.join(filename))
                .is_ok_and(|metadata| metadata.file_type().is_file())
            {
                return Err("PAGE_REGION_ARTWORK_MISSING".into());
            }
        }
    }
    let mut references: HashSet<&str> = pinned
        .iter()
        .map(String::as_str)
        .filter(|name| storyboard_assets::is_reference_filename(name))
        .collect();
    if let Some(baselines) = baselines {
        for baseline in baselines.values().flat_map(|page| page.values()) {
            let filename = baseline.reference.as_str();
            if references.insert(filename) {
                storyboard_assets::verify_reference_digest(
                    workspace_dir,
                    filename,
                    "STORYBOARD_REFERENCE_INVALID",
                )?;
            }
        }
    }
    if let Some(storyboard) = state.storyboard.as_ref().or(storyboard) {
        storyboard_assets::validate_characters(&storyboard.characters)?;
        if let Some(sample) = storyboard.preset_style_sample.as_deref() {
            storyboard_assets::verify_preset_sample(workspace_dir, sample)?;
            references.insert(sample);
        }
        for filename in storyboard
            .characters
            .iter()
            .filter_map(|character| character.reference.as_deref())
        {
            if references.insert(filename) {
                storyboard_assets::reference_path(workspace_dir, filename)?;
            }
        }
        references.extend(
            storyboard
                .references
                .iter()
                .map(String::as_str)
                .filter(|filename| storyboard_assets::is_reference_filename(filename)),
        );
    }

    let temp_path = format!("{}.{}.tmp", target_path, Uuid::new_v4());
    let file = File::create(&temp_path)
        .map_err(|error| format!("Failed to create temp file: {}", error))?;
    let mut zip = ZipWriter::new(file);
    let options = FileOptions::<()>::default()
        .compression_method(zip::CompressionMethod::Stored)
        .unix_permissions(0o755);
    let entries: Vec<_> = WalkDir::new(workspace_dir)
        .into_iter()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let relative = entry.path().strip_prefix(workspace_dir).ok()?;
            let name = relative.to_string_lossy().replace('\\', "/");
            if entry.file_type().is_symlink()
                || name.contains(".DS_Store")
                || name == "codex-candidates"
                || name.starts_with("codex-candidates/")
                || name == LEGACY_UNLISTED_TRASH
            {
                return None;
            }
            if let Some(filename) = name
                .strip_prefix(REFERENCE_DIRECTORY)
                .and_then(|value| value.strip_prefix('/'))
            {
                if !entry.file_type().is_file() || !references.contains(filename) {
                    return None;
                }
            }
            if entry.file_type().is_file() {
                if known_image_filename(&name) && !retained.contains(&name) {
                    return None;
                }
                if let Some((directory, filename)) = legacy_image_location(&name) {
                    if !retained.contains(&name)
                        && !(retained.contains(filename) && !workspace_dir.join(filename).is_file())
                        && !(directory == "trash" && legacy_compatibility.contains(filename))
                    {
                        return None;
                    }
                }
            }
            Some((entry, name))
        })
        .collect();
    let total = entries.len();
    for (index, (entry, name)) in entries.into_iter().enumerate() {
        let path = entry.path();
        let result = if path.is_file() {
            zip.start_file(&name, options)
                .map_err(|error| format!("Failed to start zip file {}: {}", name, error))
                .and_then(|_| {
                    if name == PROJECT_STATE_FILENAME {
                        zip.write_all(&archived_manifest)
                            .map_err(|error| error.to_string())
                    } else {
                        let mut input = File::open(path)
                            .map_err(|error| format!("Failed to open file {}: {}", name, error))?;
                        std::io::copy(&mut input, &mut zip)
                            .map(|_| ())
                            .map_err(|error| format!("Failed to copy file {}: {}", name, error))
                    }
                })
        } else if path.is_dir() && !name.is_empty() {
            zip.add_directory(&name, options)
                .map_err(|error| format!("Failed to add directory {}: {}", name, error))
        } else {
            Ok(())
        };

        if let Err(error) = result {
            let _ = std::fs::remove_file(&temp_path);
            return Err(error);
        }

        if total > 0 && (index % 10 == 0 || index == total - 1) {
            on_progress(index + 1, total);
        }
    }

    if let Err(error) = zip.finish() {
        let _ = std::fs::remove_file(&temp_path);
        return Err(format!("Failed to finish zip: {}", error));
    }

    if create_only {
        let published = fs::hard_link(&temp_path, target_path);
        let _ = fs::remove_file(&temp_path);
        return published.map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "VERSION_HISTORY_EXPORT_EXISTS".into()
            } else {
                format!("VERSION_HISTORY_IO|{error}")
            }
        });
    }
    fs::rename(&temp_path, target_path)
        .map_err(|error| format!("Failed to atomic rename project file: {}", error))
}

#[cfg(test)]
mod tests {
    use super::{extract, write};
    use std::fs;
    use uuid::Uuid;

    #[test]
    fn project_archive_round_trips_workspace_files() {
        let root = std::env::temp_dir().join(format!("storybook-archive-{}", Uuid::new_v4()));
        let source = root.join("source");
        let extracted = root.join("extracted");
        let archive = root.join("project.scproj");
        fs::create_dir_all(source.join("trash")).unwrap();
        fs::create_dir_all(source.join("codex-candidates")).unwrap();
        let fixture = include_bytes!("../../../fixtures/project-v2.json");
        fs::write(source.join("project.json"), fixture).unwrap();
        fs::write(source.join("cover.png"), b"image-bytes").unwrap();
        fs::write(source.join("page-1.png"), b"page-bytes").unwrap();
        fs::write(source.join("trash").join("old.png"), b"trash-bytes").unwrap();
        fs::write(
            source.join("codex-candidates").join("preview.png"),
            b"candidate-bytes",
        )
        .unwrap();

        let mut final_progress = None;
        write(
            &source,
            archive.to_str().unwrap(),
            None,
            |current, total| {
                final_progress = Some((current, total));
            },
        )
        .unwrap();
        fs::create_dir_all(&extracted).unwrap();
        extract(archive.to_str().unwrap(), &extracted).unwrap();

        assert_eq!(fs::read(extracted.join("project.json")).unwrap(), fixture);
        let state = crate::project_storage::load_state(&extracted).unwrap();
        assert_eq!(
            state.schema_version,
            Some(crate::project_model::ProjectSchemaVersion::Legacy(2))
        );
        assert!(state.storyboard.is_none());
        assert_eq!(state.visible_images, ["cover.png", "page-1.png"]);
        assert!(state
            .story_script(Some("en"))
            .unwrap()
            .contains("First page"));
        assert_eq!(
            fs::read(extracted.join("cover.png")).unwrap(),
            b"image-bytes"
        );
        assert_eq!(
            fs::read(extracted.join("trash").join("old.png")).unwrap(),
            b"trash-bytes"
        );
        assert!(!extracted.join("codex-candidates").exists());
        assert!(final_progress.is_some_and(|(current, total)| current == total));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn preset_sample_archive_reopens_without_a_library_and_keeps_curated_references() {
        use crate::local_image_import::prepare_image;
        use crate::project_model::{ProjectState, Storyboard};
        use crate::project_storage::{load_state, save_state};
        use crate::storyboard_assets::{persist_reference, reference_path};

        let directory = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        let workspace = directory.path().join("book-workspace");
        let reopened = directory.path().join("reopened");
        fs::create_dir(&workspace).unwrap();
        fs::create_dir(&reopened).unwrap();
        let png = |color| {
            let mut output = std::io::Cursor::new(Vec::new());
            image::RgbImage::from_pixel(3, 3, image::Rgb([color, 0, 0]))
                .write_to(&mut output, image::ImageFormat::Png)
                .unwrap();
            output.into_inner()
        };
        let store =
            |color| persist_reference(&workspace, prepare_image(png(color)).unwrap()).unwrap();
        let curated = (1..=6).map(store).collect::<Vec<_>>();
        let sample = store(32);
        let unrelated_fitting_input = store(203);
        let state = ProjectState {
            storyboard: Some(Storyboard {
                style: "A new style".into(),
                references: curated.clone(),
                preset_style_sample: Some(sample.clone()),
                ..Default::default()
            }),
            ..Default::default()
        };
        save_state(&workspace, &state).unwrap();
        let archive = directory.path().join("project.scproj");
        write(&workspace, archive.to_str().unwrap(), None, |_, _| {}).unwrap();
        extract(archive.to_str().unwrap(), &reopened).unwrap();

        let board = load_state(&reopened).unwrap().storyboard.unwrap();
        assert_eq!(board.style, "A new style");
        assert_eq!(board.preset_style_sample.as_deref(), Some(sample.as_str()));
        assert_eq!(board.references, curated);
        assert_eq!(board.effective_style_references().first(), Some(&sample));
        assert_eq!(
            fs::read(reference_path(&reopened, &sample).unwrap()).unwrap(),
            png(32)
        );
        for (index, name) in curated.iter().enumerate() {
            assert_eq!(
                fs::read(reference_path(&reopened, name).unwrap()).unwrap(),
                png(index as u8 + 1)
            );
        }
        assert!(reference_path(&reopened, &unrelated_fitting_input).is_err());

        fs::write(reference_path(&reopened, &sample).unwrap(), png(33)).unwrap();
        let damaged = directory.path().join("damaged.scproj");
        assert_eq!(
            write(&reopened, damaged.to_str().unwrap(), None, |_, _| {}).unwrap_err(),
            "STYLE_PROFILE_HASH_MISMATCH"
        );
        assert!(!damaged.exists());
    }

    #[test]
    fn illustration_baseline_archive_keeps_exact_bytes_after_original_trash_expiry_and_save_as() {
        use crate::local_image_import::prepare_clipboard;
        use crate::project_model::{ProjectState, LEGACY_ILLUSTRATION_SLOT};
        use crate::project_storage::PROJECT_STATE_FILENAME;
        use crate::storyboard_assets::{persist_reference, reference_path};
        use serde_json::{json, Value};

        let root = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        let workspace = root.path().join("workspace");
        let reopened = root.path().join("reopened");
        let copy = root.path().join("saved-as");
        fs::create_dir(&workspace).unwrap();
        let pinned = prepare_clipboard(1, 1, &[10, 42, 84, 255]).unwrap();
        let pinned_bytes = pinned.bytes.clone();
        let reference = persist_reference(&workspace, pinned).unwrap();
        let staged_only = persist_reference(
            &workspace,
            prepare_clipboard(1, 1, &[20, 1, 0, 255]).unwrap(),
        )
        .unwrap();
        let retired = persist_reference(
            &workspace,
            prepare_clipboard(1, 1, &[30, 2, 0, 255]).unwrap(),
        )
        .unwrap();
        fs::write(workspace.join("pinned-original.png"), &pinned_bytes).unwrap();
        fs::write(workspace.join("current.png"), &pinned_bytes).unwrap();
        let mut state = ProjectState::default();
        state.visible_images = vec!["current.png".into()];
        state.trashed_images = std::iter::once("pinned-original.png".to_owned())
            .chain((0..30).map(|i| format!("old-{i}.png")))
            .collect();
        let mut manifest = serde_json::to_value(state).unwrap();
        manifest["storyboard"] = json!({
            "page_ids": ["cover"],
            "illustration_baselines": {
                "cover": { "@page": {"reference": reference, "accepted_changes": ["Keep the door green."], "accepted_restyle": true } },
                "removed": { "@page": {"reference": retired } }
            }
        });
        fs::write(
            workspace.join(PROJECT_STATE_FILENAME),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        let archive = root.path().join("project.scproj");
        write(&workspace, archive.to_str().unwrap(), None, |_, _| {}).unwrap();
        extract(archive.to_str().unwrap(), &reopened).unwrap();
        let archive_copy = root.path().join("second-name.scproj");
        write(&reopened, archive_copy.to_str().unwrap(), None, |_, _| {}).unwrap();
        extract(archive_copy.to_str().unwrap(), &copy).unwrap();

        let archived = fs::read(copy.join(PROJECT_STATE_FILENAME)).unwrap();
        let actual: Value = serde_json::from_slice(&archived).unwrap();
        assert!(actual["storyboard"]["illustration_baselines"]
            .get("removed")
            .is_none());
        assert!(actual["storyboard"]["illustration_baselines"]["cover"]
            .get(LEGACY_ILLUSTRATION_SLOT)
            .is_some());
        let opened = crate::project_storage::load_state(&copy).unwrap();
        let board = opened.storyboard.unwrap();
        let pin = board.illustration_baseline("cover", None).unwrap();
        assert_eq!(pin.reference, reference);
        assert_eq!(pin.accepted_changes, ["Keep the door green."]);
        assert!(pin.accepted_restyle);
        assert!(board.effective_style_references().is_empty());
        assert!(!copy.join("pinned-original.png").exists());
        let path = reference_path(&copy, &reference).unwrap();
        assert_eq!(fs::read(&path).unwrap(), pinned_bytes);
        assert!(reference_path(&copy, &staged_only).is_err());
        assert!(reference_path(&copy, &retired).is_err());

        fs::write(path, b"corrupted pin").unwrap();
        let damaged_path = root.path().join("damaged.scproj");
        assert!(write(&copy, damaged_path.to_str().unwrap(), None, |_, _| {}).is_err());
        assert!(!damaged_path.exists());
    }

    #[test]
    fn archive_retains_live_artwork_recent_trash_and_legacy_references_without_expired_bytes() {
        use crate::project_model::{ProjectState, Storyboard};
        let root =
            std::env::temp_dir().join(format!("storybook-retained-archive-{}", Uuid::new_v4()));
        let source = root.join("source");
        let first_archive = root.join("first.scproj");
        let extracted = root.join("extracted");
        fs::create_dir_all(source.join("trash")).unwrap();
        fs::create_dir_all(&extracted).unwrap();
        let mut state = ProjectState::default();
        state.visible_images = vec!["shared.png".into(), "shared.png".into()];
        state.storyboard = Some(Storyboard {
            page_ids: vec!["cover".into(), "body".into()],
            references: vec!["style.png".into()],
            ..Default::default()
        });
        state
            .source_url_map
            .insert("legacy-source".into(), "mapped.png".into());
        state.trashed_images.push("expired-legacy.png".into());
        state
            .trashed_images
            .extend((0..34).map(|index| format!("old-{index}.png")));
        state.trashed_images.push("recent-legacy.png".into());
        // Use an older unnormalized manifest and prove the first new archive
        // publishes a bounded list even if the workspace has not been rewritten.
        let mut manifest = serde_json::to_value(&state).unwrap();
        manifest["legacy-note"] = serde_json::json!({"retain": true});
        fs::write(
            source.join("project.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        for filename in [
            "shared.png",
            "style.png",
            "mapped.png",
            "unused.png",
            "notes.txt",
        ] {
            fs::write(source.join(filename), filename.as_bytes()).unwrap();
        }
        for index in 0..34 {
            let filename = format!("old-{index}.png");
            fs::write(source.join(&filename), filename.as_bytes()).unwrap();
        }
        for filename in [
            "expired-legacy.png",
            "recent-legacy.png",
            "unknown.png",
            "old-notes.txt",
        ] {
            fs::write(source.join("trash").join(filename), filename.as_bytes()).unwrap();
        }
        write(
            &source,
            first_archive.to_str().unwrap(),
            state.storyboard.as_ref(),
            |_, _| {},
        )
        .unwrap();
        extract(first_archive.to_str().unwrap(), &extracted).unwrap();
        let archived = crate::project_storage::load_state(&extracted).unwrap();
        assert_eq!(archived.trashed_images.len(), 30);
        assert_eq!(archived.trashed_images.first().unwrap(), "old-5.png");
        assert_eq!(archived.trashed_images.last().unwrap(), "recent-legacy.png");
        let archived_manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(extracted.join("project.json")).unwrap()).unwrap();
        assert_eq!(
            archived_manifest["trashed_images"]
                .as_array()
                .unwrap()
                .len(),
            30
        );
        assert_eq!(archived_manifest["legacy-note"]["retain"], true);
        for filename in [
            "shared.png",
            "style.png",
            "mapped.png",
            "old-5.png",
            "old-33.png",
            "notes.txt",
            "trash/recent-legacy.png",
            "trash/old-notes.txt",
        ] {
            assert!(extracted.join(filename).is_file(), "missing {filename}");
        }
        for filename in [
            "unused.png",
            "old-0.png",
            "old-4.png",
            "trash/expired-legacy.png",
            "trash/unknown.png",
        ] {
            assert!(!extracted.join(filename).exists(), "retained {filename}");
            assert!(
                source.join(filename).is_file(),
                "deleted working history {filename}"
            );
        }

        let second_archive = root.join("second.scproj");
        let second = root.join("second");
        fs::create_dir_all(&second).unwrap();
        state.trashed_images = vec!["recent-legacy.png".into()];
        crate::project_storage::save_state(&source, &state).unwrap();
        write(
            &source,
            second_archive.to_str().unwrap(),
            state.storyboard.as_ref(),
            |_, _| {},
        )
        .unwrap();
        extract(second_archive.to_str().unwrap(), &second).unwrap();
        assert!(second.join("trash/unknown.png").is_file());
        assert!(second.join("trash/recent-legacy.png").is_file());
        assert!(!second.join("trash/expired-legacy.png").exists());
        assert!(!second.join("old-5.png").exists());
        assert_eq!(
            crate::project_storage::load_state(&second)
                .unwrap()
                .trashed_images,
            ["recent-legacy.png"]
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn project_archive_round_trips_all_image_regions_and_independent_caption_slots() {
        use crate::project_model::{PageLayoutPreset, ProjectState};
        let root =
            std::env::temp_dir().join(format!("storybook-composed-archive-{}", Uuid::new_v4()));
        let source = root.join("source");
        let extracted = root.join("extracted");
        let archive = root.join("project.scproj");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&extracted).unwrap();
        let mut state = ProjectState::new_storybook(None).unwrap();
        let page_id = state.storyboard.as_ref().unwrap().page_ids[0].clone();
        state
            .set_page_layout(&page_id, PageLayoutPreset::Columns)
            .unwrap();
        state
            .adopt_page_region_artwork(&page_id, "image-1", "left.png", Some("First scene"))
            .unwrap();
        state
            .adopt_page_region_artwork(&page_id, "image-2", "right.png", Some("Second scene"))
            .unwrap();
        state.apply_page_region_edits(&page_id, None, &serde_json::from_value::<Vec<_>>(serde_json::json!([
            {"id":"text-2","kind":"text","action":"update","text":"Independent caption","style":{"font_size":28}}
        ])).unwrap()).unwrap();
        crate::project_storage::save_state(&source, &state).unwrap();
        fs::write(source.join("left.png"), b"left-artwork").unwrap();
        let missing = write(
            &source,
            archive.to_str().unwrap(),
            state.storyboard.as_ref(),
            |_, _| {},
        )
        .unwrap_err();
        assert_eq!(missing, "PAGE_REGION_ARTWORK_MISSING");
        fs::write(source.join("right.png"), b"right-artwork").unwrap();
        write(
            &source,
            archive.to_str().unwrap(),
            state.storyboard.as_ref(),
            |_, _| {},
        )
        .unwrap();
        extract(archive.to_str().unwrap(), &extracted).unwrap();
        let restored = crate::project_storage::load_state(&extracted).unwrap();
        assert_eq!(restored.visible_images[0], "left.png");
        let composition = restored.page_composition(&page_id, None).unwrap();
        assert_eq!(
            composition.image_regions[1].source.as_deref(),
            Some("right.png")
        );
        let text = composition
            .text_regions
            .iter()
            .find(|region| region.slot == 2)
            .unwrap();
        assert_eq!(
            restored.page_region_text(&page_id, text, None).unwrap(),
            "Independent caption"
        );
        assert_eq!(
            fs::read(extracted.join("right.png")).unwrap(),
            b"right-artwork"
        );
        fs::remove_dir_all(root).unwrap();
    }
}
