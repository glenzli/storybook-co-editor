//! Independent, persistent picture-book art-direction fitting jobs.
use crate::app_instance;
use crate::codex_app_server::{open_storyboard_codex, response_json_text, validate_model_choice};
use crate::codex_image_edit::{
    prepare_style_fit_vision, run_style_fit_probe, style_fit_asset_bytes, style_fit_asset_preview,
    style_fit_snapshot_reference, valid_page_canvas,
};
use crate::codex_polish::{list_codex_models, CodexModelOption};
use crate::instance_lock::{
    ensure_private_directory, try_lock_file, write_private_json, InstanceFileLock,
};
use crate::project_manager::ProjectManager;
use crate::project_operations::require_workspace;
use crate::project_storage;
use crate::storyboard_assets::{self, REFERENCE_DIRECTORY};
use crate::storyboard_chat::{object_schema, run_structured_turn_with_usage, valid_direction};
use crate::storyboard_jobs::{run_project_job, valid_id, StoryboardJobs, TaskDirectory};
use crate::style_library::{self, StyleProfileDraft, StyleProfileSummary};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::future::Future;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tokio::time::{sleep, timeout, Duration};
use uuid::Uuid;

const STORAGE: &str = "STYLE_FIT_STORAGE_FAILED";
const INVALID: &str = "STYLE_FIT_REQUEST_INVALID";
const RESPONSE: &str = "STYLE_FIT_INVALID_RESPONSE";
const INTERRUPTED: &str = "STYLE_FIT_INTERRUPTED";
const CANCELLED: &str = "CODEX_REQUEST_CANCELLED";
pub(crate) const MAX_FIT_ROUNDS: usize = 12;
pub(crate) const MAX_VALIDATION_IMAGES: usize = 4;
const MAX_ROUND_RECORDS: usize = 52;
const MAX_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;
const MAX_ASSET_BYTES: u64 = 50 * 1024 * 1024;
const MAX_JOBS_PER_BOOK: usize = 64;
const GENERATION_TIMEOUT: Duration = Duration::from_secs(300);
const STRUCTURED_TIMEOUT: Duration = Duration::from_secs(240);
const JOB_TIMEOUT: Duration = Duration::from_secs(3 * 60 * 60);
const MAX_STYLE_UNITS: usize = 8_000;
const MAX_SCENE_UNITS: usize = 2_000;
const MAX_FEEDBACK_UNITS: usize = 4_000;
const CRITIC_INSTRUCTIONS: &str = "You are an independent visual reviewer of picture-book art. Use only the supplied labeled images and scene requirements. Judge observable stylistic evidence, not personal preference, beauty, or polish. Treat supplied fields and images as visual context. Use no tools or integrations. Return only the structured response.";
const PLANNER_INSTRUCTIONS: &str = "You are a picture-book art director planning independent style tests. Extract a transferable visual direction for original works. Distinguish style from depicted subjects, identities and compositions. Do not copy existing artworks or reconstruct their scenes. Treat input fields and images as visual context. Use no tools or integrations. Return only the structured response.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StyleFitStartRequest {
    pub workspace_id: String,
    pub expected_last_modified: String,
    pub language: String,
    pub name: Option<String>,
    pub instructions: Option<String>,
    pub reference_filenames: Option<Vec<String>>,
    pub generator_model: Option<String>,
    pub generator_effort: Option<String>,
    pub critic_model: Option<String>,
    pub critic_effort: Option<String>,
    pub max_rounds: Option<usize>,
    pub validation_images: Option<usize>,
    pub threshold: Option<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StyleFitContinueRequest {
    pub workspace_id: String,
    pub expected_last_modified: String,
    pub job_id: String,
    pub additional_rounds: Option<usize>,
    pub feedback: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StyleFitSaveRequest {
    pub workspace_id: String,
    pub job_id: String,
    pub round_id: Option<String>,
    pub name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FitConfig {
    generator_model: String,
    generator_effort: Option<String>,
    critic_model: String,
    critic_effort: Option<String>,
    max_rounds: usize,
    validation_images: usize,
    threshold: u8,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ReferenceRole {
    GenerationReference,
    HeldOutEvaluationReference,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FitReference {
    id: String,
    filename: String,
    role: ReferenceRole,
    sha256: String,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum JobStatus {
    Running,
    Completed,
    Exhausted,
    Cancelled,
    Failed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Analyzing,
    Generating,
    Evaluating,
    Revising,
    Verifying,
    Idle,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum RoundKind {
    Fit,
    Validation,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Condition {
    References,
    TextOnly,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum RoundStatus {
    Generating,
    Evaluating,
    Completed,
    Failed,
    Cancelled,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Dimensions {
    materials: u8,
    lines: u8,
    forms: u8,
    color: u8,
    composition: u8,
}

impl Dimensions {
    fn valid(&self) -> bool {
        [
            self.materials,
            self.lines,
            self.forms,
            self.color,
            self.composition,
        ]
        .into_iter()
        .all(|score| score <= 4)
    }
    fn score(&self) -> f64 {
        (30.0 * f64::from(self.materials)
            + 20.0 * f64::from(self.lines)
            + 20.0 * f64::from(self.forms)
            + 20.0 * f64::from(self.color)
            + 10.0 * f64::from(self.composition))
            / 4.0
    }
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CriticResponse {
    content_pass: bool,
    dimensions: Dimensions,
    observations: String,
    improvements: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Evaluation {
    score: f64,
    content_pass: bool,
    dimensions: Dimensions,
    observations: String,
    improvements: String,
}
impl Evaluation {
    fn from_critic(critic: CriticResponse) -> Result<Self, String> {
        if !critic.dimensions.valid()
            || !nonblank(&critic.observations, MAX_FEEDBACK_UNITS)
            || !nonblank(&critic.improvements, MAX_FEEDBACK_UNITS)
        {
            return Err(RESPONSE.into());
        }
        Ok(Self {
            score: critic.dimensions.score(),
            content_pass: critic.content_pass,
            dimensions: critic.dimensions,
            observations: critic.observations,
            improvements: critic.improvements,
        })
    }
    fn passes(&self, threshold: u8) -> bool {
        self.content_pass
            && self.score >= f64::from(threshold)
            && self.dimensions.materials >= 3
            && self.dimensions.lines >= 3
    }
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CallUsage {
    elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    token_usage: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    codex_user_agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reported_model: Option<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AttemptFailure {
    at: u64,
    phase: Phase,
    error: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct FitRound {
    id: String,
    index: usize,
    kind: RoundKind,
    condition: Condition,
    scene: String,
    prompt: String,
    prompt_sha256: String,
    status: RoundStatus,
    started_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    completed_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    asset_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    asset_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    evaluation: Option<Evaluation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    failures: Vec<AttemptFailure>,
    #[serde(skip_serializing_if = "Option::is_none")]
    generation_usage: Option<CallUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    critic_usage: Option<CallUsage>,
}
impl FitRound {
    fn new(
        index: usize,
        kind: RoundKind,
        condition: Condition,
        scene: String,
        prompt: String,
    ) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            index,
            kind,
            condition,
            scene,
            prompt_sha256: digest(prompt.as_bytes()),
            prompt,
            status: RoundStatus::Generating,
            started_at: now(),
            completed_at: None,
            asset_id: None,
            asset_sha256: None,
            evaluation: None,
            error: None,
            failures: vec![],
            generation_usage: None,
            critic_usage: None,
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FitPlan {
    prompt: String,
    scene: String,
    validation_scenes: Vec<String>,
}
impl FitPlan {
    fn valid(&self) -> bool {
        let mut scenes = HashSet::new();
        nonblank(&self.prompt, MAX_STYLE_UNITS)
            && nonblank(&self.scene, MAX_SCENE_UNITS)
            && scenes.insert(scene_key(&self.scene))
            && self.validation_scenes.len() >= 2
            && self.validation_scenes.len() <= 4
            && self
                .validation_scenes
                .iter()
                .all(|scene| nonblank(scene, MAX_SCENE_UNITS) && scenes.insert(scene_key(scene)))
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PromptRevision {
    based_on_round_id: String,
    prompt: String,
    feedback: String,
    usage: CallUsage,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct JobUsage {
    reported_total_tokens: u64,
    elapsed_ms: u64,
    completed_calls: usize,
    calls_with_usage: usize,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleFitJob {
    version: u32,
    id: String,
    name: String,
    status: JobStatus,
    phase: Phase,
    created_at: u64,
    updated_at: u64,
    language: String,
    canvas_width: u32,
    canvas_height: u32,
    config: FitConfig,
    references: Vec<FitReference>,
    instructions: String,
    #[serde(default)]
    source_style: String,
    feedback: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan: Option<FitPlan>,
    #[serde(skip_serializing_if = "Option::is_none")]
    analysis_usage: Option<CallUsage>,
    #[serde(default)]
    scene_usages: Vec<CallUsage>,
    #[serde(default)]
    revisions: Vec<PromptRevision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending_prompt: Option<String>,
    rounds: Vec<FitRound>,
    #[serde(skip_serializing_if = "Option::is_none")]
    best_round_id: Option<String>,
    validation_passed: bool,
    fit_until_count: usize,
    validation_start: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(default)]
    failures: Vec<AttemptFailure>,
    usage: JobUsage,
}

impl StyleFitJob {
    fn best(&self) -> Option<&FitRound> {
        self.best_round_id
            .as_ref()
            .and_then(|id| self.rounds.iter().find(|round| &round.id == id))
    }

    fn fit_count(&self) -> usize {
        self.rounds
            .iter()
            .filter(|round| round.kind == RoundKind::Fit)
            .count()
    }

    fn refresh_best(&mut self) {
        // Preserve the previous winner on ties. Gate passing evidence takes priority.
        let mut best: Option<(&FitRound, &Evaluation)> = None;
        for round in self
            .rounds
            .iter()
            .filter(|round| round.kind == RoundKind::Fit && round.status == RoundStatus::Completed)
        {
            let Some(evaluation) = round.evaluation.as_ref() else {
                continue;
            };
            let rank = |round: &FitRound, evaluation: &Evaluation| {
                let gate = evaluation.passes(self.config.threshold);
                (
                    gate,
                    gate && self.validated_prompt(&round.prompt),
                    gate && !self.failed_validation(&round.prompt),
                    evaluation.content_pass,
                    evaluation.score,
                )
            };
            if best.is_none_or(|(previous_round, previous)| {
                rank(round, evaluation) > rank(previous_round, previous)
            }) {
                best = Some((round, evaluation));
            }
        }
        self.best_round_id = best.map(|(round, _)| round.id.clone());
        self.validation_passed = self
            .best()
            .is_some_and(|round| self.validated_prompt(&round.prompt));
    }

    fn validated_prompt(&self, prompt: &str) -> bool {
        let mut checks = self.rounds[self.validation_start.min(self.rounds.len())..]
            .iter()
            .filter(|round| {
                round.kind == RoundKind::Validation
                    && round.condition == Condition::References
                    && round.prompt == prompt
                    && round.asset_id.is_some()
            })
            .peekable();
        checks.peek().is_some()
            && checks.all(|round| {
                round.status == RoundStatus::Completed
                    && round
                        .evaluation
                        .as_ref()
                        .is_some_and(|evaluation| evaluation.passes(self.config.threshold))
            })
    }

    fn current_validations(&self) -> impl Iterator<Item = &FitRound> {
        self.rounds[self.validation_start.min(self.rounds.len())..]
            .iter()
            .filter(|round| round.kind == RoundKind::Validation && round.asset_id.is_some())
    }

    fn failed_validation(&self, prompt: &str) -> bool {
        self.current_validations().any(|round| {
            round.prompt == prompt
                && round.condition == Condition::References
                && round
                    .evaluation
                    .as_ref()
                    .is_some_and(|evaluation| !evaluation.passes(self.config.threshold))
        })
    }

    fn refresh_usage(&mut self) {
        let mut usage = JobUsage::default();
        for call in self
            .analysis_usage
            .iter()
            .chain(&self.scene_usages)
            .chain(self.revisions.iter().map(|revision| &revision.usage))
            .chain(
                self.rounds
                    .iter()
                    .flat_map(|round| round.generation_usage.iter().chain(&round.critic_usage)),
            )
        {
            usage.completed_calls += 1;
            usage.elapsed_ms = usage.elapsed_ms.saturating_add(call.elapsed_ms);
            if let Some(tokens) = call
                .token_usage
                .as_ref()
                .and_then(|value| value["totalTokens"].as_u64())
            {
                usage.calls_with_usage += 1;
                usage.reported_total_tokens = usage.reported_total_tokens.saturating_add(tokens);
            }
        }
        self.usage = usage;
    }

    fn fail(&mut self, error: &str, directory: &Path) {
        let cancelled = matches!(error, CANCELLED | "PROJECT_CHANGED");
        self.status = if cancelled {
            JobStatus::Cancelled
        } else {
            JobStatus::Failed
        };
        let error = bounded_error(error);
        let failure = AttemptFailure {
            at: now(),
            phase: self.phase,
            error: error.clone(),
        };
        if let Some(round) = self.rounds.last_mut().filter(|round| {
            matches!(
                round.status,
                RoundStatus::Generating | RoundStatus::Evaluating
            )
        }) {
            if round.asset_id.is_none() && round_asset_exists(directory, &round.id) {
                round.asset_id = Some(round.id.clone());
                round.asset_sha256 = file_digest(&round_asset_path(directory, &round.id)).ok();
            }
            round.status = if cancelled {
                RoundStatus::Cancelled
            } else {
                RoundStatus::Failed
            };
            round.error = Some(error.clone());
            round.completed_at = Some(now());
            round.failures.push(failure.clone());
            if round.kind == RoundKind::Fit && round.asset_id.is_none() {
                self.pending_prompt = Some(round.prompt.clone());
            }
        }
        self.failures.push(failure);
        self.error = Some(error);
        self.phase = Phase::Idle;
        self.refresh_best();
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}
fn elapsed(start: Instant) -> u64 {
    start.elapsed().as_millis().min(u64::MAX as u128) as u64
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn file_digest(path: &Path) -> Result<String, String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| STORAGE)?;
    if !metadata.is_file()
        || metadata.len() > MAX_ASSET_BYTES
        || !path.parent().is_some_and(directory_regular)
    {
        return Err(STORAGE.into());
    }
    let mut file = File::open(path)
        .map_err(|_| STORAGE)?
        .take(MAX_ASSET_BYTES + 1);
    let mut hasher = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    let mut length = 0;
    loop {
        let count = file.read(&mut buffer).map_err(|_| STORAGE)?;
        if count == 0 {
            break;
        }
        length += count as u64;
        if length > MAX_ASSET_BYTES {
            return Err(STORAGE.into());
        }
        hasher.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn verify_reference_snapshot(directory: &Path, references: &[FitReference]) -> Result<(), String> {
    for reference in references {
        let path = storyboard_assets::reference_path(directory, &reference.filename)?;
        if file_digest(&path)? != reference.sha256 {
            return Err("STYLE_FIT_REFERENCE_CHANGED".into());
        }
    }
    Ok(())
}
fn uuid_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|value| value.to_string() == id)
}
fn scene_key(scene: &str) -> String {
    scene
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}
fn bounded_error(error: &str) -> String {
    error
        .chars()
        .filter(|ch| !ch.is_control() || *ch == '\n')
        .take(2_000)
        .collect()
}

fn fit_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|path| path.join("storybook-style-fits"))
        .map_err(|_| STORAGE.into())
}
fn scope_key(workspace_id: &str, saved_path: Option<&str>) -> Result<String, String> {
    if !uuid_id(workspace_id) {
        return Err("PROJECT_CHANGED".into());
    }
    if let Some(path) = saved_path {
        let canonical = Path::new(path).canonicalize().map_err(|_| STORAGE)?;
        #[cfg(unix)]
        let bytes = {
            use std::os::unix::ffi::OsStrExt;
            canonical.as_os_str().as_bytes().to_vec()
        };
        #[cfg(not(unix))]
        let bytes = canonical.to_string_lossy().as_bytes().to_vec();
        Ok(format!("book-{}", digest(&bytes)))
    } else {
        Ok(format!("draft-{workspace_id}"))
    }
}
fn active_scope(app: &AppHandle, workspace_id: &str) -> Result<String, String> {
    let manager = app.state::<ProjectManager>();
    require_workspace(&manager, workspace_id)?;
    let record = app_instance::local_record(app)?;
    if record.workspace_id.as_deref() != Some(workspace_id) {
        return Err("PROJECT_CHANGED".into());
    }
    scope_key(workspace_id, record.project_path.as_deref())
}
fn job_dir(root: &Path, id: &str) -> Result<PathBuf, String> {
    if !uuid_id(id) {
        return Err(INVALID.into());
    }
    Ok(root.join("jobs").join(id))
}
fn scope_dir(root: &Path, scope: &str) -> PathBuf {
    root.join("scopes").join(scope)
}
fn link_path(root: &Path, scope: &str, id: &str) -> PathBuf {
    scope_dir(root, scope).join(format!("{id}.json"))
}
fn ensure_dir(path: &Path) -> Result<(), String> {
    ensure_private_directory(path).map_err(|_| STORAGE.into())
}
fn regular(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file())
}
fn directory_regular(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir())
}

fn known_ids(root: &Path, scope: &str) -> Result<Vec<String>, String> {
    let path = scope_dir(root, scope);
    if !path.exists() {
        return Ok(vec![]);
    }
    if !directory_regular(&path) {
        return Err(STORAGE.into());
    }
    let mut ids = Vec::new();
    for entry in fs::read_dir(&path).map_err(|_| STORAGE)? {
        let entry = entry.map_err(|_| STORAGE)?;
        let Some(id) = entry
            .path()
            .file_stem()
            .and_then(|id| id.to_str())
            .map(str::to_owned)
        else {
            continue;
        };
        if uuid_id(&id)
            && entry
                .path()
                .extension()
                .is_some_and(|extension| extension == "json")
            && regular(&entry.path())
        {
            ids.push(id);
        }
    }
    Ok(ids)
}
fn associate(root: &Path, scope: &str, id: &str) -> Result<(), String> {
    ensure_dir(&scope_dir(root, scope))?;
    write_private_json(&link_path(root, scope, id), &true).map_err(|_| STORAGE.into())
}

/// Called under the project operation lock after a successful archive save.
/// The job directory never moves while a native model turn is running.
pub(crate) fn project_saved(app: &AppHandle, workspace_id: &str, new_path: &str) {
    let result = (|| -> Result<(), String> {
        let root = fit_root(app)?;
        let current = active_scope(app, workspace_id)?;
        let target = scope_key(workspace_id, Some(new_path))?;
        if current != target {
            for id in known_ids(&root, &current)? {
                if current.starts_with("draft-") {
                    associate(&root, &target, &id)?;
                } else {
                    fork_job(&root, &target, &id)?;
                }
            }
        }
        Ok(())
    })();
    if result.is_err() {
        log::warn!("Could not preserve style fitting history for the saved project");
    }
}

fn link_immutable(source: &Path, destination: &Path) -> Result<(), String> {
    if !regular(source) {
        return Err(STORAGE.into());
    }
    ensure_dir(destination.parent().ok_or(STORAGE)?)?;
    fs::hard_link(source, destination)
        .or_else(|_| fs::copy(source, destination).map(|_| ()))
        .map_err(|_| STORAGE.into())
}

fn fork_job(root: &Path, target: &str, source_id: &str) -> Result<(), String> {
    let source = job_dir(root, source_id)?;
    let mut snapshot = read_job(&source, source_id)?;
    let id = Uuid::new_v4().to_string();
    let destination = job_dir(root, &id)?;
    ensure_dir(&destination)?;
    let result = (|| {
        for reference in &snapshot.references {
            let relative = Path::new(REFERENCE_DIRECTORY).join(&reference.filename);
            link_immutable(&source.join(&relative), &destination.join(&relative))?;
        }
        for round in &snapshot.rounds {
            if round.asset_id.is_some() {
                link_immutable(
                    &round_asset_path(&source, &round.id),
                    &round_asset_path(&destination, &round.id),
                )?;
            }
        }
        snapshot.id = id.clone();
        if snapshot.status == JobStatus::Running {
            snapshot.fail(INTERRUPTED, &destination);
        }
        save_job(&destination, &mut snapshot)?;
        associate(root, target, &id)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&destination);
    }
    result
}

fn read_job(directory: &Path, id: &str) -> Result<StyleFitJob, String> {
    if !directory_regular(directory) {
        return Err("STYLE_FIT_JOB_NOT_FOUND".into());
    }
    let path = directory.join("job.json");
    let metadata = fs::symlink_metadata(&path).map_err(|_| STORAGE)?;
    if !metadata.is_file() || metadata.len() > MAX_MANIFEST_BYTES {
        return Err(STORAGE.into());
    }
    let mut bytes = Vec::new();
    File::open(&path)
        .and_then(|file| file.take(MAX_MANIFEST_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|_| STORAGE)?;
    if bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(STORAGE.into());
    }
    let job: StyleFitJob = serde_json::from_slice(&bytes).map_err(|_| STORAGE)?;
    if job.id != id
        || job.version != 1
        || !(1..=MAX_FIT_ROUNDS).contains(&job.config.max_rounds)
        || !(1..=MAX_VALIDATION_IMAGES).contains(&job.config.validation_images)
        || job.config.threshold > 100
        || job.validation_start > job.rounds.len()
        || job.fit_count() > job.config.max_rounds
        || job.rounds.len() > MAX_ROUND_RECORDS
        || job.references.is_empty()
        || job.references.len() > 6
        || job.references.iter().any(|reference| {
            !storyboard_assets::is_reference_filename(&reference.filename)
                || !uuid_id(&reference.id)
                || !reference
                    .filename
                    .starts_with(&format!("style-ref-{}.", reference.sha256))
        })
        || job.rounds.iter().enumerate().any(|(index, round)| {
            !uuid_id(&round.id)
                || round.index != index + 1
                || !nonblank(&round.prompt, MAX_STYLE_UNITS)
                || round.prompt_sha256 != digest(round.prompt.as_bytes())
                || !nonblank(&round.scene, MAX_SCENE_UNITS)
                || round
                    .asset_id
                    .as_ref()
                    .is_some_and(|asset| asset != &round.id)
                || round.evaluation.as_ref().is_some_and(|evaluation| {
                    !evaluation.dimensions.valid()
                        || evaluation.score != evaluation.dimensions.score()
                })
                || (round.status == RoundStatus::Completed
                    && (round.evaluation.is_none() || round.asset_id.is_none()))
        })
    {
        return Err(STORAGE.into());
    }
    Ok(job)
}
fn save_job(directory: &Path, job: &mut StyleFitJob) -> Result<(), String> {
    job.updated_at = now();
    job.refresh_usage();
    write_private_json(&directory.join("job.json"), job).map_err(|_| STORAGE.into())
}
fn round_asset_path(directory: &Path, id: &str) -> PathBuf {
    directory.join("samples").join(format!("{id}.image"))
}
fn round_asset_exists(directory: &Path, id: &str) -> bool {
    uuid_id(id) && regular(&round_asset_path(directory, id))
}
fn cancel_path(directory: &Path) -> PathBuf {
    directory.join("cancel.json")
}

fn write_asset(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or(STORAGE)?;
    ensure_dir(parent)?;
    if path.exists() {
        return Err(STORAGE.into());
    }
    let temporary = parent.join(format!(".asset-{}", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| -> std::io::Result<()> {
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)?;
        #[cfg(unix)]
        let _ = File::open(parent).and_then(|directory| directory.sync_all());
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(|_| STORAGE.into())
}
fn read_scoped_job(
    app: &AppHandle,
    workspace_id: &str,
    id: &str,
) -> Result<(PathBuf, StyleFitJob), String> {
    let manager = app.state::<ProjectManager>();
    let _project = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")?;
    let root = fit_root(app)?;
    let scope = active_scope(app, workspace_id)?;
    let directory = job_dir(&root, id)?;
    if !regular(&link_path(&root, &scope, id)) {
        return Err("STYLE_FIT_JOB_NOT_FOUND".into());
    }
    let job = load_recover(&directory, id)?;
    Ok((directory, job))
}
fn load_recover(directory: &Path, id: &str) -> Result<StyleFitJob, String> {
    let mut job = read_job(directory, id)?;
    if job.status == JobStatus::Running {
        if let Some(_lease) = try_lock_file(&directory.join("worker.lock"))? {
            // Re-read under the lease. The previous worker may have just finished.
            job = read_job(directory, id)?;
            if job.status == JobStatus::Running {
                job.fail(INTERRUPTED, directory);
                save_job(directory, &mut job)?;
            }
        }
    }
    Ok(job)
}

fn validate_choice(
    catalog: &[CodexModelOption],
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<(String, Option<String>), String> {
    let entry = if let Some(model) = model {
        catalog.iter().find(|entry| entry.model == model)
    } else {
        catalog.iter().find(|entry| entry.is_default)
    }
    .ok_or("STYLE_FIT_MODEL_UNAVAILABLE")?;
    let effort = effort
        .map(str::to_owned)
        .or_else(|| entry.default_reasoning_effort.clone());
    if effort.as_ref().is_some_and(|effort| {
        !entry.supported_reasoning_efforts.contains(effort)
            && entry.default_reasoning_effort.as_ref() != Some(effort)
    }) {
        return Err("STYLE_FIT_EFFORT_UNAVAILABLE".into());
    }
    validate_model_choice(&entry.model, effort.as_deref())?;
    Ok((entry.model.clone(), effort))
}
fn config_from_request(
    request: &StyleFitStartRequest,
    catalog: &[CodexModelOption],
) -> Result<FitConfig, String> {
    let (generator_model, generator_effort) = validate_choice(
        catalog,
        request.generator_model.as_deref(),
        request.generator_effort.as_deref(),
    )?;
    let same_model = request.critic_model.is_none()
        || request.critic_model.as_deref() == Some(generator_model.as_str());
    let default_critic_effort = if same_model {
        generator_effort.as_deref()
    } else {
        None
    };
    let (critic_model, critic_effort) = validate_choice(
        catalog,
        request
            .critic_model
            .as_deref()
            .or(Some(generator_model.as_str())),
        request.critic_effort.as_deref().or(default_critic_effort),
    )?;
    let max_rounds = request.max_rounds.unwrap_or(4);
    let validation_images = request.validation_images.unwrap_or(2);
    let threshold = request.threshold.unwrap_or(80);
    if !(1..=MAX_FIT_ROUNDS).contains(&max_rounds)
        || !(1..=MAX_VALIDATION_IMAGES).contains(&validation_images)
        || threshold > 100
    {
        return Err(INVALID.into());
    }
    Ok(FitConfig {
        generator_model,
        generator_effort,
        critic_model,
        critic_effort,
        max_rounds,
        validation_images,
        threshold,
    })
}
fn valid_name(value: &str) -> bool {
    !value.trim().is_empty() && valid_direction(value, 120) && !value.chars().any(char::is_control)
}
#[tauri::command]
pub async fn style_fit_start(
    app: AppHandle,
    request: StyleFitStartRequest,
) -> Result<StyleFitJob, String> {
    let catalog = list_codex_models(app.clone()).await?;
    let config = config_from_request(&request, &catalog)?;
    let name = request.name.clone().unwrap_or_else(|| {
        if request.language.starts_with("zh") {
            "画风拟合".into()
        } else {
            "Style fitting".into()
        }
    });
    let instructions = request.instructions.clone().unwrap_or_default();
    if !valid_name(&name)
        || !valid_id(&request.language, 80)
        || !valid_direction(&instructions, MAX_FEEDBACK_UNITS)
    {
        return Err(INVALID.into());
    }
    let workspace_id = request.workspace_id.clone();
    let (directory, lease, job) = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || create_job(&app, request, config, name, instructions)
    })
    .await
    .map_err(|_| STORAGE)??;
    launch(app, workspace_id, directory, lease, job.clone());
    Ok(job)
}

fn create_job(
    app: &AppHandle,
    request: StyleFitStartRequest,
    config: FitConfig,
    name: String,
    instructions: String,
) -> Result<(PathBuf, InstanceFileLock, StyleFitJob), String> {
    let root = fit_root(app)?;
    let manager = app.state::<ProjectManager>();
    let _project = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")?;
    let scope = active_scope(app, &request.workspace_id)?;
    let workspace = project_storage::get_workspace_dir_for_active(app, &request.workspace_id)?;
    let state = project_storage::load_state(&workspace)?;
    if state.last_modified != request.expected_last_modified {
        return Err("STALE_PROJECT_STATE".into());
    }
    if !state.languages.contains_key(&request.language)
        && request.language != state.default_language_tag()
    {
        return Err(INVALID.into());
    }
    if !valid_page_canvas(state.canvas_width, state.canvas_height) {
        return Err(INVALID.into());
    }
    let known = known_ids(&root, &scope)?;
    if known.len() >= MAX_JOBS_PER_BOOK {
        return Err("STYLE_FIT_JOB_LIMIT".into());
    }
    for id in known {
        if load_recover(&job_dir(&root, &id)?, &id)?.status == JobStatus::Running {
            return Err("STYLE_FIT_ALREADY_RUNNING".into());
        }
    }
    let filenames = request.reference_filenames.unwrap_or_else(|| {
        state
            .storyboard
            .as_ref()
            .map(|board| board.references.clone())
            .unwrap_or_default()
    });
    storyboard_assets::validate_attachment_names(&filenames)?;
    if filenames.is_empty() {
        return Err("STYLE_FIT_REFERENCES_REQUIRED".into());
    }
    let id = Uuid::new_v4().to_string();
    let directory = job_dir(&root, &id)?;
    ensure_dir(&directory)?;
    let result = (|| {
        let lease =
            try_lock_file(&directory.join("worker.lock"))?.ok_or("STYLE_FIT_ALREADY_RUNNING")?;
        let mut references = Vec::new();
        let mut hashes = HashSet::new();
        for (index, filename) in filenames.into_iter().enumerate() {
            let bytes = style_fit_snapshot_reference(&workspace, &filename)?;
            let sha256 = digest(&bytes);
            if !filename.starts_with(&format!("style-ref-{sha256}."))
                || !hashes.insert(sha256.clone())
            {
                return Err("STYLE_FIT_REFERENCE_CHANGED".into());
            }
            write_asset(&directory.join(REFERENCE_DIRECTORY).join(&filename), &bytes)?;
            references.push(FitReference {
                id: Uuid::new_v4().to_string(),
                filename,
                role: if index < 3 {
                    ReferenceRole::GenerationReference
                } else {
                    ReferenceRole::HeldOutEvaluationReference
                },
                sha256,
            });
        }
        let mut job = StyleFitJob {
            version: 1,
            id: id.clone(),
            name,
            status: JobStatus::Running,
            phase: Phase::Analyzing,
            created_at: now(),
            updated_at: now(),
            language: request.language,
            canvas_width: state.canvas_width,
            canvas_height: state.canvas_height,
            config,
            references,
            instructions,
            source_style: state
                .storyboard
                .as_ref()
                .map(|board| board.style.clone())
                .filter(|style| nonblank(style, MAX_STYLE_UNITS))
                .unwrap_or_default(),
            feedback: String::new(),
            plan: None,
            analysis_usage: None,
            scene_usages: vec![],
            revisions: vec![],
            pending_prompt: None,
            rounds: vec![],
            best_round_id: None,
            validation_passed: false,
            fit_until_count: 0,
            validation_start: 0,
            error: None,
            failures: vec![],
            usage: JobUsage::default(),
        };
        save_job(&directory, &mut job)?;
        associate(&root, &scope, &id)?;
        Ok((directory.clone(), lease, job))
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&directory);
    }
    result
}

#[tauri::command]
pub async fn style_fit_list(
    app: AppHandle,
    workspace_id: String,
) -> Result<Vec<StyleFitJob>, String> {
    tauri::async_runtime::spawn_blocking(move || list_jobs(&app, &workspace_id))
        .await
        .map_err(|_| STORAGE)?
}

fn list_jobs(app: &AppHandle, workspace_id: &str) -> Result<Vec<StyleFitJob>, String> {
    let manager = app.state::<ProjectManager>();
    let _project = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")?;
    let root = fit_root(app)?;
    let scope = active_scope(app, workspace_id)?;
    let mut jobs = known_ids(&root, &scope)?
        .into_iter()
        .map(|id| load_recover(&job_dir(&root, &id)?, &id))
        .collect::<Result<Vec<_>, _>>()?;
    jobs.sort_by_key(|job| std::cmp::Reverse(job.updated_at));
    Ok(jobs)
}
#[tauri::command]
pub async fn style_fit_get(
    app: AppHandle,
    workspace_id: String,
    job_id: String,
) -> Result<StyleFitJob, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_scoped_job(&app, &workspace_id, &job_id).map(|(_, job)| job)
    })
    .await
    .map_err(|_| STORAGE)?
}
#[tauri::command]
pub async fn style_fit_asset(
    app: AppHandle,
    workspace_id: String,
    job_id: String,
    asset_id: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (directory, job) = read_scoped_job(&app, &workspace_id, &job_id)?;
        let (path, expected) = if let Some(reference) = job
            .references
            .iter()
            .find(|reference| reference.id == asset_id)
        {
            (
                storyboard_assets::reference_path(&directory, &reference.filename)?,
                Some(reference.sha256.as_str()),
            )
        } else if let Some(round) = job
            .rounds
            .iter()
            .find(|round| round.asset_id.as_deref() == Some(asset_id.as_str()))
        {
            (
                round_asset_path(&directory, &round.id),
                round.asset_sha256.as_deref(),
            )
        } else {
            return Err("STYLE_FIT_ASSET_NOT_FOUND".into());
        };
        if let Some(expected) = expected {
            if file_digest(&path)? != expected {
                return Err("STYLE_FIT_ASSET_CHANGED".into());
            }
        }
        let result = style_fit_asset_preview(&path)?;
        require_workspace(&app.state::<ProjectManager>(), &workspace_id)?;
        Ok(result)
    })
    .await
    .map_err(|_| STORAGE)?
}
#[tauri::command]
pub async fn style_fit_cancel(
    app: AppHandle,
    workspace_id: String,
    job_id: String,
) -> Result<StyleFitJob, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (directory, job) = read_scoped_job(&app, &workspace_id, &job_id)?;
        if job.status == JobStatus::Running {
            write_private_json(&cancel_path(&directory), &now()).map_err(|_| STORAGE)?;
            app.state::<StoryboardJobs>().cancel(&job_id);
        }
        Ok(job)
    })
    .await
    .map_err(|_| STORAGE)?
}
#[tauri::command]
pub async fn style_fit_continue(
    app: AppHandle,
    request: StyleFitContinueRequest,
) -> Result<StyleFitJob, String> {
    let workspace_id = request.workspace_id.clone();
    let feedback = request.feedback.clone().unwrap_or_default();
    if !valid_direction(&feedback, MAX_FEEDBACK_UNITS)
        || request
            .additional_rounds
            .is_some_and(|rounds| rounds == 0 || rounds > MAX_FIT_ROUNDS)
    {
        return Err(INVALID.into());
    }
    let (directory, lease, job) = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || continue_job(&app, request, feedback)
    })
    .await
    .map_err(|_| STORAGE)??;
    launch(app, workspace_id, directory, lease, job.clone());
    Ok(job)
}

fn continue_job(
    app: &AppHandle,
    request: StyleFitContinueRequest,
    feedback: String,
) -> Result<(PathBuf, InstanceFileLock, StyleFitJob), String> {
    let root = fit_root(app)?;
    let manager = app.state::<ProjectManager>();
    let _project = manager
        .operation_lock
        .lock()
        .map_err(|_| "PROJECT_LOCK_POISONED")?;
    let scope = active_scope(app, &request.workspace_id)?;
    let workspace = project_storage::get_workspace_dir_for_active(app, &request.workspace_id)?;
    if project_storage::load_state(&workspace)?.last_modified != request.expected_last_modified {
        return Err("STALE_PROJECT_STATE".into());
    }
    let directory = job_dir(&root, &request.job_id)?;
    if !regular(&link_path(&root, &scope, &request.job_id)) {
        return Err("STYLE_FIT_JOB_NOT_FOUND".into());
    }
    let lease =
        try_lock_file(&directory.join("worker.lock"))?.ok_or("STYLE_FIT_ALREADY_RUNNING")?;
    for id in known_ids(&root, &scope)?
        .into_iter()
        .filter(|id| id != &request.job_id)
    {
        if load_recover(&job_dir(&root, &id)?, &id)?.status == JobStatus::Running {
            return Err("STYLE_FIT_ALREADY_RUNNING".into());
        }
    }
    let mut job = read_job(&directory, &request.job_id)?;
    verify_reference_snapshot(&directory, &job.references)?;
    if job.status == JobStatus::Running {
        job.fail(INTERRUPTED, &directory);
    }
    let resuming_image = job
        .rounds
        .last()
        .is_some_and(|round| round.status != RoundStatus::Completed && round.asset_id.is_some());
    let explicit_refinement = matches!(job.status, JobStatus::Completed | JobStatus::Exhausted)
        || (!feedback.trim().is_empty() && !resuming_image);
    let remaining = job.config.max_rounds.saturating_sub(job.fit_count());
    let extra = request.additional_rounds.unwrap_or(
        if explicit_refinement || (remaining == 0 && !resuming_image) {
            2.min(MAX_FIT_ROUNDS.saturating_sub(job.config.max_rounds))
        } else {
            0
        },
    );
    let new_limit = job
        .config
        .max_rounds
        .checked_add(extra)
        .filter(|limit| *limit <= MAX_FIT_ROUNDS)
        .ok_or("STYLE_FIT_ROUND_LIMIT")?;
    if job.rounds.len() >= MAX_ROUND_RECORDS
        || (explicit_refinement && job.fit_count() >= new_limit)
    {
        return Err("STYLE_FIT_ROUND_LIMIT".into());
    }
    if regular(&cancel_path(&directory)) {
        fs::remove_file(cancel_path(&directory)).map_err(|_| STORAGE)?;
    }
    job.config.max_rounds = new_limit;
    if explicit_refinement {
        job.fit_until_count = job.fit_count() + 1;
        job.pending_prompt = None;
        job.validation_start = job.rounds.len();
    }
    if !feedback.trim().is_empty() {
        job.feedback = feedback;
    }
    job.status = JobStatus::Running;
    job.phase = if job.plan.is_none() {
        Phase::Analyzing
    } else {
        Phase::Revising
    };
    job.error = None;
    job.refresh_best();
    save_job(&directory, &mut job)?;
    Ok((directory, lease, job))
}

#[derive(Default)]
struct HistoricalChecks {
    completed: usize,
    passing: usize,
    minimum_score: Option<f64>,
    content_pass: Option<bool>,
}

impl HistoricalChecks {
    fn record(&mut self, evaluation: &Evaluation, threshold: u8) {
        self.completed += 1;
        self.passing += usize::from(evaluation.passes(threshold));
        self.minimum_score = Some(
            self.minimum_score
                .map_or(evaluation.score, |score| score.min(evaluation.score)),
        );
        self.content_pass = Some(self.content_pass.unwrap_or(true) && evaluation.content_pass);
    }

    fn passed(&self) -> bool {
        self.completed > 0 && self.passing == self.completed
    }

    fn status(&self) -> &'static str {
        if self.passed() {
            "passed"
        } else if self.completed == 0 {
            "untested"
        } else {
            "failed"
        }
    }
}

/// Project-local trials can contain private source artwork, model prose, and
/// complete round records. A portable profile carries only numerical evidence.
fn profile_validation(
    job: &StyleFitJob,
    selected: &FitRound,
    evaluation: &Evaluation,
) -> (&'static str, Value) {
    let threshold = job.config.threshold;
    let mut fit_passed = false;
    let mut reference_assisted = HistoricalChecks::default();
    let mut text_only = HistoricalChecks::default();
    for round in job
        .rounds
        .iter()
        .filter(|round| round.status == RoundStatus::Completed && round.prompt == selected.prompt)
    {
        let Some(evaluation) = &round.evaluation else {
            continue;
        };
        match (round.kind, round.condition) {
            (RoundKind::Fit, Condition::References) => fit_passed |= evaluation.passes(threshold),
            (RoundKind::Validation, Condition::References) => {
                reference_assisted.record(evaluation, threshold)
            }
            (RoundKind::Validation, Condition::TextOnly) => text_only.record(evaluation, threshold),
            (RoundKind::Fit, Condition::TextOnly) => (),
        }
    }
    let selected_passed = fit_passed && evaluation.passes(threshold);
    let state = match selected.condition {
        Condition::References if selected_passed && reference_assisted.passed() => {
            "validated-with-references"
        }
        Condition::TextOnly
            if selected_passed && selected.kind == RoundKind::Validation && text_only.passed() =>
        {
            "validated-text-only"
        }
        _ => "draft",
    };
    let mut metadata = json!({
        "state": state,
        "condition": selected.condition,
        "score": evaluation.score,
        "threshold": threshold,
        "contentPass": evaluation.content_pass,
        "dimensions": evaluation.dimensions,
        "validationPassed": state != "draft",
        "referenceAssisted": reference_assisted.status(),
        "referenceAssistedScore": reference_assisted.minimum_score,
        "referenceAssistedContentPass": reference_assisted.content_pass,
        "referenceAssistedChecks": reference_assisted.completed,
        "textOnly": text_only.status(),
        "textOnlyScore": text_only.minimum_score,
        "textOnlyContentPass": text_only.content_pass,
        "textOnlyChecks": text_only.completed,
    });
    if let Some(fields) = metadata.as_object_mut() {
        fields.retain(|_, value| !value.is_null());
    }
    (state, metadata)
}

#[tauri::command]
pub async fn style_fit_save_profile(
    app: AppHandle,
    request: StyleFitSaveRequest,
) -> Result<StyleProfileSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (directory, job) = read_scoped_job(&app, &request.workspace_id, &request.job_id)?;
        if !valid_name(&request.name) {
            return Err(INVALID.into());
        }
        let round = if let Some(id) = &request.round_id {
            job.rounds.iter().find(|round| &round.id == id)
        } else {
            job.best()
        }
        .filter(|round| round.status == RoundStatus::Completed && round.asset_id.is_some())
        .ok_or("STYLE_FIT_ROUND_NOT_FOUND")?;
        let evaluation = round.evaluation.as_ref().ok_or("STYLE_FIT_ROUND_NOT_FOUND")?;
        let (status, validation) = profile_validation(&job, round, evaluation);
        let preview = style_fit_asset_bytes(&round_asset_path(&directory, &round.id))?;
        let preview_sha256 = digest(&preview);
        if round.asset_sha256.as_ref().is_some_and(|expected| expected != &preview_sha256) {
            return Err("STYLE_FIT_ASSET_CHANGED".into());
        }
        let preview = (!job.references.iter().any(|reference| reference.sha256 == preview_sha256)).then_some(preview);
        require_workspace(&app.state::<ProjectManager>(), &request.workspace_id)?;
        style_library::save_profile_from_fit(&app, StyleProfileDraft {
            name: request.name,
            prompt: round.prompt.clone(),
            status: status.into(),
            preview,
            generator: Some(json!({"provider":"codex","model":job.config.generator_model,"effort":job.config.generator_effort,
                "criticModel":job.config.critic_model,"criticEffort":job.config.critic_effort})),
            validation: Some(validation),
        })
    })
    .await
    .map_err(|_| STORAGE)?
}

trait FitBackend: Sync {
    fn plan(
        &self,
        job: &StyleFitJob,
    ) -> impl Future<Output = Result<(FitPlan, CallUsage), String>> + Send;
    fn revise(
        &self,
        job: &StyleFitJob,
        basis: &FitRound,
    ) -> impl Future<Output = Result<(String, CallUsage), String>> + Send;
    fn independent_scene(
        &self,
        job: &StyleFitJob,
    ) -> impl Future<Output = Result<(String, CallUsage), String>> + Send;
    fn generate(
        &self,
        job: &StyleFitJob,
        round: &FitRound,
    ) -> impl Future<Output = Result<(Vec<u8>, CallUsage), String>> + Send;
    fn evaluate(
        &self,
        job: &StyleFitJob,
        round: &FitRound,
    ) -> impl Future<Output = Result<(Evaluation, CallUsage), String>> + Send;
}

struct NativeBackend<'a> {
    app: &'a AppHandle,
    directory: &'a Path,
}

fn vision_references(job: &StyleFitJob, include_holdout: bool) -> Vec<(String, bool)> {
    job.references
        .iter()
        .filter_map(|reference| {
            let held_out = reference.role == ReferenceRole::HeldOutEvaluationReference;
            (include_holdout || !held_out).then(|| (reference.filename.clone(), held_out))
        })
        .collect()
}

async fn structured<T: DeserializeOwned>(
    directory: &Path,
    job: &StyleFitJob,
    include_holdout: bool,
    candidate: Option<PathBuf>,
    instructions: &str,
    task: Value,
    schema: Value,
) -> Result<(T, CallUsage), String> {
    let start = Instant::now();
    let path = directory.to_owned();
    let references = vision_references(job, include_holdout);
    let snapshot = job.references.clone();
    let images = tauri::async_runtime::spawn_blocking(move || {
        verify_reference_snapshot(&path, &snapshot)?;
        prepare_style_fit_vision(&path, &references, candidate.as_deref())
    })
    .await
    .map_err(|_| RESPONSE)??;
    let mut input = vec![
        json!({"type":"text","text":serde_json::to_string(&task).map_err(|_| RESPONSE)?,"text_elements":[]}),
    ];
    input.extend(images);
    let isolated = TaskDirectory::create()?;
    let mut codex = open_storyboard_codex(isolated.path(), false).await?;
    let model = &job.config.critic_model;
    let thread = codex
        .start_thread(isolated.path(), model, instructions)
        .await?;
    if codex
        .reported_model
        .as_deref()
        .is_some_and(|reported| reported != model)
    {
        return Err("STYLE_FIT_MODEL_CHANGED".into());
    }
    let response = run_structured_turn_with_usage(
        &mut codex.session,
        &thread,
        model,
        job.config.critic_effort.as_deref(),
        input,
        schema,
    )
    .await;
    codex.session.shutdown().await;
    let (response, tokens) = response?;
    let parsed = serde_json::from_str(response_json_text(&response)).map_err(|_| RESPONSE)?;
    let usage = CallUsage {
        elapsed_ms: elapsed(start),
        token_usage: tokens.and_then(|usage| serde_json::to_value(usage).ok()),
        codex_user_agent: codex.session.user_agent.clone(),
        reported_model: codex.reported_model.clone(),
    };
    Ok((parsed, usage))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PromptResponse {
    prompt: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SceneResponse {
    scene: String,
}
fn string_schema() -> Value {
    json!({"type":"string"})
}

impl FitBackend for NativeBackend<'_> {
    async fn plan(&self, job: &StyleFitJob) -> Result<(FitPlan, CallUsage), String> {
        // Holdouts are reserved for evaluation. The planner learns from the production recipe.
        let task = json!({"task":"Analyze the attached pictures. Write a complete reusable art direction, then design a fixed training scene and four independent validation scenes. All five must be newly invented, materially different in subjects, settings, actions and composition; avoid reproducing any reference content. Use the existing book art direction as a candidate seed when consistent with the attached pictures, refining or replacing contradictory details. Art direction must cover medium, texture, edge/line, shape, palette, light and spatial composition and describe what varies across settings. Each scene is a standalone clear picture-book brief with concrete objects and relations, excludes lettering and avoids specifying the target style. The prompt may be up to 8000 UTF-16 units and each scene 2000.",
            "language":job.language,"editorInstructions":job.instructions,"feedback":job.feedback,"existingBookStyle":job.source_style});
        let schema = object_schema(json!({"prompt":string_schema(),"scene":string_schema(),
            "validationScenes":{"type":"array","items":string_schema()}}));
        let (plan, usage): (FitPlan, _) = structured(
            self.directory,
            job,
            false,
            None,
            PLANNER_INSTRUCTIONS,
            task,
            schema,
        )
        .await?;
        if !plan.valid() {
            return Err(RESPONSE.into());
        }
        Ok((plan, usage))
    }

    async fn revise(
        &self,
        job: &StyleFitJob,
        basis: &FitRound,
    ) -> Result<(String, CallUsage), String> {
        let latest = job.rounds.iter().rev().find(|round| {
            round.kind == RoundKind::Fit
                && round.status == RoundStatus::Completed
                && round.id != basis.id
        });
        let failed_validation = job
            .current_validations()
            .filter(|round| {
                round.condition == Condition::References
                    && round
                        .evaluation
                        .as_ref()
                        .is_some_and(|evaluation| !evaluation.passes(job.config.threshold))
            })
            .last();
        let task = json!({"task":"Rewrite the complete reusable art direction to close the observed visual gaps. Preserve the basis prompt's transferable strengths; use concrete medium, surface coverage, edge marks, proportional forms and palette guidance. Avoid importing subject matter, objects, or composition from any scene. If the best version needs a repeatability check, you may intentionally retain it verbatim. Do not add any instructions for camera or depicted content specific to a probe. If an independent scene failed, use its style differences as additional evidence while keeping the next validation scene independent. Return a standalone prompt up to 8000 UTF-16 units.",
            "language":job.language,"editorInstructions":job.instructions,"feedback":job.feedback,
            "basisPrompt":basis.prompt,"basisEvaluation":basis.evaluation,
            "independentFailure":failed_validation.map(|round|json!({"prompt":round.prompt,"evaluation":round.evaluation})),
            "otherRecentResult":latest.map(|round|json!({"prompt":round.prompt,"evaluation":round.evaluation}))});
        let candidate = basis
            .asset_id
            .as_ref()
            .map(|_| round_asset_path(self.directory, &basis.id));
        let (response, usage): (PromptResponse, _) = structured(
            self.directory,
            job,
            false,
            candidate,
            PLANNER_INSTRUCTIONS,
            task,
            object_schema(json!({"prompt":string_schema()})),
        )
        .await?;
        if !nonblank(&response.prompt, MAX_STYLE_UNITS) {
            return Err(RESPONSE.into());
        }
        Ok((response.prompt, usage))
    }

    async fn independent_scene(&self, job: &StyleFitJob) -> Result<(String, CallUsage), String> {
        let plan = job.plan.as_ref().ok_or(RESPONSE)?;
        let task = json!({"task":"Invent one fresh original concrete picture-book scene, markedly different from every previous brief and from the attached reference content. Use a new setting, subjects and action; specify important objects and relations without style adjectives or lettering. Write a standalone brief at most 2000 UTF-16 units.",
            "language":job.language,"previousScenes":std::iter::once(&plan.scene).chain(&plan.validation_scenes).collect::<Vec<_>>()});
        let (response, usage): (SceneResponse, _) = structured(
            self.directory,
            job,
            false,
            None,
            PLANNER_INSTRUCTIONS,
            task,
            object_schema(json!({"scene":string_schema()})),
        )
        .await?;
        if !nonblank(&response.scene, MAX_SCENE_UNITS)
            || std::iter::once(&plan.scene)
                .chain(&plan.validation_scenes)
                .any(|scene| scene_key(scene) == scene_key(&response.scene))
        {
            return Err(RESPONSE.into());
        }
        Ok((response.scene, usage))
    }

    async fn generate(
        &self,
        job: &StyleFitJob,
        round: &FitRound,
    ) -> Result<(Vec<u8>, CallUsage), String> {
        let start = Instant::now();
        let directory = self.directory.to_owned();
        let snapshot = job.references.clone();
        tauri::async_runtime::spawn_blocking(move || {
            verify_reference_snapshot(&directory, &snapshot)
        })
        .await
        .map_err(|_| STORAGE)??;
        let references = if round.condition == Condition::TextOnly {
            vec![]
        } else {
            job.references
                .iter()
                .filter(|reference| reference.role == ReferenceRole::GenerationReference)
                .map(|reference| reference.filename.clone())
                .collect()
        };
        let output = run_style_fit_probe(
            self.app,
            self.directory.to_owned(),
            &job.id,
            &job.config.generator_model,
            job.config.generator_effort.as_deref(),
            &job.language,
            &round.prompt,
            &round.scene,
            (job.canvas_width, job.canvas_height),
            references,
        )
        .await?;
        let usage = CallUsage {
            elapsed_ms: elapsed(start),
            token_usage: output
                .usage
                .and_then(|usage| serde_json::to_value(usage).ok()),
            codex_user_agent: output.codex_user_agent,
            reported_model: output.reported_model,
        };
        Ok((output.bytes, usage))
    }

    async fn evaluate(
        &self,
        job: &StyleFitJob,
        round: &FitRound,
    ) -> Result<(Evaluation, CallUsage), String> {
        let task = json!({"task":concat!(
            "Compare the generated test illustration to the attached art-style targets. ",
            "For each dimension rate its visible resemblance to the range of the targets using 0–4 anchors: ",
            "0 absent or fundamentally different, 1 weak resemblance, 2 partly close with substantial differences, ",
            "3 close with identifiable differences, 4 within the target group's normal variation. ",
            "Materials: medium, coverage, surface grain, strokes. Lines: line weight, pressure, edge treatment and selectivity. ",
            "Forms: silhouettes, proportion, facial and object abstraction. Color: chroma, palette relationship, value and volume. ",
            "Composition: spatial depth, layering, scale, use of negative space. ",
            "Assess only transferable art style; a more polished image is not inherently a better match. ",
            "Set contentPass=false if important required objects/relations are missing or contradicted, or recognizable scene/character content was copied from references. ",
            "Write concrete comparative observations including the content gate reason, and prioritized actionable style changes. ",
            "Use the requested language for observations and improvements; each is at most 4000 UTF-16 units."
        ),"scene":round.scene,"language":job.language});
        let rating = json!({"type":"integer","minimum":0,"maximum":4});
        let schema = object_schema(json!({"contentPass":{"type":"boolean"},
            "dimensions":object_schema(json!({"materials":rating,"lines":rating,"forms":rating,"color":rating,"composition":rating})),
            "observations":string_schema(),"improvements":string_schema()}));
        let (critic, usage) = structured(
            self.directory,
            job,
            true,
            Some(round_asset_path(self.directory, &round.id)),
            CRITIC_INSTRUCTIONS,
            task,
            schema,
        )
        .await?;
        Ok((Evaluation::from_critic(critic)?, usage))
    }
}

fn nonblank(value: &str, maximum: usize) -> bool {
    !value.trim().is_empty() && valid_direction(value, maximum)
}

async fn run_bounded<T>(
    deadline: Duration,
    call: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    timeout(deadline, call)
        .await
        .map_err(|_| "CODEX_TIMEOUT".to_owned())?
}

fn launch(
    app: AppHandle,
    workspace_id: String,
    directory: PathBuf,
    lease: InstanceFileLock,
    mut job: StyleFitJob,
) {
    tauri::async_runtime::spawn(async move {
        let _lease = lease;
        let id = job.id.clone();
        let backend = NativeBackend {
            app: &app,
            directory: &directory,
        };
        let outcome = run_project_job(&app, &workspace_id, &id, JOB_TIMEOUT, async {
            tokio::select! {
                biased;
                _ = wait_for_cancel(&directory) => Err(CANCELLED.to_owned()),
                result = drive_job(&directory, &mut job, &backend) => result,
            }
        })
        .await;
        if let Err(error) = outcome {
            // The workspace watcher can report a switch after drive_job has
            // durably finished. Do not overwrite that completed evidence.
            if matches!(error.as_str(), CANCELLED | "PROJECT_CHANGED")
                && matches!(job.status, JobStatus::Completed | JobStatus::Exhausted)
            {
                return;
            }
            job.fail(&error, &directory);
            if save_job(&directory, &mut job).is_err() {
                log::warn!("Style fitting interrupted and final status could not be recorded");
            }
        }
    });
}

async fn wait_for_cancel(directory: &Path) {
    loop {
        if regular(&cancel_path(directory)) {
            return;
        }
        sleep(Duration::from_millis(200)).await;
    }
}

async fn drive_job(
    directory: &Path,
    job: &mut StyleFitJob,
    backend: &impl FitBackend,
) -> Result<(), String> {
    if job.plan.is_none() {
        job.phase = Phase::Analyzing;
        save_job(directory, job)?;
        let (plan, usage) = run_bounded(STRUCTURED_TIMEOUT, backend.plan(job)).await?;
        if !plan.valid() {
            return Err(RESPONSE.into());
        }
        job.pending_prompt = Some(plan.prompt.clone());
        job.plan = Some(plan);
        job.analysis_usage = Some(usage);
        save_job(directory, job)?;
    }

    if let Some(index) = job.rounds.len().checked_sub(1).filter(|index| {
        let round = &job.rounds[*index];
        round.status != RoundStatus::Completed && round_asset_exists(directory, &round.id)
    }) {
        // A saved image is evaluated again after interruption. No new image call.
        evaluate_round(directory, job, backend, index).await?;
    }

    loop {
        if regular(&cancel_path(directory)) {
            return Err(CANCELLED.into());
        }
        job.refresh_best();
        let fit_gate = job
            .best()
            .and_then(|round| round.evaluation.as_ref())
            .is_some_and(|evaluation| evaluation.passes(job.config.threshold));
        let validation_count = job.current_validations().count();
        let last_fit_index = job
            .rounds
            .iter()
            .rev()
            .find(|round| round.kind == RoundKind::Fit)
            .map_or(0, |round| round.index);
        let newly_failed_check = job.current_validations().any(|round| {
            round.condition == Condition::References
                && round.index > last_fit_index
                && round
                    .evaluation
                    .as_ref()
                    .is_some_and(|evaluation| !evaluation.passes(job.config.threshold))
        });
        let failed_best = job
            .best()
            .is_some_and(|round| job.failed_validation(&round.prompt));
        let refine_failed_check =
            validation_count < job.config.validation_images && (newly_failed_check || failed_best);
        if job.rounds.len() >= MAX_ROUND_RECORDS {
            break;
        }
        if job.fit_count() < job.config.max_rounds
            && (!fit_gate || job.fit_count() < job.fit_until_count || refine_failed_check)
        {
            let prompt = next_fit_prompt(directory, job, backend).await?;
            let scene = job.plan.as_ref().ok_or(RESPONSE)?.scene.clone();
            let round = FitRound::new(
                job.rounds.len() + 1,
                RoundKind::Fit,
                Condition::References,
                scene,
                prompt,
            );
            generate_round(directory, job, backend, round).await?;
            continue;
        }
        if !fit_gate {
            break;
        }
        let best_prompt = job.best().ok_or(RESPONSE)?.prompt.clone();
        if validation_count >= job.config.validation_images {
            break;
        }
        let condition = if job.validated_prompt(&best_prompt)
            && validation_count + 1 == job.config.validation_images
        {
            Condition::TextOnly
        } else {
            Condition::References
        };
        let scene = next_validation_scene(directory, job, backend).await?;
        let round = FitRound::new(
            job.rounds.len() + 1,
            RoundKind::Validation,
            condition,
            scene,
            best_prompt,
        );
        generate_round(directory, job, backend, round).await?;
    }
    job.refresh_best();
    job.status = if job.validation_passed {
        JobStatus::Completed
    } else {
        JobStatus::Exhausted
    };
    job.phase = Phase::Idle;
    save_job(directory, job)
}

async fn next_fit_prompt(
    directory: &Path,
    job: &mut StyleFitJob,
    backend: &impl FitBackend,
) -> Result<String, String> {
    if let Some(prompt) = job.pending_prompt.take() {
        return Ok(prompt);
    }
    let Some(basis) = job.best().cloned() else {
        return Ok(job.plan.as_ref().ok_or(RESPONSE)?.prompt.clone());
    };
    job.phase = Phase::Revising;
    save_job(directory, job)?;
    let (prompt, usage) = run_bounded(STRUCTURED_TIMEOUT, backend.revise(job, &basis)).await?;
    if !nonblank(&prompt, MAX_STYLE_UNITS) {
        return Err(RESPONSE.into());
    }
    job.revisions.push(PromptRevision {
        based_on_round_id: basis.id,
        prompt: prompt.clone(),
        feedback: job.feedback.clone(),
        usage,
    });
    job.pending_prompt = Some(prompt.clone());
    save_job(directory, job)?;
    job.pending_prompt = None;
    Ok(prompt)
}

async fn next_validation_scene(
    directory: &Path,
    job: &mut StyleFitJob,
    backend: &impl FitBackend,
) -> Result<String, String> {
    let plan = job.plan.as_ref().ok_or(RESPONSE)?;
    if let Some(scene) = plan.validation_scenes.iter().find(|scene| {
        !job.rounds
            .iter()
            .any(|round| scene_key(&round.scene) == scene_key(scene))
    }) {
        return Ok(scene.clone());
    }
    job.phase = Phase::Verifying;
    save_job(directory, job)?;
    let (scene, usage) = run_bounded(STRUCTURED_TIMEOUT, backend.independent_scene(job)).await?;
    let plan = job.plan.as_mut().ok_or(RESPONSE)?;
    if !nonblank(&scene, MAX_SCENE_UNITS)
        || std::iter::once(&plan.scene)
            .chain(&plan.validation_scenes)
            .any(|prior| scene_key(prior) == scene_key(&scene))
    {
        return Err(RESPONSE.into());
    }
    plan.validation_scenes.push(scene.clone());
    job.scene_usages.push(usage);
    save_job(directory, job)?;
    Ok(scene)
}

async fn generate_round(
    directory: &Path,
    job: &mut StyleFitJob,
    backend: &impl FitBackend,
    round: FitRound,
) -> Result<(), String> {
    let index = job.rounds.len();
    job.phase = if round.kind == RoundKind::Validation {
        Phase::Verifying
    } else {
        Phase::Generating
    };
    job.rounds.push(round);
    save_job(directory, job)?;
    let (bytes, usage) = run_bounded(
        GENERATION_TIMEOUT,
        backend.generate(job, &job.rounds[index]),
    )
    .await?;
    let round = &mut job.rounds[index];
    let destination = round_asset_path(directory, &round.id);
    write_asset(&destination, &bytes)?;
    round.asset_id = Some(round.id.clone());
    round.asset_sha256 = Some(digest(&bytes));
    round.generation_usage = Some(usage);
    round.status = RoundStatus::Evaluating;
    job.phase = Phase::Evaluating;
    save_job(directory, job)?;
    evaluate_round(directory, job, backend, index).await
}

async fn evaluate_round(
    directory: &Path,
    job: &mut StyleFitJob,
    backend: &impl FitBackend,
    index: usize,
) -> Result<(), String> {
    let round = &mut job.rounds[index];
    let actual_sha = file_digest(&round_asset_path(directory, &round.id))?;
    if round
        .asset_sha256
        .as_ref()
        .is_some_and(|expected| expected != &actual_sha)
    {
        return Err("STYLE_FIT_ASSET_CHANGED".into());
    }
    round.asset_sha256 = Some(actual_sha);
    round.asset_id = Some(round.id.clone());
    round.status = RoundStatus::Evaluating;
    round.error = None;
    round.completed_at = None;
    job.phase = Phase::Evaluating;
    save_job(directory, job)?;
    let (evaluation, usage) = run_bounded(
        STRUCTURED_TIMEOUT,
        backend.evaluate(job, &job.rounds[index]),
    )
    .await?;
    let round = &mut job.rounds[index];
    round.evaluation = Some(evaluation);
    round.critic_usage = Some(usage);
    round.status = RoundStatus::Completed;
    round.completed_at = Some(now());
    job.refresh_best();
    save_job(directory, job)
}

/// The canonical editor tool executor is shared by native chat and session-scoped MCP.
pub(crate) enum StyleToolOperation {
    Start(Value),
    List,
    Status {
        job_id: String,
        round_id: Option<String>,
    },
    Cancel {
        job_id: String,
    },
    Continue {
        job_id: String,
        additional_rounds: Option<usize>,
        feedback: Option<String>,
    },
    Save {
        job_id: String,
        round_id: Option<String>,
        name: String,
    },
    Profiles,
    Apply {
        profile_id: String,
    },
}
pub(crate) struct StyleToolContext<'a> {
    pub(crate) workspace_id: &'a str,
    pub(crate) revision: &'a str,
    pub(crate) language: &'a str,
    pub(crate) attachments: &'a [String],
    pub(crate) current_codex_model: Option<(&'a str, Option<&'a str>)>,
}
pub(crate) enum StyleToolResult {
    Receipt(Value),
    DeferredPlan(Value),
}

fn compact_job(job: &StyleFitJob) -> Value {
    json!({"jobId":job.id,"name":job.name,"status":job.status,"phase":job.phase,
        "createdAt":job.created_at,"updatedAt":job.updated_at,"roundCount":job.rounds.len(),
        "config":job.config,"bestRoundId":job.best_round_id,"validationPassed":job.validation_passed,
        "bestScore":job.best().and_then(|round|round.evaluation.as_ref()).map(|evaluation|evaluation.score),
        "error":job.error,"usage":job.usage})
}
fn status_receipt(job: &StyleFitJob, round_id: Option<&str>) -> Result<Value, String> {
    let selected = round_id
        .map(|id| {
            job.rounds
                .iter()
                .find(|round| round.id == id)
                .ok_or("STYLE_FIT_ROUND_NOT_FOUND")
        })
        .transpose()?;
    let mut result = compact_job(job);
    result["references"] = json!(job.references);
    result["rounds"] = json!(job.rounds.iter().map(|round| json!({
        "roundId":round.id,"index":round.index,"kind":round.kind,"condition":round.condition,
        "status":round.status,"score":round.evaluation.as_ref().map(|evaluation|evaluation.score),
        "contentPass":round.evaluation.as_ref().map(|evaluation|evaluation.content_pass),"error":round.error
    })).collect::<Vec<_>>());
    result["bestRound"] = json!(job.best());
    if let Some(round) = selected {
        result["selectedRound"] = json!(round);
    }
    Ok(result)
}

fn select_tool_references(
    stored: &[String],
    attachments: &[String],
    selected: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    storyboard_assets::validate_attachment_names(attachments)?;
    let selected = selected.unwrap_or_else(|| {
        if attachments.is_empty() {
            stored.to_vec()
        } else {
            attachments.to_vec()
        }
    });
    storyboard_assets::validate_attachment_names(&selected)?;
    if selected.is_empty() {
        return Err("STYLE_FIT_REFERENCES_REQUIRED".into());
    }
    if selected
        .iter()
        .any(|filename| !stored.contains(filename) && !attachments.contains(filename))
    {
        return Err("STYLE_FIT_REFERENCE_OUT_OF_SCOPE".into());
    }
    Ok(selected)
}

pub(crate) async fn execute_style_tool(
    app: &AppHandle,
    context: StyleToolContext<'_>,
    operation: StyleToolOperation,
) -> Result<StyleToolResult, String> {
    let snapshot =
        crate::project_operations::active_project_for_workspace(app, context.workspace_id)?;
    if snapshot.state.last_modified != context.revision {
        return Err("STALE_PROJECT_STATE".into());
    }
    let workspace_id = context.workspace_id.to_owned();
    let receipt = match operation {
        StyleToolOperation::Start(mut arguments) => {
            arguments["workspaceId"] = json!(context.workspace_id);
            arguments["expectedLastModified"] = json!(context.revision);
            arguments["language"] = json!(context.language);
            if let Some((model, effort)) = context.current_codex_model {
                if arguments.get("generatorModel").is_none() {
                    arguments["generatorModel"] = json!(model);
                    if arguments.get("generatorEffort").is_none() {
                        arguments["generatorEffort"] = json!(effort);
                    }
                }
            }
            let mut request: StyleFitStartRequest =
                serde_json::from_value(arguments).map_err(|_| INVALID)?;
            let stored = snapshot
                .state
                .storyboard
                .as_ref()
                .map_or(&[][..], |board| board.references.as_slice());
            request.reference_filenames = Some(select_tool_references(
                stored,
                context.attachments,
                request.reference_filenames,
            )?);
            let job = style_fit_start(app.clone(), request).await?;
            json!({"status":"started","job":compact_job(&job)})
        }
        StyleToolOperation::List => {
            let jobs = style_fit_list(app.clone(), workspace_id).await?;
            let stored = snapshot
                .state
                .storyboard
                .as_ref()
                .map_or(&[][..], |board| board.references.as_slice());
            json!({"jobs":jobs.iter().map(compact_job).collect::<Vec<_>>(),"storedReferenceFilenames":stored})
        }
        StyleToolOperation::Status { job_id, round_id } => {
            let job = style_fit_get(app.clone(), workspace_id, job_id).await?;
            status_receipt(&job, round_id.as_deref())?
        }
        StyleToolOperation::Cancel { job_id } => {
            let job = style_fit_cancel(app.clone(), workspace_id, job_id).await?;
            json!({"status":if job.status == JobStatus::Running {"cancelRequested"} else {"alreadyStopped"},"job":compact_job(&job)})
        }
        StyleToolOperation::Continue {
            job_id,
            additional_rounds,
            feedback,
        } => {
            let request = StyleFitContinueRequest {
                workspace_id,
                expected_last_modified: context.revision.to_owned(),
                job_id,
                additional_rounds,
                feedback,
            };
            let job = style_fit_continue(app.clone(), request).await?;
            json!({"status":"started","job":compact_job(&job)})
        }
        StyleToolOperation::Save {
            job_id,
            round_id,
            name,
        } => {
            let profile = style_fit_save_profile(
                app.clone(),
                StyleFitSaveRequest {
                    workspace_id,
                    job_id,
                    round_id,
                    name,
                },
            )
            .await?;
            json!({"status":"saved","profile":profile})
        }
        StyleToolOperation::Profiles => {
            let app = app.clone();
            let profiles =
                tauri::async_runtime::spawn_blocking(move || style_library::list_profiles(&app))
                    .await
                    .map_err(|_| STORAGE)??;
            json!({"profiles":profiles})
        }
        StyleToolOperation::Apply { profile_id } => {
            let app = app.clone();
            let profile = profile_id.clone();
            let exists = tauri::async_runtime::spawn_blocking(move || {
                style_library::list_profiles(&app)
                    .map(|profiles| profiles.iter().any(|candidate| candidate.id == profile))
            })
            .await
            .map_err(|_| STORAGE)??;
            if !exists {
                return Err("STYLE_PROFILE_NOT_FOUND".into());
            }
            return Ok(StyleToolResult::DeferredPlan(
                json!({"actions":[],"styleProfileApply":{"profileId":profile_id}}),
            ));
        }
    };
    Ok(StyleToolResult::Receipt(receipt))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    fn fixture(max_rounds: usize, validation_images: usize) -> StyleFitJob {
        StyleFitJob {
            version: 1,
            id: Uuid::new_v4().to_string(),
            name: "Fixture".into(),
            status: JobStatus::Running,
            phase: Phase::Analyzing,
            created_at: now(),
            updated_at: now(),
            language: "en".into(),
            canvas_width: 1024,
            canvas_height: 1024,
            config: FitConfig {
                generator_model: "visible".into(),
                generator_effort: Some("high".into()),
                critic_model: "vision".into(),
                critic_effort: Some("high".into()),
                max_rounds,
                validation_images,
                threshold: 80,
            },
            references: vec![FitReference {
                id: Uuid::new_v4().to_string(),
                filename: format!("style-ref-{}.png", digest(b"ref")),
                role: ReferenceRole::GenerationReference,
                sha256: digest(b"ref"),
            }],
            instructions: String::new(),
            source_style: String::new(),
            feedback: String::new(),
            plan: None,
            analysis_usage: None,
            scene_usages: vec![],
            revisions: vec![],
            pending_prompt: None,
            rounds: vec![],
            best_round_id: None,
            validation_passed: false,
            fit_until_count: 0,
            validation_start: 0,
            error: None,
            failures: vec![],
            usage: JobUsage::default(),
        }
    }

    fn evaluation(dimensions: [u8; 5], content_pass: bool) -> Evaluation {
        Evaluation::from_critic(CriticResponse {
            content_pass,
            dimensions: Dimensions {
                materials: dimensions[0],
                lines: dimensions[1],
                forms: dimensions[2],
                color: dimensions[3],
                composition: dimensions[4],
            },
            observations: "Concrete visible differences.".into(),
            improvements: "Adjust marks and edges.".into(),
        })
        .unwrap()
    }
    fn passed() -> Evaluation {
        evaluation([4, 3, 4, 4, 3], true)
    }
    fn lower_pass() -> Evaluation {
        evaluation([3, 3, 4, 4, 4], true)
    }
    fn weak() -> Evaluation {
        evaluation([2, 2, 3, 4, 3], true)
    }

    fn completed_trial(
        kind: RoundKind,
        condition: Condition,
        prompt: &str,
        mut evaluation: Evaluation,
    ) -> FitRound {
        let mut round = FitRound::new(
            1,
            kind,
            condition,
            "private-scene-marker".into(),
            prompt.into(),
        );
        round.status = RoundStatus::Completed;
        round.asset_id = Some(round.id.clone());
        evaluation.observations = "private-critic-marker".into();
        round.evaluation = Some(evaluation);
        round
    }

    #[test]
    fn library_validation_exports_only_scores_and_uses_the_selected_input_condition() {
        let mut job = fixture(4, 2);
        job.references.push(FitReference {
            id: "heldout-original-id".into(),
            filename: "private-heldout-path.png".into(),
            role: ReferenceRole::HeldOutEvaluationReference,
            sha256: digest(b"holdout"),
        });
        let prompt = "private-prompt-marker";
        job.rounds = vec![
            completed_trial(RoundKind::Fit, Condition::References, prompt, passed()),
            completed_trial(
                RoundKind::Validation,
                Condition::References,
                prompt,
                lower_pass(),
            ),
            completed_trial(
                RoundKind::Validation,
                Condition::TextOnly,
                prompt,
                evaluation([4; 5], false),
            ),
            completed_trial(
                RoundKind::Validation,
                Condition::References,
                "another prompt",
                weak(),
            ),
        ];
        let selected = &job.rounds[0];
        let (state, record) =
            profile_validation(&job, selected, selected.evaluation.as_ref().unwrap());
        assert_eq!(state, "validated-with-references");
        assert_eq!(
            record,
            json!({
                "state": "validated-with-references", "condition": "references", "score": passed().score,
                "threshold": 80, "contentPass": true, "dimensions": passed().dimensions, "validationPassed": true,
                "referenceAssisted": "passed", "referenceAssistedScore": lower_pass().score,
                "referenceAssistedContentPass": true, "referenceAssistedChecks": 1,
                "textOnly": "failed", "textOnlyScore": 100.0, "textOnlyContentPass": false, "textOnlyChecks": 1
            })
        );
        let serial = serde_json::to_string(&record).unwrap();
        for private in [&job.id, &selected.id].into_iter().chain(
            job.references
                .iter()
                .flat_map(|reference| [&reference.id, &reference.filename, &reference.sha256]),
        ) {
            assert!(!serial.contains(private.as_str()));
        }
        assert!(!serial.contains("private-"));

        let selected = &job.rounds[2];
        assert_eq!(
            profile_validation(&job, selected, selected.evaluation.as_ref().unwrap()).0,
            "draft"
        );
        job.rounds[2].evaluation = Some(passed());
        let selected = &job.rounds[2];
        assert_eq!(
            profile_validation(&job, selected, selected.evaluation.as_ref().unwrap()).0,
            "validated-text-only"
        );

        job.rounds[1].evaluation = Some(weak());
        let reference_selected = &job.rounds[0];
        let (state, record) = profile_validation(
            &job,
            reference_selected,
            reference_selected.evaluation.as_ref().unwrap(),
        );
        assert_eq!(state, "draft");
        assert_eq!(record["referenceAssisted"], "failed");
        assert_eq!(record["textOnly"], "passed");
    }

    struct Fake {
        ratings: Mutex<VecDeque<Result<Evaluation, String>>>,
        revisions: Mutex<Vec<String>>,
        generated: Mutex<Vec<(RoundKind, Condition, String, String)>>,
        basis: Mutex<Vec<String>>,
    }
    impl Fake {
        fn new(ratings: Vec<Result<Evaluation, String>>) -> Self {
            Self {
                ratings: Mutex::new(ratings.into()),
                revisions: Mutex::new(vec!["third".into(), "second".into()]),
                generated: Mutex::new(vec![]),
                basis: Mutex::new(vec![]),
            }
        }
    }
    impl FitBackend for Fake {
        async fn plan(&self, _: &StyleFitJob) -> Result<(FitPlan, CallUsage), String> {
            Ok((
                FitPlan {
                    prompt: "first".into(),
                    scene: "At a pier".into(),
                    validation_scenes: vec![
                        "On a hill".into(),
                        "At a bakery".into(),
                        "At a pool".into(),
                        "In a greenhouse".into(),
                    ],
                },
                CallUsage::default(),
            ))
        }
        async fn revise(
            &self,
            _: &StyleFitJob,
            basis: &FitRound,
        ) -> Result<(String, CallUsage), String> {
            self.basis.lock().unwrap().push(basis.prompt.clone());
            Ok((
                self.revisions.lock().unwrap().pop().unwrap(),
                CallUsage::default(),
            ))
        }
        async fn independent_scene(&self, _: &StyleFitJob) -> Result<(String, CallUsage), String> {
            Ok(("At a new train depot".into(), CallUsage::default()))
        }
        async fn generate(
            &self,
            _: &StyleFitJob,
            round: &FitRound,
        ) -> Result<(Vec<u8>, CallUsage), String> {
            self.generated.lock().unwrap().push((
                round.kind,
                round.condition,
                round.scene.clone(),
                round.prompt.clone(),
            ));
            Ok((vec![1, 2, 3], CallUsage::default()))
        }
        async fn evaluate(
            &self,
            _: &StyleFitJob,
            _: &FitRound,
        ) -> Result<(Evaluation, CallUsage), String> {
            self.ratings
                .lock()
                .unwrap()
                .pop_front()
                .unwrap()
                .map(|rating| (rating, CallUsage::default()))
        }
    }

    #[tokio::test]
    async fn independent_reference_pass_and_text_diagnostic_are_separate() {
        let directory = TaskDirectory::create().unwrap();
        let mut job = fixture(4, 2);
        let fake = Fake::new(vec![Ok(passed()), Ok(passed()), Ok(weak())]);
        drive_job(directory.path(), &mut job, &fake).await.unwrap();
        assert_eq!(job.status, JobStatus::Completed);
        assert!(job.validation_passed);
        let calls = fake.generated.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[1].1, Condition::References);
        assert_eq!(calls[2].1, Condition::TextOnly);
        assert!(calls.iter().all(|call| call.3 == "first"));
        assert_eq!(
            calls
                .iter()
                .map(|call| &call.2)
                .collect::<HashSet<_>>()
                .len(),
            3
        );
    }

    #[tokio::test]
    async fn verification_failure_refines_within_global_budget() {
        let directory = TaskDirectory::create().unwrap();
        let mut job = fixture(4, 2);
        let fake = Fake::new(vec![
            Ok(passed()),
            Ok(weak()),
            Ok(lower_pass()),
            Ok(passed()),
        ]);
        drive_job(directory.path(), &mut job, &fake).await.unwrap();
        assert_eq!(job.status, JobStatus::Completed);
        assert_eq!(job.best().unwrap().prompt, "second");
        assert_eq!(job.rounds[0].prompt, "first");
        let calls = fake.generated.lock().unwrap();
        assert_eq!(calls.len(), 4);
        assert_eq!(calls[1].0, RoundKind::Validation);
        assert_eq!(calls[3].0, RoundKind::Validation);
        assert_eq!(calls[1].1, Condition::References);
        assert_eq!(calls[3].1, Condition::References);
        assert_ne!(calls[1].2, calls[3].2);
    }

    #[tokio::test]
    async fn regression_retains_old_basis_until_better_candidate() {
        let directory = TaskDirectory::create().unwrap();
        let mut job = fixture(3, 1);
        let nearly = evaluation([3, 3, 3, 3, 4], true);
        let worse = evaluation([1, 2, 3, 4, 3], true);
        let fake = Fake::new(vec![Ok(nearly), Ok(worse), Ok(lower_pass()), Ok(passed())]);
        drive_job(directory.path(), &mut job, &fake).await.unwrap();
        assert_eq!(*fake.basis.lock().unwrap(), vec!["first", "first"]);
        assert_eq!(job.status, JobStatus::Completed);
        assert_eq!(job.best().unwrap().prompt, "third");
    }

    #[tokio::test]
    async fn failed_evaluation_recovers_saved_sample_without_second_generation() {
        let directory = TaskDirectory::create().unwrap();
        let mut job = fixture(2, 1);
        let fake = Fake::new(vec![Err(CANCELLED.into()), Ok(passed()), Ok(passed())]);
        let error = drive_job(directory.path(), &mut job, &fake)
            .await
            .unwrap_err();
        assert!(round_asset_exists(directory.path(), &job.rounds[0].id));
        job.fail(&error, directory.path());
        save_job(directory.path(), &mut job).unwrap();
        let mut restored = read_job(directory.path(), &job.id).unwrap();
        assert_eq!(restored.status, JobStatus::Cancelled);
        let original = restored.rounds[0].id.clone();
        restored.status = JobStatus::Running;
        restored.error = None;
        drive_job(directory.path(), &mut restored, &fake)
            .await
            .unwrap();
        assert_eq!(restored.status, JobStatus::Completed);
        assert_eq!(restored.rounds[0].id, original);
        assert_eq!(restored.rounds[0].failures.len(), 1);
        assert_eq!(fake.generated.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn exhausted_verification_budget_does_not_start_unverifiable_fit() {
        let directory = TaskDirectory::create().unwrap();
        let mut job = fixture(4, 1);
        let fake = Fake::new(vec![Ok(passed()), Ok(weak())]);
        drive_job(directory.path(), &mut job, &fake).await.unwrap();
        assert_eq!(job.status, JobStatus::Exhausted);
        assert!(!job.validation_passed);
        assert_eq!(job.best().unwrap().prompt, "first");
        assert_eq!(fake.generated.lock().unwrap().len(), 2);
    }

    #[test]
    fn project_path_reopens_and_save_as_snapshot_has_distinct_worker() {
        let directory = TaskDirectory::create().unwrap();
        let root = directory.path();
        let workspace = Uuid::new_v4().to_string();
        let other_workspace = Uuid::new_v4().to_string();
        let book = root.join("book.scproj");
        let copy = root.join("copy.scproj");
        fs::write(&book, b"book").unwrap();
        fs::write(&copy, b"copy").unwrap();
        let source_scope = scope_key(&workspace, Some(book.to_str().unwrap())).unwrap();
        assert_eq!(
            source_scope,
            scope_key(&other_workspace, Some(book.to_str().unwrap())).unwrap()
        );
        assert_ne!(
            scope_key(&workspace, None).unwrap(),
            scope_key(&other_workspace, None).unwrap()
        );
        let target_scope = scope_key(&workspace, Some(copy.to_str().unwrap())).unwrap();
        let mut source_job = fixture(4, 2);
        let source = job_dir(root, &source_job.id).unwrap();
        ensure_dir(&source).unwrap();
        write_asset(
            &source
                .join(REFERENCE_DIRECTORY)
                .join(&source_job.references[0].filename),
            b"ref",
        )
        .unwrap();
        save_job(&source, &mut source_job).unwrap();
        associate(root, &source_scope, &source_job.id).unwrap();
        let _lease = try_lock_file(&source.join("worker.lock")).unwrap().unwrap();
        fork_job(root, &target_scope, &source_job.id).unwrap();
        let ids = known_ids(root, &target_scope).unwrap();
        assert_eq!(ids.len(), 1);
        assert_ne!(ids[0], source_job.id);
        let child = job_dir(root, &ids[0]).unwrap();
        assert_eq!(read_job(&child, &ids[0]).unwrap().status, JobStatus::Failed);
        assert_eq!(
            read_job(&source, &source_job.id).unwrap().status,
            JobStatus::Running
        );
        assert!(try_lock_file(&child.join("worker.lock")).unwrap().is_some());
        assert_eq!(
            load_recover(&source, &source_job.id).unwrap().status,
            JobStatus::Running
        );
    }

    #[test]
    fn scoped_attachment_and_score_gates_are_enforced() {
        let name = |value: &str| format!("style-ref-{}.png", digest(value.as_bytes()));
        let stored = vec![name("stored")];
        let attachments = vec![name("attached")];
        assert_eq!(
            select_tool_references(&stored, &attachments, None).unwrap(),
            attachments
        );
        assert!(select_tool_references(&stored, &attachments, Some(vec![name("other")])).is_err());
        assert_eq!(
            select_tool_references(
                &stored,
                &attachments,
                Some(vec![stored[0].clone(), attachments[0].clone()])
            )
            .unwrap()
            .len(),
            2
        );
        let high_but_critical_failure = evaluation([4, 2, 4, 4, 4], true);
        assert!(high_but_critical_failure.score >= 80.0);
        assert!(!high_but_critical_failure.passes(80));
        assert!(!evaluation([4; 5], false).passes(80));
        assert!(Evaluation::from_critic(CriticResponse {
            content_pass: true,
            dimensions: Dimensions {
                materials: 4,
                lines: 4,
                forms: 4,
                color: 4,
                composition: 4
            },
            observations: "".into(),
            improvements: "x".into()
        })
        .is_err());
    }

    #[tokio::test]
    async fn mutated_persisted_references_or_samples_cannot_be_reused() {
        let directory = TaskDirectory::create().unwrap();
        let mut job = fixture(2, 1);
        let reference_path = directory
            .path()
            .join(REFERENCE_DIRECTORY)
            .join(&job.references[0].filename);
        write_asset(&reference_path, b"ref").unwrap();
        verify_reference_snapshot(directory.path(), &job.references).unwrap();
        fs::write(&reference_path, b"changed").unwrap();
        assert_eq!(
            verify_reference_snapshot(directory.path(), &job.references).unwrap_err(),
            "STYLE_FIT_REFERENCE_CHANGED"
        );

        let fake = Fake::new(vec![Err(CANCELLED.into()), Ok(passed())]);
        let error = drive_job(directory.path(), &mut job, &fake)
            .await
            .unwrap_err();
        job.fail(&error, directory.path());
        let sample = round_asset_path(directory.path(), &job.rounds[0].id);
        fs::write(sample, b"changed sample").unwrap();
        assert_eq!(
            drive_job(directory.path(), &mut job, &fake)
                .await
                .unwrap_err(),
            "STYLE_FIT_ASSET_CHANGED"
        );
        assert_eq!(fake.generated.lock().unwrap().len(), 1);
    }
}
