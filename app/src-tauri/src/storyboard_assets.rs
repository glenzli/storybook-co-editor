use crate::local_image_import::{
    prepare_clipboard, prepare_file, prepare_image, PreparedImage, MAX_FILE_BYTES,
};
use crate::project_manager::ProjectManager;
use crate::project_model::StoryboardCharacter;
use crate::storyboard_jobs::valid_id;
use crate::{project_operations, project_storage};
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

pub(crate) fn validate_characters(characters: &[StoryboardCharacter]) -> Result<(), String> {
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
    if characters.len() > MAX_CHARACTERS {
        return Err("STORYBOARD_CHARACTERS_INVALID".to_string());
    }
    let mut ids = HashSet::new();
    for character in characters {
        if !valid_id(&character.id, 96)
            || RESERVED_IDS.contains(&character.id.as_str())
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
    if !fs::symlink_metadata(&directory).is_ok_and(|metadata| metadata.is_dir())
        || !fs::symlink_metadata(&path)
            .is_ok_and(|metadata| metadata.is_file() && metadata.len() <= MAX_FILE_BYTES)
    {
        return Err("STORYBOARD_REFERENCE_MISSING".to_string());
    }
    Ok(path)
}

fn persist_reference(workspace: &Path, image: PreparedImage) -> Result<String, String> {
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
    if reference_path(workspace, &filename).is_ok() {
        return Ok(filename);
    }
    let temporary = directory.join(format!(".import-{}", Uuid::new_v4()));
    let result = fs::write(&temporary, image.bytes)
        .and_then(|()| fs::rename(&temporary, directory.join(&filename)));
    if result.is_err() {
        let _ = fs::remove_file(temporary);
        return Err("STORYBOARD_REFERENCE_WRITE_FAILED".to_string());
    }
    Ok(filename)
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
