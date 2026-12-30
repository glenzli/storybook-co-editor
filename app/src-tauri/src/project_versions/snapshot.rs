use crate::project_model::{
    story_has_title, story_page_captions, ProjectState, RegionTextOverride,
};
use crate::storyboard_assets::{is_reference_filename, project_page_ids, REFERENCE_DIRECTORY};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use uuid::Uuid;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum VersionKind {
    Edit,
    Structure,
    Raw,
    Restore,
    Checkpoint,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct PageChange {
    pub page_id: String,
    pub before: Option<usize>,
    pub after: Option<usize>,
    pub content_changed: bool,
}

fn region_overrides<'a>(
    entries: &'a HashMap<String, RegionTextOverride>,
    prefix: &str,
) -> BTreeMap<&'a str, &'a RegionTextOverride> {
    entries
        .iter()
        .filter(|(key, _)| key.starts_with(prefix))
        .map(|(key, value)| (key.as_str(), value))
        .collect()
}

fn page_content(state: &ProjectState, ids: &[String]) -> BTreeMap<String, (usize, Value)> {
    let board = state.storyboard.as_ref();
    let editions: BTreeMap<_, _> = state
        .languages
        .iter()
        .map(|(tag, edition)| (tag, (edition, story_page_captions(&edition.script))))
        .collect();
    let legacy = state.global_script.as_deref().map(story_page_captions);
    ids.iter()
        .enumerate()
        .map(|(index, id)| {
            let key = index.to_string();
            let prefix = format!("{id}/");
            let editions: BTreeMap<_, _> = editions
                .iter()
                .map(|(tag, (content, captions))| {
                    let settings = if index == 0 {
                        &content.cover_text_settings
                    } else if index == 1 && story_has_title(&content.script) {
                        &content.title_text_settings
                    } else {
                        &content.inner_text_settings
                    };
                    (
                        tag,
                        json!([
                            captions.get(&index),
                            content.page_text_overrides.get(&key),
                            region_overrides(&content.region_text_overrides, &prefix),
                            settings,
                            (index == 0).then_some(&content.author_text_settings),
                        ]),
                    )
                })
                .collect();
            (
                id.clone(),
                (
                    index,
                    json!([
                        state.visible_images.get(index),
                        state.page_compositions.get(id),
                        state.page_settings.get(&key),
                        state.image_adjustments.get(&key),
                        board.and_then(|board| board.scenes.get(id)),
                        board.and_then(|board| board.illustration_continuity.get(id)),
                        board.and_then(|board| board.illustration_baselines.get(id)),
                        state.canvas_width,
                        state.canvas_height,
                        editions,
                        legacy.as_ref().and_then(|pages| pages.get(&index)),
                        state
                            .page_text_overrides
                            .as_ref()
                            .and_then(|values| values.get(&key)),
                        state
                            .region_text_overrides
                            .as_ref()
                            .map(|entries| region_overrides(entries, &prefix)),
                        state.print_settings.has_back_cover && index + 1 == ids.len(),
                    ]),
                ),
            )
        })
        .collect()
}

pub(super) fn changes(
    before: &ProjectState,
    after: &ProjectState,
) -> Option<(VersionKind, Vec<PageChange>)> {
    if before.last_modified == after.last_modified {
        return None;
    }
    let left_ids = project_page_ids(before);
    let right_ids = project_page_ids(after);
    let kind = if left_ids == right_ids {
        VersionKind::Edit
    } else {
        VersionKind::Structure
    };
    let left = page_content(before, &left_ids);
    let right = page_content(after, &right_ids);
    let pages: BTreeSet<_> = left.keys().chain(right.keys()).collect();
    let changes = pages
        .into_iter()
        .filter_map(|id| {
            let prior = left.get(id);
            let next = right.get(id);
            let content_changed = prior.map(|(_, value)| value) != next.map(|(_, value)| value);
            let before = prior.map(|(index, _)| *index);
            let after = next.map(|(index, _)| *index);
            (content_changed || before != after).then(|| PageChange {
                page_id: id.clone(),
                before,
                after,
                content_changed,
            })
        })
        .collect();
    Some((kind, changes))
}

#[derive(Serialize, Deserialize)]
pub(super) struct Snapshot {
    pub state: ProjectState,
    /// Original source names map to immutable, content-addressed objects.
    pub assets: BTreeMap<String, String>,
}

pub(super) fn sources(state: &ProjectState, page_id: Option<&str>) -> BTreeSet<String> {
    let Some(page_id) = page_id else {
        let mut sources: BTreeSet<_> = state.active_artwork_sources().into_iter().collect();
        if let Some(board) = &state.storyboard {
            sources.extend(board.references.iter().cloned());
            sources.extend(board.preset_style_sample.iter().cloned());
            sources.extend(
                board
                    .characters
                    .iter()
                    .filter_map(|value| value.reference.clone()),
            );
            sources.extend(
                board
                    .illustration_baselines
                    .values()
                    .flat_map(|entries| entries.values().map(|entry| entry.reference.clone())),
            );
        }
        return sources;
    };
    let mut sources = BTreeSet::new();
    if let Some(page) = state.page_compositions.get(page_id) {
        sources.extend(
            page.image_regions
                .iter()
                .filter_map(|region| region.source.clone()),
        );
    } else if let Some(index) = project_page_ids(state).iter().position(|id| id == page_id) {
        if let Some(source) = state
            .visible_images
            .get(index)
            .filter(|source| !source.is_empty() && !source.starts_with("blank://"))
        {
            sources.insert(source.clone());
        }
    }
    if let Some(board) = &state.storyboard {
        if let Some(entries) = board.illustration_baselines.get(page_id) {
            sources.extend(entries.values().map(|entry| entry.reference.clone()));
        }
    }
    sources
}

fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', '\0', ':'])
        && !name.chars().any(char::is_control)
}

fn image_extension(name: &str) -> Option<String> {
    let extension = Path::new(name).extension()?.to_str()?.to_ascii_lowercase();
    matches!(
        extension.as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "tif" | "tiff" | "avif"
    )
    .then_some(extension)
}

fn is_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file())
}

fn source_path(workspace: &Path, source: &str) -> Option<PathBuf> {
    let (folder, name) = source.split_once('/').unwrap_or(("", source));
    if !safe_name(name) || image_extension(name).is_none() {
        return None;
    }
    if is_reference_filename(name) && matches!(folder, "" | REFERENCE_DIRECTORY) {
        let path = workspace.join(REFERENCE_DIRECTORY);
        return (fs::symlink_metadata(&path).is_ok_and(|metadata| metadata.is_dir())
            && is_file(&path.join(name)))
        .then(|| path.join(name));
    }
    if !matches!(folder, "" | "images" | "trash") {
        return None;
    }
    let roots: &[&str] = if folder.is_empty() {
        &["", "images", "trash"]
    } else {
        &[folder]
    };
    roots.iter().find_map(|folder| {
        let directory = workspace.join(folder);
        if !fs::symlink_metadata(&directory).is_ok_and(|metadata| metadata.is_dir()) {
            return None;
        }
        let path = directory.join(name);
        is_file(&path).then_some(path)
    })
}

fn digest(path: &Path) -> io::Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

fn copy_object(source: &Path, destination: &Path, link: bool) -> io::Result<()> {
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent)?;
    }
    if link && fs::hard_link(source, destination).is_ok() {
        return Ok(());
    }
    let temporary = destination.with_file_name(format!(".history-{}", Uuid::new_v4()));
    let result = fs::copy(source, &temporary).and_then(|_| fs::rename(&temporary, destination));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

pub(super) fn valid_object(name: &str) -> bool {
    if is_reference_filename(name) {
        return true;
    }
    let Some((hash, _)) = name.split_once('.') else {
        return false;
    };
    hash.len() == 64
        && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
        && image_extension(name).is_some()
        && safe_name(name)
}

#[derive(Default)]
pub(super) struct ObjectCache {
    sources: HashMap<PathBuf, (SystemTime, u64, String)>,
}

impl ObjectCache {
    pub fn capture(
        &mut self,
        workspace: &Path,
        pool: &Path,
        names: BTreeSet<String>,
    ) -> Result<BTreeMap<String, String>, String> {
        let mut aliases = BTreeMap::new();
        for source in names {
            // Compatibility permits an already-missing legacy image in an existing book.
            // Preview and restoration report missing files when the relevant page is used.
            let Some(path) = source_path(workspace, &source) else {
                continue;
            };
            let metadata = fs::metadata(&path).map_err(super::io_error)?;
            let timestamp = metadata.modified().map_err(super::io_error)?;
            let object = match self.sources.get(&path) {
                Some((previous, size, object))
                    if *previous == timestamp && *size == metadata.len() =>
                {
                    object.clone()
                }
                _ => {
                    let hash = digest(&path).map_err(super::io_error)?;
                    let name = path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .ok_or("VERSION_HISTORY_ASSET_INVALID")?;
                    let extension = image_extension(name).ok_or("VERSION_HISTORY_ASSET_INVALID")?;
                    let object = if is_reference_filename(name) {
                        // Reference formats already have a mandatory content hash.
                        if !name.contains(&hash) {
                            return Err("VERSION_HISTORY_ASSET_INVALID".into());
                        }
                        name.to_string()
                    } else {
                        format!("{hash}.{extension}")
                    };
                    self.sources
                        .insert(path.clone(), (timestamp, metadata.len(), object.clone()));
                    object
                }
            };
            let destination = pool.join(&object);
            if !is_file(&destination) {
                copy_object(&path, &destination, false).map_err(super::io_error)?;
            }
            aliases.insert(source, object);
        }
        Ok(aliases)
    }

    pub fn clear(&mut self) {
        self.sources.clear();
    }
}

fn apply_aliases(state: &mut ProjectState, aliases: &BTreeMap<String, String>) {
    let replace = |name: &mut String| {
        if let Some(alias) = aliases.get(name) {
            *name = alias.clone();
        }
    };
    state.visible_images.iter_mut().for_each(replace);
    state.source_url_map.values_mut().for_each(replace);
    for page in state.page_compositions.values_mut() {
        page.image_regions
            .iter_mut()
            .filter_map(|region| region.source.as_mut())
            .for_each(replace);
    }
    if let Some(board) = &mut state.storyboard {
        board.references.iter_mut().for_each(replace);
        board.preset_style_sample.iter_mut().for_each(replace);
        board
            .characters
            .iter_mut()
            .filter_map(|character| character.reference.as_mut())
            .for_each(replace);
        board
            .illustration_continuity
            .values_mut()
            .flat_map(|entries| entries.values_mut())
            .for_each(|entry| replace(&mut entry.image));
        board
            .illustration_baselines
            .values_mut()
            .flat_map(|entries| entries.values_mut())
            .for_each(|entry| replace(&mut entry.reference));
    }
}

impl Snapshot {
    pub fn materialize(
        &self,
        lookup: &Path,
        workspace: &Path,
        names: BTreeSet<String>,
        portable: bool,
        strict: bool,
    ) -> Result<(ProjectState, Vec<String>), String> {
        let mut missing = Vec::new();
        let mut applied = BTreeMap::new();
        for source in names {
            let Some(object) = self.assets.get(&source).filter(|name| {
                valid_object(name)
                    || (portable && safe_name(name) && image_extension(name).is_some())
            }) else {
                missing.push(source);
                continue;
            };
            let reference = is_reference_filename(object);
            let input = if portable && reference {
                lookup.join(REFERENCE_DIRECTORY).join(object)
            } else {
                lookup.join(object)
            };
            if !is_file(&input) {
                missing.push(source);
                continue;
            }
            let filename = if portable {
                object.clone()
            } else if !reference
                && safe_name(&source)
                && source_path(workspace, &source).is_some_and(|path| {
                    source == *object || digest(&path).is_ok_and(|hash| object.starts_with(&hash))
                })
            {
                source.clone()
            } else {
                object.clone()
            };
            let destination = if reference {
                workspace.join(REFERENCE_DIRECTORY).join(&filename)
            } else {
                workspace.join(&filename)
            };
            if destination != input && !is_file(&destination) {
                copy_object(&input, &destination, true).map_err(super::io_error)?;
            }
            applied.insert(source, filename);
        }
        if strict && !missing.is_empty() {
            return Err("VERSION_HISTORY_ASSET_MISSING".into());
        }
        let mut state = self.state.clone();
        state.trashed_images.clear();
        apply_aliases(&mut state, &applied);
        Ok((state, missing))
    }
}

pub(super) fn frame_sources(
    state: &ProjectState,
    page_id: &str,
    region_id: &str,
) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    if let Some(page) = state.page_compositions.get(page_id) {
        names.extend(
            page.image_regions
                .iter()
                .find(|region| region.id == region_id)
                .and_then(|region| region.source.clone()),
        );
    } else {
        return sources(state, Some(page_id));
    }
    if let Some(baseline) = state
        .storyboard
        .as_ref()
        .and_then(|board| board.illustration_baseline(page_id, Some(region_id)))
    {
        names.insert(baseline.reference.clone());
    }
    names
}

/// A portable page pin retains the old position and neighboring IDs for
/// recovery while carrying only that page's private book contents.
pub(super) fn retain_one_page(state: &mut ProjectState, page_id: &str) -> Result<(), String> {
    let ids = project_page_ids(state);
    let index = ids
        .iter()
        .position(|id| id == page_id)
        .ok_or("PAGE_NOT_FOUND")?;
    let key = index.to_string();
    let prefix = format!("{page_id}/");
    let one_script = |script: &str| {
        let has_title = story_has_title(script);
        let mut snapshot = String::new();
        let pages = story_page_captions(script);
        if index != 0 {
            snapshot.push_str("[Cover]\n\n");
        }
        if has_title && index != 1 {
            snapshot.push_str("[Title]\n\n");
        }
        let label = if index == 0 {
            "Cover".into()
        } else if index == 1 && has_title {
            "Title".into()
        } else {
            (index - usize::from(has_title)).to_string()
        };
        if let Some(captions) = pages.get(&index) {
            use std::fmt::Write;
            for (slot, caption) in captions {
                match slot {
                    0 => {
                        let _ = writeln!(snapshot, "[Author]\n{caption}\n");
                    }
                    1 => {
                        let _ = writeln!(snapshot, "[{label}]\n{caption}\n");
                    }
                    _ => {
                        let _ = writeln!(snapshot, "[{label}.{slot}]\n{caption}\n");
                    }
                }
            }
        } else if index == 1 && has_title {
            snapshot.push_str("[Title]\n\n");
        }
        snapshot
    };
    for (i, source) in state.visible_images.iter_mut().enumerate() {
        if i != index {
            *source = format!("blank://{}", ids[i]);
        }
    }
    state.page_compositions.retain(|id, _| id == page_id);
    state.page_settings.retain(|index, _| index == &key);
    state.image_adjustments.retain(|index, _| index == &key);
    state.source_url_map.clear();
    if let Some(overrides) = &mut state.page_text_overrides {
        overrides.retain(|index, _| index == &key);
    }
    if let Some(overrides) = &mut state.region_text_overrides {
        overrides.retain(|key, _| key.starts_with(&prefix));
    }
    if let Some(script) = &mut state.global_script {
        *script = one_script(script);
    }
    for edition in state.languages.values_mut() {
        edition.script = one_script(&edition.script);
        edition.page_text_overrides.retain(|index, _| index == &key);
        edition
            .region_text_overrides
            .retain(|key, _| key.starts_with(&prefix));
        edition.publication_metadata = None;
    }
    if let Some(board) = &mut state.storyboard {
        board.scenes.retain(|id, _| id == page_id);
        board.illustration_baselines.retain(|id, _| id == page_id);
        board.illustration_continuity.retain(|id, _| id == page_id);
        board.source.clear();
        board.style.clear();
        board.references.clear();
        board.characters.clear();
        board.preset_style_sample = None;
    }
    state.publication_metadata = None;
    Ok(())
}
