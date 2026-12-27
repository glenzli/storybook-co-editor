use crate::codex_image_edit::{read_storyboard_candidate_bytes, valid_image_filename};
use crate::local_image_import::{
    prepare_clipboard, prepare_file, prepare_image, PreparedImage, MAX_FILE_BYTES,
};
use crate::project_manager::ProjectManager;
use crate::project_model::{has_story_title, ProjectState, StoryboardCharacter};
use crate::storyboard_jobs::valid_id;
use crate::{local_server, project_operations, project_storage};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use roxmltree::{Document, Node, ParsingOptions};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;
use uuid::Uuid;
use zip::ZipArchive;

pub(crate) const MAX_SOURCE_UNITS: usize = 256_000;
const MAX_SOURCE_BYTES: u64 = (MAX_SOURCE_UNITS as u64) * 3 + 3;
const MAX_DOCX_BYTES: u64 = 16 * 1024 * 1024;
const MAX_DOCX_XML_BYTES: u64 = 4 * 1024 * 1024;
pub(crate) const REFERENCE_DIRECTORY: &str = "storyboard-references";
const REFERENCE_PREFIX: &str = "style-ref-";
const MAX_PREVIEW_BASE64: usize = 10_000_000;
pub(crate) const MAX_CHARACTERS: usize = 16;
pub(crate) const MAX_CHAT_ATTACHMENTS: usize = 6;
const MAX_CHARACTER_NAME_UNITS: usize = 80;
const MAX_CHARACTER_DESCRIPTION_UNITS: usize = 1000;

fn read_bounded(file: impl Read, limit: u64, read_error: &str) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| read_error.to_string())?;
    if bytes.len() as u64 > limit {
        return Err("STORYBOARD_SOURCE_TOO_LARGE".to_string());
    }
    Ok(bytes)
}

fn word_tag(node: Node<'_, '_>, name: &str) -> bool {
    let tag = node.tag_name();
    tag.name() == name
        && matches!(
            tag.namespace(),
            Some("http://schemas.openxmlformats.org/wordprocessingml/2006/main")
                | Some("http://purl.oclc.org/ooxml/wordprocessingml/main")
        )
}

fn docx_text(file: File) -> Result<String, String> {
    let mut archive = ZipArchive::new(file).map_err(|_| "STORYBOARD_SOURCE_DOCX_INVALID")?;
    let xml = archive
        .by_name("word/document.xml")
        .map_err(|_| "STORYBOARD_SOURCE_DOCX_INVALID")?;
    if xml.size() > MAX_DOCX_XML_BYTES {
        return Err("STORYBOARD_SOURCE_TOO_LARGE".to_string());
    }
    let bytes = read_bounded(xml, MAX_DOCX_XML_BYTES, "STORYBOARD_SOURCE_DOCX_INVALID")?;
    let xml = std::str::from_utf8(&bytes).map_err(|_| "STORYBOARD_SOURCE_DOCX_INVALID")?;
    let document = Document::parse_with_options(
        xml,
        ParsingOptions {
            nodes_limit: 100_000,
            ..ParsingOptions::default()
        },
    )
    .map_err(|_| "STORYBOARD_SOURCE_DOCX_INVALID")?;
    let root = document.root_element();
    let body = root
        .children()
        .find(|node| word_tag(*node, "body"))
        .filter(|_| word_tag(root, "document"))
        .ok_or("STORYBOARD_SOURCE_DOCX_INVALID")?;

    let mut text = String::new();
    for node in body.descendants().filter(Node::is_element) {
        if word_tag(node, "p") {
            if !text.is_empty() {
                text.push_str("\n\n");
            }
        } else if word_tag(node, "t") {
            text.push_str(node.text().unwrap_or_default());
        } else if word_tag(node, "tab") {
            text.push('\t');
        } else if word_tag(node, "br") || word_tag(node, "cr") {
            text.push('\n');
        }
        if text.len() as u64 > MAX_SOURCE_BYTES {
            return Err("STORYBOARD_SOURCE_TOO_LARGE".to_string());
        }
    }
    text.truncate(text.trim_end_matches('\n').len());
    validate_source(text)
}

fn text_file(file: File) -> Result<String, String> {
    let bytes = read_bounded(file, MAX_SOURCE_BYTES, "STORYBOARD_SOURCE_READ_FAILED")?;
    let text = match bytes.as_slice() {
        [0xff, 0xfe, utf16 @ ..] | [0xfe, 0xff, utf16 @ ..] if utf16.len() % 2 == 0 => {
            let units: Vec<_> = utf16
                .chunks_exact(2)
                .map(|pair| {
                    let pair = [pair[0], pair[1]];
                    if bytes[0] == 0xff {
                        u16::from_le_bytes(pair)
                    } else {
                        u16::from_be_bytes(pair)
                    }
                })
                .collect();
            String::from_utf16(&units).map_err(|_| "STORYBOARD_SOURCE_ENCODING")?
        }
        _ => String::from_utf8(
            bytes
                .strip_prefix(&[0xef, 0xbb, 0xbf])
                .unwrap_or(&bytes)
                .to_vec(),
        )
        .map_err(|_| "STORYBOARD_SOURCE_ENCODING")?,
    };
    validate_source(text)
}

fn validate_source(text: String) -> Result<String, String> {
    if text.contains('\0') {
        return Err("STORYBOARD_SOURCE_ENCODING".to_string());
    }
    if text.encode_utf16().count() > MAX_SOURCE_UNITS {
        return Err("STORYBOARD_SOURCE_TOO_LARGE".to_string());
    }
    Ok(text)
}

fn read_source(path: &Path) -> Result<String, String> {
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase);
    let limit = match extension.as_deref() {
        Some("txt" | "md") => MAX_SOURCE_BYTES,
        Some("docx") => MAX_DOCX_BYTES,
        _ => return Err("STORYBOARD_SOURCE_FORMAT".to_string()),
    };
    if !path.is_absolute() {
        return Err("STORYBOARD_SOURCE_READ_FAILED".to_string());
    }
    let metadata = fs::metadata(path).map_err(|_| "STORYBOARD_SOURCE_READ_FAILED")?;
    if !metadata.is_file() {
        return Err("STORYBOARD_SOURCE_READ_FAILED".to_string());
    }
    if metadata.len() > limit {
        return Err("STORYBOARD_SOURCE_TOO_LARGE".to_string());
    }
    let file = File::open(path).map_err(|_| "STORYBOARD_SOURCE_READ_FAILED")?;
    if extension.as_deref() == Some("docx") {
        docx_text(file)
    } else {
        text_file(file)
    }
}

#[tauri::command]
pub async fn storyboard_read_source(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_source(Path::new(&path)))
        .await
        .map_err(|_| "STORYBOARD_SOURCE_READ_FAILED".to_string())?
}

pub(crate) fn preview_png(url: &str) -> Result<&str, String> {
    let data = url
        .strip_prefix("data:image/png;base64,")
        .ok_or("STORYBOARD_PREVIEW_INVALID")?;
    if data.len() > MAX_PREVIEW_BASE64 {
        return Err("STORYBOARD_PREVIEW_INVALID".to_string());
    }
    let bytes = STANDARD
        .decode(data)
        .map_err(|_| "STORYBOARD_PREVIEW_INVALID")?;
    let reader =
        image::ImageReader::with_format(std::io::Cursor::new(bytes), image::ImageFormat::Png);
    let (width, height) = reader
        .into_dimensions()
        .map_err(|_| "STORYBOARD_PREVIEW_INVALID")?;
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return Err("STORYBOARD_PREVIEW_INVALID".to_string());
    }
    Ok(data)
}

pub(crate) fn is_reference_filename(filename: &str) -> bool {
    let Some((hash, extension)) = filename
        .strip_prefix(REFERENCE_PREFIX)
        .and_then(|name| name.rsplit_once('.'))
    else {
        return false;
    };
    hash.len() == 64
        && hash
            .bytes()
            .all(|digit| digit.is_ascii_hexdigit() && !digit.is_ascii_uppercase())
        && matches!(extension, "png" | "jpg" | "webp" | "gif")
}

pub(crate) fn valid_character_text(name: &str, description: &str) -> bool {
    // Match String.trim() in the editor, including BOM and excluding NEL.
    let trimmed =
        name.trim_matches(|ch: char| (ch.is_whitespace() && ch != '\u{0085}') || ch == '\u{feff}');
    !trimmed.is_empty()
        && name.encode_utf16().count() <= MAX_CHARACTER_NAME_UNITS
        && description.encode_utf16().count() <= MAX_CHARACTER_DESCRIPTION_UNITS
        && !name.contains('\0')
        && !description.contains('\0')
}

fn valid_storyboard_id(id: &str) -> bool {
    const RESERVED_IDS: &[&str] = &[
        "__defineGetter__",
        "__defineSetter__",
        "__lookupGetter__",
        "__lookupSetter__",
        "__proto__",
        "constructor",
        "hasOwnProperty",
        "isPrototypeOf",
        "propertyIsEnumerable",
        "toLocaleString",
        "toString",
        "valueOf",
    ];
    valid_id(id, 96) && !RESERVED_IDS.contains(&id)
}

pub(crate) fn validate_characters(characters: &[StoryboardCharacter]) -> Result<(), String> {
    if characters.len() > MAX_CHARACTERS {
        return Err("STORYBOARD_CHARACTERS_INVALID".to_string());
    }
    let mut ids = HashSet::new();
    for character in characters {
        if !valid_storyboard_id(&character.id)
            || !ids.insert(&character.id)
            || !valid_character_text(&character.name, &character.description)
        {
            return Err("STORYBOARD_CHARACTERS_INVALID".to_string());
        }
        if character
            .reference
            .as_deref()
            .is_some_and(|filename| !is_reference_filename(filename))
        {
            return Err("STORYBOARD_REFERENCE_INVALID".to_string());
        }
    }
    Ok(())
}

pub(crate) fn reference_path(workspace: &Path, filename: &str) -> Result<PathBuf, String> {
    if !is_reference_filename(filename) {
        return Err("STORYBOARD_REFERENCE_INVALID".to_string());
    }
    let directory = workspace.join(REFERENCE_DIRECTORY);
    let path = directory.join(filename);
    if !fs::symlink_metadata(workspace).is_ok_and(|metadata| metadata.is_dir())
        || !fs::symlink_metadata(&directory).is_ok_and(|metadata| metadata.is_dir())
        || !fs::symlink_metadata(&path)
            .is_ok_and(|metadata| metadata.is_file() && metadata.len() <= MAX_FILE_BYTES)
    {
        return Err("STORYBOARD_REFERENCE_MISSING".to_string());
    }
    Ok(path)
}

pub(crate) fn verify_preset_sample(workspace: &Path, filename: &str) -> Result<(), String> {
    verify_reference_digest(workspace, filename, "STYLE_PROFILE_HASH_MISMATCH")
}

pub(crate) fn verify_reference_digest(
    workspace: &Path,
    filename: &str,
    mismatch_error: &str,
) -> Result<(), String> {
    let path = reference_path(workspace, filename)?;
    // `reference_path` already validates the name's digest and extension fields.
    let expected = filename
        .strip_prefix(REFERENCE_PREFIX)
        .and_then(|name| name.split_once('.'))
        .map(|(digest, _)| digest)
        .ok_or("STORYBOARD_REFERENCE_INVALID")?;
    let file = File::open(path).map_err(|_| "STORYBOARD_REFERENCE_MISSING")?;
    let bytes = read_bounded(file, MAX_FILE_BYTES, "STORYBOARD_REFERENCE_INVALID")?;
    if format!("{:x}", Sha256::digest(bytes)) != expected {
        return Err(mismatch_error.into());
    }
    Ok(())
}

pub(crate) fn validate_attachment_names(attachments: &[String]) -> Result<(), String> {
    if attachments.len() > MAX_CHAT_ATTACHMENTS {
        return Err("STORYBOARD_REFERENCE_LIMIT".to_string());
    }
    let mut unique = HashSet::new();
    if attachments
        .iter()
        .any(|filename| !is_reference_filename(filename) || !unique.insert(filename))
    {
        return Err("STORYBOARD_REFERENCE_INVALID".to_string());
    }
    Ok(())
}

/// Normalize stored IDs in the same way as the editor's getStoryboard, including legacy projects.
pub(crate) fn project_page_ids(state: &ProjectState) -> Vec<String> {
    let stored_ids = state
        .storyboard
        .as_ref()
        .map_or(&[][..], |board| board.page_ids.as_slice());
    let reserved: HashSet<&str> = stored_ids
        .iter()
        .map(String::as_str)
        .filter(|id| valid_storyboard_id(id))
        .collect();
    let mut assigned = HashSet::with_capacity(state.visible_images.len());
    state
        .visible_images
        .iter()
        .enumerate()
        .map(|(index, filename)| {
            let stored = stored_ids
                .get(index)
                .map(String::as_str)
                .filter(|id| valid_storyboard_id(id) && !assigned.contains(*id));
            let existing_id = stored.or_else(|| {
                filename.strip_prefix("blank://story-").filter(|id| {
                    valid_storyboard_id(id) && !assigned.contains(*id) && !reserved.contains(*id)
                })
            });
            let id = existing_id.map(str::to_owned).unwrap_or_else(|| {
                let legacy = format!("legacy-{}", index + 1);
                let mut id = legacy.clone();
                let mut suffix = 0;
                while assigned.contains(id.as_str()) || reserved.contains(id.as_str()) {
                    suffix += 1;
                    id = format!("{legacy}-{suffix}");
                }
                id
            });
            assigned.insert(id.clone());
            id
        })
        .collect()
}

/// Resolve stable IDs into original artwork from the synchronized active project's body.
/// No client-supplied filename or path selects a page image.
pub(crate) fn style_page_sources(
    workspace: &Path,
    expected_last_modified: &str,
    language: &str,
    page_ids: &[String],
) -> Result<Vec<String>, String> {
    resolve_page_sources(workspace, expected_last_modified, language, page_ids, true)
}

/// Resolve original artwork selected by the model for visual inspection, including front matter.
pub(crate) fn chat_page_sources(
    workspace: &Path,
    expected_last_modified: &str,
    language: &str,
    page_ids: &[String],
) -> Result<Vec<String>, String> {
    resolve_page_sources(workspace, expected_last_modified, language, page_ids, false)
}

/// Resolve one independent original artwork from the actual synchronized page
/// composition. A caller cannot select a filename outside the requested region.
pub(crate) fn chat_region_source(
    workspace: &Path,
    expected_last_modified: &str,
    language: &str,
    page_id: &str,
    region_id: &str,
) -> Result<String, String> {
    if !valid_storyboard_id(page_id)
        || !crate::project_model::valid_page_region_id(region_id)
        || !fs::symlink_metadata(workspace).is_ok_and(|metadata| metadata.is_dir())
    {
        return Err("STORYBOARD_REFERENCE_INVALID".into());
    }
    let state = project_storage::load_state(workspace)?;
    if state.last_modified != expected_last_modified {
        return Err("STALE_PROJECT_STATE".into());
    }
    state.story_script(Some(language))?;
    let region = state
        .page_composition(page_id, Some(language))
        .and_then(|composition| {
            composition
                .image_regions
                .into_iter()
                .find(|region| region.id == region_id)
        })
        .ok_or("REGION_NOT_FOUND")?;
    let filename = region
        .source
        .filter(|source| valid_image_filename(source))
        .ok_or("STORYBOARD_REFERENCE_MISSING")?;
    if !fs::symlink_metadata(workspace.join(&filename))
        .is_ok_and(|metadata| metadata.is_file() && metadata.len() <= MAX_FILE_BYTES)
    {
        return Err("STORYBOARD_REFERENCE_MISSING".into());
    }
    Ok(filename)
}

fn resolve_page_sources(
    workspace: &Path,
    expected_last_modified: &str,
    language: &str,
    page_ids: &[String],
    body_only: bool,
) -> Result<Vec<String>, String> {
    let mut unique = HashSet::new();
    if page_ids.len() > MAX_CHAT_ATTACHMENTS
        || page_ids
            .iter()
            .any(|id| !valid_storyboard_id(id) || !unique.insert(id))
        || !fs::symlink_metadata(workspace).is_ok_and(|metadata| metadata.is_dir())
    {
        return Err("STORYBOARD_REFERENCE_INVALID".to_string());
    }
    let state = project_storage::load_state(workspace)?;
    if state.last_modified != expected_last_modified {
        return Err("STALE_PROJECT_STATE".to_string());
    }
    if page_ids.is_empty() {
        return Ok(vec![]);
    }
    let script = state
        .story_script(Some(language))
        .map_err(|_| "STORYBOARD_REFERENCE_INVALID")?;
    let has_title = has_story_title(script);
    let first_body = 1 + usize::from(has_title);
    let stored_ids = project_page_ids(&state);
    page_ids
        .iter()
        .map(|id| {
            let index = stored_ids
                .iter()
                .position(|stored| stored == id)
                .ok_or("STORYBOARD_REFERENCE_INVALID")?;
            if !body_only && state.requires_page_composition(id) {
                return Err("REGION_IMAGE_REQUIRED".to_owned());
            }
            let filename = state
                .visible_images
                .get(index)
                .filter(|filename| {
                    (!body_only || index >= first_body) && valid_image_filename(filename)
                })
                .ok_or("STORYBOARD_REFERENCE_INVALID")?;
            let path = workspace.join(filename);
            if !fs::symlink_metadata(&path)
                .is_ok_and(|metadata| metadata.is_file() && metadata.len() <= MAX_FILE_BYTES)
            {
                return Err("STORYBOARD_REFERENCE_MISSING".to_string());
            }
            Ok(filename.clone())
        })
        .collect()
}

fn collect_style_references(
    workspace: &Path,
    expected_last_modified: &str,
    language: &str,
    attachment_filenames: &[String],
    page_ids: &[String],
) -> Result<Vec<String>, String> {
    validate_attachment_names(attachment_filenames)?;
    if attachment_filenames.len() + page_ids.len() == 0
        || attachment_filenames.len() + page_ids.len() > MAX_CHAT_ATTACHMENTS
    {
        return Err("STORYBOARD_REFERENCE_LIMIT".to_string());
    }
    let pages = style_page_sources(workspace, expected_last_modified, language, page_ids)?;
    for filename in attachment_filenames {
        let _ = prepare_file(&reference_path(workspace, filename)?)?;
    }
    let mut filenames = attachment_filenames.to_vec();
    for filename in pages {
        let prepared = prepare_file(&workspace.join(filename))?;
        filenames.push(persist_reference(workspace, prepared)?);
    }
    Ok(filenames)
}

#[tauri::command]
pub async fn storyboard_collect_style_references(
    app: AppHandle,
    workspace_id: String,
    expected_last_modified: String,
    language: String,
    attachment_filenames: Vec<String>,
    page_ids: Vec<String>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<ProjectManager>();
        let _guard = manager
            .operation_lock
            .lock()
            .map_err(|_| "PROJECT_LOCK_POISONED")?;
        let workspace = project_storage::get_workspace_dir_for_active(&app, &workspace_id)?;
        collect_style_references(
            &workspace,
            &expected_last_modified,
            &language,
            &attachment_filenames,
            &page_ids,
        )
    })
    .await
    .map_err(|_| "STORYBOARD_REFERENCE_WRITE_FAILED".to_string())?
}

pub(crate) fn persist_reference(workspace: &Path, image: PreparedImage) -> Result<String, String> {
    persist_reference_with_status(workspace, image).map(|(filename, _)| filename)
}

pub(crate) fn persist_reference_with_status(
    workspace: &Path,
    image: PreparedImage,
) -> Result<(String, bool), String> {
    let filename = format!(
        "{REFERENCE_PREFIX}{:x}.{}",
        Sha256::digest(&image.bytes),
        image.extension
    );
    let directory = workspace.join(REFERENCE_DIRECTORY);
    fs::create_dir_all(&directory).map_err(|_| "STORYBOARD_REFERENCE_WRITE_FAILED")?;
    if !fs::symlink_metadata(&directory).is_ok_and(|metadata| metadata.is_dir()) {
        return Err("STORYBOARD_REFERENCE_WRITE_FAILED".to_string());
    }
    let destination = directory.join(&filename);
    match fs::symlink_metadata(&destination) {
        Ok(metadata) if metadata.is_file() && metadata.len() == image.bytes.len() as u64 => {
            let mut existing = Vec::new();
            File::open(&destination)
                .and_then(|file| {
                    file.take(image.bytes.len() as u64 + 1)
                        .read_to_end(&mut existing)
                })
                .map_err(|_| "STORYBOARD_REFERENCE_WRITE_FAILED")?;
            if existing != image.bytes {
                return Err("STORYBOARD_REFERENCE_WRITE_FAILED".to_string());
            }
            return Ok((filename, false));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        _ => return Err("STORYBOARD_REFERENCE_WRITE_FAILED".to_string()),
    }
    let temporary = directory.join(format!(".import-{}", Uuid::new_v4()));
    let result =
        fs::write(&temporary, image.bytes).and_then(|()| fs::rename(&temporary, &destination));
    if result.is_err() {
        let _ = fs::remove_file(temporary);
        return Err("STORYBOARD_REFERENCE_WRITE_FAILED".to_string());
    }
    Ok((filename, true))
}

fn pin_illustration_baseline(
    workspace: &Path,
    filename: &str,
    generated: bool,
) -> Result<String, String> {
    if !fs::symlink_metadata(workspace).is_ok_and(|metadata| metadata.is_dir())
        || !workspace.parent().is_some_and(|parent| {
            fs::symlink_metadata(parent).is_ok_and(|metadata| metadata.is_dir())
        })
    {
        return Err("STORYBOARD_REFERENCE_INVALID".into());
    }
    let bytes = if generated {
        read_storyboard_candidate_bytes(workspace, filename)?
    } else {
        let file = local_server::open_project_artwork(workspace, filename, true)
            .ok_or("STORYBOARD_REFERENCE_MISSING")?;
        read_bounded(file, MAX_FILE_BYTES, "STORYBOARD_REFERENCE_INVALID")?
    };
    persist_reference(workspace, prepare_image(bytes)?)
}

#[tauri::command]
pub async fn storyboard_pin_illustration_baseline(
    app: AppHandle,
    workspace_id: String,
    filename: String,
    generated: bool,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<ProjectManager>();
        let _guard = manager
            .operation_lock
            .lock()
            .map_err(|_| "PROJECT_LOCK_POISONED")?;
        let workspace = project_storage::get_workspace_dir_for_active(&app, &workspace_id)?;
        pin_illustration_baseline(&workspace, &filename, generated)
    })
    .await
    .map_err(|_| "STORYBOARD_REFERENCE_WRITE_FAILED".to_string())?
}

fn prepare_data_url(url: &str) -> Result<PreparedImage, String> {
    let (mime, data) = url
        .split_once(";base64,")
        .ok_or("STORYBOARD_REFERENCE_INVALID")?;
    if !matches!(
        mime,
        "data:image/png"
            | "data:image/jpeg"
            | "data:image/webp"
            | "data:image/gif"
            | "data:image/bmp"
            | "data:image/tiff"
    ) {
        return Err("STORYBOARD_REFERENCE_INVALID".to_string());
    }
    if data.len() as u64 > MAX_FILE_BYTES.div_ceil(3) * 4 {
        return Err("IMAGE_IMPORT_TOO_LARGE".to_string());
    }
    let bytes = STANDARD
        .decode(data)
        .map_err(|_| "STORYBOARD_REFERENCE_INVALID")?;
    prepare_image(bytes)
}

#[tauri::command]
pub async fn storyboard_import_reference(
    app: AppHandle,
    workspace_id: String,
    path: Option<String>,
    data_url: Option<String>,
    clipboard: Option<bool>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<ProjectManager>();
        project_operations::require_workspace(&manager, &workspace_id)?;
        let image = match (path, data_url, clipboard.unwrap_or_default()) {
            (Some(path), None, false) if Path::new(&path).is_absolute() => {
                prepare_file(Path::new(&path))?
            }
            (None, Some(data_url), false) => prepare_data_url(&data_url)?,
            (None, None, true) => {
                let image = app
                    .clipboard()
                    .read_image()
                    .map_err(|_| "IMAGE_IMPORT_CLIPBOARD_EMPTY")?;
                prepare_clipboard(image.width(), image.height(), image.rgba())?
            }
            _ => return Err("STORYBOARD_REFERENCE_INVALID".to_string()),
        };
        let _guard = manager
            .operation_lock
            .lock()
            .map_err(|_| "PROJECT_LOCK_POISONED")?;
        project_operations::require_workspace(&manager, &workspace_id)?;
        let workspace = project_storage::get_workspace_dir(&app, &workspace_id)?;
        persist_reference(&workspace, image)
    })
    .await
    .map_err(|_| "STORYBOARD_REFERENCE_WRITE_FAILED".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    #[test]
    fn illustration_baseline_staging_reads_only_its_workspace_source_and_preserves_image_bytes() {
        let root = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        let workspace = root.path();
        let adopted = prepare_clipboard(1, 1, &[64, 110, 170, 255]).unwrap().bytes;
        let candidate = prepare_clipboard(1, 1, &[255, 50, 10, 255]).unwrap().bytes;
        let name = format!("codex-{:x}.png", Sha256::digest(&candidate));
        let candidate_dir = workspace.join("codex-candidates");
        fs::create_dir(&candidate_dir).unwrap();
        fs::write(candidate_dir.join(&name), &candidate).unwrap();
        assert!(pin_illustration_baseline(workspace, &name, false).is_err());
        fs::write(workspace.join(&name), &adopted).unwrap();

        let candidate_pin = pin_illustration_baseline(workspace, &name, true).unwrap();
        let adopted_pin = pin_illustration_baseline(workspace, &name, false).unwrap();
        assert_ne!(candidate_pin, adopted_pin);
        assert_eq!(
            fs::read(reference_path(workspace, &candidate_pin).unwrap()).unwrap(),
            candidate
        );
        assert_eq!(
            fs::read(reference_path(workspace, &adopted_pin).unwrap()).unwrap(),
            adopted
        );
        assert_eq!(
            pin_illustration_baseline(workspace, &name, false).unwrap(),
            adopted_pin
        );
        assert!(!workspace
            .join(project_storage::PROJECT_STATE_FILENAME)
            .exists());

        fs::write(candidate_dir.join(&name), &adopted).unwrap();
        assert!(pin_illustration_baseline(workspace, &name, true).is_err());
        assert!(
            pin_illustration_baseline(workspace, &format!("codex-candidates/{name}"), false)
                .is_err()
        );
        assert!(pin_illustration_baseline(
            workspace,
            workspace.join(&name).to_str().unwrap(),
            false
        )
        .is_err());
        fs::write(workspace.join("invalid.png"), b"no image").unwrap();
        assert!(pin_illustration_baseline(workspace, "invalid.png", false).is_err());

        let trash = workspace.join("trash");
        fs::create_dir(&trash).unwrap();
        fs::write(trash.join("past.png"), &adopted).unwrap();
        assert!(pin_illustration_baseline(workspace, "past.png", false).is_err());
        project_storage::save_state(
            workspace,
            &ProjectState {
                trashed_images: vec!["past.png".into()],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            pin_illustration_baseline(workspace, "past.png", false).unwrap(),
            adopted_pin
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(trash.join("past.png"), workspace.join("linked.png"))
                .unwrap();
            assert!(pin_illustration_baseline(workspace, "linked.png", false).is_err());
        }
    }

    #[test]
    fn collecting_style_references_only_resolves_real_body_art_in_the_captured_revision() {
        let root = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        let workspace = root.path();
        let body = prepare_clipboard(1, 1, &[64, 110, 170, 255]).unwrap();
        let print_art = prepare_clipboard(1, 1, &[210, 100, 50, 255]).unwrap();
        let uploaded = persist_reference(
            workspace,
            prepare_clipboard(1, 1, &[255, 50, 10, 255]).unwrap(),
        )
        .unwrap();
        fs::write(workspace.join("body.png"), &body.bytes).unwrap();
        fs::write(workspace.join("cover.png"), &body.bytes).unwrap();
        fs::write(workspace.join("title.png"), &body.bytes).unwrap();
        fs::write(workspace.join("print.png"), &print_art.bytes).unwrap();
        let mut state = crate::project_model::ProjectState {
            last_modified: "revision-1".to_string(),
            visible_images: vec![
                "cover.png".to_string(),
                "title.png".to_string(),
                "body.png".to_string(),
                "print.png".to_string(),
            ],
            storyboard: Some(crate::project_model::Storyboard {
                page_ids: vec![
                    "cover".to_string(),
                    "title".to_string(),
                    "body".to_string(),
                    "print".to_string(),
                ],
                ..Default::default()
            }),
            ..Default::default()
        };
        state.language_mut(Some("zh-CN")).unwrap().script =
            "[Cover]\nBook\n[Title]\nTitle\n[1]\nStory".to_string();
        state.print_settings.has_back_cover = true;
        for index in [0, 1, 3] {
            state.page_settings.insert(
                index.to_string(),
                crate::project_model::PageSettings {
                    print_only: true,
                    ..Default::default()
                },
            );
        }
        project_storage::save_state(workspace, &state).unwrap();
        let requested = ["body".to_string()];
        let collected = collect_style_references(
            workspace,
            "revision-1",
            "zh-CN",
            std::slice::from_ref(&uploaded),
            &requested,
        )
        .unwrap();
        assert_eq!(collected[0], uploaded);
        assert_eq!(
            fs::read(reference_path(workspace, &collected[1]).unwrap()).unwrap(),
            body.bytes
        );
        assert_eq!(
            collect_style_references(workspace, "revision-1", "zh-CN", &[], &requested).unwrap(),
            collected[1..]
        );
        let print_references =
            collect_style_references(workspace, "revision-1", "zh-CN", &[], &["print".to_owned()])
                .unwrap();
        assert_eq!(
            fs::read(reference_path(workspace, &print_references[0]).unwrap()).unwrap(),
            print_art.bytes
        );
        for rejected in ["cover", "title", "missing", "../body.png"] {
            assert!(collect_style_references(
                workspace,
                "revision-1",
                "zh-CN",
                &[],
                &[rejected.to_string()]
            )
            .is_err());
        }
        assert!(collect_style_references(workspace, "stale", "zh-CN", &[uploaded], &[]).is_err());

        let inspected = ["cover", "title", "body", "print"].map(str::to_owned);
        assert_eq!(
            chat_page_sources(workspace, "revision-1", "zh-CN", &inspected).unwrap(),
            ["cover.png", "title.png", "body.png", "print.png"].map(str::to_owned)
        );
        assert_eq!(
            style_page_sources(workspace, "revision-1", "zh-CN", &inspected[2..]).unwrap(),
            ["body.png", "print.png"].map(str::to_owned)
        );
        let persisted = project_storage::load_state(workspace).unwrap();
        assert!(persisted.is_back_cover(3));
        assert_eq!(persisted.storyboard, state.storyboard);
        assert_eq!(persisted.page_settings.len(), state.page_settings.len());
        for index in ["0", "1", "3"] {
            assert!(persisted.page_settings[index].print_only);
        }
        for rejected in ["missing", "../body.png"] {
            assert!(
                chat_page_sources(workspace, "revision-1", "zh-CN", &[rejected.to_string()])
                    .is_err()
            );
        }
        assert!(chat_page_sources(workspace, "stale", "zh-CN", &inspected).is_err());
        assert!(chat_page_sources(workspace, "revision-1", "fr-FR", &inspected).is_err());
    }

    #[test]
    fn inspection_resolves_legacy_page_ids_only_to_present_original_artwork() {
        let root = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        let workspace = root.path();
        let art = prepare_clipboard(1, 1, &[64, 110, 170, 255]).unwrap();
        for filename in ["cover.png", "title.png", "body.png"] {
            fs::write(workspace.join(filename), &art.bytes).unwrap();
        }
        let mut state = crate::project_model::ProjectState {
            last_modified: "revision-legacy".to_string(),
            global_script: Some("[封面]\n封面\n[扉页]\n扉页\n[1]\n正文".to_string()),
            visible_images: [
                "cover.png",
                "title.png",
                "body.png",
                "missing.png",
                "blank://page",
            ]
            .map(str::to_owned)
            .to_vec(),
            ..Default::default()
        };
        state.languages.clear();
        state.print_settings.has_back_cover = true;
        state.page_settings.insert(
            "1".to_string(),
            crate::project_model::PageSettings {
                print_only: true,
                ..Default::default()
            },
        );
        state.page_settings.insert(
            "4".to_string(),
            crate::project_model::PageSettings {
                print_only: true,
                ..Default::default()
            },
        );
        project_storage::save_state(workspace, &state).unwrap();

        let ids = ["legacy-1", "legacy-2", "legacy-3"].map(str::to_owned);
        assert_eq!(
            chat_page_sources(workspace, "revision-legacy", "zh-CN", &ids).unwrap(),
            ["cover.png", "title.png", "body.png"].map(str::to_owned)
        );
        assert_eq!(
            style_page_sources(workspace, "revision-legacy", "zh-CN", &ids[2..]).unwrap(),
            ["body.png".to_string()]
        );
        assert!(style_page_sources(workspace, "revision-legacy", "zh-CN", &ids[..2]).is_err());
        for invalid in ["legacy-0", "legacy-4", "legacy-5"] {
            assert!(chat_page_sources(
                workspace,
                "revision-legacy",
                "zh-CN",
                &[invalid.to_string()]
            )
            .is_err());
        }
        assert!(
            project_storage::load_state(workspace)
                .unwrap()
                .page_settings["1"]
                .print_only
        );

        // Changing the script moves the former title into the body style range.
        state.global_script = Some("[封面]\n封面\n[1]\n正文".to_string());
        state.last_modified = "revision-no-title".to_string();
        state.page_settings.insert(
            "0".to_string(),
            crate::project_model::PageSettings {
                print_only: true,
                ..Default::default()
            },
        );
        project_storage::save_state(workspace, &state).unwrap();
        assert_eq!(
            chat_page_sources(workspace, "revision-no-title", "zh-CN", &ids).unwrap(),
            ["cover.png", "title.png", "body.png"].map(str::to_owned)
        );
        assert_eq!(
            style_page_sources(workspace, "revision-no-title", "zh-CN", &ids[1..]).unwrap(),
            ["title.png", "body.png"].map(str::to_owned)
        );
        assert!(style_page_sources(workspace, "revision-no-title", "zh-CN", &ids[..1]).is_err());

        // An actual blank back cover is readable as original artwork once an
        // image is adopted, with its legacy ID and electronic exclusion intact.
        assert!(state.is_back_cover(4));
        assert_eq!(project_page_ids(&state)[4], "legacy-5");
        fs::write(workspace.join("back.png"), &art.bytes).unwrap();
        state.visible_images[4] = "back.png".to_owned();
        state.last_modified = "revision-back-cover".to_owned();
        project_storage::save_state(workspace, &state).unwrap();
        let back_cover = ["legacy-5".to_owned()];
        assert_eq!(
            chat_page_sources(workspace, "revision-back-cover", "zh-CN", &back_cover).unwrap(),
            ["back.png"]
        );
        assert_eq!(
            style_page_sources(workspace, "revision-back-cover", "zh-CN", &back_cover).unwrap(),
            ["back.png"]
        );
        assert!(chat_page_sources(workspace, "revision-no-title", "zh-CN", &back_cover).is_err());
        assert!(chat_page_sources(
            workspace,
            "revision-back-cover",
            "zh-CN",
            &["legacy-4".to_owned()]
        )
        .is_err());
        let persisted = project_storage::load_state(workspace).unwrap();
        assert!(persisted.is_back_cover(4));
        assert!(persisted.page_settings["4"].print_only);
    }

    #[test]
    fn normalized_project_page_ids_match_editor_collision_and_placeholder_rules() {
        let root = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        let workspace = root.path();
        let art = prepare_clipboard(1, 1, &[64, 110, 170, 255]).unwrap();
        for filename in ["cover.png", "body.png", "other.png", "last.png"] {
            fs::write(workspace.join(filename), &art.bytes).unwrap();
        }
        let state = ProjectState {
            last_modified: "normalized-revision".to_string(),
            visible_images: [
                "cover.png",
                "body.png",
                "blank://story-draft-x",
                "other.png",
                "blank://story-reserved",
                "last.png",
                "blank://story-draft-x",
            ]
            .map(str::to_owned)
            .to_vec(),
            storyboard: Some(crate::project_model::Storyboard {
                page_ids: [
                    "legacy-2",
                    "legacy-2",
                    "constructor",
                    "",
                    "",
                    "reserved",
                    "legacy-4",
                ]
                .map(str::to_owned)
                .to_vec(),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert_eq!(
            project_page_ids(&state),
            [
                "legacy-2",
                "legacy-2-1",
                "draft-x",
                "legacy-4-1",
                "legacy-5",
                "reserved",
                "legacy-4"
            ]
            .map(str::to_owned)
        );
        project_storage::save_state(workspace, &state).unwrap();
        let requested = ["legacy-2-1", "legacy-4-1", "reserved"].map(str::to_owned);
        assert_eq!(
            chat_page_sources(workspace, "normalized-revision", "zh-CN", &requested).unwrap(),
            ["body.png", "other.png", "last.png"].map(str::to_owned)
        );
        for rejected in [
            "legacy-3",
            "constructor",
            "legacy-02",
            "draft-x",
            "legacy-4",
        ] {
            assert!(chat_page_sources(
                workspace,
                "normalized-revision",
                "zh-CN",
                &[rejected.to_string()]
            )
            .is_err());
        }
    }

    #[test]
    fn word_text_and_storyboard_references_survive_project_archiving() {
        let root = std::env::temp_dir().join(format!("storybook-assets-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let document = root.join("book.docx");
        let mut docx = zip::ZipWriter::new(File::create(&document).unwrap());
        docx.start_file(
            "word/document.xml",
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
        docx.write_all(br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
          <w:p><w:r><w:t>One &amp; two.</w:t></w:r></w:p>
          <w:p><w:r><w:t>A fox.</w:t><w:br/><w:t>A river.</w:t></w:r></w:p>
        </w:body></w:document>"#).unwrap();
        docx.finish().unwrap();
        let source = read_source(&document).unwrap();
        assert_eq!(source, "One & two.\n\nA fox.\nA river.");

        let workspace = root.join("workspace");
        let reopened = root.join("reopened");
        let image = prepare_clipboard(1, 1, &[64, 110, 170, 255]).unwrap();
        let encoded = format!("data:image/png;base64,{}", STANDARD.encode(&image.bytes));
        let filename = persist_reference(&workspace, prepare_data_url(&encoded).unwrap()).unwrap();
        let archive = root.join("book.scproj");
        let character_image = prepare_clipboard(1, 1, &[255, 200, 90, 255]).unwrap();
        let character_bytes = character_image.bytes.clone();
        let character_filename = persist_reference(&workspace, character_image).unwrap();
        let omitted = persist_reference(
            &workspace,
            prepare_clipboard(1, 1, &[255, 0, 0, 255]).unwrap(),
        )
        .unwrap();
        fs::write(workspace.join("adopted.png"), &image.bytes).unwrap();
        let candidate_dir = workspace.join("codex-candidates");
        fs::create_dir(&candidate_dir).unwrap();
        fs::write(candidate_dir.join("unadopted.png"), &image.bytes).unwrap();
        let state = crate::project_model::ProjectState {
            visible_images: vec![
                "blank://story-draft-cover".to_string(),
                "adopted.png".to_string(),
            ],
            storyboard: Some(crate::project_model::Storyboard {
                page_ids: vec!["draft-cover".to_string(), "draft-river".to_string()],
                scenes: std::collections::HashMap::from([(
                    "draft-river".to_string(),
                    "A fox crosses the river.".to_string(),
                )]),
                source,
                style: "Watercolor on rough paper".to_string(),
                references: vec![filename.clone()],
                characters: vec![
                    StoryboardCharacter {
                        id: "character-fox".to_string(),
                        name: "Fox".to_string(),
                        description: "Gold fur and a long tail".to_string(),
                        reference: Some(character_filename.clone()),
                    },
                    StoryboardCharacter {
                        id: "character-bird".to_string(),
                        name: "Bird".to_string(),
                        description: String::new(),
                        reference: Some(filename.clone()),
                    },
                ],
                ..Default::default()
            }),
            ..Default::default()
        };
        project_storage::save_state(&workspace, &state).unwrap();
        crate::project_archive::write(
            &workspace,
            archive.to_str().unwrap(),
            state.storyboard.as_ref(),
            |_, _| {},
        )
        .unwrap();
        let zip = ZipArchive::new(File::open(&archive).unwrap()).unwrap();
        assert_eq!(
            zip.file_names()
                .filter(|name| name.starts_with("storyboard-references/style-ref-"))
                .count(),
            2
        );
        drop(zip);
        crate::project_archive::extract(archive.to_str().unwrap(), &reopened).unwrap();
        let reference = reference_path(&reopened, &filename).unwrap();
        assert_eq!(fs::read(reference).unwrap(), image.bytes);
        let character_reference = reference_path(&reopened, &character_filename).unwrap();
        assert_eq!(fs::read(character_reference).unwrap(), character_bytes);
        assert!(reference_path(&workspace, &omitted).is_ok());
        assert!(!reopened.join(&filename).exists());
        assert!(reference_path(&reopened, &omitted).is_err());
        assert!(!reopened.join("codex-candidates").exists());
        let opened = project_storage::load_state(&reopened).unwrap();
        assert_eq!(opened.storyboard, state.storyboard);
        let storyboard = opened.storyboard.unwrap();
        let page_index = storyboard
            .page_ids
            .iter()
            .position(|id| id == "draft-river")
            .unwrap();
        assert_eq!(
            fs::read(reopened.join(&opened.visible_images[page_index])).unwrap(),
            image.bytes
        );
        assert_eq!(storyboard.scenes["draft-river"], "A fox crosses the river.");
        assert_eq!(opened.visible_images[0], "blank://story-draft-cover");
        assert_eq!(storyboard.source, "One & two.\n\nA fox.\nA river.");
        assert_eq!(storyboard.style, "Watercolor on rough paper");
        assert!(reference_path(&reopened, "../page.png").is_err());

        let prior_archive = fs::read(&archive).unwrap();
        fs::remove_file(reference_path(&workspace, &character_filename).unwrap()).unwrap();
        let error = crate::project_archive::write(
            &workspace,
            archive.to_str().unwrap(),
            state.storyboard.as_ref(),
            |_, _| {},
        )
        .unwrap_err();
        assert_eq!(error, "STORYBOARD_REFERENCE_MISSING");
        assert_eq!(fs::read(&archive).unwrap(), prior_archive);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn character_cards_validate_shared_utf16_limits_and_reference_names() {
        let card = StoryboardCharacter {
            id: "character-fox".to_string(),
            name: "🦊".repeat(40),
            description: "🧣".repeat(500),
            reference: None,
        };
        assert!(validate_characters(std::slice::from_ref(&card)).is_ok());
        assert!(validate_characters(&[card.clone(), card.clone()]).is_err());

        for invalid in [
            StoryboardCharacter {
                id: "constructor".to_string(),
                ..card.clone()
            },
            StoryboardCharacter {
                name: "  \u{feff}".to_string(),
                ..card.clone()
            },
            StoryboardCharacter {
                name: "🦊".repeat(41),
                ..card.clone()
            },
            StoryboardCharacter {
                description: "🧣".repeat(501),
                ..card.clone()
            },
            StoryboardCharacter {
                description: "fur\0".to_string(),
                ..card.clone()
            },
        ] {
            assert_eq!(
                validate_characters(&[invalid]).unwrap_err(),
                "STORYBOARD_CHARACTERS_INVALID"
            );
        }
        let mut cards: Vec<_> = (0..17)
            .map(|index| StoryboardCharacter {
                id: format!("character-{index}"),
                name: format!("Character {index}"),
                description: String::new(),
                reference: None,
            })
            .collect();
        assert!(validate_characters(&cards[..16]).is_ok());
        assert!(validate_characters(&cards).is_err());
        cards[0].reference = Some("../reference.png".to_string());
        assert_eq!(
            validate_characters(&cards[..16]).unwrap_err(),
            "STORYBOARD_REFERENCE_INVALID"
        );
    }

    #[test]
    fn bounded_read_rejects_oversized_files_and_invalid_text() {
        assert!(read_bounded(&b"abc"[..], 2, "READ_FAILED").is_err());
        assert!(prepare_data_url("file:///secret.png").is_err());
        assert!(prepare_data_url("data:image/png;base64,dGV4dA==").is_err());
        assert!(!is_reference_filename(&format!(
            "style-ref-{}.html",
            "1".repeat(64)
        )));
        assert!(validate_source("绘".repeat(MAX_SOURCE_UNITS)).is_ok());
        assert!(validate_source("绘".repeat(MAX_SOURCE_UNITS + 1)).is_err());
    }
}
