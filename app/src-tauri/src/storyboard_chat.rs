use crate::agy_chat::AgySession;
use crate::chat_followups::{followup_input, ChatFollowups};
use crate::codex_app_server::{
    open_storyboard_codex, tool_text, validate_model_choice, ChatTokenUsage, CodexSession,
    DynamicTurnOutcome, RegisteredToolCall, RegisteredToolHandler, StoryboardCodex,
};
use crate::codex_image_edit::{
    prepare_chat_candidate_image, prepare_chat_reference_images, prepare_chat_region_image,
    valid_refined_scene, MAX_REFINEMENT_SCENE_UNITS,
};
use crate::conversation_store::{
    load_native_history, load_native_history_suffix, save_native_history, NativeHistory,
};
use crate::editor_context::{
    project_editor_context, EditorContextPart, EditorContextRequest, EditorContextScope,
};
use crate::editor_tools::{
    describe_editor_tools, manuscript_chunk, parse_tool_call, prepare_auto_refine_plan,
    restyle_attachment_filenames, take_target_scene_edits, tool_specs, EditorHistoryDetail,
    EditorToolCall, ManuscriptSource,
};
use crate::project_manager::ProjectManager;
use crate::project_model::{
    has_story_title, story_region_text, PageClearContent, PageLayoutPreset, PageRegionEdit,
    PageTextRole, ProjectState,
};
use crate::project_operations::{active_project_from_app, require_workspace};
use crate::project_storage;
use crate::storyboard_assets::{
    chat_page_sources, chat_region_source, preview_png, project_page_ids, style_page_sources,
    valid_character_text, validate_attachment_names, MAX_CHARACTERS, MAX_CHAT_ATTACHMENTS,
    MAX_SOURCE_UNITS,
};
use crate::storyboard_jobs::{run_project_job, valid_id, TaskDirectory};
use crate::storyboard_page_feedback::{
    resolve_chat_page_plan, ModelPageFeedback, PageFeedbackMode, StoryboardPageFeedbackResult,
};
use crate::storyboard_prompt::{
    compact_replay, initial_editor_context, manuscript_descriptor, EDITOR_INSTRUCTIONS,
};
use crate::storybook_editor_bridge::{live_editor_request, EditorRequestKind};
use crate::style_fit::{execute_style_tool, StyleToolContext, StyleToolResult};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;
use tokio::time::{Duration, Instant};
use uuid::Uuid;

const CHAT_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_IDLE_THREADS: usize = 8;
const CHAT_IDLE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const CHAT_CLEANUP_INTERVAL: Duration = Duration::from_secs(30);
const MAX_HISTORY: usize = 32;
const MAX_HISTORY_BYTES: usize = 4_000_000;
const MAX_CHAT_MESSAGE_UNITS: usize = 16_000;
const MAX_CONTEXT_BYTES: usize = 4_000_000;
const MAX_REPLY_BYTES: usize = 1_600_000;
const MAX_ACTION_BATCH_UNITS: usize = 512_000;
const MAX_ILLUSTRATION_DIRECTION_UNITS: usize = 8_000;
const MAX_CHARACTER_DESIGN_DIRECTION_UNITS: usize = 8_000;
const INVALID_RESPONSE: &str = "CODEX_INVALID_RESPONSE";

#[derive(Clone, Serialize)]
struct Exchange {
    provider: ChatProvider,
    model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
    user: String,
    assistant: String,
    #[serde(rename = "proposedActions", skip_serializing_if = "Vec::is_empty")]
    proposed_actions: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<StoryboardChatTarget>,
    #[serde(rename = "revealTarget", skip_serializing_if = "Option::is_none")]
    reveal_target: Option<StoryboardChatTarget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    clarification: Option<ChatClarification>,
    #[serde(rename = "pageFeedback", skip_serializing_if = "Option::is_none")]
    page_feedback: Option<StoryboardPageFeedbackResult>,
    #[serde(rename = "pageFeedbackPageId", skip_serializing_if = "Option::is_none")]
    page_feedback_page_id: Option<String>,
    #[serde(rename = "characterDesign", skip_serializing_if = "Option::is_none")]
    character_design: Option<CharacterDesign>,
    #[serde(
        rename = "characterExtraction",
        skip_serializing_if = "Option::is_none"
    )]
    character_extraction: Option<CharacterExtraction>,
    #[serde(rename = "styleReferences", skip_serializing_if = "Option::is_none")]
    style_references: Option<StyleReferencePlan>,
    #[serde(rename = "styleDesign", skip_serializing_if = "Option::is_none")]
    style_design: Option<StyleDesign>,
    #[serde(rename = "styleProfileApply", skip_serializing_if = "Option::is_none")]
    style_profile_apply: Option<StyleProfileApply>,
    #[serde(rename = "attachmentFilenames", skip_serializing_if = "Vec::is_empty")]
    attachment_filenames: Vec<String>,
    #[serde(rename = "projectRevision")]
    revision: String,
    #[serde(rename = "requestId", skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    usage: Option<ChatTokenUsage>,
    #[serde(
        rename = "previousEditorExecution",
        skip_serializing_if = "Option::is_none"
    )]
    previous_execution: Option<Value>,
}

fn trim_recent_history(history: &mut VecDeque<Value>) {
    while history.len() > MAX_HISTORY
        || (history.len() > 1
            && serde_json::to_vec(history).is_ok_and(|encoded| encoded.len() > MAX_HISTORY_BYTES))
    {
        history.pop_front();
    }
}

fn validate_loaded_history(
    archive: NativeHistory,
    conversation_id: &str,
) -> Result<VecDeque<Value>, String> {
    if archive.entries.len() as u64 > archive.completed_exchanges
        || (archive.entries.is_empty() && archive.completed_exchanges != 0)
    {
        return Err("STORYBOARD_CONVERSATION_CORRUPT".into());
    }
    // History is dialogue data. Preserve the exact native response, including
    // result-only crop/feedback metadata, without interpreting it as a tool plan
    // or relaxing the stricter deserializers used for current model tool calls.
    for entry in &archive.entries {
        if !matches!(entry["provider"].as_str(), Some("codex" | "agy"))
            || !entry["model"].is_string()
            || !entry["user"]
                .as_str()
                .is_some_and(|text| valid_direction(text, MAX_CHAT_MESSAGE_UNITS))
            || !entry["assistant"]
                .as_str()
                .is_some_and(|text| text.len() <= 24_000 && !text.contains('\0'))
            || !entry["projectRevision"]
                .as_str()
                .is_some_and(|revision| !revision.is_empty() && revision.len() <= 128)
            || !entry["requestId"]
                .as_str()
                .is_some_and(|id| valid_id(id, 128))
            || entry.get("outcome").is_some()
            || entry.get("seq").is_some()
            || entry
                .get("proposedActions")
                .is_some_and(|actions| !actions.is_array())
            || entry
                .get("previousEditorExecution")
                .is_some_and(|receipt| !valid_execution_receipt(receipt, conversation_id))
        {
            return Err("STORYBOARD_CONVERSATION_CORRUPT".into());
        }
    }
    Ok(archive.entries.into())
}

/// Stable sequence numbers describe the logical conversation independently of
/// either provider's native session. The recent suffix stays in memory. Older
/// entries of a durable conversation are read only for an explicit history query.
#[derive(Clone, Copy)]
struct RetainedHistory<'a> {
    exchanges: &'a VecDeque<Value>,
    completed_exchanges: u64,
    durable: bool,
}

impl<'a> RetainedHistory<'a> {
    fn new(exchanges: &'a VecDeque<Value>, completed_exchanges: u64, durable: bool) -> Self {
        Self {
            exchanges,
            completed_exchanges,
            durable,
        }
    }

    fn oldest_retained_sequence(&self) -> Option<u64> {
        (!self.exchanges.is_empty()).then(|| {
            self.completed_exchanges
                .saturating_sub(self.exchanges.len() as u64)
                + 1
        })
    }

    fn oldest_available_sequence(&self) -> Option<u64> {
        if self.durable && self.completed_exchanges > 0 {
            Some(1)
        } else {
            self.oldest_retained_sequence()
        }
    }

    fn sequenced(&self) -> impl Iterator<Item = (u64, &'a Value)> + '_ {
        let first = self.oldest_retained_sequence().unwrap_or_default();
        self.exchanges
            .iter()
            .enumerate()
            .map(move |(index, exchange)| (first + index as u64, exchange))
    }

    fn retained_entry(&self, sequence: u64) -> Option<&Value> {
        let index = sequence.checked_sub(self.oldest_retained_sequence()?)?;
        self.exchanges.get(usize::try_from(index).ok()?)
    }

    fn range(&self) -> Option<Value> {
        Some(
            json!({"oldestSeq":self.oldest_available_sequence()?,"latestSeq":self.completed_exchanges}),
        )
    }

    fn entry(&self, exchange: &Value, latest_receipt: Option<&Value>) -> Value {
        let mut entry = exchange.clone();
        if let Some(request_id) = exchange["requestId"].as_str() {
            let matches = |receipt: &Value| receipt["requestId"].as_str() == Some(request_id);
            // An execution receipt belongs to the request whose ID it names,
            // even when it was received before the following logical exchange.
            if let Some(receipt) = latest_receipt
                .filter(|receipt| matches(receipt))
                .or_else(|| {
                    self.exchanges
                        .iter()
                        .rev()
                        .filter_map(|exchange| exchange.get("previousEditorExecution"))
                        .find(|receipt| matches(receipt))
                })
            {
                entry["outcome"] = receipt.clone();
            }
        }
        entry
    }

    fn replay_after(&self, received_through: Option<u64>) -> Option<Value> {
        let after = received_through.unwrap_or(0);
        let entries: Vec<_> = self
            .sequenced()
            .filter(|(sequence, _)| *sequence > after)
            // The latest receipt has its own top-level field. Earlier actual
            // outcomes can be recovered from retained exchange receipts.
            .map(|(sequence, exchange)| (sequence, self.entry(exchange, None)))
            .collect();
        if entries.is_empty() {
            return None;
        }
        let mut replay = compact_replay(&entries);
        if self
            .oldest_retained_sequence()
            .is_some_and(|oldest| oldest > after.saturating_add(1))
        {
            replay["omittedOlder"] = json!(true);
        }
        Some(replay)
    }

    fn inspect(
        &self,
        sequences: Option<&[u64]>,
        after_sequence: Option<u64>,
        limit: usize,
        detail: EditorHistoryDetail,
        latest_receipt: Option<&Value>,
        archive: Option<(&str, &dyn Fn() -> Result<Option<NativeHistory>, String>)>,
    ) -> Result<Value, String> {
        let oldest = self.oldest_available_sequence().unwrap_or(1);
        let latest = self.completed_exchanges;
        let chosen: Vec<u64> = if let Some(sequences) = sequences {
            if sequences
                .iter()
                .any(|sequence| !(oldest..=latest).contains(sequence))
            {
                return Err("EDITOR_HISTORY_UNAVAILABLE".into());
            }
            sequences.to_vec()
        } else if limit == 0 || latest < oldest {
            Vec::new()
        } else if let Some(after) = after_sequence {
            if after >= latest {
                Vec::new()
            } else {
                (oldest.max(after + 1)..=latest).take(limit).collect()
            }
        } else {
            (oldest.max(latest.saturating_sub(limit as u64 - 1))..=latest).collect()
        };
        // Only a deliberate read that reaches outside the bounded in-memory
        // suffix loads the older archive. The full local archive is transient;
        // only the requested sequences are returned to either provider.
        if chosen
            .iter()
            .any(|sequence| self.retained_entry(*sequence).is_none())
        {
            let (conversation_id, load) = archive
                .filter(|_| self.durable)
                .ok_or("EDITOR_HISTORY_UNAVAILABLE")?;
            let archive = load()?.ok_or("STORYBOARD_THREAD_EXPIRED")?;
            if archive.completed_exchanges != latest || archive.entries.len() as u64 != latest {
                return Err("EDITOR_HISTORY_UNAVAILABLE".into());
            }
            let exchanges = validate_loaded_history(archive, conversation_id)?;
            let complete = RetainedHistory::new(&exchanges, latest, true);
            return complete.inspect(
                sequences,
                after_sequence,
                limit,
                detail,
                latest_receipt,
                None,
            );
        }
        let mut entries = Vec::new();
        for sequence in &chosen {
            let exchange = self
                .retained_entry(*sequence)
                .ok_or("EDITOR_HISTORY_UNAVAILABLE")?;
            let mut entry = self.entry(exchange, latest_receipt);
            match detail {
                EditorHistoryDetail::Full => {
                    entry["seq"] = json!(sequence);
                    entries.push(entry);
                }
                EditorHistoryDetail::Compact => {
                    // A tool request names an exact retained set, unlike the
                    // automatically bounded replay window. Compact each entry
                    // individually so requested sequences cannot be dropped.
                    let compact = compact_replay(&[(*sequence, entry)]);
                    let entry = compact["entries"]
                        .as_array()
                        .and_then(|items| items.first())
                        .cloned()
                        .ok_or(INVALID_RESPONSE)?;
                    entries.push(entry);
                }
            }
        }
        let mut result = self.range().unwrap_or_else(|| json!({}));
        result["entries"] = json!(entries);
        if sequences.is_none() {
            if let Some(last) = chosen.last().filter(|sequence| **sequence < latest) {
                result["nextAfterSeq"] = json!(last);
            }
            if after_sequence.is_some_and(|after| {
                self.oldest_available_sequence()
                    .is_some_and(|oldest| oldest > after.saturating_add(1))
            }) {
                result["omittedOlder"] = json!(true);
            }
        }
        Ok(result)
    }
}

#[derive(Clone, Copy)]
struct DialogueReplay<'a> {
    history: RetainedHistory<'a>,
    received_through: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum ChatProvider {
    Codex,
    Agy,
}

impl ChatProvider {
    fn parse(provider: Option<&str>) -> Result<Self, String> {
        match provider {
            None | Some("codex") => Ok(Self::Codex),
            Some("agy") => Ok(Self::Agy),
            _ => Err("AI_PROVIDER_INVALID".into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Agy => "agy",
        }
    }
}

enum NativeChatTransport {
    Codex {
        codex: StoryboardCodex,
        thread_id: String,
        tool_names: HashSet<String>,
    },
    Agy(AgySession),
    #[cfg(test)]
    Test,
}

struct NativeChatSession {
    transport: NativeChatTransport,
    _directory: TaskDirectory,
    model: String,
    last_effort: Option<String>,
    runtime_generation: u64,
    completed_exchanges: u64,
    last_used: Instant,
}

impl NativeChatSession {
    async fn start(
        provider: ChatProvider,
        workspace: &Path,
        model: &str,
        effort: Option<&str>,
    ) -> Result<Self, String> {
        let directory = TaskDirectory::create()?;
        let specs = tool_specs();
        let runtime_generation = crate::ai_runtime::runtime_generation(provider.as_str());
        let transport = match provider {
            ChatProvider::Codex => {
                let tool_names = specs
                    .iter()
                    .filter_map(|spec| spec["name"].as_str().map(str::to_owned))
                    .collect();
                let mut codex = open_storyboard_codex(directory.path(), false).await?;
                let thread_id = codex
                    .start_thread_with_tools(directory.path(), model, EDITOR_INSTRUCTIONS, specs)
                    .await?;
                NativeChatTransport::Codex {
                    codex,
                    thread_id,
                    tool_names,
                }
            }
            ChatProvider::Agy => NativeChatTransport::Agy(
                AgySession::start(
                    directory.path(),
                    workspace,
                    model,
                    EDITOR_INSTRUCTIONS,
                    &specs,
                )
                .await?,
            ),
        };
        Ok(Self {
            transport,
            _directory: directory,
            model: model.to_owned(),
            last_effort: effort.map(str::to_owned),
            runtime_generation,
            completed_exchanges: 0,
            last_used: Instant::now(),
        })
    }

    fn reusable(&self, provider: ChatProvider, model: &str, effort: Option<&str>) -> bool {
        self.model == model
            && (provider == ChatProvider::Agy || effort.is_some() || self.last_effort.is_none())
            && self.is_current(provider)
    }

    fn is_current(&self, provider: ChatProvider) -> bool {
        self.runtime_generation == crate::ai_runtime::runtime_generation(provider.as_str())
            && self.last_used.elapsed() < CHAT_IDLE_TIMEOUT
    }

    async fn run_dynamic_turn(
        &mut self,
        model: &str,
        effort: Option<&str>,
        input: Vec<Value>,
        handler: &mut impl RegisteredToolHandler,
        followups: &ChatFollowups,
    ) -> Result<DynamicTurnOutcome, String> {
        match &mut self.transport {
            NativeChatTransport::Codex {
                codex,
                thread_id,
                tool_names,
            } => {
                codex
                    .session
                    .run_dynamic_turn(
                        thread_id,
                        model,
                        effort,
                        input,
                        tool_names,
                        handler,
                        Some(followups),
                    )
                    .await
            }
            NativeChatTransport::Agy(agy) => agy.run_dynamic_turn(input, handler).await,
            #[cfg(test)]
            NativeChatTransport::Test => {
                unreachable!("session-state fixture is not a model client")
            }
        }
    }
}

#[derive(Default)]
struct NativeChatSessions {
    codex: Option<NativeChatSession>,
    agy: Option<NativeChatSession>,
}

impl NativeChatSessions {
    fn slot(&mut self, provider: ChatProvider) -> &mut Option<NativeChatSession> {
        match provider {
            ChatProvider::Codex => &mut self.codex,
            ChatProvider::Agy => &mut self.agy,
        }
    }

    fn close_idle(&mut self) {
        for provider in [ChatProvider::Codex, ChatProvider::Agy] {
            let session = self.slot(provider);
            if session
                .as_ref()
                .is_some_and(|session| !session.is_current(provider))
            {
                *session = None;
            }
        }
    }
}

struct ChatThread {
    id: String,
    history: VecDeque<Value>,
    completed_exchanges: u64,
    durable: bool,
    active_turn: Option<Uuid>,
    sessions: NativeChatSessions,
    closed: Option<oneshot::Sender<()>>,
    followups: Option<(String, Arc<ChatFollowups>)>,
}

impl ChatThread {
    fn new(id: String, archive: Option<NativeHistory>) -> Result<Self, String> {
        let durable = archive.is_some();
        let completed_exchanges = archive
            .as_ref()
            .map_or(0, |history| history.completed_exchanges);
        let mut history = archive
            .map(|archive| validate_loaded_history(archive, &id))
            .transpose()?
            .unwrap_or_default();
        trim_recent_history(&mut history);
        Ok(Self {
            id,
            history,
            completed_exchanges,
            durable,
            active_turn: None,
            sessions: NativeChatSessions::default(),
            closed: None,
            followups: None,
        })
    }
}

#[derive(Default)]
struct Conversations {
    workspace_id: String,
    threads: VecDeque<ChatThread>,
}

#[derive(Default)]
pub struct StoryboardChats(Mutex<Conversations>, AtomicBool);

struct ChatTurn<'a> {
    chats: &'a StoryboardChats,
    workspace_id: &'a str,
    thread_id: String,
    turn_id: Uuid,
    history: VecDeque<Value>,
    completed_exchanges: u64,
    durable: bool,
    provider: ChatProvider,
    session: Option<NativeChatSession>,
    closed: Option<oneshot::Receiver<()>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Hash, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum StoryboardChatTarget {
    Page {
        id: String,
    },
    Region {
        #[serde(rename = "pageId")]
        page_id: String,
        id: String,
    },
    Character {
        id: String,
    },
    Style,
    Script,
}

impl StoryboardChatTarget {
    fn exists(&self, context: &Value) -> bool {
        match self {
            Self::Page { id } => editable_page(context, id).is_some(),
            Self::Region { page_id, id } => editor_region(context, page_id, id).is_some(),
            Self::Character { id } => character_card(context, id).is_some(),
            Self::Style | Self::Script => true,
        }
    }

    fn contains(&self, target: &Self) -> bool {
        self == target
            || matches!((self, target), (Self::Page { id }, Self::Region { page_id, .. }) if id == page_id)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoryboardChatPageFeedback {
    mode: PageFeedbackMode,
    #[serde(default)]
    page_id: Option<String>,
    #[serde(default)]
    region_id: Option<String>,
    illustration_scene: Option<String>,
    #[serde(default)]
    candidate_image: Option<String>,
    #[serde(default)]
    candidate_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ModelChatPageFeedback {
    page_id: String,
    plan: ModelPageFeedback,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatClarification {
    question: String,
    options: Vec<ClarificationOption>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum ClarificationOptionKind {
    Answer,
    Target,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClarificationOption {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<ClarificationOptionKind>,
    label: String,
    answer: String,
    target: Option<StoryboardChatTarget>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChatResolution {
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<StoryboardChatTarget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reveal_target: Option<StoryboardChatTarget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    clarification: Option<ChatClarification>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page_feedback: Option<StoryboardPageFeedbackResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page_feedback_page_id: Option<String>,
}

impl StoryboardChats {
    fn close_idle(&self, active_workspace: Option<&str>) {
        if let Ok(mut conversations) = self.0.lock() {
            if Some(conversations.workspace_id.as_str()) != active_workspace {
                // Dropping a busy thread's close sender also terminates its active turn.
                conversations.threads.clear();
                conversations.workspace_id = active_workspace.unwrap_or_default().to_owned();
            } else {
                for thread in &mut conversations.threads {
                    if thread.active_turn.is_none() {
                        thread.sessions.close_idle();
                    }
                }
            }
        }
    }

    fn start_monitor(&self, app: &AppHandle) {
        if self.1.swap(true, Ordering::AcqRel) {
            return;
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut workspace = app.state::<ProjectManager>().active_workspace.subscribe();
            let mut check = tokio::time::interval(CHAT_CLEANUP_INTERVAL);
            loop {
                tokio::select! {
                    changed = workspace.changed() => {
                        if changed.is_err() { break; }
                    }
                    _ = check.tick() => (),
                }
                let active = workspace.borrow().clone();
                app.state::<StoryboardChats>().close_idle(active.as_deref());
            }
        });
    }

    fn close(&self, workspace_id: &str, thread_id: &str) -> Result<(), String> {
        let mut conversations = self.0.lock().map_err(|_| "CODEX_REQUEST_FAILED")?;
        if conversations.workspace_id == workspace_id {
            conversations
                .threads
                .retain(|thread| thread.id != thread_id);
        }
        Ok(())
    }

    fn append_followup(
        &self,
        workspace_id: &str,
        request_id: &str,
        message: String,
    ) -> Result<(), String> {
        let conversations = self.0.lock().map_err(|_| "CODEX_REQUEST_FAILED")?;
        if conversations.workspace_id != workspace_id {
            return Err("STORYBOARD_FOLLOWUP_NOT_ACTIVE".into());
        }
        let inbox = conversations
            .threads
            .iter()
            .filter_map(|thread| thread.followups.as_ref())
            .find_map(|(active, inbox)| (active == request_id).then_some(inbox))
            .ok_or("STORYBOARD_FOLLOWUP_NOT_ACTIVE")?;
        inbox.append(message)
    }

    #[cfg(test)]
    fn begin<'a>(
        &'a self,
        workspace_id: &'a str,
        thread_id: Option<String>,
    ) -> Result<ChatTurn<'a>, String> {
        self.begin_for_provider(workspace_id, thread_id, ChatProvider::Codex, |_| Ok(None))
    }

    fn begin_for_provider<'a>(
        &'a self,
        workspace_id: &'a str,
        thread_id: Option<String>,
        provider: ChatProvider,
        restore: impl FnOnce(&str) -> Result<Option<NativeHistory>, String>,
    ) -> Result<ChatTurn<'a>, String> {
        let mut conversations = self.0.lock().map_err(|_| "CODEX_REQUEST_FAILED")?;
        if conversations.workspace_id != workspace_id {
            conversations.workspace_id = workspace_id.to_string();
            conversations.threads.clear();
        }
        let threads = &mut conversations.threads;
        let existing = thread_id
            .as_deref()
            .and_then(|id| threads.iter().position(|thread| thread.id == id));
        let mut thread = if let Some(index) = existing {
            if threads[index].active_turn.is_some() {
                return Err("STORYBOARD_REQUEST_BUSY".to_string());
            }
            threads.remove(index).ok_or("STORYBOARD_THREAD_EXPIRED")?
        } else if let Some(id) = thread_id {
            // An explicit ID missing from memory must name an existing, scoped
            // durable conversation. The old thread-less API remains ephemeral.
            if !Uuid::parse_str(&id).is_ok_and(|uuid| uuid.to_string() == id) {
                return Err("STORYBOARD_THREAD_EXPIRED".into());
            }
            let archive = restore(&id)?.ok_or("STORYBOARD_THREAD_EXPIRED")?;
            ChatThread::new(id, Some(archive))?
        } else {
            ChatThread::new(Uuid::new_v4().to_string(), None)?
        };
        let (closed_sender, closed_receiver) = oneshot::channel();
        let turn_id = Uuid::new_v4();
        let turn = ChatTurn {
            chats: self,
            workspace_id,
            thread_id: thread.id.clone(),
            turn_id,
            history: thread.history.clone(),
            completed_exchanges: thread.completed_exchanges,
            durable: thread.durable,
            provider,
            session: thread.sessions.slot(provider).take(),
            closed: Some(closed_receiver),
        };
        threads.push_back(ChatThread {
            active_turn: Some(turn_id),
            closed: Some(closed_sender),
            ..thread
        });
        Ok(turn)
    }
}

impl ChatTurn<'_> {
    fn register_followups(
        &self,
        request_id: &str,
        initial: &str,
    ) -> Result<Arc<ChatFollowups>, String> {
        let mut conversations = self.chats.0.lock().map_err(|_| "CODEX_REQUEST_FAILED")?;
        if conversations.workspace_id != self.workspace_id {
            return Err("PROJECT_CHANGED".into());
        }
        if conversations
            .threads
            .iter()
            .filter_map(|thread| thread.followups.as_ref())
            .any(|(active, _)| active == request_id)
        {
            return Err("STORYBOARD_REQUEST_INVALID".into());
        }
        let thread = conversations
            .threads
            .iter_mut()
            .find(|thread| thread.id == self.thread_id && thread.active_turn == Some(self.turn_id))
            .ok_or("STORYBOARD_THREAD_EXPIRED")?;
        let inbox = Arc::new(ChatFollowups::new(
            MAX_CHAT_MESSAGE_UNITS.saturating_sub(initial.encode_utf16().count()),
            !initial.is_empty(),
        ));
        thread.followups = Some((request_id.to_owned(), inbox.clone()));
        Ok(inbox)
    }

    #[cfg(test)]
    fn record(
        &self,
        user: String,
        result: &ChatReply,
        revision: &str,
        attachments: &[String],
    ) -> Result<(), String> {
        self.record_completed(
            user,
            result,
            revision,
            attachments,
            None,
            None,
            None,
            None,
            |_| Ok(()),
        )
    }

    fn record_completed(
        &self,
        user: String,
        result: &ChatReply,
        revision: &str,
        attachments: &[String],
        request_id: Option<&str>,
        previous_execution: Option<Value>,
        usage: Option<ChatTokenUsage>,
        mut session: Option<NativeChatSession>,
        save: impl FnOnce(&NativeHistory) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut conversations = self.chats.0.lock().map_err(|_| "CODEX_REQUEST_FAILED")?;
        if conversations.workspace_id != self.workspace_id {
            return Err("PROJECT_CHANGED".to_string());
        }
        let thread = conversations
            .threads
            .iter_mut()
            .find(|thread| thread.id == self.thread_id && thread.active_turn == Some(self.turn_id))
            .ok_or("STORYBOARD_THREAD_EXPIRED")?;
        if thread.completed_exchanges != self.completed_exchanges {
            return Err("STORYBOARD_THREAD_EXPIRED".into());
        }
        let completed_exchanges = thread
            .completed_exchanges
            .checked_add(1)
            .ok_or("CODEX_REQUEST_FAILED")?;
        let model = session
            .as_ref()
            .map_or_else(String::new, |session| session.model.clone());
        let effort = session
            .as_ref()
            .and_then(|session| session.last_effort.clone());
        let exchange = serde_json::to_value(Exchange {
            provider: self.provider,
            model,
            effort,
            user,
            assistant: result.reply.clone(),
            proposed_actions: result.actions.clone(),
            target: result.resolution.target.clone(),
            reveal_target: result.resolution.reveal_target.clone(),
            clarification: result.resolution.clarification.clone(),
            page_feedback: result.resolution.page_feedback.clone(),
            page_feedback_page_id: result.resolution.page_feedback_page_id.clone(),
            character_design: result.character_design.clone(),
            character_extraction: result.character_extraction.clone(),
            style_references: result.style_references.clone(),
            style_design: result.style_design.clone(),
            style_profile_apply: result.style_profile_apply.clone(),
            attachment_filenames: attachments.to_vec(),
            revision: revision.to_owned(),
            request_id: request_id.map(str::to_owned),
            usage,
            previous_execution,
        })
        .map_err(|_| INVALID_RESPONSE)?;
        if thread.durable {
            if request_id.is_none() {
                return Err("STORYBOARD_CONVERSATION_INVALID".into());
            }
            // No typed plan has reached the frontend yet. Persist it before
            // making this exchange visible or advancing either native session.
            // On failure the prior thread remains intact and this uncommitted
            // provider session is discarded, so an explicit retry is safe.
            save(&NativeHistory {
                completed_exchanges,
                entries: vec![exchange.clone()],
            })?;
        }
        thread.history.push_back(exchange);
        thread.completed_exchanges = completed_exchanges;
        if let Some(session) = session.as_mut() {
            session.completed_exchanges = completed_exchanges;
        }
        *thread.sessions.slot(self.provider) = session;
        trim_recent_history(&mut thread.history);
        Ok(())
    }
}

impl Drop for ChatTurn<'_> {
    fn drop(&mut self) {
        if let Ok(mut conversations) = self.chats.0.lock() {
            if conversations.workspace_id != self.workspace_id {
                return;
            }
            let threads = &mut conversations.threads;
            let index = threads.iter().position(|thread| {
                thread.id == self.thread_id && thread.active_turn == Some(self.turn_id)
            });
            let Some(mut thread) = index.and_then(|index| threads.remove(index)) else {
                return;
            };
            if thread.history.is_empty() {
                return;
            }
            thread.active_turn = None;
            thread.closed = None;
            thread.followups = None;
            threads.push_back(thread);
            // Only finished conversations use idle cache slots. A slow turn keeps its session.
            let mut idle = threads
                .iter()
                .filter(|thread| thread.active_turn.is_none())
                .count();
            threads.retain(|thread| {
                if idle <= MAX_IDLE_THREADS || thread.active_turn.is_some() {
                    return true;
                }
                idle -= 1;
                false
            });
        }
    }
}

#[tauri::command]
pub fn close_storyboard_chat(
    app: AppHandle,
    workspace_id: String,
    thread_id: String,
) -> Result<(), String> {
    if !valid_id(&thread_id, 128) {
        return Err("STORYBOARD_REQUEST_INVALID".to_string());
    }
    app.state::<StoryboardChats>()
        .close(&workspace_id, &thread_id)
}

#[tauri::command]
pub fn storyboard_chat_followup(
    app: AppHandle,
    workspace_id: String,
    request_id: String,
    message: String,
) -> Result<(), String> {
    if !valid_id(&request_id, 128)
        || message.trim().is_empty()
        || !valid_direction(&message, MAX_CHAT_MESSAGE_UNITS)
    {
        return Err("STORYBOARD_REQUEST_INVALID".into());
    }
    require_workspace(&app.state::<ProjectManager>(), &workspace_id)?;
    app.state::<StoryboardChats>()
        .append_followup(&workspace_id, &request_id, message)
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatReply {
    #[serde(default)]
    reply: String,
    #[serde(default)]
    actions: Vec<Value>,
    character_extraction: Option<CharacterExtraction>,
    character_design: Option<CharacterDesign>,
    page_feedback: Option<ModelChatPageFeedback>,
    style_references: Option<StyleReferencePlan>,
    style_design: Option<StyleDesign>,
    style_profile_apply: Option<StyleProfileApply>,
    clarification: Option<ChatClarification>,
    reveal_target: Option<StoryboardChatTarget>,
    #[serde(skip)]
    resolution: ChatResolution,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CharacterDesign {
    name: String,
    description: String,
    #[serde(deserialize_with = "Option::deserialize")]
    existing_character_id: Option<String>,
    instructions: String,
    layout: CharacterDesignLayout,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StyleReferencePlan {
    attachment_filenames: Vec<String>,
    page_ids: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StyleDesign {
    description: String,
    instructions: String,
    references: StyleReferencePlan,
    proposed_style: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StyleProfileApply {
    profile_id: String,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "kebab-case")]
enum CharacterDesignLayout {
    Single,
    FrontSideBack,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum CharacterCropSource {
    Preview,
    Artwork,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CharacterExtraction {
    page_id: String,
    // Set by the native dispatcher from the actual image delivered to Codex.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    crop_source: Option<CharacterCropSource>,
    cards: Vec<ExtractedCharacterCard>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExtractedCharacterCard {
    name: String,
    description: String,
    #[serde(deserialize_with = "Option::deserialize")]
    existing_character_id: Option<String>,
    #[serde(
        rename = "box",
        default,
        deserialize_with = "deserialize_character_box"
    )]
    region: Option<CharacterBox>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CharacterBox {
    left: u16,
    top: u16,
    right: u16,
    bottom: u16,
}

fn deserialize_character_box<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<CharacterBox>, D::Error> {
    let value = Value::deserialize(deserializer)?;
    // An invalid crop can be dropped without losing a valid card description.
    Ok(serde_json::from_value::<CharacterBox>(value)
        .ok()
        .filter(|region| {
            region.left < region.right
                && region.top < region.bottom
                && region.right <= 1000
                && region.bottom <= 1000
        }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryboardChatResult {
    thread_id: String,
    reply: String,
    actions: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    usage: Option<ChatTokenUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    character_extraction: Option<CharacterExtraction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    character_design: Option<CharacterDesign>,
    #[serde(skip_serializing_if = "Option::is_none")]
    style_references: Option<StyleReferencePlan>,
    #[serde(skip_serializing_if = "Option::is_none")]
    style_design: Option<StyleDesign>,
    #[serde(skip_serializing_if = "Option::is_none")]
    style_profile_apply: Option<StyleProfileApply>,
    #[serde(flatten)]
    resolution: ChatResolution,
}

pub(crate) fn object_schema(properties: Value) -> Value {
    let keys: Vec<&str> = properties
        .as_object()
        .into_iter()
        .flat_map(|fields| fields.keys().map(String::as_str))
        .collect();
    json!({"type": "object", "properties": properties, "required": keys, "additionalProperties": false})
}

fn editable_page<'a>(context: &'a Value, id: &str) -> Option<&'a Value> {
    valid_id(id, 96).then_some(())?;
    context["pages"]
        .as_array()?
        .iter()
        .find(|page| page["id"] == id)
}

pub(crate) fn editor_region<'a>(
    context: &'a Value,
    page_id: &str,
    region_id: &str,
) -> Option<&'a Value> {
    crate::editor_tools::valid_region_id(region_id).then_some(())?;
    editable_page(context, page_id)?["regions"]
        .as_array()?
        .iter()
        .find(|region| region["id"] == region_id)
}

fn image_region<'a>(context: &'a Value, page_id: &str, region_id: &str) -> Option<&'a Value> {
    editor_region(context, page_id, region_id).filter(|region| region["kind"] == "image")
}

fn character_card<'a>(context: &'a Value, id: &str) -> Option<&'a Value> {
    valid_id(id, 96).then_some(())?;
    context["characters"]
        .as_array()?
        .iter()
        .find(|card| card["id"] == id)
}

fn is_typography_field(field: &str) -> bool {
    matches!(
        field,
        "fontFamily" | "fontSize" | "fontWeight" | "lineHeight"
    )
}

fn is_text_style_field(field: &str) -> bool {
    is_typography_field(field)
        || matches!(
            field,
            "offsetX"
                | "offsetY"
                | "color"
                | "alignment"
                | "readability"
                | "strength"
                | "maxWidth"
                | "outlineStrength"
                | "haloStrength"
                | "backdropTint"
                | "backdropFeather"
        )
}

fn is_image_edit_field(field: &str) -> bool {
    matches!(
        field,
        "brightness"
            | "exposure"
            | "temperature"
            | "scale"
            | "imageOffsetX"
            | "imageOffsetY"
            | "highlights"
            | "shadows"
            | "contrast"
            | "saturation"
            | "tint"
            | "canvasColor"
            | "removeColor"
            | "removeStrength"
            | "resetImage"
    )
}

fn is_hex_color(value: &Value) -> bool {
    value.as_str().is_some_and(|color| {
        color.len() == 7
            && color.starts_with('#')
            && color[1..].bytes().all(|ch| ch.is_ascii_hexdigit())
    })
}

fn bounded_edit_number(value: &Value, min: f64, max: f64) -> bool {
    value
        .as_f64()
        .is_some_and(|value| value.is_finite() && (min..=max).contains(&value))
}

fn valid_font_family(value: &Value) -> bool {
    value.as_str().is_some_and(|family| {
        !family.is_empty()
            && family.trim() == family
            && family.encode_utf16().count() <= 128
            && !family.chars().any(char::is_control)
    })
}

/// Validate the flat edit wire format used by Codex and the live editor MCP tool.
/// The MCP tool supplies page/font context at the editor, while native chat has it here.
pub(crate) fn valid_editor_page_edit(action: &Value, context: Option<&Value>) -> bool {
    let Some(fields) = action.as_object() else {
        return false;
    };
    let Some(page_id) = fields
        .get("pageId")
        .and_then(Value::as_str)
        .filter(|id| valid_id(id, 96))
    else {
        return false;
    };
    if action["type"] != "edit" {
        return false;
    }
    let page = context.and_then(|context| editable_page(context, page_id));
    if context.is_some() && page.is_none() {
        return false;
    }
    if fields.contains_key("clearContent") {
        return fields.len() == 3
            && matches!(action["clearContent"].as_str(), Some("artwork" | "all"));
    }
    let author = action["textLayer"] == "author";
    let body_default = action["typographyScope"] == "bodyDefault";
    if fields.contains_key("hideText") && (author || body_default) {
        return false;
    }
    let metadata = |key: &str| matches!(key, "type" | "pageId" | "textLayer" | "typographyScope");
    if author
        && (page.is_some_and(|page| page["role"] != "cover")
            || fields
                .keys()
                .any(|key| !metadata(key) && !is_text_style_field(key))
            || !fields.keys().any(|key| is_text_style_field(key)))
        || body_default
            && (author
                || page.is_some_and(|page| page["role"] != "body")
                || !fields.keys().any(|key| is_typography_field(key)))
        || fields.contains_key("resetImage")
            && fields
                .keys()
                .any(|key| key != "resetImage" && is_image_edit_field(key))
    {
        return false;
    }
    let offset_limit = |key: &str| {
        context
            .and_then(|context| context.get(key))
            .and_then(Value::as_f64)
            .filter(|size| *size > 0.0)
            .unwrap_or(16_384.0)
            .min(16_384.0)
    };
    fields.iter().all(|(key, value)| match key.as_str() {
        "type" | "pageId" => true,
        "textLayer" => matches!(value.as_str(), Some("main" | "author")),
        "typographyScope" => matches!(value.as_str(), Some("page" | "bodyDefault")),
        "hideText" => value.is_boolean(),
        "text" => value.as_str().is_some_and(valid_script_page_text),
        "scene" => value
            .as_str()
            .is_some_and(|scene| valid_direction(scene, MAX_REFINEMENT_SCENE_UNITS)),
        "fontFamily" => valid_font_family(value),
        "fontSize" => bounded_edit_number(value, if author { 8.0 } else { 12.0 }, 100.0),
        "fontWeight" => matches!(value.as_f64(), Some(300.0 | 400.0 | 700.0)),
        "lineHeight" => bounded_edit_number(value, 1.0, 2.2),
        "offsetX" => bounded_edit_number(
            value,
            -offset_limit("canvasWidth"),
            offset_limit("canvasWidth"),
        ),
        "offsetY" => bounded_edit_number(
            value,
            -offset_limit("canvasHeight"),
            offset_limit("canvasHeight"),
        ),
        "color" | "backdropTint" | "removeColor" => is_hex_color(value),
        "canvasColor" => value == "transparent" || is_hex_color(value),
        "alignment" => matches!(value.as_str(), Some("left" | "center" | "right")),
        "readability" => matches!(
            value.as_str(),
            Some("none" | "outline" | "halo" | "wash" | "panel")
        ),
        "strength" | "outlineStrength" | "haloStrength" | "backdropFeather" | "removeStrength" => {
            bounded_edit_number(value, 0.0, 100.0)
        }
        "maxWidth" => bounded_edit_number(value, 30.0, 96.0),
        "scale" => bounded_edit_number(value, 0.1, 3.0),
        "brightness" | "exposure" | "temperature" | "highlights" | "shadows" | "contrast"
        | "saturation" | "tint" | "imageOffsetX" | "imageOffsetY" => {
            bounded_edit_number(value, -100.0, 100.0)
        }
        "resetImage" => value == true,
        _ => false,
    })
}

fn clarification_text_valid(text: &str, max_units: usize, single_line: bool) -> bool {
    !text.trim().is_empty()
        && valid_direction(text, max_units)
        && !text
            .chars()
            .any(|ch| ch.is_control() && (single_line || !matches!(ch, '\n' | '\t')))
}

fn clarification_identity(text: &str) -> String {
    // Normalize whitespace and common full-width forms before comparing labels
    // or instructions. The client additionally normalizes Unicode compatibility forms.
    text.split_whitespace()
        .map(|word| {
            word.chars()
                .map(|ch| {
                    if ('\u{ff01}'..='\u{ff5e}').contains(&ch) {
                        char::from_u32(ch as u32 - 0xfee0).unwrap_or(ch)
                    } else {
                        ch
                    }
                })
                .flat_map(char::to_lowercase)
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn validate_clarification(
    clarification: &ChatClarification,
    context: &Value,
) -> Result<(), &'static str> {
    if !clarification_text_valid(&clarification.question, 1000, false)
        || !matches!(clarification.options.len(), 0 | 2..=4)
    {
        return Err("INVALID_CLARIFICATION_SHAPE");
    }
    let mut labels = HashSet::new();
    let mut answers = HashSet::new();
    let mut targets = HashSet::new();
    for option in &clarification.options {
        if !clarification_text_valid(&option.label, 120, true)
            || !clarification_text_valid(&option.answer, 4000, false)
            || !labels.insert(clarification_identity(&option.label))
            || !answers.insert(clarification_identity(&option.answer))
        {
            return Err("INVALID_CLARIFICATION_OPTION_TEXT");
        }
        if matches!(
            (&option.kind, &option.target),
            (Some(ClarificationOptionKind::Answer), Some(_))
                | (Some(ClarificationOptionKind::Target), None)
        ) {
            return Err("INVALID_CLARIFICATION_TARGET_KIND");
        }
        if let Some(target) = &option.target {
            if !target.exists(context) {
                return Err("UNKNOWN_CLARIFICATION_TARGET");
            }
            if !targets.insert(target) {
                return Err("DUPLICATE_CLARIFICATION_TARGETS");
            }
        }
    }
    Ok(())
}

pub(crate) fn valid_script_page_text(text: &str) -> bool {
    valid_direction(text, 8_000)
        && !text.match_indices('[').any(|(index, _)| {
            let Some((tag, _)) = text[index + 1..].split_once(']') else {
                return false;
            };
            let (key, slot) = tag
                .split_once('.')
                .map_or((tag, None), |(key, slot)| (key, Some(slot)));
            slot.is_none_or(|slot| {
                !slot.is_empty() && slot.bytes().all(|byte| byte.is_ascii_digit())
            }) && (matches!(
                key.to_ascii_lowercase().as_str(),
                "cover" | "author" | "title"
            ) || matches!(key, "封面" | "作者" | "扉页")
                || !key.is_empty() && key.bytes().all(|byte| byte.is_ascii_digit()))
        })
}

pub(crate) fn valid_direction(text: &str, max_units: usize) -> bool {
    !text.contains('\0') && text.encode_utf16().count() <= max_units
}

fn edit_text_layer(action: &Value) -> &str {
    action["textLayer"].as_str().unwrap_or("main")
}

fn edit_typography_scope(action: &Value) -> &str {
    action["typographyScope"].as_str().unwrap_or("page")
}

fn matching_font_anchor(left: &Value, right: &Value) -> bool {
    left["type"] == "edit"
        && right["type"] == "edit"
        && edit_text_layer(left) == edit_text_layer(right)
        && edit_typography_scope(left) == edit_typography_scope(right)
        && (edit_typography_scope(left) == "bodyDefault" || left["pageId"] == right["pageId"])
}

fn font_catalog_valid(context: &Value) -> bool {
    let Some(options) = context
        .get("fontOptions")
        .filter(|options| !options.is_null())
    else {
        return true;
    };
    let Some(options) = options.as_array() else {
        return false;
    };
    let mut seen = HashSet::new();
    options.len() <= 256
        && options.iter().all(|option| {
            valid_font_family(&option["family"])
                && seen.insert(option["family"].as_str().unwrap_or_default())
                && option["weights"].as_array().is_some_and(|weights| {
                    !weights.is_empty()
                        && weights.len() <= 3
                        && weights
                            .iter()
                            .all(|weight| matches!(weight.as_f64(), Some(300.0 | 400.0 | 700.0)))
                })
        })
}

fn action_target(action: &Value) -> Option<StoryboardChatTarget> {
    match action["type"].as_str()? {
        "transferArtwork" => {
            let page_id = action["to"]["pageId"].as_str()?.to_owned();
            Some(match action["to"]["regionId"].as_str() {
                Some(id) => StoryboardChatTarget::Region {
                    page_id,
                    id: id.to_owned(),
                },
                None => StoryboardChatTarget::Page { id: page_id },
            })
        }
        "style" => Some(StoryboardChatTarget::Style),
        "editScript" | "paginate" | "scriptStructure" => Some(StoryboardChatTarget::Script),
        "editScenes" => match action["edits"].as_array()?.as_slice() {
            [edit] => Some(StoryboardChatTarget::Page {
                id: edit["pageId"].as_str()?.to_owned(),
            }),
            _ => Some(StoryboardChatTarget::Script),
        },
        "editCharacter" => Some(StoryboardChatTarget::Character {
            id: action["characterId"].as_str()?.to_owned(),
        }),
        "illustrate" | "select" if action["regionId"].is_string() => {
            Some(StoryboardChatTarget::Region {
                page_id: action["pageId"].as_str()?.to_owned(),
                id: action["regionId"].as_str()?.to_owned(),
            })
        }
        "edit" | "illustrate" | "select" | "layout" | "regions" => {
            Some(StoryboardChatTarget::Page {
                id: action["pageId"].as_str()?.to_owned(),
            })
        }
        _ => None,
    }
}

pub(crate) async fn run_structured_turn(
    session: &mut CodexSession,
    thread_id: &str,
    model: &str,
    effort: Option<&str>,
    input: Vec<Value>,
    schema: Value,
) -> Result<String, String> {
    run_structured_turn_with_usage(session, thread_id, model, effort, input, schema)
        .await
        .map(|(text, _)| text)
}

/// A single fresh structured turn, with usage attributed only to that thread.
pub(crate) async fn run_structured_turn_with_usage(
    session: &mut CodexSession,
    thread_id: &str,
    model: &str,
    effort: Option<&str>,
    input: Vec<Value>,
    schema: Value,
) -> Result<(String, Option<ChatTokenUsage>), String> {
    session
        .start_storyboard_turn(thread_id, model, effort, input, Some(schema))
        .await?;
    let mut started = false;
    let mut completed = false;
    let mut final_text = None;
    let mut usage = None;
    while !started || !completed {
        let message = session.next_message().await?;
        session.reject_server_request(&message).await?;
        if message.get("id").and_then(Value::as_i64) == Some(5) {
            if message.get("result").is_none() {
                return Err("CODEX_REQUEST_FAILED".to_string());
            }
            started = true;
            continue;
        }
        if message.pointer("/params/threadId").and_then(Value::as_str) != Some(thread_id) {
            continue;
        }
        match message.get("method").and_then(Value::as_str) {
            Some("thread/tokenUsage/updated") => {
                usage = message
                    .pointer("/params/tokenUsage/total")
                    .and_then(ChatTokenUsage::from_codex)
                    .or(usage);
            }
            Some("item/started" | "item/completed") => {
                let item = message
                    .pointer("/params/item")
                    .ok_or("CODEX_PROTOCOL_ERROR")?;
                match item.get("type").and_then(Value::as_str) {
                    Some("agentMessage")
                        if message["method"] == "item/completed"
                            && item
                                .get("phase")
                                .and_then(Value::as_str)
                                .is_none_or(|phase| phase == "final_answer") =>
                    {
                        final_text = item.get("text").and_then(Value::as_str).map(str::to_string);
                    }
                    Some("userMessage" | "reasoning" | "agentMessage" | "contextCompaction") => (),
                    _ => return Err("CODEX_TOOL_BLOCKED".to_string()),
                }
            }
            Some("turn/completed") => {
                if message
                    .pointer("/params/turn/status")
                    .and_then(Value::as_str)
                    != Some("completed")
                {
                    return Err("CODEX_REQUEST_FAILED".to_string());
                }
                completed = true;
            }
            Some("error")
                if message
                    .pointer("/params/willRetry")
                    .and_then(Value::as_bool)
                    != Some(true) =>
            {
                return Err("CODEX_REQUEST_FAILED".to_string());
            }
            _ => (),
        }
    }
    final_text
        .map(|text| (text, usage))
        .ok_or_else(|| INVALID_RESPONSE.to_string())
}

struct EditorTurnContext<'a> {
    editor: &'a Value,
    target: Option<&'a StoryboardChatTarget>,
    attachments: &'a [String],
    can_paginate: bool,
    project: Option<&'a ProjectState>,
}

impl EditorTurnContext<'_> {
    fn allows_target(&self, target: &StoryboardChatTarget) -> bool {
        target.exists(self.editor) && self.target.is_none_or(|pinned| pinned.contains(target))
    }
}

fn context_request_for_target(
    mut request: EditorContextRequest,
    target: Option<&StoryboardChatTarget>,
) -> EditorContextRequest {
    if request.scope == EditorContextScope::Selection && request.page_ids.is_none() {
        let page_id = match target {
            Some(StoryboardChatTarget::Page { id }) => Some(id),
            Some(StoryboardChatTarget::Region { page_id, .. }) => Some(page_id),
            _ => None,
        };
        if let Some(page_id) = page_id {
            request.page_ids = Some(vec![page_id.clone()]);
        }
    }
    request
}

fn illustrated_page(context: &Value, id: &str) -> bool {
    editable_page(context, id).is_some_and(|page| page["hasImage"] == true)
}

fn text_input(data: Value) -> Result<Value, String> {
    Ok(json!({
        "type": "text",
        "text": serde_json::to_string(&data).map_err(|_| "STORYBOARD_REQUEST_INVALID")?,
        "text_elements": []
    }))
}

fn page_feedback_context(
    feedback: Option<&StoryboardChatPageFeedback>,
    context: &Value,
) -> Result<Option<Value>, String> {
    let Some(feedback) = feedback else {
        return Ok(None);
    };
    let basis = feedback
        .page_id
        .as_deref()
        .or_else(|| context["selectedPageId"].as_str());
    let region = feedback.region_id.as_deref();
    if feedback
        .page_id
        .as_deref()
        .is_some_and(|id| editable_page(context, id).is_none())
        || region.is_some_and(|region| {
            basis.is_none_or(|page| editor_region(context, page, region).is_none())
        })
        || feedback.illustration_scene.as_deref().is_some_and(|scene| {
            basis.is_none_or(|id| editable_page(context, id).is_none())
                || !valid_direction(scene, MAX_REFINEMENT_SCENE_UNITS)
        })
        || (feedback.candidate_image.is_some()
            && feedback
                .page_id
                .as_deref()
                .is_none_or(|id| editable_page(context, id).is_none()))
        || feedback.candidate_id.as_deref().is_some_and(|id| {
            basis
                .and_then(|page| review_candidate(context, page, region, id))
                .and_then(|candidate| candidate["candidateImage"].as_str())
                != feedback.candidate_image.as_deref()
                || feedback.candidate_image.is_none()
        })
    {
        return Err("STORYBOARD_REQUEST_INVALID".to_string());
    }
    let matched_id = feedback.candidate_id.as_deref().or_else(|| {
        let image = feedback.candidate_image.as_deref()?;
        let page = basis?;
        let mut matches = context["pendingCandidates"]["pageIllustrations"]
            .as_array()?
            .iter()
            .filter_map(|candidate| candidate["id"].as_str())
            .filter(|id| {
                review_candidate(context, page, region, id)
                    .is_some_and(|candidate| candidate["candidateImage"] == image)
            });
        let id = matches.next()?;
        matches.next().is_none().then_some(id)
    });
    if region.is_some() && feedback.candidate_image.is_some() && matched_id.is_none() {
        return Err("STORYBOARD_REQUEST_INVALID".to_owned());
    }
    Ok(Some(json!({
        "mode": feedback.mode,
        "pageId": basis.filter(|id| editable_page(context, id).is_some()),
        "regionId": region,
        "illustrationScene": feedback.illustration_scene,
        "candidateImage": feedback.candidate_image,
        "candidateId": matched_id,
        "candidateImageAttached": feedback.candidate_image.is_some(),
    })))
}

#[derive(Default)]
struct ImageEvidence {
    original: Vec<String>,
    rendered: Vec<String>,
    region_reads: Vec<(String, String, Option<String>)>,
}

impl ImageEvidence {
    fn validate_read(&self, context: &Value, ids: &[String], rendered: bool) -> Result<(), String> {
        if !rendered
            && ids
                .iter()
                .any(|id| editable_page(context, id).is_some_and(|page| page["composed"] == true))
        {
            return Err("REGION_IMAGE_REQUIRED".into());
        }
        let prior = if rendered {
            &self.rendered
        } else {
            &self.original
        };
        let mut seen = HashSet::new();
        if ids.is_empty()
            || ids.iter().any(|id| {
                !seen.insert(id)
                    || if rendered {
                        editable_page(context, id).is_none()
                    } else {
                        !illustrated_page(context, id)
                    }
            })
        {
            return Err("INVALID_PAGE_IMAGE_REQUEST".to_string());
        }
        if ids.iter().any(|id| prior.contains(id)) {
            return Err("PAGE_IMAGE_ALREADY_DELIVERED".to_string());
        }
        if self.original.len() + self.rendered.len() + self.region_reads.len() + ids.len()
            > MAX_CHAT_ATTACHMENTS
        {
            return Err("PAGE_IMAGE_LIMIT".to_string());
        }
        Ok(())
    }

    fn delivered(&mut self, ids: &[String], rendered: bool) {
        if rendered {
            self.rendered.extend_from_slice(ids);
        } else {
            self.original.extend_from_slice(ids);
        }
    }
}

fn prepare_turn_data(
    turn: &EditorTurnContext<'_>,
    source: Option<&str>,
    stored_source_available: bool,
    message: &str,
    replay: Option<DialogueReplay<'_>>,
    feedback: Option<Value>,
    previous_execution: Option<&Value>,
) -> Value {
    let target = turn.target.map(|target| json!(target));
    let mut data = json!({
        "editorContext": initial_editor_context(turn.editor, target.as_ref()),
        "canPaginate": turn.can_paginate,
        "manuscript": manuscript_descriptor(source, stored_source_available),
        "userRequest": message,
    });
    if let Some(target) = target {
        data["editorTarget"] = target;
    }
    if let Some(feedback) = feedback {
        data["pageFeedbackRequest"] = feedback;
    }
    if !turn.attachments.is_empty() {
        data["conversationAttachments"] = json!(turn.attachments);
    }
    if let Some(receipt) = previous_execution {
        let mut receipt = receipt.clone();
        if let Some(fields) = receipt.as_object_mut() {
            fields.remove("threadId");
        }
        data["previousEditorExecution"] = receipt;
    }
    if let Some(replay) = replay {
        if let Some(range) = replay.history.range() {
            data["editorHistory"] = range;
        }
        if let Some(dialogue) = replay.history.replay_after(replay.received_through) {
            data["recentDialogue"] = dialogue;
        }
    }
    data
}

fn parse_tool_plan(value: Value) -> Result<ChatReply, String> {
    if serde_json::to_vec(&value).map_or(true, |encoded| encoded.len() > MAX_REPLY_BYTES) {
        return Err(INVALID_RESPONSE.to_string());
    }
    let reply: ChatReply = serde_json::from_value(value).map_err(|_| INVALID_RESPONSE)?;
    if reply.reply.len() > 24_000 || reply.reply.contains('\0') || reply.actions.len() > 120 {
        return Err(INVALID_RESPONSE.to_string());
    }
    let plans = [
        reply.character_extraction.is_some(),
        reply.character_design.is_some(),
        reply.page_feedback.is_some(),
        reply.style_references.is_some(),
        reply.style_design.is_some(),
        reply.style_profile_apply.is_some(),
        reply.clarification.is_some(),
        reply.reveal_target.is_some(),
    ]
    .into_iter()
    .filter(|present| *present)
    .count();
    if plans > 1
        || (plans != 0
            && !reply.actions.is_empty()
            && (reply.style_references.is_none()
                || reply.actions.len() != 1
                || reply.actions[0]["type"] != "style"))
    {
        return Err(invalid_operation("CONFLICTING_EDITOR_OPERATIONS"));
    }
    Ok(reply)
}

fn invalid_operation(reason: &str) -> String {
    format!("{INVALID_RESPONSE}|{reason}")
}

fn pure_text_edit(action: &Value, field: &str) -> bool {
    action["type"] == "edit"
        && action[field].is_string()
        && action["pageId"].is_string()
        && action["textLayer"]
            .as_str()
            .is_none_or(|layer| layer == "main")
        && action["typographyScope"]
            .as_str()
            .is_none_or(|scope| scope == "page")
        && action.as_object().is_some_and(|fields| {
            fields.keys().all(|key| {
                key == field
                    || matches!(
                        key.as_str(),
                        "type" | "pageId" | "textLayer" | "typographyScope"
                    )
            })
        })
}

/// The sparse editor tool does not require a separate scene or caption tool.
/// Normalize complete text-only operations to the existing compact undo formats,
/// leaving combined image/caption/layout calls as their sparse page actions.
fn normalize_text_actions(actions: &mut Vec<Value>, pin: Option<&StoryboardChatTarget>) {
    if actions.is_empty() {
        return;
    }
    if actions.iter().all(|action| pure_text_edit(action, "scene")) {
        let edits: Vec<_> = actions
            .iter()
            .map(|action| {
                json!({
                    "pageId":action["pageId"],"scene":action["scene"]
                })
            })
            .collect();
        *actions = vec![json!({"type":"editScenes","edits":edits})];
    } else if (actions.len() > 1 || matches!(pin, Some(StoryboardChatTarget::Script)))
        && actions
            .iter()
            .all(|action| pure_text_edit(action, "text") || action["type"] == "editScript")
    {
        let mut script = json!({"type":"editScript","edits":[]});
        let mut edits = Vec::new();
        for action in actions.iter() {
            if action["type"] == "editScript" {
                for field in ["cover", "author"] {
                    if let Some(value) = action.get(field).filter(|value| !value.is_null()) {
                        script[field] = value.clone();
                    }
                }
                if let Some(items) = action["edits"].as_array() {
                    edits.extend(items.iter().cloned());
                }
            } else {
                edits.push(json!({"pageId":action["pageId"],"text":action["text"]}));
            }
        }
        script["edits"] = json!(edits);
        *actions = vec![script];
    }
}

fn resolve_sparse_plan(
    plan: Value,
    turn: &EditorTurnContext<'_>,
    evidence: &ImageEvidence,
) -> Result<ChatReply, String> {
    let mut reply = parse_tool_plan(plan)?;
    normalize_text_actions(&mut reply.actions, turn.target);
    resolve_model_reply(reply, turn, evidence)
}

fn valid_character_identity(context: &Value, name: &str, id: Option<&str>) -> bool {
    let identity = clarification_identity(name);
    let matching_cards: Vec<_> = context["characters"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|card| {
            card["name"]
                .as_str()
                .is_some_and(|stored| clarification_identity(stored) == identity)
        })
        .collect();
    match id {
        Some(id) => {
            character_card(context, id).is_some()
                && (matching_cards.is_empty() || matching_cards.iter().any(|card| card["id"] == id))
        }
        None => matching_cards.is_empty(),
    }
}

fn character_count(context: &Value) -> usize {
    context["characters"].as_array().map_or(0, Vec::len)
}

fn validate_character_design(
    design: &CharacterDesign,
    turn: &EditorTurnContext<'_>,
) -> Result<Option<StoryboardChatTarget>, String> {
    let target = design
        .existing_character_id
        .as_ref()
        .map(|id| StoryboardChatTarget::Character { id: id.clone() });
    if !valid_character_text(&design.name, &design.description)
        || !valid_character_identity(
            turn.editor,
            &design.name,
            design.existing_character_id.as_deref(),
        )
        || !valid_direction(&design.instructions, MAX_CHARACTER_DESIGN_DIRECTION_UNITS)
        || design.instructions.trim().is_empty()
        || (target.is_none() && character_count(turn.editor) >= MAX_CHARACTERS)
        || turn
            .target
            .is_some_and(|pinned| target.as_ref() != Some(pinned))
    {
        return Err(INVALID_RESPONSE.to_string());
    }
    Ok(target)
}

fn validate_character_extraction(
    extraction: &mut CharacterExtraction,
    turn: &EditorTurnContext<'_>,
    inspected: &ImageEvidence,
) -> Result<StoryboardChatTarget, String> {
    let target = StoryboardChatTarget::Page {
        id: extraction.page_id.clone(),
    };
    if !turn.allows_target(&target)
        || !illustrated_page(turn.editor, &extraction.page_id)
        || extraction.cards.len() > MAX_CHARACTERS
    {
        return Err(INVALID_RESPONSE.to_string());
    }
    extraction.crop_source = if inspected.original.contains(&extraction.page_id) {
        Some(CharacterCropSource::Artwork)
    } else if inspected.rendered.contains(&extraction.page_id) {
        Some(CharacterCropSource::Preview)
    } else {
        None
    };
    let mut new_names = HashSet::new();
    for card in &mut extraction.cards {
        if !valid_character_text(&card.name, &card.description)
            || !valid_character_identity(
                turn.editor,
                &card.name,
                card.existing_character_id.as_deref(),
            )
            || (card.existing_character_id.is_none()
                && !new_names.insert(clarification_identity(&card.name)))
        {
            return Err(INVALID_RESPONSE.to_string());
        }
        if extraction.crop_source.is_none() {
            card.region = None;
        }
    }
    if character_count(turn.editor) + new_names.len() > MAX_CHARACTERS {
        return Err(INVALID_RESPONSE.to_string());
    }
    Ok(target)
}

fn validate_style_reference_plan(
    plan: &StyleReferencePlan,
    turn: &EditorTurnContext<'_>,
    drawing: bool,
) -> bool {
    validate_attachment_names(&plan.attachment_filenames).is_ok()
        && plan
            .attachment_filenames
            .iter()
            .all(|name| turn.attachments.contains(name))
        && plan.page_ids.len() <= MAX_CHAT_ATTACHMENTS
        && plan.page_ids.iter().collect::<HashSet<_>>().len() == plan.page_ids.len()
        && plan.page_ids.iter().all(|id| {
            editable_page(turn.editor, id)
                .is_some_and(|page| page["hasImage"] == true && page["role"] == "body")
        })
        && (usize::from(!drawing)..=MAX_CHAT_ATTACHMENTS)
            .contains(&(plan.attachment_filenames.len() + plan.page_ids.len()))
}

fn validate_style_design(design: &StyleDesign, turn: &EditorTurnContext<'_>) -> bool {
    let text = |text: &str| !text.trim().is_empty() && valid_direction(text, 8_000);
    turn.allows_target(&StoryboardChatTarget::Style)
        && text(&design.description)
        && text(&design.instructions)
        && design.proposed_style.as_deref().is_none_or(text)
        && validate_style_reference_plan(&design.references, turn, true)
}

fn valid_font_actions(actions: &[Value], context: &Value) -> bool {
    for (index, action) in actions.iter().enumerate() {
        if action["type"] != "edit"
            || action.get("fontFamily").is_none() && action.get("fontWeight").is_none()
        {
            continue;
        }
        let Some(page) = action["pageId"]
            .as_str()
            .and_then(|id| editable_page(context, id))
        else {
            return false;
        };
        let current_style = if edit_typography_scope(action) == "bodyDefault" {
            &context["bodyDefaultTypography"]
        } else if edit_text_layer(action) == "author" {
            &page["authorTextStyle"]
        } else {
            &page["textStyle"]
        };
        let family = action["fontFamily"]
            .as_str()
            .or_else(|| {
                actions[..index]
                    .iter()
                    .rev()
                    .find(|previous| {
                        matching_font_anchor(previous, action) && previous["fontFamily"].is_string()
                    })
                    .and_then(|previous| previous["fontFamily"].as_str())
            })
            .or_else(|| current_style["fontFamily"].as_str())
            .unwrap_or("serif");
        let option = context["fontOptions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|option| option["family"] == family);
        if !option.is_some_and(|option| {
            action["fontWeight"].as_f64().is_none_or(|weight| {
                option["weights"].as_array().is_some_and(|weights| {
                    weights
                        .iter()
                        .any(|candidate| candidate.as_f64() == Some(weight))
                })
            })
        }) {
            return false;
        }
    }
    true
}

fn valid_pagination(action: &Value) -> bool {
    let valid_text = |value: &Value| value.as_str().is_some_and(valid_script_page_text);
    action
        .as_object()
        .is_some_and(|fields| fields.len() == 5 && fields.contains_key("title"))
        && valid_text(&action["cover"])
        && valid_text(&action["author"])
        && (action["title"].is_null() || valid_text(&action["title"]))
        && action["pages"].as_array().is_some_and(|pages| {
            (1..=120).contains(&pages.len())
                && pages.iter().all(|page| {
                    page.as_object().is_some_and(|fields| fields.len() == 2)
                        && valid_text(&page["text"])
                        && page["scene"].as_str().is_some_and(valid_refined_scene)
                })
        })
}

fn retain_omitted_title(action: &mut Value, context: &Value) {
    if action.get("title").is_some() {
        return;
    }
    let title = context["pages"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|page| page["role"] == "title")
        .map(|page| Value::String(page["text"].as_str().unwrap_or_default().to_owned()))
        .unwrap_or(Value::Null);
    action["title"] = title;
}

fn validate_script_edit(action: &mut Value, context: &Value) -> bool {
    let Some(fields) = action.as_object_mut() else {
        return false;
    };
    if fields
        .keys()
        .any(|field| !matches!(field.as_str(), "type" | "edits" | "cover" | "author"))
    {
        return false;
    }
    for key in ["cover", "author"] {
        if fields.get(key).is_some_and(Value::is_null) {
            fields.remove(key);
        }
        if fields
            .get(key)
            .is_some_and(|value| !value.as_str().is_some_and(valid_script_page_text))
        {
            return false;
        }
    }
    let cover = context["pages"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|page| page["role"] == "cover");
    let has_front_edit = fields.contains_key("cover") || fields.contains_key("author");
    let Some(edits) = fields.get("edits").and_then(Value::as_array) else {
        return false;
    };
    let mut unique = HashSet::new();
    (has_front_edit || !edits.is_empty())
        && edits.len() <= 120
        && edits.iter().all(|edit| {
            edit.as_object().is_some_and(|fields| fields.len() == 2)
                && edit["pageId"]
                    .as_str()
                    .is_some_and(|id| editable_page(context, id).is_some() && unique.insert(id))
                && edit["text"].as_str().is_some_and(valid_script_page_text)
        })
        && !(fields.contains_key("cover")
            && cover.is_some_and(|page| edits.iter().any(|edit| edit["pageId"] == page["id"])))
}

fn valid_scene_edits(action: &Value, context: &Value) -> bool {
    if !action.as_object().is_some_and(|fields| fields.len() == 2) {
        return false;
    }
    let mut unique = HashSet::new();
    action["edits"].as_array().is_some_and(|edits| {
        (1..=120).contains(&edits.len())
            && edits.iter().all(|edit| {
                edit.as_object().is_some_and(|fields| fields.len() == 2)
                    && edit["pageId"]
                        .as_str()
                        .is_some_and(|id| editable_page(context, id).is_some() && unique.insert(id))
                    && edit["scene"].as_str().is_some_and(valid_refined_scene)
            })
    })
}

fn supports_target(action: &Value, target: &StoryboardChatTarget, context: &Value) -> bool {
    if action["type"] == "transferArtwork" {
        return ["from", "to"].iter().any(|key| {
            let endpoint = &action[*key];
            match target {
                StoryboardChatTarget::Page { id } => endpoint["pageId"] == id.as_str(),
                StoryboardChatTarget::Region { page_id, id } => {
                    endpoint["pageId"] == page_id.as_str() && endpoint["regionId"] == id.as_str()
                }
                _ => false,
            }
        });
    }
    match target {
        StoryboardChatTarget::Page { id } if action["type"] == "editScript" => {
            editable_page(context, id).is_some_and(|page| page["role"] == "cover")
                && action["edits"]
                    .as_array()
                    .is_some_and(|edits| edits.iter().all(|edit| edit["pageId"] == id.as_str()))
        }
        StoryboardChatTarget::Script if action["type"] == "editScenes" => true,
        StoryboardChatTarget::Script if action["type"] == "edit" => {
            (action["text"].is_string() || action["scene"].is_string())
                && action["textLayer"]
                    .as_str()
                    .is_none_or(|layer| layer == "main")
                && action["typographyScope"]
                    .as_str()
                    .is_none_or(|scope| scope == "page")
                && action.as_object().is_some_and(|fields| {
                    fields.keys().all(|key| {
                        matches!(
                            key.as_str(),
                            "type" | "pageId" | "text" | "scene" | "textLayer" | "typographyScope"
                        )
                    })
                })
        }
        StoryboardChatTarget::Script if action["type"] == "regions" => {
            action["edits"].as_array().is_some_and(|edits| {
                edits.iter().all(|edit| {
                    edit["action"] == "update"
                        && (edit["text"].is_string() || edit["scene"].is_string())
                        && edit.as_object().is_some_and(|fields| {
                            fields.keys().all(|key| {
                                matches!(key.as_str(), "id" | "kind" | "action" | "text" | "scene")
                            })
                        })
                })
            })
        }
        StoryboardChatTarget::Region { page_id, id } if action["type"] == "regions" => {
            action["pageId"] == page_id.as_str()
                && action["edits"].as_array().is_some_and(|edits| {
                    edits
                        .iter()
                        .all(|edit| edit["id"] == id.as_str() && edit["action"] != "create")
                })
        }
        StoryboardChatTarget::Page { .. } if action["typographyScope"] == "bodyDefault" => false,
        _ => action_target(action)
            .as_ref()
            .is_some_and(|action| target.contains(action)),
    }
}

fn valid_script_structure(action: &Value, context: &Value) -> bool {
    let Some(operations) = action["operations"].as_array() else {
        return false;
    };
    let mut removed = HashSet::new();
    (1..=120).contains(&operations.len())
        && operations.iter().all(|operation| {
            if let Some(at) = operation.get("at") {
                let Some(anchor) = at["pageId"].as_str() else {
                    return false;
                };
                if removed.contains(anchor) || editable_page(context, anchor).is_none() {
                    return false;
                }
            }
            match operation["action"].as_str() {
                Some("insert") => true,
                Some("move" | "delete") => {
                    let Some(id) = operation["pageId"].as_str() else {
                        return false;
                    };
                    !removed.contains(id)
                        && editable_page(context, id).is_some_and(|page| {
                            page["role"] == "body" && page["isBackCover"] != true
                        })
                        && (operation["action"] != "delete" || removed.insert(id))
                }
                _ => false,
            }
        })
}

fn projects_page_content(action: &Value) -> bool {
    matches!(action["type"].as_str(), Some("layout" | "regions"))
        || action["type"] == "edit"
            && (action.get("clearContent").is_some() || action.get("hideText").is_some())
}

/// Validate the structural actions by applying them to a private copy of the
/// exact native project. This is the same geometry, ID, script and asset
/// logic used for edits in the editor.
fn project_composition_plan(
    actions: &[Value],
    turn: &EditorTurnContext<'_>,
) -> Result<Option<ProjectState>, String> {
    if !actions.iter().any(projects_page_content) {
        return Ok(None);
    }
    let mut projected = turn
        .project
        .cloned()
        .ok_or_else(|| invalid_operation("REGION_PROJECT_REQUIRED"))?;
    let language = turn.editor["language"].as_str();
    for action in actions {
        match action["type"].as_str() {
            Some("edit") if action.get("clearContent").is_some() => {
                if !valid_editor_page_edit(action, Some(turn.editor)) {
                    return Err(invalid_operation("INVALID_PAGE_CHANGE"));
                }
                let page_id = action["pageId"].as_str().ok_or(INVALID_RESPONSE)?;
                let content: PageClearContent =
                    serde_json::from_value(action["clearContent"].clone())
                        .map_err(|_| INVALID_RESPONSE)?;
                projected
                    .clear_page_content(page_id, content)
                    .map_err(|error| invalid_operation(&error))?;
            }
            Some("edit")
                if action["text"].is_string()
                    || action["scene"].is_string()
                    || action.get("hideText").is_some() =>
            {
                if !valid_editor_page_edit(action, Some(turn.editor)) {
                    return Err(invalid_operation("INVALID_PAGE_CHANGE"));
                }
                let page_id = action["pageId"].as_str().ok_or(INVALID_RESPONSE)?;
                if let Some(hidden) = action["hideText"].as_bool() {
                    let index = project_page_ids(&projected)
                        .iter()
                        .position(|id| id == page_id)
                        .ok_or(INVALID_RESPONSE)?;
                    projected.set_page_text_hidden(index, hidden);
                }
                if let Some(text) = action["text"].as_str() {
                    projected
                        .project_page_caption(page_id, language, 1, text)
                        .map_err(|error| invalid_operation(&error))?;
                }
                if let Some(scene) = action["scene"].as_str() {
                    let ids = project_page_ids(&projected);
                    let board = projected.storyboard.get_or_insert_with(Default::default);
                    board.page_ids = ids;
                    if scene.trim().is_empty() {
                        board.scenes.remove(page_id);
                    } else {
                        board.scenes.insert(page_id.to_owned(), scene.to_owned());
                    }
                }
            }
            Some("editScript") => {
                let mut script = action.clone();
                if !validate_script_edit(&mut script, turn.editor) {
                    return Err(invalid_operation("INVALID_PAGE_CHANGE"));
                }
                for edit in script["edits"].as_array().into_iter().flatten() {
                    let page_id = edit["pageId"].as_str().ok_or(INVALID_RESPONSE)?;
                    let text = edit["text"].as_str().ok_or(INVALID_RESPONSE)?;
                    projected
                        .project_page_caption(page_id, language, 1, text)
                        .map_err(|error| invalid_operation(&error))?;
                }
                if let Some(cover) = project_page_ids(&projected).first() {
                    for (field, slot) in [("cover", 1), ("author", 0)] {
                        if let Some(text) = script[field].as_str() {
                            projected
                                .project_page_caption(cover, language, slot, text)
                                .map_err(|error| invalid_operation(&error))?;
                        }
                    }
                }
            }
            Some("layout") => {
                let page_id = action["pageId"].as_str().ok_or(INVALID_RESPONSE)?;
                let keep = action.get("keepImageRegionId");
                if action
                    .as_object()
                    .is_none_or(|fields| fields.len() != 3 + usize::from(keep.is_some()))
                    || editable_page(turn.editor, page_id).is_none()
                {
                    return Err(INVALID_RESPONSE.to_owned());
                }
                let preset: PageLayoutPreset = serde_json::from_value(action["preset"].clone())
                    .map_err(|_| INVALID_RESPONSE)?;
                let result = if let Some(keep) = keep {
                    let keep = keep
                        .as_str()
                        .filter(|id| crate::editor_tools::valid_region_id(id))
                        .ok_or_else(|| invalid_operation("INVALID_PAGE_LAYOUT"))?;
                    projected.set_page_layout_with_keep(page_id, preset, Some(keep))
                } else {
                    projected.set_page_layout(page_id, preset)
                };
                result.map_err(|error| invalid_operation(&error))?;
            }
            Some("regions") => {
                let page_id = action["pageId"].as_str().ok_or(INVALID_RESPONSE)?;
                let edits = action["edits"].as_array().ok_or(INVALID_RESPONSE)?;
                if action.as_object().is_none_or(|fields| fields.len() != 3)
                    || editable_page(turn.editor, page_id).is_none()
                    || edits.is_empty()
                    || edits.len() > 64
                    || !edits.iter().all(crate::editor_tools::valid_region_edit)
                {
                    return Err(invalid_operation("INVALID_REGION_CHANGE"));
                }
                let edits: Vec<PageRegionEdit> =
                    serde_json::from_value(json!(edits)).map_err(|_| INVALID_RESPONSE)?;
                for edit in &edits {
                    projected
                        .apply_page_region_edits(page_id, language, std::slice::from_ref(edit))
                        .map_err(|error| invalid_operation(&error))?;
                    if !valid_projected_region_style(
                        &projected,
                        turn.editor,
                        page_id,
                        language,
                        edit,
                    ) {
                        return Err(invalid_operation("INVALID_REGION_FONT"));
                    }
                }
            }
            _ => {}
        }
    }
    Ok(Some(projected))
}

fn valid_projected_region_style(
    state: &ProjectState,
    context: &Value,
    page_id: &str,
    language: Option<&str>,
    edit: &PageRegionEdit,
) -> bool {
    let Some(style) = &edit.style else {
        return true;
    };
    let Some(index) = project_page_ids(state).iter().position(|id| id == page_id) else {
        return false;
    };
    let Some(region) = state
        .page_composition(page_id, language)
        .and_then(|composition| {
            composition
                .text_regions
                .into_iter()
                .find(|region| region.id == edit.id)
        })
    else {
        return false;
    };
    let author = region.role == Some(PageTextRole::Author);
    if style.font_size.is_some_and(|size| !author && size < 12.0) {
        return false;
    }
    if style.font_family.is_none() && style.font_weight.is_none() {
        return true;
    }
    let key = crate::project_model::region_text_key(page_id, &region.id);
    let local = state
        .language(language)
        .and_then(|content| content.region_text_overrides.get(&key))
        .or_else(|| {
            state
                .region_text_overrides
                .as_ref()
                .and_then(|overrides| overrides.get(&key))
        })
        .and_then(|overrides| overrides.style.as_ref());
    let role = editable_page(context, page_id)
        .and_then(|page| page["role"].as_str())
        .unwrap_or("body");
    let baseline = (region.slot == 1 && role == "body")
        .then(|| state.page_text_override(language, index).ok())
        .flatten();
    let settings = if let Some(content) = state.language(language) {
        Some(if author {
            &content.author_text_settings
        } else if role == "cover" {
            &content.cover_text_settings
        } else if role == "title" {
            &content.title_text_settings
        } else {
            &content.inner_text_settings
        })
    } else if author {
        state.author_text_settings.as_ref()
    } else if role == "cover" {
        state.cover_text_settings.as_ref()
    } else if role == "title" {
        state.title_text_settings.as_ref()
    } else {
        state.inner_text_settings.as_ref()
    };
    let family = local
        .and_then(|style| style.font_family.as_deref())
        .or_else(|| {
            baseline
                .as_ref()
                .and_then(|style| style.font_family.as_deref())
        })
        .or_else(|| settings.map(|settings| settings.font_family.as_str()))
        .filter(|family| !family.is_empty())
        .unwrap_or("serif");
    valid_font_family(&json!(family))
        && context["fontOptions"].as_array().is_none_or(|options| {
            options.iter().any(|option| {
                option["family"] == family
                    && style.font_weight.is_none_or(|weight| {
                        option["weights"].as_array().is_some_and(|weights| {
                            weights
                                .iter()
                                .any(|available| available.as_u64() == Some(u64::from(weight)))
                        })
                    })
            })
        })
}

fn composition_facts(
    state: &ProjectState,
    page_id: &str,
    language: Option<&str>,
    previous: Option<&Value>,
) -> Result<Value, String> {
    let composition = state
        .page_composition(page_id, language)
        .ok_or("REGION_NOT_FOUND")?;
    let mut regions = Vec::new();
    for region in &composition.image_regions {
        let mut facts = serde_json::to_value(region).map_err(|_| INVALID_RESPONSE)?;
        facts["kind"] = json!("image");
        facts["hasImage"] = json!(region.source.is_some());
        regions.push(facts);
    }
    for region in &composition.text_regions {
        let mut facts = serde_json::to_value(region).map_err(|_| INVALID_RESPONSE)?;
        facts["kind"] = json!("text");
        facts["text"] = json!(state
            .page_region_text(page_id, region, language)
            .unwrap_or_default());
        if let Some(style) = previous
            .and_then(|page| page["regions"].as_array())
            .and_then(|regions| regions.iter().find(|item| item["id"] == region.id))
            .and_then(|item| item.get("style"))
        {
            facts["style"] = style.clone();
        }
        let key = format!("{page_id}/{}", region.id);
        if let Some(style) = state
            .language(language)
            .and_then(|content| content.region_text_overrides.get(&key))
            .or_else(|| {
                state
                    .region_text_overrides
                    .as_ref()
                    .and_then(|overrides| overrides.get(&key))
            })
            .and_then(|overrides| overrides.style.as_ref())
        {
            let serialized = serde_json::to_value(style).map_err(|_| INVALID_RESPONSE)?;
            if let Some(fields) = serialized.as_object() {
                for (field, value) in fields.iter().filter(|(_, value)| !value.is_null()) {
                    if !facts["style"].is_object() {
                        facts["style"] = json!({});
                    }
                    facts["style"][field] = value.clone();
                }
            }
        }
        regions.push(facts);
    }
    Ok(
        json!({"pageId":page_id,"regions":regions,"layoutPreset":composition.preset,
        "retiredRegionIds":composition.retired_region_ids,"composed":state.requires_page_composition(page_id)}),
    )
}

fn staged_region_facts(
    actions: &[Value],
    turn: &EditorTurnContext<'_>,
) -> Result<Vec<Value>, String> {
    let Some(project) = project_composition_plan(actions, turn)? else {
        return Ok(Vec::new());
    };
    let page_ids = project_page_ids(&project);
    let language = turn.editor["language"].as_str();
    let script = project.story_script(language)?;
    let mut seen = HashSet::new();
    actions
        .iter()
        .filter(|action| projects_page_content(action))
        .filter_map(|action| action["pageId"].as_str())
        .filter(|id| seen.insert(*id))
        .map(|id| {
            let mut facts =
                composition_facts(&project, id, language, editable_page(turn.editor, id))?;
            let index = page_ids
                .iter()
                .position(|page| page == id)
                .ok_or("PAGE_NOT_FOUND")?;
            let source = &project.visible_images[index];
            facts["hasImage"] = json!(!source.starts_with("blank://"));
            facts["hideText"] = json!(project.is_page_text_hidden(index));
            facts["source"] = json!(source);
            facts["text"] = json!(story_region_text(script, index, 1).unwrap_or_default());
            facts["scene"] = json!(project
                .storyboard
                .as_ref()
                .and_then(|board| board.scenes.get(id))
                .map(String::as_str)
                .unwrap_or_default());
            if index == 0 {
                facts["author"] = json!(story_region_text(script, index, 0).unwrap_or_default());
            }
            Ok(facts)
        })
        .collect()
}

fn projected_page_view(page: &Value, parts: &[EditorContextPart]) -> Value {
    if parts.contains(&EditorContextPart::All) {
        return page.clone();
    }
    let mut requested = vec![
        "id",
        "kind",
        "name",
        "slot",
        "role",
        "hasImage",
        "auto_height",
        "legacy_layout",
    ];
    if parts.contains(&EditorContextPart::Text) {
        requested.push("text");
    }
    if parts.contains(&EditorContextPart::Scene) {
        requested.push("scene");
    }
    if parts.contains(&EditorContextPart::Layout) {
        requested.extend(["rect", "fit"]);
    }
    if parts.contains(&EditorContextPart::Image) {
        requested.extend(["source", "adjustments", "fit"]);
    }
    if parts.contains(&EditorContextPart::Format) {
        requested.push("style");
    }
    let regions: Vec<_> = page["regions"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|region| {
            Value::Object(
                requested
                    .iter()
                    .filter_map(|key| {
                        region
                            .get(*key)
                            .map(|value| ((*key).to_owned(), value.clone()))
                    })
                    .collect(),
            )
        })
        .collect();
    let mut facts = json!({"pageId":page["pageId"],"layoutPreset":page["layoutPreset"],"composed":page["composed"],"retiredRegionIds":page["retiredRegionIds"],"hasImage":page["hasImage"],"hideText":page["hideText"],"regions":regions});
    for (part, keys) in [
        (EditorContextPart::Text, &["text", "author"][..]),
        (EditorContextPart::Scene, &["scene"][..]),
        (EditorContextPart::Image, &["source"][..]),
    ] {
        if parts.contains(&part) {
            for key in keys {
                if let Some(value) = page.get(*key) {
                    facts[*key] = value.clone();
                }
            }
        }
    }
    facts
}

fn projected_context_pages(
    actions: &[Value],
    turn: &EditorTurnContext<'_>,
    request: &EditorContextRequest,
    context: &Value,
) -> Result<Vec<Value>, String> {
    let pages = context
        .get("pages")
        .or_else(|| context.get("pageIndex"))
        .and_then(Value::as_array);
    let Some(pages) = pages else {
        return Ok(Vec::new());
    };
    let selected: HashSet<_> = pages
        .iter()
        .filter_map(|page| page["id"].as_str())
        .collect();
    Ok(staged_region_facts(actions, turn)?
        .iter()
        .filter(|page| {
            page["pageId"]
                .as_str()
                .is_some_and(|id| selected.contains(id))
        })
        .map(|page| projected_page_view(page, &request.parts))
        .collect())
}

fn generated_candidate_filename(filename: &str) -> bool {
    filename
        .strip_prefix("codex-")
        .and_then(|name| name.strip_suffix(".png"))
        .is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

pub(crate) fn review_candidate<'a>(
    context: &'a Value,
    page_id: &str,
    region_id: Option<&str>,
    candidate_id: &str,
) -> Option<&'a Value> {
    if !valid_id(candidate_id, 96)
        || editable_page(context, page_id).is_none()
        || region_id.is_some_and(|id| image_region(context, page_id, id).is_none())
    {
        return None;
    }
    context["pendingCandidates"]["pageIllustrations"]
        .as_array()?
        .iter()
        .find(|candidate| {
            candidate["id"] == candidate_id
                && candidate["pageId"] == page_id
                && candidate["regionId"].as_str() == region_id
                && candidate["status"] == "review"
                && candidate["candidateImage"]
                    .as_str()
                    .is_some_and(generated_candidate_filename)
                && candidate
                    .get("workspaceId")
                    .is_none_or(|value| value == &context["workspaceId"])
                && candidate
                    .get("language")
                    .is_none_or(|value| value == &context["language"])
                && candidate
                    .get("projectRevision")
                    .is_none_or(|value| value == &context["lastModified"])
        })
}

fn restyle_action(actions: &[Value]) -> Option<&Value> {
    actions
        .iter()
        .find(|action| action.get("restyle").is_some())
}

fn validate_restyle_plan(actions: &[Value], turn: &EditorTurnContext<'_>) -> Result<(), String> {
    let Some(action) = restyle_action(actions) else {
        return Ok(());
    };
    if actions.len() != 1 {
        return Err(invalid_operation("RESTYLE_REQUIRES_OWN_OPERATION"));
    }
    if action["type"] != "illustrate"
        || action["review"] != true
        || ["candidateId", "scene", "autoRefine"]
            .iter()
            .any(|field| action.get(*field).is_some())
    {
        return Err(invalid_operation("INVALID_RESTYLE"));
    }
    let filenames = restyle_attachment_filenames(&action["restyle"]).map_err(invalid_operation)?;
    if filenames.iter().any(|filename| {
        !filename
            .as_str()
            .is_some_and(|name| turn.attachments.iter().any(|attached| attached == name))
    }) {
        return Err(invalid_operation("RESTYLE_ATTACHMENT_NOT_IN_REQUEST"));
    }
    let page = action["pageId"]
        .as_str()
        .filter(|page| editable_page(turn.editor, page).is_some())
        .ok_or_else(|| invalid_operation("RESTYLE_REQUIRES_EXACT_IMAGE_TARGET"))?;
    let project = turn
        .project
        .ok_or_else(|| invalid_operation("REGION_PROJECT_REQUIRED"))?;
    let region = action
        .get("regionId")
        .map(|id| {
            id.as_str()
                .ok_or_else(|| invalid_operation("RESTYLE_REQUIRES_EXACT_IMAGE_TARGET"))
        })
        .transpose()?;
    let has_artwork = match (project.requires_page_composition(page), region) {
        (true, Some(id)) if image_region(turn.editor, page, id).is_some() => project
            .page_composition(page, turn.editor["language"].as_str())
            .is_some_and(|composition| {
                composition.image_regions.iter().any(|region| {
                    region.id == id && region.source.as_deref().is_some_and(existing_artwork)
                })
            }),
        (false, None) => project_page_ids(project)
            .iter()
            .position(|id| id == page)
            .and_then(|index| project.visible_images.get(index))
            .is_some_and(|source| existing_artwork(source)),
        _ => return Err(invalid_operation("RESTYLE_REQUIRES_EXACT_IMAGE_TARGET")),
    };
    if !has_artwork {
        return Err(invalid_operation("RESTYLE_REQUIRES_EXISTING_ARTWORK"));
    }
    if action["restyle"]["styleSource"] == "project"
        && project
            .storyboard
            .as_ref()
            .is_none_or(|board| board.style.trim().is_empty() && board.references.is_empty())
    {
        return Err(invalid_operation("ILLUSTRATION_RESTYLE_STYLE_MISSING"));
    }
    Ok(())
}

fn existing_artwork(source: &str) -> bool {
    !source.is_empty() && !source.starts_with("blank://")
}

fn validate_artwork_transfer(action: &Value, turn: &EditorTurnContext<'_>) -> Result<(), String> {
    let state = turn
        .project
        .ok_or_else(|| invalid_operation("ARTWORK_TRANSFER_TARGET"))?;
    let resolve = |endpoint: &Value| {
        let page_id = endpoint["pageId"]
            .as_str()
            .ok_or("ARTWORK_TRANSFER_TARGET")?;
        editable_page(turn.editor, page_id).ok_or("ARTWORK_TRANSFER_TARGET")?;
        let composition = state
            .page_composition(page_id, turn.editor["language"].as_str())
            .ok_or("ARTWORK_TRANSFER_TARGET")?;
        let frame = match endpoint.get("regionId") {
            Some(region) => {
                if !state.requires_page_composition(page_id) {
                    return Err("ARTWORK_TRANSFER_TARGET");
                }
                Some(
                    composition
                        .image_regions
                        .iter()
                        .find(|frame| region == frame.id.as_str())
                        .ok_or("ARTWORK_TRANSFER_TARGET")?,
                )
            }
            None => match composition.image_regions.as_slice() {
                [] => None,
                [frame] => Some(frame),
                _ => return Err("ARTWORK_TRANSFER_TARGET"),
            },
        };
        Ok((
            page_id.to_owned(),
            frame.map(|frame| frame.id.clone()),
            frame
                .and_then(|frame| frame.source.as_deref())
                .is_some_and(existing_artwork),
        ))
    };
    let from = resolve(&action["from"]).map_err(invalid_operation)?;
    let to = resolve(&action["to"]).map_err(invalid_operation)?;
    if from.0 == to.0 && from.1 == to.1 {
        return Err(invalid_operation("ARTWORK_TRANSFER_SAME_TARGET"));
    }
    if !from.2 {
        return Err(invalid_operation("ARTWORK_TRANSFER_SOURCE_EMPTY"));
    }
    if !matches!(
        (action["mode"].as_str(), to.2),
        (Some("move"), false) | (Some("swap"), true)
    ) {
        return Err(invalid_operation("ARTWORK_TRANSFER_DESTINATION"));
    }
    Ok(())
}

fn validate_actions(
    actions: &mut Vec<Value>,
    turn: &EditorTurnContext<'_>,
) -> Result<Option<StoryboardChatTarget>, String> {
    if serde_json::to_string(actions).map_or(true, |encoded| {
        encoded.encode_utf16().count() > MAX_ACTION_BATCH_UNITS
    }) {
        return Err(INVALID_RESPONSE.to_string());
    }
    validate_restyle_plan(actions, turn)?;
    prepare_auto_refine_plan(actions).map_err(invalid_operation)?;
    let projection = project_composition_plan(actions, turn)?;
    let projected = projection.as_ref().or(turn.project);
    let language = turn.editor["language"].as_str();
    let mut cleared_pages = HashSet::new();
    let mut cleared_regions = std::collections::HashMap::<String, HashSet<String>>::new();
    for action in actions.iter() {
        let Some(page_id) = action["pageId"].as_str() else {
            continue;
        };
        if action["type"] == "edit" && action.get("clearContent").is_some() {
            cleared_pages.insert(page_id.to_owned());
        }
        if action["type"] == "regions" {
            for edit in action["edits"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|edit| edit["clear_artwork"] == true)
            {
                if let Some(region_id) = edit["id"].as_str() {
                    cleared_regions
                        .entry(page_id.to_owned())
                        .or_default()
                        .insert(region_id.to_owned());
                }
            }
        }
    }
    let mut illustration_page = None;
    let mut illustration_regions = HashSet::new();
    let mut has_pagination = false;
    let mut has_style = false;
    let mut has_script_edit = false;
    let mut edited_characters = HashSet::new();
    let mut scene_pages = HashSet::new();
    let mut selected_page = None;
    let mut exclusive = false;
    for action in actions.iter_mut() {
        let valid = match action["type"].as_str() {
            Some("paginate") => {
                retain_omitted_title(action, turn.editor);
                let valid = !has_pagination && turn.can_paginate && valid_pagination(action);
                has_pagination = true;
                valid
            }
            Some("scriptStructure") => {
                exclusive = true;
                valid_script_structure(action, turn.editor)
            }
            Some("transferArtwork") => {
                exclusive = true;
                validate_artwork_transfer(action, turn)?;
                true
            }
            Some("style") => {
                let valid = !has_style
                    && action.as_object().is_some_and(|fields| fields.len() == 2)
                    && action["style"].as_str().is_some_and(|style| {
                        valid_direction(style, MAX_ILLUSTRATION_DIRECTION_UNITS)
                    });
                has_style = true;
                valid
            }
            Some("editCharacter") => {
                action.as_object().is_some_and(|fields| fields.len() == 3)
                    && action["characterId"]
                        .as_str()
                        .filter(|id| edited_characters.insert((*id).to_owned()))
                        .and_then(|id| character_card(turn.editor, id))
                        .and_then(|character| character["name"].as_str())
                        .is_some_and(|name| {
                            action["description"]
                                .as_str()
                                .is_some_and(|description| valid_character_text(name, description))
                        })
            }
            Some("editScript") => {
                let valid = !has_script_edit && validate_script_edit(action, turn.editor);
                has_script_edit = true;
                valid
            }
            Some("editScenes") => {
                exclusive = true;
                valid_scene_edits(action, turn.editor)
            }
            Some("layout" | "regions") => projection.is_some(),
            Some("select") => {
                let page_id = action["pageId"]
                    .as_str()
                    .filter(|id| editable_page(turn.editor, id).is_some());
                let region = action.get("regionId");
                let region_exists = region.is_none_or(|value| {
                    value.as_str().is_some_and(|id| {
                        page_id.is_some_and(|page| {
                            projected
                                .and_then(|state| state.page_composition(page, language))
                                .is_some_and(|composition| {
                                    composition
                                        .image_regions
                                        .iter()
                                        .any(|region| region.id == id)
                                        || composition
                                            .text_regions
                                            .iter()
                                            .any(|region| region.id == id)
                                })
                        })
                    })
                });
                let valid = selected_page.is_none()
                    && page_id.is_some()
                    && region_exists
                    && action
                        .as_object()
                        .is_some_and(|fields| fields.len() == 2 + usize::from(region.is_some()));
                selected_page = page_id.map(str::to_owned);
                valid
            }
            Some("illustrate") => {
                let fields = action.as_object_mut().ok_or(INVALID_RESPONSE)?;
                // Older structured clients omitted review. A newly generated
                // illustration is a review candidate unless explicitly chosen otherwise.
                fields.entry("review").or_insert(Value::Bool(true));
                let page_id = action["pageId"]
                    .as_str()
                    .filter(|id| editable_page(turn.editor, id).is_some());
                let candidate = action.get("candidateId");
                let region_id = action.get("regionId");
                if candidate.is_some()
                    && page_id.is_some_and(|page| {
                        cleared_pages.contains(page)
                            || region_id.and_then(Value::as_str).is_some_and(|id| {
                                cleared_regions
                                    .get(page)
                                    .is_some_and(|regions| regions.contains(id))
                            })
                    })
                {
                    return Err(invalid_operation("INVALID_PAGE_CANDIDATE_BASIS"));
                }
                let image =
                    page_id
                        .zip(region_id.and_then(Value::as_str))
                        .and_then(|(page, id)| {
                            projected?
                                .page_composition(page, language)?
                                .image_regions
                                .into_iter()
                                .find(|region| region.id == id)
                        });
                if region_id.is_some() && image.is_none() {
                    return Err(invalid_operation("INVALID_IMAGE_REGION"));
                }
                if region_id.is_none()
                    && page_id.is_some_and(|id| {
                        projected.is_some_and(|state| state.requires_page_composition(id))
                            || editable_page(turn.editor, id)
                                .is_some_and(|page| page["composed"] == true)
                    })
                {
                    return Err(invalid_operation("REGION_IMAGE_REQUIRED"));
                }
                if candidate.is_some_and(|candidate| {
                    action["review"] != true
                        || !candidate.as_str().is_some_and(|id| {
                            page_id.is_some_and(|page| {
                                review_candidate(
                                    turn.editor,
                                    page,
                                    region_id.and_then(Value::as_str),
                                    id,
                                )
                                .is_some()
                            })
                        })
                }) {
                    return Err(invalid_operation("INVALID_PAGE_CANDIDATE_BASIS"));
                }
                if candidate.is_some()
                    && region_id.is_some()
                    && page_id.is_some_and(|page| {
                        let before = turn
                            .project
                            .and_then(|state| state.page_composition(page, language))
                            .and_then(|composition| {
                                composition.image_regions.into_iter().find(|region| {
                                    Some(region.id.as_str()) == region_id.and_then(Value::as_str)
                                })
                            });
                        !before
                            .as_ref()
                            .zip(image.as_ref())
                            .is_some_and(|(before, after)| {
                                before.source == after.source
                                    && before.scene == after.scene
                                    && (before.rect.width / before.rect.height
                                        - after.rect.width / after.rect.height)
                                        .abs()
                                        <= 1e-9
                            })
                    })
                {
                    return Err(invalid_operation("INVALID_PAGE_CANDIDATE_BASIS"));
                }
                let region = region_id.and_then(Value::as_str).unwrap_or_default();
                let valid = page_id.is_some()
                    && illustration_page.as_deref().is_none_or(|page| {
                        Some(page) == page_id
                            && !region.is_empty()
                            && !illustration_regions.contains("")
                    })
                    && illustration_regions.insert(region.to_owned())
                    && action.as_object().is_some_and(|fields| {
                        fields.len()
                            == 4 + usize::from(candidate.is_some())
                                + usize::from(region_id.is_some())
                                + usize::from(action.get("scene").is_some())
                                + usize::from(action.get("autoRefine").is_some())
                                + usize::from(action.get("restyle").is_some())
                    })
                    && action.get("scene").is_none_or(|scene| {
                        region_id.is_some() && scene.as_str().is_some_and(valid_refined_scene)
                    })
                    && action["review"].as_bool().is_some_and(|review| {
                        review
                            || if let Some(region) = &image {
                                region.source.is_none()
                            } else {
                                page_id.is_some_and(|id| {
                                    projected
                                        .and_then(|state| {
                                            let index = project_page_ids(state)
                                                .iter()
                                                .position(|page| page == id)?;
                                            state.visible_images.get(index)
                                        })
                                        .map_or_else(
                                            || {
                                                editable_page(turn.editor, id)
                                                    .is_some_and(|page| page["hasImage"] == false)
                                            },
                                            |source| source.starts_with("blank://"),
                                        )
                                })
                            }
                    })
                    && action["instructions"].as_str().is_some_and(|text| {
                        valid_direction(text, MAX_ILLUSTRATION_DIRECTION_UNITS)
                    });
                illustration_page = page_id.map(str::to_owned);
                valid
            }
            Some("edit") => {
                let fields = action.as_object_mut().ok_or(INVALID_RESPONSE)?;
                let fields_valid = fields.keys().all(|key| {
                    matches!(
                        key.as_str(),
                        "type"
                            | "pageId"
                            | "textLayer"
                            | "typographyScope"
                            | "text"
                            | "scene"
                            | "clearContent"
                            | "hideText"
                    ) || is_text_style_field(key)
                        || is_image_edit_field(key)
                });
                // Null model fields are absent from the shared editor executor's wire format.
                fields.retain(|_, value| !value.is_null());
                fields_valid
                    && valid_editor_page_edit(action, Some(turn.editor))
                    && action["pageId"].as_str().is_some_and(|page| {
                        !projected.is_some_and(|state| state.requires_page_composition(page))
                            || action.as_object().is_some_and(|fields| {
                                !fields.keys().any(|key| {
                                    is_image_edit_field(key)
                                        || is_text_style_field(key)
                                            && action["typographyScope"] != "bodyDefault"
                                })
                            })
                    })
                    && action.as_object().is_some_and(|fields| {
                        fields.keys().any(|key| {
                            !matches!(
                                key.as_str(),
                                "type" | "pageId" | "textLayer" | "typographyScope"
                            )
                        })
                    })
                    && action["scene"].as_str().is_none_or(|scene| {
                        valid_refined_scene(scene)
                            && scene_pages
                                .insert(action["pageId"].as_str().unwrap_or_default().to_owned())
                    })
            }
            _ => false,
        };
        if !valid
            || turn
                .target
                .is_some_and(|target| !supports_target(action, target, turn.editor))
        {
            return Err(INVALID_RESPONSE.to_string());
        }
    }
    if let Some(script) = actions.iter().find(|action| action["type"] == "editScript") {
        let mut script_pages: HashSet<&str> = script["edits"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|edit| edit["pageId"].as_str())
            .collect();
        if script.get("cover").is_some() {
            if let Some(cover_id) = turn.editor["pages"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|page| page["role"] == "cover")
                .and_then(|page| page["id"].as_str())
            {
                script_pages.insert(cover_id);
            }
        }
        if actions.iter().any(|action| {
            action["type"] == "edit"
                && action["text"].is_string()
                && action["pageId"]
                    .as_str()
                    .is_some_and(|id| script_pages.contains(id))
        }) {
            return Err(invalid_operation("DUPLICATE_READER_TEXT_EDIT"));
        }
    }
    if exclusive && actions.len() != 1
        || selected_page.as_deref().is_some_and(|page| {
            actions.iter().any(|action| {
                !matches!(
                    action["type"].as_str(),
                    Some("select" | "edit" | "illustrate" | "layout" | "regions")
                ) || action["pageId"].as_str() != Some(page)
            })
        })
        || has_pagination
            && actions
                .iter()
                .any(|action| !matches!(action["type"].as_str(), Some("paginate" | "style")))
        || illustration_page.as_deref().is_some_and(|page| {
            actions.iter().any(|action| {
                !matches!(
                    action["type"].as_str(),
                    Some("select" | "edit" | "illustrate" | "style" | "layout" | "regions")
                ) || action["pageId"].as_str().is_some_and(|id| id != page)
            })
        })
        || !valid_font_actions(actions, turn.editor)
    {
        return Err(INVALID_RESPONSE.to_string());
    }

    // An explicit UI binding stays authoritative. Otherwise the typed operation
    // identifies a single result target where possible. Multi-scope batches have
    // no invented target; only the actual illustration identifies its destination.
    if let Some(target) = turn.target {
        return Ok(Some(target.clone()));
    }
    if let Some(id) = illustration_page {
        if projection.is_none() && illustration_regions.len() == 1 {
            let region = illustration_regions.iter().next().expect("one region");
            if !region.is_empty() && editor_region(turn.editor, &id, region).is_some() {
                return Ok(Some(StoryboardChatTarget::Region {
                    page_id: id,
                    id: region.clone(),
                }));
            }
        }
        return Ok(Some(StoryboardChatTarget::Page { id }));
    }
    if projection.is_some() {
        let page = actions.iter().find_map(|action| action["pageId"].as_str());
        if let Some(id) = page.filter(|id| {
            actions
                .iter()
                .all(|action| action["pageId"].as_str() == Some(*id))
        }) {
            return Ok(Some(StoryboardChatTarget::Page { id: id.to_owned() }));
        }
    }
    let target = actions.first().and_then(action_target);
    Ok(target.filter(|target| {
        actions
            .iter()
            .all(|action| action_target(action).as_ref() == Some(target))
    }))
}

fn resolve_model_reply(
    mut reply: ChatReply,
    turn: &EditorTurnContext<'_>,
    inspected: &ImageEvidence,
) -> Result<ChatReply, String> {
    if let Some(mut clarification) = reply.clarification.take() {
        validate_clarification(&clarification, turn.editor).map_err(invalid_operation)?;
        clarification.question = clarification.question.trim().to_owned();
        for option in &mut clarification.options {
            option.label = option.label.trim().to_owned();
            option.answer = option.answer.trim().to_owned();
            option.kind.get_or_insert(if option.target.is_some() {
                ClarificationOptionKind::Target
            } else {
                ClarificationOptionKind::Answer
            });
        }
        reply.reply = clarification.question.clone();
        reply.resolution.target = turn.target.cloned();
        reply.resolution.clarification = Some(clarification);
    } else if let Some(target) = reply.reveal_target.take() {
        if !turn.allows_target(&target) {
            return Err(INVALID_RESPONSE.to_string());
        }
        reply.resolution.target = Some(target.clone());
        reply.resolution.reveal_target = Some(target);
    } else if let Some(page) = reply.page_feedback.take() {
        let target = StoryboardChatTarget::Page {
            id: page.page_id.clone(),
        };
        if !turn.allows_target(&target)
            || editable_page(turn.editor, &page.page_id)
                .is_some_and(|page| page["composed"] == true)
        {
            return Err(INVALID_RESPONSE.to_string());
        }
        let plan = resolve_chat_page_plan(page.plan)?;
        if let Some(text) = plan.reply.as_ref() {
            reply.reply = text.clone();
        }
        reply.resolution.target = Some(target);
        reply.resolution.page_feedback = Some(plan);
        reply.resolution.page_feedback_page_id = Some(page.page_id);
    } else if let Some(design) = &mut reply.character_design {
        reply.resolution.target = validate_character_design(design, turn)?;
        design.name = design.name.trim().to_owned();
    } else if let Some(extraction) = &mut reply.character_extraction {
        reply.resolution.target = Some(validate_character_extraction(extraction, turn, inspected)?);
    } else if let Some(design) = &reply.style_design {
        if !validate_style_design(design, turn) {
            return Err(INVALID_RESPONSE.to_string());
        }
        reply.resolution.target = Some(StoryboardChatTarget::Style);
    } else if let Some(profile) = &reply.style_profile_apply {
        if !turn.allows_target(&StoryboardChatTarget::Style) || !valid_id(&profile.profile_id, 96) {
            return Err(INVALID_RESPONSE.to_string());
        }
        reply.resolution.target = Some(StoryboardChatTarget::Style);
    } else if let Some(references) = &reply.style_references {
        if !turn.allows_target(&StoryboardChatTarget::Style)
            || !validate_style_reference_plan(references, turn, false)
        {
            return Err(INVALID_RESPONSE.to_string());
        }
        validate_actions(&mut reply.actions, turn)?;
        reply.resolution.target = Some(StoryboardChatTarget::Style);
    } else {
        reply.resolution.target = validate_actions(&mut reply.actions, turn)?;
    }
    Ok(reply)
}

pub(crate) fn project_can_paginate(state: &ProjectState, context: &Value) -> bool {
    let Some(pages) = context["pages"].as_array() else {
        return false;
    };
    state.languages.len() <= 1
        && pages.len() == state.visible_images.len()
        && state
            .visible_images
            .iter()
            .zip(pages)
            .enumerate()
            .all(|(index, (name, page))| {
                // Repagination replaces page structure. Preserve the existing
                // safeguard for ordinary print inserts and already-adopted artwork.
                !state.is_back_cover(index)
                    && !page["id"]
                        .as_str()
                        .is_some_and(|id| state.requires_page_composition(id))
                    && (page["role"] == "title" || page["printOnly"] != true)
                    && (name.starts_with("blank://story-")
                        || (page["role"] == "title"
                            && name.starts_with("blank://")
                            && !name.starts_with("blank://empty-")))
            })
}

/// Derive publication/editor metadata from the captured real project, including
/// for older clients which did not send these fields. Page role and body number
/// remain the script's own structure; a configured back cover is metadata.
pub(crate) fn annotate_editor_page_facts(
    state: &ProjectState,
    context: &mut Value,
) -> Result<(), String> {
    let ids = project_page_ids(state);
    let language = context["language"].as_str().map(str::to_owned);
    let pages = context["pages"]
        .as_array_mut()
        .ok_or("STORYBOARD_REQUEST_INVALID")?;
    if pages.len() != ids.len() {
        return Err("STORYBOARD_REQUEST_INVALID".to_string());
    }
    for (index, page) in pages.iter_mut().enumerate() {
        if page["index"].as_u64() != Some(index as u64) || page["id"] != ids[index] {
            return Err("STORYBOARD_REQUEST_INVALID".to_string());
        }
        page["editable"] = json!(true);
        page["isBackCover"] = json!(state.is_back_cover(index));
        page["hideText"] = json!(state.is_page_text_hidden(index));
        let facts = composition_facts(state, &ids[index], language.as_deref(), Some(page))?;
        for key in ["regions", "layoutPreset", "retiredRegionIds", "composed"] {
            page[key] = facts[key].clone();
        }
    }
    if context["selectedRegionId"].as_str().is_some_and(|region| {
        context["selectedPageId"]
            .as_str()
            .is_none_or(|page| editor_region(context, page, region).is_none())
    }) {
        return Err("STORYBOARD_REQUEST_INVALID".into());
    }
    Ok(())
}

fn context_matches_project(state: &ProjectState, context: &Value, language: &str) -> bool {
    let Ok(script) = state.story_script(Some(language)) else {
        return false;
    };
    let has_title = has_story_title(script);
    let ids = project_page_ids(state);
    let Some(pages) = context["pages"].as_array() else {
        return false;
    };
    if pages.len() != ids.len()
        || pages.iter().enumerate().any(|(index, page)| {
            let role = if index == 0 {
                "cover"
            } else if index == 1 && has_title {
                "title"
            } else {
                "body"
            };
            let print_only = state
                .page_settings
                .get(&index.to_string())
                .is_some_and(|settings| settings.print_only);
            page["index"].as_u64() != Some(index as u64)
                || page["id"] != ids[index]
                || page["role"] != role
                || page["hasImage"] != !state.visible_images[index].starts_with("blank://")
                || page["printOnly"] != print_only
                || page
                    .get("hideText")
                    .is_some_and(|value| value.as_bool() != Some(state.is_page_text_hidden(index)))
                || if role == "body" {
                    page["number"].as_u64() != Some((index - usize::from(has_title)) as u64)
                } else {
                    !page["number"].is_null()
                }
        })
        || context["selectedPageId"]
            .as_str()
            .is_some_and(|id| !ids.iter().any(|known| known == id))
    {
        return false;
    }
    let Some(characters) = context["characters"].as_array() else {
        return false;
    };
    let known = state
        .storyboard
        .as_ref()
        .map_or(&[][..], |board| board.characters.as_slice());
    let mut seen = HashSet::new();
    characters.len() <= MAX_CHARACTERS
        && characters.iter().all(|character| {
            character["id"].as_str().is_some_and(|id| {
                valid_id(id, 96)
                    && seen.insert(id)
                    && known.iter().any(|stored| {
                        stored.id == id
                            && character["name"] == stored.name.trim()
                            && character["description"] == stored.description
                    })
            })
        })
}

fn chat_project_state(
    app: &AppHandle,
    workspace_id: &str,
    revision: &str,
) -> Result<ProjectState, String> {
    let snapshot = active_project_from_app(app)?;
    if snapshot.workspace_id != workspace_id {
        return Err("PROJECT_CHANGED".to_string());
    }
    if snapshot.state.last_modified != revision {
        return Err("STALE_PROJECT_STATE".to_string());
    }
    Ok(snapshot.state)
}

pub(crate) async fn prepare_inspected_images(
    workspace: &Path,
    state: &ProjectState,
    language: &str,
    page_ids: &[String],
) -> Result<Vec<Value>, String> {
    let filenames = chat_page_sources(workspace, state, language, page_ids)?;
    let workspace = workspace.to_owned();
    let page_ids = page_ids.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        let mut input = Vec::new();
        // Each original has its own image and label. A contact sheet would make
        // normalized character crop coordinates ambiguous.
        for (id, filename) in page_ids.into_iter().zip(filenames) {
            input.extend(prepare_chat_reference_images(
                &workspace,
                &[],
                &[(id, filename)],
            )?);
        }
        Ok(input)
    })
    .await
    .map_err(|_| "STORYBOARD_REFERENCE_INVALID")?
}

pub(crate) async fn prepare_inspected_region_image(
    workspace: &Path,
    state: &ProjectState,
    language: &str,
    page_id: &str,
    region_id: &str,
    candidate: Option<(&str, &str)>,
) -> Result<Vec<Value>, String> {
    let filename = match candidate {
        Some((_, filename)) => {
            if !state
                .page_composition(page_id, Some(language))
                .is_some_and(|page| {
                    page.image_regions
                        .iter()
                        .any(|region| region.id == region_id)
                })
            {
                return Err("REGION_NOT_FOUND".into());
            }
            filename.to_owned()
        }
        None => chat_region_source(workspace, state, language, page_id, region_id)?,
    };
    let workspace = workspace.to_owned();
    let page_id = page_id.to_owned();
    let region_id = region_id.to_owned();
    let candidate_id = candidate.map(|(id, _)| id.to_owned());
    tauri::async_runtime::spawn_blocking(move || {
        let mut content = prepare_chat_region_image(&workspace, &page_id, &region_id, &filename, candidate_id.is_some())?;
        if let (Some(candidate_id), Some(label)) = (candidate_id, content.first_mut()) {
            label["text"] = json!(format!("Unadopted illustration candidate. Page ID: {page_id}. Region ID: {region_id}. Candidate ID: {candidate_id}"));
        }
        Ok(content)
    }).await.map_err(|_| "STORYBOARD_REFERENCE_INVALID")?
}

async fn prepare_user_attachments(
    workspace: &Path,
    attachments: &[String],
) -> Result<Vec<Value>, String> {
    if attachments.is_empty() {
        return Ok(Vec::new());
    }
    let workspace = workspace.to_owned();
    let attachments = attachments.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        prepare_chat_reference_images(&workspace, &attachments, &[])
    })
    .await
    .map_err(|_| "STORYBOARD_REFERENCE_INVALID")?
}

async fn prepare_candidate_context(
    workspace: &Path,
    feedback: &Value,
) -> Result<Vec<Value>, String> {
    let Some(filename) = feedback["candidateImage"].as_str() else {
        return Ok(Vec::new());
    };
    let workspace = workspace.to_owned();
    let page_id = feedback["pageId"]
        .as_str()
        .ok_or("STORYBOARD_REQUEST_INVALID")?
        .to_owned();
    let filename = filename.to_owned();
    let candidate_id = feedback["candidateId"].as_str().map(str::to_owned);
    let region_id = feedback["regionId"].as_str().map(str::to_owned);
    tauri::async_runtime::spawn_blocking(move || {
        let mut input = if let Some(region) = region_id {
            prepare_chat_region_image(&workspace, &page_id, &region, &filename, true)?
        } else {
            prepare_chat_candidate_image(&workspace, &page_id, &filename)?
        };
        if let Some(id) = &candidate_id {
            if let Some(label) = input.first_mut() {
                let text = label["text"].as_str().unwrap_or_default();
                label["text"] = json!(format!("{text}. Candidate ID: {id}"));
            }
        }
        Ok(input)
    })
    .await
    .map_err(|_| "STORYBOARD_REFERENCE_INVALID")?
}

fn stored_manuscript(state: &ProjectState) -> Option<&str> {
    state
        .storyboard
        .as_ref()
        .map(|board| board.source.as_str())
        .filter(|source| !source.is_empty() && valid_direction(source, MAX_SOURCE_UNITS))
}

fn merge_tool_plan(prior: Option<&Value>, next: Value) -> Result<Value, String> {
    if prior.is_none() {
        return Ok(next);
    }
    let mut merged = prior.cloned().ok_or(INVALID_RESPONSE)?;
    let fields = next.as_object().ok_or(INVALID_RESPONSE)?;
    let next_actions = next["actions"].as_array().ok_or(INVALID_RESPONSE)?;
    let current_actions = merged["actions"].as_array_mut().ok_or(INVALID_RESPONSE)?;
    for action in next_actions {
        if action["type"] == "edit" && action["scene"].is_string() {
            // A subsequent explicit write to the same scene replaces the
            // staged field while retaining earlier caption/layout changes.
            for previous in current_actions.iter_mut().filter(|previous| {
                previous["type"] == "edit" && previous["pageId"] == action["pageId"]
            }) {
                if let Some(fields) = previous.as_object_mut() {
                    fields.remove("scene");
                }
            }
            current_actions.retain(|previous| {
                previous["type"] != "edit"
                    || previous.as_object().is_some_and(|fields| {
                        fields.keys().any(|key| {
                            !matches!(
                                key.as_str(),
                                "type" | "pageId" | "textLayer" | "typographyScope"
                            )
                        })
                    })
            });
        }
        current_actions.push(action.clone());
    }
    for (key, value) in fields {
        if key == "actions" || key == "reply" || value.is_null() {
            continue;
        }
        if merged.get(key).is_some_and(|value| !value.is_null()) {
            return Err(invalid_operation("CONFLICTING_EDITOR_OPERATIONS"));
        }
        merged[key] = value.clone();
    }
    if let Some(reply) = next.get("reply").filter(|reply| reply.is_string()) {
        merged["reply"] = reply.clone();
    }
    Ok(merged)
}

fn discard_scene_after_failed_auto_refine(
    prior: &mut Value,
    page: &str,
    region: Option<&str>,
) -> bool {
    let Some(actions) = prior["actions"].as_array_mut() else {
        return false;
    };
    if actions.iter().any(|action| {
        action["type"] == "illustrate"
            && action["pageId"] == page
            && action["regionId"].as_str() == region
            && action.get("autoRefine").is_some()
    }) {
        // A rejected repeat must not modify a candidate already staged for review.
        return false;
    }
    let page_scene = take_target_scene_edits(actions, page, None);
    let region_scene = region.and_then(|id| take_target_scene_edits(actions, page, Some(id)));
    page_scene.is_some() || region_scene.is_some()
}

struct EditorToolTurn<'a> {
    app: &'a AppHandle,
    workspace: &'a Path,
    turn: &'a EditorTurnContext<'a>,
    page_scope: Option<&'a str>,
    current_codex_model: Option<(&'a str, Option<&'a str>)>,
    attached_source: Option<&'a str>,
    stored_source: Option<&'a str>,
    conversation_id: &'a str,
    history: RetainedHistory<'a>,
    previous_execution: Option<&'a Value>,
    evidence: ImageEvidence,
    staged: Option<Value>,
    resolved: Option<ChatReply>,
    question_requested: bool,
    pending_image_input: Vec<Value>,
    pending_image_reads: Vec<(Vec<String>, bool)>,
    pending_region_reads: Vec<(String, String, Option<String>)>,
    image_continuations: usize,
}

impl RegisteredToolHandler for EditorToolTurn<'_> {
    fn call(
        &mut self,
        call: RegisteredToolCall,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Vec<Value>, String>> + Send + '_>>
    {
        Box::pin(self.call_tool(call))
    }

    fn user_followup(&mut self) {
        self.staged = None;
        self.resolved = None;
        self.question_requested = false;
    }
}

fn finish_editor_tool_turn(
    resolved: Option<ChatReply>,
    question_requested: bool,
    final_text: Option<String>,
) -> Result<ChatReply, String> {
    let has_plan = resolved.is_some();
    let mut result = resolved.unwrap_or_default();
    if question_requested && result.resolution.clarification.is_none() {
        return Err(invalid_operation("EXPECTED_CLARIFICATION"));
    }
    if let Some(question) = &result.resolution.clarification {
        result.reply = question.question.clone();
    } else {
        // A model response is dialogue only, even if it resembles an action.
        result.reply = final_text.unwrap_or_default();
    }
    if result.reply.len() > 24_000
        || result.reply.contains('\0')
        || (!has_plan && result.reply.trim().is_empty())
    {
        return Err(INVALID_RESPONSE.to_string());
    }
    Ok(result)
}

impl EditorToolTurn<'_> {
    fn workspace_id(&self) -> Result<&str, String> {
        self.turn.editor["workspaceId"]
            .as_str()
            .ok_or_else(|| INVALID_RESPONSE.to_owned())
    }

    fn revision(&self) -> Result<&str, String> {
        self.turn.editor["lastModified"]
            .as_str()
            .ok_or_else(|| INVALID_RESPONSE.to_owned())
    }

    fn language(&self) -> Result<&str, String> {
        self.turn.editor["language"]
            .as_str()
            .ok_or_else(|| INVALID_RESPONSE.to_owned())
    }

    fn verify_live(&self) -> Result<(), String> {
        // These tools read a captured context and stage plans. The editor checks
        // the live book or target page before applying a staged result.
        require_workspace(&self.app.state::<ProjectManager>(), self.workspace_id()?)
    }

    fn read_manuscript(
        &self,
        source: ManuscriptSource,
        offset: usize,
        limit: usize,
    ) -> Result<Vec<Value>, String> {
        self.verify_live()?;
        let text = match source {
            ManuscriptSource::Attached => self.attached_source,
            ManuscriptSource::Stored => self.stored_source,
        };
        let mut chunk = manuscript_chunk(source, text, offset, limit)?;
        chunk["workspaceId"] = json!(self.workspace_id()?);
        chunk["lastModified"] = json!(self.revision()?);
        chunk["language"] = json!(self.language()?);
        Ok(vec![tool_text(&chunk)])
    }

    async fn read_images(
        &mut self,
        page_ids: Vec<String>,
        rendered: bool,
    ) -> Result<Vec<Value>, String> {
        if self.image_continuations >= 2 {
            return Err("IMAGE_CONTINUATION_LIMIT".to_string());
        }
        self.evidence
            .validate_read(self.turn.editor, &page_ids, rendered)?;
        if self
            .pending_image_reads
            .iter()
            .any(|(ids, kind)| *kind == rendered && page_ids.iter().any(|id| ids.contains(id)))
        {
            return Err("PAGE_IMAGE_ALREADY_REQUESTED".to_string());
        }
        let pending_count: usize = self
            .pending_image_reads
            .iter()
            .map(|(ids, _)| ids.len())
            .sum();
        if self.evidence.original.len()
            + self.evidence.rendered.len()
            + self.evidence.region_reads.len()
            + pending_count
            + self.pending_region_reads.len()
            + page_ids.len()
            > MAX_CHAT_ATTACHMENTS
        {
            return Err("PAGE_IMAGE_LIMIT".to_string());
        }
        self.verify_live()?;
        let mut content = Vec::new();
        if rendered {
            for page_id in &page_ids {
                let preview = live_editor_request(
                    self.app,
                    EditorRequestKind::Preview,
                    Some(self.workspace_id()?),
                    None,
                    Some(self.language()?),
                    Some(page_id),
                )
                .await?;
                let url = preview
                    .get("dataUrl")
                    .and_then(Value::as_str)
                    .ok_or("STORYBOARD_PREVIEW_INVALID")?;
                preview_png(url)?;
                content.push(text_input(json!({"pageId":page_id,"source":"rendered","label":"Rendered page preview including editor layout"}))?);
                content.push(json!({"type":"image","url":url}));
            }
        } else {
            content = prepare_inspected_images(
                self.workspace,
                self.turn.project.ok_or(INVALID_RESPONSE)?,
                self.language()?,
                &page_ids,
            )
            .await?;
        }
        self.verify_live()?;
        self.pending_image_input.extend(content);
        self.pending_image_reads.push((page_ids.clone(), rendered));
        Ok(vec![tool_text(&json!({
            "status":"imageInputPending","pageIds":page_ids,
            "source":if rendered {"rendered"}else{"original"},
            "message":"The requested images are ready and will be provided as direct labeled multimodal input in a continuation of this same task. End this model turn and wait for them. No edits or questions may be staged before they are supplied."
        }))])
    }

    async fn read_region_image(
        &mut self,
        page_id: String,
        region_id: String,
        candidate_id: Option<String>,
    ) -> Result<Vec<Value>, String> {
        if self.image_continuations >= 2 {
            return Err("IMAGE_CONTINUATION_LIMIT".into());
        }
        let region =
            image_region(self.turn.editor, &page_id, &region_id).ok_or("REGION_NOT_FOUND")?;
        let key = (page_id.clone(), region_id.clone(), candidate_id.clone());
        if self.evidence.region_reads.contains(&key) || self.pending_region_reads.contains(&key) {
            return Err("REGION_IMAGE_ALREADY_REQUESTED".into());
        }
        let pending_count: usize = self
            .pending_image_reads
            .iter()
            .map(|(ids, _)| ids.len())
            .sum();
        if self.evidence.original.len()
            + self.evidence.rendered.len()
            + self.evidence.region_reads.len()
            + pending_count
            + self.pending_region_reads.len()
            >= MAX_CHAT_ATTACHMENTS
        {
            return Err("PAGE_IMAGE_LIMIT".into());
        }
        let candidate = if let Some(id) = candidate_id.as_deref() {
            let filename = review_candidate(self.turn.editor, &page_id, Some(&region_id), id)
                .and_then(|value| value["candidateImage"].as_str())
                .ok_or("INVALID_PAGE_CANDIDATE_BASIS")?;
            Some((id, filename))
        } else {
            if region["hasImage"] != true {
                return Err("STORYBOARD_REFERENCE_MISSING".into());
            }
            None
        };
        self.verify_live()?;
        let content = prepare_inspected_region_image(
            self.workspace,
            self.turn.project.ok_or(INVALID_RESPONSE)?,
            self.language()?,
            &page_id,
            &region_id,
            candidate,
        )
        .await?;
        self.verify_live()?;
        self.pending_image_input.extend(content);
        self.pending_region_reads.push(key);
        Ok(vec![tool_text(
            &json!({"status":"imageInputPending","pageId":page_id,"regionId":region_id,"candidateId":candidate_id,
            "message":"This exact region image will be delivered directly in a continuation of this same task. End this model turn and wait for it before editing."}),
        )])
    }

    fn take_image_continuation(&mut self) -> Result<Option<Vec<Value>>, String> {
        if self.pending_image_input.is_empty() {
            return Ok(None);
        }
        self.verify_live()?;
        let reads = std::mem::take(&mut self.pending_image_reads);
        let region_reads = std::mem::take(&mut self.pending_region_reads);
        let mut read_labels: Vec<_> = reads.iter().map(|(ids, rendered)| {
            json!({"pageIds":ids,"source":if *rendered {"rendered"}else{"original"}})
        }).collect();
        read_labels.extend(region_reads.iter().map(|(page, region, candidate)| {
            json!({"pageId":page,"regionId":region,"candidateId":candidate,"source":if candidate.is_some() {"candidate"} else {"original-region"}})
        }));
        let mut input = vec![text_input(json!({
            "editorImageContinuation":read_labels,
            "instruction":"These are the page or region images requested for the original user task. Inspect the actual labeled images now and continue that task. No editor changes have been committed. Use the registered editor tools for any needed operations."
        }))?];
        input.append(&mut self.pending_image_input);
        // Evidence is available to subsequent tool calls of the continuation.
        // A failed transport discards this entire uncommitted editor turn.
        for (ids, rendered) in reads {
            self.evidence.delivered(&ids, rendered);
        }
        self.evidence.region_reads.extend(region_reads);
        self.image_continuations += 1;
        Ok(Some(input))
    }

    fn discard_staged_changes_for_restyle(&mut self) -> bool {
        if self.staged.as_ref().is_none_or(|prior| {
            prior["actions"]
                .as_array()
                .and_then(|actions| restyle_action(actions))
                .is_some()
        }) {
            return false;
        }
        // Restyle is a single candidate operation. Do not commit earlier edits
        // on their own when the model attempted to include them in this restyle.
        self.staged = None;
        self.resolved = None;
        true
    }

    fn stage(&mut self, plan: Value) -> Result<Vec<Value>, String> {
        if plan["actions"]
            .as_array()
            .and_then(|actions| restyle_action(actions))
            .is_some()
            && self.discard_staged_changes_for_restyle()
        {
            return Err(invalid_operation(
                "RESTYLE_REQUIRES_OWN_OPERATION|PRIOR_CHANGES_NOT_STAGED",
            ));
        }
        let destination = plan["actions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|action| action["type"] == "illustrate" && action.get("autoRefine").is_some())
            .and_then(|action| {
                Some((
                    action["pageId"].as_str()?.to_owned(),
                    action["regionId"].as_str().map(str::to_owned),
                ))
            });
        let result = self.stage_plan(plan);
        if let (Err(error), Some((page, region))) = (&result, destination) {
            if let Some(prior) = self.staged.clone().and_then(|mut prior| {
                discard_scene_after_failed_auto_refine(&mut prior, &page, region.as_deref())
                    .then_some(prior)
            }) {
                self.resolved = resolve_sparse_plan(prior.clone(), self.turn, &self.evidence).ok();
                self.staged = self.resolved.as_ref().map(|_| prior);
                return Err(format!("{error}|TARGET_SCENE_NOT_STAGED"));
            }
        }
        result
    }

    fn stage_plan(&mut self, plan: Value) -> Result<Vec<Value>, String> {
        let requested_question = plan
            .get("clarification")
            .is_some_and(|question| !question.is_null());
        if self.question_requested && !requested_question {
            return Err(invalid_operation("AWAITING_USER_CLARIFICATION"));
        }
        let merged = merge_tool_plan(
            if requested_question {
                None
            } else {
                self.staged.as_ref()
            },
            plan,
        )?;
        let result = resolve_sparse_plan(merged.clone(), self.turn, &self.evidence)?;
        if let Some(page_id) = self.page_scope {
            require_page_chat_result(&result, page_id)?;
        }
        verify_style_sources(&result, self.workspace, self.revision()?, self.language()?)?;
        for action in &result.actions {
            if let Some(candidate_id) = action["candidateId"].as_str() {
                let page_id = action["pageId"].as_str().ok_or(INVALID_RESPONSE)?;
                let region_id = action["regionId"].as_str();
                let candidate =
                    review_candidate(self.turn.editor, page_id, region_id, candidate_id)
                        .ok_or_else(|| invalid_operation("INVALID_PAGE_CANDIDATE_BASIS"))?;
                let filename = candidate["candidateImage"]
                    .as_str()
                    .ok_or(INVALID_RESPONSE)?;
                if let Some(region) = region_id {
                    prepare_chat_region_image(self.workspace, page_id, region, filename, true)
                } else {
                    prepare_chat_candidate_image(self.workspace, page_id, filename)
                }
                .map_err(|_| invalid_operation("INVALID_PAGE_CANDIDATE_BASIS"))?;
            }
        }
        self.verify_live()?;
        let projected: Vec<_> = staged_region_facts(&result.actions, self.turn)?
            .iter()
            .map(|page| projected_page_view(page, &[EditorContextPart::Index]))
            .collect();
        let mut receipt = json!({"status":"staged","actionCount":result.actions.len()});
        if let Some(target) = &result.resolution.target {
            receipt["target"] = json!(target);
        }
        if !projected.is_empty() {
            receipt["projectedPages"] = json!(projected);
        }
        if result.resolution.clarification.is_some() {
            receipt["awaitingUser"] = json!(true);
        }
        let receipt = tool_text(&receipt);
        self.staged = Some(merged);
        self.resolved = Some(result);
        Ok(vec![receipt])
    }

    async fn call_tool(&mut self, call: RegisteredToolCall) -> Result<Vec<Value>, String> {
        self.verify_live()?;
        if !self.pending_image_input.is_empty() && !crate::editor_tools::is_read_tool(&call.name) {
            return Err("IMAGE_INPUT_PENDING".to_string());
        }
        if call.name == "ask_user" {
            // The model has asked to pause for a user answer. An invalid
            // question must not accidentally release earlier staged mutations.
            self.question_requested = true;
            self.staged = None;
            self.resolved = None;
        }
        let parsed = parse_tool_call(&call.name, &call.arguments);
        if let Err(error) = &parsed {
            if call.name == "restyle_illustration" && self.discard_staged_changes_for_restyle() {
                return Err(format!("{error}|PRIOR_CHANGES_NOT_STAGED"));
            }
        }
        match parsed? {
            EditorToolCall::Context(request) => {
                let request = context_request_for_target(request, self.turn.target);
                let mut context = project_editor_context(self.turn.editor, &request)?;
                context["canPaginate"] = json!(self.turn.can_paginate);
                context["storedManuscriptAvailable"] = json!(self.stored_source.is_some());
                if let Some(plan) = &self.resolved {
                    let projected =
                        projected_context_pages(&plan.actions, self.turn, &request, &context)?;
                    if !projected.is_empty() {
                        context["stagedPageRegions"] = json!(projected);
                    }
                }
                Ok(vec![tool_text(&context)])
            }
            EditorToolCall::PageImages { page_ids, rendered } => {
                self.read_images(page_ids, rendered).await
            }
            EditorToolCall::RegionImage {
                page_id,
                region_id,
                candidate_id,
            } => {
                self.read_region_image(page_id, region_id, candidate_id)
                    .await
            }
            EditorToolCall::Manuscript {
                source,
                offset,
                limit,
            } => self.read_manuscript(source, offset, limit),
            EditorToolCall::DescribeTools { names } => {
                Ok(vec![tool_text(&describe_editor_tools(&names)?)])
            }
            EditorToolCall::History {
                sequences,
                after_sequence,
                limit,
                detail,
            } => {
                let load =
                    || load_native_history(self.app, self.workspace_id()?, self.conversation_id);
                let response = self.history.inspect(
                    sequences.as_deref(),
                    after_sequence,
                    limit,
                    detail,
                    self.previous_execution,
                    Some((self.conversation_id, &load)),
                )?;
                self.verify_live()?;
                Ok(vec![tool_text(&response)])
            }
            EditorToolCall::Plan(plan) => self.stage(plan),
            EditorToolCall::Style(operation) => {
                let reads_only = crate::editor_tools::is_read_tool(&call.name);
                if self.page_scope.is_some() && !reads_only {
                    return Err("STORYBOARD_PAGE_CONVERSATION_SCOPE".into());
                }
                if self.question_requested && !reads_only {
                    return Err(invalid_operation("AWAITING_USER_CLARIFICATION"));
                }
                // Fitting and library saves are independent native operations. Adoption
                // is staged with the same post-turn CAS as other project mutations.
                if !reads_only {
                    chat_project_state(self.app, self.workspace_id()?, self.revision()?)?;
                }
                let outcome = execute_style_tool(
                    self.app,
                    StyleToolContext {
                        workspace_id: self.workspace_id()?,
                        revision: self.revision()?,
                        language: self.language()?,
                        attachments: self.turn.attachments,
                        current_codex_model: self.current_codex_model,
                    },
                    operation,
                )
                .await?;
                match outcome {
                    StyleToolResult::Receipt(receipt) => Ok(vec![tool_text(&receipt)]),
                    StyleToolResult::DeferredPlan(plan) => self.stage(plan),
                }
            }
        }
    }

    fn finish(self, final_text: Option<String>) -> Result<ChatReply, String> {
        finish_editor_tool_turn(self.resolved, self.question_requested, final_text)
    }
}

fn require_page_chat_result(result: &ChatReply, page_id: &str) -> Result<(), String> {
    let actions_on_page = result.actions.iter().all(|action| {
        if action["type"] == "transferArtwork" {
            return ["from", "to"].iter().any(|key| action[*key]["pageId"] == page_id);
        }
        if action["type"] == "editScenes" {
            return matches!(action_target(action), Some(StoryboardChatTarget::Page { id }) if id == page_id);
        }
        matches!(
            action["type"].as_str(),
            Some("edit" | "illustrate" | "layout" | "regions" | "select")
        ) && action["pageId"].as_str() == Some(page_id)
            && action["typographyScope"] != "bodyDefault"
    });
    if !actions_on_page
        || result.character_extraction.is_some()
        || result.character_design.is_some()
        || result.style_references.is_some()
        || result.style_design.is_some()
        || result.style_profile_apply.is_some()
        || result
            .resolution
            .page_feedback_page_id
            .as_deref()
            .is_some_and(|id| id != page_id)
    {
        return Err("STORYBOARD_PAGE_CONVERSATION_SCOPE".into());
    }
    Ok(())
}

async fn run_chat(
    previous: Option<NativeChatSession>,
    app: &AppHandle,
    workspace: &Path,
    provider: ChatProvider,
    model: &str,
    effort: Option<&str>,
    turn: &EditorTurnContext<'_>,
    source: Option<&str>,
    stored_source: Option<&str>,
    message: &str,
    retained_history: RetainedHistory<'_>,
    conversation_id: &str,
    feedback: Option<Value>,
    previous_execution: Option<&Value>,
    page_scope: Option<&str>,
    followups: &ChatFollowups,
) -> Result<(ChatReply, NativeChatSession, Option<ChatTokenUsage>), String> {
    let previous = previous.filter(|session| session.reusable(provider, model, effort));
    // A native provider session only knows the exchanges that occurred before
    // its own last successful turn. Rehydrate bounded shared dialogue after
    // a provider switch, model change, runtime restart or expired session.
    let received_through = previous.as_ref().map(|session| session.completed_exchanges);
    let mut session = match previous {
        Some(session) => session,
        None => NativeChatSession::start(provider, workspace, model, effort).await?,
    };
    let mut data = prepare_turn_data(
        turn,
        source,
        stored_source.is_some(),
        message,
        Some(DialogueReplay {
            history: retained_history,
            received_through,
        }),
        feedback,
        previous_execution,
    );
    if let Some(page_id) = page_scope {
        data["pageConversation"] = json!({"pageId":page_id,
            "instruction":"This independent conversation edits this page and its regions. You may read other pages for reference. For a requested artwork move or swap, use transfer_artwork with this page as one endpoint. Use the book conversation for other edits outside this page."});
    }
    let mut input = vec![text_input(data.clone())?];
    input.extend(prepare_user_attachments(workspace, turn.attachments).await?);
    input.extend(prepare_candidate_context(workspace, &data["pageFeedbackRequest"]).await?);
    let mut editor = EditorToolTurn {
        app,
        workspace,
        turn,
        page_scope,
        current_codex_model: (provider == ChatProvider::Codex).then_some((model, effort)),
        attached_source: source,
        stored_source,
        conversation_id,
        history: retained_history,
        previous_execution,
        evidence: ImageEvidence::default(),
        staged: None,
        resolved: None,
        question_requested: false,
        pending_image_input: Vec::new(),
        pending_image_reads: Vec::new(),
        pending_region_reads: Vec::new(),
        image_continuations: 0,
    };
    let mut usage = ChatTokenUsage::zero();
    let narrative = loop {
        let outcome = session
            .run_dynamic_turn(model, effort, input, &mut editor, followups)
            .await?;
        usage.accumulate(outcome.usage);
        let continuation = editor.take_image_continuation()?;
        let additions = followups.take_pending(continuation.is_none())?;
        if continuation.is_none() && additions.is_empty() {
            break outcome.text;
        }
        input = continuation.unwrap_or_default();
        if !additions.is_empty() {
            editor.user_followup();
            input.push(followup_input(&additions));
        }
    };
    let result = editor.finish(narrative)?;
    session.last_used = Instant::now();
    session.last_effort = effort.map(str::to_owned);
    Ok((result, session, usage.present()))
}

fn verify_style_sources(
    reply: &ChatReply,
    workspace: &Path,
    revision: &str,
    language: &str,
) -> Result<(), String> {
    let references = reply
        .style_references
        .as_ref()
        .or_else(|| reply.style_design.as_ref().map(|design| &design.references));
    if let Some(references) = references {
        // Validate the chosen IDs directly against the synchronized workspace,
        // even when the model did not need to inspect the images first.
        style_page_sources(workspace, revision, language, &references.page_ids)?;
        for name in &references.attachment_filenames {
            crate::storyboard_assets::reference_path(workspace, name)?;
        }
    }
    Ok(())
}

fn result_contract(
    thread_id: String,
    result: ChatReply,
    usage: Option<ChatTokenUsage>,
) -> StoryboardChatResult {
    StoryboardChatResult {
        thread_id,
        reply: result.reply,
        actions: result.actions,
        usage,
        character_extraction: result.character_extraction,
        character_design: result.character_design,
        style_references: result.style_references,
        style_design: result.style_design,
        style_profile_apply: result.style_profile_apply,
        resolution: result.resolution,
    }
}

/// The external MCP server and native dynamic tool session share the same
/// structural resolver. MCP callers supply image provenance from the actual
/// read tools in their own scoped session; neither path guesses crop sources.
pub(crate) fn resolve_tool_plan_for_mcp(
    plan: Value,
    context: &Value,
    original_pages: &[String],
    rendered_pages: &[String],
    attachments: &[String],
    can_paginate: bool,
    project: &ProjectState,
) -> Result<Value, String> {
    let turn = EditorTurnContext {
        editor: context,
        target: None,
        attachments,
        can_paginate,
        project: Some(project),
    };
    let evidence = ImageEvidence {
        original: original_pages.to_vec(),
        rendered: rendered_pages.to_vec(),
        region_reads: Vec::new(),
    };
    let result = resolve_sparse_plan(plan, &turn, &evidence)?;
    serde_json::to_value(result_contract("external-mcp".to_owned(), result, None))
        .map_err(|_| INVALID_RESPONSE.to_string())
}

fn valid_execution_receipt(receipt: &Value, thread_id: &str) -> bool {
    receipt.as_object().is_some_and(|fields| {
        fields.keys().all(|key| {
            matches!(
                key.as_str(),
                "threadId"
                    | "requestId"
                    | "status"
                    | "projectRevision"
                    | "changed"
                    | "queued"
                    | "target"
                    | "review"
                    | "error"
            )
        })
    }) && serde_json::to_vec(receipt).is_ok_and(|bytes| bytes.len() <= 16_000)
        && receipt["threadId"].as_str() == Some(thread_id)
        && receipt["requestId"]
            .as_str()
            .is_some_and(|id| valid_id(id, 128))
        && receipt["projectRevision"]
            .as_str()
            .is_some_and(|revision| !revision.is_empty() && revision.len() <= 128)
        && matches!(
            receipt["status"].as_str(),
            Some(
                "applied"
                    | "review"
                    | "queued"
                    | "clarify"
                    | "replied"
                    | "failed"
                    | "stopped"
                    | "declined"
            )
        )
        && receipt["changed"].is_boolean()
        && receipt["queued"].as_u64().is_some_and(|count| count <= 120)
        && receipt.get("target").is_none_or(|target| {
            serde_json::from_value::<StoryboardChatTarget>(target.clone()).is_ok()
        })
        && receipt.get("error").is_none_or(|error| {
            error
                .as_str()
                .is_some_and(|text| valid_direction(text, 2000))
        })
        && receipt.get("review").is_none_or(|review| {
            review.as_object().is_some_and(|fields| fields.len() == 2)
                && matches!(
                    review["kind"].as_str(),
                    Some("pagination" | "character" | "style" | "page")
                )
                && review["id"].as_str().is_some_and(|id| valid_id(id, 128))
        })
}

#[tauri::command]
pub async fn storyboard_chat(
    app: AppHandle,
    workspace_id: String,
    request_id: String,
    thread_id: Option<String>,
    page_scope: Option<String>,
    provider: Option<String>,
    model: String,
    effort: Option<String>,
    message: String,
    context: Value,
    source: Option<String>,
    target: Option<StoryboardChatTarget>,
    page_feedback: Option<StoryboardChatPageFeedback>,
    attachments: Option<Vec<String>>,
    execution_receipt: Option<Value>,
) -> Result<StoryboardChatResult, String> {
    let mut context = context;
    let provider = ChatProvider::parse(provider.as_deref())?;
    validate_model_choice(&model, effort.as_deref()).map_err(|error| {
        if provider == ChatProvider::Agy {
            "AGY_MODEL_INVALID".into()
        } else {
            error
        }
    })?;
    // AGY's catalog model IDs include any applicable effort. Its actual
    // session catalog is authoritative, including future level suffixes.
    if provider == ChatProvider::Agy
        && effort.as_deref().is_some_and(|requested| {
            model
                .rsplit_once('-')
                .is_none_or(|(_, suffix)| suffix != requested)
        })
    {
        return Err("AGY_MODEL_INVALID".into());
    }
    let manager = app.state::<ProjectManager>();
    require_workspace(&manager, &workspace_id)?;
    let attachments = attachments.unwrap_or_default();
    validate_attachment_names(&attachments)?;
    let workspace = project_storage::get_workspace_dir_for_active(&app, &workspace_id)?;
    let revision = context["lastModified"]
        .as_str()
        .filter(|revision| !revision.is_empty() && revision.len() <= 128)
        .ok_or("STORYBOARD_REQUEST_INVALID")?
        .to_owned();
    let language = context["language"]
        .as_str()
        .filter(|language| !language.is_empty() && language.len() <= 80)
        .ok_or("STORYBOARD_REQUEST_INVALID")?
        .to_owned();
    if (message.trim().is_empty()
        && target.is_none()
        && attachments.is_empty()
        && source.is_none()
        && !page_feedback
            .as_ref()
            .is_some_and(|feedback| feedback.mode == PageFeedbackMode::Illustration))
        || !valid_direction(&message, MAX_CHAT_MESSAGE_UNITS)
        || !valid_id(&request_id, 128)
        || source
            .as_deref()
            .is_some_and(|source| !valid_direction(source, MAX_SOURCE_UNITS))
        || context["workspaceId"].as_str() != Some(workspace_id.as_str())
        || !context["pages"].is_array()
        || !context["characters"].is_array()
        || !font_catalog_valid(&context)
        || serde_json::to_vec(&context).map_or(true, |encoded| encoded.len() > MAX_CONTEXT_BYTES)
    {
        return Err("STORYBOARD_REQUEST_INVALID".to_string());
    }
    let state = chat_project_state(&app, &workspace_id, &revision).map_err(|error| {
        if error == "STALE_PROJECT_STATE" {
            "STUDIO_CHAT_SNAPSHOT_MOVED".into()
        } else {
            error
        }
    })?;
    if !context_matches_project(&state, &context, &language) {
        return Err("STORYBOARD_REQUEST_INVALID".to_string());
    }
    annotate_editor_page_facts(&state, &mut context)?;
    if target
        .as_ref()
        .is_some_and(|target| !target.exists(&context))
    {
        return Err("STORYBOARD_REQUEST_INVALID".into());
    }
    if let Some(id) = page_scope.as_ref() {
        let scope = StoryboardChatTarget::Page { id: id.clone() };
        if context["selectedPageId"].as_str() != Some(id.as_str())
            || !scope.exists(&context)
            || !target.as_ref().is_some_and(|target| scope.contains(target))
            || page_feedback
                .as_ref()
                .and_then(|feedback| feedback.page_id.as_ref())
                .is_some_and(|page| page != id)
        {
            return Err("STORYBOARD_PAGE_CONVERSATION_SCOPE".into());
        }
    }
    let feedback = page_feedback_context(page_feedback.as_ref(), &context)?;
    let stored_source = stored_manuscript(&state);
    let chats = app.state::<StoryboardChats>();
    chats.start_monitor(&app);
    let mut history = chats.begin_for_provider(&workspace_id, thread_id, provider, |id| {
        load_native_history_suffix(&app, &workspace_id, id, MAX_HISTORY, MAX_HISTORY_BYTES)
    })?;
    let followups = history.register_followups(&request_id, &message)?;
    let receipt =
        execution_receipt.filter(|receipt| valid_execution_receipt(receipt, &history.thread_id));
    let previous = history.session.take();
    let mut closed = history.closed.take().ok_or("STORYBOARD_THREAD_EXPIRED")?;
    let turn = EditorTurnContext {
        editor: &context,
        target: target.as_ref(),
        attachments: &attachments,
        can_paginate: page_scope.is_none() && project_can_paginate(&state, &context),
        project: Some(&state),
    };
    let job = run_project_job(
        &app,
        &workspace_id,
        &request_id,
        CHAT_TIMEOUT,
        run_chat(
            previous,
            &app,
            &workspace,
            provider,
            &model,
            effort.as_deref(),
            &turn,
            source.as_deref(),
            stored_source,
            &message,
            RetainedHistory::new(
                &history.history,
                history.completed_exchanges,
                history.durable,
            ),
            &history.thread_id,
            feedback,
            receipt.as_ref(),
            page_scope.as_deref(),
            &followups,
        ),
    );
    let (result, session, usage) = tokio::select! {
        biased;
        _ = &mut closed => return Err("CODEX_REQUEST_CANCELLED".to_string()),
        finished = job => finished?,
    };
    require_workspace(&manager, &workspace_id)?;
    if let Some(page_id) = page_scope.as_deref() {
        require_page_chat_result(&result, page_id)?;
    } else {
        verify_style_sources(&result, &workspace, &revision, &language)?;
    }
    history.record_completed(
        followups.complete_message(message)?,
        &result,
        &revision,
        &attachments,
        Some(&request_id),
        receipt,
        usage,
        Some(session),
        |data| save_native_history(&app, &workspace_id, &history.thread_id, data),
    )?;
    Ok(result_contract(history.thread_id.clone(), result, usage))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storyboard_page_feedback::PageFeedbackAction;

    #[test]
    fn enforces_scope_even_when_a_page_edit_requests_book_typography() {
        let action = json!({"type":"edit", "pageId":"page-1", "text":"A later caption"});
        let mut reply = ChatReply {
            actions: vec![action],
            ..ChatReply::default()
        };
        assert!(require_page_chat_result(&reply, "page-1").is_ok());
        assert!(require_page_chat_result(&reply, "page-2").is_err());
        reply.actions[0]["typographyScope"] = json!("bodyDefault");
        assert!(require_page_chat_result(&reply, "page-1").is_err());
    }

    #[test]
    fn accepts_only_the_target_pages_scene_edit_in_a_page_conversation() {
        let mut reply = ChatReply {
            actions: vec![json!({
                "type":"editScenes", "edits":[{"pageId":"page-1", "scene":"By the river."}]
            })],
            ..ChatReply::default()
        };
        assert!(require_page_chat_result(&reply, "page-1").is_ok());
        assert!(require_page_chat_result(&reply, "page-2").is_err());
        reply.actions[0]["edits"]
            .as_array_mut()
            .unwrap()
            .push(json!({"pageId":"page-2", "scene":"On a bridge."}));
        assert!(require_page_chat_result(&reply, "page-1").is_err());
    }

    fn context() -> Value {
        json!({
            "workspaceId":"book", "lastModified":"revision-1", "language":"zh-CN",
            "selectedPageId":"page-1", "canvasWidth":800, "canvasHeight":600,
            "style":"水彩", "coverText":"影子", "author":"作者",
            "fontOptions":[
                {"family":"serif","weights":[400,700]},
                {"family":"Noto Serif SC","weights":[300,400,700]},
                {"family":"Handmade","weights":[400]}
            ],
            "bodyDefaultTypography":{"fontFamily":"serif","fontSize":20,"fontWeight":400},
            "pages":[
                {"id":"cover","index":0,"role":"cover","number":null,"hasImage":true,"printOnly":false,
                    "text":"影子","scene":"游乐场","textStyle":{"fontFamily":"serif"},"authorTextStyle":{"fontFamily":"Handmade"}},
                {"id":"title","index":1,"role":"title","number":null,"hasImage":true,"printOnly":false},
                {"id":"page-1","index":2,"number":1,"role":"body","scene":"毛毛坐着。","hasImage":true,"printOnly":false,
                    "textStyle":{"fontFamily":"serif"}},
                {"id":"page-2","index":3,"number":2,"role":"body","scene":"小兔站在门口。","hasImage":true,"printOnly":false,
                    "textStyle":{"fontFamily":"Handmade"}},
                {"id":"empty","index":4,"number":3,"role":"body","hasImage":false,"printOnly":false},
                {"id":"print","index":5,"number":4,"role":"body","hasImage":true,"printOnly":true}
            ],
            "characters":[
                {"id":"mao","name":"毛毛","description":"蓝色帽子的小男孩"},
                {"id":"rabbit","name":"小兔","description":"戴黄色围巾的小兔子"}
            ]
        })
    }

    fn scope(context: &Value) -> EditorTurnContext<'_> {
        EditorTurnContext {
            editor: context,
            target: None,
            attachments: &[],
            can_paginate: false,
            project: None,
        }
    }

    #[test]
    fn script_structure_resolves_through_shared_tool_and_validates_page_targets() {
        let mut editor = context();
        editor["pages"][5]["isBackCover"] = json!(true);
        let turn = scope(&editor);
        let operations = json!([
            {"action":"insert","at":{"pageId":"page-1","side":"after"},"text":"新一页"},
            {"action":"move","pageId":"page-2","at":{"pageId":"page-1","side":"before"}},
            {"action":"delete","pageId":"empty"}
        ]);
        let plan = native_tool_plan("edit_script_structure", json!({"operations":operations}));
        let resolved = dispatch(&plan, &turn).unwrap();
        assert_eq!(
            resolved.actions[0],
            json!({"type":"scriptStructure","operations":operations})
        );
        assert_eq!(
            resolved.resolution.target,
            Some(StoryboardChatTarget::Script)
        );
        assert!(require_page_chat_result(&resolved, "page-1").is_err());
        for forbidden in ["cover", "title", "print", "absent"] {
            let plan = native_tool_plan(
                "edit_script_structure",
                json!({"operations":[{"action":"delete","pageId":forbidden}]}),
            );
            assert!(
                dispatch(&plan, &turn).is_err(),
                "unexpected deletion: {forbidden}"
            );
        }
        assert!(parse_tool_call(
            "edit_script_structure",
            &json!({"operations":[{"action":"move","pageId":"page-2"}]})
        )
        .is_err());
        assert!(parse_tool_call(
            "edit_script_structure",
            &json!({"operations":[{"action":"insert","text":"[2] duplicate label"}]})
        )
        .is_err());
    }

    fn page(id: &str) -> StoryboardChatTarget {
        StoryboardChatTarget::Page { id: id.to_owned() }
    }

    fn character(id: &str) -> StoryboardChatTarget {
        StoryboardChatTarget::Character { id: id.to_owned() }
    }

    fn dispatch(response: &Value, turn: &EditorTurnContext<'_>) -> Result<ChatReply, String> {
        resolve_model_reply(
            parse_tool_plan(response.clone())?,
            turn,
            &ImageEvidence::default(),
        )
    }

    fn read_context(context: &Value, args: Value) -> Value {
        let EditorToolCall::Context(request) =
            parse_tool_call("get_editor_context", &args).unwrap()
        else {
            panic!("Expected editor context request");
        };
        project_editor_context(context, &request).unwrap()
    }

    fn replay_context<'a>(
        turn: &'a ChatTurn<'_>,
        received_through: Option<u64>,
    ) -> DialogueReplay<'a> {
        DialogueReplay {
            history: RetainedHistory::new(&turn.history, turn.completed_exchanges, turn.durable),
            received_through,
        }
    }

    struct SyntheticEditor<'a> {
        context: &'a Value,
        calls: Vec<String>,
        result: Option<ChatReply>,
    }
    impl RegisteredToolHandler for SyntheticEditor<'_> {
        fn call(
            &mut self,
            call: RegisteredToolCall,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<Vec<Value>, String>> + Send + '_>,
        > {
            Box::pin(async move {
                match parse_tool_call(&call.name, &call.arguments)? {
                    EditorToolCall::Context(request) => {
                        let context = project_editor_context(self.context, &request)?;
                        self.calls.push(call.name);
                        Ok(vec![tool_text(&context)])
                    }
                    EditorToolCall::DescribeTools { names } => {
                        self.calls.push(call.name);
                        Ok(vec![tool_text(&describe_editor_tools(&names)?)])
                    }
                    EditorToolCall::Plan(plan) => {
                        let result = resolve_sparse_plan(
                            plan,
                            &scope(self.context),
                            &ImageEvidence::default(),
                        )?;
                        self.calls.push(call.name);
                        self.result = Some(result);
                        Ok(vec![tool_text(&json!({"status":"staged"}))])
                    }
                    _ => Err("UNEXPECTED_TEST_TOOL".into()),
                }
            })
        }
    }

    #[tokio::test]
    #[ignore = "requires an installed, signed-in AGY CLI and a live model turn"]
    async fn live_agy_editor_tools_use_shared_parser_and_sparse_plan() {
        let task = TaskDirectory::create().unwrap();
        let workspace = TaskDirectory::create().unwrap();
        let editor = context();
        let mut handler = SyntheticEditor {
            context: &editor,
            calls: Vec::new(),
            result: None,
        };
        let data = prepare_turn_data(&scope(&editor), None, false,
            "请先使用 get_editor_context 读取第1页的现有分镜，然后用编辑工具直接润色这一页的分镜文字，让坐着的毛毛身旁有柔和晨光。只修改分镜文本，保持配文、图像及排版不动。", None, None, None);
        let output = tokio::time::timeout(Duration::from_secs(180), async {
            let mut session = AgySession::start(
                task.path(),
                workspace.path(),
                "gemini-4-neon-high",
                EDITOR_INSTRUCTIONS,
                &tool_specs(),
            )
            .await?;
            session
                .run_dynamic_turn(vec![text_input(data)?], &mut handler)
                .await
        })
        .await
        .expect("online test duration")
        .expect("ACP prompt completed");
        assert!(output.text.is_some());
        assert!(output.usage.and_then(|usage| usage.total_tokens).is_some());
        assert!(handler
            .calls
            .iter()
            .any(|name| name == "get_editor_context"));
        assert_eq!(handler.calls.last().map(String::as_str), Some("edit_pages"));
        let result = handler
            .result
            .expect("real edit_pages produced a valid typed plan");
        assert_eq!(result.actions.len(), 1);
        assert_eq!(result.actions[0]["type"], "editScenes");
        assert_eq!(result.actions[0]["edits"][0]["pageId"], "page-1");
        assert_ne!(result.actions[0]["edits"][0]["scene"], "毛毛坐着。");
        eprintln!(
            "AGY live tools: {:?}; validated editScenes for page-1",
            handler.calls
        );
    }

    #[tokio::test]
    #[ignore = "requires a signed-in AGY CLI and a live oversized editor context turn"]
    async fn live_agy_spilled_context_returns_to_validated_editor_tools() {
        let task = TaskDirectory::create().unwrap();
        let workspace = TaskDirectory::create().unwrap();
        let mut editor = context();
        editor["pages"] = json!((1..=24).map(|number| {
            let marker = if number == 24 { "蓝尾松鼠·晨光标记7492" } else { "树木和花草" };
            json!({"id":format!("synthetic-p{number:02}"),"number":number,"role":"body",
                "hasImage":true,"printOnly":false,"text":("这是虚构绘本的一页配文。小动物在森林里观察天空和花草。".repeat(45)),
                "scene":format!("{} 原始画面标记：{marker}。", "画面表现森林和小动物细致的动作，保留稳定的角色特征和自然背景。".repeat(40))})
        }).collect::<Vec<_>>());
        editor["selectedPageId"] = json!("synthetic-p24");
        let mut handler = SyntheticEditor {
            context: &editor,
            calls: Vec::new(),
            result: None,
        };
        // This explicitly full-book request exercises AGY's large read spill
        // continuation despite the normally focused initial editor context.
        let data = prepare_turn_data(&scope(&editor), None, false,
            "请先调用 get_editor_context，scope 为 book、parts 为 text 和 scene，读取完整绘本上下文作故事连贯性核对。如果返回结果很大，请读完 AGY 自己提供的完整结果 artifact。找到最后一页分镜的原始画面标记，保留标记原文，将该页分镜润色成晨光下的森林画面。通过 edit_pages 真正提交最后一页分镜的修改，只改分镜。", None, None, None);
        let (output, spill_reads) = tokio::time::timeout(Duration::from_secs(180), async {
            let mut session = AgySession::start(
                task.path(),
                workspace.path(),
                "gemini-4-neon-high",
                EDITOR_INSTRUCTIONS,
                &tool_specs(),
            )
            .await?;
            let narrative = session
                .run_dynamic_turn(vec![text_input(data)?], &mut handler)
                .await?;
            Ok::<_, String>((narrative, session.verified_spill_reads()))
        })
        .await
        .expect("online test duration")
        .expect("ACP tool spill turn completed");
        assert!(output.text.is_some());
        assert!(output.usage.and_then(|usage| usage.total_tokens).is_some());
        assert!(
            spill_reads > 0,
            "real AGY read_file spill must have been verified"
        );
        assert!(handler
            .calls
            .iter()
            .any(|name| name == "get_editor_context"));
        assert_eq!(handler.calls.last().map(String::as_str), Some("edit_pages"));
        let result = handler.result.expect("validated sparse editor plan");
        assert_eq!(result.actions.len(), 1);
        assert_eq!(result.actions[0]["type"], "editScenes");
        assert_eq!(result.actions[0]["edits"][0]["pageId"], "synthetic-p24");
        assert!(result.actions[0]["edits"][0]["scene"]
            .as_str()
            .unwrap()
            .contains("蓝尾松鼠·晨光标记7492"));
        eprintln!(
            "AGY verified {spill_reads} actual artifact reads; staged editScenes for synthetic-p24"
        );
    }

    fn actions(items: Vec<Value>) -> Value {
        json!({"reply":"计划","actions":items})
    }

    fn composition_book() -> (ProjectState, Value) {
        let mut state = ProjectState::default();
        state.visible_images = vec![
            "blank://story-cover".into(),
            "original.png".into(),
            "blank://story-p2".into(),
        ];
        state.storyboard = Some(crate::project_model::Storyboard {
            page_ids: vec!["cover".into(), "p1".into(), "p2".into()],
            ..Default::default()
        });
        state.language_mut(Some("zh-CN")).unwrap().script =
            "[Cover]\nStory\n[1]\nThe first caption.\n[2]\nAnother page.".into();
        let mut context = json!({"workspaceId":"book","lastModified":"revision-1","language":"zh-CN",
        "selectedPageId":"p1","characters":[],"canvasWidth":800,"canvasHeight":600,"pages":[
            {"id":"cover","index":0,"role":"cover","number":null,"hasImage":false,"printOnly":false},
            {"id":"p1","index":1,"role":"body","number":1,"hasImage":true,"printOnly":false},
            {"id":"p2","index":2,"role":"body","number":2,"hasImage":false,"printOnly":false}
        ]});
        annotate_editor_page_facts(&state, &mut context).unwrap();
        (state, context)
    }

    fn native_tool_plan(name: &str, args: Value) -> Value {
        match parse_tool_call(name, &args).unwrap() {
            EditorToolCall::Plan(plan) => plan,
            _ => panic!("tool {name} should return a plan"),
        }
    }

    #[test]
    fn restyle_stages_existing_legacy_art_and_exact_region_with_transport_parity() {
        let (mut state, mut context) = composition_book();
        let board = state.storyboard.as_mut().unwrap();
        board.style = "Paper cut shapes".into();
        board.scenes.insert("p1".into(), "Original scene".into());
        let legacy = native_tool_plan(
            "restyle_illustration",
            json!({"pageId":"p1","styleSource":"project"}),
        );
        let mut turn = scope(&context);
        turn.project = Some(&state);
        let reply = resolve_sparse_plan(legacy.clone(), &turn, &ImageEvidence::default()).unwrap();
        assert_eq!(reply.resolution.target, Some(page("p1")));
        assert_eq!(
            reply.actions,
            legacy["actions"].as_array().unwrap().as_slice()
        );
        assert!(staged_region_facts(&reply.actions, &turn)
            .unwrap()
            .is_empty());
        assert_eq!(state.visible_images[1], "original.png");
        assert_eq!(
            state.storyboard.as_ref().unwrap().scenes["p1"],
            "Original scene"
        );
        assert_eq!(
            resolve_tool_plan_for_mcp(legacy.clone(), &context, &[], &[], &[], false, &state)
                .unwrap()["actions"],
            json!(reply.actions)
        );
        let wrong_pin = page("p2");
        turn.target = Some(&wrong_pin);
        assert!(resolve_sparse_plan(legacy.clone(), &turn, &ImageEvidence::default()).is_err());

        state
            .set_page_layout("p1", PageLayoutPreset::Columns)
            .unwrap();
        annotate_editor_page_facts(&state, &mut context).unwrap();
        let mut turn = scope(&context);
        turn.project = Some(&state);
        let attachments: Vec<String> = ['a', 'b']
            .map(|part| format!("style-ref-{}.png", part.to_string().repeat(64)))
            .to_vec();
        turn.attachments = &attachments;
        assert!(
            resolve_sparse_plan(legacy, &turn, &ImageEvidence::default())
                .err()
                .unwrap()
                .contains("RESTYLE_REQUIRES_EXACT_IMAGE_TARGET")
        );
        let exact = native_tool_plan(
            "restyle_illustration",
            json!({"pageId":"p1","regionId":"image-1",
            "styleSource":"attachments","styleAttachmentFilenames":[attachments[1]]}),
        );
        let reply = resolve_sparse_plan(exact.clone(), &turn, &ImageEvidence::default()).unwrap();
        assert_eq!(
            reply.resolution.target,
            Some(StoryboardChatTarget::Region {
                page_id: "p1".to_owned(),
                id: "image-1".to_owned(),
            })
        );
        assert_eq!(
            reply.actions[0]["restyle"]["styleAttachmentFilenames"],
            json!([attachments[1]])
        );
        assert_eq!(
            resolve_tool_plan_for_mcp(
                exact.clone(),
                &context,
                &[],
                &[],
                &attachments,
                false,
                &state
            )
            .unwrap()["actions"],
            json!(reply.actions)
        );
        // A valid workspace-shaped filename or a page read does not authorize a style input.
        assert!(resolve_tool_plan_for_mcp(
            exact.clone(),
            &context,
            &["p1".into()],
            &[],
            &attachments[..1],
            false,
            &state
        )
        .unwrap_err()
        .contains("RESTYLE_ATTACHMENT_NOT_IN_REQUEST"));
        let mut empty_region = exact;
        empty_region["actions"][0]["regionId"] = json!("image-2");
        assert!(
            resolve_sparse_plan(empty_region, &turn, &ImageEvidence::default())
                .err()
                .unwrap()
                .contains("RESTYLE_REQUIRES_EXISTING_ARTWORK")
        );
    }

    #[test]
    fn restyle_rejects_blank_pages_and_multi_operation_or_candidate_plans() {
        let (state, context) = composition_book();
        let mut turn = scope(&context);
        turn.project = Some(&state);
        let restyle = native_tool_plan(
            "restyle_illustration",
            json!({"pageId":"p1","styleSource":"project"}),
        );
        let mut blank = restyle.clone();
        blank["actions"][0]["pageId"] = json!("p2");
        assert!(resolve_sparse_plan(blank, &turn, &ImageEvidence::default())
            .err()
            .unwrap()
            .contains("RESTYLE_REQUIRES_EXISTING_ARTWORK"));
        for action in [
            json!({"type":"edit","pageId":"p1","scene":"Early scene mutation"}),
            json!({"type":"edit","pageId":"p1","clearContent":"artwork"}),
            json!({"type":"illustrate","pageId":"p1","instructions":"A different drawing","review":true}),
            json!({"type":"style","style":"Early project style mutation"}),
        ] {
            let prior = json!({"actions":[action]});
            let merged = merge_tool_plan(Some(&prior), restyle.clone()).unwrap();
            assert!(
                resolve_sparse_plan(merged, &turn, &ImageEvidence::default())
                    .err()
                    .unwrap()
                    .contains("RESTYLE_REQUIRES_OWN_OPERATION")
            );
        }
        for (field, value) in [
            ("review", json!(false)),
            ("candidateId", json!("old-candidate")),
            ("scene", json!("Early change")),
            ("autoRefine", json!({"maxAttempts":3})),
        ] {
            let mut forged = restyle.clone();
            forged["actions"][0][field] = value;
            assert!(
                resolve_sparse_plan(forged, &turn, &ImageEvidence::default())
                    .err()
                    .unwrap()
                    .contains("INVALID_RESTYLE")
            );
        }
    }

    #[test]
    fn restyle_project_style_requires_an_actual_direction_or_saved_reference() {
        let (mut state, context) = composition_book();
        state.storyboard.as_mut().unwrap().style = " \t".into();
        let plan = native_tool_plan(
            "restyle_illustration",
            json!({"pageId":"p1","styleSource":"project"}),
        );
        assert!(
            resolve_tool_plan_for_mcp(plan.clone(), &context, &[], &[], &[], false, &state)
                .unwrap_err()
                .contains("ILLUSTRATION_RESTYLE_STYLE_MISSING")
        );

        let reference = format!("style-ref-{}.png", "b".repeat(64));
        state
            .storyboard
            .as_mut()
            .unwrap()
            .references
            .push(reference);
        assert!(resolve_tool_plan_for_mcp(plan, &context, &[], &[], &[], false, &state).is_ok());
    }

    #[test]
    fn staged_single_layout_uses_exact_survivor_merges_caption_and_rejects_retired_targets() {
        let (mut state, mut context) = composition_book();
        state
            .set_page_layout("p1", PageLayoutPreset::Columns)
            .unwrap();
        state
            .adopt_page_region_artwork("p1", "image-2", "right.png", Some("Right scene"))
            .unwrap();
        let caption: PageRegionEdit = serde_json::from_value(
            json!({"id":"text-2","kind":"text","action":"update","text":"Second caption"}),
        )
        .unwrap();
        state
            .apply_page_region_edits("p1", Some("zh-CN"), &[caption])
            .unwrap();
        annotate_editor_page_facts(&state, &mut context).unwrap();
        context["pendingCandidates"]["pageIllustrations"] = json!([
            {"id":"old-right","pageId":"p1","regionId":"image-2","status":"review","candidateImage":format!("codex-{}.png", "a".repeat(64))},
            {"id":"old-left","pageId":"p1","regionId":"image-1","status":"review","candidateImage":format!("codex-{}.png", "b".repeat(64))}
        ]);
        let pin = page("p1");
        let mut turn = scope(&context);
        turn.target = Some(&pin);
        turn.project = Some(&state);
        let collapse = native_tool_plan(
            "set_page_layout",
            json!({"pageId":"p1","preset":"single","keepImageRegionId":"image-2"}),
        );
        let result =
            resolve_sparse_plan(collapse.clone(), &turn, &ImageEvidence::default()).unwrap();
        let facts = staged_region_facts(&result.actions, &turn).unwrap();
        assert_eq!(facts[0]["layoutPreset"], "single");
        assert_eq!(facts[0]["source"], "right.png");
        assert_eq!(facts[0]["text"], "The first caption.\nSecond caption");
        let regions = facts[0]["regions"].as_array().unwrap();
        assert_eq!(regions.len(), 2);
        assert_eq!(regions[0]["id"], "image-2");
        assert_eq!(regions[0]["scene"], "Right scene");
        assert_eq!(regions[1]["id"], "text-1");
        assert_eq!(
            resolve_tool_plan_for_mcp(collapse.clone(), &context, &[], &[], &[], false, &state)
                .unwrap()["actions"],
            json!(result.actions)
        );
        for invalid in [
            native_tool_plan(
                "generate_region",
                json!({"pageId":"p1","regionId":"image-1"}),
            ),
            native_tool_plan(
                "generate_region",
                json!({"pageId":"p1","regionId":"image-2","candidateId":"old-right"}),
            ),
            native_tool_plan(
                "show_target",
                json!({"target":{"kind":"region","pageId":"p1","id":"text-2"}}),
            ),
        ] {
            assert!(resolve_sparse_plan(
                merge_tool_plan(Some(&collapse), invalid).unwrap(),
                &turn,
                &ImageEvidence::default()
            )
            .is_err());
        }
        let generate = native_tool_plan(
            "generate_region",
            json!({"pageId":"p1","regionId":"image-2"}),
        );
        assert!(resolve_sparse_plan(
            merge_tool_plan(Some(&collapse), generate).unwrap(),
            &turn,
            &ImageEvidence::default()
        )
        .is_ok());
        let wrong = native_tool_plan(
            "set_page_layout",
            json!({"pageId":"p1","preset":"single","keepImageRegionId":"text-1"}),
        );
        assert!(resolve_sparse_plan(wrong, &turn, &ImageEvidence::default()).is_err());
        let region_pin = StoryboardChatTarget::Region {
            page_id: "p1".into(),
            id: "image-2".into(),
        };
        turn.target = Some(&region_pin);
        assert!(resolve_sparse_plan(collapse.clone(), &turn, &ImageEvidence::default()).is_err());
        let script_pin = StoryboardChatTarget::Script;
        turn.target = Some(&script_pin);
        assert!(resolve_sparse_plan(collapse, &turn, &ImageEvidence::default()).is_err());
        assert_eq!(state.visible_images[1], "original.png");
    }

    #[test]
    fn native_text_visibility_and_auto_height_stage_for_both_tool_transports_without_losing_content(
    ) {
        let (mut state, mut context) = composition_book();
        state.page_settings.insert(
            "1".into(),
            crate::project_model::PageSettings {
                print_only: true,
                ..Default::default()
            },
        );
        context["pages"][1]["printOnly"] = json!(true);
        annotate_editor_page_facts(&state, &mut context).unwrap();
        assert_eq!(context["pages"][1]["hideText"], false);
        let pin = page("p1");
        let mut turn = scope(&context);
        turn.target = Some(&pin);
        turn.project = Some(&state);
        let hide = native_tool_plan(
            "edit_pages",
            json!({"edits":[{"pageId":"p1","changes":{"hideText":true}}]}),
        );
        let auto = native_tool_plan(
            "edit_page_regions",
            json!({"pageId":"p1","edits":[{"id":"text-1","kind":"text","action":"update","auto_height":true}]}),
        );
        let merged = merge_tool_plan(Some(&hide), auto.clone()).unwrap();
        let reply = resolve_sparse_plan(merged.clone(), &turn, &ImageEvidence::default()).unwrap();
        let projected = project_composition_plan(&reply.actions, &turn)
            .unwrap()
            .unwrap();
        assert!(projected.is_page_text_hidden(1));
        assert!(projected.page_settings["1"].print_only);
        assert_eq!(
            projected.story_script(None).unwrap(),
            state.story_script(None).unwrap()
        );
        assert_eq!(projected.visible_images, state.visible_images);
        let facts = staged_region_facts(&reply.actions, &turn).unwrap();
        let compact = projected_page_view(&facts[0], &[EditorContextPart::Index]);
        assert_eq!(compact["hideText"], true);
        let text = compact["regions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|region| region["id"] == "text-1")
            .unwrap();
        assert_eq!(text["auto_height"], true);
        assert!(text.get("legacy_layout").is_none());
        assert_eq!(facts[0]["text"], "The first caption.");
        assert_eq!(
            resolve_tool_plan_for_mcp(merged, &context, &[], &[], &[], false, &state).unwrap()
                ["actions"],
            json!(reply.actions)
        );
        let script_pin = StoryboardChatTarget::Script;
        turn.target = Some(&script_pin);
        assert!(resolve_sparse_plan(hide, &turn, &ImageEvidence::default()).is_err());
        assert!(resolve_sparse_plan(auto, &turn, &ImageEvidence::default()).is_err());
        assert!(!state.is_page_text_hidden(1));

        let mut fresh = context.clone();
        fresh["pages"][1]["hideText"] = json!(true);
        assert!(!context_matches_project(&state, &fresh, "zh-CN"));
        assert!(context_matches_project(&projected, &fresh, "zh-CN"));
        annotate_editor_page_facts(&projected, &mut fresh).unwrap();
        let mut reopened = scope(&fresh);
        reopened.project = Some(&projected);
        let show = native_tool_plan(
            "edit_pages",
            json!({"edits":[{"pageId":"p1","changes":{"hideText":false}}]}),
        );
        let reply = resolve_sparse_plan(show, &reopened, &ImageEvidence::default()).unwrap();
        let shown = project_composition_plan(&reply.actions, &reopened)
            .unwrap()
            .unwrap();
        assert!(!shown.is_page_text_hidden(1) && shown.page_settings["1"].print_only);
        assert_eq!(
            shown.story_script(None).unwrap(),
            state.story_script(None).unwrap()
        );
    }

    #[test]
    fn native_legacy_page_clear_has_staged_text_scene_and_candidate_safe_fresh_generation() {
        let (mut state, mut context) = composition_book();
        state
            .storyboard
            .as_mut()
            .unwrap()
            .scenes
            .insert("p1".into(), "Old scene".into());
        annotate_editor_page_facts(&state, &mut context).unwrap();
        context["pendingCandidates"]["pageIllustrations"] = json!([{"id":"legacy-candidate","pageId":"p1","status":"review",
            "candidateImage":format!("codex-{}.png", "a".repeat(64)),"workspaceId":"book","language":"zh-CN","projectRevision":"revision-1"}]);
        let pin = page("p1");
        let mut turn = scope(&context);
        turn.target = Some(&pin);
        turn.project = Some(&state);
        let artwork = native_tool_plan(
            "edit_pages",
            json!({"edits":[{"pageId":"p1","changes":{"clearContent":"artwork"}}]}),
        );
        let result =
            resolve_sparse_plan(artwork.clone(), &turn, &ImageEvidence::default()).unwrap();
        let facts = staged_region_facts(&result.actions, &turn).unwrap();
        assert_eq!(facts[0]["source"], "blank://story-p1");
        assert_eq!(facts[0]["hasImage"], false);
        assert_eq!(facts[0]["text"], "The first caption.");
        assert_eq!(facts[0]["scene"], "Old scene");
        let compact = projected_page_view(&facts[0], &[EditorContextPart::Index]);
        assert_eq!(compact["hasImage"], false);
        assert!(compact.get("source").is_none() && compact.get("text").is_none());

        let stale = native_tool_plan(
            "generate_page",
            json!({"pageId":"p1","candidateId":"legacy-candidate"}),
        );
        assert!(resolve_sparse_plan(
            merge_tool_plan(Some(&artwork), stale).unwrap(),
            &turn,
            &ImageEvidence::default()
        )
        .is_err());
        let fresh = native_tool_plan(
            "generate_page",
            json!({"pageId":"p1","scene":"Fresh scene","review":false}),
        );
        let generated = merge_tool_plan(Some(&artwork), fresh).unwrap();
        let reply =
            resolve_sparse_plan(generated.clone(), &turn, &ImageEvidence::default()).unwrap();
        assert_eq!(reply.actions.last().unwrap()["review"], false);
        assert_eq!(
            staged_region_facts(&reply.actions, &turn).unwrap()[0]["scene"],
            "Fresh scene"
        );
        assert_eq!(
            resolve_tool_plan_for_mcp(generated, &context, &[], &[], &[], false, &state).unwrap()
                ["actions"],
            json!(reply.actions)
        );

        let all = native_tool_plan(
            "edit_pages",
            json!({"edits":[{"pageId":"p1","changes":{"clearContent":"all"}}]}),
        );
        let result = resolve_sparse_plan(all.clone(), &turn, &ImageEvidence::default()).unwrap();
        let facts = staged_region_facts(&result.actions, &turn).unwrap();
        assert_eq!(facts[0]["source"], "blank://empty-p1");
        assert_eq!(facts[0]["text"], "");
        assert_eq!(facts[0]["scene"], "");
        assert_eq!(facts[0]["composed"], false);
        assert_eq!(state.visible_images[1], "original.png");
        let script_pin = StoryboardChatTarget::Script;
        turn.target = Some(&script_pin);
        assert!(resolve_sparse_plan(all, &turn, &ImageEvidence::default()).is_err());
        assert!(resolve_sparse_plan(artwork, &turn, &ImageEvidence::default()).is_err());
    }

    #[test]
    fn native_composed_clear_preserves_exact_region_targets_and_rejects_retired_or_stale_candidates(
    ) {
        let (mut state, mut context) = composition_book();
        state
            .set_page_layout("p1", PageLayoutPreset::Columns)
            .unwrap();
        annotate_editor_page_facts(&state, &mut context).unwrap();
        context["pendingCandidates"]["pageIllustrations"] = json!([
            {"id":"left","pageId":"p1","regionId":"image-1","status":"review","candidateImage":format!("codex-{}.png", "a".repeat(64))},
            {"id":"right","pageId":"p1","regionId":"image-2","status":"review","candidateImage":format!("codex-{}.png", "b".repeat(64))}
        ]);
        let pin = page("p1");
        let region_pin = StoryboardChatTarget::Region {
            page_id: "p1".into(),
            id: "image-2".into(),
        };
        let mut turn = scope(&context);
        turn.target = Some(&region_pin);
        turn.project = Some(&state);
        let clear = native_tool_plan(
            "edit_page_regions",
            json!({"pageId":"p1","edits":[{"id":"image-2","kind":"image","action":"update","clear_artwork":true}]}),
        );
        let result = resolve_sparse_plan(clear.clone(), &turn, &ImageEvidence::default()).unwrap();
        assert_eq!(result.resolution.target, Some(region_pin.clone()));
        let stale = native_tool_plan(
            "generate_region",
            json!({"pageId":"p1","regionId":"image-2","candidateId":"right"}),
        );
        // Even an already empty region must not revive an explicitly cleared candidate.
        assert!(resolve_sparse_plan(
            merge_tool_plan(Some(&clear), stale).unwrap(),
            &turn,
            &ImageEvidence::default()
        )
        .is_err());
        let fresh = native_tool_plan(
            "generate_region",
            json!({"pageId":"p1","regionId":"image-2","review":false}),
        );
        assert!(resolve_sparse_plan(
            merge_tool_plan(Some(&clear), fresh).unwrap(),
            &turn,
            &ImageEvidence::default()
        )
        .is_ok());
        let all = native_tool_plan(
            "edit_pages",
            json!({"edits":[{"pageId":"p1","changes":{"clearContent":"all"}}]}),
        );
        assert!(resolve_sparse_plan(all.clone(), &turn, &ImageEvidence::default()).is_err());
        let script_pin = StoryboardChatTarget::Script;
        turn.target = Some(&script_pin);
        assert!(resolve_sparse_plan(clear.clone(), &turn, &ImageEvidence::default()).is_err());
        turn.target = Some(&pin);
        let sibling = native_tool_plan(
            "generate_region",
            json!({"pageId":"p1","regionId":"image-1","candidateId":"left"}),
        );
        assert!(resolve_sparse_plan(
            merge_tool_plan(Some(&clear), sibling).unwrap(),
            &turn,
            &ImageEvidence::default()
        )
        .is_ok());

        let result = resolve_sparse_plan(all.clone(), &turn, &ImageEvidence::default()).unwrap();
        let facts = staged_region_facts(&result.actions, &turn).unwrap();
        assert_eq!(facts[0]["source"], "blank://empty-p1");
        assert_eq!(facts[0]["regions"], json!([]));
        assert!(facts[0]["retiredRegionIds"]
            .as_array()
            .unwrap()
            .iter()
            .any(|id| id == "image-1"));
        for invalid in [
            native_tool_plan("generate_page", json!({"pageId":"p1"})),
            native_tool_plan(
                "generate_region",
                json!({"pageId":"p1","regionId":"image-1"}),
            ),
            native_tool_plan(
                "show_target",
                json!({"target":{"kind":"region","pageId":"p1","id":"text-1"}}),
            ),
        ] {
            assert!(resolve_sparse_plan(
                merge_tool_plan(Some(&all), invalid).unwrap(),
                &turn,
                &ImageEvidence::default()
            )
            .is_err());
        }
        let layout = native_tool_plan("set_page_layout", json!({"pageId":"p1","preset":"columns"}));
        let reset = merge_tool_plan(Some(&all), layout).unwrap();
        let new_region = native_tool_plan(
            "generate_region",
            json!({"pageId":"p1","regionId":"image-3"}),
        );
        assert!(resolve_sparse_plan(
            merge_tool_plan(Some(&reset), new_region).unwrap(),
            &turn,
            &ImageEvidence::default()
        )
        .is_ok());
        assert!(state
            .page_composition("p1", None)
            .unwrap()
            .image_regions
            .iter()
            .any(|region| region.id == "image-1"));
    }

    #[test]
    fn native_diagonal_tool_plan_projects_regions_for_subsequent_edits_and_generation() {
        let (state, context) = composition_book();
        let pin = page("p1");
        let mut turn = scope(&context);
        turn.target = Some(&pin);
        turn.project = Some(&state);
        for (preset, first_x, second_x) in [
            ("diagonal-down", 0.035, 0.405),
            ("diagonal-up", 0.405, 0.035),
        ] {
            let mut staged =
                native_tool_plan("set_page_layout", json!({"pageId":"p1","preset":preset}));
            staged = merge_tool_plan(Some(&staged), native_tool_plan("edit_page_regions", json!({
                "pageId":"p1","edits":[{"id":"text-2","kind":"text","action":"update","text":"An opposite caption."}]
            }))).unwrap();
            staged = merge_tool_plan(
                Some(&staged),
                native_tool_plan(
                    "generate_region",
                    json!({
                        "pageId":"p1","regionId":"image-2","instructions":"Draw the far side."
                    }),
                ),
            )
            .unwrap();
            let reply =
                resolve_sparse_plan(staged.clone(), &turn, &ImageEvidence::default()).unwrap();
            let facts = staged_region_facts(&reply.actions, &turn).unwrap();
            assert_eq!(facts[0]["layoutPreset"], preset);
            let regions = facts[0]["regions"].as_array().unwrap();
            let image1 = regions
                .iter()
                .find(|region| region["id"] == "image-1")
                .unwrap();
            let image2 = regions
                .iter()
                .find(|region| region["id"] == "image-2")
                .unwrap();
            assert_eq!(image1["rect"]["x"].as_f64(), Some(first_x));
            assert_eq!(image2["rect"]["x"].as_f64(), Some(second_x));
            assert_eq!(image1["source"], "original.png");
            assert!(
                regions
                    .iter()
                    .any(|region| region["id"] == "text-2"
                        && region["text"] == "An opposite caption.")
            );
            let mcp =
                resolve_tool_plan_for_mcp(staged, &context, &[], &[], &[], false, &state).unwrap();
            assert_eq!(mcp["actions"], json!(reply.actions));
            assert!(!state.requires_page_composition("p1"));
        }
    }

    #[test]
    fn auto_refine_stages_a_previous_tool_call_scene_with_one_candidate_for_chat_and_mcp() {
        let (state, context) = composition_book();
        let mut turn = scope(&context);
        turn.project = Some(&state);
        let layout = native_tool_plan("set_page_layout", json!({"pageId":"p1","preset":"columns"}));
        let changes = native_tool_plan(
            "edit_page_regions",
            json!({"pageId":"p1","edits":[
                {"id":"image-2","kind":"image","action":"update","scene":"A new lantern scene.","fit":"contain"},
                {"id":"text-2","kind":"text","action":"update","text":"A revised caption."}
            ]}),
        );
        let prior = merge_tool_plan(Some(&layout), changes).unwrap();
        let baseline =
            resolve_sparse_plan(prior.clone(), &turn, &ImageEvidence::default()).unwrap();
        assert_eq!(
            baseline.actions[1]["edits"][0]["scene"],
            "A new lantern scene."
        );

        let request = json!({"pageId":"p1","regionId":"image-2",
            "instructions":"Draw, check and refine this scene.","autoRefine":{"maxAttempts":3}});
        let staged = merge_tool_plan(
            Some(&prior),
            native_tool_plan("generate_region", request.clone()),
        )
        .unwrap();
        let reply = resolve_sparse_plan(staged.clone(), &turn, &ImageEvidence::default()).unwrap();
        let drawing = &reply.actions[2];
        assert_eq!(drawing["autoRefine"], json!({"maxAttempts":3}));
        assert_eq!(drawing["review"], true);
        assert_eq!(drawing["scene"], "A new lantern scene.");
        assert!(reply.actions[1]["edits"][0].get("scene").is_none());
        assert_eq!(reply.actions[1]["edits"][0]["fit"], "contain");
        assert_eq!(reply.actions[1]["edits"][1]["text"], "A revised caption.");
        let facts = staged_region_facts(&reply.actions, &turn).unwrap();
        let projected = facts[0]["regions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|region| region["id"] == "image-2")
            .unwrap();
        assert_ne!(projected["scene"], drawing["scene"]);
        let mcp = resolve_tool_plan_for_mcp(staged.clone(), &context, &[], &[], &[], false, &state)
            .unwrap();
        assert_eq!(mcp["actions"], json!(reply.actions));

        let mut explicit = request;
        explicit["scene"] = json!("Use the exact generated scene instead.");
        let explicit =
            merge_tool_plan(Some(&prior), native_tool_plan("generate_region", explicit)).unwrap();
        let explicit = resolve_sparse_plan(explicit, &turn, &ImageEvidence::default()).unwrap();
        assert_eq!(
            explicit.actions[2]["scene"],
            "Use the exact generated scene instead."
        );
        assert!(explicit.actions[1]["edits"][0].get("scene").is_none());

        let other = native_tool_plan(
            "generate_region",
            json!({"pageId":"p1","regionId":"image-1","instructions":"Draw a forest."}),
        );
        let mixed = merge_tool_plan(Some(&staged), other).unwrap();
        assert!(resolve_sparse_plan(mixed, &turn, &ImageEvidence::default())
            .err()
            .unwrap()
            .contains("AUTO_REFINE_REQUIRES_SINGLE_TARGET"));
    }

    #[test]
    fn rejected_auto_refine_discards_prior_target_scene_only() {
        let mut prior = json!({"actions":[
            {"type":"edit","pageId":"p1","scene":"Ambiguous page scene.","text":"Keep this caption."},
            {"type":"regions","pageId":"p1","edits":[
                {"id":"image-1","kind":"image","action":"update","scene":"Independent region."},
                {"id":"image-2","kind":"image","action":"update","scene":"Target region.","fit":"contain"}
            ]},
            {"type":"edit","pageId":"p2","scene":"Independent page."}
        ]});
        let (state, context) = composition_book();
        let draw = native_tool_plan(
            "generate_region",
            json!({"pageId":"p1","regionId":"image-2",
            "autoRefine":{"maxAttempts":3}}),
        );
        let rejected = merge_tool_plan(Some(&prior), draw).unwrap();
        assert!(
            resolve_tool_plan_for_mcp(rejected, &context, &[], &[], &[], false, &state)
                .unwrap_err()
                .contains("AUTO_REFINE_SCENE_MUST_BE_ON_GENERATE_REGION")
        );

        assert!(discard_scene_after_failed_auto_refine(
            &mut prior,
            "p1",
            Some("image-2")
        ));
        assert_eq!(
            prior["actions"][0],
            json!({"type":"edit","pageId":"p1","text":"Keep this caption."})
        );
        assert_eq!(
            prior["actions"][1]["edits"][0]["scene"],
            "Independent region."
        );
        assert!(prior["actions"][1]["edits"][1].get("scene").is_none());
        assert_eq!(prior["actions"][1]["edits"][1]["fit"], "contain");
        assert_eq!(prior["actions"][2]["scene"], "Independent page.");
        assert!(!discard_scene_after_failed_auto_refine(
            &mut prior,
            "p1",
            Some("image-2")
        ));
    }

    #[test]
    fn native_turn_stages_layout_edits_navigation_and_two_drawings_using_projected_region_ids() {
        let (state, context) = composition_book();
        assert!(!state.requires_page_composition("p1"));
        assert_eq!(
            editor_region(&context, "p1", "image-1").unwrap()["source"],
            "original.png"
        );
        assert!(editor_region(&context, "p1", "image-2").is_none());
        let pin = page("p1");
        let mut turn = scope(&context);
        turn.target = Some(&pin);
        turn.project = Some(&state);
        let mut staged =
            native_tool_plan("set_page_layout", json!({"pageId":"p1","preset":"columns"}));
        let layout = resolve_sparse_plan(staged.clone(), &turn, &ImageEvidence::default()).unwrap();
        let projected = staged_region_facts(&layout.actions, &turn).unwrap();
        assert!(projected[0]["regions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|region| region["id"] == "image-2"));
        let edits = native_tool_plan(
            "edit_page_regions",
            json!({"pageId":"p1","edits":[
                {"id":"image-1","kind":"image","action":"update","scene":"A forest."},
                {"id":"image-2","kind":"image","action":"update","scene":"A moon.","fit":"contain"},
                {"id":"text-2","kind":"text","action":"update","text":"The moon rose."}
            ]}),
        );
        staged = merge_tool_plan(Some(&staged), edits).unwrap();
        for region in ["image-1", "image-2"] {
            let draw = native_tool_plan(
                "generate_region",
                json!({"pageId":"p1","regionId":region,"instructions":"Illustrate this scene."}),
            );
            staged = merge_tool_plan(Some(&staged), draw).unwrap();
            assert!(resolve_sparse_plan(staged.clone(), &turn, &ImageEvidence::default()).is_ok());
        }
        let select = native_tool_plan(
            "show_target",
            json!({"target":{"kind":"region","pageId":"p1","id":"image-2"}}),
        );
        staged = merge_tool_plan(Some(&staged), select).unwrap();
        let reply = resolve_sparse_plan(staged.clone(), &turn, &ImageEvidence::default()).unwrap();
        assert_eq!(reply.actions.len(), 5);
        assert_eq!(reply.resolution.target, Some(pin.clone()));
        let facts = staged_region_facts(&reply.actions, &turn).unwrap();
        let regions = facts[0]["regions"].as_array().unwrap();
        assert!(regions
            .iter()
            .any(|region| region["id"] == "text-2" && region["text"] == "The moon rose."));
        assert!(regions
            .iter()
            .any(|region| region["id"] == "image-1" && region["source"] == "original.png"));
        assert!(regions.iter().any(|region| region["id"] == "image-2"
            && region["scene"] == "A moon."
            && region["hasImage"] == false));
        let compact = projected_page_view(&facts[0], &[EditorContextPart::Index]);
        let compact_regions = compact["regions"].as_array().unwrap();
        assert_eq!(compact["pageId"], "p1");
        assert_eq!(compact["layoutPreset"], "columns");
        assert!(compact_regions
            .iter()
            .any(|region| region["id"] == "image-2"));
        assert!(compact_regions
            .iter()
            .all(|region| region.get("scene").is_none()
                && region.get("text").is_none()
                && region.get("rect").is_none()));
        let request = match parse_tool_call(
            "get_editor_context",
            &json!({
                "pageIds":["p1"], "parts":["layout", "scene"]
            }),
        )
        .unwrap()
        {
            EditorToolCall::Context(request) => request,
            _ => panic!("expected context read"),
        };
        let base = project_editor_context(&context, &request).unwrap();
        let detailed = projected_context_pages(&reply.actions, &turn, &request, &base).unwrap();
        let image = detailed[0]["regions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|region| region["id"] == "image-2")
            .unwrap();
        assert_eq!(image["scene"], "A moon.");
        assert!(image["rect"].is_object());
        assert!(image.get("text").is_none());
        assert!(!state.requires_page_composition("p1")); // staging performs no real write
        assert_eq!(state.visible_images[1], "original.png");
        let mcp = resolve_tool_plan_for_mcp(staged.clone(), &context, &[], &[], &[], false, &state)
            .unwrap();
        assert_eq!(mcp["actions"], json!(reply.actions));

        for invalid in [
            native_tool_plan(
                "generate_region",
                json!({"pageId":"p1","regionId":"missing"}),
            ),
            native_tool_plan(
                "generate_region",
                json!({"pageId":"p1","regionId":"text-2"}),
            ),
            native_tool_plan(
                "generate_region",
                json!({"pageId":"p2","regionId":"image-1"}),
            ),
            native_tool_plan(
                "generate_region",
                json!({"pageId":"p1","regionId":"image-1","review":false}),
            ),
            native_tool_plan("generate_page", json!({"pageId":"p1"})),
            native_tool_plan(
                "edit_page_regions",
                json!({"pageId":"p1","edits":[{"id":"image-2","kind":"image","action":"remove"}]}),
            ),
        ] {
            let plan = merge_tool_plan(Some(&staged), invalid).unwrap();
            assert!(resolve_sparse_plan(plan, &turn, &ImageEvidence::default()).is_err());
        }
    }

    #[test]
    fn region_pins_and_candidate_provenance_never_cross_regions_or_pages() {
        let (mut state, mut context) = composition_book();
        state
            .set_page_layout("p1", PageLayoutPreset::Columns)
            .unwrap();
        state
            .set_page_layout("p2", PageLayoutPreset::Columns)
            .unwrap();
        annotate_editor_page_facts(&state, &mut context).unwrap();
        assert!(ImageEvidence::default()
            .validate_read(&context, &["p1".into()], false)
            .is_err());
        assert!(ImageEvidence::default()
            .validate_read(&context, &["p1".into()], true)
            .is_ok());
        let candidate = format!("codex-{}.png", "a".repeat(64));
        context["pendingCandidates"]["pageIllustrations"] = json!([{"id":"moon-candidate","pageId":"p1",
            "regionId":"image-2","status":"review","candidateImage":candidate,"workspaceId":"book",
            "language":"zh-CN","projectRevision":"revision-1"}]);
        let pin = StoryboardChatTarget::Region {
            page_id: "p1".into(),
            id: "image-2".into(),
        };
        let mut turn = scope(&context);
        turn.target = Some(&pin);
        turn.project = Some(&state);
        let valid = native_tool_plan(
            "generate_region",
            json!({"pageId":"p1","regionId":"image-2","candidateId":"moon-candidate","scene":"Pale blue moon."}),
        );
        let reply = resolve_sparse_plan(valid, &turn, &ImageEvidence::default()).unwrap();
        assert_eq!(reply.resolution.target, Some(pin.clone()));
        assert!(review_candidate(&context, "p1", Some("image-2"), "moon-candidate").is_some());
        assert!(review_candidate(&context, "p1", Some("image-1"), "moon-candidate").is_none());
        assert!(review_candidate(&context, "p2", Some("image-2"), "moon-candidate").is_none());
        assert!(review_candidate(&context, "p1", None, "moon-candidate").is_none());
        for (page, region) in [("p1", "image-1"), ("p2", "image-2")] {
            let invalid = native_tool_plan(
                "generate_region",
                json!({"pageId":page,"regionId":region,"candidateId":"moon-candidate"}),
            );
            assert!(resolve_sparse_plan(invalid, &turn, &ImageEvidence::default()).is_err());
        }
        let layout = native_tool_plan("set_page_layout", json!({"pageId":"p1","preset":"rows"}));
        assert!(resolve_sparse_plan(layout, &turn, &ImageEvidence::default()).is_err());
        assert_eq!(
            serde_json::to_value(&pin).unwrap(),
            json!({"kind":"region","pageId":"p1","id":"image-2"})
        );
    }

    fn feedback(id: &str, action: &str, scene: Option<&str>) -> Value {
        json!({"reply":"计划","actions":[],"pageFeedback":{
            "pageId":id,"plan":{"action":action,"scene":scene,"reply":null}
        }})
    }

    #[test]
    fn planner_sees_compact_exact_focus_and_can_read_complete_context_on_demand() {
        let mut editor = context();
        editor["pages"][2]["text"] = json!("毛毛坐在晨光里。");
        editor["draftStoryboard"] = json!({"cover":"Draft","pages":[{"text":"A","scene":"B"}]});
        let pin = character("mao");
        let attachments = vec![format!("style-ref-{}.png", "a".repeat(64))];
        let mut turn = scope(&editor);
        turn.target = Some(&pin);
        turn.attachments = &attachments;
        let basis = StoryboardChatPageFeedback {
            mode: PageFeedbackMode::Auto,
            page_id: Some("page-2".to_owned()),
            region_id: None,
            illustration_scene: Some("候选场景".to_owned()),
            candidate_image: Some(format!("codex-{}.png", "b".repeat(64))),
            candidate_id: None,
        };
        let data = prepare_turn_data(
            &turn,
            Some("Explicit attached manuscript."),
            true,
            "请画三视图，但先问问我选什么姿态。",
            None,
            page_feedback_context(Some(&basis), &editor).unwrap(),
            None,
        );
        assert_eq!(
            data["editorContext"]["selectedPageId"],
            editor["selectedPageId"]
        );
        let focused = &data["editorContext"]["focusPages"][0];
        assert_eq!(focused["id"], "page-1");
        assert_eq!(focused["text"], "毛毛坐在晨光里。");
        assert_eq!(focused["scene"], "毛毛坐着。");
        let full = read_context(&editor, json!({"scope":"book","parts":["all"]}));
        assert_eq!(
            full["pages"].as_array().unwrap().len(),
            editor["pages"].as_array().unwrap().len()
        );
        assert_eq!(full["draftStoryboard"], editor["draftStoryboard"]);
        assert_eq!(full["fontOptions"], editor["fontOptions"]);
        assert_eq!(full["pages"][2]["text"], editor["pages"][2]["text"]);
        let default_read = read_context(&editor, json!({}));
        assert_eq!(default_read["pages"].as_array().unwrap().len(), 1);
        assert_eq!(default_read["pages"][0]["text"], "毛毛坐在晨光里。");
        assert!(default_read.get("draftStoryboard").is_none());
        assert!(default_read.get("fontOptions").is_none());
        assert!(data["editorContext"]["pages"][0].get("scene").is_none());
        assert!(data["editorContext"].get("draftStoryboard").is_none());
        assert!(data.get("recentDialogue").is_none());
        assert_eq!(data["editorTarget"], json!({"kind":"character","id":"mao"}));
        assert!(data.get("selectedPagePreviewAttached").is_none());
        assert_eq!(data["pageFeedbackRequest"]["pageId"], "page-2");
        assert_eq!(data["pageFeedbackRequest"]["illustrationScene"], "候选场景");
        assert_eq!(data["pageFeedbackRequest"]["candidateImageAttached"], true);
        assert_eq!(data["conversationAttachments"], json!(attachments));
        for redundant in [
            "availableIllustratedPageIds",
            "availableStylePageIds",
            "availableEditorTargets",
            "manuscriptSource",
            "storedManuscriptAvailable",
        ] {
            assert!(data.get(redundant).is_none(), "{redundant}");
        }
        assert_eq!(
            data["manuscript"]["attached"]["text"],
            "Explicit attached manuscript."
        );
        assert_eq!(data["manuscript"]["storedAvailable"], true);
        assert!(data.get("storedManuscriptSource").is_none());
        assert_eq!(data["userRequest"], "请画三视图，但先问问我选什么姿态。");
        let tools = tool_specs();
        for name in [
            "get_editor_context",
            "get_page_images",
            "get_manuscript",
            "get_editor_history",
            "describe_editor_tools",
            "edit_pages",
            "generate_page",
            "restyle_illustration",
            "generate_character",
            "extract_characters",
            "generate_style",
            "ask_user",
            "show_target",
        ] {
            assert!(tools.iter().any(|tool| tool["name"] == name), "{name}");
        }
        assert!(crate::editor_tools::is_read_tool("get_editor_history"));
        assert!(crate::editor_tools::is_read_tool("describe_editor_tools"));
        let invalid_basis = StoryboardChatPageFeedback {
            page_id: Some("missing".to_owned()),
            ..basis
        };
        assert!(page_feedback_context(Some(&invalid_basis), &editor).is_err());
    }

    #[test]
    fn selection_read_defaults_to_exact_pin_without_overriding_explicit_page_ids() {
        let editor = context();
        let pin = page("page-2");
        let EditorToolCall::Context(request) =
            parse_tool_call("get_editor_context", &json!({})).unwrap()
        else {
            panic!("context request")
        };
        let focused =
            project_editor_context(&editor, &context_request_for_target(request, Some(&pin)))
                .unwrap();
        assert_eq!(focused["selectedPageId"], "page-1");
        assert_eq!(focused["pages"][0]["id"], "page-2");
        assert_eq!(focused["pages"][0]["scene"], "小兔站在门口。");
        let EditorToolCall::Context(request) =
            parse_tool_call("get_editor_context", &json!({"pageIds":["page-1"]})).unwrap()
        else {
            panic!("context request")
        };
        let explicit =
            project_editor_context(&editor, &context_request_for_target(request, Some(&pin)))
                .unwrap();
        assert_eq!(explicit["pages"][0]["id"], "page-1");
    }

    #[test]
    fn long_attached_manuscript_is_deferred_and_retrievable_in_exact_character_chunks() {
        let editor = context();
        let original = "甲🐇乙\n晨光。".repeat(400);
        let data = prepare_turn_data(
            &scope(&editor),
            Some(&original),
            true,
            "请阅读附件",
            None,
            None,
            None,
        );
        assert_eq!(
            data["manuscript"]["attached"]["totalChars"],
            original.chars().count()
        );
        assert_eq!(data["manuscript"]["attached"]["textDeferred"], true);
        assert!(data["manuscript"]["attached"].get("text").is_none());
        assert!(!serde_json::to_string(&data).unwrap().contains(&original));
        let mut rebuilt = String::new();
        let mut offset = 0;
        loop {
            let EditorToolCall::Manuscript {
                source,
                offset: cursor,
                limit,
            } = parse_tool_call(
                "get_manuscript",
                &json!({"source":"attached","offset":offset,"limit":113}),
            )
            .unwrap()
            else {
                panic!("manuscript request")
            };
            let chunk = manuscript_chunk(source, Some(&original), cursor, limit).unwrap();
            assert_eq!(chunk["offset"], offset);
            rebuilt.push_str(chunk["manuscript"].as_str().unwrap());
            match chunk["nextOffset"].as_u64() {
                Some(next) => offset = next as usize,
                None => break,
            }
        }
        assert_eq!(rebuilt, original);
        assert_eq!(
            manuscript_chunk(ManuscriptSource::Attached, None, 0, 30).unwrap()["available"],
            false
        );
        let description =
            describe_editor_tools(&["edit_pages".to_owned(), "get_editor_context".to_owned()])
                .unwrap();
        assert_eq!(description["tools"][0]["name"], "edit_pages");
        assert!(description["tools"][0]["inputSchema"]["properties"]["edits"].is_object());
        assert_eq!(description["tools"][1]["name"], "get_editor_context");
    }

    #[test]
    fn successive_page_thirteen_shadow_turns_preserve_actual_model_scene_and_history() {
        let mut editor = context();
        editor["selectedPageId"] = json!("page-13");
        editor["pages"] = json!((1..=13).map(|number| json!({
            "id":format!("page-{number}"),"number":number,"role":"body","hasImage":number==13,
            "printOnly":false,"scene":if number==13 {"毛毛站在游乐场，太阳在远处，秋千和滑梯投下影子。"} else {""}
        })).collect::<Vec<_>>());
        let prompts = [
            "此时毛毛没有影子，去掉毛毛的影子，其他物体的影子保留",
            "不对，既然太阳都快要落山了，甚至还在远处，你其他物体影子是不是不对头，还是正午的影子啊",
            "太阳不要马上落山，稍稍抬高一点，然后，秋千、滑梯的影子应该拉长",
        ];
        let scenes = [
            "毛毛站在游乐场，没有影子，远处太阳下保留秋千和滑梯的影子。",
            "太阳接近地平线，毛毛没有影子，秋千和滑梯向光源反方向拉出长影。",
            "太阳略高于地平线，毛毛没有影子。秋千和滑梯的长影与低角度光源方向一致。",
        ];
        let chats = StoryboardChats::default();
        let mut thread_id = None;
        for (index, (message, scene)) in prompts.into_iter().zip(scenes).enumerate() {
            let history = chats.begin("book", thread_id).unwrap();
            thread_id = Some(history.thread_id.clone());
            let turn = scope(&editor);
            let basis = StoryboardChatPageFeedback {
                mode: PageFeedbackMode::Auto,
                page_id: Some("page-13".to_owned()),
                region_id: None,
                illustration_scene: index
                    .checked_sub(1)
                    .map(|previous| scenes[previous].to_owned()),
                candidate_image: None,
                candidate_id: None,
            };
            let data = prepare_turn_data(
                &turn,
                None,
                false,
                message,
                Some(replay_context(&history, None)),
                page_feedback_context(Some(&basis), &editor).unwrap(),
                None,
            );
            assert!(data["editorTarget"].is_null());
            assert_eq!(data["editorContext"]["selectedPageId"], "page-13");
            assert_eq!(data["userRequest"], message);
            assert_eq!(
                data["recentDialogue"]["entries"]
                    .as_array()
                    .map_or(0, Vec::len),
                index
            );
            if index > 0 {
                assert_eq!(
                    data["recentDialogue"]["entries"][index - 1]["pageFeedback"]["scene"],
                    scenes[index - 1]
                );
                assert_eq!(
                    data["pageFeedbackRequest"]["illustrationScene"],
                    scenes[index - 1]
                );
            }
            let result =
                dispatch(&feedback("page-13", "illustration", Some(scene)), &turn).unwrap();
            assert!(result.actions.is_empty());
            assert_eq!(result.resolution.target, Some(page("page-13")));
            assert_eq!(
                result.resolution.page_feedback_page_id.as_deref(),
                Some("page-13")
            );
            let plan = result.resolution.page_feedback.as_ref().unwrap();
            assert_eq!(plan.action, PageFeedbackAction::Illustration);
            assert_eq!(plan.scene.as_deref(), Some(scene));
            history
                .record(
                    message.to_owned(),
                    &result,
                    editor["lastModified"].as_str().unwrap(),
                    &[],
                )
                .unwrap();
            editor["pages"][12]["scene"] = json!(scene);
            editor["lastModified"] = json!(format!("adopted-{index}"));
        }
    }

    #[test]
    fn only_structured_operations_create_actions_even_after_prior_offer() {
        let editor = context();
        let turn = scope(&editor);
        assert!(parse_tool_plan(json!("我现在会画第二页。")).is_err());
        assert!(parse_tool_plan(json!("I queued the illustration.")).is_err());
        let advice = json!({"reply":"建议先处理画面构图。","actions":[]});
        let reply = dispatch(&advice, &turn).unwrap();
        assert_eq!(reply.reply, advice["reply"].as_str().unwrap());
        assert!(reply.actions.is_empty() && reply.resolution.page_feedback.is_none());
        // The app never derives a missing generation plan from a reply or prior offer.
        let reply = dispatch(&json!({"reply":"我可以生成第二页。","actions":[]}), &turn).unwrap();
        assert!(reply.actions.is_empty() && reply.resolution.target.is_none());
        let model = actions(vec![
            json!({"type":"illustrate","pageId":"page-2","instructions":"Render the provided scene.","review":true}),
        ]);
        let reply = dispatch(&model, &turn).unwrap();
        assert_eq!(reply.actions, model["actions"].as_array().unwrap().clone());
        assert_eq!(reply.resolution.target, Some(page("page-2")));
    }

    #[test]
    fn model_page_feedback_actions_select_scene_candidate_or_delegated_refinement() {
        let editor = context();
        let turn = scope(&editor);
        let scene = "风车叶片俯仰角增大五度。";
        let scene_result = dispatch(&feedback("page-2", "scene", Some(scene)), &turn).unwrap();
        assert_eq!(
            scene_result.resolution.page_feedback.unwrap().action,
            PageFeedbackAction::Scene
        );
        let art_result = dispatch(&feedback("page-2", "illustration", Some(scene)), &turn).unwrap();
        assert_eq!(
            art_result.resolution.page_feedback.unwrap().action,
            PageFeedbackAction::Illustration
        );
        let delegated = dispatch(&feedback("page-2", "illustration", None), &turn).unwrap();
        assert_eq!(
            delegated.resolution.page_feedback.unwrap().action,
            PageFeedbackAction::Refine
        );
        let pin = page("page-1");
        let mut pinned = scope(&editor);
        pinned.target = Some(&pin);
        assert!(dispatch(&feedback("page-2", "scene", Some(scene)), &pinned).is_err());
        for id in ["missing"] {
            assert!(dispatch(&feedback(id, "illustration", Some(scene)), &turn).is_err());
        }
        let mut invalid = feedback("page-2", "scene", Some(" "));
        assert!(dispatch(&invalid, &turn).is_err());
        invalid["pageFeedback"]["plan"]["reply"] = json!("Conflicting reply");
        assert!(dispatch(&invalid, &turn).is_err());
    }

    #[test]
    fn caption_and_visual_plan_keeps_scene_paired_with_exactly_one_illustration() {
        let editor = context();
        let turn = scope(&editor);
        let edit = json!({"type":"edit","pageId":"page-2","text":"毛毛站在门口。","scene":"最新完整场景","offsetX":null});
        let draw = json!({"type":"illustrate","pageId":"page-2","instructions":"Draw this pose","review":true});
        let style = json!({"type":"style","style":"温暖蜡笔"});
        let model = actions(vec![edit.clone(), draw.clone(), style.clone()]);
        let result = dispatch(&model, &turn).unwrap();
        assert_eq!(result.resolution.target, Some(page("page-2")));
        assert_eq!(result.actions[0]["scene"], "最新完整场景");
        assert_eq!(result.actions[0]["text"], "毛毛站在门口。");
        assert!(result.actions[0].get("offsetX").is_none());
        assert_eq!(result.actions[1], draw);
        let pin = page("page-2");
        let mut pinned = scope(&editor);
        pinned.target = Some(&pin);
        assert!(dispatch(&model, &pinned).is_err()); // style exceeds the explicit page pin
        assert!(dispatch(&actions(vec![edit.clone(), draw.clone()]), &pinned).is_ok());
        assert!(dispatch(&actions(vec![draw.clone(), draw.clone()]), &turn).is_err());
        let other = json!({"type":"edit","pageId":"page-1","text":"Other page"});
        assert!(dispatch(&actions(vec![draw.clone(), other]), &turn).is_err());
        assert!(dispatch(&actions(vec![edit.clone(), edit, draw]), &turn).is_err());
    }

    fn design(name: &str, id: Option<&str>, layout: &str) -> Value {
        json!({"reply":"角色参考","actions":[],"characterDesign":{
            "name":name,"description":"鲜明特征","existingCharacterId":id,
            "instructions":"保持构造一致，按要求绘制。","layout":layout
        }})
    }

    #[test]
    fn standalone_role_design_works_in_empty_book_with_draft_and_uses_model_layout() {
        let mut editor = context();
        editor["pages"] = json!([]);
        editor["characters"] = json!([]);
        editor["selectedPageId"] = Value::Null;
        editor["draftStoryboard"] = json!({"cover":"未采用的稿","pages":[]});
        let turn = scope(&editor);
        let result = dispatch(&design("雪兔", None, "front-side-back"), &turn).unwrap();
        let art = result.character_design.unwrap();
        assert_eq!(art.name, "雪兔");
        assert_eq!(art.layout, CharacterDesignLayout::FrontSideBack);
        assert!(art.existing_character_id.is_none() && result.resolution.target.is_none());
        let single = dispatch(&design("雪兔", None, "single"), &turn).unwrap();
        assert_eq!(
            single.character_design.unwrap().layout,
            CharacterDesignLayout::Single
        );
    }

    #[test]
    fn existing_role_identity_is_typed_and_cannot_be_retargeted_by_name() {
        let editor = context();
        let turn = scope(&editor);
        let result = dispatch(&design("毛毛", Some("mao"), "front-side-back"), &turn).unwrap();
        assert_eq!(result.resolution.target, Some(character("mao")));
        assert_eq!(
            result
                .character_design
                .unwrap()
                .existing_character_id
                .as_deref(),
            Some("mao")
        );
        assert!(dispatch(&design("毛毛", None, "single"), &turn).is_err()); // duplicate new role
        assert!(dispatch(&design("小兔", Some("mao"), "single"), &turn).is_err()); // known name conflicts with ID
        assert!(dispatch(&design("角色别名", Some("mao"), "single"), &turn).is_ok()); // ID remains authoritative
        assert!(dispatch(&design("名字", Some("missing"), "single"), &turn).is_err());
        let pin = character("rabbit");
        let mut pinned = scope(&editor);
        pinned.target = Some(&pin);
        assert!(dispatch(&design("毛毛", Some("mao"), "single"), &pinned).is_err());
        assert!(dispatch(&design("新角色", None, "single"), &pinned).is_err());
        assert!(dispatch(&design("小兔", Some("rabbit"), "single"), &pinned).is_ok());
        let mut invalid = design("毛毛", Some("mao"), "single");
        invalid["characterDesign"]["instructions"] = json!(" ");
        assert!(dispatch(&invalid, &turn).is_err());
        invalid = design("毛毛", Some("mao"), "unsupported");
        assert!(dispatch(&invalid, &turn).is_err());
        let new_role = actions(vec![
            json!({"type":"editCharacter","characterId":"mao","description":"新帽子"}),
        ]);
        assert_eq!(
            dispatch(&new_role, &turn).unwrap().resolution.target,
            Some(character("mao"))
        );
    }

    fn extraction(id: &str, name: &str, character_id: Option<&str>) -> Value {
        json!({"reply":"提取","actions":[],"characterExtraction":{"pageId":id,"cards":[{
            "name":name,"description":"图中角色","existingCharacterId":character_id,
            "box":{"left":50,"top":90,"right":600,"bottom":900}
        }]}})
    }

    #[test]
    fn extraction_for_nonselected_page_uses_inspected_original_coordinates() {
        let editor = context();
        let turn = scope(&editor);
        let response = extraction("page-2", "小兔", Some("rabbit"));
        let text_only = dispatch(&response, &turn)
            .unwrap()
            .character_extraction
            .unwrap();
        assert!(text_only.crop_source.is_none() && text_only.cards[0].region.is_none());
        // No page selection or name matching in native dispatch. The source ID is chosen by the model.
        let inspected = ImageEvidence {
            original: vec!["page-2".to_owned()],
            rendered: vec!["page-1".to_owned()],
            region_reads: Vec::new(),
        };
        let result = resolve_model_reply(
            parse_tool_plan(response.clone()).unwrap(),
            &turn,
            &inspected,
        )
        .unwrap();
        assert_eq!(result.resolution.target, Some(page("page-2")));
        let extraction = serde_json::to_value(result.character_extraction.unwrap()).unwrap();
        assert_eq!(extraction["pageId"], "page-2");
        assert_eq!(extraction["cropSource"], "artwork");
        assert_eq!(extraction["cards"][0]["box"]["bottom"], 900);
        let preview = resolve_model_reply(
            parse_tool_plan(self::extraction("page-1", "毛毛", Some("mao"))).unwrap(),
            &turn,
            &inspected,
        )
        .unwrap()
        .character_extraction
        .unwrap();
        assert_eq!(preview.crop_source, Some(CharacterCropSource::Preview));
        let mut invalid_box = self::extraction("page-1", "毛毛", Some("mao"));
        invalid_box["characterExtraction"]["cards"][0]["box"]["right"] = json!(2000);
        assert!(dispatch(&invalid_box, &turn)
            .unwrap()
            .character_extraction
            .unwrap()
            .cards[0]
            .region
            .is_none());
    }

    #[test]
    fn extraction_rejects_bad_page_pin_unknown_role_or_new_name_collision() {
        let editor = context();
        let turn = scope(&editor);
        for page_id in ["empty", "missing"] {
            assert!(dispatch(&extraction(page_id, "其他", None), &turn).is_err());
        }
        assert!(dispatch(&extraction("page-1", "毛毛", None), &turn).is_err());
        assert!(dispatch(&extraction("page-1", "小兔", Some("mao")), &turn).is_err());
        assert!(dispatch(&extraction("page-1", "角色", Some("missing")), &turn).is_err());
        let pin = page("page-2");
        let mut pinned = scope(&editor);
        pinned.target = Some(&pin);
        assert!(dispatch(&extraction("page-1", "毛毛", Some("mao")), &pinned).is_err());
        let mut conflict = extraction("page-1", "新角色", None);
        conflict["actions"] = json!([{"type":"style","style":"水彩"}]);
        assert!(dispatch(&conflict, &turn).is_err());
    }

    #[test]
    fn style_reference_choices_are_exact_and_never_auto_adopt_other_attachments() {
        let mut editor = context();
        editor["draftStoryboard"] = json!({"cover":"Draft"});
        let uploaded = [
            format!("style-ref-{}.png", "a".repeat(64)),
            format!("style-ref-{}.jpg", "b".repeat(64)),
        ];
        let mut turn = scope(&editor);
        turn.attachments = &uploaded;
        let response = json!({"reply":"选一个参考","actions":[{"type":"style","style":"水彩和自然光"}],
            "styleReferences":{"attachmentFilenames":[uploaded[1]],"pageIds":["page-2"]}});
        let result = dispatch(&response, &turn).unwrap();
        assert_eq!(result.resolution.target, Some(StoryboardChatTarget::Style));
        let references = result.style_references.unwrap();
        assert_eq!(references.attachment_filenames, vec![uploaded[1].clone()]);
        assert_eq!(references.page_ids, vec!["page-2"]);
        assert_eq!(result.actions[0]["style"], "水彩和自然光");
        let pure_text = dispatch(
            &actions(vec![json!({"type":"style","style":"淡彩"})]),
            &turn,
        )
        .unwrap();
        assert!(pure_text.style_references.is_none() && pure_text.style_design.is_none());
        for invalid in [
            json!({"attachmentFilenames":[],"pageIds":[]}),
            json!({"attachmentFilenames":[],"pageIds":["cover"]}),
            json!({"attachmentFilenames":[],"pageIds":["empty"]}),
            json!({"attachmentFilenames":[],"pageIds":["page-1","page-1"]}),
            json!({"attachmentFilenames":[format!("style-ref-{}.png","c".repeat(64))],"pageIds":[]}),
        ] {
            let mut bad = response.clone();
            bad["styleReferences"] = invalid;
            assert!(dispatch(&bad, &turn).is_err(), "{bad}");
        }
    }

    fn style_sample(references: Value, proposed: Value) -> Value {
        json!({"reply":"生成样张","actions":[],"styleDesign":{
            "description":"粗纸水彩","instructions":"柔和自然色","references":references,
            "proposedStyle":proposed
        }})
    }

    #[test]
    fn standalone_style_sample_from_selected_sources_or_none() {
        let mut editor = context();
        editor["draftStoryboard"] = json!({"cover":"Draft"});
        let uploaded: Vec<_> = (0..6)
            .map(|index| format!("style-ref-{index:064x}.png"))
            .collect();
        let mut turn = scope(&editor);
        turn.attachments = &uploaded;
        let empty = style_sample(json!({"attachmentFilenames":[],"pageIds":[]}), Value::Null);
        let design = dispatch(&empty, &turn).unwrap().style_design.unwrap();
        assert!(design.proposed_style.is_none()); // no implicit promotion into book style
        let chosen = style_sample(
            json!({"attachmentFilenames":[uploaded[1]],"pageIds":["page-2"]}),
            json!("粗纸水彩"),
        );
        let result = dispatch(&chosen, &turn).unwrap();
        assert_eq!(result.resolution.target, Some(StoryboardChatTarget::Style));
        let design = result.style_design.unwrap();
        assert_eq!(
            design.references.attachment_filenames,
            vec![uploaded[1].clone()]
        );
        assert_eq!(design.references.page_ids, vec!["page-2"]);
        assert_eq!(design.proposed_style.as_deref(), Some("粗纸水彩"));
        assert!(dispatch(
            &style_sample(
                json!({"attachmentFilenames":uploaded,"pageIds":["page-2"]}),
                Value::Null
            ),
            &turn
        )
        .is_err());
        let mut conflict = empty.clone();
        conflict["actions"] = json!([{"type":"illustrate","pageId":"page-1","instructions":""}]);
        assert!(dispatch(&conflict, &turn).is_err());
        editor["pages"] = json!([]);
        editor["characters"] = json!([]);
        assert!(dispatch(&empty, &scope(&editor)).is_ok());
    }

    #[test]
    fn image_tool_reads_are_bounded_and_provenance_is_separate() {
        let editor = context();
        let mut evidence = ImageEvidence::default();
        let make = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<Vec<_>>();
        for invalid in [&["missing"][..], &["empty"], &["page-2", "page-2"], &[]] {
            assert!(evidence
                .validate_read(&editor, &make(invalid), false)
                .is_err());
        }
        let original = make(&["cover", "page-2", "title", "page-1"]);
        evidence.validate_read(&editor, &original, false).unwrap();
        assert!(evidence.original.is_empty()); // validation alone does not deliver art
        evidence.delivered(&original, false);
        assert_eq!(
            evidence
                .validate_read(&editor, &make(&["page-2"]), false)
                .unwrap_err(),
            "PAGE_IMAGE_ALREADY_DELIVERED"
        );
        let rendered = make(&["empty", "page-2"]);
        evidence.validate_read(&editor, &rendered, true).unwrap(); // rendered blank page is useful for layout
        evidence.delivered(&rendered, true);
        assert_eq!(
            evidence
                .validate_read(&editor, &make(&["cover"]), true)
                .unwrap_err(),
            "PAGE_IMAGE_LIMIT"
        );
        assert!(matches!(
            parse_tool_call(
                "get_page_images",
                &json!({"pageIds":["page-2"],"rendered":true})
            )
            .unwrap(),
            EditorToolCall::PageImages { rendered: true, .. }
        ));
        assert!(matches!(
            parse_tool_call("get_manuscript", &json!({})).unwrap(),
            EditorToolCall::Manuscript {
                source: ManuscriptSource::Stored,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn turn_material_uses_captured_sources_after_a_parallel_save() {
        let directory = TaskDirectory::create().unwrap();
        let workspace = directory.path();
        let (mut captured, _) = composition_book();
        captured.last_modified = "revision-1".into();
        captured.storyboard.as_mut().unwrap().source = "The original manuscript.".into();
        captured.visible_images[0] = "cover.png".into();
        captured
            .set_page_layout("p1", PageLayoutPreset::Columns)
            .unwrap();
        captured
            .adopt_page_region_artwork("p1", "image-2", "right.png", None)
            .unwrap();
        for (filename, color) in [
            ("cover.png", [20, 50, 170, 255]),
            ("original.png", [10, 38, 63, 255]),
            ("right.png", [180, 114, 93, 255]),
            ("revised.png", [50, 190, 130, 255]),
        ] {
            let image = crate::local_image_import::prepare_clipboard(1, 1, &color).unwrap();
            std::fs::write(workspace.join(filename), image.bytes).unwrap();
        }
        project_storage::save_state(workspace, &captured).unwrap();
        let cover = ["cover".to_owned()];
        let before_page = prepare_inspected_images(workspace, &captured, "zh-CN", &cover)
            .await
            .unwrap();
        let before_frame =
            prepare_inspected_region_image(workspace, &captured, "zh-CN", "p1", "image-2", None)
                .await
                .unwrap();
        assert_eq!(before_page[0]["type"], "text");
        assert_eq!(before_frame[1]["type"], "image");
        assert_ne!(before_page[1]["url"], before_frame[1]["url"]);

        let mut next = captured.clone();
        next.last_modified = "revision-2".into();
        next.storyboard.as_mut().unwrap().source = "The next manuscript.".into();
        next.visible_images[2] = "revised.png".into();
        project_storage::save_state(workspace, &next).unwrap();
        assert_eq!(
            stored_manuscript(&captured),
            Some("The original manuscript.")
        );
        assert_eq!(
            prepare_inspected_images(workspace, &captured, "zh-CN", &cover)
                .await
                .unwrap(),
            before_page
        );
        assert_eq!(
            prepare_inspected_region_image(workspace, &captured, "zh-CN", "p1", "image-2", None)
                .await
                .unwrap(),
            before_frame
        );

        next.adopt_page_region_artwork("p1", "image-2", "revised.png", None)
            .unwrap();
        next.last_modified = "revision-3".into();
        project_storage::save_state(workspace, &next).unwrap();
        assert_eq!(
            prepare_inspected_region_image(workspace, &captured, "zh-CN", "p1", "image-2", None)
                .await
                .unwrap(),
            before_frame
        );
        assert_ne!(
            prepare_inspected_region_image(workspace, &next, "zh-CN", "p1", "image-2", None)
                .await
                .unwrap(),
            before_frame
        );
    }

    #[test]
    fn model_navigation_is_distinct_from_mutation_and_respects_pin() {
        let editor = context();
        let turn = scope(&editor);
        for (target, expected) in [
            (json!({"kind":"page","id":"page-2"}), page("page-2")),
            (json!({"kind":"character","id":"mao"}), character("mao")),
            (json!({"kind":"style"}), StoryboardChatTarget::Style),
            (json!({"kind":"script"}), StoryboardChatTarget::Script),
        ] {
            let reply = dispatch(
                &json!({"reply":"打开","actions":[],"revealTarget":target}),
                &turn,
            )
            .unwrap();
            assert_eq!(reply.resolution.target, Some(expected.clone()));
            assert_eq!(reply.resolution.reveal_target, Some(expected));
        }
        let select = actions(vec![json!({"type":"select","pageId":"page-2"})]);
        assert_eq!(
            dispatch(&select, &turn).unwrap().resolution.target,
            Some(page("page-2"))
        );
        let pin = page("page-1");
        let mut pinned = scope(&editor);
        pinned.target = Some(&pin);
        assert!(dispatch(&select, &pinned).is_err());
        assert!(dispatch(
            &json!({"reply":"打开","actions":[],"revealTarget":{"kind":"page","id":"missing"}}),
            &turn
        )
        .is_err());
        assert!(dispatch(
            &actions(vec![
                select["actions"][0].clone(),
                json!({"type":"style","style":"改"})
            ]),
            &turn
        )
        .is_err());
    }

    #[test]
    fn same_page_selection_can_accompany_review_illustration_and_page_edits() {
        let editor = context();
        let turn = scope(&editor);
        let select = json!({"type":"select","pageId":"empty"});
        let illustrate = json!({
            "type":"illustrate","pageId":"empty","instructions":"Draw the first picture for review.",
            "review":true
        });
        let response = actions(vec![select.clone(), illustrate.clone()]);
        let result = dispatch(&response, &turn).unwrap();
        assert_eq!(result.actions, vec![select.clone(), illustrate.clone()]);
        assert_eq!(result.resolution.target, Some(page("empty")));
        let edit = json!({"type":"edit","pageId":"empty","text":"Caption","scene":"Draw a tree."});
        assert!(dispatch(
            &actions(vec![select.clone(), edit.clone(), illustrate.clone()]),
            &turn
        )
        .is_ok());
        assert!(dispatch(&actions(vec![edit, select.clone()]), &turn).is_ok());
        assert!(dispatch(&actions(vec![select.clone(), select.clone()]), &turn).is_err());
        assert!(dispatch(
            &actions(vec![
                select.clone(),
                json!({"type":"select","pageId":"page-1"})
            ]),
            &turn
        )
        .is_err());
        assert!(dispatch(
            &actions(vec![
                select.clone(),
                json!({"type":"edit","pageId":"page-1","text":"Different page"})
            ]),
            &turn
        )
        .is_err());
        assert!(dispatch(
            &actions(vec![json!({"type":"select","pageId":"page-1"}), illustrate]),
            &turn
        )
        .is_err());
        let mut pagination_turn = scope(&editor);
        pagination_turn.can_paginate = true;
        let paginate = json!({"type":"paginate","cover":"Title","author":"Author","title":null,
            "pages":[{"text":"Story","scene":"Scene"}]});
        assert!(dispatch(&actions(vec![select, paginate]), &pagination_turn).is_err());
    }

    #[test]
    fn model_clarification_is_localized_exclusive_and_can_offer_explicit_repinning() {
        let editor = context();
        let pin = page("page-1");
        let mut turn = scope(&editor);
        turn.target = Some(&pin);
        let response = json!({"reply":"先选对象？","actions":[],"clarification":{
            "question":"你是想改角色卡，还是第2页的画面？",
            "options":[
                {"kind":"target","label":"角色卡","answer":"改毛毛角色卡的帽子。","target":{"kind":"character","id":"mao"}},
                {"kind":"target","label":"第2页","answer":"改第2页中毛毛的帽子。","target":{"kind":"page","id":"page-2"}}
            ]
        }});
        let result = dispatch(&response, &turn).unwrap();
        let clarification = result.resolution.clarification.unwrap();
        assert_eq!(result.reply, clarification.question);
        assert_eq!(result.resolution.target, Some(pin));
        assert_eq!(clarification.options[1].target, Some(page("page-2")));
        let mut format = response.clone();
        format["clarification"] = json!({"question":"标题放哪里？","options":[
            {"kind":"answer","label":"左侧","answer":"把标题放左侧。","target":null},
            {"kind":"answer","label":"右侧","answer":"把标题放右侧。","target":null}
        ]});
        let result = dispatch(&format, &scope(&editor)).unwrap();
        assert!(result
            .resolution
            .clarification
            .unwrap()
            .options
            .iter()
            .all(|option| option.target.is_none()));
        let mut invalid = response.clone();
        invalid["clarification"]["options"][0]["target"]["id"] = json!("unknown");
        assert!(dispatch(&invalid, &scope(&editor)).is_err());
        invalid = response.clone();
        invalid["clarification"]["options"][0]["label"] = json!("Ａ");
        invalid["clarification"]["options"][1]["label"] = json!("a");
        assert!(dispatch(&invalid, &scope(&editor)).is_err());
        invalid = response;
        invalid["actions"] = json!([{"type":"style","style":"Style"}]);
        assert!(dispatch(&invalid, &scope(&editor)).is_err());
    }

    #[test]
    fn ask_user_rejects_duplicate_targets_and_accepts_corrected_tool_arguments() {
        let mut editor = context();
        editor["characters"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"ashu","name":"阿树","description":"绿色上衣"}));
        let turn = scope(&editor);
        let mut args = json!({"question":"你想选择哪一个对象？","options":[
            {"kind":"target","label":"只改第一幅画","answer":"请只把第一幅画中阿树的衣服改为蓝色。","target":{"kind":"script"}},
            {"kind":"target","label":"更新全书人物资料","answer":"请将全书复用的人物阿树的衣服设为蓝色。","target":{"kind":"script"}}
        ]});
        let get_plan = |args: &Value| match parse_tool_call("ask_user", args).unwrap() {
            EditorToolCall::Plan(plan) => plan,
            _ => panic!("Expected typed plan"),
        };
        assert_eq!(
            resolve_sparse_plan(get_plan(&args), &turn, &ImageEvidence::default())
                .err()
                .unwrap(),
            invalid_operation("DUPLICATE_CLARIFICATION_TARGETS")
        );
        let data = prepare_turn_data(&turn, None, false, "先让我选择对象", None, None, None);
        assert!(data["editorContext"]["pages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|page| page["id"] == "page-1" && page["number"] == 1));
        assert!(data["editorContext"]["characters"]
            .as_array()
            .unwrap()
            .contains(&json!({"id":"ashu","name":"阿树"})));
        args["options"][0]["target"] = json!({"kind":"page","id":"page-1"});
        args["options"][1]["target"] = json!({"kind":"character","id":"ashu"});
        let result =
            resolve_sparse_plan(get_plan(&args), &turn, &ImageEvidence::default()).unwrap();
        assert!(result.actions.is_empty());
        let question = result.resolution.clarification.unwrap();
        assert_eq!(question.options[0].target, Some(page("page-1")));
        assert_eq!(question.options[1].target, Some(character("ashu")));
        args["options"][1]["target"]["id"] = json!("no-such-card");
        assert_eq!(
            resolve_sparse_plan(get_plan(&args), &turn, &ImageEvidence::default())
                .err()
                .unwrap(),
            invalid_operation("UNKNOWN_CLARIFICATION_TARGET")
        );
        args["options"][1]["target"] = json!({"kind":"page"});
        assert!(parse_tool_call("ask_user", &args).is_err());
    }

    #[test]
    fn illustration_review_is_model_selected_and_only_a_blank_page_can_auto_adopt() {
        let editor = context();
        let turn = scope(&editor);
        let legacy = json!({"type":"illustrate","pageId":"empty","instructions":"Draw a tree."});
        let default = dispatch(&actions(vec![legacy.clone()]), &turn).unwrap();
        assert_eq!(default.actions[0]["review"], true);
        let mut explicit = legacy;
        explicit["review"] = json!(true);
        assert_eq!(
            dispatch(&actions(vec![explicit.clone()]), &turn)
                .unwrap()
                .actions[0],
            explicit
        );
        explicit["review"] = json!(false);
        assert_eq!(
            dispatch(&actions(vec![explicit.clone()]), &turn)
                .unwrap()
                .actions[0]["review"],
            false
        );
        explicit["pageId"] = json!("page-1");
        assert!(dispatch(&actions(vec![explicit.clone()]), &turn).is_err());
        explicit["review"] = json!(true);
        assert!(dispatch(&actions(vec![explicit.clone()]), &turn).is_ok());
        explicit["review"] = json!("maybe");
        assert!(dispatch(&actions(vec![explicit]), &turn).is_err());
        let spec = tool_specs()
            .into_iter()
            .find(|tool| tool["name"] == "generate_page")
            .unwrap();
        assert_eq!(
            spec["inputSchema"]["properties"]["review"]["type"],
            "boolean"
        );
        assert_eq!(spec["inputSchema"]["properties"]["review"]["default"], true);
    }

    #[test]
    fn accepted_four_page_storyboard_advice_routes_to_one_scene_text_batch() {
        let mut editor = context();
        editor["selectedPageId"] = json!("page-2");
        editor["pages"].as_array_mut().unwrap().push(json!({
            "id":"page-4","number":4,"role":"body","hasImage":true,"printOnly":false,
            "scene":"原先的复杂分镜","text":"保留这段原配文"
        }));
        let advice = "第1页：阿树在清晨的树下。第2页：阿树举起小杯。第3页：阳光洒进窗户。第4页：阿树在院子里。共用画法：简明水彩，保持角色造型一致。";
        let chats = StoryboardChats::default();
        let history = chats.begin("book", None).unwrap();
        let turn = scope(&editor);
        let prior = dispatch(&json!({"reply":advice,"actions":[]}), &turn).unwrap();
        assert!(prior.actions.is_empty());
        history
            .record(
                "请建议简化第1–4页分镜文字。".to_owned(),
                &prior,
                "revision-1",
                &[],
            )
            .unwrap();
        let thread_id = history.thread_id.clone();
        drop(history);
        let history = chats.begin("book", Some(thread_id)).unwrap();
        let data = prepare_turn_data(
            &turn,
            None,
            false,
            "你能帮我应用到分镜的内容里去吗？",
            Some(replay_context(&history, None)),
            None,
            None,
        );
        assert_eq!(data["recentDialogue"]["entries"][0]["assistant"], advice);
        assert_eq!(data["editorContext"]["selectedPageId"], "page-2");
        assert!(data["editorTarget"].is_null());
        assert_eq!(data["userRequest"], "你能帮我应用到分镜的内容里去吗？");
        let edits = json!([
            {"pageId":"page-1","scene":"清晨，阿树在树下。简明水彩，角色造型一致。"},
            {"pageId":"page-2","scene":"阿树举起小杯。简明水彩，角色造型一致。"},
            {"pageId":"empty","scene":"阳光洒进窗户。简明水彩，角色造型一致。"},
            {"pageId":"page-4","scene":"阿树在院子里。简明水彩，角色造型一致。"}
        ]);
        let action = json!({"type":"editScenes","edits":edits});
        let result = dispatch(&actions(vec![action.clone()]), &turn).unwrap();
        assert_eq!(result.actions, vec![action.clone()]);
        assert_eq!(result.resolution.target, Some(StoryboardChatTarget::Script));
        assert!(result.resolution.page_feedback.is_none());
        assert!(result.resolution.clarification.is_none());
        history
            .record("就是简化分镜文本".to_owned(), &result, "revision-1", &[])
            .unwrap();
        let thread_id = history.thread_id.clone();
        drop(history);
        let history = chats.begin("book", Some(thread_id)).unwrap();
        assert_eq!(
            history.history.back().unwrap()["proposedActions"],
            json!([action])
        );
    }

    #[test]
    fn edit_scenes_target_is_page_for_one_and_script_for_explicit_or_multi_page_scope() {
        let editor = context();
        let turn = scope(&editor);
        let single =
            json!({"type":"editScenes","edits":[{"pageId":"empty","scene":"阳光洒进窗户。"}]});
        let multi = json!({"type":"editScenes","edits":[
            {"pageId":"page-2","scene":"小兔在门边。"},
            {"pageId":"empty","scene":"阳光洒进窗户。"}
        ]});
        assert_eq!(
            dispatch(&actions(vec![single.clone()]), &turn)
                .unwrap()
                .resolution
                .target,
            Some(page("empty"))
        );
        assert_eq!(
            dispatch(&actions(vec![multi.clone()]), &turn)
                .unwrap()
                .resolution
                .target,
            Some(StoryboardChatTarget::Script)
        );
        let pin = page("empty");
        let mut pinned = scope(&editor);
        pinned.target = Some(&pin);
        assert!(dispatch(&actions(vec![single.clone()]), &pinned).is_ok());
        assert!(dispatch(&actions(vec![multi.clone()]), &pinned).is_err());
        let other_pin = page("page-2");
        pinned.target = Some(&other_pin);
        assert!(dispatch(&actions(vec![single.clone()]), &pinned).is_err());
        let script = StoryboardChatTarget::Script;
        pinned.target = Some(&script);
        assert_eq!(
            dispatch(&actions(vec![single.clone()]), &pinned)
                .unwrap()
                .resolution
                .target,
            Some(script.clone())
        );
        assert_eq!(
            dispatch(&actions(vec![multi.clone()]), &pinned)
                .unwrap()
                .resolution
                .target,
            Some(script.clone())
        );
        let style = StoryboardChatTarget::Style;
        pinned.target = Some(&style);
        assert!(dispatch(&actions(vec![multi]), &pinned).is_err());
        let EditorToolCall::Plan(sparse) = parse_tool_call(
            "edit_pages",
            &json!({"edits":[
                {"pageId":"page-2","changes":{"scene":"小兔在门边。"}},
                {"pageId":"empty","changes":{"scene":"阳光洒进窗户。"}}
            ]}),
        )
        .unwrap() else {
            panic!("Expected editor plan")
        };
        let result = resolve_sparse_plan(sparse, &turn, &ImageEvidence::default()).unwrap();
        assert_eq!(result.actions[0]["type"], "editScenes");
        assert_eq!(result.resolution.target, Some(StoryboardChatTarget::Script));
    }

    #[test]
    fn edit_scenes_rejects_duplicate_invalid_page_fields_bounds_and_other_actions() {
        let editor = context();
        let turn = scope(&editor);
        let valid = json!({"type":"editScenes","edits":[{"pageId":"page-1","scene":"简洁场景"}]});
        for invalid_edits in [
            json!([]),
            json!([{"pageId":"missing","scene":"未知"}]),
            json!([{"pageId":"page-1","scene":"一"},{"pageId":"page-1","scene":"二"}]),
            json!([{"pageId":"page-1","scene":"内容","text":"不得混入配文"}]),
            json!([{"pageId":"page-1","scene":" "}]),
            json!([{"pageId":"page-1","scene":"\0"}]),
            json!([{"pageId":"page-1","scene":"a".repeat(MAX_REFINEMENT_SCENE_UNITS+1)}]),
        ] {
            assert!(dispatch(
                &actions(vec![json!({"type":"editScenes","edits":invalid_edits})]),
                &turn
            )
            .is_err());
        }
        for incompatible in [
            json!({"type":"illustrate","pageId":"page-1","instructions":"Draw","review":true}),
            json!({"type":"style","style":"New style"}),
            json!({"type":"edit","pageId":"page-1","text":"Caption"}),
            json!({"type":"select","pageId":"page-1"}),
            valid.clone(),
        ] {
            assert!(dispatch(&actions(vec![valid.clone(), incompatible]), &turn).is_err());
        }
        let mut invalid_extra = valid;
        invalid_extra["text"] = json!("unexpected");
        assert!(dispatch(&actions(vec![invalid_extra]), &turn).is_err());
        let mut expanded = editor;
        expanded["pages"] = json!((1..=121).map(|number| json!({
            "id":format!("p-{number}"),"role":"body","number":number,"printOnly":false,"hasImage":false
        })).collect::<Vec<_>>());
        let edits: Vec<_> = (1..=121)
            .map(|number| json!({"pageId":format!("p-{number}"),"scene":"Scene"}))
            .collect();
        assert!(dispatch(
            &actions(vec![json!({"type":"editScenes","edits":edits[..120]})]),
            &scope(&expanded)
        )
        .is_ok());
        assert!(dispatch(
            &actions(vec![json!({"type":"editScenes","edits":edits})]),
            &scope(&expanded)
        )
        .is_err());
    }

    #[test]
    fn sparse_tool_calls_compose_pure_edits_and_script_scope() {
        let editor = context();
        let turn = scope(&editor);
        let plan = |name, args: Value| match parse_tool_call(name, &args).unwrap() {
            EditorToolCall::Plan(plan) => plan,
            _ => panic!("Expected a write tool"),
        };
        let cover = plan(
            "edit_cover",
            json!({"cover":"New title","author":"New author"}),
        );
        let captions = plan(
            "edit_pages",
            json!({"edits":[
                {"pageId":"page-1","changes":{"text":"Edited caption"}},
                {"pageId":"page-2","changes":{"text":"Another caption"}}
            ]}),
        );
        let merged = merge_tool_plan(Some(&cover), captions).unwrap();
        let result = resolve_sparse_plan(merged.clone(), &turn, &ImageEvidence::default()).unwrap();
        assert_eq!(result.actions.len(), 1);
        assert_eq!(result.actions[0]["type"], "editScript");
        assert_eq!(result.actions[0]["cover"], "New title");
        assert_eq!(result.actions[0]["author"], "New author");
        assert_eq!(result.actions[0]["edits"].as_array().unwrap().len(), 2);
        let conflicting_cover = plan(
            "edit_pages",
            json!({"edits":[
                {"pageId":"cover","changes":{"text":"Second title","scene":"Cover scene"}}
            ]}),
        );
        assert_eq!(
            resolve_sparse_plan(
                merge_tool_plan(Some(&cover), conflicting_cover).unwrap(),
                &turn,
                &ImageEvidence::default()
            )
            .err()
            .unwrap(),
            invalid_operation("DUPLICATE_READER_TEXT_EDIT")
        );
        let script_pin = StoryboardChatTarget::Script;
        let mut pinned = scope(&editor);
        pinned.target = Some(&script_pin);
        assert!(resolve_sparse_plan(merged, &pinned, &ImageEvidence::default()).is_ok());
        let mixed_content = plan(
            "edit_pages",
            json!({"edits":[
                {"pageId":"page-1","changes":{"text":"Caption","scene":"Revised scene"}},
                {"pageId":"page-2","changes":{"scene":"Another scene"}}
            ]}),
        );
        assert_eq!(
            resolve_sparse_plan(mixed_content, &pinned, &ImageEvidence::default())
                .unwrap()
                .resolution
                .target,
            Some(script_pin.clone())
        );
        let layout = plan(
            "edit_pages",
            json!({"edits":[{"pageId":"page-1","changes":{"fontSize":28}}]}),
        );
        assert!(resolve_sparse_plan(layout.clone(), &pinned, &ImageEvidence::default()).is_err());
        let role = plan(
            "edit_character",
            json!({"characterId":"mao","description":"Blue coat"}),
        );
        let style = plan("set_style", json!({"style":"Ink"}));
        let merged = merge_tool_plan(Some(&style), role).unwrap();
        let merged = merge_tool_plan(Some(&merged), layout).unwrap();
        let result = resolve_sparse_plan(merged.clone(), &turn, &ImageEvidence::default()).unwrap();
        assert_eq!(result.actions.len(), 3);
        assert!(result.resolution.target.is_none());
        let generate = plan(
            "generate_page",
            json!({"pageId":"page-1","scene":"A park","review":true}),
        );
        assert!(resolve_sparse_plan(
            merge_tool_plan(Some(&merged), generate).unwrap(),
            &turn,
            &ImageEvidence::default()
        )
        .is_err());
    }

    #[test]
    fn sparse_tool_candidate_basis_must_match_current_pending_review() {
        let mut editor = context();
        editor["pendingCandidates"] = json!({"pageIllustrations":[{
            "id":"job-1","pageId":"page-2","status":"review",
            "candidateImage":format!("codex-{}.png","a".repeat(64)),
            "workspaceId":"book","language":"zh-CN","projectRevision":"revision-1"
        }]});
        let args = json!({"pageId":"page-2","scene":"New candidate scene","candidateId":"job-1","review":true});
        let EditorToolCall::Plan(plan) = parse_tool_call("generate_page", &args).unwrap() else {
            panic!("Expected page plan")
        };
        let result =
            resolve_sparse_plan(plan.clone(), &scope(&editor), &ImageEvidence::default()).unwrap();
        assert_eq!(result.actions[1]["candidateId"], "job-1");
        let mut bad = plan.clone();
        bad["actions"][1]["candidateId"] = json!("missing");
        assert_eq!(
            resolve_sparse_plan(bad, &scope(&editor), &ImageEvidence::default())
                .err()
                .unwrap(),
            invalid_operation("INVALID_PAGE_CANDIDATE_BASIS")
        );
        editor["pendingCandidates"]["pageIllustrations"][0]["projectRevision"] = json!("stale");
        assert!(resolve_sparse_plan(plan, &scope(&editor), &ImageEvidence::default()).is_err());
    }

    #[test]
    fn final_model_narrative_never_authorizes_an_editor_operation() {
        let narrative = r#"{"actions":[{"type":"illustrate","pageId":"page-2"}]}"#;
        let result = finish_editor_tool_turn(None, false, Some(narrative.to_owned())).unwrap();
        assert_eq!(result.reply, narrative);
        assert!(result.actions.is_empty() && result.resolution.target.is_none());
        let editor = context();
        let staged = dispatch(
            &actions(vec![json!({"type":"edit","pageId":"page-1","text":"New"})]),
            &scope(&editor),
        )
        .unwrap();
        let result =
            finish_editor_tool_turn(Some(staged), false, Some("我已提出这处修改。".to_owned()))
                .unwrap();
        assert_eq!(result.actions.len(), 1);
        assert_eq!(result.reply, "我已提出这处修改。");
        assert_eq!(
            finish_editor_tool_turn(None, true, Some("普通回答".to_owned()))
                .err()
                .unwrap(),
            invalid_operation("EXPECTED_CLARIFICATION")
        );
    }

    #[test]
    fn closing_a_logical_conversation_signals_active_turn_and_expires_id() {
        let chats = StoryboardChats::default();
        let mut turn = chats.begin("book", None).unwrap();
        let id = turn.thread_id.clone();
        let mut closed = turn.closed.take().unwrap();
        chats.close("other-book", &id).unwrap();
        assert!(matches!(
            closed.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ));
        chats.close("book", &id).unwrap();
        assert!(matches!(
            closed.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Closed)
        ));
        assert!(chats.begin("book", Some(id)).is_err());
    }

    #[test]
    fn script_and_cover_byline_actions_validate_mapping_and_exact_fields() {
        let editor = context();
        let turn = scope(&editor);
        let script = json!({"type":"editScript","cover":"光","author":"Zhe\n李","edits":[]});
        let result = dispatch(&actions(vec![script.clone()]), &turn).unwrap();
        assert_eq!(result.resolution.target, Some(StoryboardChatTarget::Script));
        let cover_pin = page("cover");
        let mut pinned = scope(&editor);
        pinned.target = Some(&cover_pin);
        assert_eq!(
            dispatch(&actions(vec![script]), &pinned)
                .unwrap()
                .resolution
                .target,
            Some(cover_pin.clone())
        );
        let rewrite = actions(vec![json!({"type":"editScript","cover":null,"author":null,
            "edits":[{"pageId":"page-1","text":"清晨。"},{"pageId":"page-2","text":"兔子来了。"}]})]);
        let result = dispatch(&rewrite, &turn).unwrap();
        assert!(
            result.actions[0].get("cover").is_none() && result.actions[0].get("author").is_none()
        );
        for id in ["missing"] {
            assert!(dispatch(
                &actions(vec![
                    json!({"type":"editScript","edits":[{"pageId":id,"text":"New"}]})
                ]),
                &turn
            )
            .is_err());
        }
        assert!(dispatch(&rewrite, &pinned).is_err());
        assert!(dispatch(&actions(vec![json!({"type":"editScript","cover":"名称","edits":[{"pageId":"cover","text":"重复"}]})]), &turn).is_err());
        assert!(dispatch(
            &actions(vec![
                json!({"type":"editScript","author":"[Author] invalid","edits":[]})
            ]),
            &turn
        )
        .is_err());
        let mut draft_editor = editor.clone();
        draft_editor["pages"] = json!([]);
        assert!(dispatch(
            &actions(vec![
                json!({"type":"editScript","cover":"A","author":"","edits":[]})
            ]),
            &scope(&draft_editor)
        )
        .is_ok());
    }

    #[test]
    fn typography_and_reversible_image_actions_follow_structured_fields_and_catalog() {
        let editor = context();
        let turn = scope(&editor);
        let text = json!({"type":"edit","pageId":"page-2","fontFamily":"Noto Serif SC","fontSize":24,
            "fontWeight":300,"lineHeight":1.6,"offsetX":24,"alignment":"right"});
        let image = json!({"type":"edit","pageId":"page-2","temperature":20,"brightness":-10,
            "imageOffsetX":-7,"canvasColor":"transparent","backdropTint":"#FFAA11","backdropFeather":35});
        let result = dispatch(&actions(vec![text.clone(), image.clone()]), &turn).unwrap();
        assert_eq!(result.actions, vec![text.clone(), image]);
        assert!(result.resolution.page_feedback.is_none());
        let author = json!({"type":"edit","pageId":"cover","textLayer":"author","fontSize":9,"fontWeight":400});
        assert!(dispatch(&actions(vec![author]), &turn).is_ok());
        let shared = json!({"type":"edit","pageId":"page-1","typographyScope":"bodyDefault","fontWeight":700});
        assert!(dispatch(&actions(vec![shared.clone()]), &turn).is_ok());
        let pin = page("page-1");
        let mut pinned = scope(&editor);
        pinned.target = Some(&pin);
        assert!(dispatch(&actions(vec![shared]), &pinned).is_err());
        assert!(dispatch(
            &actions(vec![
                json!({"type":"edit","pageId":"page-2","fontWeight":700})
            ]),
            &turn
        )
        .is_err());
        assert!(dispatch(
            &actions(vec![
                json!({"type":"edit","pageId":"page-1","fontFamily":"Unknown"})
            ]),
            &turn
        )
        .is_err());
        for invalid in [
            json!({"type":"edit","pageId":"page-1","textLayer":"author","fontSize":10}),
            json!({"type":"edit","pageId":"cover","textLayer":"author","text":"Wrong field"}),
            json!({"type":"edit","pageId":"page-1","resetImage":true,"contrast":5}),
            json!({"type":"edit","pageId":"page-1","offsetX":801}),
            json!({"type":"edit","pageId":"page-1","color":"red"}),
            json!({"type":"edit","pageId":"page-1","typographyScope":"bodyDefault","offsetX":3}),
            json!({"type":"edit","pageId":"page-1","unknown":null}),
        ] {
            assert!(dispatch(&actions(vec![invalid]), &turn).is_err());
        }
        // The shared MCP flat edit wire remains usable without a chat context.
        assert!(valid_editor_page_edit(
            &json!({"type":"edit","pageId":"page-1","scene":"New"}),
            None
        ));
        assert!(valid_editor_page_edit(
            &json!({"type":"edit","pageId":"cover","textLayer":"author","color":"#FFFFFF"}),
            None
        ));
    }

    #[test]
    fn pagination_and_actual_entities_are_structural_even_with_pending_draft() {
        let mut editor = context();
        editor["pages"] = json!([]);
        editor["characters"] = json!([]);
        editor["draftStoryboard"] = json!({"cover":"Earlier draft"});
        editor["selectedPageId"] = Value::Null;
        let mut turn = scope(&editor);
        turn.can_paginate = true;
        let paginate = json!({"type":"paginate","cover":"Title","author":"Author","title":null,
            "pages":[{"text":"The rabbit ran.","scene":"A rabbit running in a park."}]});
        let result = dispatch(&actions(vec![paginate.clone()]), &turn).unwrap();
        assert_eq!(result.resolution.target, Some(StoryboardChatTarget::Script));
        assert_eq!(result.actions[0], paginate);
        assert!(dispatch(&actions(vec![paginate.clone()]), &scope(&editor)).is_err());
        assert!(dispatch(
            &actions(vec![
                paginate.clone(),
                json!({"type":"illustrate","pageId":"draft-page","instructions":""})
            ]),
            &turn
        )
        .is_err());
        assert!(dispatch(&feedback("draft-page", "scene", Some("X")), &turn).is_err());
        let mut invalid = paginate.clone();
        invalid["pages"][0]["scene"] = json!(" ");
        assert!(dispatch(&actions(vec![invalid]), &turn).is_err());
        let mut invalid = paginate;
        invalid["author"] = json!("[Author] nested tag");
        assert!(dispatch(&actions(vec![invalid]), &turn).is_err());
        assert!(dispatch(&design("新角色", None, "front-side-back"), &turn).is_ok());
    }

    #[test]
    fn history_is_bounded_keeps_typed_plans_and_cannot_resume_in_another_book() {
        let editor = context();
        let chats = StoryboardChats::default();
        let mut thread_id = None;
        for index in 0..(MAX_HISTORY + 2) {
            let history = chats.begin("book", thread_id).unwrap();
            assert!(chats
                .begin("book", Some(history.thread_id.clone()))
                .is_err());
            let response = dispatch(
                &actions(vec![
                    json!({"type":"edit","pageId":"page-1","text":format!("Text {index}")}),
                ]),
                &scope(&editor),
            )
            .unwrap();
            history
                .record(format!("Request {index}"), &response, "revision-1", &[])
                .unwrap();
            thread_id = Some(history.thread_id.clone());
        }
        let history = chats.begin("book", thread_id.clone()).unwrap();
        assert_eq!(history.history.len(), MAX_HISTORY);
        assert_eq!(history.history.front().unwrap()["user"], "Request 2");
        assert_eq!(
            history.history.back().unwrap()["proposedActions"][0]["text"],
            format!("Text {}", MAX_HISTORY + 1)
        );
        let retained = RetainedHistory::new(
            &history.history,
            history.completed_exchanges,
            history.durable,
        );
        assert_eq!(
            retained.range().unwrap(),
            json!({"oldestSeq":3,"latestSeq":MAX_HISTORY+2})
        );
        assert!(retained
            .inspect(Some(&[1]), None, 1, EditorHistoryDetail::Full, None, None)
            .is_err());
        let full = retained
            .inspect(
                Some(&[3, (MAX_HISTORY + 2) as u64]),
                None,
                1,
                EditorHistoryDetail::Full,
                None,
                None,
            )
            .unwrap();
        assert_eq!(full["entries"].as_array().unwrap().len(), 2);
        assert_eq!(full["entries"][0]["seq"], 3);
        assert_eq!(full["entries"][0]["proposedActions"][0]["text"], "Text 2");
        let page = retained
            .inspect(None, Some(3), 2, EditorHistoryDetail::Compact, None, None)
            .unwrap();
        assert_eq!(page["entries"][0]["seq"], 4);
        assert_eq!(page["entries"][1]["seq"], 5);
        assert_eq!(page["nextAfterSeq"], 5);
        drop(history);
        assert!(chats.begin("elsewhere", thread_id).is_err());
    }

    #[test]
    fn new_session_replay_is_small_and_full_original_advice_remains_queryable() {
        let editor = context();
        let chats = StoryboardChats::default();
        let mut thread_id = None;
        let original = format!(
            "First exact recommendation: {}",
            "Long detail. ".repeat(750)
        );
        for index in 0..16 {
            let history = chats.begin("book", thread_id).unwrap();
            let text = if index == 0 {
                original.clone()
            } else {
                format!("Recommendation {index}: {}", "Long detail. ".repeat(750))
            };
            let result = dispatch(&json!({"reply":text,"actions":[]}), &scope(&editor)).unwrap();
            history
                .record(format!("Question {index}"), &result, "revision-1", &[])
                .unwrap();
            thread_id = Some(history.thread_id.clone());
        }
        let history = chats.begin("book", thread_id).unwrap();
        let retained = RetainedHistory::new(
            &history.history,
            history.completed_exchanges,
            history.durable,
        );
        let data = prepare_turn_data(
            &scope(&editor),
            None,
            false,
            "继续",
            Some(replay_context(&history, None)),
            None,
            None,
        );
        let replay = &data["recentDialogue"];
        assert!(serde_json::to_vec(replay).unwrap().len() <= 20 * 1024);
        assert_eq!(replay["omittedOlder"], true);
        assert_eq!(
            replay["entries"].as_array().unwrap().last().unwrap()["seq"],
            16
        );
        let full = retained
            .inspect(Some(&[1]), None, 1, EditorHistoryDetail::Full, None, None)
            .unwrap();
        assert_eq!(full["entries"][0]["assistant"], original);
        let compact = retained
            .inspect(
                Some(&[1, 2]),
                None,
                1,
                EditorHistoryDetail::Compact,
                None,
                None,
            )
            .unwrap();
        assert_eq!(compact["entries"].as_array().unwrap().len(), 2);
        assert!(compact["entries"][0]["truncatedFields"]
            .as_array()
            .unwrap()
            .contains(&json!("assistant")));
    }

    #[test]
    fn active_conversations_can_exceed_the_idle_cache_size() {
        let chats = StoryboardChats::default();
        let mut turns: Vec<_> = (0..MAX_IDLE_THREADS + 4)
            .map(|_| chats.begin("book", None).unwrap())
            .collect();
        let slow = turns.remove(0);
        let answer = ChatReply {
            reply: "Done".into(),
            ..Default::default()
        };
        for turn in turns {
            turn.record("Draw this page".into(), &answer, "revision-1", &[])
                .unwrap();
        }
        {
            let conversations = chats.0.lock().unwrap();
            assert_eq!(conversations.threads.len(), MAX_IDLE_THREADS + 1);
            assert!(conversations.threads.iter().any(|thread| {
                thread.id == slow.thread_id && thread.active_turn == Some(slow.turn_id)
            }));
        }
        slow.record("Finish this page".into(), &answer, "revision-1", &[])
            .unwrap();
        let slow_id = slow.thread_id.clone();
        drop(slow);
        let conversations = chats.0.lock().unwrap();
        assert_eq!(conversations.threads.len(), MAX_IDLE_THREADS);
        assert!(conversations
            .threads
            .iter()
            .all(|thread| thread.active_turn.is_none()));
        assert_eq!(conversations.threads.back().unwrap().id, slow_id);
    }

    #[test]
    fn durable_conversation_reopens_across_providers_and_eviction_with_original_receipts() {
        let chats = StoryboardChats::default();
        let id = Uuid::new_v4().to_string();
        let archive = std::cell::RefCell::new(NativeHistory::default());
        let restores = std::cell::Cell::new(0);
        let restore = |requested: &str| {
            assert_eq!(requested, id);
            restores.set(restores.get() + 1);
            Ok(Some(archive.borrow().clone()))
        };
        let save = |next: &NativeHistory| {
            let mut stored = archive.borrow_mut();
            assert_eq!(next.completed_exchanges, stored.completed_exchanges + 1);
            assert_eq!(next.entries.len(), 1);
            stored.completed_exchanges = next.completed_exchanges;
            stored.entries.extend(next.entries.clone());
            Ok(())
        };
        let editor = context();
        let plan = dispatch(
            &actions(vec![
                json!({"type":"edit","pageId":"page-1","text":"New caption"}),
            ]),
            &scope(&editor),
        )
        .unwrap();
        let first = chats
            .begin_for_provider("book", Some(id.clone()), ChatProvider::Codex, &restore)
            .unwrap();
        assert_eq!(first.thread_id, id);
        assert!(first.durable && first.session.is_none());
        assert_eq!(first.completed_exchanges, 0);
        let session = NativeChatSession {
            transport: NativeChatTransport::Test,
            _directory: TaskDirectory::create().unwrap(),
            model: "gpt-6.2-sol".into(),
            last_effort: None,
            runtime_generation: crate::ai_runtime::runtime_generation("codex"),
            completed_exchanges: 0,
            last_used: Instant::now(),
        };
        first
            .record_completed(
                "Polish this caption".into(),
                &plan,
                "revision-1",
                &[],
                Some("first-request"),
                None,
                Some(ChatTokenUsage {
                    total_tokens: Some(123),
                    ..Default::default()
                }),
                Some(session),
                &save,
            )
            .unwrap();
        drop(first);
        assert_eq!(archive.borrow().entries[0]["usage"]["totalTokens"], 123);
        assert_eq!(restores.get(), 1);
        chats.close("book", &id).unwrap();
        let second = chats
            .begin_for_provider("book", Some(id.clone()), ChatProvider::Agy, &restore)
            .unwrap();
        assert_eq!(second.completed_exchanges, 1);
        assert!(second.session.is_none());
        let receipt = json!({"threadId":id,"requestId":"first-request","status":"applied","projectRevision":"revision-2","changed":true,"queued":0});
        let data = prepare_turn_data(
            &scope(&editor),
            None,
            false,
            "What changed?",
            Some(replay_context(&second, None)),
            None,
            Some(&receipt),
        );
        assert_eq!(data["recentDialogue"]["entries"][0]["seq"], 1);
        assert_eq!(data["recentDialogue"]["entries"][0]["provider"], "codex");
        assert_eq!(
            data["recentDialogue"]["entries"][0]["proposedActions"][0]["text"],
            "New caption"
        );
        assert_eq!(data["previousEditorExecution"]["status"], "applied");
        // Restored proposals are dialogue evidence, never a staged tool plan.
        let answer =
            finish_editor_tool_turn(None, false, Some("The caption was polished.".into())).unwrap();
        assert!(answer.actions.is_empty());
        second
            .record_completed(
                "What changed?".into(),
                &answer,
                "revision-2",
                &[],
                Some("second-request"),
                Some(receipt),
                None,
                None,
                &save,
            )
            .unwrap();
        drop(second);
        assert_eq!(restores.get(), 2);
        for index in 0..MAX_IDLE_THREADS {
            let ephemeral = chats.begin("book", None).unwrap();
            ephemeral
                .record(format!("Other thread {index}"), &answer, "revision-2", &[])
                .unwrap();
        }
        // The native runtime had to evict the old conversation. Its logical UUID
        // and sequence count survive because the archive is scoped to the book.
        let third = chats
            .begin_for_provider("book", Some(id.clone()), ChatProvider::Codex, &restore)
            .unwrap();
        assert_eq!(restores.get(), 3);
        assert_eq!(third.completed_exchanges, 2);
        assert!(third.session.is_none());
        let recent = RetainedHistory::new(&third.history, third.completed_exchanges, third.durable);
        let full = recent
            .inspect(
                Some(&[1, 2]),
                None,
                2,
                EditorHistoryDetail::Full,
                None,
                None,
            )
            .unwrap();
        assert_eq!(full["entries"][0]["outcome"]["requestId"], "first-request");
        assert_eq!(full["entries"][1]["provider"], "agy");
        assert!(full["entries"][1].get("proposedActions").is_none());
        drop(third);
        assert!(
            matches!(chats.begin_for_provider("other-book", Some(id), ChatProvider::Codex, |_| Ok(None)), Err(error) if error == "STORYBOARD_THREAD_EXPIRED")
        );
        assert!(
            matches!(chats.begin_for_provider("book", Some(Uuid::new_v4().to_string()), ChatProvider::Agy, |_| Ok(None)), Err(error) if error == "STORYBOARD_THREAD_EXPIRED")
        );
    }

    #[test]
    fn restored_durable_history_reads_evicted_sequences_only_on_demand() {
        let id = Uuid::new_v4().to_string();
        let count = MAX_HISTORY as u64 + 5;
        let original = "Exact original advice. ".repeat(500);
        let mut entries: Vec<_> = (1..=count).map(|seq| json!({
            "provider": if seq % 2 == 0 {"agy"} else {"codex"},
            "model":"test-model", "user":format!("Question {seq}"),
            "assistant": if seq == 1 {original.clone()} else {format!("Advice {seq}: {}", "Details. ".repeat(500))},
            "projectRevision":"revision-1", "requestId":format!("request-{seq}")
        })).collect();
        entries[0]["characterExtraction"] = json!({"pageId":"page-1","cropSource":"artwork","cards":[{"name":"Mao","description":"A rabbit","existingCharacterId":null,"box":{"left":10,"top":20,"right":300,"bottom":400}}]});
        entries[1]["pageFeedback"] = json!({"action":"refine","scene":null,"reply":null});
        entries[1]["pageFeedbackPageId"] = json!("page-1");
        entries[1]["previousEditorExecution"] = json!({"threadId":id,"requestId":"request-1","status":"review","projectRevision":"revision-1","changed":false,"queued":0});
        let archive = NativeHistory {
            completed_exchanges: count,
            entries,
        };
        let chats = StoryboardChats::default();
        let restored = chats
            .begin_for_provider("book", Some(id.clone()), ChatProvider::Agy, |requested| {
                assert_eq!(requested, id);
                Ok(Some(NativeHistory {
                    completed_exchanges: count,
                    entries: archive.entries[5..].to_vec(),
                }))
            })
            .unwrap();
        assert_eq!(restored.history.len(), MAX_HISTORY);
        let retained = RetainedHistory::new(
            &restored.history,
            restored.completed_exchanges,
            restored.durable,
        );
        let data = prepare_turn_data(
            &scope(&context()),
            None,
            false,
            "Continue",
            Some(replay_context(&restored, None)),
            None,
            None,
        );
        assert_eq!(
            data["editorHistory"],
            json!({"oldestSeq":1,"latestSeq":count})
        );
        assert_eq!(data["recentDialogue"]["omittedOlder"], true);
        assert!(serde_json::to_vec(&data["recentDialogue"]).unwrap().len() <= 20 * 1024);
        let reads = std::cell::Cell::new(0);
        let load = || {
            reads.set(reads.get() + 1);
            Ok(Some(archive.clone()))
        };
        let recent = retained
            .inspect(
                Some(&[count]),
                None,
                1,
                EditorHistoryDetail::Full,
                None,
                Some((&id, &load)),
            )
            .unwrap();
        assert_eq!(recent["entries"][0]["seq"], count);
        assert_eq!(reads.get(), 0);
        let old = retained
            .inspect(
                Some(&[2, 1]),
                None,
                1,
                EditorHistoryDetail::Full,
                None,
                Some((&id, &load)),
            )
            .unwrap();
        assert_eq!(reads.get(), 1);
        assert_eq!(old["entries"].as_array().unwrap().len(), 2);
        assert_eq!(old["entries"][0]["seq"], 2);
        assert_eq!(old["entries"][0]["pageFeedback"]["action"], "refine");
        assert_eq!(old["entries"][1]["seq"], 1);
        assert_eq!(old["entries"][1]["assistant"], original);
        assert_eq!(
            old["entries"][1]["characterExtraction"]["cropSource"],
            "artwork"
        );
        assert_eq!(old["entries"][1]["outcome"]["requestId"], "request-1");
        let page = retained
            .inspect(
                None,
                Some(0),
                2,
                EditorHistoryDetail::Compact,
                None,
                Some((&id, &load)),
            )
            .unwrap();
        assert_eq!(page["entries"][0]["seq"], 1);
        assert_eq!(page["nextAfterSeq"], 2);
        assert_eq!(reads.get(), 2);
        assert!(retained
            .inspect(
                Some(&[count + 1]),
                None,
                1,
                EditorHistoryDetail::Full,
                None,
                Some((&id, &load))
            )
            .is_err());
        assert_eq!(reads.get(), 2);
        let mut corrupt = archive.clone();
        corrupt.entries[1]["previousEditorExecution"]["threadId"] = json!("another-book-thread");
        assert!(validate_loaded_history(corrupt, &id).is_err());
    }

    #[test]
    fn durable_close_reopen_lease_and_failed_save_cannot_publish_or_advance_a_turn() {
        let chats = StoryboardChats::default();
        let id = Uuid::new_v4().to_string();
        let restore = |_: &str| Ok(Some(NativeHistory::default()));
        let closed = chats
            .begin_for_provider("book", Some(id.clone()), ChatProvider::Codex, &restore)
            .unwrap();
        chats.close("book", &id).unwrap();
        let reopened = chats
            .begin_for_provider("book", Some(id.clone()), ChatProvider::Agy, &restore)
            .unwrap();
        let reply = ChatReply {
            reply: "An answer".into(),
            ..Default::default()
        };
        let old_result = closed.record_completed(
            "Old request".into(),
            &reply,
            "revision-1",
            &[],
            Some("old"),
            None,
            None,
            None,
            |_| panic!("closed turn must never persist"),
        );
        assert!(matches!(old_result, Err(error) if error == "STORYBOARD_THREAD_EXPIRED"));
        drop(closed);
        assert!(
            matches!(chats.begin_for_provider("book", Some(id.clone()), ChatProvider::Codex, &restore), Err(error) if error == "STORYBOARD_REQUEST_BUSY")
        );
        reopened
            .record_completed(
                "First request".into(),
                &reply,
                "revision-1",
                &[],
                Some("first"),
                None,
                None,
                None,
                |history| {
                    assert_eq!(history.completed_exchanges, 1);
                    Ok(())
                },
            )
            .unwrap();
        drop(reopened);
        let failing = chats
            .begin_for_provider("book", Some(id.clone()), ChatProvider::Codex, |_| {
                panic!("retained thread must not reopen storage")
            })
            .unwrap();
        let failed = failing.record_completed(
            "Will fail".into(),
            &reply,
            "revision-1",
            &[],
            Some("failed"),
            None,
            None,
            None,
            |next| {
                assert_eq!(next.completed_exchanges, 2);
                Err("STORYBOARD_CONVERSATION_STORAGE_FAILED".into())
            },
        );
        assert!(matches!(failed, Err(error) if error == "STORYBOARD_CONVERSATION_STORAGE_FAILED"));
        drop(failing);
        let retry = chats
            .begin_for_provider("book", Some(id), ChatProvider::Agy, |_| {
                panic!("save failure must preserve prior thread")
            })
            .unwrap();
        assert_eq!(retry.completed_exchanges, 1);
        assert_eq!(retry.history.len(), 1);
        assert_eq!(retry.history[0]["requestId"], "first");
        retry
            .record_completed(
                "Explicit retry".into(),
                &reply,
                "revision-1",
                &[],
                Some("retry"),
                None,
                None,
                None,
                |next| {
                    assert_eq!(next.completed_exchanges, 2);
                    assert_eq!(next.entries[0]["requestId"], "retry");
                    Ok(())
                },
            )
            .unwrap();
    }

    #[test]
    fn model_switch_keeps_one_thread_both_sessions_and_actual_execution_receipts() {
        fn session(provider: ChatProvider, model: &str) -> NativeChatSession {
            NativeChatSession {
                transport: NativeChatTransport::Test,
                _directory: TaskDirectory::create().unwrap(),
                model: model.into(),
                last_effort: None,
                runtime_generation: crate::ai_runtime::runtime_generation(provider.as_str()),
                completed_exchanges: 0,
                last_used: Instant::now(),
            }
        }
        let chats = StoryboardChats::default();
        let editor = context();
        let result = dispatch(
            &actions(vec![
                json!({"type":"edit","pageId":"page-1","scene":"Polished scene"}),
            ]),
            &scope(&editor),
        )
        .unwrap();
        let first = chats
            .begin_for_provider("book", None, ChatProvider::Agy, |_| Ok(None))
            .unwrap();
        let id = first.thread_id.clone();
        first
            .record_completed(
                "Polish".into(),
                &result,
                "revision-1",
                &[],
                Some("agy-request"),
                None,
                None,
                Some(session(ChatProvider::Agy, "gemini-4-neon-high")),
                |_| Ok(()),
            )
            .unwrap();
        drop(first);
        let codex = chats
            .begin_for_provider("book", Some(id.clone()), ChatProvider::Codex, |_| Ok(None))
            .unwrap();
        assert!(codex.session.is_none());
        assert_eq!(codex.completed_exchanges, 1);
        assert!(chats
            .begin_for_provider("book", Some(id.clone()), ChatProvider::Agy, |_| Ok(None))
            .is_err());
        let receipt = json!({"threadId":id,"requestId":"agy-request","status":"applied","projectRevision":"revision-2","queued":0,"changed":true});
        assert!(valid_execution_receipt(&receipt, &codex.thread_id));
        let replay = prepare_turn_data(
            &scope(&editor),
            None,
            false,
            "Draw it",
            Some(replay_context(&codex, None)),
            None,
            Some(&receipt),
        );
        assert_eq!(replay["recentDialogue"]["entries"][0]["seq"], 1);
        assert_eq!(replay["recentDialogue"]["entries"][0]["provider"], "agy");
        assert_eq!(
            replay["recentDialogue"]["entries"][0]["model"],
            "gemini-4-neon-high"
        );
        assert_eq!(replay["previousEditorExecution"]["status"], "applied");
        codex
            .record_completed(
                "Draw it".into(),
                &result,
                "revision-2",
                &[],
                Some("codex-request"),
                Some(receipt),
                None,
                Some(session(ChatProvider::Codex, "gpt-6.2-sol")),
                |_| Ok(()),
            )
            .unwrap();
        drop(codex);

        let mut agy = chats
            .begin_for_provider("book", Some(id.clone()), ChatProvider::Agy, |_| Ok(None))
            .unwrap();
        assert_eq!(agy.completed_exchanges, 2);
        assert_eq!(agy.history.back().unwrap()["provider"], "codex");
        assert_eq!(
            agy.history.back().unwrap()["previousEditorExecution"]["requestId"],
            "agy-request"
        );
        let received_through = agy.session.as_ref().unwrap().completed_exchanges;
        let codex_receipt = json!({"threadId":id,"requestId":"codex-request","status":"review","projectRevision":"revision-2","queued":1,"changed":false});
        let delta = prepare_turn_data(
            &scope(&editor),
            None,
            false,
            "Continue",
            Some(replay_context(&agy, Some(received_through))),
            None,
            Some(&codex_receipt),
        );
        assert_eq!(delta["editorHistory"], json!({"oldestSeq":1,"latestSeq":2}));
        assert_eq!(
            delta["recentDialogue"]["entries"].as_array().unwrap().len(),
            1
        );
        assert_eq!(delta["recentDialogue"]["entries"][0]["seq"], 2);
        assert_eq!(delta["recentDialogue"]["entries"][0]["provider"], "codex");
        assert_eq!(
            delta["recentDialogue"]["entries"][0]["previousEditorExecution"]["requestId"],
            "agy-request"
        );
        assert_eq!(delta["previousEditorExecution"]["status"], "review");
        let retained = RetainedHistory::new(&agy.history, agy.completed_exchanges, agy.durable);
        let full = retained
            .inspect(
                Some(&[1, 2]),
                None,
                2,
                EditorHistoryDetail::Full,
                Some(&codex_receipt),
                None,
            )
            .unwrap();
        assert_eq!(full["entries"][0]["outcome"]["requestId"], "agy-request");
        assert_eq!(full["entries"][1]["outcome"]["requestId"], "codex-request");
        assert_eq!(
            full["entries"][0]["proposedActions"][0]["scene"],
            "Polished scene"
        );
        let agy_session = agy.session.as_mut().unwrap();
        assert_eq!(agy_session.model, "gemini-4-neon-high");
        assert_eq!(agy_session.completed_exchanges, 1); // must replay the shared history before resuming
        assert!(agy_session.reusable(ChatProvider::Agy, "gemini-4-neon-high", None));
        assert!(!agy_session.reusable(ChatProvider::Agy, "gemini-4-neon-xhigh", None));
        agy_session.runtime_generation = agy_session.runtime_generation.wrapping_add(1);
        assert!(!agy_session.reusable(ChatProvider::Agy, "gemini-4-neon-high", None));
        drop(agy); // failed or cancelled turn discards its native session only

        let codex = chats
            .begin_for_provider("book", Some(id), ChatProvider::Codex, |_| Ok(None))
            .unwrap();
        let codex_session = codex.session.as_ref().unwrap();
        assert_eq!(codex_session.completed_exchanges, 2);
        assert!(codex_session.reusable(ChatProvider::Codex, "gpt-6.2-sol", None));
        assert_eq!(codex.history.len(), 2);
        assert_eq!(codex.history.front().unwrap()["provider"], "agy");
        let current = prepare_turn_data(
            &scope(&editor),
            None,
            false,
            "Same provider",
            Some(replay_context(
                &codex,
                Some(codex_session.completed_exchanges),
            )),
            None,
            Some(&codex_receipt),
        );
        assert!(current.get("recentDialogue").is_none());
        assert_eq!(current["editorHistory"]["latestSeq"], 2);
    }

    #[test]
    fn title_page_is_editable_for_sparse_tools_even_when_print_only() {
        let mut editor = context();
        editor["selectedPageId"] = json!("title");
        editor["pages"][1]["printOnly"] = json!(true);
        for has_image in [false, true] {
            editor["pages"][1]["hasImage"] = json!(has_image);
            let title = page("title");
            let mut turn = scope(&editor);
            turn.target = Some(&title);
            assert!(title.exists(&editor));
            assert!(page("print").exists(&editor));
            let compact = initial_editor_context(&editor, Some(&json!(title)));
            assert_eq!(compact["pages"][1]["role"], "title");
            assert_eq!(compact["pages"][1]["number"], Value::Null);
            assert_eq!(compact["pages"][1]["printOnly"], true);
            assert_eq!(compact["pages"][1]["hasImage"], has_image);
            let full = read_context(&editor, json!({"pageIds":["title"],"parts":["all"]}));
            assert_eq!(full["pages"][0]["id"], "title");
            assert_eq!(full["pages"][0]["editable"], true);
            assert_eq!(full["pages"][0]["printOnly"], true);
            let EditorToolCall::Plan(draw) = parse_tool_call(
                "generate_page",
                &json!({
                    "pageId":"title","scene":"An ornamental opening illustration.","review":true
                }),
            )
            .unwrap() else {
                panic!("Expected drawing plan")
            };
            let result = resolve_sparse_plan(draw, &turn, &ImageEvidence::default()).unwrap();
            assert_eq!(result.resolution.target, Some(title.clone()));
            assert!(result
                .actions
                .iter()
                .all(|action| action["pageId"] == "title"));
            assert_eq!(result.actions[1]["type"], "illustrate");
            let EditorToolCall::Plan(edit) = parse_tool_call("edit_pages",&json!({"edits":[{
                "pageId":"title","changes":{"text":"Title-page text","scene":"Leaves","fontSize":36}
            }]})).unwrap() else { panic!("Expected page edit") };
            assert!(resolve_sparse_plan(edit, &turn, &ImageEvidence::default()).is_ok());
            let evidence = ImageEvidence::default();
            assert!(evidence
                .validate_read(&editor, &["title".to_owned()], true)
                .is_ok());
            assert_eq!(
                evidence
                    .validate_read(&editor, &["title".to_owned()], false)
                    .is_ok(),
                has_image
            );
            assert!(evidence
                .validate_read(&editor, &["print".to_owned()], true)
                .is_ok());
            assert!(evidence
                .validate_read(&editor, &["print".to_owned()], false)
                .is_ok());
            assert_eq!(illustrated_page(&editor, "title"), has_image);
        }
        let unbound = scope(&editor);
        let EditorToolCall::Plan(print_page) =
            parse_tool_call("generate_page", &json!({"pageId":"print"})).unwrap()
        else {
            panic!("Expected plan")
        };
        assert!(resolve_sparse_plan(print_page, &unbound, &ImageEvidence::default()).is_ok());
        let EditorToolCall::Plan(style) =
            parse_tool_call("save_style_references", &json!({"pageIds":["title"]})).unwrap()
        else {
            panic!("Expected style plan")
        };
        assert!(resolve_sparse_plan(style, &unbound, &ImageEvidence::default()).is_err());
    }

    #[test]
    fn pagination_title_omission_retains_actual_existing_text_and_explicit_null_removes() {
        let mut editor = context();
        editor["pages"][1]["text"] = json!("Existing title-page text");
        editor["pages"][1]["printOnly"] = json!(true);
        let args = json!({"cover":"Book cover","author":"Author","pages":[{"text":"Body","scene":"Illustration"}]});
        let get_plan = |args: &Value| match parse_tool_call("paginate", args).unwrap() {
            EditorToolCall::Plan(plan) => plan,
            _ => panic!("Expected pagination"),
        };
        let omitted = get_plan(&args);
        assert!(omitted["actions"][0].get("title").is_none());
        let resolve = |plan: Value, editor: &Value| {
            let mut turn = scope(editor);
            turn.can_paginate = true;
            resolve_sparse_plan(plan, &turn, &ImageEvidence::default())
                .unwrap()
                .actions
                .remove(0)
        };
        assert_eq!(
            resolve(omitted.clone(), &editor)["title"],
            "Existing title-page text"
        );
        editor["pages"][1]["text"] = json!("");
        assert_eq!(resolve(omitted.clone(), &editor)["title"], "");
        let mut explicit = args;
        explicit["title"] = Value::Null;
        assert_eq!(resolve(get_plan(&explicit), &editor)["title"], Value::Null);
        explicit["title"] = json!("");
        assert_eq!(resolve(get_plan(&explicit), &editor)["title"], "");
        explicit["title"] = json!("New title");
        assert_eq!(resolve(get_plan(&explicit), &editor)["title"], "New title");
        editor["pages"].as_array_mut().unwrap().remove(1);
        assert_eq!(resolve(omitted, &editor)["title"], Value::Null);
        explicit["title"] = json!("");
        assert_eq!(resolve(get_plan(&explicit), &editor)["title"], "");
    }

    #[test]
    fn pagination_permits_legacy_blank_title_but_not_ordinary_print_pages_or_art() {
        let mut state = ProjectState::default();
        state.visible_images = vec![
            "blank://story-cover".to_owned(),
            "blank://legacy-title".to_owned(),
            "blank://story-body".to_owned(),
        ];
        let mut editor = json!({"pages":[
            {"id":"cover","role":"cover","printOnly":false},
            {"id":"title","role":"title","printOnly":true},
            {"id":"body","role":"body","printOnly":false}
        ]});
        assert!(project_can_paginate(&state, &editor));
        state.print_settings.has_back_cover = true;
        assert!(!project_can_paginate(&state, &editor));
        state.print_settings.has_back_cover = false;
        editor["pages"][2]["printOnly"] = json!(true);
        assert!(!project_can_paginate(&state, &editor));
        editor["pages"][2]["printOnly"] = json!(false);
        state.visible_images[1] = "title.png".to_owned();
        assert!(!project_can_paginate(&state, &editor));
        state.visible_images[1] = "blank://empty-title".to_owned();
        assert!(!project_can_paginate(&state, &editor));
        editor["pages"][1]["printOnly"] = json!(false);
        assert!(!project_can_paginate(&state, &editor));
        state.visible_images[1] = "blank://legacy-title".to_owned();
        state.visible_images[2] = "blank://generic-body".to_owned();
        assert!(!project_can_paginate(&state, &editor));
    }

    #[test]
    fn title_context_matches_actual_tag_and_preserves_print_only_flag() {
        let mut state = ProjectState::default();
        state.visible_images = vec![
            "blank://story-cover".to_owned(),
            "blank://story-title".to_owned(),
            "blank://story-first".to_owned(),
        ];
        state.language_mut(Some("zh-CN")).unwrap().script =
            "[封面]\n书名\n[扉页]\n\n[1]\n正文".to_owned();
        state.page_settings.insert(
            "1".to_owned(),
            crate::project_model::PageSettings {
                print_only: true,
                ..Default::default()
            },
        );
        let mut editor = json!({"selectedPageId":"title","characters":[],"pages":[
            {"id":"cover","role":"cover","index":0,"number":null,"hasImage":false,"printOnly":false,"editable":true},
            {"id":"title","role":"title","index":1,"number":null,"hasImage":false,"printOnly":true,"editable":true},
            {"id":"first","role":"body","index":2,"number":1,"hasImage":false,"printOnly":false,"editable":true}
        ]});
        assert!(context_matches_project(&state, &editor, "zh-CN"));
        editor["pages"][1]["editable"] = json!(false);
        assert!(context_matches_project(&state, &editor, "zh-CN"));
        annotate_editor_page_facts(&state, &mut editor).unwrap();
        assert_eq!(editor["pages"][1]["editable"], true);
        editor["pages"][1]["role"] = json!("body");
        editor["pages"][1]["number"] = json!(1);
        assert!(!context_matches_project(&state, &editor, "zh-CN"));
    }

    #[test]
    fn real_print_only_back_cover_keeps_its_last_page_id_and_supports_all_tools() {
        let mut state = ProjectState::default();
        let mut ids = vec!["cover".to_owned(), "title".to_owned()];
        ids.extend((1..=22).map(|number| format!("page-{number}")));
        state.visible_images = ids.iter().map(|id| format!("blank://story-{id}")).collect();
        // Legacy generic blank: a real last page, even though it is not a
        // storyboard-planned placeholder accepted by repagination.
        state.visible_images[23] = "blank://legacy-back-cover".to_owned();
        state.storyboard = Some(crate::project_model::Storyboard {
            page_ids: ids.clone(),
            ..Default::default()
        });
        let mut script = "[封面]\n书名\n[扉页]\n\n".to_owned();
        for number in 1..=22 {
            script.push_str(&format!("[{number}]\n正文\n"));
        }
        state.language_mut(Some("zh-CN")).unwrap().script = script;
        state.print_settings.has_back_cover = true;
        state.page_settings.insert(
            "23".to_owned(),
            crate::project_model::PageSettings {
                print_only: true,
                ..Default::default()
            },
        );
        state.page_settings.insert(
            "0".to_owned(),
            crate::project_model::PageSettings {
                print_only: true,
                ..Default::default()
            },
        );
        let pages: Vec<_> = ids
            .iter()
            .enumerate()
            .map(|(index, id)| {
                json!({
                    "id":id,"index":index,
                    "role":if index==0 {"cover"} else if index==1 {"title"} else {"body"},
                    "number":if index>1 {json!(index-1)} else {Value::Null},
                    "hasImage":false,"printOnly":index==0 || index==23
                })
            })
            .collect();
        let mut editor = json!({"workspaceId":"book","lastModified":"revision-1","language":"zh-CN",
            "selectedPageId":"page-22","pages":pages,"characters":[]});
        assert!(context_matches_project(&state, &editor, "zh-CN")); // older context has no derived metadata
        editor["pages"][23]["editable"] = json!(false);
        editor["pages"][23]["isBackCover"] = json!(false);
        // The legacy derived permission was false. Actual page facts above
        // still match, so accept it and replace the outdated metadata.
        assert!(context_matches_project(&state, &editor, "zh-CN"));
        annotate_editor_page_facts(&state, &mut editor).unwrap();
        assert!(context_matches_project(&state, &editor, "zh-CN"));
        let compact = initial_editor_context(&editor, None);
        let last = &compact["pages"][23];
        assert_eq!(last["id"], "page-22");
        assert_eq!(last["role"], "body");
        assert_eq!(last["number"], 22);
        assert_eq!(last["printOnly"], true);
        assert_eq!(last["isBackCover"], true);
        assert_eq!(compact["pages"][22]["isBackCover"], false);
        let full = read_context(&editor, json!({"pageIds":["page-22"],"parts":["all"]}));
        assert_eq!(full["pages"][0]["isBackCover"], true);
        assert_eq!(full["pages"][0]["editable"], true);
        let get_plan = |name, args: Value| match parse_tool_call(name, &args).unwrap() {
            EditorToolCall::Plan(plan) => plan,
            _ => panic!("Expected plan"),
        };
        let pin = page("page-22");
        let mut turn = scope(&editor);
        turn.target = Some(&pin);
        let draw = get_plan(
            "generate_page",
            json!({"pageId":"page-22","scene":"A quiet closing illustration.","review":true}),
        );
        let result = resolve_sparse_plan(draw, &turn, &ImageEvidence::default()).unwrap();
        assert_eq!(result.resolution.target, Some(pin.clone()));
        assert!(result
            .actions
            .iter()
            .all(|action| action["pageId"] == "page-22"));
        let edit = get_plan(
            "edit_pages",
            json!({"edits":[{"pageId":"page-22","changes":{"text":"好梦","scene":"Starry sky","fontSize":28}}]}),
        );
        assert!(resolve_sparse_plan(edit, &turn, &ImageEvidence::default()).is_ok());
        assert!(resolve_sparse_plan(
            get_plan(
                "show_target",
                json!({"target":{"kind":"page","id":"page-22"}})
            ),
            &turn,
            &ImageEvidence::default()
        )
        .is_ok());
        let evidence = ImageEvidence::default();
        assert!(evidence
            .validate_read(&editor, &["page-22".to_owned()], true)
            .is_ok());
        assert!(evidence
            .validate_read(&editor, &["page-22".to_owned()], false)
            .is_err());
        let cover = get_plan("edit_cover", json!({"author":"New author"}));
        assert!(resolve_sparse_plan(cover, &scope(&editor), &evidence).is_ok()); // print-only front cover is editable too
        let question = get_plan(
            "ask_user",
            json!({"question":"选择页面？","options":[
                {"kind":"target","label":"封底","answer":"改封底","target":{"kind":"page","id":"page-22"}},
                {"kind":"target","label":"前页","answer":"改前页","target":{"kind":"page","id":"page-21"}}
            ]}),
        );
        assert!(resolve_sparse_plan(question, &scope(&editor), &evidence)
            .unwrap()
            .resolution
            .clarification
            .is_some());
        assert!(!project_can_paginate(&state, &editor));
        // Once it has committed artwork, the same ID is also inspectable and
        // can supply role crops or an explicitly chosen body-style reference.
        state.visible_images[23] = "back-cover.png".to_owned();
        editor["pages"][23]["hasImage"] = json!(true);
        assert!(context_matches_project(&state, &editor, "zh-CN"));
        let mut evidence = ImageEvidence::default();
        let ids = ["page-22".to_owned()];
        evidence.validate_read(&editor, &ids, false).unwrap();
        evidence.delivered(&ids, false);
        let extraction = get_plan(
            "extract_characters",
            json!({"pageId":"page-22","cards":[{
                "name":"Little star","description":"A small anthropomorphic star","box":{"left":10,"top":10,"right":500,"bottom":500}
            }]}),
        );
        let extracted = resolve_sparse_plan(extraction, &scope(&editor), &evidence)
            .unwrap()
            .character_extraction
            .unwrap();
        assert_eq!(extracted.crop_source, Some(CharacterCropSource::Artwork));
        assert!(resolve_sparse_plan(
            get_plan("save_style_references", json!({"pageIds":["page-22"]})),
            &scope(&editor),
            &evidence
        )
        .is_ok());
        state.print_settings.has_back_cover = false;
        annotate_editor_page_facts(&state, &mut editor).unwrap();
        assert_eq!(editor["pages"][23]["isBackCover"], false);
        assert!(resolve_sparse_plan(
            get_plan("generate_page", json!({"pageId":"page-22"})),
            &scope(&editor),
            &evidence
        )
        .is_ok());
    }

    #[test]
    fn context_ids_print_only_roles_and_language_are_checked_against_project_state() {
        let mut state = ProjectState::default();
        state.visible_images = vec!["cover.png".to_owned(), "blank://story-first".to_owned()];
        state.language_mut(Some("zh-CN")).unwrap().script = "[Cover]名称[1]正文".to_owned();
        let actual = json!({
            "selectedPageId":"first",
            "characters":[],
            "pages":[
                {"id":"legacy-1","role":"cover","index":0,"number":null,"hasImage":true,"printOnly":false},
                {"id":"first","role":"body","index":1,"number":1,"hasImage":false,"printOnly":false}
            ]
        });
        assert!(context_matches_project(&state, &actual, "zh-CN"));
        assert!(!context_matches_project(&state, &actual, "en"));
        let mut wrong = actual.clone();
        wrong["pages"][1]["id"] = json!("invented");
        assert!(!context_matches_project(&state, &wrong, "zh-CN"));
        wrong = actual.clone();
        wrong["pages"][0]["hasImage"] = json!(false);
        assert!(!context_matches_project(&state, &wrong, "zh-CN"));
        state.page_settings.insert(
            "1".to_owned(),
            crate::project_model::PageSettings {
                print_only: true,
                ..Default::default()
            },
        );
        assert!(!context_matches_project(&state, &actual, "zh-CN"));
    }
}
