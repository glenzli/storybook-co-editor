use crate::codex_binary::{
    auto_codex_candidates, executable, isolated_version_output, parse_cli_version, CliVersion,
    FileIdentity,
};
use crate::codex_polish::CodexModelOption;
use crate::storyboard_jobs::TaskDirectory;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::time::timeout;
use uuid::Uuid;

const SETTINGS_FILENAME: &str = "ai-runtimes.json";
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(5);
const AGY_MODEL_LIST_TIMEOUT: Duration = Duration::from_secs(30);
const CODEX_QUOTA_TIMEOUT: Duration = Duration::from_secs(20);
const AGY_QUOTA_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_AGY_COMMAND_BYTES: usize = 1024 * 1024;
const MAX_DISCOVERY_CANDIDATES: usize = 8;

#[derive(Clone, Copy, Deserialize, Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeProvider {
    Codex,
    Agy,
}

impl RuntimeProvider {
    fn environment_variable(self) -> &'static str {
        match self {
            Self::Codex => "STORYBOOK_CODEX_BIN",
            Self::Agy => "STORYBOOK_AGY_BIN",
        }
    }

    fn not_found(self) -> &'static str {
        match self {
            Self::Codex => "CODEX_NOT_FOUND",
            Self::Agy => "AGY_NOT_FOUND",
        }
    }

    fn invalid_path(self) -> &'static str {
        match self {
            Self::Codex => "CODEX_PATH_INVALID",
            Self::Agy => "AGY_PATH_INVALID",
        }
    }

    fn index(self) -> usize {
        match self {
            Self::Codex => 0,
            Self::Agy => 1,
        }
    }
}

#[derive(Clone, Copy, Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum RuntimeMode {
    Auto,
    Manual,
    Environment,
}

#[derive(Default, Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(default)]
struct RuntimePaths {
    codex: Option<PathBuf>,
    agy: Option<PathBuf>,
}

impl RuntimePaths {
    fn get(&self, provider: RuntimeProvider) -> &Option<PathBuf> {
        match provider {
            RuntimeProvider::Codex => &self.codex,
            RuntimeProvider::Agy => &self.agy,
        }
    }

    fn set(&mut self, provider: RuntimeProvider, path: Option<PathBuf>) {
        match provider {
            RuntimeProvider::Codex => self.codex = path,
            RuntimeProvider::Agy => self.agy = path,
        }
    }
}

struct RuntimeSettings {
    path: Option<PathBuf>,
    configured: RuntimePaths,
    generations: [u64; 2],
}

static SETTINGS: Mutex<RuntimeSettings> = Mutex::new(RuntimeSettings {
    path: None,
    configured: RuntimePaths {
        codex: None,
        agy: None,
    },
    generations: [0; 2],
});

impl RuntimeSettings {
    fn load(path: PathBuf) -> Self {
        let configured = match read_paths(&path) {
            Ok(paths) => paths,
            Err(error) => {
                log::warn!("Could not load AI runtime path settings: {error}");
                RuntimePaths::default()
            }
        };
        Self {
            path: Some(path),
            configured,
            generations: [0; 2],
        }
    }

    fn set_path(
        &mut self,
        provider: RuntimeProvider,
        path: Option<PathBuf>,
    ) -> Result<RuntimePaths, String> {
        let location = self.path.as_ref().ok_or("AI_RUNTIME_CONFIG_ERROR")?.clone();
        // Other windows can update either provider. Merge the latest disk
        // record under the same OS lease, then publish with atomic replacement.
        let _lock = crate::app_instance::lock_file(&location.with_file_name("ai-runtimes.lock"))
            .map_err(|_| "AI_RUNTIME_CONFIG_ERROR")?;
        let mut updated = read_paths(&location).map_err(|error| {
            log::warn!("Could not read latest AI runtime path settings: {error}");
            "AI_RUNTIME_CONFIG_ERROR".to_string()
        })?;
        updated.set(provider, path);
        write_paths(&location, &updated).map_err(|error| {
            log::warn!("Could not save AI runtime path settings: {error}");
            "AI_RUNTIME_CONFIG_ERROR".to_string()
        })?;
        self.apply_paths(updated, Some(provider));
        Ok(self.configured.clone())
    }

    fn apply_paths(&mut self, paths: RuntimePaths, explicit: Option<RuntimeProvider>) {
        for provider in [RuntimeProvider::Codex, RuntimeProvider::Agy] {
            if self.configured.get(provider) != paths.get(provider) || explicit == Some(provider) {
                let generation = &mut self.generations[provider.index()];
                *generation = generation.wrapping_add(1);
            }
        }
        self.configured = paths;
    }

    fn refresh(&mut self) {
        let Some(location) = self.path.as_deref() else {
            return;
        };
        match read_paths(location) {
            Ok(latest) => self.apply_paths(latest, None),
            Err(error) => log::warn!("Could not refresh AI runtime path settings: {error}"),
        }
    }
}

pub(crate) fn initialize(config_directory: &Path) {
    let mut settings = SETTINGS.lock().unwrap_or_else(|error| error.into_inner());
    *settings = RuntimeSettings::load(config_directory.join(SETTINGS_FILENAME));
}

pub(crate) fn runtime_generation(provider: &str) -> u64 {
    let mut settings = SETTINGS.lock().unwrap_or_else(|error| error.into_inner());
    settings.refresh();
    let provider = match provider {
        "codex" => RuntimeProvider::Codex,
        "agy" => RuntimeProvider::Agy,
        _ => return 0,
    };
    settings.generations[provider.index()]
}

fn configured_paths() -> RuntimePaths {
    let mut settings = SETTINGS.lock().unwrap_or_else(|error| error.into_inner());
    settings.refresh();
    settings.configured.clone()
}

fn read_paths(path: &Path) -> io::Result<RuntimePaths> {
    match fs::read(path) {
        Ok(content) => serde_json::from_slice(&content).map_err(io::Error::other),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(RuntimePaths::default()),
        Err(error) => Err(error),
    }
}

fn write_paths(path: &Path, settings: &RuntimePaths) -> io::Result<()> {
    let directory = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(directory)?;
    let temporary = directory.join(format!(".{SETTINGS_FILENAME}.{}.tmp", Uuid::new_v4()));
    let content = serde_json::to_vec_pretty(settings).map_err(io::Error::other)?;
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options.open(&temporary)?;
        file.write_all(&content)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn manual_path(path: Option<String>) -> Result<Option<PathBuf>, String> {
    let Some(path) = path else {
        return Ok(None);
    };
    if path.is_empty() || path.contains('\0') {
        return Err("AI_RUNTIME_PATH_INVALID".to_string());
    }
    let path = PathBuf::from(path);
    let path = if let Ok(relative) = path.strip_prefix("~") {
        std::env::home_dir()
            .ok_or("AI_RUNTIME_PATH_INVALID")?
            .join(relative)
    } else {
        path
    };
    if !path.is_absolute() {
        return Err("AI_RUNTIME_PATH_INVALID".to_string());
    }
    Ok(Some(path))
}

struct RuntimeSelection {
    provider: RuntimeProvider,
    mode: RuntimeMode,
    configured_path: Option<PathBuf>,
    explicit_path: Option<PathBuf>,
}

impl RuntimeSelection {
    fn effective(provider: RuntimeProvider, paths: &RuntimePaths) -> Self {
        Self::new(
            provider,
            paths.get(provider).clone(),
            std::env::var_os(provider.environment_variable())
                .filter(|value| !value.is_empty())
                .map(PathBuf::from),
        )
    }

    fn new(
        provider: RuntimeProvider,
        configured_path: Option<PathBuf>,
        environment_path: Option<PathBuf>,
    ) -> Self {
        let (mode, explicit_path) = if let Some(path) = environment_path {
            (RuntimeMode::Environment, Some(path))
        } else if let Some(path) = configured_path.clone() {
            (RuntimeMode::Manual, Some(path))
        } else {
            (RuntimeMode::Auto, None)
        };
        Self {
            provider,
            mode,
            configured_path,
            explicit_path,
        }
    }
}

#[derive(Clone)]
struct ResolvedRuntime {
    path: PathBuf,
    version: Option<String>,
}

fn parse_provider_version(provider: RuntimeProvider, output: &str) -> Option<(&str, CliVersion)> {
    let output = output.trim();
    let label = match provider {
        RuntimeProvider::Codex => output.strip_prefix("codex-cli ")?,
        RuntimeProvider::Agy => output.strip_prefix("agy ").unwrap_or(output),
    };
    Some((label, parse_cli_version(label)?))
}

fn probe_version(provider: RuntimeProvider, binary: &Path) -> Option<String> {
    let directory = TaskDirectory::create().ok()?;
    let output = isolated_version_output(
        binary,
        &directory.path().join("version"),
        Instant::now() + DISCOVERY_TIMEOUT,
        true,
    )?;
    parse_provider_version(provider, &output).map(|(version, _)| version.to_string())
}

fn resolve_explicit(
    selection: &RuntimeSelection,
    include_version: bool,
) -> Option<ResolvedRuntime> {
    let (path, _) = executable(selection.explicit_path.as_deref()?)?;
    let version = if include_version || selection.mode == RuntimeMode::Manual {
        probe_version(selection.provider, &path)
    } else {
        None
    };
    if selection.mode == RuntimeMode::Manual && version.is_none() {
        return None;
    }
    Some(ResolvedRuntime { path, version })
}

fn resolve_runtime(
    selection: &RuntimeSelection,
    include_version: bool,
) -> Result<ResolvedRuntime, String> {
    if selection.mode != RuntimeMode::Auto {
        // An explicit path belongs to the operator, including when it is unusable.
        return resolve_explicit(selection, include_version)
            .ok_or_else(|| selection.provider.invalid_path().to_string());
    }
    match selection.provider {
        RuntimeProvider::Codex => auto_codex_candidates().into_iter().next().map(|path| {
            let version = include_version
                .then(|| probe_version(RuntimeProvider::Codex, &path))
                .flatten();
            ResolvedRuntime { path, version }
        }),
        RuntimeProvider::Agy => discover_agy(),
    }
    .ok_or_else(|| selection.provider.not_found().to_string())
}

pub(crate) fn explicit_codex_candidates() -> Option<Vec<PathBuf>> {
    let selection = RuntimeSelection::effective(RuntimeProvider::Codex, &configured_paths());
    if selection.mode == RuntimeMode::Auto {
        return None;
    }
    Some(
        resolve_explicit(&selection, false)
            .map(|runtime| runtime.path)
            .into_iter()
            .collect(),
    )
}

pub(crate) async fn resolve_agy_binary() -> Result<PathBuf, String> {
    tokio::task::spawn_blocking(|| {
        let selection = RuntimeSelection::effective(RuntimeProvider::Agy, &configured_paths());
        resolve_runtime(&selection, false).map(|runtime| runtime.path)
    })
    .await
    .map_err(|_| "AGY_NOT_FOUND".to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    provider: RuntimeProvider,
    mode: RuntimeMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    configured_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Serialize)]
pub struct AiRuntimeStatus {
    codex: RuntimeStatus,
    agy: RuntimeStatus,
}

fn runtime_status(selection: RuntimeSelection) -> RuntimeStatus {
    let (resolved_path, version, error) = match resolve_runtime(&selection, true) {
        Ok(runtime) => (
            Some(runtime.path.to_string_lossy().into_owned()),
            runtime.version,
            None,
        ),
        Err(error) => (None, None, Some(error)),
    };
    RuntimeStatus {
        provider: selection.provider,
        mode: selection.mode,
        configured_path: selection
            .configured_path
            .map(|path| path.to_string_lossy().into_owned()),
        available: resolved_path.is_some(),
        resolved_path,
        version,
        error,
    }
}

async fn status_for_paths(paths: RuntimePaths) -> Result<AiRuntimeStatus, String> {
    let codex = RuntimeSelection::effective(RuntimeProvider::Codex, &paths);
    let agy = RuntimeSelection::effective(RuntimeProvider::Agy, &paths);
    let (codex, agy) = tokio::join!(
        tokio::task::spawn_blocking(|| runtime_status(codex)),
        tokio::task::spawn_blocking(|| runtime_status(agy)),
    );
    Ok(AiRuntimeStatus {
        codex: codex.map_err(|_| "AI_RUNTIME_CONFIG_ERROR")?,
        agy: agy.map_err(|_| "AI_RUNTIME_CONFIG_ERROR")?,
    })
}

#[tauri::command]
pub async fn get_ai_runtime_status() -> Result<AiRuntimeStatus, String> {
    status_for_paths(configured_paths()).await
}

#[tauri::command]
pub async fn set_ai_runtime_path(
    provider: RuntimeProvider,
    path: Option<String>,
) -> Result<AiRuntimeStatus, String> {
    let path = manual_path(path)?;
    let paths = tokio::task::spawn_blocking(move || {
        SETTINGS
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .set_path(provider, path)
    })
    .await
    .map_err(|_| "AI_RUNTIME_CONFIG_ERROR")??;
    status_for_paths(paths).await
}

#[derive(Debug, PartialEq, Eq)]
struct AgyCandidate {
    path: PathBuf,
    identity: FileIdentity,
}

struct AgyDiscovery {
    candidates: Vec<AgyCandidate>,
    selected: Option<ResolvedRuntime>,
    expires: Instant,
}

static AGY_DISCOVERY: Mutex<Option<AgyDiscovery>> = Mutex::new(None);

fn agy_candidate_locations(home: Option<&Path>, path: Option<&OsStr>) -> Vec<PathBuf> {
    let mut directories = Vec::new();
    if let Some(home) = home {
        directories.push(home.join(".local/bin"));
    }
    #[cfg(unix)]
    directories.extend([
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/home/linuxbrew/.linuxbrew/bin"),
        PathBuf::from("/usr/bin"),
    ]);
    if let Some(path) = path {
        directories.extend(
            std::env::split_paths(path)
                .take(64)
                .filter(|directory| directory.is_absolute()),
        );
    }
    #[cfg(windows)]
    let names = ["agy.exe", "agy.cmd"];
    #[cfg(not(windows))]
    let names = ["agy"];
    directories
        .into_iter()
        .flat_map(|directory| names.iter().map(move |name| directory.join(name)))
        .collect()
}

fn collect_agy_candidates(locations: Vec<PathBuf>) -> Vec<AgyCandidate> {
    let mut seen = HashSet::new();
    locations
        .into_iter()
        .filter_map(|location| {
            let (path, metadata) = executable(&location)?;
            seen.insert(path.clone()).then_some(AgyCandidate {
                path,
                identity: metadata.into(),
            })
        })
        .take(MAX_DISCOVERY_CANDIDATES)
        .collect()
}

#[cfg(target_os = "macos")]
fn trusted_agy(path: &Path, deadline: Instant) -> bool {
    // The official standalone and Homebrew Google Antigravity binaries use this Developer ID.
    const REQUIREMENT: &str = "anchor apple generic and certificate leaf[subject.OU] = \"EQHXZ8M8AV\" and identifier \"cli\"";
    let mut command = std::process::Command::new("/usr/bin/codesign");
    command
        .args(["--verify", "--strict"])
        .arg(format!("-R={REQUIREMENT}"))
        .arg(path)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    crate::codex_binary::run_until(&mut command, deadline).is_some_and(|status| status.success())
}

#[cfg(not(target_os = "macos"))]
fn trusted_agy(_path: &Path, _deadline: Instant) -> bool {
    true
}

fn newest_agy(
    candidates: &[AgyCandidate],
    versions: Vec<(usize, String, CliVersion)>,
) -> Option<ResolvedRuntime> {
    let (index, version, _) = versions
        .into_iter()
        .max_by(|a, b| a.2.cmp(&b.2).then_with(|| b.0.cmp(&a.0)))?;
    Some(ResolvedRuntime {
        path: candidates[index].path.clone(),
        version: Some(version),
    })
}

fn probe_agy_installations(candidates: &[AgyCandidate]) -> (Option<ResolvedRuntime>, bool) {
    if candidates.is_empty() {
        return (None, false);
    }
    let Ok(directory) = TaskDirectory::create() else {
        return (None, false);
    };
    let deadline = Instant::now() + DISCOVERY_TIMEOUT;
    let versions = std::thread::scope(|scope| {
        candidates
            .iter()
            .enumerate()
            .map(|(index, candidate)| {
                let isolated = directory.path().join(index.to_string());
                scope.spawn(move || {
                    if !trusted_agy(&candidate.path, deadline) {
                        return None;
                    }
                    let output = isolated_version_output(
                        &candidate.path,
                        &isolated,
                        deadline,
                        !cfg!(target_os = "macos"),
                    )?;
                    let (version, key) = parse_provider_version(RuntimeProvider::Agy, &output)?;
                    let current = candidate.path.metadata().ok()?;
                    (FileIdentity::from(current) == candidate.identity).then_some((
                        index,
                        version.to_string(),
                        key,
                    ))
                })
            })
            .collect::<Vec<_>>()
            .into_iter()
            .filter_map(|probe| probe.join().ok().flatten())
            .collect::<Vec<_>>()
    });
    let complete = versions.len() == candidates.len();
    (newest_agy(candidates, versions), complete)
}

fn discover_agy() -> Option<ResolvedRuntime> {
    let home = std::env::home_dir();
    let path = std::env::var_os("PATH");
    let candidates =
        collect_agy_candidates(agy_candidate_locations(home.as_deref(), path.as_deref()));
    let mut cache = AGY_DISCOVERY
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(discovery) = cache.as_ref() {
        if discovery.candidates == candidates && discovery.expires > Instant::now() {
            return discovery.selected.clone();
        }
    }
    let (selected, complete) = probe_agy_installations(&candidates);
    let lifetime = Duration::from_secs(if complete { 300 } else { 10 });
    *cache = Some(AgyDiscovery {
        candidates,
        selected: selected.clone(),
        expires: Instant::now() + lifetime,
    });
    selected
}

fn parse_agy_models(output: &str) -> Result<Vec<CodexModelOption>, String> {
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    for line in output.lines() {
        // The CLI writes human-readable progress and a TSV catalog without a header.
        let Some((model, display_name)) = line.split_once('\t') else {
            continue;
        };
        if model.is_empty()
            || model.len() > 200
            || model
                .chars()
                .any(|character| character.is_whitespace() || character.is_control())
            || display_name.trim().is_empty()
            || display_name.chars().any(char::is_control)
        {
            return Err("AGY_PROTOCOL_ERROR".to_string());
        }
        if seen.insert(model) {
            models.push(CodexModelOption {
                model: model.to_string(),
                display_name: display_name.to_string(),
                description: String::new(),
                is_default: false,
                supported_reasoning_efforts: Vec::new(),
                default_reasoning_effort: None,
            });
        }
    }
    if models.is_empty() {
        return Err("AGY_PROTOCOL_ERROR".to_string());
    }
    Ok(models)
}

enum AgyOutputError {
    Failed,
    Invalid,
    Timeout,
}

async fn read_agy_output(
    binary: &Path,
    args: &[&str],
    deadline: Duration,
) -> Result<Vec<u8>, AgyOutputError> {
    let directory = TaskDirectory::create().map_err(|_| AgyOutputError::Failed)?;
    let mut child = tokio::process::Command::new(binary)
        .args(args)
        .current_dir(directory.path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| AgyOutputError::Failed)?;
    let stdout = child.stdout.take().ok_or(AgyOutputError::Failed)?;
    timeout(deadline, async {
        let mut output = Vec::new();
        stdout
            .take((MAX_AGY_COMMAND_BYTES + 1) as u64)
            .read_to_end(&mut output)
            .await
            .map_err(|_| AgyOutputError::Failed)?;
        if output.len() > MAX_AGY_COMMAND_BYTES {
            return Err(AgyOutputError::Invalid);
        }
        let status = child.wait().await.map_err(|_| AgyOutputError::Failed)?;
        if !status.success() {
            return Err(AgyOutputError::Failed);
        }
        Ok(output)
    })
    .await
    .map_err(|_| AgyOutputError::Timeout)?
}

async fn fetch_agy_models(binary: &Path) -> Result<Vec<CodexModelOption>, String> {
    let output = read_agy_output(binary, &["models"], AGY_MODEL_LIST_TIMEOUT)
        .await
        .map_err(|error| match error {
            AgyOutputError::Failed => "AGY_MODEL_LIST_FAILED",
            AgyOutputError::Invalid => "AGY_PROTOCOL_ERROR",
            AgyOutputError::Timeout => "AGY_MODEL_LIST_TIMEOUT",
        })?;
    parse_agy_models(std::str::from_utf8(&output).map_err(|_| "AGY_PROTOCOL_ERROR")?)
}

#[tauri::command]
pub async fn list_agy_models() -> Result<Vec<CodexModelOption>, String> {
    let binary = resolve_agy_binary().await?;
    fetch_agy_models(&binary).await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiQuotaWindow {
    group: String,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    remaining_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    remaining_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    limit_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reset_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    window_minutes: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiQuota {
    provider: RuntimeProvider,
    windows: Vec<AiQuotaWindow>,
    observed_at: i64,
}

fn quota_text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)?
        .as_str()
        .filter(|text| !text.trim().is_empty())
}

fn codex_quota_windows(
    group_key: Option<&str>,
    snapshot: &Value,
) -> Result<Vec<AiQuotaWindow>, String> {
    const ERROR: &str = "CODEX_QUOTA_UNAVAILABLE";
    if !snapshot.is_object() {
        return Err(ERROR.into());
    }
    let group = quota_text(snapshot, "limitName")
        .or_else(|| quota_text(snapshot, "limitId"))
        .or(group_key)
        .unwrap_or("Codex");
    let mut windows = Vec::new();
    for (key, label) in [("primary", "Primary"), ("secondary", "Secondary")] {
        let window = &snapshot[key];
        if window.is_null() {
            continue;
        }
        let used = window["usedPercent"]
            .as_f64()
            .filter(|used| used.is_finite() && *used >= 0.0)
            .ok_or(ERROR)?;
        windows.push(AiQuotaWindow {
            group: group.to_string(),
            label: label.to_string(),
            remaining_percent: Some((100.0 - used).max(0.0)),
            remaining_count: None,
            limit_count: None,
            reset_at: window["resetsAt"].as_i64().filter(|reset| *reset >= 0),
            window_minutes: window["windowDurationMins"]
                .as_u64()
                .filter(|duration| *duration > 0),
        });
    }
    Ok(windows)
}

fn parse_codex_quota(result: &Value) -> Result<Vec<AiQuotaWindow>, String> {
    let mut windows = Vec::new();
    let buckets = &result["rateLimitsByLimitId"];
    if !buckets.is_null() && !buckets.is_object() {
        return Err("CODEX_QUOTA_UNAVAILABLE".into());
    }
    if let Some(by_id) = buckets.as_object().filter(|buckets| !buckets.is_empty()) {
        for (id, snapshot) in by_id {
            windows.extend(codex_quota_windows(Some(id), snapshot)?);
        }
    } else {
        // The legacy view mirrors one of the modern buckets. Use it only when
        // the server provides no keyed buckets so the allowance appears once.
        windows.extend(codex_quota_windows(None, &result["rateLimits"])?);
    }
    Ok(windows)
}

async fn fetch_codex_quota() -> Result<Vec<AiQuotaWindow>, String> {
    timeout(CODEX_QUOTA_TIMEOUT, async {
        let directory = TaskDirectory::create().map_err(|_| "CODEX_QUOTA_UNAVAILABLE")?;
        let mut session = crate::codex_app_server::spawn_codex(directory.path()).await?;
        let result = read_codex_quota(&mut session).await;
        session.shutdown().await;
        result
    })
    .await
    .map_err(|_| "CODEX_QUOTA_TIMEOUT".to_string())?
}

async fn read_codex_quota(
    session: &mut crate::codex_app_server::CodexSession,
) -> Result<Vec<AiQuotaWindow>, String> {
    session
        .initialize()
        .await
        .map_err(|_| "CODEX_QUOTA_UNAVAILABLE")?;
    let result = session
        .call(2, "account/rateLimits/read", json!({}))
        .await
        .map_err(|_| "CODEX_QUOTA_UNAVAILABLE")?;
    parse_codex_quota(&result)
}

fn agy_window_minutes(window: &str) -> Option<u64> {
    match window {
        "weekly" => Some(7 * 24 * 60),
        "daily" => Some(24 * 60),
        "hourly" => Some(60),
        _ => {
            let (quantity, multiplier) = if let Some(hours) = window.strip_suffix('h') {
                (hours, 60)
            } else if let Some(days) = window.strip_suffix('d') {
                (days, 24 * 60)
            } else if let Some(minutes) = window.strip_suffix('m') {
                (minutes, 1)
            } else {
                return None;
            };
            quantity
                .parse::<u64>()
                .ok()?
                .checked_mul(multiplier)
                .filter(|minutes| *minutes > 0)
        }
    }
}

fn parse_agy_quota(result: &Value) -> Result<Vec<AiQuotaWindow>, String> {
    const ERROR: &str = "AGY_QUOTA_UNAVAILABLE";
    if result["status"] != "SUCCESS" || result["command"]["name"] != "usage" {
        return Err(ERROR.into());
    }
    let groups = result
        .pointer("/command/data/groups")
        .and_then(Value::as_array)
        .ok_or(ERROR)?;
    let mut windows = Vec::new();
    for group in groups {
        let name = quota_text(group, "name").ok_or(ERROR)?;
        for bucket in group["buckets"].as_array().ok_or(ERROR)? {
            let label = quota_text(bucket, "name").ok_or(ERROR)?;
            let fraction = &bucket["remaining_fraction"];
            let remaining_percent = if fraction.is_null() {
                None
            } else {
                Some(
                    100.0
                        * fraction
                            .as_f64()
                            .filter(|fraction| (0.0..=1.0).contains(fraction))
                            .ok_or(ERROR)?,
                )
            };
            windows.push(AiQuotaWindow {
                group: name.to_string(),
                label: label.to_string(),
                remaining_percent,
                remaining_count: bucket["remaining_count"].as_u64(),
                limit_count: bucket["limit_count"].as_u64(),
                reset_at: quota_text(bucket, "reset_time")
                    .and_then(|date| DateTime::parse_from_rfc3339(date).ok())
                    .map(|date| date.timestamp()),
                window_minutes: quota_text(bucket, "window").and_then(agy_window_minutes),
            });
        }
    }
    Ok(windows)
}

async fn fetch_agy_quota() -> Result<Vec<AiQuotaWindow>, String> {
    let binary = resolve_agy_binary().await?;
    let output = read_agy_output(&binary, &["usage", "--json"], AGY_QUOTA_TIMEOUT)
        .await
        .map_err(|error| match error {
            AgyOutputError::Timeout => "AGY_QUOTA_TIMEOUT",
            AgyOutputError::Failed | AgyOutputError::Invalid => "AGY_QUOTA_UNAVAILABLE",
        })?;
    parse_agy_quota(&serde_json::from_slice(&output).map_err(|_| "AGY_QUOTA_UNAVAILABLE")?)
}

#[tauri::command]
pub async fn get_ai_quota(provider: RuntimeProvider) -> Result<AiQuota, String> {
    let windows = match provider {
        RuntimeProvider::Codex => fetch_codex_quota().await?,
        RuntimeProvider::Agy => fetch_agy_quota().await?,
    };
    Ok(AiQuota {
        provider,
        windows,
        observed_at: Utc::now().timestamp(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_quota_uses_real_keyed_windows_and_deduplicates_legacy_view() {
        let result = json!({
            "accountId": "private-account-ignored",
            "ordinaryUsageAllowed": true,
            "rateLimits": {"limitId":"codex","primary":{"usedPercent":42,"windowDurationMins":10080,"resetsAt":1798330902},"secondary":null},
            "rateLimitsByLimitId": {
                "codex": {"limitId":"codex","limitName":null,"primary":{"usedPercent":42,"windowDurationMins":10080,"resetsAt":1798330902},"secondary":null},
                "another": {"limitName":"Additional Meter", "primary":null,"secondary":{"usedPercent":107,"windowDurationMins":300,"resetsAt":null}}
            }
        });
        let windows = parse_codex_quota(&result).unwrap();
        assert_eq!(windows.len(), 2);
        let codex = windows
            .iter()
            .find(|window| window.group == "codex")
            .unwrap();
        assert_eq!(
            serde_json::to_value(codex).unwrap(),
            json!({
                "group":"codex","label":"Primary","remainingPercent":58.0,"windowMinutes":10080,"resetAt":1798330902
            })
        );
        let other = windows
            .iter()
            .find(|window| window.group == "Additional Meter")
            .unwrap();
        assert_eq!(
            serde_json::to_value(other).unwrap(),
            json!({
                "group":"Additional Meter","label":"Secondary","remainingPercent":0.0,"windowMinutes":300
            })
        );
        assert_eq!(
            parse_codex_quota(
                &json!({"rateLimitsByLimitId":null,"rateLimits":result["rateLimits"]})
            )
            .unwrap()
            .len(),
            1
        );
        assert!(
            parse_codex_quota(&json!({"rateLimits": {"primary":null,"secondary":null}}))
                .unwrap()
                .is_empty()
        );
        assert!(parse_codex_quota(&json!({})).is_err());
        assert!(
            parse_codex_quota(&json!({"rateLimits":{"primary":{"usedPercent":"unknown"}}}))
                .is_err()
        );
    }

    #[test]
    fn agy_quota_parses_native_groups_fractions_durations_and_optional_reset() {
        let result = json!({
            "status":"SUCCESS","command":{"name":"usage","data":{"groups":[
                {"name":"Gemini Models","buckets":[
                    {"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.25,"reset_time":"2026-12-28T14:31:03Z"},
                    {"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.98,"reset_time":"2026-12-28T22:31:03+08:00"}
                ]},
                {"name":"Claude and GPT models","buckets":[
                    {"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1},
                    {"name":"Count fixture","window":"unspecified","remaining_count":7,"limit_count":10}
                ]}
            ]}}
        });
        let windows = parse_agy_quota(&result).unwrap();
        assert_eq!(windows.len(), 4);
        assert_eq!(
            serde_json::to_value(&windows[0]).unwrap(),
            json!({
                "group":"Gemini Models","label":"Weekly Limit Remaining","remainingPercent":25.0,"windowMinutes":10080,
                "resetAt":1798468263
            })
        );
        assert_eq!(windows[1].window_minutes, Some(300));
        assert_eq!(windows[1].reset_at, Some(1798468263));
        assert_eq!(windows[2].remaining_percent, Some(100.0));
        assert!(windows[2].reset_at.is_none());
        assert_eq!(
            serde_json::to_value(&windows[3]).unwrap(),
            json!({
                "group":"Claude and GPT models","label":"Count fixture","remainingCount":7,"limitCount":10
            })
        );
        assert!(parse_agy_quota(&json!({"status":"ERROR"})).is_err());
        assert!(parse_agy_quota(
            &json!({"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}})
        )
        .unwrap()
        .is_empty());
        assert!(parse_agy_quota(&json!({"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"bad","buckets":[{"name":"bad","remaining_fraction":-1}]}]}}})).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_quota_uses_json_usage_subcommand_on_manually_selected_binary() {
        let directory = TaskDirectory::create().unwrap();
        let agy = script(directory.path(),"quota-agy", concat!(
            "if [ \"$1\" = --version ]; then printf '1.6.2\\n'; exit 0; fi\n",
            "[ \"$1\" = usage ] && [ \"$2\" = --json ] || exit 1\n",
            "printf '%s' '{\"status\":\"SUCCESS\",\"command\":{\"name\":\"usage\",\"data\":{\"groups\":[]}}}'"
        ));
        let selection = RuntimeSelection::new(RuntimeProvider::Agy, Some(agy), None);
        let runtime = resolve_runtime(&selection, true).unwrap();
        let output = read_agy_output(&runtime.path, &["usage", "--json"], Duration::from_secs(2))
            .await
            .ok()
            .unwrap();
        assert!(parse_agy_quota(&serde_json::from_slice(&output).unwrap())
            .unwrap()
            .is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_quota_reads_only_account_endpoint_from_manually_selected_binary() {
        let directory = TaskDirectory::create().unwrap();
        let codex = script(
            directory.path(),
            "quota-codex",
            r#"
if [ "$1" = --version ]; then printf 'codex-cli 0.180.0-alpha.5\n'; exit 0; fi
[ "$1" = app-server ] || exit 1
while IFS= read -r line; do
    case "$line" in
      *'"method":"initialize"'*) printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}' ;;
      *'"method":"initialized"'*) ;;
      *'"method":"account/rateLimits/read"'*) printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"rateLimits":{"limitId":"manual","primary":{"usedPercent":12,"windowDurationMins":300},"secondary":null}}}' ;;
      *) exit 1 ;;
    esac
done
"#,
        );
        let selection = RuntimeSelection::new(RuntimeProvider::Codex, Some(codex), None);
        let runtime = resolve_runtime(&selection, true).unwrap();
        let mut command = tokio::process::Command::new(runtime.path);
        command.arg("app-server");
        let mut session =
            crate::codex_app_server::spawn_session(command, directory.path(), 64 * 1024).unwrap();
        let windows = timeout(Duration::from_secs(3), read_codex_quota(&mut session))
            .await
            .unwrap()
            .unwrap();
        session.shutdown().await;
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].group, "manual");
        assert_eq!(windows[0].remaining_percent, Some(88.0));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "reads the real signed-in account quotas through both local CLIs"]
    async fn live_dual_quota_reads() {
        for provider in [RuntimeProvider::Codex, RuntimeProvider::Agy] {
            let quota = get_ai_quota(provider).await.unwrap();
            assert!(quota.observed_at > 0);
            println!("{provider:?}: {} quota windows", quota.windows.len());
        }
    }

    #[test]
    fn paths_persist_independently_and_reset_to_auto() {
        let directory = TaskDirectory::create().unwrap();
        let location = directory.path().join("config").join(SETTINGS_FILENAME);
        let codex = directory.path().join("codex");
        let agy = directory.path().join("agy");
        let mut settings = RuntimeSettings::load(location.clone());
        assert_eq!(settings.configured, RuntimePaths::default());
        settings
            .set_path(RuntimeProvider::Codex, Some(codex.clone()))
            .unwrap();
        settings
            .set_path(RuntimeProvider::Agy, Some(agy.clone()))
            .unwrap();
        assert_eq!(settings.generations, [1, 1]);
        let mut reopened = RuntimeSettings::load(location.clone());
        assert_eq!(reopened.configured.codex, Some(codex.clone()));
        assert_eq!(reopened.configured.agy, Some(agy));
        reopened.set_path(RuntimeProvider::Agy, None).unwrap();
        assert_eq!(reopened.generations, [0, 1]);
        assert_eq!(
            read_paths(&location).unwrap(),
            RuntimePaths {
                codex: Some(codex),
                agy: None
            }
        );
        assert_eq!(fs::read_dir(location.parent().unwrap()).unwrap().count(), 2);
        assert!(location.with_file_name("ai-runtimes.lock").is_file());
    }

    #[test]
    fn stale_process_settings_merge_changes_and_refresh_generations() {
        let directory = TaskDirectory::create().unwrap();
        let location = directory.path().join(SETTINGS_FILENAME);
        let codex = directory.path().join("codex");
        let agy = directory.path().join("agy");
        let mut first = RuntimeSettings::load(location.clone());
        let mut second = RuntimeSettings::load(location.clone());
        first
            .set_path(RuntimeProvider::Codex, Some(codex.clone()))
            .unwrap();
        second
            .set_path(RuntimeProvider::Agy, Some(agy.clone()))
            .unwrap();
        assert_eq!(second.generations, [1, 1]);
        first.refresh();
        assert_eq!(first.generations, [1, 1]);
        assert_eq!(first.configured, second.configured);
        assert_eq!(first.configured.codex, Some(codex));
        assert_eq!(first.configured.agy, Some(agy.clone()));
        first.set_path(RuntimeProvider::Codex, None).unwrap();
        second.refresh();
        assert_eq!(second.generations, [2, 1]);
        assert_eq!(second.configured, read_paths(&location).unwrap());
        assert_eq!(second.configured.codex, None);
        assert_eq!(second.configured.agy, Some(agy));
    }

    #[test]
    fn failed_persistence_preserves_previous_selection_and_generation() {
        let directory = TaskDirectory::create().unwrap();
        let location = directory.path().join(SETTINGS_FILENAME);
        let codex = directory.path().join("codex");
        let mut settings = RuntimeSettings::load(location.clone());
        settings
            .set_path(RuntimeProvider::Codex, Some(codex.clone()))
            .unwrap();
        settings.path = Some(location.join(SETTINGS_FILENAME));
        assert_eq!(
            settings.set_path(RuntimeProvider::Codex, None),
            Err("AI_RUNTIME_CONFIG_ERROR".to_string())
        );
        assert_eq!(settings.configured.codex, Some(codex.clone()));
        assert_eq!(settings.generations, [1, 0]);
        assert_eq!(read_paths(&location).unwrap().codex, Some(codex));
    }

    #[test]
    fn environment_selection_takes_precedence_and_preserves_saved_manual_path() {
        let directory = TaskDirectory::create().unwrap();
        let manual = directory.path().join("manual");
        let environment = directory.path().join("environment");
        let selection = RuntimeSelection::new(
            RuntimeProvider::Agy,
            Some(manual.clone()),
            Some(environment),
        );
        let status = serde_json::to_value(runtime_status(selection)).unwrap();
        assert_eq!(
            status,
            json!({
                "provider": "agy",
                "mode": "environment",
                "configuredPath": manual,
                "available": false,
                "error": "AGY_PATH_INVALID",
            })
        );

        let selection = RuntimeSelection::new(RuntimeProvider::Codex, Some(manual.clone()), None);
        let status = serde_json::to_value(runtime_status(selection)).unwrap();
        assert_eq!(
            status,
            json!({
                "provider": "codex",
                "mode": "manual",
                "configuredPath": manual,
                "available": false,
                "error": "CODEX_PATH_INVALID",
            })
        );
        let selection = RuntimeSelection::new(RuntimeProvider::Agy, None, None);
        assert_eq!(selection.mode, RuntimeMode::Auto);
        assert!(selection.explicit_path.is_none());
    }

    #[test]
    fn manual_path_requires_an_absolute_location_or_home_prefix() {
        let directory = TaskDirectory::create().unwrap();
        let path = directory.path().join("cli");
        assert_eq!(
            manual_path(Some(path.to_string_lossy().into_owned())).unwrap(),
            Some(path)
        );
        assert_eq!(manual_path(None).unwrap(), None);
        assert!(manual_path(Some("agy".to_string())).is_err());
        if let Some(home) = std::env::home_dir() {
            assert_eq!(
                manual_path(Some("~/.local/bin/agy".to_string())).unwrap(),
                Some(home.join(".local/bin/agy"))
            );
        }
    }

    #[test]
    fn catalog_keeps_actual_effective_ids_and_display_names() {
        let models = parse_agy_models(concat!(
            "Fetching available models...\n",
            "gemini-4-neon-high\tGemini Neon (High)\n",
            "gemini-4-neon-xhigh\tGemini Neon (XHigh)\n",
            "gemini-pro-orchestrator-neon\tOrchestrator (Neon)\n",
            "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\n",
            "gemini-4-neon-high\tGemini Neon (High)\n",
        ))
        .unwrap();
        assert_eq!(models.len(), 4);
        assert_eq!(
            serde_json::to_value(&models[0]).unwrap(),
            json!({
                "model": "gemini-4-neon-high",
                "displayName": "Gemini Neon (High)",
                "description": "",
                "isDefault": false,
                "supportedReasoningEfforts": [],
            })
        );
        assert_eq!(models[1].model, "gemini-4-neon-xhigh");
        assert_eq!(models[2].display_name, "Orchestrator (Neon)");
        assert_eq!(models[3].display_name, "Claude Opus 5.5 (Medium)");
        assert!(parse_agy_models("Fetching available models...\n").is_err());
        assert!(parse_agy_models("bad model\tname\n").is_err());
        assert!(parse_agy_models("model\t\n").is_err());
    }

    #[cfg(unix)]
    fn script(directory: &Path, filename: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = directory.join(filename);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn manual_paths_check_provider_versions_but_environment_wrappers_remain_usable() {
        let directory = TaskDirectory::create().unwrap();
        let agy = script(directory.path(), "new-agy", "printf '1.6.2\\n'");
        let codex = script(
            directory.path(),
            "new-codex",
            "printf 'codex-cli 0.180.0-alpha.5\\n'",
        );
        let agy_selection = RuntimeSelection::new(RuntimeProvider::Agy, Some(agy.clone()), None);
        let agy_status = runtime_status(agy_selection);
        assert_eq!(agy_status.version.as_deref(), Some("1.6.2"));
        assert_eq!(
            agy_status.resolved_path,
            Some(agy.to_string_lossy().into_owned())
        );
        let codex_selection =
            RuntimeSelection::new(RuntimeProvider::Codex, Some(codex.clone()), None);
        assert_eq!(
            runtime_status(codex_selection).version.as_deref(),
            Some("0.180.0-alpha.5")
        );
        let wrong_provider = RuntimeSelection::new(RuntimeProvider::Agy, Some(codex), None);
        assert_eq!(
            runtime_status(wrong_provider).error.as_deref(),
            Some("AGY_PATH_INVALID")
        );

        let wrapper = script(directory.path(), "fixture", "exit 0");
        let environment_override = RuntimeSelection::new(RuntimeProvider::Agy, None, Some(wrapper));
        let status = runtime_status(environment_override);
        assert!(status.available);
        assert!(status.version.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn discovers_executable_aliases_and_chooses_newest_version_before_path_order() {
        use std::os::unix::fs::symlink;
        let directory = TaskDirectory::create().unwrap();
        let path_first = script(directory.path(), "first", "exit 0");
        let path_second = script(directory.path(), "second", "exit 0");
        let alias = directory.path().join("alias");
        symlink(&path_first, &alias).unwrap();
        let candidates =
            collect_agy_candidates(vec![alias, path_second.clone(), path_first.clone()]);
        assert_eq!(candidates.len(), 2);
        let versions = |a: &str, b: &str| {
            vec![
                (
                    0,
                    a.to_string(),
                    parse_provider_version(RuntimeProvider::Agy, a).unwrap().1,
                ),
                (
                    1,
                    b.to_string(),
                    parse_provider_version(RuntimeProvider::Agy, b).unwrap().1,
                ),
            ]
        };
        assert_eq!(
            newest_agy(&candidates, versions("1.5.13", "1.6.2"))
                .unwrap()
                .path,
            path_second
        );
        assert_eq!(
            newest_agy(&candidates, versions("1.6.2-alpha.5", "1.6.2-alpha.10"))
                .unwrap()
                .path,
            path_second
        );
        assert_eq!(
            newest_agy(&candidates, versions("1.6.2", "1.6.2-alpha.10"))
                .unwrap()
                .path,
            path_first
        );
        assert_eq!(
            newest_agy(&candidates, versions("1.6.2", "1.6.2"))
                .unwrap()
                .path,
            path_first
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fetches_model_catalog_through_the_selected_executable() {
        let directory = TaskDirectory::create().unwrap();
        let agy = script(
            directory.path(),
            "fixture-agy",
            concat!(
                "[ \"$1\" = models ] || exit 1\n",
                "printf 'gemini-4-neon-low\\tGemini Neon (Low)\\n'",
            ),
        );
        let models = fetch_agy_models(&agy).await.unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].model, "gemini-4-neon-low");
        let failed = script(directory.path(), "failed-agy", "exit 1");
        assert_eq!(
            fetch_agy_models(&failed).await.unwrap_err(),
            "AGY_MODEL_LIST_FAILED"
        );
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "uses the real signed AGY CLI and the user's authenticated model catalog"]
    async fn live_signed_agy_catalog() {
        let runtime = discover_agy().expect("no verified AGY CLI");
        let models = fetch_agy_models(&runtime.path).await.unwrap();
        assert!(!models.is_empty());
        println!(
            "Selected {} ({}); {} models",
            runtime.path.display(),
            runtime.version.unwrap_or_default(),
            models.len()
        );
    }
}
