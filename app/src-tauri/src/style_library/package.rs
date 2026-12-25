use super::{
    metadata, StyleProfileDraft, StyleProfileSummary, MAX_METADATA_BYTES, MAX_NAME_UNITS,
    MAX_PACKAGE_BYTES, MAX_PROMPT_BYTES, MAX_PROMPT_UNITS, PROFILE_INVALID,
};
use crate::instance_lock::write_private_json;
use crate::local_image_import::{prepare_image, MAX_FILE_BYTES};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;
use walkdir::WalkDir;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub(super) const MANIFEST_FILE: &str = "manifest.json";
pub(super) const PROMPT_FILE: &str = "prompt.md";
const FORMAT: &str = "storybook-style-profile";
const SCHEMA_VERSION: u32 = 2;
const MAX_ENTRIES: usize = 128;
const MAX_ZIP_DIRECTORY_BYTES: u64 = 2 * 1024 * 1024;
const ZIP_END_SIGNATURE: [u8; 4] = [0x50, 0x4b, 0x05, 0x06];

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(super) fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) fn valid_profile_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|value| value.to_string() == id)
}

pub(super) fn valid_name(name: &str) -> bool {
    !name.trim().is_empty()
        && name.encode_utf16().count() <= MAX_NAME_UNITS
        && !name.chars().any(char::is_control)
}

pub(super) fn meaningful_prompt(prompt: &str) -> bool {
    !prompt
        .trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
        .is_empty()
}

fn valid_sha256(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

/// Only portable, relative member names are allowed. ZIP members never supply filesystem paths.
fn safe_member(name: &str) -> bool {
    name.len() <= 240
        && name.split('/').count() <= 8
        && name.split('/').all(|segment| {
            !segment.is_empty()
                && !segment.starts_with('.')
                && !segment.ends_with('.')
                && segment.len() <= 120
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
                && !matches!(
                    segment
                        .split('.')
                        .next()
                        .unwrap_or_default()
                        .to_ascii_uppercase()
                        .as_str(),
                    "CON"
                        | "PRN"
                        | "AUX"
                        | "NUL"
                        | "COM1"
                        | "COM2"
                        | "COM3"
                        | "COM4"
                        | "COM5"
                        | "COM6"
                        | "COM7"
                        | "COM8"
                        | "COM9"
                        | "LPT1"
                        | "LPT2"
                        | "LPT3"
                        | "LPT4"
                        | "LPT5"
                        | "LPT6"
                        | "LPT7"
                        | "LPT8"
                        | "LPT9"
                )
        })
}

pub(super) fn image_extension(name: &str) -> Option<&'static str> {
    let extension = Path::new(name).extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "png" => Some("png"),
        "jpg" | "jpeg" => Some("jpg"),
        "webp" => Some("webp"),
        "gif" => Some("gif"),
        _ => None,
    }
}

fn is_preview_path(name: &str) -> bool {
    safe_member(name)
        && !name.contains('/')
        && Path::new(name).file_stem().and_then(|stem| stem.to_str()) == Some("preview")
        && image_extension(name).is_some()
}

pub(super) fn read_prompt(bytes: &[u8]) -> Result<&str, String> {
    let prompt = std::str::from_utf8(bytes).map_err(|_| "STYLE_PROFILE_PROMPT_INVALID")?;
    if bytes.len() as u64 > MAX_PROMPT_BYTES
        || prompt.encode_utf16().count() > MAX_PROMPT_UNITS
        || prompt.contains('\0')
    {
        return Err("STYLE_PROFILE_PROMPT_INVALID".into());
    }
    Ok(prompt)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Manifest {
    format: String,
    schema_version: u32,
    pub(super) id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_profile_id: Option<String>,
    pub(super) revision: u32,
    pub(super) name: String,
    prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) preview_sha256: Option<String>,
    #[serde(rename = "state", alias = "status")]
    pub(super) state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) generator: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) validation: Option<Value>,
}

impl Manifest {
    fn from_document(document: &Value) -> Result<Self, String> {
        let manifest: Self =
            serde_json::from_value(document.clone()).map_err(|_| PROFILE_INVALID)?;
        if manifest.format != FORMAT
            || !matches!(manifest.schema_version, 1 | SCHEMA_VERSION)
            || !valid_profile_id(&manifest.id)
            || manifest.revision == 0
            || !valid_name(&manifest.name)
            || manifest.prompt != PROMPT_FILE
        {
            return Err(PROFILE_INVALID.into());
        }
        Ok(manifest)
    }

    fn sanitize(&mut self) -> Result<(), String> {
        self.schema_version = SCHEMA_VERSION;
        self.source_profile_id = self
            .source_profile_id
            .take()
            .filter(|id| valid_profile_id(id));
        self.state = metadata::profile_status(&self.state).to_owned();
        self.generator = metadata::generator(self.generator.as_ref());
        self.validation = metadata::validation(self.validation.as_ref());
        let time = now();
        for field in [&mut self.created_at, &mut self.updated_at] {
            let value = match field.as_deref() {
                Some(value) => DateTime::parse_from_rfc3339(value)
                    .map_err(|_| PROFILE_INVALID)?
                    .with_timezone(&Utc)
                    .to_rfc3339_opts(SecondsFormat::Millis, true),
                None => time.clone(),
            };
            *field = Some(value);
        }
        Ok(())
    }

    fn valid_preview_record(&self) -> bool {
        match (&self.preview, &self.preview_sha256) {
            (None, None) => true,
            (Some(path), Some(sha256)) => is_preview_path(path) && valid_sha256(sha256),
            _ => false,
        }
    }

    fn set_preview(&mut self, path: String, bytes: &[u8]) {
        self.preview = Some(path);
        self.preview_sha256 = Some(digest(bytes));
    }

    pub(super) fn assign_distinct_id(&mut self) {
        self.source_profile_id
            .get_or_insert_with(|| self.id.clone());
        self.id = Uuid::new_v4().to_string();
    }

    pub(super) fn summary(&self, prompt: &str) -> Result<StyleProfileSummary, String> {
        Ok(StyleProfileSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            reference_count: 0,
            generation_reference_filenames: Vec::new(),
            prompt_sha256: digest(prompt.as_bytes()),
            preview_available: self.preview.is_some(),
            status: self.state.clone(),
            created_at: self.created_at.clone().ok_or(PROFILE_INVALID)?,
            updated_at: self.updated_at.clone().ok_or(PROFILE_INVALID)?,
            revision: self.revision,
        })
    }

    pub(super) fn bytes(&self) -> Result<Vec<u8>, String> {
        let bytes = serde_json::to_vec_pretty(self).map_err(|_| PROFILE_INVALID)?;
        if bytes.len() as u64 > MAX_METADATA_BYTES {
            return Err("STYLE_PROFILE_TOO_LARGE".into());
        }
        Ok(bytes)
    }
}

pub(super) struct Package {
    pub(super) manifest: Manifest,
    pub(super) prompt_bytes: Vec<u8>,
    pub(super) preview_bytes: Option<Vec<u8>>,
}

impl Package {
    pub(super) fn from_draft(draft: StyleProfileDraft) -> Result<Self, String> {
        let name = draft.name.trim().to_owned();
        if !valid_name(&name) {
            return Err("STYLE_PROFILE_NAME_INVALID".into());
        }
        if !meaningful_prompt(read_prompt(draft.prompt.as_bytes())?) {
            return Err("STYLE_PROFILE_EMPTY".into());
        }
        let mut manifest = Manifest {
            format: FORMAT.into(),
            schema_version: SCHEMA_VERSION,
            id: Uuid::new_v4().to_string(),
            source_profile_id: None,
            revision: 1,
            name,
            prompt: PROMPT_FILE.into(),
            preview: None,
            preview_sha256: None,
            state: draft.status,
            created_at: None,
            updated_at: None,
            generator: draft.generator,
            validation: draft.validation,
        };
        manifest.sanitize()?;
        let preview_bytes = if let Some(preview) = draft.preview {
            let image = prepare_image(preview)?;
            manifest.set_preview(format!("preview.{}", image.extension), &image.bytes);
            Some(image.bytes)
        } else {
            None
        };
        Ok(Self {
            manifest,
            prompt_bytes: draft.prompt.into_bytes(),
            preview_bytes,
        })
    }

    pub(super) fn from_markdown(path: &Path, bytes: &[u8]) -> Result<Self, String> {
        let name = path
            .file_stem()
            .and_then(|name| name.to_str())
            .ok_or("STYLE_PROFILE_NAME_INVALID")?;
        let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
        Self::from_draft(StyleProfileDraft {
            name: name.to_owned(),
            prompt: read_prompt(bytes)?.to_owned(),
            status: "text-only".into(),
            preview: None,
            generator: None,
            validation: None,
        })
    }

    pub(super) fn prompt(&self) -> Result<&str, String> {
        read_prompt(&self.prompt_bytes)
    }

    pub(super) fn read_archive(mut file: File) -> Result<Self, String> {
        let (count, central_start) = read_zip_directory(&mut file)?;
        let mut archive = ZipArchive::new(file).map_err(|_| PROFILE_INVALID)?;
        if archive.len() != count
            || archive.central_directory_start() != central_start
            || archive.offset() != 0
            || archive
                .has_overlapping_files()
                .map_err(|_| PROFILE_INVALID)?
        {
            return Err(PROFILE_INVALID.into());
        }
        let entries = zip_inventory(&mut archive)?;
        let document: Value = serde_json::from_slice(&read_zip_member(
            &mut archive,
            MANIFEST_FILE,
            MAX_METADATA_BYTES,
        )?)
        .map_err(|_| PROFILE_INVALID)?;
        let mut manifest = Manifest::from_document(&document)?;
        let prompt_bytes = read_zip_member(&mut archive, PROMPT_FILE, MAX_PROMPT_BYTES)?;
        read_prompt(&prompt_bytes)?;

        let mut sources = SourceEvidence::from_document(&document);
        sources.paths.extend(
            entries
                .keys()
                .filter(|name| legacy_source_path(name))
                .cloned(),
        );
        let preview_bytes = retain_declared_preview(
            &mut manifest,
            sources,
            |path| Ok(read_zip_member(&mut archive, path, MAX_FILE_BYTES).ok()),
            |path, length| entries.get(path) == Some(&length),
        )?;
        manifest.sanitize()?;
        Ok(Self {
            manifest,
            prompt_bytes,
            preview_bytes,
        })
    }

    pub(super) fn capture_directory(directory: &Path, manifest: Manifest) -> Result<Self, String> {
        let prompt_bytes = read_member(directory, PROMPT_FILE, MAX_PROMPT_BYTES)?;
        let preview_bytes = manifest
            .preview
            .as_deref()
            .map(|path| read_member(directory, path, MAX_FILE_BYTES))
            .transpose()?;
        Ok(Self {
            manifest,
            prompt_bytes,
            preview_bytes,
        })
    }

    pub(super) fn write_archive(&self, file: &mut File) -> Result<(), String> {
        self.prompt()?;
        match (
            &self.manifest.preview,
            &self.manifest.preview_sha256,
            &self.preview_bytes,
        ) {
            (Some(path), Some(hash), Some(bytes)) if is_preview_path(path) => {
                if digest(bytes) != hash.as_str() {
                    return Err("STYLE_PROFILE_HASH_MISMATCH".into());
                }
                let image = prepare_image(bytes.clone())?;
                if image_extension(path) != Some(image.extension) || &image.bytes != bytes {
                    return Err(PROFILE_INVALID.into());
                }
            }
            (None, None, None) => {}
            _ => return Err(PROFILE_INVALID.into()),
        }
        let mut archive = ZipWriter::new(file);
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Stored)
            .unix_permissions(0o600);
        let mut write = |name: &str, bytes: &[u8]| -> Result<(), String> {
            archive
                .start_file(name, options)
                .map_err(|_| "STYLE_PROFILE_WRITE_FAILED")?;
            archive
                .write_all(bytes)
                .map_err(|_| "STYLE_PROFILE_WRITE_FAILED".into())
        };
        write(MANIFEST_FILE, &self.manifest.bytes()?)?;
        write(PROMPT_FILE, &self.prompt_bytes)?;
        if let (Some(path), Some(bytes)) = (&self.manifest.preview, &self.preview_bytes) {
            write(path, bytes)?;
        }
        archive.finish().map_err(|_| "STYLE_PROFILE_WRITE_FAILED")?;
        Ok(())
    }
}

#[derive(Default)]
struct SourceEvidence {
    hashes: HashSet<String>,
    paths: HashSet<String>,
}

impl SourceEvidence {
    fn from_document(document: &Value) -> Self {
        let mut evidence = Self::default();
        if let Some(references) = document.get("references").and_then(Value::as_array) {
            for reference in references.iter().take(MAX_ENTRIES) {
                if let Some(hash) = reference
                    .get("sha256")
                    .and_then(Value::as_str)
                    .filter(|hash| valid_sha256(hash))
                {
                    evidence.hashes.insert(hash.to_owned());
                }
                if let Some(path) = reference
                    .get("path")
                    .and_then(Value::as_str)
                    .filter(|path| safe_member(path))
                {
                    evidence.paths.insert(path.to_owned());
                }
            }
        }
        if let Some(sheets) = document
            .get("validation")
            .and_then(|section| section.get("contactSheets"))
            .and_then(Value::as_array)
        {
            evidence.paths.extend(
                sheets
                    .iter()
                    .take(MAX_ENTRIES)
                    .filter_map(Value::as_str)
                    .filter(|path| safe_member(path))
                    .map(str::to_owned),
            );
        }
        evidence
    }
}

fn legacy_source_path(name: &str) -> bool {
    image_extension(name).is_some()
        && (name.starts_with("references/")
            || name.starts_with("validation/references/")
            || name
                .strip_prefix("validation/")
                .is_some_and(|name| name.starts_with("reference-")))
}

/// Keep only an explicit generated preview. Private member bytes are never passed
/// to the publisher; an equal-length candidate is read only to rule out a source alias.
fn retain_declared_preview(
    manifest: &mut Manifest,
    sources: SourceEvidence,
    mut read: impl FnMut(&str) -> Result<Option<Vec<u8>>, String>,
    size_matches: impl Fn(&str, u64) -> bool,
) -> Result<Option<Vec<u8>>, String> {
    let declared_hash = manifest.preview_sha256.take();
    let Some(path) = manifest.preview.take().filter(|path| is_preview_path(path)) else {
        return Ok(None);
    };
    let Some(bytes) = read(&path)? else {
        return Ok(None);
    };
    let hash = digest(&bytes);
    if declared_hash
        .as_ref()
        .is_some_and(|expected| &hash != expected)
        || sources.hashes.contains(&hash)
    {
        return Ok(None);
    }
    if sources
        .paths
        .iter()
        .filter(|candidate| size_matches(candidate, bytes.len() as u64))
        .any(|candidate| {
            read(candidate).is_ok_and(|source| source.is_some_and(|source| source == bytes))
        })
    {
        return Ok(None);
    }
    let Ok(image) = prepare_image(bytes) else {
        return Ok(None);
    };
    if image_extension(&path) != Some(image.extension) || digest(&image.bytes) != hash {
        return Ok(None);
    }
    manifest.set_preview(path, &image.bytes);
    Ok(Some(image.bytes))
}

fn zip_inventory(archive: &mut ZipArchive<File>) -> Result<HashMap<String, u64>, String> {
    let mut files = HashMap::new();
    let mut normalized = HashSet::new();
    let mut total: u64 = 0;
    for index in 0..archive.len() {
        let entry = archive.by_index(index).map_err(|_| PROFILE_INVALID)?;
        if entry.encrypted() || entry.is_symlink() {
            return Err(PROFILE_INVALID.into());
        }
        let name = entry.name().strip_suffix('/').unwrap_or(entry.name());
        if !safe_member(name) || !normalized.insert(name.to_ascii_lowercase()) {
            return Err(PROFILE_INVALID.into());
        }
        if entry.is_dir() {
            if !entry.name().ends_with('/') || entry.size() != 0 {
                return Err(PROFILE_INVALID.into());
            }
            continue;
        }
        if !entry.is_file()
            || entry
                .unix_mode()
                .is_some_and(|mode| !matches!(mode & 0o170000, 0 | 0o100000))
        {
            return Err(PROFILE_INVALID.into());
        }
        let limit = match name {
            MANIFEST_FILE => MAX_METADATA_BYTES,
            PROMPT_FILE => MAX_PROMPT_BYTES,
            _ => MAX_FILE_BYTES,
        };
        total = total
            .checked_add(entry.size())
            .ok_or("STYLE_PROFILE_TOO_LARGE")?;
        if entry.size() > limit || total > MAX_PACKAGE_BYTES {
            return Err("STYLE_PROFILE_TOO_LARGE".into());
        }
        files.insert(name.to_owned(), entry.size());
    }
    Ok(files)
}

fn read_zip_member(
    archive: &mut ZipArchive<File>,
    name: &str,
    limit: u64,
) -> Result<Vec<u8>, String> {
    let entry = archive.by_name(name).map_err(|_| PROFILE_INVALID)?;
    let size = entry.size();
    if !entry.is_file() || size > limit {
        return Err(PROFILE_INVALID.into());
    }
    let bytes = read_bounded(entry, limit)?;
    if bytes.len() as u64 != size {
        return Err(PROFILE_INVALID.into());
    }
    Ok(bytes)
}

fn local_manifest(directory: &Path) -> Result<(Value, Manifest), String> {
    let document: Value =
        serde_json::from_slice(&read_member(directory, MANIFEST_FILE, MAX_METADATA_BYTES)?)
            .map_err(|_| PROFILE_INVALID)?;
    let manifest = Manifest::from_document(&document)?;
    Ok((document, manifest))
}

pub(super) fn read_current_manifest(
    directory: &Path,
    expected_id: &str,
) -> Result<Manifest, String> {
    let (document, mut manifest) = local_manifest(directory)?;
    if manifest.schema_version != SCHEMA_VERSION
        || manifest.id != expected_id
        || !manifest.valid_preview_record()
    {
        return Err(PROFILE_INVALID.into());
    }
    manifest.sanitize()?;
    if serde_json::to_value(&manifest).map_err(|_| PROFILE_INVALID)? != document {
        return Err(PROFILE_INVALID.into());
    }
    Ok(manifest)
}

pub(super) fn migrate_directory(directory: &Path, expected_id: &str) -> Result<(), String> {
    let (document, mut manifest) = local_manifest(directory)?;
    if manifest.id != expected_id {
        return Err(PROFILE_INVALID.into());
    }
    if manifest.schema_version != SCHEMA_VERSION
        || !manifest.valid_preview_record()
        || document.get("references").is_some()
    {
        let prompt = read_member(directory, PROMPT_FILE, MAX_PROMPT_BYTES)?;
        read_prompt(&prompt)?;
        let mut sources = SourceEvidence::from_document(&document);
        for entry in WalkDir::new(directory)
            .follow_links(false)
            .min_depth(1)
            .into_iter()
            .take(MAX_ENTRIES)
            .filter_map(Result::ok)
            .filter(|entry| entry.file_type().is_file())
        {
            let name = entry
                .path()
                .strip_prefix(directory)
                .ok()
                .and_then(|path| path.to_str())
                .map(|name| name.replace('\\', "/"));
            if let Some(name) = name.filter(|name| safe_member(name) && legacy_source_path(name)) {
                sources.paths.insert(name);
            }
        }
        let _ = retain_declared_preview(
            &mut manifest,
            sources,
            |path| read_optional_legacy_image(directory, path),
            |path, length| {
                member_path(directory, path).is_ok_and(|path| {
                    fs::symlink_metadata(path)
                        .is_ok_and(|metadata| metadata.is_file() && metadata.len() == length)
                })
            },
        )?;
    }
    manifest.sanitize()?;
    if serde_json::to_value(&manifest).map_err(|_| PROFILE_INVALID)? != document {
        // Publish the new manifest first. It names the same verified prompt and
        // generated preview bytes. If interrupted, the next open finishes the purge.
        write_private_json(&directory.join(MANIFEST_FILE), &manifest)
            .map_err(|_| "STYLE_PROFILE_MIGRATION_FAILED")?;
    }
    purge_other_members(directory, &manifest)
}

fn read_optional_legacy_image(directory: &Path, name: &str) -> Result<Option<Vec<u8>>, String> {
    let path = member_path(directory, name)?;
    match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_file() && metadata.len() <= MAX_FILE_BYTES => {
            read_bounded(open_regular(&path, MAX_FILE_BYTES)?, MAX_FILE_BYTES).map(Some)
        }
        Ok(_) => Ok(None),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("STYLE_PROFILE_READ_FAILED".into()),
    }
}

fn purge_other_members(directory: &Path, manifest: &Manifest) -> Result<(), String> {
    let mut changed = false;
    for entry in fs::read_dir(directory).map_err(|_| "STYLE_PROFILE_MIGRATION_FAILED")? {
        let entry = entry.map_err(|_| "STYLE_PROFILE_MIGRATION_FAILED")?;
        let name = entry.file_name();
        let kind = entry
            .file_type()
            .map_err(|_| "STYLE_PROFILE_MIGRATION_FAILED")?;
        if kind.is_file()
            && name.to_str().is_some_and(|name| {
                matches!(name, MANIFEST_FILE | PROMPT_FILE)
                    || manifest.preview.as_deref() == Some(name)
            })
        {
            continue;
        }
        if kind.is_dir() {
            fs::remove_dir_all(entry.path())
        } else {
            remove_non_directory(&entry.path(), kind)
        }
        .map_err(|_| "STYLE_PROFILE_MIGRATION_FAILED")?;
        changed = true;
    }
    if changed {
        super::sync_directory(directory);
    }
    Ok(())
}

fn remove_non_directory(path: &Path, kind: fs::FileType) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if kind.is_symlink_dir() {
            return fs::remove_dir(path);
        }
    }
    let _ = kind;
    fs::remove_file(path)
}

/// A bounded style package needs neither ZIP64 nor a multi-disk archive. Check
/// the footer before the ZIP reader allocates from the advertised entry count.
/// The count also detects duplicate names that the reader otherwise collapses.
fn read_zip_directory(file: &mut File) -> Result<(usize, u64), String> {
    let length = file.metadata().map_err(|_| PROFILE_INVALID)?.len();
    if !(22..=MAX_PACKAGE_BYTES + MAX_ZIP_DIRECTORY_BYTES).contains(&length) {
        return Err("STYLE_PROFILE_TOO_LARGE".into());
    }
    let tail_length = length.min(22 + u64::from(u16::MAX)) as usize;
    file.seek(SeekFrom::End(-(tail_length as i64)))
        .map_err(|_| PROFILE_INVALID)?;
    let mut tail = vec![0; tail_length];
    file.read_exact(&mut tail).map_err(|_| PROFILE_INVALID)?;
    let (offset, footer) = tail
        .windows(22)
        .enumerate()
        .rev()
        .find(|(offset, footer)| {
            footer[..4] == ZIP_END_SIGNATURE
                && offset + 22 + usize::from(u16::from_le_bytes([footer[20], footer[21]]))
                    == tail.len()
        })
        .ok_or(PROFILE_INVALID)?;
    let count = usize::from(u16::from_le_bytes([footer[10], footer[11]]));
    let central_size = u64::from(u32::from_le_bytes(footer[12..16].try_into().unwrap()));
    let central_start = u64::from(u32::from_le_bytes(footer[16..20].try_into().unwrap()));
    let footer_offset = length - tail_length as u64 + offset as u64;
    if footer[4..8] != [0; 4]
        || footer[8..10] != footer[10..12]
        || count == 0
        || count > MAX_ENTRIES
        || central_size > MAX_ZIP_DIRECTORY_BYTES
        || central_start + central_size != footer_offset
    {
        return Err(PROFILE_INVALID.into());
    }
    file.seek(SeekFrom::Start(0)).map_err(|_| PROFILE_INVALID)?;
    Ok((count, central_start))
}

pub(super) fn read_bounded(mut reader: impl Read, limit: u64) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    reader
        .by_ref()
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "STYLE_PROFILE_READ_FAILED")?;
    if bytes.len() as u64 > limit {
        return Err("STYLE_PROFILE_TOO_LARGE".into());
    }
    Ok(bytes)
}

pub(super) fn ensure_directory(directory: &Path) -> Result<(), String> {
    if fs::symlink_metadata(directory).is_ok_and(|metadata| metadata.file_type().is_dir()) {
        Ok(())
    } else {
        Err(PROFILE_INVALID.into())
    }
}

/// Refuse symlinks at the leaf and enforce byte bounds before and after opening.
pub(super) fn open_regular(path: &Path, limit: u64) -> Result<File, String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "STYLE_PROFILE_READ_FAILED")?;
    if !metadata.file_type().is_file() {
        return Err(PROFILE_INVALID.into());
    }
    if metadata.len() > limit {
        return Err("STYLE_PROFILE_TOO_LARGE".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options
        .open(path)
        .map_err(|_| "STYLE_PROFILE_READ_FAILED")?;
    let metadata = file.metadata().map_err(|_| "STYLE_PROFILE_READ_FAILED")?;
    if !metadata.is_file() {
        return Err(PROFILE_INVALID.into());
    }
    if metadata.len() > limit {
        return Err("STYLE_PROFILE_TOO_LARGE".into());
    }
    Ok(file)
}

fn member_path(directory: &Path, name: &str) -> Result<PathBuf, String> {
    if !safe_member(name) {
        return Err(PROFILE_INVALID.into());
    }
    ensure_directory(directory)?;
    let mut path = directory.to_path_buf();
    let mut parts = name.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        if parts.peek().is_some() {
            ensure_directory(&path)?;
        }
    }
    Ok(path)
}

pub(super) fn read_member(directory: &Path, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    read_bounded(open_regular(&member_path(directory, name)?, limit)?, limit)
}
