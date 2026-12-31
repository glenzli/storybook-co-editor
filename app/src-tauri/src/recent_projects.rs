//! Cross-process updates to the existing recent-project settings entry.
use crate::app_instance::{canonical_open_project, lock_file};
use crate::instance_lock::write_private_json;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

const SETTINGS_FILE: &str = "settings.json";
const STORE_KEY: &str = "recentProjects";
const MAX_RECENT_PROJECTS: usize = 10;
const READ_FAILED: &str = "RECENT_PROJECTS_READ_FAILED";
const WRITE_FAILED: &str = "RECENT_PROJECTS_WRITE_FAILED";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecentProject {
    path: String,
    name: String,
    last_opened: i64,
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join(SETTINGS_FILE))
        .map_err(|_| READ_FAILED.into())
}

fn read_settings(path: &Path) -> Result<Map<String, Value>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => (),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Map::new()),
        _ => return Err(READ_FAILED.into()),
    }
    let content = fs::read(path).map_err(|_| READ_FAILED)?;
    serde_json::from_slice(&content).map_err(|_| READ_FAILED.into())
}

fn recent_projects(settings: &Map<String, Value>) -> Result<Vec<RecentProject>, String> {
    settings
        .get(STORE_KEY)
        .filter(|value| !value.is_null())
        .map(|value| serde_json::from_value(value.clone()).map_err(|_| READ_FAILED.to_string()))
        .transpose()
        .map(|projects| projects.unwrap_or_default())
}

fn read_recent(path: &Path) -> Result<Vec<RecentProject>, String> {
    let _lock = lock_file(&path.with_file_name("settings.json.lock")).map_err(|_| READ_FAILED)?;
    recent_projects(&read_settings(path)?)
}

fn update_recent(
    path: &Path,
    change: impl FnOnce(&mut Vec<RecentProject>),
) -> Result<Vec<RecentProject>, String> {
    let _lock = lock_file(&path.with_file_name("settings.json.lock")).map_err(|_| WRITE_FAILED)?;
    let mut settings = read_settings(path)?;
    let mut projects = recent_projects(&settings)?;
    change(&mut projects);
    settings.insert(
        STORE_KEY.to_string(),
        serde_json::to_value(&projects).map_err(|_| WRITE_FAILED)?,
    );
    write_private_json(path, &settings).map_err(|_| WRITE_FAILED)?;
    Ok(projects)
}

fn canonical_recent_path(path: &str) -> String {
    canonical_open_project(Path::new(path))
        .ok()
        .and_then(|path| path.into_os_string().into_string().ok())
        .unwrap_or_else(|| path.to_string())
}

fn remember_project(
    settings_path: &Path,
    opened_path: &str,
    name: String,
    last_opened: i64,
) -> Result<Vec<RecentProject>, String> {
    // Only resolve the opened path, before taking the settings lock. Old entries
    // can point to offline volumes or prompt for macOS file access.
    let canonical_path = canonical_recent_path(opened_path);
    update_recent(settings_path, move |projects| {
        projects.retain(|project| project.path != opened_path && project.path != canonical_path);
        projects.insert(
            0,
            RecentProject {
                path: canonical_path,
                name,
                last_opened,
            },
        );
        projects.truncate(MAX_RECENT_PROJECTS);
    })
}

#[tauri::command]
pub async fn list_recent_storybook_projects(app: AppHandle) -> Result<Vec<RecentProject>, String> {
    tokio::task::spawn_blocking(move || read_recent(&settings_path(&app)?))
        .await
        .map_err(|_| READ_FAILED.to_string())?
}

#[tauri::command]
pub async fn remember_recent_storybook_project(
    app: AppHandle,
    path: String,
    name: String,
    last_opened: Option<i64>,
) -> Result<Vec<RecentProject>, String> {
    if path.trim().is_empty() || path.contains('\0') || name.contains('\0') {
        return Err(WRITE_FAILED.into());
    }
    tokio::task::spawn_blocking(move || {
        remember_project(
            &settings_path(&app)?,
            &path,
            name,
            last_opened.unwrap_or_else(|| Utc::now().timestamp_millis()),
        )
    })
    .await
    .map_err(|_| WRITE_FAILED.to_string())?
}

#[tauri::command]
pub async fn forget_recent_storybook_project(
    app: AppHandle,
    path: String,
) -> Result<Vec<RecentProject>, String> {
    tokio::task::spawn_blocking(move || {
        update_recent(&settings_path(&app)?, |projects| {
            projects.retain(|project| project.path != path)
        })
    })
    .await
    .map_err(|_| WRITE_FAILED.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storyboard_jobs::TaskDirectory;
    use serde_json::json;

    #[test]
    fn concurrent_recent_updates_preserve_other_books_and_settings() {
        let directory = TaskDirectory::create().unwrap();
        let path = directory.path().join(SETTINGS_FILE);
        let original = json!({
            "theme": "dark",
            "recentProjects": [{"name":"Original", "path":"original.scproj", "lastOpened": 1}]
        });
        write_private_json(&path, &original).unwrap();
        std::thread::scope(|scope| {
            for (name, time) in [("book1", 11), ("book2", 12)] {
                let path = &path;
                scope.spawn(move || {
                    update_recent(path, |projects| {
                        projects.insert(
                            0,
                            RecentProject {
                                path: format!("{name}.scproj"),
                                name: name.into(),
                                last_opened: time,
                            },
                        );
                    })
                    .unwrap();
                });
            }
        });
        let mut names: Vec<_> = read_recent(&path)
            .unwrap()
            .into_iter()
            .map(|project| project.name)
            .collect();
        names.sort();
        assert_eq!(names, ["Original", "book1", "book2"]);
        assert_eq!(
            read_settings(&path).unwrap().get("theme"),
            Some(&json!("dark"))
        );
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn remembers_an_opened_alias_without_resolving_other_recent_paths() {
        let directory = TaskDirectory::create().unwrap();
        let settings_path = directory.path().join(SETTINGS_FILE);
        let book = directory.path().join("book.scproj");
        let alias = directory.path().join("alias.scproj");
        fs::write(&book, b"fixture").unwrap();
        std::os::unix::fs::symlink(&book, &alias).unwrap();
        let canonical = canonical_recent_path(book.to_str().unwrap());
        let alias = alias.to_str().unwrap();
        write_private_json(
            &settings_path,
            &json!({
                "recentProjects": [
                    {"name": "Old alias", "path": alias, "lastOpened": 1},
                    {"name": "Other book", "path": "/offline/book.scproj", "lastOpened": 1}
                ]
            }),
        )
        .unwrap();

        let recent = remember_project(&settings_path, &canonical, "Book".into(), 2).unwrap();
        assert_eq!(recent[0].path, canonical);
        assert_eq!(recent[1].path, alias);
        assert_eq!(recent[2].path, "/offline/book.scproj");
        let recent = remember_project(&settings_path, alias, "Book reopened".into(), 3).unwrap();
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].path, canonical);
        assert_eq!(recent[1].path, "/offline/book.scproj");
    }
}
