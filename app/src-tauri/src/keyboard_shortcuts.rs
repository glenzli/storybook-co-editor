//! Revisioned, app-wide shortcut overrides shared by independent windows.
use crate::instance_lock::{lock_file, write_private_json};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const SETTINGS_FILENAME: &str = "keyboard-shortcuts.json";
const LOCK_FILENAME: &str = "keyboard-shortcuts.lock";
const INITIAL_REVISION: &str = "0";
const CORRUPT_REVISION: &str = "corrupt";
const MAX_FILE_BYTES: u64 = 128 * 1024;
const MAX_ACTIONS: usize = 64;
const MAX_ACTION_BYTES: usize = 64;
const MAX_BINDINGS_PER_ACTION: usize = 3;
const MAX_BINDING_BYTES: usize = 96;

const CHANGED: &str = "KEYBOARD_SHORTCUT_SETTINGS_CHANGED";
const INVALID: &str = "KEYBOARD_SHORTCUT_SETTINGS_INVALID";
const CORRUPT: &str = "KEYBOARD_SHORTCUT_SETTINGS_CORRUPT";
const READ_FAILED: &str = "KEYBOARD_SHORTCUT_SETTINGS_READ_FAILED";
const WRITE_FAILED: &str = "KEYBOARD_SHORTCUT_SETTINGS_WRITE_FAILED";

type ShortcutOverrides = BTreeMap<String, Vec<String>>;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyboardShortcutSettings {
    revision: String,
    overrides: ShortcutOverrides,
}

impl Default for KeyboardShortcutSettings {
    fn default() -> Self {
        Self {
            revision: INITIAL_REVISION.to_string(),
            overrides: ShortcutOverrides::new(),
        }
    }
}

fn valid_revision(revision: &str) -> bool {
    Uuid::parse_str(revision).is_ok_and(|uuid| uuid.to_string() == revision)
}

fn valid_overrides(overrides: &ShortcutOverrides) -> bool {
    overrides.len() <= MAX_ACTIONS
        && overrides.iter().all(|(action, bindings)| {
            !action.is_empty()
                && action.len() <= MAX_ACTION_BYTES
                && action
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
                && bindings.len() <= MAX_BINDINGS_PER_ACTION
                && bindings.iter().all(|binding| {
                    !binding.trim().is_empty()
                        && binding.len() <= MAX_BINDING_BYTES
                        && !binding.chars().any(char::is_control)
                })
        })
}

fn settings_path(app: &AppHandle, error: &str) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join(SETTINGS_FILENAME))
        .map_err(|_| error.to_string())
}

// Both commands take the same stable lease before accessing this file. A
// missing file means first use, while invalid existing content is recoverable
// only through an explicit reset. Non-regular files are always refused.
fn read_current(path: &Path) -> Result<KeyboardShortcutSettings, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => (),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Ok(KeyboardShortcutSettings::default());
        }
        _ => return Err(READ_FAILED.to_string()),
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
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|_| READ_FAILED)?;
    let metadata = file.metadata().map_err(|_| READ_FAILED)?;
    if !metadata.is_file() {
        return Err(READ_FAILED.to_string());
    }
    if metadata.len() > MAX_FILE_BYTES {
        return Err(CORRUPT.to_string());
    }
    let mut content = Vec::new();
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut content)
        .map_err(|_| READ_FAILED)?;
    if content.len() as u64 > MAX_FILE_BYTES {
        return Err(CORRUPT.to_string());
    }
    let settings: KeyboardShortcutSettings =
        serde_json::from_slice(&content).map_err(|_| CORRUPT)?;
    if !valid_revision(&settings.revision) || !valid_overrides(&settings.overrides) {
        return Err(CORRUPT.to_string());
    }
    Ok(settings)
}

fn load_settings(path: &Path) -> Result<KeyboardShortcutSettings, String> {
    let _lease = lock_file(&path.with_file_name(LOCK_FILENAME)).map_err(|_| READ_FAILED)?;
    read_current(path)
}

fn save_settings(
    path: &Path,
    expected_revision: &str,
    overrides: ShortcutOverrides,
) -> Result<KeyboardShortcutSettings, String> {
    let recovering = expected_revision == CORRUPT_REVISION;
    if !(expected_revision == INITIAL_REVISION || valid_revision(expected_revision) || recovering)
        || !valid_overrides(&overrides)
        || (recovering && !overrides.is_empty())
    {
        return Err(INVALID.to_string());
    }
    let _lease = lock_file(&path.with_file_name(LOCK_FILENAME)).map_err(|_| WRITE_FAILED)?;
    match read_current(path) {
        Ok(current) if current.revision != expected_revision => return Err(CHANGED.to_string()),
        Ok(_) => (),
        Err(error) if recovering && error == CORRUPT => (),
        Err(error) => return Err(error),
    }
    let settings = KeyboardShortcutSettings {
        revision: Uuid::new_v4().to_string(),
        overrides,
    };
    write_private_json(path, &settings).map_err(|_| WRITE_FAILED)?;
    Ok(settings)
}

#[tauri::command]
pub async fn get_keyboard_shortcut_settings(
    app: AppHandle,
) -> Result<KeyboardShortcutSettings, String> {
    tokio::task::spawn_blocking(move || load_settings(&settings_path(&app, READ_FAILED)?))
        .await
        .map_err(|_| READ_FAILED.to_string())?
}

#[tauri::command]
pub async fn save_keyboard_shortcut_settings(
    app: AppHandle,
    expected_revision: String,
    overrides: ShortcutOverrides,
) -> Result<KeyboardShortcutSettings, String> {
    tokio::task::spawn_blocking(move || {
        save_settings(
            &settings_path(&app, WRITE_FAILED)?,
            &expected_revision,
            overrides,
        )
    })
    .await
    .map_err(|_| WRITE_FAILED.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storyboard_jobs::TaskDirectory;

    #[test]
    fn round_trip_preserves_custom_bindings_and_disabled_actions() {
        let directory = TaskDirectory::create().unwrap();
        let path = directory.path().join(SETTINGS_FILENAME);
        assert_eq!(
            load_settings(&path).unwrap(),
            KeyboardShortcutSettings::default()
        );
        assert!(!path.exists());
        let overrides = ShortcutOverrides::from([
            (
                "newWindow".into(),
                vec!["Meta+Alt+N".into(), "Ctrl+F1".into()],
            ),
            ("sendMessage".into(), Vec::new()),
        ]);
        let written = save_settings(&path, INITIAL_REVISION, overrides.clone()).unwrap();
        assert!(valid_revision(&written.revision));
        assert_eq!(written.overrides, overrides);
        assert_eq!(load_settings(&path).unwrap(), written);
        let reset = save_settings(&path, &written.revision, ShortcutOverrides::new()).unwrap();
        assert_ne!(reset.revision, written.revision);
        assert!(reset.overrides.is_empty());
        assert_eq!(load_settings(&path).unwrap(), reset);
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 2);
    }

    #[test]
    fn stale_revision_never_overwrites_the_current_record() {
        let directory = TaskDirectory::create().unwrap();
        let path = directory.path().join(SETTINGS_FILENAME);
        let stale = load_settings(&path).unwrap();
        let current = save_settings(
            &path,
            &stale.revision,
            ShortcutOverrides::from([("save".into(), vec!["Alt+S".into()])]),
        )
        .unwrap();
        assert_eq!(
            save_settings(&path, &stale.revision, ShortcutOverrides::new()),
            Err(CHANGED.to_string())
        );
        assert_eq!(load_settings(&path).unwrap(), current);
    }

    #[test]
    fn concurrent_writers_have_exactly_one_compare_and_swap_winner() {
        let directory = TaskDirectory::create().unwrap();
        let path = directory.path().join(SETTINGS_FILENAME);
        let barrier = std::sync::Barrier::new(2);
        let save = |action: &'static str| {
            barrier.wait();
            save_settings(
                &path,
                INITIAL_REVISION,
                ShortcutOverrides::from([(action.into(), Vec::new())]),
            )
        };
        let results = std::thread::scope(|scope| {
            let first = scope.spawn(|| save("save"));
            let second = scope.spawn(|| save("undo"));
            [first.join().unwrap(), second.join().unwrap()]
        });
        let records: Vec<_> = results
            .iter()
            .filter_map(|result| result.as_ref().ok())
            .collect();
        assert_eq!(records.len(), 1);
        assert_eq!(
            results
                .iter()
                .filter(|result| result.as_ref().err().is_some_and(|error| error == CHANGED))
                .count(),
            1
        );
        assert_eq!(&load_settings(&path).unwrap(), records[0]);
    }

    #[test]
    fn malformed_data_is_preserved_until_explicit_reset() {
        let directory = TaskDirectory::create().unwrap();
        let path = directory.path().join(SETTINGS_FILENAME);
        fs::write(&path, b"{incomplete").unwrap();
        assert_eq!(load_settings(&path), Err(CORRUPT.to_string()));
        assert_eq!(
            save_settings(&path, INITIAL_REVISION, ShortcutOverrides::new()),
            Err(CORRUPT.to_string())
        );
        assert_eq!(fs::read(&path).unwrap(), b"{incomplete");
        assert_eq!(
            save_settings(
                &path,
                CORRUPT_REVISION,
                ShortcutOverrides::from([("save".into(), Vec::new())])
            ),
            Err(INVALID.to_string())
        );
        let reset = save_settings(&path, CORRUPT_REVISION, ShortcutOverrides::new()).unwrap();
        assert_eq!(load_settings(&path).unwrap(), reset);
        assert_eq!(
            save_settings(&path, CORRUPT_REVISION, ShortcutOverrides::new()),
            Err(CHANGED.to_string())
        );
    }

    #[test]
    fn invalid_maps_and_oversize_records_are_refused() {
        let directory = TaskDirectory::create().unwrap();
        let path = directory.path().join(SETTINGS_FILENAME);
        let invalid = [
            ShortcutOverrides::from([(String::new(), Vec::new())]),
            ShortcutOverrides::from([("some action".into(), Vec::new())]),
            ShortcutOverrides::from([("save".into(), vec!["A\n".into()])]),
            ShortcutOverrides::from([("save".into(), vec!["A".repeat(MAX_BINDING_BYTES + 1)])]),
            ShortcutOverrides::from([(
                "save".into(),
                vec!["A".to_string(); MAX_BINDINGS_PER_ACTION + 1],
            )]),
            (0..=MAX_ACTIONS)
                .map(|index| (format!("action{index}"), Vec::new()))
                .collect(),
        ];
        for overrides in invalid {
            assert_eq!(
                save_settings(&path, INITIAL_REVISION, overrides),
                Err(INVALID.to_string())
            );
        }
        assert!(!path.exists());
        fs::write(&path, vec![b' '; MAX_FILE_BYTES as usize + 1]).unwrap();
        assert_eq!(load_settings(&path), Err(CORRUPT.to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn persisted_settings_and_lock_are_private_and_symlinks_refused() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let directory = TaskDirectory::create().unwrap();
        let path = directory.path().join(SETTINGS_FILENAME);
        save_settings(&path, INITIAL_REVISION, ShortcutOverrides::new()).unwrap();
        for private in [&path, &path.with_file_name(LOCK_FILENAME)] {
            assert_eq!(
                fs::metadata(private).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let target = directory.path().join("other-settings.json");
        fs::rename(&path, &target).unwrap();
        let original = fs::read(&target).unwrap();
        symlink(&target, &path).unwrap();
        assert_eq!(load_settings(&path), Err(READ_FAILED.to_string()));
        assert_eq!(
            save_settings(&path, CORRUPT_REVISION, ShortcutOverrides::new()),
            Err(READ_FAILED.to_string())
        );
        assert_eq!(fs::read(&target).unwrap(), original);
    }
}
