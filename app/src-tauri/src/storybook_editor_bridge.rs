use crate::project_manager::ProjectManager;
use crate::project_operations::{active_workspace_id, require_workspace};
use chrono::Utc;
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::oneshot;
use tokio::time::{timeout, Duration, Instant};
use uuid::Uuid;

const EDITOR_WINDOW: &str = "main";
const EDITOR_EVENT: &str = "storybook-editor-request";
const MAX_PENDING: usize = 16;
const MAX_REPLY_BYTES: usize = 12_000_000;

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum EditorRequestKind {
    Context,
    Preview,
    Edit,
}

impl EditorRequestKind {
    fn timeout(self) -> Duration {
        match self {
            Self::Context => Duration::from_secs(4),
            Self::Preview | Self::Edit => Duration::from_secs(20),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EditorRequest<'a> {
    request_id: &'a str,
    kind: EditorRequestKind,
    workspace_id: &'a str,
    expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_last_modified: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    actions: Option<&'a [Value]>,
}

struct PendingReply {
    workspace_id: String,
    deadline: Instant,
    sender: oneshot::Sender<Result<Value, String>>,
}

#[derive(Default)]
pub struct EditorBridge(Mutex<HashMap<String, PendingReply>>);

struct RequestGuard<'a> {
    bridge: &'a EditorBridge,
    id: &'a str,
}

impl Drop for RequestGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut requests) = self.bridge.0.lock() {
            requests.remove(self.id);
        }
    }
}

impl EditorBridge {
    fn begin<'a>(
        &'a self,
        id: &'a str,
        workspace_id: &str,
        deadline: Instant,
    ) -> Result<(RequestGuard<'a>, oneshot::Receiver<Result<Value, String>>), String> {
        let mut pending = self.0.lock().map_err(|_| "STORYBOOK_EDITOR_UNAVAILABLE")?;
        if pending.len() >= MAX_PENDING {
            return Err("STORYBOOK_EDITOR_BUSY".to_string());
        }
        let (sender, receiver) = oneshot::channel();
        pending.insert(
            id.to_string(),
            PendingReply {
                workspace_id: workspace_id.to_string(),
                deadline,
                sender,
            },
        );
        Ok((RequestGuard { bridge: self, id }, receiver))
    }

    fn finish(
        &self,
        id: &str,
        active_workspace: Option<&str>,
        reply: Result<Value, String>,
    ) -> Result<(), String> {
        let pending = self
            .0
            .lock()
            .map_err(|_| "STORYBOOK_EDITOR_UNAVAILABLE")?
            .remove(id)
            .ok_or("STORYBOOK_EDITOR_REQUEST_EXPIRED")?;
        if Instant::now() >= pending.deadline {
            return Err("STORYBOOK_EDITOR_REQUEST_EXPIRED".to_string());
        }
        if active_workspace != Some(pending.workspace_id.as_str()) {
            let _ = pending.sender.send(Err("PROJECT_CHANGED".to_string()));
            return Err("PROJECT_CHANGED".to_string());
        }
        pending
            .sender
            .send(reply)
            .map_err(|_| "STORYBOOK_EDITOR_REQUEST_EXPIRED".to_string())
    }
}

pub(crate) async fn live_editor_request(
    app: &AppHandle,
    kind: EditorRequestKind,
    workspace_id: Option<&str>,
    expected_last_modified: Option<&str>,
    language: Option<&str>,
    page_id: Option<&str>,
    actions: Option<&[Value]>,
) -> Result<Map<String, Value>, String> {
    let manager = app.state::<ProjectManager>();
    let mut workspace = manager.active_workspace.subscribe();
    let active_id = active_workspace_id(&manager)?;
    if workspace_id.is_some_and(|expected| expected != active_id) {
        return Err("PROJECT_CHANGED".to_string());
    }
    if !matches!(kind, EditorRequestKind::Context)
        && !expected_last_modified
            .is_some_and(|revision| !revision.is_empty() && revision.len() <= 128)
    {
        return Err("STORYBOOK_EDITOR_REVISION_REQUIRED".to_string());
    }
    if !matches!(kind, EditorRequestKind::Context)
        && !language.is_some_and(|tag| crate::storyboard_jobs::valid_id(tag, 80))
    {
        return Err("STORYBOOK_EDITOR_LANGUAGE_REQUIRED".to_string());
    }
    if app.get_webview_window(EDITOR_WINDOW).is_none() {
        return Err("STORYBOOK_EDITOR_UNAVAILABLE".to_string());
    }

    let duration = kind.timeout();
    let deadline = Instant::now() + duration;
    let request_id = Uuid::new_v4().to_string();
    let bridge = app.state::<EditorBridge>();
    let (_guard, receiver) = bridge.begin(&request_id, &active_id, deadline)?;
    app.emit_to(
        EDITOR_WINDOW,
        EDITOR_EVENT,
        EditorRequest {
            request_id: &request_id,
            kind,
            workspace_id: &active_id,
            expires_at: Utc::now().timestamp_millis() + duration.as_millis() as i64,
            expected_last_modified,
            language,
            page_id,
            actions,
        },
    )
    .map_err(|_| "STORYBOOK_EDITOR_UNAVAILABLE")?;

    let result = tokio::select! {
        biased;
        _ = workspace.wait_for(|active| active.as_deref() != Some(active_id.as_str())) => return Err("PROJECT_CHANGED".to_string()),
        reply = timeout(duration, receiver) => reply.map_err(|_| "STORYBOOK_EDITOR_TIMEOUT")?
            .map_err(|_| "STORYBOOK_EDITOR_REQUEST_EXPIRED")??,
    };
    require_workspace(&manager, &active_id)?;
    if matches!(kind, EditorRequestKind::Context)
        && (result.get("workspaceId").and_then(Value::as_str) != Some(active_id.as_str())
            || !result
                .get("language")
                .and_then(Value::as_str)
                .is_some_and(|language| crate::storyboard_jobs::valid_id(language, 80))
            || !result
                .get("lastModified")
                .and_then(Value::as_str)
                .is_some_and(|revision| !revision.is_empty() && revision.len() <= 128))
    {
        return Err("STORYBOOK_EDITOR_REPLY_INVALID".to_string());
    }
    match result {
        Value::Object(object) => Ok(object),
        _ => Err("STORYBOOK_EDITOR_REPLY_INVALID".to_string()),
    }
}

#[tauri::command]
pub fn storybook_editor_reply(
    window: WebviewWindow,
    manager: State<'_, ProjectManager>,
    bridge: State<'_, EditorBridge>,
    request_id: String,
    result: Option<Map<String, Value>>,
    error: Option<String>,
) -> Result<(), String> {
    if window.label() != EDITOR_WINDOW {
        return Err("STORYBOOK_EDITOR_UNAVAILABLE".to_string());
    }
    let reply = match (result, error) {
        (Some(result), None) => {
            let value = Value::Object(result);
            if serde_json::to_vec(&value).map_or(true, |encoded| encoded.len() > MAX_REPLY_BYTES) {
                return Err("STORYBOOK_EDITOR_REPLY_INVALID".to_string());
            }
            Ok(value)
        }
        (None, Some(error)) if !error.is_empty() && error.len() <= 512 => Err(error),
        _ => return Err("STORYBOOK_EDITOR_REPLY_INVALID".to_string()),
    };
    let workspace = manager.active_workspace.borrow();
    bridge.finish(&request_id, workspace.as_deref(), reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn replies_are_single_use_and_reject_wrong_workspace_or_expiration() {
        let bridge = EditorBridge::default();
        let live_until = Instant::now() + Duration::from_secs(5);
        let (_request, receiver) = bridge.begin("first", "book", live_until).unwrap();
        let reply = json!({"lastModified": "now"});
        assert!(bridge
            .finish("first", Some("book"), Ok(reply.clone()))
            .is_ok());
        assert_eq!(receiver.await.unwrap().unwrap(), reply);
        assert!(bridge.finish("first", Some("book"), Ok(json!({}))).is_err());

        let (_request, receiver) = bridge.begin("switched", "book", live_until).unwrap();
        assert!(bridge
            .finish("switched", Some("another"), Ok(json!({})))
            .is_err());
        assert_eq!(receiver.await.unwrap().unwrap_err(), "PROJECT_CHANGED");

        let (_request, receiver) = bridge.begin("expired", "book", Instant::now()).unwrap();
        assert!(bridge
            .finish("expired", Some("book"), Ok(json!({})))
            .is_err());
        assert!(receiver.await.is_err());
    }
}
