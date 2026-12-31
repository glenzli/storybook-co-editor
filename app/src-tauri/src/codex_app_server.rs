use crate::chat_followups::{followup_input, ChatFollowups};
use crate::codex_binary::codex_candidates;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdout, Command};
use toml_edit::{InlineTable, Value as TomlValue};
use uuid::Uuid;

const MAX_MESSAGE_BYTES: u64 = 72 * 1024 * 1024;
const MAX_TEXT_MESSAGE_BYTES: u64 = 12 * 1024 * 1024;
const ISOLATION_ERROR: &str = "CODEX_ISOLATION_UNAVAILABLE";
const DISABLED_FEATURES: &[&str] = &[
    "apply_patch_freeform",
    "apps",
    "browser_use",
    "code_mode",
    "computer_use",
    "default_mode_request_user_input",
    "goals",
    "hooks",
    "memories",
    "mentions_v2",
    "multi_agent",
    "plugins",
    "remote_control",
    "remote_plugin",
    "search_tool",
    "shell_snapshot",
    "shell_tool",
    "skill_mcp_dependency_install",
    "skill_search",
    "tool_search",
    "undo",
    "view_image",
];

pub(crate) fn response_json_text(message: &str) -> &str {
    let trimmed = message.trim();
    trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .and_then(|value| value.strip_suffix("```"))
        .map(str::trim)
        .unwrap_or(trimmed)
}

pub(crate) struct CodexSession {
    child: Child,
    stdin: tokio::process::ChildStdin,
    stdout: BufReader<ChildStdout>,
    read_buffer: Vec<u8>,
    message_limit: u64,
    structured_visual_input: bool,
    next_dynamic_request_id: i64,
    last_dynamic_turn_id: Option<String>,
    dynamic_usage_baseline: Option<(String, ChatTokenUsage)>,
    pub(crate) user_agent: Option<String>,
}

const MAX_SAFE_TOKEN_COUNT: u64 = 9_007_199_254_740_991;

pub(crate) fn token_count(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .filter(|value| *value <= MAX_SAFE_TOKEN_COUNT)
}

/// Provider-reported chat usage. Input includes counted cache tokens and
/// output includes reasoning tokens; the cache and reasoning fields are details.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatTokenUsage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) cached_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) cache_write_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reasoning_output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) total_tokens: Option<u64>,
}

impl ChatTokenUsage {
    pub(crate) fn zero() -> Self {
        Self {
            input_tokens: Some(0),
            cached_input_tokens: Some(0),
            cache_write_input_tokens: Some(0),
            output_tokens: Some(0),
            reasoning_output_tokens: Some(0),
            total_tokens: Some(0),
        }
    }

    pub(crate) fn from_codex(value: &Value) -> Option<Self> {
        Self {
            input_tokens: token_count(&value["inputTokens"]),
            cached_input_tokens: token_count(&value["cachedInputTokens"]),
            cache_write_input_tokens: token_count(&value["cacheWriteInputTokens"]),
            output_tokens: token_count(&value["outputTokens"]),
            reasoning_output_tokens: token_count(&value["reasoningOutputTokens"]),
            total_tokens: token_count(&value["totalTokens"]),
        }
        .present()
    }

    pub(crate) fn present(self) -> Option<Self> {
        (self != Self::default()).then_some(self)
    }

    fn difference(self, baseline: Self) -> Option<Self> {
        fn delta(current: Option<u64>, previous: Option<u64>) -> Option<Option<u64>> {
            match (current, previous) {
                (Some(current), Some(previous)) => current.checked_sub(previous).map(Some),
                _ => Some(None),
            }
        }
        Some(Self {
            input_tokens: delta(self.input_tokens, baseline.input_tokens)?,
            cached_input_tokens: delta(self.cached_input_tokens, baseline.cached_input_tokens)?,
            cache_write_input_tokens: delta(
                self.cache_write_input_tokens,
                baseline.cache_write_input_tokens,
            )?,
            output_tokens: delta(self.output_tokens, baseline.output_tokens)?,
            reasoning_output_tokens: delta(
                self.reasoning_output_tokens,
                baseline.reasoning_output_tokens,
            )?,
            total_tokens: delta(self.total_tokens, baseline.total_tokens)?,
        })
    }

    fn remember_reported_fields(&mut self, snapshot: Self) {
        self.input_tokens = snapshot.input_tokens.or(self.input_tokens);
        self.cached_input_tokens = snapshot.cached_input_tokens.or(self.cached_input_tokens);
        self.cache_write_input_tokens = snapshot
            .cache_write_input_tokens
            .or(self.cache_write_input_tokens);
        self.output_tokens = snapshot.output_tokens.or(self.output_tokens);
        self.reasoning_output_tokens = snapshot
            .reasoning_output_tokens
            .or(self.reasoning_output_tokens);
        self.total_tokens = snapshot.total_tokens.or(self.total_tokens);
    }

    /// A logical editor turn may have multiple native prompts. A field is
    /// complete only if every physical prompt reported it.
    pub(crate) fn accumulate(&mut self, usage: Option<Self>) {
        fn sum(left: Option<u64>, right: Option<u64>) -> Option<u64> {
            left?
                .checked_add(right?)
                .filter(|total| *total <= MAX_SAFE_TOKEN_COUNT)
        }
        let usage = usage.unwrap_or_default();
        self.input_tokens = sum(self.input_tokens, usage.input_tokens);
        self.cached_input_tokens = sum(self.cached_input_tokens, usage.cached_input_tokens);
        self.cache_write_input_tokens = sum(
            self.cache_write_input_tokens,
            usage.cache_write_input_tokens,
        );
        self.output_tokens = sum(self.output_tokens, usage.output_tokens);
        self.reasoning_output_tokens =
            sum(self.reasoning_output_tokens, usage.reasoning_output_tokens);
        self.total_tokens = sum(self.total_tokens, usage.total_tokens);
    }
}

#[derive(Debug)]
pub(crate) struct DynamicTurnOutcome {
    pub(crate) text: Option<String>,
    pub(crate) usage: Option<ChatTokenUsage>,
}

struct CodexTurnUsage {
    baseline: Option<ChatTokenUsage>,
    latest: Option<ChatTokenUsage>,
    last_known: ChatTokenUsage,
    uncertain: bool,
}

impl CodexTurnUsage {
    fn new(baseline: Option<ChatTokenUsage>) -> Self {
        Self {
            baseline,
            latest: None,
            last_known: baseline.unwrap_or_default(),
            uncertain: false,
        }
    }

    fn observe(&mut self, snapshot: ChatTokenUsage) {
        // An omitted field does not erase its last known cumulative value.
        // The actual final snapshot still determines which fields can be shown.
        if snapshot.difference(self.last_known).is_none() {
            self.uncertain = true;
        }
        self.last_known.remember_reported_fields(snapshot);
        self.latest = Some(snapshot);
    }

    fn completed(self) -> (Option<ChatTokenUsage>, Option<ChatTokenUsage>) {
        // A decrease may be a reset, compaction or a stale out-of-order
        // cumulative event. Reestablish from the next clean completed turn
        // before attributing any further delta to a user request.
        if self.uncertain {
            return (None, None);
        }
        let usage = self
            .latest
            .zip(self.baseline)
            .and_then(|(latest, baseline)| latest.difference(baseline))
            .and_then(ChatTokenUsage::present);
        (usage, self.latest)
    }
}

impl CodexSession {
    pub(crate) async fn send(&mut self, message: Value) -> Result<(), String> {
        let mut encoded =
            serde_json::to_vec(&message).map_err(|_| "CODEX_PROTOCOL_ERROR".to_string())?;
        encoded.push(b'\n');
        self.stdin
            .write_all(&encoded)
            .await
            .map_err(|_| "CODEX_PROTOCOL_ERROR".to_string())?;
        self.stdin
            .flush()
            .await
            .map_err(|_| "CODEX_PROTOCOL_ERROR".to_string())
    }

    pub(crate) async fn next_message(&mut self) -> Result<Value, String> {
        let limit = notification_message_limit(self.message_limit, self.structured_visual_input);
        read_protocol_message(&mut self.stdout, limit, &mut self.read_buffer).await
    }

    pub(crate) async fn response(&mut self, id: i64) -> Result<Value, String> {
        loop {
            let message = self.next_message().await?;
            if message.get("id").and_then(Value::as_i64) != Some(id) {
                continue;
            }
            if message.get("error").is_some() {
                return Err("CODEX_REQUEST_FAILED".to_string());
            }
            return message
                .get("result")
                .cloned()
                .ok_or_else(|| "CODEX_PROTOCOL_ERROR".to_string());
        }
    }

    pub(crate) async fn initialize(&mut self) -> Result<(), String> {
        self.initialize_with_capabilities(false).await.map(|_| ())
    }

    async fn initialize_with_capabilities(&mut self, experimental: bool) -> Result<Value, String> {
        self.send(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "capabilities": {"experimentalApi": experimental},
                "clientInfo": {
                    "name": "storybook_co_editor",
                    "title": "Storybook Co-Editor",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        }))
        .await?;
        let response = if experimental {
            self.protected_response(1).await?
        } else {
            self.response(1).await?
        };
        self.user_agent = response["userAgent"]
            .as_str()
            .filter(|value| value.len() <= 512 && !value.chars().any(char::is_control))
            .map(str::to_owned);
        self.send(json!({
            "jsonrpc": "2.0",
            "method": "initialized"
        }))
        .await?;
        Ok(response)
    }

    pub(crate) async fn reject_server_request(&mut self, message: &Value) -> Result<(), String> {
        if let (Some(_), Some(id)) = (message.get("method"), message.get("id")) {
            self.send(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {"code": -32000, "message": "The storybook session does not grant tool permissions."}
            }))
            .await?;
            return Err("CODEX_TOOL_BLOCKED".to_string());
        }
        Ok(())
    }

    pub(crate) async fn protected_response(&mut self, id: i64) -> Result<Value, String> {
        loop {
            let message = self.next_message().await?;
            self.reject_server_request(&message).await?;
            if message.get("id").and_then(Value::as_i64) != Some(id) {
                continue;
            }
            return message
                .get("result")
                .cloned()
                .ok_or_else(|| "CODEX_REQUEST_FAILED".to_string());
        }
    }

    pub(crate) async fn call(
        &mut self,
        id: i64,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .await?;
        self.protected_response(id).await
    }

    pub(crate) async fn start_storyboard_turn(
        &mut self,
        thread_id: &str,
        model: &str,
        effort: Option<&str>,
        input: Vec<Value>,
        output_schema: Option<Value>,
    ) -> Result<(), String> {
        // App Server echoes inline images in userMessage item notifications.
        // Apply the existing visual limit to this input, even with image
        // generation disabled. The next text-only structured turn restores
        // the original per-session budget.
        self.structured_visual_input = input.iter().any(is_inline_image);
        let mut params = json!({"threadId": thread_id, "input": input, "model": model});
        if let Some(effort) = effort {
            params["effort"] = json!(effort);
        }
        if let Some(output_schema) = output_schema {
            params["outputSchema"] = output_schema;
        }
        self.send(json!({"jsonrpc": "2.0", "id": 5, "method": "turn/start", "params": params}))
            .await
    }

    pub(crate) async fn shutdown(&mut self) {
        let _ = self.child.kill().await;
    }
}

fn is_inline_image(item: &Value) -> bool {
    item["type"] == "image"
        && item["url"].as_str().is_some_and(|url| {
            url.split_once(";base64,").is_some_and(|(mime, payload)| {
                mime.starts_with("data:image/") && !payload.is_empty()
            })
        })
}

fn notification_message_limit(base: u64, structured_visual_input: bool) -> u64 {
    if structured_visual_input {
        MAX_MESSAGE_BYTES
    } else {
        base
    }
}

async fn read_protocol_message(
    reader: &mut (impl AsyncBufRead + Unpin),
    limit: u64,
    buffer: &mut Vec<u8>,
) -> Result<Value, String> {
    loop {
        // Steering can wake the turn while stdout is midway through a line.
        let remaining = (limit + 1).saturating_sub(buffer.len() as u64);
        (&mut *reader)
            .take(remaining)
            .read_until(b'\n', buffer)
            .await
            .map_err(|error| {
                log::warn!("Codex App Server message read failed ({:?})", error.kind());
                "CODEX_PROTOCOL_ERROR|READ_FAILED"
            })?;
        let line = std::mem::take(buffer);
        if line.is_empty() {
            return Err("CODEX_PROTOCOL_ERROR|UNEXPECTED_EOF".into());
        }
        if line.len() as u64 > limit {
            log::warn!("Codex App Server message exceeds the configured {limit}-byte limit");
            return Err("CODEX_PROTOCOL_ERROR|READ_LIMIT_EXCEEDED".into());
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        return serde_json::from_slice(&line).map_err(|error| {
            if !line.ends_with(b"\n") && error.is_eof() {
                "CODEX_PROTOCOL_ERROR|UNEXPECTED_EOF".into()
            } else {
                log::warn!(
                    "Codex App Server returned invalid JSON at line {}, column {}",
                    error.line(),
                    error.column()
                );
                "CODEX_PROTOCOL_ERROR|INVALID_JSON".into()
            }
        });
    }
}

const MAX_DYNAMIC_TOOL_CALLS: usize = 32;

pub(crate) struct RegisteredToolCall {
    pub(crate) name: String,
    pub(crate) arguments: Value,
}

pub(crate) trait RegisteredToolHandler: Send {
    fn call(
        &mut self,
        call: RegisteredToolCall,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<Value>, String>> + Send + '_>>;

    fn user_followup(&mut self) {}
}

pub(crate) fn tool_text(value: &Value) -> Value {
    json!({"type":"inputText","text":value.to_string()})
}

fn protocol_token(value: &str) -> bool {
    !value.is_empty() && value.len() <= 512 && !value.chars().any(char::is_control)
}

fn rpc_request_key(id: &Value) -> Option<String> {
    if let Some(number) = id.as_i64() {
        Some(format!("number:{number}"))
    } else {
        id.as_str()
            .filter(|id| protocol_token(id))
            .map(|id| format!("string:{id}"))
    }
}

fn tool_error_reason(error: &str) -> &str {
    let reason = error.rsplit('|').next().unwrap_or(error);
    if !reason.is_empty()
        && reason.len() <= 128
        && reason
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
    {
        reason
    } else {
        "EDITOR_TOOL_FAILED"
    }
}

fn tool_error_field(error: &str) -> Option<&str> {
    let mut parts = error.split('|');
    if parts.next()? != "STUDIO_TOOL_ARGUMENTS_INVALID" {
        return None;
    }
    let field = parts.next()?;
    if parts.next().is_none() || parts.next().is_some() {
        return None;
    }
    (field.starts_with('$')
        && field.len() <= 256
        && field.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'_' | b'-' | b'.' | b'[' | b']' | b'$' | b'<' | b'>')
        }))
    .then_some(field)
}

pub(crate) fn fatal_editor_error(error: &str) -> bool {
    matches!(
        error.split('|').next(),
        Some(
            "PROJECT_CHANGED"
                | "PROJECT_WORKSPACE_CHANGED"
                | "STALE_PROJECT_STATE"
                | "CODEX_REQUEST_CANCELLED"
        )
    )
}

/// The editor's transport-independent rejection receipt. Only constrained
/// reason codes and argument field paths are sent back to either model.
pub(crate) fn registered_tool_rejection(error: &str) -> Value {
    let mut receipt = json!({"status":"rejected","reason":tool_error_reason(error)});
    if let Some(field) = tool_error_field(error) {
        receipt["field"] = json!(field);
    }
    receipt
}

fn dynamic_tool_name_allowed(tool_names: &HashSet<String>, item: &Value, name_field: &str) -> bool {
    item[name_field]
        .as_str()
        .is_some_and(|name| tool_names.contains(name))
        && item.get("namespace").is_none_or(Value::is_null)
}

fn match_dynamic_turn(active: &mut Option<String>, id: &str) -> Result<(), String> {
    if !protocol_token(id) || active.as_deref().is_some_and(|active| active != id) {
        return Err("CODEX_PROTOCOL_ERROR".to_string());
    }
    if active.is_none() {
        *active = Some(id.to_owned());
    }
    Ok(())
}

struct PendingSteer {
    id: i64,
    message: String,
    text: Value,
    accepted: bool,
    landed: bool,
}

impl CodexSession {
    /// Start a tool-enabled conversation turn. The JSON-RPC request ID is
    /// monotonically allocated within this process; no outputSchema is sent.
    pub(crate) async fn run_dynamic_turn(
        &mut self,
        thread_id: &str,
        model: &str,
        effort: Option<&str>,
        input: Vec<Value>,
        tool_names: &HashSet<String>,
        handler: &mut impl RegisteredToolHandler,
        followups: Option<&ChatFollowups>,
    ) -> Result<DynamicTurnOutcome, String> {
        self.structured_visual_input = false;
        let request_id = self.dynamic_request_id()?;
        let mut params = json!({"threadId":thread_id,"model":model,"input":input});
        if let Some(effort) = effort {
            params["effort"] = json!(effort);
        }
        self.send(json!({"jsonrpc":"2.0","id":request_id,"method":"turn/start","params":params}))
            .await?;

        let mut active_turn = None;
        let mut acknowledged = false;
        let mut completed = false;
        let mut steer: Option<PendingSteer> = None;
        let mut steer_this_turn = true;
        let mut call_ids = HashMap::<String, String>::new();
        let mut request_ids = HashSet::new();
        let mut tool_items = HashMap::<String, String>::new();
        let mut final_text = None;
        let mut partial_text = None;
        let mut user_items = HashSet::new();
        let baseline = self
            .dynamic_usage_baseline
            .take()
            .filter(|(thread, _)| thread == thread_id)
            .map(|(_, usage)| usage);
        let mut usage = CodexTurnUsage::new(baseline);
        while !acknowledged || !completed || steer.as_ref().is_some_and(|request| !request.accepted)
        {
            let message = match (followups, active_turn.as_deref()) {
                (Some(inbox), Some(expected))
                    if acknowledged && !completed && steer_this_turn && steer.is_none() =>
                {
                    tokio::select! {
                        biased;
                        result = self.next_message() => result?,
                        followup = inbox.next() => {
                            let followup = followup?;
                            let id = self.dynamic_request_id()?;
                            let input = followup_input(std::slice::from_ref(&followup));
                            steer = Some(PendingSteer { id, message: followup, text: input["text"].clone(), accepted: false, landed: false });
                            self.send(json!({"jsonrpc":"2.0", "id":id, "method":"turn/steer",
                                "params":{"threadId":thread_id, "expectedTurnId":expected, "input":[input]}})).await?;
                            continue;
                        }
                    }
                }
                _ => self.next_message().await?,
            };
            let method = message["method"].as_str();
            if let (Some(method), Some(id)) = (method, message.get("id")) {
                if method != "item/tool/call" {
                    self.reject_server_request(&message).await?;
                    return Err("CODEX_TOOL_BLOCKED".to_string());
                }
                let params = &message["params"];
                let call_id = params["callId"].as_str().filter(|id| protocol_token(id));
                let tool_name = params["tool"].as_str();
                let request_key = rpc_request_key(id);
                let valid = !completed
                    && params["threadId"].as_str() == Some(thread_id)
                    && active_turn.as_deref().is_some()
                    && params["turnId"].as_str() == active_turn.as_deref()
                    && dynamic_tool_name_allowed(tool_names, params, "tool")
                    && params.get("arguments").is_some()
                    && call_id.is_some_and(|id| !call_ids.contains_key(id))
                    && request_key
                        .as_ref()
                        .is_some_and(|key| !request_ids.contains(key))
                    && call_ids.len() < MAX_DYNAMIC_TOOL_CALLS;
                if !valid {
                    self.reject_server_request(&message).await?;
                    return Err("CODEX_TOOL_BLOCKED".to_string());
                }
                let call_id = call_id.unwrap_or_default().to_owned();
                let name = tool_name.unwrap_or_default().to_owned();
                if tool_items
                    .get(&call_id)
                    .is_some_and(|registered| registered != &name)
                {
                    self.reject_server_request(&message).await?;
                }
                call_ids.insert(call_id, name.clone());
                request_ids.insert(request_key.unwrap_or_default());
                let response = handler
                    .call(RegisteredToolCall {
                        name,
                        arguments: params["arguments"].clone(),
                    })
                    .await;
                let fatal = response
                    .as_ref()
                    .err()
                    .filter(|error| fatal_editor_error(error))
                    .cloned();
                let result = match response {
                    Ok(content_items) => json!({"success":true,"contentItems":content_items}),
                    Err(error) => {
                        json!({"success":false,"contentItems":[tool_text(&registered_tool_rejection(&error))]})
                    }
                };
                self.send(json!({"jsonrpc":"2.0","id":id,"result":result}))
                    .await?;
                if let Some(error) = fatal {
                    return Err(error);
                }
                continue;
            }

            if steer
                .as_ref()
                .is_some_and(|request| message["id"].as_i64() == Some(request.id))
            {
                let request = steer.as_mut().ok_or("CODEX_PROTOCOL_ERROR")?;
                if message.get("error").is_some() && !request.landed {
                    followups
                        .ok_or("CODEX_PROTOCOL_ERROR")?
                        .put_back(std::mem::take(&mut request.message))?;
                    steer_this_turn = false;
                    steer = None;
                } else if message.pointer("/result/turnId").and_then(Value::as_str)
                    == active_turn.as_deref()
                {
                    request.accepted = true;
                    if request.landed {
                        steer = None;
                    }
                } else {
                    return Err("CODEX_PROTOCOL_ERROR".into());
                }
                continue;
            }

            if message["id"].as_i64() == Some(request_id) {
                if acknowledged || message.get("error").is_some() {
                    return Err("CODEX_REQUEST_FAILED".to_string());
                }
                let id = message
                    .pointer("/result/turn/id")
                    .and_then(Value::as_str)
                    .ok_or("CODEX_PROTOCOL_ERROR")?;
                match_dynamic_turn(&mut active_turn, id)?;
                acknowledged = true;
                continue;
            }
            if message.pointer("/params/threadId").and_then(Value::as_str) != Some(thread_id) {
                continue;
            }
            match method {
                Some("turn/started" | "turn/completed") => {
                    let id = message
                        .pointer("/params/turn/id")
                        .and_then(Value::as_str)
                        .ok_or("CODEX_PROTOCOL_ERROR")?;
                    if self.last_dynamic_turn_id.as_deref() == Some(id) {
                        continue;
                    }
                    match_dynamic_turn(&mut active_turn, id)?;
                    if method == Some("turn/completed") {
                        if message
                            .pointer("/params/turn/status")
                            .and_then(Value::as_str)
                            != Some("completed")
                        {
                            return Err("CODEX_REQUEST_FAILED".to_string());
                        }
                        #[cfg(test)]
                        if std::env::var_os("STORYBOOK_TEST_CODEX_USAGE_TRACE").is_some() {
                            eprintln!("synthetic Codex turn/completed");
                        }
                        completed = true;
                    }
                }
                Some("thread/tokenUsage/updated") => {
                    // Only the cumulative total belonging to this exact native
                    // thread and acknowledged physical turn can affect usage.
                    if active_turn.as_deref().is_some_and(|active| {
                        message.pointer("/params/turnId").and_then(Value::as_str) == Some(active)
                    }) {
                        if let Some(total) = message
                            .pointer("/params/tokenUsage/total")
                            .and_then(ChatTokenUsage::from_codex)
                        {
                            #[cfg(test)]
                            if std::env::var_os("STORYBOOK_TEST_CODEX_USAGE_TRACE").is_some() {
                                eprintln!(
                                    "synthetic Codex current-turn cumulative usage: {total:?}"
                                );
                            }
                            usage.observe(total);
                        }
                    }
                }
                Some("thread/compacted") if active_turn.is_some() => {
                    usage.uncertain = true;
                    usage.latest = None;
                }
                Some("item/started" | "item/completed") => {
                    let id = message
                        .pointer("/params/turnId")
                        .and_then(Value::as_str)
                        .ok_or("CODEX_PROTOCOL_ERROR")?;
                    if self.last_dynamic_turn_id.as_deref() == Some(id) {
                        continue;
                    }
                    match_dynamic_turn(&mut active_turn, id)?;
                    let item = message
                        .pointer("/params/item")
                        .ok_or("CODEX_PROTOCOL_ERROR")?;
                    match item["type"].as_str() {
                        Some("userMessage") => {
                            if let Some(request) = steer.as_mut().filter(|request| !request.landed)
                            {
                                if item["id"]
                                    .as_str()
                                    .is_some_and(|id| user_items.insert(id.to_owned()))
                                    && item["content"].as_array().is_some_and(|items| {
                                        items.iter().any(|content| {
                                            content["type"] == "text"
                                                && content["text"] == request.text
                                        })
                                    })
                                {
                                    request.landed = true;
                                    handler.user_followup();
                                    final_text = None;
                                    partial_text = None;
                                    if request.accepted {
                                        steer = None;
                                    }
                                }
                            }
                        }
                        Some("reasoning" | "plan") => (),
                        Some("contextCompaction") => {
                            usage.uncertain = true;
                            usage.latest = None;
                        }
                        Some("agentMessage") => {
                            if method == Some("item/completed") {
                                let text = item["text"].as_str().ok_or("CODEX_PROTOCOL_ERROR")?;
                                match item["phase"].as_str() {
                                    Some("commentary") => (),
                                    Some("partial_answer") => partial_text = Some(text.to_owned()),
                                    Some("final_answer") | None => {
                                        final_text = Some(text.to_owned())
                                    }
                                    _ => return Err("CODEX_PROTOCOL_ERROR".to_string()),
                                }
                            }
                        }
                        Some("dynamicToolCall") => {
                            let item_id = item["id"]
                                .as_str()
                                .filter(|id| protocol_token(id))
                                .ok_or("CODEX_PROTOCOL_ERROR")?;
                            if !dynamic_tool_name_allowed(tool_names, item, "tool") {
                                return Err("CODEX_TOOL_BLOCKED".to_string());
                            }
                            let name = item["tool"].as_str().ok_or("CODEX_PROTOCOL_ERROR")?;
                            if tool_items.get(item_id).is_some_and(|tool| tool != name)
                                || call_ids.get(item_id).is_some_and(|tool| tool != name)
                            {
                                return Err("CODEX_TOOL_BLOCKED".to_string());
                            }
                            tool_items.insert(item_id.to_owned(), name.to_owned());
                        }
                        Some("functionCallOutput") => {
                            if !dynamic_tool_name_allowed(tool_names, item, "name")
                                || !item["name"]
                                    .as_str()
                                    .is_some_and(|name| call_ids.values().any(|tool| tool == name))
                            {
                                return Err("CODEX_TOOL_BLOCKED".to_string());
                            }
                        }
                        _ => return Err("CODEX_TOOL_BLOCKED".to_string()),
                    }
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
        let (turn_usage, next_baseline) = usage.completed();
        self.dynamic_usage_baseline = next_baseline.map(|total| (thread_id.to_owned(), total));
        if let Some(request) = steer {
            // An acknowledged steer can still arrive at the completion boundary
            // without a user message being inserted into this turn.
            followups
                .ok_or("CODEX_PROTOCOL_ERROR")?
                .put_back(request.message)?;
        }
        self.last_dynamic_turn_id = active_turn;
        Ok(DynamicTurnOutcome {
            text: final_text.or(partial_text),
            usage: turn_usage,
        })
    }

    fn dynamic_request_id(&mut self) -> Result<i64, String> {
        let id = self.next_dynamic_request_id;
        self.next_dynamic_request_id = id.checked_add(1).ok_or("CODEX_PROTOCOL_ERROR")?;
        Ok(id)
    }
}

async fn available_codex_binaries() -> Result<Vec<PathBuf>, String> {
    tokio::task::spawn_blocking(codex_candidates)
        .await
        .map_err(|_| "CODEX_START_FAILED".to_string())
}

pub(crate) async fn spawn_codex(work_dir: &Path) -> Result<CodexSession, String> {
    let binaries = available_codex_binaries().await?;
    spawn_configured_codex(&binaries, work_dir, &[], MAX_MESSAGE_BYTES, None)
}

fn spawn_configured_codex(
    binaries: &[PathBuf],
    work_dir: &Path,
    config: &[String],
    message_limit: u64,
    instruction_profile: Option<&str>,
) -> Result<CodexSession, String> {
    for binary in binaries {
        let command = app_server_command_with_profile(binary, config, instruction_profile);
        if let Ok(session) = spawn_session(command, work_dir, message_limit) {
            return Ok(session);
        }
    }
    Err("CODEX_NOT_FOUND".to_string())
}

#[cfg(test)]
fn app_server_command(binary: &Path, config: &[String]) -> Command {
    app_server_command_with_profile(binary, config, None)
}

fn app_server_command_with_profile(
    binary: &Path,
    config: &[String],
    instruction_profile: Option<&str>,
) -> Command {
    let mut command = if let Some(profile) = instruction_profile {
        let mut sandbox = Command::new("/usr/bin/sandbox-exec");
        sandbox.arg("-p").arg(profile).arg(binary);
        sandbox
    } else {
        Command::new(binary)
    };
    command.arg("app-server");
    for override_value in config {
        command.arg("-c").arg(override_value);
    }
    command
}

#[cfg(target_os = "macos")]
fn codex_home_for_instruction_mask() -> Result<PathBuf, String> {
    let home = std::env::var_os("CODEX_HOME")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|home| home.join(".codex")))
        .filter(|home| home.is_absolute())
        .ok_or(ISOLATION_ERROR)?;
    Ok(home.canonicalize().unwrap_or(home))
}

#[cfg(target_os = "macos")]
fn macos_global_instruction_profile(home: &Path) -> Result<String, String> {
    // App Server handles sign-in against its usual home. The project instruction
    // byte limit does not apply to these two process-global instruction files.
    let mut paths = Vec::new();
    for name in ["AGENTS.override.md", "AGENTS.md"] {
        let path = home.join(name);
        if let Ok(resolved) = path.canonicalize() {
            if resolved != path {
                paths.push(resolved);
            }
        }
        paths.push(path);
    }
    let mut profile = String::from("(version 1)(allow default)(deny file-read-data");
    for path in paths {
        let path = path.to_str().ok_or(ISOLATION_ERROR)?;
        if path.chars().any(char::is_control) {
            return Err(ISOLATION_ERROR.to_string());
        }
        let literal = serde_json::to_string(path).map_err(|_| ISOLATION_ERROR)?;
        profile.push_str(&format!(" (literal {literal})"));
    }
    profile.push(')');
    Ok(profile)
}

pub(crate) fn spawn_session(
    mut command: Command,
    work_dir: &Path,
    message_limit: u64,
) -> Result<CodexSession, String> {
    let mut child = command
        .current_dir(work_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "CODEX_START_FAILED")?;
    let stdin = child.stdin.take().ok_or("CODEX_PROTOCOL_ERROR")?;
    let stdout = child.stdout.take().ok_or("CODEX_PROTOCOL_ERROR")?;
    Ok(CodexSession {
        child,
        stdin,
        stdout: BufReader::new(stdout),
        read_buffer: Vec::new(),
        message_limit,
        structured_visual_input: false,
        next_dynamic_request_id: 100,
        last_dynamic_turn_id: None,
        dynamic_usage_baseline: None,
        user_agent: None,
    })
}

pub(crate) fn validate_model_choice(model: &str, effort: Option<&str>) -> Result<(), String> {
    if model.trim().is_empty()
        || model.len() > 200
        || model.chars().any(char::is_control)
        || effort.is_some_and(|value| {
            value.is_empty()
                || value.len() > 32
                || !value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        })
    {
        return Err("CODEX_MODEL_INVALID".to_string());
    }
    Ok(())
}

fn scoped_config(profile: &str, image_generation: bool) -> Vec<String> {
    let mut config = vec![
        "approval_policy=\"never\"".to_string(),
        "sandbox_mode=\"read-only\"".to_string(),
        "web_search=\"disabled\"".to_string(),
        "notify=[]".to_string(),
        "project_doc_max_bytes=0".to_string(),
        "plugins._default.enabled=false".to_string(),
        "features.skip_host_skill_discovery=true".to_string(),
        format!("features.image_generation={image_generation}"),
        format!("permissions={{{profile}={{filesystem={{\":minimal\"=\"read\"}},network={{enabled=false}}}}}}"),
    ];
    config.extend(
        DISABLED_FEATURES
            .iter()
            .map(|feature| format!("features.{feature}=false")),
    );
    config
}

fn disabled_mcp_override(active: &[String]) -> String {
    let mut servers = InlineTable::new();
    let mut disabled = InlineTable::new();
    disabled.insert("enabled", TomlValue::from(false));
    for name in active {
        servers.insert(name, TomlValue::InlineTable(disabled.clone()));
    }
    format!("mcp_servers={servers}")
}

fn active_mcp_servers(config: &Value) -> Result<Vec<String>, String> {
    match config.get("mcp_servers") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Object(servers)) => Ok(servers
            .iter()
            .filter(|(_, server)| server.get("enabled").and_then(Value::as_bool) != Some(false))
            .map(|(name, _)| name.clone())
            .collect()),
        _ => Err(ISOLATION_ERROR.to_string()),
    }
}

fn validate_scoped_config(
    config: &Value,
    profile: &str,
    image_generation: bool,
) -> Result<(), String> {
    let features = config.get("features").ok_or(ISOLATION_ERROR)?;
    let profile_config = config
        .get("permissions")
        .and_then(|profiles| profiles.get(profile));
    let filesystem = profile_config
        .and_then(|settings| settings.get("filesystem"))
        .and_then(Value::as_object)
        .ok_or(ISOLATION_ERROR)?;
    let no_additional_grants = filesystem.iter().all(|(path, grant)| {
        path == ":minimal" && grant.as_str() == Some("read")
            || path == "glob_scan_max_depth" && grant.is_null()
    });
    if config.get("approval_policy").and_then(Value::as_str) != Some("never")
        || config.get("sandbox_mode").and_then(Value::as_str) != Some("read-only")
        || config.get("web_search").and_then(Value::as_str) != Some("disabled")
        || config.get("project_doc_max_bytes").and_then(Value::as_u64) != Some(0)
        || config
            .pointer("/plugins/_default/enabled")
            .and_then(Value::as_bool)
            != Some(false)
        || profile_config
            .and_then(|value| value.get("extends"))
            .is_some_and(|value| !value.is_null())
        || profile_config
            .and_then(|value| value.pointer("/network/enabled"))
            .and_then(Value::as_bool)
            != Some(false)
        || filesystem.get(":minimal").and_then(Value::as_str) != Some("read")
        || !no_additional_grants
        || features
            .get("skip_host_skill_discovery")
            .and_then(Value::as_bool)
            != Some(true)
        || features.get("image_generation").and_then(Value::as_bool) != Some(image_generation)
        || DISABLED_FEATURES
            .iter()
            .any(|feature| features.get(feature).and_then(Value::as_bool) != Some(false))
    {
        return Err(ISOLATION_ERROR.to_string());
    }
    Ok(())
}

async fn scoped_candidate(
    work_dir: &Path,
    config: &[String],
    image_generation: bool,
    launch: &impl Fn(&[String], u64) -> Result<CodexSession, String>,
) -> Result<(CodexSession, Value, Option<PathBuf>), String> {
    let limit = if image_generation {
        MAX_MESSAGE_BYTES
    } else {
        MAX_TEXT_MESSAGE_BYTES
    };
    let mut session = launch(config, limit)?;
    let initialized = session.initialize_with_capabilities(true).await?;
    let codex_home = initialized
        .get("codexHome")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute());
    let read = session
        .call(
            2,
            "config/read",
            json!({"cwd": work_dir, "includeLayers": false}),
        )
        .await
        .map_err(|_| ISOLATION_ERROR)?;
    let effective = read.get("config").cloned().ok_or(ISOLATION_ERROR)?;
    Ok((session, effective, codex_home))
}

pub(crate) struct StoryboardCodex {
    pub(crate) session: CodexSession,
    pub(crate) codex_home: Option<PathBuf>,
    pub(crate) reported_model: Option<String>,
    profile: String,
}

pub(crate) async fn open_storyboard_codex(
    work_dir: &Path,
    image_generation: bool,
) -> Result<StoryboardCodex, String> {
    let binaries = available_codex_binaries().await?;
    #[cfg(target_os = "macos")]
    let expected_home = codex_home_for_instruction_mask()?;
    #[cfg(target_os = "macos")]
    let instruction_profile = Some(macos_global_instruction_profile(&expected_home)?);
    #[cfg(not(target_os = "macos"))]
    let instruction_profile: Option<String> = None;
    let mut codex = prepare_storyboard_codex(work_dir, image_generation, |config, limit| {
        spawn_configured_codex(
            &binaries,
            work_dir,
            config,
            limit,
            instruction_profile.as_deref(),
        )
    })
    .await?;
    #[cfg(target_os = "macos")]
    if !codex.codex_home.as_ref().is_some_and(|home| {
        home == &expected_home || home.canonicalize().ok().as_ref() == Some(&expected_home)
    }) {
        return Err(ISOLATION_ERROR.to_string());
    }
    codex.check_account().await?;
    Ok(codex)
}

async fn prepare_storyboard_codex(
    work_dir: &Path,
    image_generation: bool,
    launch: impl Fn(&[String], u64) -> Result<CodexSession, String>,
) -> Result<StoryboardCodex, String> {
    // Codex owns the account and its credential store. These overrides apply only to this process.
    let profile = format!("storybook_read_{}", Uuid::new_v4().simple());
    let mut config = scoped_config(&profile, image_generation);
    let (mut session, mut effective, mut codex_home) =
        scoped_candidate(work_dir, &config, image_generation, &launch).await?;
    validate_scoped_config(&effective, &profile, image_generation)?;
    let active = active_mcp_servers(&effective)?;
    if !active.is_empty() {
        // Empty tables merge into the normal config. Disable each effective entry explicitly.
        if active.len() > 256
            || active
                .iter()
                .any(|name| name.len() > 200 || name.chars().any(char::is_control))
        {
            return Err(ISOLATION_ERROR.to_string());
        }
        session.shutdown().await;
        config.push(disabled_mcp_override(&active));
        (session, effective, codex_home) =
            scoped_candidate(work_dir, &config, image_generation, &launch).await?;
        validate_scoped_config(&effective, &profile, image_generation)?;
        if !active_mcp_servers(&effective)?.is_empty() {
            return Err(ISOLATION_ERROR.to_string());
        }
    }
    Ok(StoryboardCodex {
        session,
        profile,
        codex_home,
        reported_model: None,
    })
}

impl StoryboardCodex {
    async fn check_account(&mut self) -> Result<(), String> {
        let account = self
            .session
            .call(3, "account/read", json!({"refreshToken": false}))
            .await?;
        if account.get("requiresOpenaiAuth").and_then(Value::as_bool) == Some(true)
            && account.get("account").is_none_or(Value::is_null)
        {
            return Err("CODEX_LOGIN_REQUIRED".to_string());
        }
        Ok(())
    }

    pub(crate) async fn start_thread(
        &mut self,
        work_dir: &Path,
        model: &str,
        instructions: &str,
    ) -> Result<String, String> {
        self.start_thread_with_tools(work_dir, model, instructions, Vec::new())
            .await
    }

    pub(crate) async fn start_thread_with_tools(
        &mut self,
        work_dir: &Path,
        model: &str,
        instructions: &str,
        dynamic_tools: Vec<Value>,
    ) -> Result<String, String> {
        let dynamic = !dynamic_tools.is_empty();
        self.session.structured_visual_input = false;
        if dynamic {
            // Dynamic image read results also appear in item notifications.
            self.session.message_limit = MAX_MESSAGE_BYTES;
        }
        let response = self
            .session
            .call(
                4,
                "thread/start",
                json!({
                    "cwd": work_dir,
                    "ephemeral": true,
                    "permissions": self.profile,
                    "approvalPolicy": "never",
                    "model": model,
                    "dynamicTools": dynamic_tools,
                    "environments": [],
                    "runtimeWorkspaceRoots": [],
                    "personality": "none",
                    "baseInstructions": instructions
                }),
            )
            .await?;
        let cwd_matches = response
            .get("cwd")
            .and_then(Value::as_str)
            .map(Path::new)
            .is_some_and(|cwd| {
                cwd == work_dir || cwd.canonicalize().is_ok_and(|path| path == work_dir)
            });
        if response.get("approvalPolicy").and_then(Value::as_str) != Some("never")
            || response
                .pointer("/activePermissionProfile/id")
                .and_then(Value::as_str)
                != Some(self.profile.as_str())
            || response.pointer("/sandbox/type").and_then(Value::as_str) != Some("readOnly")
            || response
                .pointer("/sandbox/networkAccess")
                .and_then(Value::as_bool)
                != Some(false)
            || response
                .pointer("/thread/ephemeral")
                .and_then(Value::as_bool)
                != Some(true)
            || !cwd_matches
            || !response
                .get("instructionSources")
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty)
        {
            return Err(ISOLATION_ERROR.to_string());
        }
        let thread_id = response
            .pointer("/thread/id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && id.len() <= 128)
            .ok_or("CODEX_PROTOCOL_ERROR")?;
        self.reported_model = response["model"].as_str().map(str::to_owned);
        if dynamic {
            self.session.dynamic_usage_baseline =
                Some((thread_id.to_owned(), ChatTokenUsage::zero()));
            self.session.last_dynamic_turn_id = None;
        }
        Ok(thread_id.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storyboard_jobs::TaskDirectory;
    use std::fs;
    use std::io::Cursor;

    #[tokio::test]
    async fn structured_visual_notification_over_text_cap_is_readable() {
        let payload = "A".repeat((MAX_TEXT_MESSAGE_BYTES + 1024) as usize);
        let input = [json!({"type":"image","url":format!("data:image/png;base64,{payload}")})];
        assert!(input.iter().any(is_inline_image));
        let visual_limit =
            notification_message_limit(MAX_TEXT_MESSAGE_BYTES, input.iter().any(is_inline_image));
        assert_eq!(visual_limit, MAX_MESSAGE_BYTES);

        let event = json!({"method":"item/started","params":{"threadId":"visual-fixture",
            "item":{"type":"userMessage","content":input}}});
        let mut encoded = serde_json::to_vec(&event).unwrap();
        encoded.push(b'\n');
        assert!(encoded.len() as u64 > MAX_TEXT_MESSAGE_BYTES);
        let prior_error = read_protocol_message(
            &mut Cursor::new(&encoded),
            MAX_TEXT_MESSAGE_BYTES,
            &mut Vec::new(),
        )
        .await
        .unwrap_err();
        assert_eq!(prior_error, "CODEX_PROTOCOL_ERROR|READ_LIMIT_EXCEEDED");
        let actual =
            read_protocol_message(&mut Cursor::new(&encoded), visual_limit, &mut Vec::new())
                .await
                .unwrap();
        assert_eq!(actual["params"]["item"]["type"], "userMessage");
        let url = actual["params"]["item"]["content"][0]["url"]
            .as_str()
            .unwrap();
        assert_eq!(url.len(), "data:image/png;base64,".len() + payload.len());

        let other_inputs = [
            json!({"type":"text","text":"data:image/png;base64,A"}),
            json!({"type":"image","url":"https://example.invalid/image.png"}),
            json!({"type":"localImage","path":"illustration.png"}),
        ];
        assert_eq!(
            notification_message_limit(
                MAX_TEXT_MESSAGE_BYTES,
                other_inputs.iter().any(is_inline_image)
            ),
            MAX_TEXT_MESSAGE_BYTES
        );
    }

    #[tokio::test]
    async fn protocol_reads_distinguish_visual_cap_eof_and_invalid_json() {
        let mut oversized = BufReader::new(tokio::io::repeat(b'A'));
        let error = read_protocol_message(&mut oversized, MAX_MESSAGE_BYTES, &mut Vec::new())
            .await
            .unwrap_err();
        assert_eq!(error, "CODEX_PROTOCOL_ERROR|READ_LIMIT_EXCEEDED");
        for (line, expected) in [
            (&b""[..], "CODEX_PROTOCOL_ERROR|UNEXPECTED_EOF"),
            (&b"{\"id\":"[..], "CODEX_PROTOCOL_ERROR|UNEXPECTED_EOF"),
            (&b"{\"id\":\n"[..], "CODEX_PROTOCOL_ERROR|INVALID_JSON"),
        ] {
            let error = read_protocol_message(
                &mut Cursor::new(line),
                MAX_TEXT_MESSAGE_BYTES,
                &mut Vec::new(),
            )
            .await
            .unwrap_err();
            assert_eq!(error, expected);
        }
    }

    #[tokio::test]
    async fn live_steering_survives_partial_stdout_and_requeues_a_late_message() {
        const FIXTURE: &str = r#"
import json,sys
mode=sys.argv[1]
def send(**value): print(json.dumps(value),flush=True)
def item(method,**value): send(method=method,params={'threadId':'fixture','turnId':'active','item':value})
start=json.loads(sys.stdin.readline())
assert start['method']=='turn/start'
send(id=start['id'],result={'turn':{'id':'active'}})
sys.stdout.write('{"method":"item/completed",'); sys.stdout.flush()
steer=json.loads(sys.stdin.readline())
assert steer['method']=='turn/steer' and steer['params']['expectedTurnId']=='active'
assert steer['params']['threadId']=='fixture'
input=steer['params']['input']
assert json.loads(input[0]['text'])['additionalUserInstructions']==['Add rain.']
print('"params":{"threadId":"fixture","turnId":"active","item":{"id":"old","type":"agentMessage","text":"Earlier."}}}',flush=True)
if mode=='landed':
 item('item/started',id='steered',type='userMessage',content=input)
 send(id=steer['id'],result={'turnId':'active'})
 item('item/completed',id='steered',type='userMessage',content=input)
 item('item/completed',id='answer',type='agentMessage',text='Added rain.')
elif mode=='rejected':
 send(id=steer['id'],error={'code':-32601,'message':'Unsupported method'})
send(method='turn/completed',params={'threadId':'fixture','turn':{'id':'active','status':'completed'}})
if mode=='late': send(id=steer['id'],result={'turnId':'active'})
"#;
        #[derive(Default)]
        struct Handler(u32);
        impl RegisteredToolHandler for Handler {
            fn call(
                &mut self,
                _: RegisteredToolCall,
            ) -> Pin<Box<dyn Future<Output = Result<Vec<Value>, String>> + Send + '_>> {
                Box::pin(async { panic!("no tool calls expected") })
            }
            fn user_followup(&mut self) {
                self.0 += 1;
            }
        }

        let directory = TaskDirectory::create().unwrap();
        for mode in ["landed", "rejected", "late"] {
            let mut command = Command::new("python3");
            command.args(["-u", "-c", FIXTURE, mode]);
            let mut session =
                spawn_session(command, directory.path(), MAX_TEXT_MESSAGE_BYTES).unwrap();
            let followups = ChatFollowups::new(256, true);
            followups.append("Add rain.".into()).unwrap();
            let mut handler = Handler::default();
            let outcome = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                session.run_dynamic_turn(
                    "fixture",
                    "fixture-model",
                    None,
                    vec![json!({"type":"text","text":"Draw the street."})],
                    &HashSet::new(),
                    &mut handler,
                    Some(&followups),
                ),
            )
            .await
            .unwrap()
            .unwrap();
            if mode == "landed" {
                assert_eq!(handler.0, 1);
                assert_eq!(outcome.text.as_deref(), Some("Added rain."));
                assert!(followups.take_pending(true).unwrap().is_empty());
            } else {
                assert_eq!(handler.0, 0);
                assert_eq!(followups.take_pending(true).unwrap(), ["Add rain."]);
            }
        }
    }

    fn usage_snapshot(input: u64, cached: u64, output: u64, thought: u64) -> ChatTokenUsage {
        ChatTokenUsage {
            input_tokens: Some(input),
            cached_input_tokens: Some(cached),
            cache_write_input_tokens: None,
            output_tokens: Some(output),
            reasoning_output_tokens: Some(thought),
            total_tokens: Some(input + output),
        }
    }

    #[test]
    fn cumulative_usage_delta_uses_final_snapshot_and_discards_unknown_or_reset_turns() {
        let baseline = usage_snapshot(100, 20, 30, 10);
        let final_snapshot = usage_snapshot(180, 50, 60, 20);
        let mut turn = CodexTurnUsage::new(Some(baseline));
        turn.observe(usage_snapshot(120, 30, 40, 11));
        turn.observe(final_snapshot);
        turn.observe(final_snapshot);
        let (delta, next) = turn.completed();
        assert_eq!(delta, Some(usage_snapshot(80, 30, 30, 10)));
        assert_eq!(next, Some(final_snapshot));

        let mut reset = CodexTurnUsage::new(Some(final_snapshot));
        reset.observe(usage_snapshot(4, 0, 1, 0));
        reset.observe(usage_snapshot(15, 1, 5, 1));
        let (delta, next) = reset.completed();
        assert!(delta.is_none());
        assert!(next.is_none());
        assert_eq!(CodexTurnUsage::new(next).completed(), (None, None));
        let mut after_missing = CodexTurnUsage::new(None);
        after_missing.observe(final_snapshot);
        assert_eq!(after_missing.completed(), (None, Some(final_snapshot)));
        let mut recovered = CodexTurnUsage::new(Some(final_snapshot));
        recovered.observe(usage_snapshot(200, 55, 70, 25));
        assert_eq!(recovered.completed().0, Some(usage_snapshot(20, 5, 10, 5)));

        let mut compacted = CodexTurnUsage::new(Some(baseline));
        compacted.uncertain = true;
        compacted.observe(final_snapshot);
        assert_eq!(compacted.completed(), (None, None));

        let mut omitted = CodexTurnUsage::new(Some(baseline));
        omitted.observe(usage_snapshot(150, 40, 50, 15));
        omitted.observe(ChatTokenUsage {
            output_tokens: Some(55),
            ..Default::default()
        });
        omitted.observe(usage_snapshot(140, 45, 60, 20));
        assert_eq!(omitted.completed(), (None, None));
        let mut clean = CodexTurnUsage::new(Some(baseline));
        clean.observe(usage_snapshot(150, 40, 50, 15));
        clean.observe(ChatTokenUsage {
            output_tokens: Some(55),
            ..Default::default()
        });
        clean.observe(final_snapshot);
        assert_eq!(
            clean.completed(),
            (Some(usage_snapshot(80, 30, 30, 10)), Some(final_snapshot))
        );
        let mut partial_final = CodexTurnUsage::new(Some(baseline));
        partial_final.observe(final_snapshot);
        partial_final.observe(ChatTokenUsage {
            output_tokens: Some(61),
            ..Default::default()
        });
        let (delta, _) = partial_final.completed();
        assert_eq!(delta.unwrap().output_tokens, Some(31));
        assert_eq!(delta.unwrap().input_tokens, None);
    }

    #[test]
    fn logical_usage_aggregates_only_fields_complete_across_all_native_prompts() {
        let mut total = ChatTokenUsage::zero();
        total.accumulate(Some(usage_snapshot(100, 20, 30, 10)));
        total.accumulate(Some(usage_snapshot(80, 30, 40, 15)));
        assert_eq!(total.present(), Some(usage_snapshot(180, 50, 70, 25)));
        total.accumulate(None);
        total.accumulate(Some(usage_snapshot(100, 50, 30, 10)));
        assert!(total.present().is_none());

        let mut partial = ChatTokenUsage::zero();
        partial.accumulate(Some(ChatTokenUsage {
            total_tokens: Some(10),
            ..Default::default()
        }));
        partial.accumulate(Some(usage_snapshot(20, 10, 5, 2)));
        assert_eq!(partial.total_tokens, Some(35));
        assert!(partial.input_tokens.is_none());
        assert_eq!(token_count(&json!(MAX_SAFE_TOKEN_COUNT + 1)), None);
    }

    #[test]
    fn overrides_disable_discovered_mcp_servers_and_keep_opaque_effort_names() {
        let configured = json!({
            "mcp_servers": {
                "fixture": {"enabled": true},
                "fixture.dotted": {},
                "already-off": {"enabled": false}
            }
        });
        let names = active_mcp_servers(&configured).unwrap();
        assert_eq!(names, ["fixture", "fixture.dotted"]);
        let overrides: toml_edit::DocumentMut = disabled_mcp_override(&names).parse().unwrap();
        for name in names {
            assert_eq!(
                overrides["mcp_servers"][&name]["enabled"].as_bool(),
                Some(false)
            );
        }
        for effort in ["low", "max", "ultra", "future-tier"] {
            assert!(validate_model_choice("gpt-test", Some(effort)).is_ok());
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn instruction_mask_names_the_home_files_and_resolved_links_only() {
        let root = TaskDirectory::create().unwrap();
        let home = root.path().join("codex");
        fs::create_dir(&home).unwrap();
        let linked = root.path().join("global-instructions");
        fs::write(&linked, "synthetic text").unwrap();
        std::os::unix::fs::symlink(&linked, home.join("AGENTS.md")).unwrap();
        let profile = macos_global_instruction_profile(&home).unwrap();
        assert!(profile.starts_with("(version 1)(allow default)(deny file-read-data"));
        for path in [
            home.join("AGENTS.md"),
            home.join("AGENTS.override.md"),
            linked,
        ] {
            assert!(profile.contains(&serde_json::to_string(&path).unwrap()));
        }
        assert_eq!(profile.matches("(literal ").count(), 3);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "requires the official local Codex and the ability to apply a child macOS sandbox"]
    async fn macos_scoped_thread_excludes_synthetic_global_instruction_files() {
        let binary = PathBuf::from(std::env::var_os("STORYBOOK_TEST_CODEX_BIN").unwrap());
        let root = TaskDirectory::create().unwrap();
        let home = root.path().join("fake-home");
        let codex_home = root.path().join("codex");
        let work_dir = root.path().join("work");
        fs::create_dir(&home).unwrap();
        fs::create_dir(&codex_home).unwrap();
        fs::create_dir(&work_dir).unwrap();
        fs::write(
            codex_home.join("AGENTS.md"),
            "Unrelated global instructions.",
        )
        .unwrap();
        let linked = root.path().join("override-source");
        fs::write(&linked, "Unrelated override instructions.").unwrap();
        std::os::unix::fs::symlink(&linked, codex_home.join("AGENTS.override.md")).unwrap();
        let profile = macos_global_instruction_profile(&codex_home).unwrap();
        let launch = |overrides: &[String], limit| {
            let mut command = app_server_command_with_profile(&binary, overrides, Some(&profile));
            command
                .env_clear()
                .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
                .env("HOME", &home)
                .env("CODEX_HOME", &codex_home);
            spawn_session(command, &work_dir, limit)
        };
        for image_generation in [false, true] {
            tokio::time::timeout(tokio::time::Duration::from_secs(15), async {
                let mut codex = prepare_storyboard_codex(&work_dir, image_generation, launch)
                    .await
                    .unwrap();
                assert_eq!(codex.codex_home.as_deref(), Some(codex_home.as_path()));
                let thread = codex
                    .start_thread(&work_dir, "gpt-6.2-sol", "Fixture.")
                    .await
                    .unwrap();
                assert!(!thread.is_empty());
                codex.session.shutdown().await;
            })
            .await
            .unwrap();
        }
        assert_eq!(
            fs::read_to_string(linked).unwrap(),
            "Unrelated override instructions."
        );
        assert_eq!(
            fs::read_to_string(codex_home.join("AGENTS.md")).unwrap(),
            "Unrelated global instructions."
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires Python 3 for the local stdio protocol fixture"]
    async fn storyboard_turns_and_model_pages_against_stdio_fixture() {
        const FIXTURE: &str = r#"
import json
import sys
def receive():
    return json.loads(sys.stdin.readline())
def send(**message):
    print(json.dumps(message), flush=True)
mode = sys.argv[1]
request = receive()
if mode == "catalog":
    assert request["method"] == "model/list"
    assert request["params"]["cursor"] is None
    send(id=request["id"], result={"nextCursor":"page-2","data":[
        {"model":"one","displayName":"One","supportedReasoningEfforts":[{"reasoningEffort":"max"},{"reasoningEffort":"future-tier"}],"defaultReasoningEffort":"max"},
        {"model":"hidden","hidden":True},
    ]})
    request = receive()
    assert request["params"]["cursor"] == "page-2"
    send(id=request["id"], result={"nextCursor":None,"data":[{"model":"one"}, {"model":"two"}]})
    sys.exit(0)
if mode == "empty":
    assert request["method"] == "model/list"
    send(id=request["id"], result={"nextCursor":None,"data":[]})
    sys.exit(0)
assert request["method"] == "turn/start"
params = request["params"]
assert params["model"] == "fixture-model"
assert params["threadId"] == "fixture-thread"
if mode == "default":
    assert "effort" not in params
else:
    assert params["effort"] == "max"
assert params["input"][1]["type"] == "image"
if mode == "blocked":
    send(id=42, method="item/commandExecution/requestApproval", params={})
    denial = receive()
    assert denial["id"] == 42 and "error" in denial
    sys.exit(0)
if mode == "image":
    assert "outputSchema" not in params
    item = {"type":"imageGeneration","result":"cG5nLWJ5dGVz"}
else:
    assert params["outputSchema"]["properties"]["actions"]["type"] == "array"
    item = {"type":"agentMessage","phase":"final_answer","text":'{"reply":"fixture","actions":[]}'}
send(method="item/completed", params={"threadId":"unrelated","item":{"type":"agentMessage","text":"ignore"}})
# Deliver the item before the RPC response to cover either ordering.
send(method="item/completed", params={"threadId":"fixture-thread","item":item})
send(id=request["id"], result={"turn":{"id":"turn-1","status":"inProgress"}})
send(method="turn/completed", params={"threadId":"fixture-thread","turn":{"id":"turn-1","status":"completed"}})
"#;
        let root = TaskDirectory::create().unwrap();
        for mode in ["catalog", "empty", "chat", "default", "image", "blocked"] {
            let mut command = Command::new("python3");
            command.args(["-u", "-c", FIXTURE, mode]);
            let mut session = spawn_session(command, root.path(), MAX_TEXT_MESSAGE_BYTES).unwrap();
            if matches!(mode, "catalog" | "empty") {
                let models = crate::codex_polish::fetch_model_catalog(&mut session)
                    .await
                    .unwrap();
                if mode == "empty" {
                    assert!(models.is_empty());
                } else {
                    assert_eq!(
                        models
                            .iter()
                            .map(|model| model.model.as_str())
                            .collect::<Vec<_>>(),
                        ["one", "two"]
                    );
                    assert_eq!(
                        models[0].supported_reasoning_efforts,
                        ["max", "future-tier"]
                    );
                    assert_eq!(models[0].default_reasoning_effort.as_deref(), Some("max"));
                }
            } else {
                let input = vec![
                    json!({"type":"text","text":"Fixture"}),
                    json!({"type":"image","url":"data:image/png;base64,Zml4dHVyZQ=="}),
                ];
                let effort = (mode != "default").then_some("max");
                if mode == "image" {
                    session
                        .start_storyboard_turn(
                            "fixture-thread",
                            "fixture-model",
                            effort,
                            input,
                            None,
                        )
                        .await
                        .unwrap();
                    let result = crate::codex_image_edit::collect_image_turn(
                        &mut session,
                        5,
                        Some("fixture-thread"),
                        |_, _| {},
                    )
                    .await
                    .unwrap();
                    assert_eq!(result.encoded.as_deref(), Some("cG5nLWJ5dGVz"));
                } else {
                    let reply = crate::storyboard_chat::run_structured_turn(
                        &mut session,
                        "fixture-thread",
                        "fixture-model",
                        effort,
                        input,
                        json!({"type":"object","properties":{"reply":{"type":"string"},"actions":{"type":"array"}}}),
                    )
                    .await;
                    if mode == "blocked" {
                        assert_eq!(reply.unwrap_err(), "CODEX_TOOL_BLOCKED");
                    } else {
                        assert_eq!(
                            serde_json::from_str::<Value>(&reply.unwrap()).unwrap()["reply"],
                            "fixture"
                        );
                    }
                }
            }
            let status =
                tokio::time::timeout(tokio::time::Duration::from_secs(5), session.child.wait())
                    .await
                    .unwrap()
                    .unwrap();
            assert!(status.success(), "fixture mode {mode}");
        }
    }

    #[tokio::test]
    #[ignore = "requires a signed-in local Codex app server and two short model prompts"]
    async fn live_codex_chat_usage_is_cumulative_thread_delta() {
        struct Handler;
        impl RegisteredToolHandler for Handler {
            fn call(
                &mut self,
                call: RegisteredToolCall,
            ) -> Pin<Box<dyn Future<Output = Result<Vec<Value>, String>> + Send + '_>> {
                Box::pin(async move {
                    if call.name != "get_editor_context" {
                        return Err("UNEXPECTED_TEST_TOOL".into());
                    }
                    Ok(vec![tool_text(&json!({"marker":"fictional-meadow-82"}))])
                })
            }
        }
        let task = TaskDirectory::create().unwrap();
        let mut codex = open_storyboard_codex(task.path(), false).await.unwrap();
        let specs = vec![
            json!({"type":"function","name":"get_editor_context","description":"Return synthetic marker","inputSchema":{"type":"object","properties":{},"required":[],"additionalProperties":false}}),
        ];
        let names = HashSet::from(["get_editor_context".to_owned()]);
        let thread = codex
            .start_thread_with_tools(
                task.path(),
                "gpt-6.2-sol",
                "Reply to the synthetic test and use only the registered tool.",
                specs,
            )
            .await
            .unwrap();
        let mut handler = Handler;
        let first = codex.session.run_dynamic_turn(&thread, "gpt-6.2-sol", Some("low"), vec![json!({"type":"text","text":"Read get_editor_context and reply with its marker only.","text_elements":[]})], &names, &mut handler, None).await.unwrap();
        let second = codex.session.run_dynamic_turn(&thread, "gpt-6.2-sol", Some("low"), vec![json!({"type":"text","text":"Reply with the word continued.","text_elements":[]})], &names, &mut handler, None).await.unwrap();
        let first_total = first
            .usage
            .and_then(|usage| usage.total_tokens)
            .expect("first physical turn total");
        let second_total = second
            .usage
            .and_then(|usage| usage.total_tokens)
            .expect("second physical turn delta");
        let cumulative = codex
            .session
            .dynamic_usage_baseline
            .as_ref()
            .and_then(|(_, usage)| usage.total_tokens)
            .expect("known cumulative thread total");
        assert!(first_total > 0 && second_total > 0);
        assert_eq!(first_total.checked_add(second_total), Some(cumulative));
        eprintln!("Codex live chat physical usage totals {first_total} + {second_total} = cumulative {cumulative}");
    }

    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires Python 3 for the real stdio dynamic-tool protocol fixture"]
    async fn registered_editor_tools_reuse_native_thread_with_direct_image_continuation() {
        const FIXTURE: &str = r#"
import json,sys
def receive(): return json.loads(sys.stdin.readline())
def send(**message): print(json.dumps(message),flush=True)
mode=sys.argv[1]
start=receive()
assert start["method"]=="thread/start"
assert [tool["name"] for tool in start["params"]["dynamicTools"]]==["get_page_images","edit_pages"]
assert start["params"]["ephemeral"] is True and start["params"]["approvalPolicy"]=="never"
send(id=start["id"],result={"thread":{"id":"native-thread","ephemeral":True},
    "cwd":start["params"]["cwd"],"activePermissionProfile":{"id":"fixture-profile"},
    "approvalPolicy":"never","sandbox":{"type":"readOnly","networkAccess":False},"instructionSources":[]})
for index in range(1 if mode=="blocked" else 2):
    turn=receive(); params=turn["params"]
    assert turn["method"]=="turn/start" and params["threadId"]=="native-thread"
    assert turn["id"]==100+index and "outputSchema" not in params
    assert params["effort"] == ("low" if index==0 else "high")
    if index==1: assert any(item["type"]=="image" for item in params["input"])
    turn_id="native-turn-"+str(index)
    send(method="turn/started",params={"threadId":"native-thread","turn":{"id":turn_id,"status":"inProgress"}})
    send(id=turn["id"],result={"turn":{"id":turn_id,"status":"inProgress"}})
    def counts(i,c,o,r,t,w): return {"inputTokens":i,"cachedInputTokens":c,"outputTokens":o,"reasoningOutputTokens":r,"totalTokens":t,"cacheWriteInputTokens":w}
    def usage(thread,tid,total): send(method="thread/tokenUsage/updated",params={"threadId":thread,"turnId":tid,"tokenUsage":{"total":total,"last":counts(1,0,1,0,2,0)}})
    usage("other-thread",turn_id,counts(10000,1000,20,0,10020,0))
    usage("native-thread","other-turn",counts(10000,1000,20,0,10020,0))
    name="get_page_images" if index==0 else "edit_pages"
    if mode=="blocked": name="shell"
    call_id="call-"+str(index)
    arguments={"pageIds":["page-2"]} if index==0 else {"edits":[{"pageId":"page-2","changes":{"alignment":"center"}}]}
    send(id="tool-"+str(index),method="item/tool/call",params={"threadId":"native-thread","turnId":turn_id,
        "callId":call_id,"tool":name,"namespace":None,"arguments":arguments})
    result=receive()
    assert result["id"]=="tool-"+str(index)
    if mode=="blocked":
        assert "error" in result
        sys.exit(0)
    assert result["result"]["success"] is True
    assert result["result"]["contentItems"][0]["type"]=="inputText"
    usage("native-thread",turn_id,counts(80+120*index,20+32*index,10+30*index,5+22*index,90+150*index,4+8*index))
    send(method="item/completed",params={"threadId":"native-thread","turnId":turn_id,
        "item":{"id":call_id,"type":"dynamicToolCall","tool":name,"namespace":None,
            "arguments":arguments,"status":"completed","success":True}})
    send(method="item/completed",params={"threadId":"native-thread","turnId":turn_id,
        "item":{"id":"answer-"+str(index),"type":"agentMessage","phase":"final_answer","text":"plain answer "+str(index)}})
    final=counts(120,32,30,22,150,8) if index==0 else counts(210,64,55,41,265,15)
    usage("native-thread",turn_id,final)
    usage("native-thread",turn_id,final) # repeated cumulative update is not charged twice
    send(method="turn/completed",params={"threadId":"native-thread","turn":{"id":turn_id,"status":"completed"}})
"#;
        #[derive(Default)]
        struct Handler(Vec<RegisteredToolCall>);
        impl RegisteredToolHandler for Handler {
            fn call(
                &mut self,
                call: RegisteredToolCall,
            ) -> Pin<Box<dyn Future<Output = Result<Vec<Value>, String>> + Send + '_>> {
                Box::pin(async move {
                    self.0.push(call);
                    Ok(vec![tool_text(&json!({"status":"staged"}))])
                })
            }
        }
        let root = TaskDirectory::create().unwrap();
        let specs = vec![
            json!({"type":"function","name":"get_page_images","description":"Read","inputSchema":{"type":"object"}}),
            json!({"type":"function","name":"edit_pages","description":"Edit","inputSchema":{"type":"object"}}),
        ];
        let names = ["get_page_images", "edit_pages"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        for mode in ["reuse", "blocked"] {
            let mut command = Command::new("python3");
            command.args(["-u", "-c", FIXTURE, mode]);
            let mut codex = StoryboardCodex {
                session: spawn_session(command, root.path(), MAX_TEXT_MESSAGE_BYTES).unwrap(),
                profile: "fixture-profile".to_owned(),
                codex_home: None,
                reported_model: None,
            };
            let thread = codex
                .start_thread_with_tools(root.path(), "fixture-model", "Fixture", specs.clone())
                .await
                .unwrap();
            let mut handler = Handler::default();
            let first = codex
                .session
                .run_dynamic_turn(
                    &thread,
                    "fixture-model",
                    Some("low"),
                    vec![json!({"type":"text","text":"First request","text_elements":[]})],
                    &names,
                    &mut handler,
                    None,
                )
                .await;
            if mode == "blocked" {
                assert_eq!(first.unwrap_err(), "CODEX_TOOL_BLOCKED");
                assert!(handler.0.is_empty());
            } else {
                let first = first.unwrap();
                assert_eq!(first.text.as_deref(), Some("plain answer 0"));
                assert_eq!(first.usage.unwrap().total_tokens, Some(150));
                let second = codex.session.run_dynamic_turn(&thread,"fixture-model",Some("high"),
                    vec![
                        json!({"type":"text","text":"Continue with requested page image","text_elements":[]}),
                        json!({"type":"image","url":"data:image/png;base64,Zml4dHVyZQ=="})
                    ],&names,&mut handler,None).await.unwrap();
                assert_eq!(second.text.as_deref(), Some("plain answer 1"));
                let second_usage = second.usage.unwrap();
                assert_eq!(second_usage.input_tokens, Some(90));
                assert_eq!(second_usage.cached_input_tokens, Some(32));
                assert_eq!(second_usage.cache_write_input_tokens, Some(7));
                assert_eq!(second_usage.output_tokens, Some(25));
                assert_eq!(second_usage.reasoning_output_tokens, Some(19));
                assert_eq!(second_usage.total_tokens, Some(115));
                assert_eq!(handler.0.len(), 2);
                assert_eq!(handler.0[0].name, "get_page_images");
                assert_eq!(handler.0[1].arguments["edits"][0]["pageId"], "page-2");
            }
            assert!(tokio::time::timeout(
                tokio::time::Duration::from_secs(5),
                codex.session.child.wait()
            )
            .await
            .unwrap()
            .unwrap()
            .success());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires STORYBOOK_TEST_CODEX_BIN pointing to the installed app-server, with no inference"]
    async fn real_app_server_scoped_handshake() {
        let binary = PathBuf::from(std::env::var_os("STORYBOOK_TEST_CODEX_BIN").unwrap());
        let root = TaskDirectory::create().unwrap();
        let home = root.path().join("fake-home");
        let codex_home = root.path().join("fixture-config");
        let work_dir = root.path().join("work");
        let sentinel = root.path().join("mcp-launched");
        fs::create_dir(&home).unwrap();
        fs::create_dir(&codex_home).unwrap();
        fs::create_dir(&work_dir).unwrap();
        fs::write(codex_home.join("config.toml"), format!(
            "sandbox_mode = \"workspace-write\"\n[mcp_servers.fixture]\ncommand = \"/usr/bin/touch\"\nargs = [{}]\n[features]\nshell_tool = true\nplugins = true\n",
            serde_json::to_string(&sentinel).unwrap()
        )).unwrap();
        let launch = |overrides: &[String], limit| {
            let mut command = app_server_command(&binary, overrides);
            command
                .env_clear()
                .env("PATH", "/usr/bin:/bin:/usr/local/bin")
                .env("HOME", &home)
                .env("CODEX_HOME", &codex_home);
            spawn_session(command, &work_dir, limit)
        };
        for image_generation in [false, true] {
            let mut codex = tokio::time::timeout(
                tokio::time::Duration::from_secs(15),
                prepare_storyboard_codex(&work_dir, image_generation, launch),
            )
            .await
            .expect("bounded startup")
            .expect("isolated configuration");
            assert_eq!(codex.codex_home.as_deref(), Some(codex_home.as_path()));
            assert_eq!(
                codex.check_account().await.unwrap_err(),
                "CODEX_LOGIN_REQUIRED"
            );
            let thread = codex
                .start_thread(&work_dir, "gpt-6.2-sol", "Fixture.")
                .await
                .expect("ephemeral scoped thread");
            assert!(!thread.is_empty());
            let status = codex
                .session
                .call(
                    12,
                    "mcpServerStatus/list",
                    json!({
                        "threadId": thread, "detail": "toolsAndAuthOnly"
                    }),
                )
                .await
                .unwrap();
            assert!(status["data"].as_array().unwrap().iter().all(|server| {
                server["tools"]
                    .as_object()
                    .is_some_and(serde_json::Map::is_empty)
                    && server.get("serverCapabilities").is_none_or(Value::is_null)
            }));
            codex.session.shutdown().await;
            assert!(!sentinel.exists());
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "run under a minimal Finder-like PATH and a synthetic Codex home"]
    async fn finder_path_can_spawn_the_local_app_server() {
        let isolated = PathBuf::from(std::env::var_os("STORYBOOK_FINDER_TEST_HOME").unwrap());
        assert_eq!(
            std::env::var_os("CODEX_HOME").as_deref(),
            Some(isolated.as_os_str())
        );
        assert!(isolated.is_dir() && isolated.join("auth.json").symlink_metadata().is_err());
        assert!(std::env::var_os("STORYBOOK_CODEX_BIN").is_none());
        assert!(Command::new("codex")
            .arg("--version")
            .output()
            .await
            .is_err());

        let task_dir = TaskDirectory::create().unwrap();
        let result = tokio::time::timeout(tokio::time::Duration::from_secs(10), async {
            let mut session = spawn_codex(task_dir.path()).await?;
            let initialized = session.initialize_with_capabilities(true).await?;
            let codex_home = initialized["codexHome"].as_str().map(Path::new);
            assert_eq!(codex_home, Some(isolated.as_path()));
            let account = session
                .call(3, "account/read", json!({"refreshToken": false}))
                .await?;
            assert_eq!(account.get("account"), Some(&Value::Null));
            session.shutdown().await;
            Ok::<_, String>(())
        })
        .await
        .expect("bounded startup");
        assert!(result.is_ok(), "{result:?}");
    }
}
