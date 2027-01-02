use crate::instance_lock::{ensure_private_directory, lock_file, write_private_json};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const STORE_ERROR: &str = "PUBLICATION_WATERMARK_RECORD_UNAVAILABLE";
const MAX_RECORDS: usize = 12;
const MAX_RECORD_BYTES: u64 = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PublicationWatermarkFormat {
    Pdf,
    Web,
    Image,
    Zip,
    Folder,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublicationWatermarkRecord {
    project_title: String,
    note: String,
    format: PublicationWatermarkFormat,
    exported_at: i64,
}

fn records_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|root| root.join("publication-watermarks"))
        .map_err(|_| STORE_ERROR.into())
}

fn record_path(root: &Path, code: &str) -> Result<PathBuf, String> {
    if !super::valid_code(code) {
        return Err(STORE_ERROR.into());
    }
    Ok(root.join(format!("{}.json", code.to_ascii_uppercase())))
}

fn read_records(path: &Path) -> io::Result<Vec<PublicationWatermarkRecord>> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    match fs::symlink_metadata(parent) {
        Ok(metadata) if metadata.is_dir() => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        _ => return Err(io::ErrorKind::InvalidData.into()),
    }
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && metadata.len() <= MAX_RECORD_BYTES => {
            serde_json::from_reader(File::open(path)?.take(MAX_RECORD_BYTES))
                .map_err(io::Error::other)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        _ => Err(io::ErrorKind::InvalidData.into()),
    }
}

fn write_record(root: &Path, code: &str, record: PublicationWatermarkRecord) -> Result<(), String> {
    let path = record_path(root, code)?;
    ensure_private_directory(root).map_err(|_| STORE_ERROR.to_string())?;
    let _lock = lock_file(&path.with_extension("lock"))?;
    let mut records = read_records(&path).map_err(|_| STORE_ERROR.to_string())?;
    records.retain(|old| {
        old.project_title != record.project_title
            || old.note != record.note
            || old.format != record.format
    });
    records.insert(0, record);
    records.truncate(MAX_RECORDS);
    write_private_json(&path, &records).map_err(|_| STORE_ERROR.into())
}

pub(super) fn read_app_records(
    app: &AppHandle,
    code: &str,
) -> Result<Vec<PublicationWatermarkRecord>, String> {
    let path = record_path(&records_root(app)?, code)?;
    read_records(&path).map_err(|_| STORE_ERROR.into())
}

fn record_text(value: &str, max_chars: usize) -> String {
    value
        .trim()
        .chars()
        .filter(|ch| !ch.is_control())
        .take(max_chars)
        .collect()
}

#[tauri::command]
pub(crate) async fn remember_publication_watermark(
    app: AppHandle,
    code: String,
    project_title: String,
    note: String,
    format: PublicationWatermarkFormat,
) -> Result<(), String> {
    let root = records_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        write_record(
            &root,
            &code,
            PublicationWatermarkRecord {
                project_title: record_text(&project_title, 160),
                note: record_text(&note, 120),
                format,
                exported_at: Utc::now().timestamp_millis(),
            },
        )
    })
    .await
    .map_err(|_| STORE_ERROR)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storyboard_jobs::TaskDirectory;

    #[test]
    fn fixed_id_keeps_distinct_exports_and_updates_the_latest_matching_record() {
        let directory = TaskDirectory::create().unwrap();
        let root = directory.path().join("publication-watermarks");
        let path = record_path(&root, "0ABCD123EF").unwrap();
        assert!(read_records(&path).unwrap().is_empty());
        assert!(!root.exists());
        assert!(record_path(&root, "../artwork").is_err());
        let record = |note: &str, format, exported_at| PublicationWatermarkRecord {
            project_title: "画室里的松鼠".to_string(),
            note: note.to_string(),
            format,
            exported_at,
        };
        write_record(
            &root,
            "0abcd123ef",
            record("二校", PublicationWatermarkFormat::Web, 1),
        )
        .unwrap();
        write_record(
            &root,
            "0ABCD123EF",
            record("二校", PublicationWatermarkFormat::Pdf, 2),
        )
        .unwrap();
        write_record(
            &root,
            "0ABCD123EF",
            record("二校", PublicationWatermarkFormat::Web, 3),
        )
        .unwrap();
        write_record(
            &root,
            "0ABCD123EF",
            record("定稿", PublicationWatermarkFormat::Pdf, 4),
        )
        .unwrap();
        let records = read_records(&path).unwrap();
        assert_eq!(
            records
                .iter()
                .map(|entry| entry.exported_at)
                .collect::<Vec<_>>(),
            [4, 3, 2]
        );
        assert_eq!(records[0].note, "定稿");
        assert_eq!(records[1].format, PublicationWatermarkFormat::Web);
    }
}
