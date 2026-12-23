//! Public MCP session routing. The actual editor tools execute in the private
//! MCP service of the instance that owns the requested workspace.
use crate::app_instance::{self, InstanceRecord};
use crate::editor_tools::{self, EditorToolCall};
use crate::mcp_server::{
    describe_mcp_tools, external_history_unavailable, external_tool_catalog, legacy_mutation,
    legacy_project_tool, parse_project_resource, tool_error, ProjectResourceKind,
};
use crate::storyboard_jobs::valid_id;
use rmcp::{
    model::{
        CallToolRequestParams, CallToolResult, Implementation, ListResourcesResult,
        ListToolsResult, PaginatedRequestParams, ReadResourceRequestParams, ReadResourceResult,
        ResourceContents, ServerCapabilities, ServerInfo, Tool, ToolAnnotations,
    },
    service::{RequestContext, RunningService, ServiceError},
    transport::streamable_http_client::{
        StreamableHttpClientTransport, StreamableHttpClientTransportConfig,
    },
    ErrorData as McpError, RoleClient, RoleServer, ServerHandler, ServiceExt,
};
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::AppHandle;
use tokio::sync::OnceCell;

const SELECT_REQUIRED: &str = "STORYBOOK_PROJECT_SELECTION_REQUIRED: Call list_open_projects and select_project with the intended workspace_id.";
const SELECT_EXPIRED: &str = "STORYBOOK_PROJECT_SELECTION_EXPIRED: The selected project is no longer open in its original instance. Call list_open_projects and select_project again.";
const PROJECT_NOT_OPEN: &str =
    "STORYBOOK_PROJECT_NOT_OPEN: The requested workspace_id is not open. Call list_open_projects.";
const AMBIGUOUS_PROJECT: &str =
    "STORYBOOK_PROJECT_AMBIGUOUS: More than one live instance reported this workspace_id.";
const PEER_UNAVAILABLE: &str = "STORYBOOK_MCP_PEER_UNAVAILABLE: The selected editor instance cannot be reached. Read the live project list and context before trying again.";
const PEER_REQUEST_FAILED: &str = "STORYBOOK_MCP_PEER_REQUEST_FAILED: No confirmed response from the selected editor. Read its current context before explicitly retrying an operation.";
const PEER_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
// A live studio tool may wait up to 600 seconds for the bound editor reply.
const PEER_REQUEST_TIMEOUT: Duration = Duration::from_secs(620);

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ProjectKey {
    instance_id: String,
    workspace_id: String,
    port: u16,
}

impl ProjectKey {
    fn from_record(record: &InstanceRecord) -> Option<Self> {
        Some(Self {
            instance_id: record.instance_id.clone(),
            workspace_id: record.workspace_id.clone()?,
            port: record.port,
        })
    }
}

fn find_project<'a>(
    records: &'a [InstanceRecord],
    workspace_id: &str,
) -> Result<&'a InstanceRecord, String> {
    if !valid_id(workspace_id, 128) {
        return Err(PROJECT_NOT_OPEN.into());
    }
    let mut matching = records
        .iter()
        .filter(|record| record.workspace_id.as_deref() == Some(workspace_id));
    let record = matching.next().ok_or(PROJECT_NOT_OPEN)?;
    if matching.next().is_some() {
        return Err(AMBIGUOUS_PROJECT.into());
    }
    Ok(record)
}

#[derive(Default)]
enum Selection {
    #[default]
    Unbound,
    ExplicitRequired,
    Bound(ProjectKey),
}

impl Selection {
    fn select<'a>(
        &mut self,
        records: &'a [InstanceRecord],
        workspace_id: &str,
    ) -> Result<&'a InstanceRecord, String> {
        // Failed selection must not send a subsequent legacy mutation to the old default.
        *self = Self::ExplicitRequired;
        let record = find_project(records, workspace_id)?;
        *self = Self::Bound(ProjectKey::from_record(record).ok_or(PROJECT_NOT_OPEN)?);
        Ok(record)
    }

    fn direct<'a>(
        &mut self,
        records: &'a [InstanceRecord],
        workspace_id: &str,
    ) -> Result<&'a InstanceRecord, String> {
        // Explicitly scoped calls never replace a confirmed default selection.
        if matches!(self, Self::Unbound) {
            *self = Self::ExplicitRequired;
        }
        find_project(records, workspace_id)
    }

    fn implicit<'a>(
        &mut self,
        records: &'a [InstanceRecord],
        allow_initial_read: bool,
    ) -> Result<&'a InstanceRecord, String> {
        match self {
            Self::Bound(key) => {
                let record =
                    find_project(records, &key.workspace_id).map_err(|_| SELECT_EXPIRED)?;
                if ProjectKey::from_record(record).as_ref() != Some(key) {
                    return Err(SELECT_EXPIRED.into());
                }
                Ok(record)
            }
            Self::ExplicitRequired => Err(SELECT_REQUIRED.into()),
            Self::Unbound if !allow_initial_read => Err(SELECT_REQUIRED.into()),
            Self::Unbound => match records {
                [] => Err("NO_ACTIVE_PROJECT".into()),
                [record] => {
                    *self = Self::Bound(ProjectKey::from_record(record).ok_or(PROJECT_NOT_OPEN)?);
                    Ok(record)
                }
                _ => {
                    *self = Self::ExplicitRequired;
                    Err(SELECT_REQUIRED.into())
                }
            },
        }
    }

    fn selected_workspace(&self) -> Option<&str> {
        match self {
            Self::Bound(key) => Some(&key.workspace_id),
            _ => None,
        }
    }
}

type RemoteService = RunningService<RoleClient, ()>;
type PeerSlot = Arc<OnceCell<Arc<RemoteService>>>;

#[derive(Default)]
struct SessionRouting {
    selection: Selection,
    peers: HashMap<ProjectKey, PeerSlot>,
}

#[derive(Clone)]
pub(crate) struct BrokerMcp {
    app: AppHandle,
    routing: Arc<Mutex<SessionRouting>>,
    tools: Arc<Vec<Tool>>,
    http: reqwest::Client,
}

fn routing_tools() -> [Tool; 2] {
    let schema = |value: Value| value.as_object().expect("routing schema object").clone();
    let output = Arc::new(schema(json!({"type":"object"})));
    [
        Tool::new("list_open_projects", "List the open Storybook projects across all local editor instances, with their workspace_id, name and saved path. No project selection is required.", schema(json!({"type":"object","properties":{},"additionalProperties":false})))
            .with_annotations(ToolAnnotations::from_raw(None, Some(true), Some(false), Some(true), Some(false)))
            .with_raw_output_schema(output.clone()),
        Tool::new("select_project", "Bind this external MCP session's default project to an exact workspace_id from list_open_projects. Legacy tools and context reads without an explicit workspace_id use this binding.", schema(json!({"type":"object","properties":{"workspace_id":{"type":"string"}},"required":["workspace_id"],"additionalProperties":false})))
            .with_annotations(ToolAnnotations::from_raw(None, Some(false), Some(false), Some(true), Some(false)))
            .with_raw_output_schema(output),
    ]
}

fn public_project(record: &InstanceRecord) -> Value {
    json!({"workspace_id":record.workspace_id, "name":record.project_name, "path":record.project_path, "instance_id":record.instance_id})
}

fn workspace_argument(arguments: &Map<String, Value>) -> Result<Option<&str>, String> {
    arguments
        .get("workspace_id")
        .map(|value| {
            value
                .as_str()
                .filter(|id| valid_id(id, 128))
                .ok_or_else(|| PROJECT_NOT_OPEN.to_owned())
        })
        .transpose()
}

impl BrokerMcp {
    pub(crate) fn new(app: AppHandle) -> Result<Self, String> {
        let mut tools = external_tool_catalog();
        tools.extend(routing_tools());
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(PEER_HANDSHAKE_TIMEOUT)
            .build()
            .map_err(|_| PEER_UNAVAILABLE)?;
        Ok(Self {
            app,
            routing: Arc::new(Mutex::new(SessionRouting::default())),
            tools: Arc::new(tools),
            http,
        })
    }

    async fn open_projects(&self) -> Result<Vec<InstanceRecord>, String> {
        let app = self.app.clone();
        let mut records = tokio::task::spawn_blocking(move || app_instance::live_instances(&app))
            .await
            .map_err(|_| PEER_UNAVAILABLE)??;
        records.retain(|record| record.workspace_id.is_some());
        records.sort_by(|a, b| {
            a.workspace_id
                .cmp(&b.workspace_id)
                .then_with(|| a.instance_id.cmp(&b.instance_id))
        });
        Ok(records)
    }

    fn forget_peer(&self, key: &ProjectKey, slot: &PeerSlot) {
        if let Ok(mut routing) = self.routing.lock() {
            if routing
                .peers
                .get(key)
                .is_some_and(|current| Arc::ptr_eq(current, slot))
            {
                routing.peers.remove(key);
            }
        }
    }

    async fn peer(
        &self,
        records: &[InstanceRecord],
        record: &InstanceRecord,
    ) -> Result<(ProjectKey, PeerSlot, Arc<RemoteService>), String> {
        let key = ProjectKey::from_record(record).ok_or(PROJECT_NOT_OPEN)?;
        let slot = {
            let mut routing = self.routing.lock().map_err(|_| PEER_UNAVAILABLE)?;
            // Ended workspaces own no reusable remote image evidence. In-flight
            // calls retain their Arc and never hold the routing lock while waiting.
            routing.peers.retain(|key, _| {
                records
                    .iter()
                    .any(|record| ProjectKey::from_record(record).as_ref() == Some(key))
            });
            routing
                .peers
                .entry(key.clone())
                .or_insert_with(|| Arc::new(OnceCell::new()))
                .clone()
        };
        let service = slot.get_or_try_init(|| self.connect(record)).await?.clone();
        Ok((key, slot, service))
    }

    async fn connect(&self, record: &InstanceRecord) -> Result<Arc<RemoteService>, String> {
        if record.port == 0
            || record.port == crate::mcp_server::MCP_PORT
            || record.peer_token.len() != 64
            || !record
                .peer_token
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(PEER_UNAVAILABLE.into());
        }
        // Numeric registry ports only, literal loopback, no proxy, redirects or
        // automatic HTTP/MCP mutation retry (including expired-session reinit).
        let config = StreamableHttpClientTransportConfig::with_uri(format!(
            "http://127.0.0.1:{}/peer/mcp",
            record.port
        ))
        .auth_header(record.peer_token.clone())
        .reinit_on_expired_session(false);
        let transport = StreamableHttpClientTransport::with_client(self.http.clone(), config);
        let service = tokio::time::timeout(PEER_HANDSHAKE_TIMEOUT, ().serve(transport))
            .await
            .map_err(|_| PEER_UNAVAILABLE)?
            .map_err(|_| PEER_UNAVAILABLE)?;
        Ok(Arc::new(service))
    }

    async fn forward_tool(
        &self,
        records: &[InstanceRecord],
        record: &InstanceRecord,
        name: String,
        arguments: Map<String, Value>,
    ) -> Result<CallToolResult, String> {
        let (key, slot, service) = self.peer(records, record).await?;
        let request = CallToolRequestParams::new(name).with_arguments(arguments);
        match tokio::time::timeout(PEER_REQUEST_TIMEOUT, service.call_tool(request)).await {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(ServiceError::McpError(error))) => Err(error.message.to_string()),
            _ => {
                self.forget_peer(&key, &slot);
                // The request might have reached the editor. Never resend automatically.
                Err(PEER_REQUEST_FAILED.into())
            }
        }
    }

    fn describe_tools(&self, names: &[String]) -> Result<Value, String> {
        let mut definitions = Vec::new();
        for name in names {
            if editor_tools::tool_specs()
                .iter()
                .any(|tool| tool["name"].as_str() == Some(name.as_str()))
            {
                let described = describe_mcp_tools(&[name.clone()])?;
                definitions.push(described["tools"][0].clone());
            } else {
                let tool = self
                    .tools
                    .iter()
                    .find(|tool| tool.name.as_ref() == name.as_str())
                    .ok_or("STUDIO_TOOL_UNKNOWN")?;
                definitions.push(serde_json::to_value(tool).map_err(|_| "STUDIO_TOOL_UNKNOWN")?);
            }
        }
        Ok(json!({"tools":definitions}))
    }

    async fn dispatch(&self, request: CallToolRequestParams) -> Result<CallToolResult, String> {
        let name = request.name.into_owned();
        let mut arguments = request.arguments.unwrap_or_default();
        if request.task.is_some() {
            return Err("STORYBOOK_MCP_TASK_UNSUPPORTED".into());
        }
        match name.as_str() {
            "describe_editor_tools" => {
                let EditorToolCall::DescribeTools { names } =
                    editor_tools::parse_tool_call(&name, &Value::Object(arguments))?
                else {
                    return Err("STUDIO_TOOL_UNKNOWN".into());
                };
                return Ok(CallToolResult::structured(self.describe_tools(&names)?));
            }
            "get_editor_history" => {
                editor_tools::parse_tool_call(&name, &Value::Object(arguments))?;
                return Ok(CallToolResult::structured(external_history_unavailable()));
            }
            _ => (),
        }
        if !self
            .tools
            .iter()
            .any(|tool| tool.name.as_ref() == name.as_str())
        {
            return Err("STUDIO_TOOL_UNKNOWN".into());
        }
        let records = self.open_projects().await?;
        if name == "list_open_projects" {
            if !arguments.is_empty() {
                return Err("STUDIO_TOOL_ARGUMENTS_INVALID".into());
            }
            let routing = self.routing.lock().map_err(|_| PEER_UNAVAILABLE)?;
            let selected = routing.selection.selected_workspace();
            let projects: Vec<_> = records.iter().map(public_project).collect();
            return Ok(CallToolResult::structured(
                json!({"projects":projects,"selected_workspace_id":selected}),
            ));
        }
        if name == "select_project" {
            if arguments.len() != 1 {
                return Err("STUDIO_TOOL_ARGUMENTS_INVALID".into());
            }
            let workspace_id = workspace_argument(&arguments)?.ok_or(SELECT_REQUIRED)?;
            let mut routing = self.routing.lock().map_err(|_| PEER_UNAVAILABLE)?;
            let record = routing.selection.select(&records, workspace_id)?;
            return Ok(CallToolResult::structured(
                json!({"selected_project":public_project(record)}),
            ));
        }
        let record = {
            let mut routing = self.routing.lock().map_err(|_| PEER_UNAVAILABLE)?;
            if legacy_project_tool(&name) {
                if arguments.contains_key("workspace_id") {
                    return Err(SELECT_REQUIRED.into());
                }
                routing
                    .selection
                    .implicit(&records, !legacy_mutation(&name))?
            } else if let Some(workspace_id) = workspace_argument(&arguments)? {
                routing.selection.direct(&records, workspace_id)?
            } else if name == "get_editor_context" {
                routing.selection.implicit(&records, true)?
            } else {
                return Err("PROJECT_CHANGED: Pass workspace_id from get_editor_context or list_open_projects.".into());
            }
        };
        let workspace_id = record.workspace_id.as_deref().ok_or(PROJECT_NOT_OPEN)?;
        // All private project-bearing calls carry the exact workspace guard.
        arguments.insert("workspace_id".into(), json!(workspace_id));
        self.forward_tool(&records, record, name, arguments).await
    }

    async fn read_scoped_resource(
        &self,
        request: ReadResourceRequestParams,
    ) -> Result<ReadResourceResult, String> {
        let (workspace_id, kind) = parse_project_resource(&request.uri)?;
        let records = self.open_projects().await?;
        let record = {
            let mut routing = self.routing.lock().map_err(|_| PEER_UNAVAILABLE)?;
            match workspace_id {
                Some(id) => routing.selection.direct(&records, id)?,
                None => routing.selection.implicit(&records, true)?,
            }
        };
        let uri = kind.uri(record.workspace_id.as_deref());
        let (key, slot, service) = self.peer(&records, record).await?;
        match tokio::time::timeout(
            PEER_REQUEST_TIMEOUT,
            service.read_resource(ReadResourceRequestParams::new(uri)),
        )
        .await
        {
            Ok(Ok(mut result)) => {
                // Preserve the caller's selected alias URI in the result.
                for content in &mut result.contents {
                    match content {
                        ResourceContents::TextResourceContents { uri, .. }
                        | ResourceContents::BlobResourceContents { uri, .. } => {
                            *uri = request.uri.clone()
                        }
                        _ => return Err("STORYBOOK_RESOURCE_UNKNOWN".into()),
                    }
                }
                Ok(result)
            }
            Ok(Err(ServiceError::McpError(error))) => Err(error.message.to_string()),
            _ => {
                self.forget_peer(&key, &slot);
                Err(PEER_REQUEST_FAILED.into())
            }
        }
    }
}

impl ServerHandler for BrokerMcp {
    fn get_info(&self) -> ServerInfo {
        ServerInfo::new(ServerCapabilities::builder().enable_resources().enable_tools().build())
            .with_server_info(Implementation::new("storybook-co-editor", env!("CARGO_PKG_VERSION")).with_title("Storybook Co-Editor").with_description("Local tools for open Storybook projects."))
            .with_instructions("Call list_open_projects for open books. Use select_project to bind a default explicitly. A first unscoped read may bind the sole open project; an expired selection never changes to a different book. get_editor_context accepts workspace_id for direct reads and defaults to selected-page text/scene and a compact book index. Request exact pageIds/parts or scope=book for needed facts. Pass workspaceId, lastModified and language as workspace_id, expected_last_modified and language to scoped tools. describe_editor_tools returns exact definitions. get_page_images inspects visual context and get_manuscript reads saved source segments. Internal editor chat history is unavailable externally. Current editor receipts and context confirm outcomes; reread after conflicts or unconfirmed requests. Legacy tools and resource aliases use the bound project.")
    }

    fn get_tool(&self, name: &str) -> Option<Tool> {
        self.tools
            .iter()
            .find(|tool| tool.name.as_ref() == name)
            .cloned()
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult::with_all_items(self.tools.as_ref().clone()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, McpError> {
        Ok(self.dispatch(request).await.unwrap_or_else(tool_error))
    }

    async fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, McpError> {
        let records = self
            .open_projects()
            .await
            .map_err(|error| McpError::internal_error(error, None))?;
        let mut resources = vec![
            ProjectResourceKind::State.resource(None, None),
            ProjectResourceKind::Story.resource(None, None),
        ];
        for record in records {
            for kind in [ProjectResourceKind::State, ProjectResourceKind::Story] {
                resources.push(kind.resource(
                    record.workspace_id.as_deref(),
                    record.project_name.as_deref(),
                ));
            }
        }
        Ok(ListResourcesResult::with_all_items(resources))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResult, McpError> {
        self.read_scoped_resource(request)
            .await
            .map_err(|error| McpError::internal_error(error, None))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(instance: &str, workspace: &str, port: u16) -> InstanceRecord {
        InstanceRecord {
            instance_id: instance.into(),
            port,
            peer_token: "a".repeat(64),
            workspace_id: Some(workspace.into()),
            project_name: Some(format!("Book {workspace}")),
            project_path: Some(format!("/tmp/{workspace}.scproj")),
            pid: 42,
        }
    }

    #[test]
    fn multiple_books_require_choice_and_expired_selection_never_falls_back() {
        let a = project("instance-a", "book-a", 41001);
        let b = project("instance-b", "book-b", 41002);
        let two = vec![a.clone(), b.clone()];
        let one = vec![b.clone()];
        let mut selection = Selection::default();
        assert_eq!(selection.implicit(&two, true).unwrap_err(), SELECT_REQUIRED);
        assert_eq!(selection.implicit(&one, true).unwrap_err(), SELECT_REQUIRED);
        assert_eq!(
            selection.select(&two, "book-a").unwrap().instance_id,
            "instance-a"
        );
        assert_eq!(
            selection.direct(&two, "book-b").unwrap().instance_id,
            "instance-b"
        );
        assert_eq!(
            selection.implicit(&two, false).unwrap().instance_id,
            "instance-a"
        );
        assert_eq!(selection.implicit(&one, true).unwrap_err(), SELECT_EXPIRED);
        assert_eq!(selection.implicit(&one, false).unwrap_err(), SELECT_EXPIRED);
        let replacement = vec![project("instance-new", "book-a", 41003)];
        assert_eq!(
            selection.implicit(&replacement, false).unwrap_err(),
            SELECT_EXPIRED
        );
        assert_eq!(
            selection.select(&one, "book-b").unwrap().instance_id,
            "instance-b"
        );
        assert_eq!(
            selection.implicit(&one, false).unwrap().instance_id,
            "instance-b"
        );
        assert_eq!(
            selection.select(&one, "book-a").unwrap_err(),
            PROJECT_NOT_OPEN
        );
        assert_eq!(
            selection.implicit(&one, false).unwrap_err(),
            SELECT_REQUIRED
        );
    }

    #[test]
    fn sole_project_legacy_read_binds_once_without_enabling_blind_first_mutation() {
        let a = vec![project("instance-a", "book-a", 41001)];
        let b = vec![project("instance-b", "book-b", 41002)];
        let mut selection = Selection::default();
        assert_eq!(selection.implicit(&a, false).unwrap_err(), SELECT_REQUIRED);
        assert_eq!(
            selection
                .implicit(&a, true)
                .unwrap()
                .workspace_id
                .as_deref(),
            Some("book-a")
        );
        assert_eq!(
            selection
                .implicit(&a, false)
                .unwrap()
                .workspace_id
                .as_deref(),
            Some("book-a")
        );
        assert_eq!(selection.implicit(&b, true).unwrap_err(), SELECT_EXPIRED);
        let mut direct = Selection::default();
        assert_eq!(
            direct.direct(&a, "book-a").unwrap().instance_id,
            "instance-a"
        );
        assert_eq!(direct.implicit(&b, true).unwrap_err(), SELECT_REQUIRED);
        let duplicate = vec![
            project("one", "duplicate", 42001),
            project("two", "duplicate", 42002),
        ];
        assert_eq!(
            direct.direct(&duplicate, "duplicate").unwrap_err(),
            AMBIGUOUS_PROJECT
        );
        assert_eq!(
            direct.select(&duplicate, "duplicate").unwrap_err(),
            AMBIGUOUS_PROJECT
        );
        assert_eq!(direct.implicit(&b, false).unwrap_err(), SELECT_REQUIRED);
    }

    #[test]
    fn public_catalog_and_project_list_never_expose_private_peer_credentials() {
        let record = project("instance-a", "book-a", 41001);
        let public = public_project(&record);
        assert_eq!(
            public,
            json!({"workspace_id":"book-a","name":"Book book-a","path":"/tmp/book-a.scproj","instance_id":"instance-a"})
        );
        assert!(!serde_json::to_string(&public)
            .unwrap()
            .contains(&record.peer_token));
        let tools = routing_tools();
        assert_eq!(tools[0].name, "list_open_projects");
        assert_eq!(tools[1].name, "select_project");
        assert_eq!(tools[1].input_schema["required"], json!(["workspace_id"]));
    }
}
