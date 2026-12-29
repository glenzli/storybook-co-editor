//! Local conversation persistence. Book identity is independent of the extracted
//! workspace and of the bytes written to the storybook publication archive.
use crate::local_image_import::MAX_FILE_BYTES;
use crate::project_manager::ProjectManager;
use crate::project_operations;
use crate::project_storage;
use crate::storyboard_assets::{is_reference_filename, reference_path, REFERENCE_DIRECTORY};
use chrono::Utc;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

const INVALID: &str = "STORYBOARD_CONVERSATION_INVALID";
const NOT_FOUND: &str = "STORYBOARD_CONVERSATION_NOT_FOUND";
const STALE: &str = "STORYBOARD_CONVERSATION_STALE";
const STORAGE_FAILED: &str = "STORYBOARD_CONVERSATION_STORAGE_FAILED";
const CORRUPT: &str = "STORYBOARD_CONVERSATION_CORRUPT";
const ATTACHMENT_FAILED: &str = "STORYBOARD_CONVERSATION_ATTACHMENT_FAILED";
const MIGRATION_PENDING: &str = "STORYBOARD_CONVERSATION_MIGRATION_PENDING";
const WARNING_EVENT: &str = "storybook-conversation-warning";
const MAX_SEQUENCE: u64 = 9_007_199_254_740_991;
const SNAPSHOT_NATIVE_LIMIT: usize = 4;
const SNAPSHOT_NATIVE_BYTES: usize = 256_000;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeHistory {
    pub completed_exchanges: u64,
    pub entries: Vec<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    id: String,
    title: String,
    created_at: i64,
    updated_at: i64,
    turn_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    page_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationList {
    active_id: Option<String>,
    conversations: Vec<ConversationSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unavailable_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSnapshot {
    summary: ConversationSummary,
    turns: Vec<Value>,
    receipt: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    native_history: Option<NativeHistory>,
    available_attachments: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct UiRecord {
    summary: ConversationSummary,
    turns: Vec<Value>,
    receipt: Value,
}

/// Listing ignores large transcript fields instead of allocating each one.
#[derive(Deserialize)]
struct SummaryRecord {
    summary: ConversationSummary,
    turns: Vec<serde::de::IgnoredAny>,
    #[serde(rename = "receipt")]
    _receipt: serde::de::IgnoredAny,
}

impl SummaryRecord {
    fn valid_for(&self, id: &str) -> bool {
        self.summary.id == id && self.summary.turn_count == self.turns.len()
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActiveRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pages: std::collections::BTreeMap<String, String>,
}

fn validate_page_scope(page_id: Option<&str>) -> Result<Option<&str>, String> {
    if page_id.is_some_and(|id| !crate::storyboard_jobs::valid_id(id, 128)) {
        return Err(INVALID.into());
    }
    Ok(page_id)
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeIndex {
    completed_exchanges: u64,
}

fn valid_uuid(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|value| value.to_string() == id)
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct BookKey(String);

impl BookKey {
    fn draft(workspace_id: &str) -> Self {
        Self(format!("workspace-{workspace_id}"))
    }

    fn from_path(path: &Path) -> Result<Self, String> {
        let canonical = path.canonicalize().map_err(|_| STORAGE_FAILED)?;
        let mut hasher = Sha256::new();
        // Canonical path bytes, not a lossy string, identify the saved file.
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            hasher.update(canonical.as_os_str().as_bytes());
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            for unit in canonical.as_os_str().encode_wide() {
                hasher.update(unit.to_le_bytes());
            }
        }
        #[cfg(not(any(unix, windows)))]
        hasher.update(canonical.to_string_lossy().as_bytes());
        Ok(Self(format!("book-{:x}", hasher.finalize())))
    }

    fn parse(value: String) -> Result<Self, String> {
        if value.strip_prefix("workspace-").is_some_and(valid_uuid)
            || value.strip_prefix("book-").is_some_and(|hash| {
                hash.len() == 64
                    && hash
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            })
        {
            Ok(Self(value))
        } else {
            Err(CORRUPT.into())
        }
    }
}

#[derive(Debug)]
pub(crate) struct ConversationBinding {
    workspace_id: String,
    key: BookKey,
    pending: Option<PendingMigration>,
    warning: Option<String>,
}

#[derive(Clone, Debug)]
struct PendingMigration {
    target: BookKey,
    token: String,
    source_fingerprint: Option<String>,
    capture_allowed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct MigrationJournal {
    source: String,
    target: String,
    token: String,
    source_fingerprint: Option<String>,
}

impl ConversationBinding {
    fn draft(workspace_id: &str) -> Self {
        Self {
            workspace_id: workspace_id.to_string(),
            key: BookKey::draft(workspace_id),
            pending: None,
            warning: None,
        }
    }
}

fn local_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|path| path.join("storybook-conversations"))
        .map_err(|_| STORAGE_FAILED.into())
}

fn exists_directory(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => Ok(true),
        Ok(_) => Err(CORRUPT.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(STORAGE_FAILED.into()),
    }
}

fn ensure_directory(path: &Path) -> Result<(), String> {
    if exists_directory(path)? {
        return Ok(());
    }
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path).map_err(|_| STORAGE_FAILED)?;
    if !exists_directory(path)? {
        return Err(STORAGE_FAILED.into());
    }
    Ok(())
}

fn regular_file(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => Ok(Some(metadata)),
        Ok(_) => Err(CORRUPT.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(STORAGE_FAILED.into()),
    }
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    if regular_file(path)?.is_none() {
        return Ok(None);
    }
    let file = File::open(path).map_err(|_| STORAGE_FAILED)?;
    serde_json::from_reader(BufReader::new(file))
        .map(Some)
        .map_err(|error| {
            if error.is_io() {
                STORAGE_FAILED.into()
            } else {
                CORRUPT.into()
            }
        })
}

fn atomic_write(
    path: &Path,
    write: impl FnOnce(&mut File) -> Result<(), String>,
) -> Result<(), String> {
    let parent = path.parent().ok_or(STORAGE_FAILED)?;
    ensure_directory(parent)?;
    regular_file(path)?;
    let temporary = parent.join(format!(".write-{}.tmp", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options.open(&temporary).map_err(|_| STORAGE_FAILED)?;
        write(&mut file)?;
        file.sync_all().map_err(|_| STORAGE_FAILED)?;
        drop(file);
        fs::rename(&temporary, path).map_err(|_| STORAGE_FAILED)?;
        // The file itself is durable before publishing the rename. Directory
        // synchronization is best effort on filesystems supporting it.
        #[cfg(unix)]
        let _ = File::open(parent).and_then(|directory| directory.sync_all());
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    atomic_write(path, |file| {
        serde_json::to_writer(file, value).map_err(|_| STORAGE_FAILED.into())
    })
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn short_title(turns: &[Value]) -> String {
    let label = turns.iter().find_map(|turn| {
        let intent = &turn["intent"];
        ["userLabel", "message"]
            .iter()
            .find_map(|key| intent[*key].as_str().filter(|text| !text.trim().is_empty()))
    });
    let normalized = label
        .unwrap_or_default()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut characters = normalized.chars();
    let mut title: String = characters.by_ref().take(72).collect();
    if characters.next().is_some() {
        title.push('…');
    }
    title
}

fn turn_id(turn: &Value) -> Result<&str, String> {
    turn["id"]
        .as_str()
        .filter(|id| !id.trim().is_empty() && id.len() <= 256 && !id.chars().any(char::is_control))
        .ok_or_else(|| INVALID.into())
}

fn validate_turns(previous: &[Value], next: &[Value]) -> Result<(), String> {
    let mut ids = HashSet::new();
    for turn in next {
        if !turn.is_object() || !ids.insert(turn_id(turn)?) {
            return Err(INVALID.into());
        }
    }
    if next.len() < previous.len() {
        return Err(STALE.into());
    }
    for (old, new) in previous.iter().zip(next) {
        if turn_id(old)? != turn_id(new)?
            || (old["status"].is_string()
                && old["status"] != "pending"
                && new["status"] == "pending")
            || (old["clarificationAnswered"] == true && new["clarificationAnswered"] != true)
        {
            return Err(STALE.into());
        }
    }
    Ok(())
}

fn attachment_names<'a>(
    values: impl Iterator<Item = &'a Value>,
    native: bool,
) -> Result<BTreeSet<String>, String> {
    let mut names = BTreeSet::new();
    for value in values {
        let files = if native {
            value.get("attachmentFilenames")
        } else {
            value.pointer("/intent/attachments")
        };
        let Some(files) = files.filter(|value| !value.is_null()) else {
            continue;
        };
        for filename in files.as_array().ok_or(ATTACHMENT_FAILED)? {
            let filename = filename
                .as_str()
                .filter(|name| is_reference_filename(name))
                .ok_or(ATTACHMENT_FAILED)?;
            names.insert(filename.to_string());
        }
    }
    Ok(names)
}

fn reference_bytes(path: &Path, filename: &str) -> Result<Option<Vec<u8>>, String> {
    if !is_reference_filename(filename) {
        return Err(ATTACHMENT_FAILED.into());
    }
    let metadata = regular_file(path).map_err(|_| ATTACHMENT_FAILED)?;
    let Some(metadata) = metadata else {
        return Ok(None);
    };
    if metadata.len() > MAX_FILE_BYTES {
        return Err(ATTACHMENT_FAILED.into());
    }
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|_| ATTACHMENT_FAILED)?;
    let hash = format!("{:x}", Sha256::digest(&bytes));
    if bytes.len() as u64 > MAX_FILE_BYTES
        || !filename
            .strip_prefix("style-ref-")
            .is_some_and(|name| name.starts_with(&format!("{hash}.")))
    {
        return Err(ATTACHMENT_FAILED.into());
    }
    Ok(Some(bytes))
}

fn write_reference(path: &Path, bytes: &[u8]) -> Result<(), String> {
    atomic_write(path, |file| {
        file.write_all(bytes).map_err(|_| ATTACHMENT_FAILED.into())
    })
    .map_err(|_| ATTACHMENT_FAILED.into())
}

struct BookStore {
    root: PathBuf,
    key: BookKey,
}

impl BookStore {
    fn new(root: &Path, key: &BookKey) -> Self {
        Self {
            root: root.to_path_buf(),
            key: key.clone(),
        }
    }

    fn directory(&self) -> PathBuf {
        self.root.join("books").join(&self.key.0)
    }

    fn conversations(&self) -> PathBuf {
        self.directory().join("conversations")
    }

    fn ensure(&self) -> Result<(), String> {
        ensure_directory(&self.root)?;
        ensure_directory(&self.root.join("books"))?;
        ensure_directory(&self.directory())?;
        ensure_directory(&self.conversations())
    }

    fn conversation(&self, id: &str) -> Result<PathBuf, String> {
        if !valid_uuid(id) {
            return Err(INVALID.into());
        }
        // Check every store-owned directory before following its child paths.
        for directory in [
            &self.root,
            &self.root.join("books"),
            &self.directory(),
            &self.conversations(),
        ] {
            if !exists_directory(directory)? {
                return Err(NOT_FOUND.into());
            }
        }
        let path = self.conversations().join(id);
        if !exists_directory(&path)? {
            return Err(NOT_FOUND.into());
        }
        Ok(path)
    }

    fn read_ui(&self, id: &str) -> Result<(PathBuf, UiRecord), String> {
        let directory = self.conversation(id)?;
        let record: UiRecord = read_json(&directory.join("ui.json"))?.ok_or(CORRUPT)?;
        if record.summary.id != id || record.summary.turn_count != record.turns.len() {
            return Err(CORRUPT.into());
        }
        Ok((directory, record))
    }

    fn set_active(&self, id: &str, page_id: Option<&str>) -> Result<(), String> {
        let path = self.directory().join("active.json");
        let mut active = read_json::<ActiveRecord>(&path)
            .ok()
            .flatten()
            .unwrap_or_default();
        if let Some(page_id) = page_id {
            active.pages.insert(page_id.to_owned(), id.to_owned());
        } else {
            active.active_id = Some(id.to_owned());
        }
        write_json(&path, &active)
    }

    fn list(
        &self,
        warning: Option<&str>,
        page_id: Option<&str>,
    ) -> Result<ConversationList, String> {
        let mut result = ConversationList {
            active_id: None,
            conversations: Vec::new(),
            unavailable_count: None,
            warning: warning.map(str::to_owned),
        };
        if !exists_directory(&self.root)?
            || !exists_directory(&self.root.join("books"))?
            || !exists_directory(&self.directory())?
            || !exists_directory(&self.conversations())?
        {
            return Ok(result);
        }
        let mut unavailable = 0;
        for entry in fs::read_dir(self.conversations()).map_err(|_| STORAGE_FAILED)? {
            let entry = entry.map_err(|_| STORAGE_FAILED)?;
            let name = entry.file_name();
            let Some(id) = name.to_str().filter(|id| valid_uuid(id)) else {
                continue;
            };
            let summary = if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                read_json::<SummaryRecord>(&entry.path().join("ui.json"))
                    .ok()
                    .flatten()
                    .filter(|record| record.valid_for(id))
                    .map(|record| record.summary)
            } else {
                None
            };
            match summary.filter(|summary| summary.id == id) {
                Some(summary) if summary.page_id.as_deref() == page_id => {
                    result.conversations.push(summary)
                }
                Some(_) => (),
                None => unavailable += 1,
            }
        }
        result.conversations.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then(b.created_at.cmp(&a.created_at))
                .then(a.id.cmp(&b.id))
        });
        let mut corrupted_active = false;
        match read_json::<ActiveRecord>(&self.directory().join("active.json")) {
            Ok(Some(record)) => {
                let active_id = match page_id {
                    Some(page_id) => record.pages.get(page_id),
                    None => record.active_id.as_ref(),
                };
                if let Some(id) = active_id {
                    if result.conversations.iter().any(|summary| summary.id == *id) {
                        result.active_id = Some(id.clone());
                    } else {
                        corrupted_active = true;
                    }
                }
            }
            Ok(None) => (),
            Err(_) => corrupted_active = true,
        }
        if result.active_id.is_none() {
            result.active_id = result
                .conversations
                .first()
                .map(|summary| summary.id.clone());
        }
        if unavailable > 0 || corrupted_active {
            result.unavailable_count = Some(unavailable);
            if result.warning.is_none() {
                result.warning = Some(CORRUPT.into());
            }
        }
        Ok(result)
    }

    fn create(
        &self,
        workspace: &Path,
        warning: Option<&str>,
        page_id: Option<&str>,
    ) -> Result<ConversationSnapshot, String> {
        self.ensure()?;
        let id = Uuid::new_v4().to_string();
        let directory = self.conversations().join(&id);
        ensure_directory(&directory)?;
        let now = now_ms();
        let record = UiRecord {
            summary: ConversationSummary {
                id: id.clone(),
                title: String::new(),
                created_at: now,
                updated_at: now,
                turn_count: 0,
                page_id: page_id.map(str::to_owned),
            },
            turns: Vec::new(),
            receipt: Value::Null,
        };
        if let Err(error) = write_json(&directory.join("ui.json"), &record) {
            let _ = fs::remove_dir(&directory);
            return Err(error);
        }
        self.set_active(&id, page_id)?;
        self.snapshot(directory, record, workspace, warning)
    }

    fn open(
        &self,
        id: &str,
        workspace: &Path,
        warning: Option<&str>,
        page_id: Option<&str>,
    ) -> Result<ConversationSnapshot, String> {
        let (directory, record) = self.read_ui(id)?;
        if record.summary.page_id.as_deref() != page_id {
            return Err(NOT_FOUND.into());
        }
        let snapshot = self.snapshot(directory, record, workspace, warning)?;
        self.set_active(id, page_id)?;
        Ok(snapshot)
    }

    fn save_ui(
        &self,
        id: &str,
        workspace: &Path,
        turns: Vec<Value>,
        receipt: Value,
    ) -> Result<ConversationSummary, String> {
        let (directory, mut record) = self.read_ui(id)?;
        validate_turns(&record.turns, &turns)?;
        let old_refs = attachment_names(record.turns.iter(), false)?;
        let new_refs = attachment_names(turns.iter(), false)?;
        archive_attachments(&directory, workspace, &new_refs, &old_refs)?;
        if record.turns == turns && record.receipt == receipt {
            return Ok(record.summary);
        }
        record.summary.title = short_title(&turns);
        record.summary.turn_count = turns.len();
        record.summary.updated_at = now_ms().max(record.summary.updated_at.saturating_add(1));
        record.turns = turns;
        record.receipt = receipt;
        write_json(&directory.join("ui.json"), &record)?;
        Ok(record.summary)
    }

    fn snapshot(
        &self,
        directory: PathBuf,
        record: UiRecord,
        workspace: &Path,
        warning: Option<&str>,
    ) -> Result<ConversationSnapshot, String> {
        let mut warning = warning.map(str::to_owned);
        let history = match snapshot_native_history(&directory) {
            Ok(history) => Some(history),
            Err(error) => {
                if warning.is_none() {
                    warning = Some(error);
                }
                None
            }
        };
        let (available_attachments, unavailable) =
            restore_attachments(&directory, workspace, &record.turns);
        if unavailable && warning.is_none() {
            warning = Some(ATTACHMENT_FAILED.into());
        }
        Ok(ConversationSnapshot {
            summary: record.summary,
            turns: record.turns,
            receipt: record.receipt,
            native_history: history,
            available_attachments,
            warning,
        })
    }
}

fn archive_attachments(
    conversation: &Path,
    workspace: &Path,
    names: &BTreeSet<String>,
    already_recorded: &BTreeSet<String>,
) -> Result<(), String> {
    if names.is_empty() {
        return Ok(());
    }
    let cache = conversation.join("attachments");
    ensure_directory(&cache).map_err(|_| ATTACHMENT_FAILED)?;
    for filename in names {
        let archived = cache.join(filename);
        if matches!(reference_bytes(&archived, filename), Ok(Some(_))) {
            continue;
        }
        let source = reference_path(workspace, filename)
            .ok()
            .and_then(|path| reference_bytes(&path, filename).ok().flatten());
        if let Some(bytes) = source {
            write_reference(&archived, &bytes)?;
        } else if !already_recorded.contains(filename) {
            // Never report a newly referenced, unavailable attachment as archived.
            return Err(ATTACHMENT_FAILED.into());
        }
    }
    Ok(())
}

fn restore_attachments(
    conversation: &Path,
    workspace: &Path,
    turns: &[Value],
) -> (Vec<String>, bool) {
    let mut names = BTreeSet::new();
    let mut unavailable = false;
    for turn in turns {
        match attachment_names(std::iter::once(turn), false) {
            Ok(references) => names.extend(references),
            Err(_) => unavailable = true,
        }
    }
    let cache = conversation.join("attachments");
    // This cache belongs to this conversation, including references persisted
    // by native exchanges before their corresponding UI turn was saved.
    let mut cache_safe = match exists_directory(&cache) {
        Ok(true) => {
            match fs::read_dir(&cache) {
                Ok(entries) => {
                    for entry in entries {
                        match entry {
                            Ok(entry) => {
                                if let Some(name) = entry
                                    .file_name()
                                    .to_str()
                                    .filter(|name| is_reference_filename(name))
                                {
                                    names.insert(name.to_string());
                                }
                            }
                            Err(_) => unavailable = true,
                        }
                    }
                }
                Err(_) => unavailable = true,
            }
            true
        }
        Ok(false) => false,
        Err(_) => {
            unavailable = true;
            false
        }
    };
    let mut available = Vec::new();
    let destination = workspace.join(REFERENCE_DIRECTORY);
    for filename in names {
        if let Ok(path) = reference_path(workspace, &filename) {
            if let Ok(Some(bytes)) = reference_bytes(&path, &filename) {
                // Repair a missing cache from an existing, validated project reference.
                if !cache_safe {
                    cache_safe = ensure_directory(&cache).is_ok();
                }
                if !cache_safe
                    || (!matches!(
                        reference_bytes(&cache.join(&filename), &filename),
                        Ok(Some(_))
                    ) && write_reference(&cache.join(&filename), &bytes).is_err())
                {
                    unavailable = true;
                }
                available.push(filename);
                continue;
            }
        }
        if !cache_safe
            || !exists_directory(workspace).unwrap_or(false)
            || ensure_directory(&destination).is_err()
        {
            unavailable = true;
            continue;
        }
        let target = destination.join(&filename);
        // A present but invalid project attachment may be adopted art. Leave
        // that file alone rather than replacing it from chat history.
        if !matches!(regular_file(&target), Ok(None)) {
            unavailable = true;
            continue;
        }
        match reference_bytes(&cache.join(&filename), &filename) {
            Ok(Some(bytes)) if write_reference(&target, &bytes).is_ok() => available.push(filename),
            _ => unavailable = true,
        }
    }
    (available, unavailable)
}

fn native_directory(conversation: &Path) -> Result<PathBuf, String> {
    let directory = conversation.join("native");
    exists_directory(&directory)?;
    Ok(directory)
}

fn native_index(native: &Path) -> Result<NativeIndex, String> {
    let index: NativeIndex = read_json(&native.join("index.json"))?.unwrap_or_default();
    if index.completed_exchanges > MAX_SEQUENCE {
        return Err(CORRUPT.into());
    }
    Ok(index)
}

fn entry_path(native: &Path, sequence: u64) -> PathBuf {
    native.join(format!("{sequence:020}.json"))
}

fn read_native_entry(native: &Path, sequence: u64) -> Result<Value, String> {
    let value: Value = read_json(&entry_path(native, sequence))?.ok_or(CORRUPT)?;
    if !value.is_object() {
        return Err(CORRUPT.into());
    }
    Ok(value)
}

fn read_native_suffix(
    conversation: &Path,
    limit: usize,
    byte_limit: usize,
) -> Result<NativeHistory, String> {
    if limit == 0 || byte_limit == 0 {
        return Err(INVALID.into());
    }
    let native = native_directory(conversation)?;
    let completed = native_index(&native)?.completed_exchanges;
    let mut entries = Vec::new();
    let mut bytes = 0usize;
    for sequence in (1..=completed).rev() {
        if entries.len() == limit {
            break;
        }
        let size = regular_file(&entry_path(&native, sequence))?
            .ok_or(CORRUPT)?
            .len();
        let size = usize::try_from(size).map_err(|_| CORRUPT)?;
        // Keep the newest entry even if it alone exceeds the caller's replay budget.
        if !entries.is_empty() && bytes.saturating_add(size) > byte_limit {
            break;
        }
        entries.push(read_native_entry(&native, sequence)?);
        bytes = bytes.saturating_add(size);
    }
    entries.reverse();
    Ok(NativeHistory {
        completed_exchanges: completed,
        entries,
    })
}

fn snapshot_native_history(conversation: &Path) -> Result<NativeHistory, String> {
    let mut history =
        read_native_suffix(conversation, SNAPSHOT_NATIVE_LIMIT, SNAPSHOT_NATIVE_BYTES)?;
    for entry in &mut history.entries {
        // A workspace reopen only needs these reconciliation facts. The native
        // archived entry itself stays complete and is available on demand.
        if let Some(fields) = entry.as_object_mut() {
            fields.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "requestId"
                        | "user"
                        | "assistant"
                        | "provider"
                        | "model"
                        | "effort"
                        | "target"
                        | "attachmentFilenames"
                        | "usage"
                        | "projectRevision"
                        | "previousEditorExecution"
                )
            });
        }
    }
    Ok(history)
}

fn write_native_history(
    conversation: &Path,
    workspace: &Path,
    history: &NativeHistory,
) -> Result<(), String> {
    let native = native_directory(conversation)?;
    let current = native_index(&native)?.completed_exchanges;
    let count = u64::try_from(history.entries.len()).map_err(|_| INVALID)?;
    if count > history.completed_exchanges
        || history.completed_exchanges > MAX_SEQUENCE
        || history.entries.iter().any(|entry| !entry.is_object())
    {
        return Err(INVALID.into());
    }
    if history.completed_exchanges < current {
        return Err(STALE.into());
    }
    let first = history.completed_exchanges - count + 1;
    if history.completed_exchanges > current && (count == 0 || first > current + 1) {
        return Err(STALE.into());
    }
    for (sequence, entry) in (first..).zip(&history.entries) {
        if sequence <= current && read_native_entry(&native, sequence)? != *entry {
            return Err(STALE.into());
        }
    }
    if history.completed_exchanges == current {
        return Ok(());
    }
    let new_entries = (first..)
        .zip(&history.entries)
        .filter(|(sequence, _)| *sequence > current);
    let names = attachment_names(new_entries.clone().map(|(_, entry)| entry), true)?;
    archive_attachments(conversation, workspace, &names, &BTreeSet::new())?;
    ensure_directory(&native)?;
    for (sequence, entry) in new_entries {
        // A previous interrupted write may have left an uncommitted file.
        // The published index is the commit boundary and is written last.
        write_json(&entry_path(&native, sequence), entry)?;
    }
    write_json(
        &native.join("index.json"),
        &NativeIndex {
            completed_exchanges: history.completed_exchanges,
        },
    )
}

fn journal_path(root: &Path, target: &BookKey) -> PathBuf {
    root.join("pending").join(format!("{}.json", target.0))
}

fn remove_journal(root: &Path, target: &BookKey) {
    if !exists_directory(root).unwrap_or(false)
        || !exists_directory(&root.join("pending")).unwrap_or(false)
    {
        return;
    }
    let path = journal_path(root, target);
    if regular_file(&path).is_ok_and(|file| file.is_some()) {
        let _ = fs::remove_file(path);
    }
}

fn read_journal(root: &Path, target: &BookKey) -> Result<Option<MigrationJournal>, String> {
    if !exists_directory(root)? || !exists_directory(&root.join("pending"))? {
        return Ok(None);
    }
    let Some(journal): Option<MigrationJournal> = read_json(&journal_path(root, target))? else {
        return Ok(None);
    };
    let source = BookKey::parse(journal.source.clone())?;
    if journal.target != target.0
        || source == *target
        || !valid_uuid(&journal.token)
        || journal.source_fingerprint.as_ref().is_some_and(|hash| {
            hash.len() != 64
                || !hash
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        })
    {
        return Err(CORRUPT.into());
    }
    Ok(Some(journal))
}

fn copy_store_directory(source: &Path, destination: &Path) -> Result<(), String> {
    if !exists_directory(source)? {
        return Ok(());
    }
    ensure_directory(destination)?;
    for entry in fs::read_dir(source).map_err(|_| STORAGE_FAILED)? {
        let entry = entry.map_err(|_| STORAGE_FAILED)?;
        let kind = entry.file_type().map_err(|_| STORAGE_FAILED)?;
        let output = destination.join(entry.file_name());
        if kind.is_dir() {
            copy_store_directory(&entry.path(), &output)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), &output).map_err(|_| STORAGE_FAILED)?;
            File::open(output)
                .and_then(|file| file.sync_all())
                .map_err(|_| STORAGE_FAILED)?;
        } else {
            // Archive data never follows a symbolic link or copies a special file.
            return Err(CORRUPT.into());
        }
    }
    Ok(())
}

fn store_fingerprint(directory: &Path) -> Result<String, String> {
    fn hash_directory(root: &Path, path: &Path, hash: &mut Sha256) -> Result<(), String> {
        let mut entries = fs::read_dir(path)
            .map_err(|_| STORAGE_FAILED)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| STORAGE_FAILED)?;
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let path = entry.path();
            let relative = path
                .strip_prefix(root)
                .map_err(|_| CORRUPT)?
                .as_os_str()
                .as_encoded_bytes();
            let kind = entry.file_type().map_err(|_| STORAGE_FAILED)?;
            hash.update((relative.len() as u64).to_le_bytes());
            hash.update(relative);
            if kind.is_dir() {
                hash.update([0]);
                hash_directory(root, &path, hash)?;
            } else if kind.is_file() {
                hash.update([1]);
                let mut file = File::open(&path).map_err(|_| STORAGE_FAILED)?;
                let length = file.metadata().map_err(|_| STORAGE_FAILED)?.len();
                hash.update(length.to_le_bytes());
                let mut buffer = [0; 32 * 1024];
                loop {
                    let size = file.read(&mut buffer).map_err(|_| STORAGE_FAILED)?;
                    if size == 0 {
                        break;
                    }
                    hash.update(&buffer[..size]);
                }
                if file.metadata().map_err(|_| STORAGE_FAILED)?.len() != length {
                    return Err(STALE.into());
                }
            } else {
                return Err(CORRUPT.into());
            }
        }
        Ok(())
    }
    let mut hash = Sha256::new();
    if exists_directory(directory)? {
        hash_directory(directory, directory, &mut hash)?;
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn book_fingerprint(root: &Path, key: &BookKey) -> Result<String, String> {
    // Parent directories may be absent for a new book, but cannot be symlinks.
    exists_directory(root)?;
    exists_directory(&root.join("books"))?;
    store_fingerprint(&BookStore::new(root, key).directory())
}

fn clone_book(root: &Path, journal: &MigrationJournal) -> Result<(), String> {
    let source_key = BookKey::parse(journal.source.clone())?;
    let target_key = BookKey::parse(journal.target.clone())?;
    if source_key == target_key {
        return Err(INVALID.into());
    }
    ensure_directory(root)?;
    let books = root.join("books");
    ensure_directory(&books)?;
    let source = BookStore::new(root, &source_key).directory();
    let target = BookStore::new(root, &target_key).directory();
    let expected = journal.source_fingerprint.as_deref().ok_or(STALE)?;
    if store_fingerprint(&source)? != expected {
        return Err(STALE.into());
    }
    let stage = books.join(format!(".copy-{}", Uuid::new_v4()));
    ensure_directory(&stage)?;
    let result = (|| {
        copy_store_directory(&source, &stage)?;
        if store_fingerprint(&stage)? != expected {
            return Err(STALE.into());
        }
        // A reopen can distinguish a completed publish from an interrupted
        // migration even if cleanup of the pending journal failed.
        write_json(&stage.join("migration.json"), journal)?;
        let backup = if exists_directory(&target)? {
            let backups = root.join("backups");
            ensure_directory(&backups)?;
            let backup = backups.join(format!("{}-{}", target_key.0, Uuid::new_v4()));
            fs::rename(&target, &backup).map_err(|_| STORAGE_FAILED)?;
            Some(backup)
        } else {
            None
        };
        if fs::rename(&stage, &target).is_err() {
            if let Some(backup) = backup {
                let _ = fs::rename(backup, &target);
            }
            return Err(STORAGE_FAILED.into());
        }
        #[cfg(unix)]
        let _ = File::open(books).and_then(|directory| directory.sync_all());
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&stage);
    }
    result
}

fn retry_migration(root: &Path, binding: &mut ConversationBinding) -> Result<(), String> {
    let Some(mut pending) = binding.pending.clone() else {
        return Ok(());
    };
    if pending.source_fingerprint.is_none() && pending.capture_allowed {
        pending.source_fingerprint = book_fingerprint(root, &binding.key).ok();
        binding.pending = Some(pending.clone());
    }
    let journal = MigrationJournal {
        source: binding.key.0.clone(),
        target: pending.target.0.clone(),
        token: pending.token.clone(),
        source_fingerprint: pending.source_fingerprint.clone(),
    };
    // The journal is recoverable across an application restart when the
    // filesystem is writable. A failed journal write does not discard the
    // old binding or prevent an immediate migration attempt.
    let _ = ensure_directory(root)
        .and_then(|()| ensure_directory(&root.join("pending")))
        .and_then(|()| write_json(&journal_path(root, &pending.target), &journal));
    let migrated = if migration_published(root, &pending.target, &journal) {
        Ok(())
    } else {
        clone_book(root, &journal)
    };
    match migrated {
        Ok(()) => {
            binding.key = pending.target;
            binding.pending = None;
            binding.warning = None;
            remove_journal(root, &binding.key);
            Ok(())
        }
        Err(error) => {
            binding.warning = Some(MIGRATION_PENDING.into());
            Err(error)
        }
    }
}

fn migration_published(root: &Path, key: &BookKey, journal: &MigrationJournal) -> bool {
    let target = BookStore::new(root, key).directory();
    exists_directory(root).unwrap_or(false)
        && exists_directory(&root.join("books")).unwrap_or(false)
        && exists_directory(&target).unwrap_or(false)
        && read_json::<MigrationJournal>(&target.join("migration.json"))
            .ok()
            .flatten()
            .as_ref()
            == Some(journal)
}

fn reopen_binding(root: &Path, workspace_id: &str, key: BookKey) -> ConversationBinding {
    let mut binding = ConversationBinding {
        workspace_id: workspace_id.to_string(),
        key: key.clone(),
        pending: None,
        warning: None,
    };
    match read_journal(root, &key) {
        Ok(Some(journal)) => {
            if migration_published(root, &key, &journal) {
                remove_journal(root, &key);
            } else if let Ok(source) = BookKey::parse(journal.source) {
                binding.key = source;
                binding.pending = Some(PendingMigration {
                    target: key,
                    token: journal.token,
                    source_fingerprint: journal.source_fingerprint,
                    capture_allowed: false,
                });
                let _ = retry_migration(root, &mut binding);
            }
        }
        Ok(None) => (),
        Err(error) => binding.warning = Some(error),
    }
    binding
}

fn report_warning(app: &AppHandle, binding: &ConversationBinding, previous: Option<&str>) {
    if binding.warning.as_deref() != previous
        && (binding.warning.is_some() || previous == Some(MIGRATION_PENDING))
    {
        let _ = app.emit(
            WARNING_EVENT,
            json!({"workspaceId":binding.workspace_id,"warning":binding.warning}),
        );
    }
}

/// Lifecycle helpers are called with ProjectManager.operation_lock held. A
/// successfully written book archive never depends on the local chat store.
pub(crate) fn activate_unsaved(manager: &ProjectManager, workspace_id: &str) {
    *manager
        .conversation_binding
        .lock()
        .unwrap_or_else(|error| error.into_inner()) =
        Some(ConversationBinding::draft(workspace_id));
}

pub(crate) fn activate_saved(
    app: &AppHandle,
    manager: &ProjectManager,
    workspace_id: &str,
    path: &str,
) {
    let binding = match BookKey::from_path(Path::new(path)) {
        Ok(key) => match local_root(app) {
            Ok(root) => reopen_binding(&root, workspace_id, key),
            Err(error) => ConversationBinding {
                workspace_id: workspace_id.to_string(),
                key,
                pending: None,
                warning: Some(error),
            },
        },
        Err(error) => {
            let mut binding = ConversationBinding::draft(workspace_id);
            binding.warning = Some(error);
            binding
        }
    };
    report_warning(app, &binding, None);
    *manager
        .conversation_binding
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(binding);
}

fn bind_saved_path(root: &Path, binding: &mut ConversationBinding, target: BookKey) {
    if binding.key == target {
        // Saving back to the source leaves earlier destination journals
        // behind for those saved books, without changing source history.
        binding.pending = None;
        binding.warning = None;
        return;
    }
    if binding
        .pending
        .as_ref()
        .is_none_or(|pending| pending.target != target)
    {
        binding.pending = Some(PendingMigration {
            target,
            token: Uuid::new_v4().to_string(),
            source_fingerprint: None,
            capture_allowed: true,
        });
    }
    let _ = retry_migration(root, binding);
}

pub(crate) fn project_saved(
    app: &AppHandle,
    manager: &ProjectManager,
    workspace_id: &str,
    path: &str,
) {
    let mut current = manager
        .conversation_binding
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let binding = current.get_or_insert_with(|| ConversationBinding::draft(workspace_id));
    if binding.workspace_id != workspace_id {
        return;
    }
    let previous_warning = binding.warning.clone();
    match (BookKey::from_path(Path::new(path)), local_root(app)) {
        (Ok(target), Ok(root)) => bind_saved_path(&root, binding, target),
        (Ok(target), Err(_)) => {
            if target != binding.key {
                binding.pending = Some(PendingMigration {
                    target,
                    token: Uuid::new_v4().to_string(),
                    source_fingerprint: None,
                    capture_allowed: true,
                });
                binding.warning = Some(MIGRATION_PENDING.into());
            }
        }
        (Err(error), _) => binding.warning = Some(error),
    }
    report_warning(app, binding, previous_warning.as_deref());
}

pub(crate) fn project_closed(manager: &ProjectManager) {
    *manager
        .conversation_binding
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = None;
}

fn with_active_store<T>(
    app: &AppHandle,
    workspace_id: &str,
    allow_pending_list: bool,
    operation: impl FnOnce(&BookStore, &Path, Option<&str>) -> Result<T, String>,
) -> Result<T, String> {
    let manager = app.state::<ProjectManager>();
    let _guard = manager.operation_lock.lock().map_err(|_| STORAGE_FAILED)?;
    project_operations::require_workspace(&manager, workspace_id)?;
    let mut current = manager
        .conversation_binding
        .lock()
        .map_err(|_| STORAGE_FAILED)?;
    let binding = current
        .as_mut()
        .filter(|binding| binding.workspace_id == workspace_id)
        .ok_or("PROJECT_CHANGED")?;
    let root = local_root(app)?;
    if binding.pending.is_some() {
        let previous = binding.warning.clone();
        let migrated = retry_migration(&root, binding).is_ok();
        report_warning(app, binding, previous.as_deref());
        // A failed Save As must never edit the original book's conversations.
        // Listing can still show its read-only history while the retry warning is visible.
        if !migrated && !allow_pending_list {
            return Err(MIGRATION_PENDING.into());
        }
    }
    let workspace = project_storage::get_workspace_dir(app, workspace_id)?;
    operation(
        &BookStore::new(&root, &binding.key),
        &workspace,
        binding.warning.as_deref(),
    )
}

fn native_conversation(
    store: &BookStore,
    conversation_id: &str,
) -> Result<Option<PathBuf>, String> {
    let directory = match store.conversation(conversation_id) {
        Ok(directory) => directory,
        Err(error) if error == NOT_FOUND => return Ok(None),
        Err(error) => return Err(error),
    };
    let record: SummaryRecord = read_json(&directory.join("ui.json"))?.ok_or(CORRUPT)?;
    if !record.valid_for(conversation_id) {
        return Err(CORRUPT.into());
    }
    Ok(Some(directory))
}

pub(crate) fn load_native_history(
    app: &AppHandle,
    workspace_id: &str,
    conversation_id: &str,
) -> Result<Option<NativeHistory>, String> {
    load_native_history_suffix(app, workspace_id, conversation_id, usize::MAX, usize::MAX)
}

pub(crate) fn load_native_history_suffix(
    app: &AppHandle,
    workspace_id: &str,
    conversation_id: &str,
    limit: usize,
    byte_limit: usize,
) -> Result<Option<NativeHistory>, String> {
    with_active_store(app, workspace_id, false, |store, _, _| {
        native_conversation(store, conversation_id)?
            .map(|directory| read_native_suffix(&directory, limit, byte_limit))
            .transpose()
    })
}

pub(crate) fn save_native_history(
    app: &AppHandle,
    workspace_id: &str,
    conversation_id: &str,
    history: &NativeHistory,
) -> Result<(), String> {
    with_active_store(app, workspace_id, false, |store, workspace, _| {
        let directory = native_conversation(store, conversation_id)?.ok_or(NOT_FOUND)?;
        write_native_history(&directory, workspace, history)
    })
}

#[tauri::command]
pub async fn list_storyboard_conversations(
    app: AppHandle,
    workspace_id: String,
    page_id: Option<String>,
) -> Result<ConversationList, String> {
    tokio::task::spawn_blocking(move || {
        let page_id = validate_page_scope(page_id.as_deref())?;
        with_active_store(&app, &workspace_id, true, |store, _, warning| {
            store.list(warning, page_id)
        })
    })
    .await
    .map_err(|_| STORAGE_FAILED.to_string())?
}

#[tauri::command]
pub async fn create_storyboard_conversation(
    app: AppHandle,
    workspace_id: String,
    page_id: Option<String>,
) -> Result<ConversationSnapshot, String> {
    tokio::task::spawn_blocking(move || {
        let page_id = validate_page_scope(page_id.as_deref())?;
        with_active_store(&app, &workspace_id, false, |store, workspace, warning| {
            store.create(workspace, warning, page_id)
        })
    })
    .await
    .map_err(|_| STORAGE_FAILED.to_string())?
}

#[tauri::command]
pub async fn open_storyboard_conversation(
    app: AppHandle,
    workspace_id: String,
    conversation_id: String,
    page_id: Option<String>,
) -> Result<ConversationSnapshot, String> {
    tokio::task::spawn_blocking(move || {
        let page_id = validate_page_scope(page_id.as_deref())?;
        with_active_store(&app, &workspace_id, false, |store, workspace, warning| {
            store.open(&conversation_id, workspace, warning, page_id)
        })
    })
    .await
    .map_err(|_| STORAGE_FAILED.to_string())?
}

#[tauri::command]
pub async fn save_storyboard_conversation(
    app: AppHandle,
    workspace_id: String,
    conversation_id: String,
    turns: Vec<Value>,
    receipt: Value,
) -> Result<ConversationSummary, String> {
    tokio::task::spawn_blocking(move || {
        with_active_store(&app, &workspace_id, false, |store, workspace, _| {
            store.save_ui(&conversation_id, workspace, turns, receipt)
        })
    })
    .await
    .map_err(|_| STORAGE_FAILED.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storyboard_jobs::TaskDirectory;

    fn fixture() -> (TaskDirectory, PathBuf, PathBuf, BookStore) {
        let directory = TaskDirectory::create().unwrap();
        let root = directory.path().join("conversation-data");
        let workspace = directory.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let store = BookStore::new(&root, &BookKey::draft(&Uuid::new_v4().to_string()));
        (directory, root, workspace, store)
    }

    fn turn(id: &str, message: &str, status: &str) -> Value {
        json!({"id":id,"intent":{"message":message},"status":status})
    }

    fn history(completed: u64, entries: Vec<Value>) -> NativeHistory {
        NativeHistory {
            completed_exchanges: completed,
            entries,
        }
    }

    #[test]
    fn reopens_book_and_page_histories_with_independent_active_ids() {
        let (_directory, root, workspace, store) = fixture();
        let book = store.create(&workspace, None, None).unwrap().summary;
        let first = store
            .create(&workspace, None, Some("page-one"))
            .unwrap()
            .summary;
        let second = store
            .create(&workspace, None, Some("page-two"))
            .unwrap()
            .summary;
        let newest = store
            .create(&workspace, None, Some("page-one"))
            .unwrap()
            .summary;
        store
            .open(&first.id, &workspace, None, Some("page-one"))
            .unwrap();
        assert!(
            matches!(store.open(&second.id, &workspace, None, Some("page-one")), Err(error) if error == NOT_FOUND)
        );
        let reopened = BookStore::new(&root, &store.key);
        let listing = reopened.list(None, Some("page-one")).unwrap();
        assert_eq!(listing.active_id.as_deref(), Some(first.id.as_str()));
        assert_eq!(listing.conversations.len(), 2);
        assert!(listing
            .conversations
            .iter()
            .any(|summary| summary.id == newest.id));
        assert_eq!(
            reopened.list(None, Some("page-two")).unwrap().conversations,
            vec![second]
        );
        assert_eq!(reopened.list(None, None).unwrap().conversations, vec![book]);
    }

    #[test]
    fn creates_lists_opens_and_saves_independent_conversations() {
        let (_directory, root, workspace, store) = fixture();
        assert!(store.list(None, None).unwrap().active_id.is_none());
        let first = store.create(&workspace, None, None).unwrap();
        let second = store.create(&workspace, None, None).unwrap();
        assert_ne!(first.summary.id, second.summary.id);
        let turns = vec![turn("request-1", "  First\n picture book  ", "replied")];
        let receipt = json!({"requestId":"request-1","status":"stopped"});
        let summary = store
            .save_ui(
                &first.summary.id,
                &workspace,
                turns.clone(),
                receipt.clone(),
            )
            .unwrap();
        assert_eq!(summary.title, "First picture book");
        assert_eq!(summary.turn_count, 1);
        assert_eq!(summary.created_at, first.summary.created_at);
        assert_eq!(
            store
                .save_ui(
                    &first.summary.id,
                    &workspace,
                    turns.clone(),
                    receipt.clone()
                )
                .unwrap(),
            summary
        );
        assert_eq!(
            store.list(None, None).unwrap().active_id.as_deref(),
            Some(second.summary.id.as_str())
        );
        let reopened = BookStore::new(&root, &store.key);
        let snapshot = reopened
            .open(&first.summary.id, &workspace, None, None)
            .unwrap();
        assert_eq!(snapshot.turns, turns);
        assert_eq!(snapshot.receipt, receipt);
        assert_eq!(
            reopened.list(None, None).unwrap().active_id.as_deref(),
            Some(first.summary.id.as_str())
        );
        assert!(reopened
            .open(&second.summary.id, &workspace, None, None)
            .unwrap()
            .turns
            .is_empty());
        assert!(
            matches!(reopened.save_ui(&first.summary.id,&workspace,vec![],Value::Null),Err(error) if error==STALE)
        );
        assert!(
            matches!(reopened.save_ui(&first.summary.id,&workspace,vec![turn("different","Wrong","replied")],Value::Null),Err(error) if error==STALE)
        );
        assert!(
            matches!(reopened.save_ui(&first.summary.id,&workspace,vec![turn("request-1","Old","pending")],Value::Null),Err(error) if error==STALE)
        );
        assert!(
            matches!(reopened.open("../private",&workspace, None, None),Err(error) if error==INVALID)
        );
    }

    #[test]
    fn native_commit_index_merges_suffixes_and_never_overwrites_ui() {
        let (_directory, _root, workspace, store) = fixture();
        let id = store.create(&workspace, None, None).unwrap().summary.id;
        let ui = vec![turn("r1", "Hello", "pending")];
        store
            .save_ui(&id, &workspace, ui.clone(), Value::Null)
            .unwrap();
        let conversation = native_conversation(&store, &id).unwrap().unwrap();
        assert_eq!(
            read_native_suffix(&conversation, 8, 1000).unwrap(),
            NativeHistory::default()
        );
        let first = json!({"requestId":"r1","user":"Hello","assistant":"Hi","proposedActions":[{"large":"plan"}]});
        let second = json!({"requestId":"r2","user":"Again","assistant":"Done","previousEditorExecution":{"requestId":"r1"}});
        write_native_history(&conversation, &workspace, &history(1, vec![first.clone()])).unwrap();
        write_native_history(
            &conversation,
            &workspace,
            &history(2, vec![first.clone(), second.clone()]),
        )
        .unwrap();
        assert_eq!(
            read_native_suffix(&conversation, 1, 1000).unwrap(),
            history(2, vec![second.clone()])
        );
        assert_eq!(store.read_ui(&id).unwrap().1.turns, ui);
        write_json(
            &entry_path(&native_directory(&conversation).unwrap(), 3),
            &json!({"requestId":"orphan"}),
        )
        .unwrap();
        assert_eq!(
            read_native_suffix(&conversation, 10, 10000)
                .unwrap()
                .completed_exchanges,
            2
        );
        let third = json!({"requestId":"r3","assistant":"Third"});
        write_native_history(&conversation, &workspace, &history(3, vec![third.clone()])).unwrap();
        write_native_history(&conversation, &workspace, &history(3, vec![third.clone()])).unwrap();
        assert_eq!(
            read_native_suffix(&conversation, 10, 10000).unwrap(),
            history(3, vec![first.clone(), second, third.clone()])
        );
        for stale in [
            history(2, vec![first]),
            history(5, vec![third.clone()]),
            history(3, vec![json!({"requestId":"conflict"})]),
        ] {
            assert_eq!(
                write_native_history(&conversation, &workspace, &stale),
                Err(STALE.to_string())
            );
        }
        let receipt = json!({"requestId":"r1","status":"applied"});
        let applied = vec![turn("r1", "Hello", "applied")];
        store
            .save_ui(&id, &workspace, applied.clone(), receipt.clone())
            .unwrap();
        let snapshot = store.open(&id, &workspace, None, None).unwrap();
        assert_eq!(snapshot.turns, applied);
        assert_eq!(snapshot.receipt, receipt);
        let projected = snapshot.native_history.unwrap();
        assert_eq!(projected.completed_exchanges, 3);
        assert_eq!(projected.entries[0]["assistant"], "Hi");
        assert!(projected.entries[0].get("proposedActions").is_none());
        assert!(read_native_suffix(&conversation, 10, 10000)
            .unwrap()
            .entries[0]
            .get("proposedActions")
            .is_some());
        assert!(native_conversation(&store, &Uuid::new_v4().to_string())
            .unwrap()
            .is_none());
    }

    fn saved_key(directory: &Path, filename: &str) -> BookKey {
        let archive = directory.join(filename);
        fs::write(&archive, b"saved-book").unwrap();
        BookKey::from_path(&archive).unwrap()
    }

    fn binding_for(store: &BookStore) -> ConversationBinding {
        ConversationBinding {
            workspace_id: Uuid::new_v4().to_string(),
            key: store.key.clone(),
            pending: None,
            warning: None,
        }
    }

    #[test]
    fn first_save_and_save_as_preserve_independent_canonical_book_histories() {
        let (directory, root, workspace, store) = fixture();
        let mut binding = binding_for(&store);
        let id = store.create(&workspace, None, None).unwrap().summary.id;
        let initial = vec![turn("r1", "Initial", "replied")];
        store
            .save_ui(&id, &workspace, initial.clone(), Value::Null)
            .unwrap();
        let native = native_conversation(&store, &id).unwrap().unwrap();
        write_native_history(
            &native,
            &workspace,
            &history(1, vec![json!({"requestId":"r1"})]),
        )
        .unwrap();
        let a = saved_key(directory.path(), "original.scproj");
        let b = saved_key(directory.path(), "copy.scproj");
        assert_ne!(a, b);
        #[cfg(unix)]
        {
            let alias = directory.path().join("alias.scproj");
            std::os::unix::fs::symlink(directory.path().join("original.scproj"), &alias).unwrap();
            assert_eq!(BookKey::from_path(&alias).unwrap(), a);
        }
        bind_saved_path(&root, &mut binding, a.clone());
        assert_eq!(binding.key, a);
        assert!(binding.pending.is_none());
        let original = BookStore::new(&root, &a);
        let reopened = reopen_binding(&root, &Uuid::new_v4().to_string(), a.clone());
        assert_eq!(reopened.key, a);
        assert_eq!(
            original.list(None, None).unwrap().active_id.as_deref(),
            Some(id.as_str())
        );
        assert_eq!(original.read_ui(&id).unwrap().1.turns, initial);
        let existing_destination = BookStore::new(&root, &b);
        let replaced_id = existing_destination
            .create(&workspace, None, None)
            .unwrap()
            .summary
            .id;
        bind_saved_path(&root, &mut binding, b.clone());
        assert_eq!(binding.key, b);
        assert!(binding.pending.is_none());
        let copied = BookStore::new(&root, &b);
        assert_eq!(
            copied.list(None, None).unwrap().active_id.as_deref(),
            Some(id.as_str())
        );
        assert!(
            matches!(copied.open(&replaced_id,&workspace, None, None),Err(error) if error==NOT_FOUND)
        );
        assert_eq!(fs::read_dir(root.join("backups")).unwrap().count(), 1);
        assert_eq!(
            read_native_suffix(&copied.conversation(&id).unwrap(), 10, 1000)
                .unwrap()
                .completed_exchanges,
            1
        );
        let mut newer = initial.clone();
        newer.push(turn("r2", "Only copied book", "replied"));
        copied
            .save_ui(&id, &workspace, newer.clone(), Value::Null)
            .unwrap();
        assert_eq!(original.read_ui(&id).unwrap().1.turns, initial);
        assert_eq!(copied.read_ui(&id).unwrap().1.turns, newer);
        assert!(
            BookStore::new(&root, &saved_key(directory.path(), "different.scproj"))
                .list(None, None)
                .unwrap()
                .conversations
                .is_empty()
        );
    }

    #[test]
    fn pending_migration_recovers_unchanged_source_but_never_copies_later_source_changes() {
        let (directory, root, workspace, store) = fixture();
        let mut binding = binding_for(&store);
        let id = store.create(&workspace, None, None).unwrap().summary.id;
        let initial = vec![turn("r1", "Original", "replied")];
        store
            .save_ui(&id, &workspace, initial.clone(), Value::Null)
            .unwrap();
        let first = saved_key(directory.path(), "recoverable.scproj");
        let first_store = BookStore::new(&root, &first);
        // A regular file at the target directory simulates an unavailable destination.
        fs::write(first_store.directory(), b"blocked").unwrap();
        bind_saved_path(&root, &mut binding, first.clone());
        assert_eq!(binding.key, store.key);
        assert_eq!(binding.warning.as_deref(), Some(MIGRATION_PENDING));
        assert!(read_journal(&root, &first)
            .unwrap()
            .unwrap()
            .source_fingerprint
            .is_some());
        fs::remove_file(first_store.directory()).unwrap();
        let recovered = reopen_binding(&root, &Uuid::new_v4().to_string(), first.clone());
        assert_eq!(recovered.key, first);
        assert!(recovered.pending.is_none());
        assert_eq!(first_store.read_ui(&id).unwrap().1.turns, initial);
        // A later failed fork must not acquire conversations added to the source afterward.
        let mut binding = binding_for(&first_store);
        let next = saved_key(directory.path(), "blocked.scproj");
        let next_store = BookStore::new(&root, &next);
        fs::write(next_store.directory(), b"blocked").unwrap();
        bind_saved_path(&root, &mut binding, next.clone());
        assert_eq!(binding.warning.as_deref(), Some(MIGRATION_PENDING));
        let mut changed = initial;
        changed.push(turn("r2", "Later source-only edit", "replied"));
        first_store
            .save_ui(&id, &workspace, changed.clone(), Value::Null)
            .unwrap();
        fs::remove_file(next_store.directory()).unwrap();
        let still_pending = reopen_binding(&root, &Uuid::new_v4().to_string(), next);
        assert!(still_pending.pending.is_some());
        assert_eq!(still_pending.warning.as_deref(), Some(MIGRATION_PENDING));
        assert!(!next_store.directory().exists());
        assert_eq!(first_store.read_ui(&id).unwrap().1.turns, changed);
    }

    #[test]
    fn atomic_failure_preserves_prior_bytes_and_corruption_is_listed_without_overwriting() {
        let (_directory, root, workspace, store) = fixture();
        let path = root.join("atomic.json");
        write_json(&path, &json!({"prior":true})).unwrap();
        let error = atomic_write(&path, |file| {
            file.write_all(b"partial").unwrap();
            Err(STORAGE_FAILED.into())
        });
        assert_eq!(error, Err(STORAGE_FAILED.to_string()));
        assert_eq!(
            read_json::<Value>(&path).unwrap(),
            Some(json!({"prior":true}))
        );
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        let valid = store.create(&workspace, None, None).unwrap().summary.id;
        let corrupt = store.create(&workspace, None, None).unwrap().summary.id;
        let damaged = store.conversation(&corrupt).unwrap().join("ui.json");
        fs::write(&damaged, b"{broken").unwrap();
        let listing = store.list(None, None).unwrap();
        assert_eq!(listing.unavailable_count, Some(1));
        assert_eq!(listing.warning.as_deref(), Some(CORRUPT));
        assert_eq!(listing.active_id.as_deref(), Some(valid.as_str()));
        assert!(
            matches!(store.save_ui(&corrupt,&workspace,vec![],Value::Null),Err(error) if error==CORRUPT)
        );
        assert_eq!(fs::read(damaged).unwrap(), b"{broken");
        assert!(store.open(&valid, &workspace, None, None).is_ok());
    }

    fn fixture_reference(workspace: &Path, bytes: &[u8]) -> String {
        let filename = format!("style-ref-{:x}.png", Sha256::digest(bytes));
        let directory = workspace.join(REFERENCE_DIRECTORY);
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join(&filename), bytes).unwrap();
        filename
    }

    #[test]
    fn restores_only_valid_conversation_attachments_and_refuses_missing_new_assets() {
        let (directory, _root, workspace, store) = fixture();
        let id = store.create(&workspace, None, None).unwrap().summary.id;
        let ui_reference = fixture_reference(&workspace, b"UI image");
        let native_reference = fixture_reference(&workspace, b"native image");
        let _unrelated = fixture_reference(&workspace, b"unrelated reference");
        let mut attached = turn("r1", "Attached", "replied");
        attached["intent"]["attachments"] = json!([ui_reference]);
        store
            .save_ui(&id, &workspace, vec![attached.clone()], Value::Null)
            .unwrap();
        let conversation = store.conversation(&id).unwrap();
        write_native_history(
            &conversation,
            &workspace,
            &history(
                1,
                vec![json!({"requestId":"r2","attachmentFilenames":[native_reference]})],
            ),
        )
        .unwrap();
        let cache = conversation.join("attachments");
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 2);
        let fresh = directory.path().join("fresh-workspace");
        fs::create_dir(&fresh).unwrap();
        let snapshot = store.open(&id, &fresh, None, None).unwrap();
        assert_eq!(snapshot.available_attachments.len(), 2);
        assert_eq!(
            fs::read(reference_path(&fresh, &ui_reference).unwrap()).unwrap(),
            b"UI image"
        );
        assert_eq!(
            fs::read(reference_path(&fresh, &native_reference).unwrap()).unwrap(),
            b"native image"
        );
        assert!(!fresh.join("project.json").exists());
        // A lost cache file is unavailable upon another workspace reopen; the
        // previously saved transcript still retains its original reference ID.
        fs::remove_file(cache.join(&ui_reference)).unwrap();
        let missing = directory.path().join("missing-workspace");
        fs::create_dir(&missing).unwrap();
        let snapshot = store.open(&id, &missing, None, None).unwrap();
        assert_eq!(
            snapshot.available_attachments,
            vec![native_reference.clone()]
        );
        assert_eq!(snapshot.warning.as_deref(), Some(ATTACHMENT_FAILED));
        assert_eq!(snapshot.turns, vec![attached.clone()]);
        let mut invalid = turn("r3", "New missing ref", "pending");
        invalid["intent"]["attachments"] = json!([format!("style-ref-{}.png", "a".repeat(64))]);
        assert!(
            matches!(store.save_ui(&id,&missing,vec![attached.clone(),invalid],Value::Null),Err(error) if error==ATTACHMENT_FAILED)
        );
        let mut unsafe_turn = turn("r4", "Unsafe", "pending");
        unsafe_turn["intent"]["attachments"] = json!(["../private.png"]);
        assert!(
            matches!(store.save_ui(&id,&missing,vec![attached,unsafe_turn],Value::Null),Err(error) if error==ATTACHMENT_FAILED)
        );
        // An existing corrupt/adopted workspace file is never overwritten.
        let existing_file = missing.join(REFERENCE_DIRECTORY).join(&native_reference);
        fs::write(&existing_file, b"different content").unwrap();
        assert!(!store
            .open(&id, &missing, None, None)
            .unwrap()
            .available_attachments
            .contains(&native_reference));
        assert_eq!(fs::read(existing_file).unwrap(), b"different content");
    }

    #[test]
    fn project_workspace_switch_invalidates_old_conversation_binding() {
        let manager = ProjectManager::default();
        let first = Uuid::new_v4().to_string();
        let second = Uuid::new_v4().to_string();
        activate_unsaved(&manager, &first);
        manager.active_workspace.send_replace(Some(first.clone()));
        assert!(project_operations::require_workspace(&manager, &first).is_ok());
        activate_unsaved(&manager, &second);
        manager.active_workspace.send_replace(Some(second.clone()));
        assert_eq!(
            project_operations::require_workspace(&manager, &first),
            Err("PROJECT_CHANGED".into())
        );
        assert_eq!(
            manager
                .conversation_binding
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .workspace_id,
            second
        );
        project_closed(&manager);
        assert!(manager.conversation_binding.lock().unwrap().is_none());
    }
}
