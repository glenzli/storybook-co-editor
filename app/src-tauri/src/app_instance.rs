//! Protected discovery of running Storybook processes, qualified by OS leases.
use crate::instance_lock::{ensure_private_directory, write_private_json};
pub(crate) use crate::instance_lock::{lock_file, try_lock_file, InstanceFileLock};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const REGISTRY_DIRECTORY: &str = "instance-registry";
const STARTUP_FLAG: &str = "--storybook-project";
const MAX_RECORD_BYTES: u64 = 128 * 1024;
const REGISTRY_ERROR: &str = "STORYBOOK_INSTANCE_REGISTRY_FAILED";
const PROJECT_PATH_INVALID: &str = "PROJECT_PATH_INVALID";
const WINDOW_START_FAILED: &str = "STORYBOOK_WINDOW_START_FAILED";

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstanceRecord {
    pub instance_id: String,
    pub port: u16,
    pub peer_token: String,
    pub workspace_id: Option<String>,
    pub project_name: Option<String>,
    pub project_path: Option<String>,
    pub pid: u32,
}

impl std::fmt::Debug for InstanceRecord {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("InstanceRecord")
            .field("instance_id", &self.instance_id)
            .field("port", &self.port)
            .field("workspace_id", &self.workspace_id)
            .field("project_name", &self.project_name)
            .field("project_path", &self.project_path)
            .field("pid", &self.pid)
            .finish_non_exhaustive()
    }
}

fn uuid_id(value: &str) -> bool {
    Uuid::parse_str(value).is_ok_and(|id| id.to_string() == value)
}

impl InstanceRecord {
    fn valid(&self, expected_id: &str) -> bool {
        self.instance_id == expected_id
            && uuid_id(expected_id)
            && self.port != 0
            && self.pid != 0
            && self.peer_token.len() == 64
            && self
                .peer_token
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            && match &self.workspace_id {
                None => self.project_name.is_none() && self.project_path.is_none(),
                Some(workspace) => {
                    uuid_id(workspace)
                        && self
                            .project_name
                            .as_ref()
                            .is_some_and(|name| name.len() <= 16_384 && !name.contains('\0'))
                        && self.project_path.as_ref().is_none_or(|path| {
                            path.len() <= 32_768
                                && !path.contains('\0')
                                && Path::new(path).is_absolute()
                        })
                }
            }
    }
}

struct InstanceRegistration {
    record: InstanceRecord,
    lease: Option<InstanceFileLock>,
}

pub(crate) struct InstanceState {
    root: PathBuf,
    registration: Mutex<InstanceRegistration>,
    startup_project: Mutex<Option<String>>,
}

fn registry_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|path| path.join(REGISTRY_DIRECTORY))
        .map_err(|_| REGISTRY_ERROR.into())
}

fn record_path(root: &Path, instance_id: &str) -> PathBuf {
    root.join("records").join(format!("{instance_id}.json"))
}

fn lease_path(root: &Path, instance_id: &str) -> PathBuf {
    root.join("leases").join(format!("{instance_id}.lock"))
}

fn initialize_registry(root: &Path) -> Result<(), String> {
    ensure_private_directory(root)
        .and_then(|()| ensure_private_directory(&root.join("records")))
        .and_then(|()| ensure_private_directory(&root.join("leases")))
        .map_err(|_| REGISTRY_ERROR.into())
}

fn startup_project() -> Option<String> {
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        if arg == STARTUP_FLAG {
            return args.next().and_then(|path| path.into_string().ok());
        }
        let path = PathBuf::from(arg);
        if path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("scproj"))
        {
            return path.into_os_string().into_string().ok();
        }
    }
    None
}

impl InstanceState {
    pub(crate) fn initialize(app: &AppHandle, port: u16) -> Result<Self, String> {
        Self::register(registry_root(app)?, port, startup_project())
    }

    fn register(root: PathBuf, port: u16, startup_project: Option<String>) -> Result<Self, String> {
        if port == 0 {
            return Err(REGISTRY_ERROR.into());
        }
        initialize_registry(&root)?;
        let instance_id = Uuid::new_v4().to_string();
        let mut secret = [0u8; 32];
        rand::rng().fill_bytes(&mut secret);
        let record = InstanceRecord {
            instance_id,
            port,
            peer_token: hex::encode(secret),
            workspace_id: None,
            project_name: None,
            project_path: None,
            pid: std::process::id(),
        };
        let lease =
            try_lock_file(&lease_path(&root, &record.instance_id))?.ok_or(REGISTRY_ERROR)?;
        write_private_json(&record_path(&root, &record.instance_id), &record)
            .map_err(|_| REGISTRY_ERROR)?;
        Ok(Self {
            root,
            registration: Mutex::new(InstanceRegistration {
                record,
                lease: Some(lease),
            }),
            startup_project: Mutex::new(startup_project),
        })
    }

    fn record(&self) -> Result<InstanceRecord, String> {
        self.registration
            .lock()
            .map(|registration| registration.record.clone())
            .map_err(|_| REGISTRY_ERROR.into())
    }

    fn update_project(
        &self,
        workspace_id: Option<String>,
        project_name: Option<String>,
        project_path: Option<String>,
    ) -> Result<(), String> {
        let mut registration = self.registration.lock().map_err(|_| REGISTRY_ERROR)?;
        registration.record.workspace_id = workspace_id;
        registration.record.project_name = project_name;
        registration.record.project_path = project_path;
        let instance_id = registration.record.instance_id.clone();
        let path = record_path(&self.root, &instance_id);
        let result = (|| {
            if !registration.record.valid(&instance_id) {
                return Err(REGISTRY_ERROR.to_string());
            }
            if registration.lease.is_none() {
                initialize_registry(&self.root)?;
                registration.lease = Some(
                    try_lock_file(&lease_path(&self.root, &instance_id))?.ok_or(REGISTRY_ERROR)?,
                );
            }
            write_private_json(&path, &registration.record).map_err(|_| REGISTRY_ERROR.to_string())
        })();
        if result.is_err() {
            // A failed publication must not leave the previous project live.
            let _ = fs::remove_file(&path);
            registration.lease = None;
        }
        result
    }
}

impl Drop for InstanceState {
    fn drop(&mut self) {
        if let Ok(registration) = self.registration.get_mut() {
            if registration.lease.is_some() {
                let _ = fs::remove_file(record_path(&self.root, &registration.record.instance_id));
            }
            registration.lease = None;
        }
    }
}

pub(crate) fn local_record(app: &AppHandle) -> Result<InstanceRecord, String> {
    app.try_state::<InstanceState>()
        .ok_or(REGISTRY_ERROR)?
        .record()
}

fn read_record(path: &Path, id: &str) -> Option<InstanceRecord> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_RECORD_BYTES {
        return None;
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
    let file = options.open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_RECORD_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_RECORD_BYTES {
        return None;
    }
    let record: InstanceRecord = serde_json::from_slice(&bytes).ok()?;
    record.valid(id).then_some(record)
}

fn read_live_registry(root: &Path) -> Result<Vec<InstanceRecord>, String> {
    for directory in [
        root.to_path_buf(),
        root.join("records"),
        root.join("leases"),
    ] {
        match fs::symlink_metadata(&directory) {
            Ok(metadata) if metadata.is_dir() => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            _ => return Err(REGISTRY_ERROR.into()),
        }
    }
    let mut records = Vec::new();
    for entry in fs::read_dir(root.join("records")).map_err(|_| REGISTRY_ERROR)? {
        let entry = entry.map_err(|_| REGISTRY_ERROR)?;
        let name = entry.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|name| name.strip_suffix(".json"))
            .filter(|id| uuid_id(id))
        else {
            continue;
        };
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        match try_lock_file(&lease_path(root, id)) {
            Ok(Some(_stale_lease)) => {
                // Crash leftovers are excluded while their lease is held here.
                // The lock file itself remains a stable inode.
                let _ = fs::remove_file(entry.path());
            }
            Ok(None) => {
                if let Some(record) = read_record(&entry.path(), id) {
                    records.push(record);
                }
            }
            Err(_) => (),
        }
    }
    records.sort_by(|left, right| left.instance_id.cmp(&right.instance_id));
    Ok(records)
}

pub(crate) fn live_instances(app: &AppHandle) -> Result<Vec<InstanceRecord>, String> {
    read_live_registry(&registry_root(app)?)
}

fn project_window_title(project_name: Option<&str>) -> String {
    project_name
        .filter(|name| !name.trim().is_empty())
        .map(|name| format!("{name} — Storybook Co-Editor"))
        .unwrap_or_else(|| "Storybook Co-Editor".to_string())
}

fn set_project_window_title(window: &tauri::WebviewWindow, title: &str) {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::NSWindow;
        use objc2_foundation::NSString;

        let handle = window.clone();
        let requested_title = title.to_string();
        if window
            .run_on_main_thread(move || {
                if let Ok(pointer) = handle.ns_window() {
                    // SAFETY: Tauri exposes the NSWindow for this live handle.
                    // We only use it inside this main-thread callback.
                    if let Some(native_window) = unsafe { pointer.cast::<NSWindow>().as_ref() } {
                        // Setting the title relayouts AppKit's titlebar. A
                        // content-view redraw reapplies Tao's configured
                        // traffic light inset, including after project close.
                        native_window.setTitle(&NSString::from_str(&requested_title));
                        if let Some(content_view) = native_window.contentView() {
                            content_view.setNeedsDisplay(true);
                            content_view.displayIfNeeded();
                        }
                        return;
                    }
                }
                let _ = handle.set_title(&requested_title);
            })
            .is_ok()
        {
            return;
        }
    }
    let _ = window.set_title(title);
}

pub(crate) fn publish_project(
    app: &AppHandle,
    workspace_id: Option<String>,
    project_name: Option<String>,
    project_path: Option<String>,
) {
    let title = project_window_title(project_name.as_deref());
    if let Some(state) = app.try_state::<InstanceState>() {
        if state
            .update_project(workspace_id, project_name, project_path)
            .is_err()
        {
            log::warn!("Storybook instance registry publication failed");
        }
    }
    if let Some(window) = app.get_webview_window("main") {
        set_project_window_title(&window, &title);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorybookInstance {
    instance_id: String,
    asset_base: String,
    startup_project: Option<String>,
}

#[tauri::command]
pub fn get_storybook_instance(app: AppHandle) -> Result<StorybookInstance, String> {
    let state = app.try_state::<InstanceState>().ok_or(REGISTRY_ERROR)?;
    let record = state.record()?;
    let startup_project = state
        .startup_project
        .lock()
        .map_err(|_| REGISTRY_ERROR)?
        .take();
    Ok(StorybookInstance {
        instance_id: record.instance_id,
        asset_base: format!("http://127.0.0.1:{}", record.port),
        startup_project,
    })
}

fn child_project_path(path: &str) -> Result<PathBuf, String> {
    canonical_open_project(Path::new(path))
}

pub(crate) fn canonical_open_project(path: &Path) -> Result<PathBuf, String> {
    let path = canonical_filesystem_path(path)?;
    if !path.is_file() || path.to_str().is_none() {
        return Err(PROJECT_PATH_INVALID.into());
    }
    Ok(path)
}

pub(crate) fn canonical_save_project(path: &Path) -> Result<PathBuf, String> {
    let path = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|_| PROJECT_PATH_INVALID)?
            .join(path)
    };
    match fs::symlink_metadata(&path) {
        Ok(_) => canonical_open_project(&path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let name = path.file_name().ok_or(PROJECT_PATH_INVALID)?;
            let parent = canonical_filesystem_path(path.parent().ok_or(PROJECT_PATH_INVALID)?)?;
            if !parent.is_dir() {
                return Err(PROJECT_PATH_INVALID.into());
            }
            let target = parent.join(name);
            // A file may have appeared while resolving its parent. Resolve
            // it as an existing project instead of accidentally replacing a link.
            match fs::symlink_metadata(&target) {
                Ok(_) => canonical_open_project(&target),
                Err(error)
                    if error.kind() == io::ErrorKind::NotFound && target.to_str().is_some() =>
                {
                    Ok(target)
                }
                _ => Err(PROJECT_PATH_INVALID.into()),
            }
        }
        Err(_) => Err(PROJECT_PATH_INVALID.into()),
    }
}

fn canonical_filesystem_path(path: &Path) -> Result<PathBuf, String> {
    let canonical = path.canonicalize().map_err(|_| PROJECT_PATH_INVALID)?;
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        use std::os::unix::ffi::OsStringExt;
        // realpath can preserve the caller's spelling on an insensitive
        // volume; F_GETPATH supplies the actual file/directory spelling.
        if let Ok(file) = fs::File::open(&canonical) {
            let mut path = [0u8; libc::PATH_MAX as usize];
            // SAFETY: the live descriptor and writable PATH_MAX buffer are valid.
            if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, path.as_mut_ptr()) } == 0 {
                if let Some(length) = path
                    .iter()
                    .position(|byte| *byte == 0)
                    .filter(|length| *length > 0)
                {
                    return Ok(std::ffi::OsString::from_vec(path[..length].to_vec()).into());
                }
            }
        }
    }
    Ok(canonical)
}

#[cfg(target_os = "macos")]
fn case_sensitive(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Some(parent) = path.parent() else {
        return false;
    };
    let Ok(parent) = std::ffi::CString::new(parent.as_os_str().as_bytes()) else {
        return false;
    };
    // Treat an unknown response conservatively on macOS, whose default
    // volumes are insensitive. A known case-sensitive volume remains distinct.
    let sensitive = unsafe { libc::pathconf(parent.as_ptr(), libc::_PC_CASE_SENSITIVE) };
    sensitive == 1
}

fn project_key(path: &Path) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    let key = {
        use unicode_normalization::UnicodeNormalization;
        let text = path.to_str().ok_or(PROJECT_PATH_INVALID)?;
        if case_sensitive(path) {
            text.nfc().collect::<String>()
        } else {
            text.to_lowercase().nfc().collect::<String>()
        }
    };
    #[cfg(windows)]
    let key = path.to_str().ok_or(PROJECT_PATH_INVALID)?.to_lowercase();
    #[cfg(not(any(target_os = "macos", windows)))]
    let key = path.to_str().ok_or(PROJECT_PATH_INVALID)?;
    Ok(format!("{:x}", Sha256::digest(key.as_bytes())))
}

pub(crate) struct ProjectFileLease {
    pub(crate) path: PathBuf,
    key: String,
    _lock: InstanceFileLock,
}

impl ProjectFileLease {
    fn acquire_in(directory: &Path, path: PathBuf) -> Result<Self, String> {
        ensure_private_directory(directory).map_err(|_| "PROJECT_LOCK_FAILED")?;
        let key = project_key(&path)?;
        let lock = try_lock_file(&directory.join(format!("{key}.lock")))
            .map_err(|_| "PROJECT_LOCK_FAILED")?
            .ok_or("PROJECT_ALREADY_OPEN")?;
        Ok(Self {
            path,
            key,
            _lock: lock,
        })
    }

    pub(crate) fn acquire(app: &AppHandle, path: PathBuf) -> Result<Self, String> {
        let directory = app
            .path()
            .app_local_data_dir()
            .map_err(|_| "PROJECT_LOCK_FAILED")?
            .join("project-locks");
        Self::acquire_in(&directory, path)
    }

    pub(crate) fn matches(&self, path: &Path) -> Result<bool, String> {
        Ok(self.key == project_key(path)?)
    }
}

#[tauri::command]
pub fn open_storybook_window(project_path: Option<String>) -> Result<(), String> {
    let executable = std::env::current_exe().map_err(|_| WINDOW_START_FAILED)?;
    let mut command = Command::new(executable);
    if let Some(path) = project_path {
        command.arg(STARTUP_FLAG).arg(child_project_path(&path)?);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| WINDOW_START_FAILED)?;
    // Reap independently while keeping the child alive if this window exits.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storyboard_jobs::TaskDirectory;

    #[test]
    fn project_title_tracks_book_and_returns_to_welcome_after_close() {
        assert_eq!(
            project_window_title(Some("绘本 A")),
            "绘本 A — Storybook Co-Editor"
        );
        assert_eq!(
            project_window_title(Some("Book B")),
            "Book B — Storybook Co-Editor"
        );
        assert_eq!(project_window_title(None), "Storybook Co-Editor");
        assert_eq!(project_window_title(Some("  ")), "Storybook Co-Editor");
    }

    #[test]
    fn registry_contains_only_valid_records_with_live_os_leases() {
        let directory = TaskDirectory::create().unwrap();
        let root = directory.path().join(REGISTRY_DIRECTORY);
        let first = InstanceState::register(root.clone(), 20001, None).unwrap();
        let second = InstanceState::register(root.clone(), 20002, None).unwrap();
        let first_record = first.record().unwrap();
        let second_record = second.record().unwrap();
        assert_ne!(first_record.instance_id, second_record.instance_id);
        assert_ne!(first_record.peer_token, second_record.peer_token);
        assert_eq!(read_live_registry(&root).unwrap().len(), 2);

        let workspace = Uuid::new_v4().to_string();
        first
            .update_project(Some(workspace.clone()), Some("First book".into()), None)
            .unwrap();
        let records = read_live_registry(&root).unwrap();
        let updated = records.iter().find(|record| record.port == 20001).unwrap();
        assert_eq!(updated.workspace_id.as_deref(), Some(workspace.as_str()));
        assert_eq!(updated.project_name.as_deref(), Some("First book"));
        assert!(second.record().unwrap().workspace_id.is_none());

        // An active lease is necessary, but malformed content is excluded too.
        let mut invalid = second_record.clone();
        invalid.port = 0;
        let second_path = record_path(&root, &second_record.instance_id);
        write_private_json(&second_path, &invalid).unwrap();
        assert_eq!(read_live_registry(&root).unwrap(), vec![updated.clone()]);
        assert!(second_path.is_file());
        second.update_project(None, None, None).unwrap();
        assert_eq!(read_live_registry(&root).unwrap().len(), 2);

        // Recreate a crash-like stale record once its process lease is gone.
        drop(first);
        let stale = record_path(&root, &first_record.instance_id);
        write_private_json(&stale, &updated).unwrap();
        assert_eq!(read_live_registry(&root).unwrap(), vec![second_record]);
        assert!(!stale.exists());
        assert!(lease_path(&root, &first_record.instance_id).is_file());
    }

    #[test]
    fn public_window_bootstrap_contains_no_peer_credentials() {
        let id = Uuid::new_v4().to_string();
        let result = serde_json::to_value(StorybookInstance {
            instance_id: id.clone(),
            asset_base: "http://127.0.0.1:20001".into(),
            startup_project: Some("example.scproj".into()),
        })
        .unwrap();
        assert_eq!(
            result,
            serde_json::json!({
                "instanceId": id,
                "assetBase": "http://127.0.0.1:20001",
                "startupProject": "example.scproj",
            })
        );
    }

    #[cfg(unix)]
    #[test]
    fn registry_has_private_permissions_and_redacted_debug() {
        use std::os::unix::fs::PermissionsExt;
        let directory = TaskDirectory::create().unwrap();
        let root = directory.path().join(REGISTRY_DIRECTORY);
        let instance = InstanceState::register(root.clone(), 20001, None).unwrap();
        let record = instance.record().unwrap();
        for directory in [root.clone(), root.join("records"), root.join("leases")] {
            assert_eq!(
                fs::metadata(directory).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        let record_path = record_path(&root, &record.instance_id);
        assert_eq!(
            fs::metadata(record_path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(!format!("{record:?}").contains(&record.peer_token));
    }

    #[test]
    fn project_leases_allow_distinct_books_and_reject_save_as_conflict() {
        let directory = TaskDirectory::create().unwrap();
        let locks = directory.path().join("locks");
        let source = directory.path().join("source.scproj");
        let destination = directory.path().join("destination.scproj");
        fs::write(&source, "source").unwrap();
        let source = canonical_open_project(&source).unwrap();
        let destination = canonical_save_project(&destination).unwrap();
        let old = ProjectFileLease::acquire_in(&locks, source.clone()).unwrap();
        let peer = ProjectFileLease::acquire_in(&locks, destination.clone()).unwrap();
        assert_eq!(
            ProjectFileLease::acquire_in(&locks, source.clone())
                .err()
                .as_deref(),
            Some("PROJECT_ALREADY_OPEN")
        );
        assert_eq!(
            ProjectFileLease::acquire_in(&locks, destination.clone())
                .err()
                .as_deref(),
            Some("PROJECT_ALREADY_OPEN")
        );
        assert!(old.matches(&source).unwrap());
        drop(peer);
        let new = ProjectFileLease::acquire_in(&locks, destination.clone()).unwrap();
        // Both leases are retained during a pending Save As; the old source
        // becomes available to another process only after successful switch.
        assert!(ProjectFileLease::acquire_in(&locks, source.clone()).is_err());
        drop(old);
        assert!(ProjectFileLease::acquire_in(&locks, source).is_ok());
        assert!(new.matches(&destination).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_alias_resolves_to_the_same_project_lease() {
        let directory = TaskDirectory::create().unwrap();
        let locks = directory.path().join("locks");
        let source = directory.path().join("source.scproj");
        let alias = directory.path().join("alias.scproj");
        fs::write(&source, "source").unwrap();
        std::os::unix::fs::symlink(&source, &alias).unwrap();
        let original = canonical_open_project(&source).unwrap();
        let alias = canonical_save_project(&alias).unwrap();
        assert_eq!(original, alias);
        let lease = ProjectFileLease::acquire_in(&locks, original).unwrap();
        assert!(lease.matches(&alias).unwrap());
        assert!(ProjectFileLease::acquire_in(&locks, alias.clone()).is_err());
        drop(lease);
        assert!(ProjectFileLease::acquire_in(&locks, alias).is_ok());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn nonexistent_case_aliases_use_the_volume_case_sensitivity() {
        let directory = TaskDirectory::create().unwrap();
        let locks = directory.path().join("locks");
        let first_path = directory.path().join("DemoCase.scproj");
        let alias_path = directory.path().join("democase.scproj");
        let first = canonical_save_project(&first_path).unwrap();
        let alias = canonical_save_project(&alias_path).unwrap();
        let lease = ProjectFileLease::acquire_in(&locks, first.clone()).unwrap();
        let other = ProjectFileLease::acquire_in(&locks, alias);
        if case_sensitive(&first) {
            assert!(other.is_ok());
            fs::write(&first_path, "first").unwrap();
            fs::write(&alias_path, "other").unwrap();
            assert_ne!(
                canonical_open_project(&first_path).unwrap(),
                canonical_open_project(&alias_path).unwrap()
            );
        } else {
            assert_eq!(other.err().as_deref(), Some("PROJECT_ALREADY_OPEN"));
            fs::write(&first_path, "first").unwrap();
            let resolved = canonical_open_project(&alias_path).unwrap();
            assert_eq!(resolved, canonical_open_project(&first_path).unwrap());
            assert!(lease.matches(&resolved).unwrap());
        }
    }
}
