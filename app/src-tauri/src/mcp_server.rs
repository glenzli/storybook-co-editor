use crate::app_instance::{self, InstanceRecord};
use crate::codex_image_edit::prepare_chat_reference_images;
use crate::editor_context::project_editor_context;
use crate::editor_tools::{self, EditorToolCall, ManuscriptSource};
use crate::project_manager::ProjectManager;
use crate::project_model::ProjectState;
use crate::project_operations;
use crate::project_storage;
use crate::storyboard_assets::{
    chat_page_sources, preview_png, reference_path, style_page_sources, validate_attachment_names,
};
use crate::storyboard_chat::{
    annotate_editor_page_facts, editor_region, prepare_inspected_region_image,
    project_can_paginate, resolve_tool_plan_for_mcp, review_candidate,
};
use crate::storyboard_jobs::valid_id;
use crate::storybook_editor_bridge::{
    live_editor_request, live_studio_tool_request, EditorRequestKind, StudioToolPayload,
};
use axum::{
    body::Body,
    extract::State,
    http::{
        header::{AUTHORIZATION, ORIGIN},
        Request, StatusCode,
    },
    middleware::{self, Next},
    response::{IntoResponse, Response},
    Router,
};
use rand::RngCore;
use rmcp::{
    handler::server::{
        tool::{ToolRoute, ToolRouter},
        wrapper::{Json, Parameters},
    },
    model::{
        CallToolResult, ContentBlock, Implementation, ListResourcesResult, PaginatedRequestParams,
        ReadResourceRequestParams, ReadResourceResult, Resource, ResourceContents,
        ServerCapabilities, ServerInfo, Tool, ToolAnnotations,
    },
    schemars, tool, tool_handler, tool_router, ErrorData as McpError, RoleServer, ServerHandler,
};
use rmcp::{
    service::RequestContext,
    transport::streamable_http_server::{
        session::local::LocalSessionManager, StreamableHttpServerConfig, StreamableHttpService,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    future::{ready, Future},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tokio::{net::TcpListener, task::JoinHandle};

const MCP_ENDPOINT: &str = "http://127.0.0.1:14320/mcp";
pub(crate) const MCP_PORT: u16 = 14320;
const ACTIVE_PROJECT_URI: &str = "storybook://project/active";
const STORY_SCRIPT_URI: &str = "storybook://project/story";
const TOKEN_FILENAME: &str = "mcp-access-token";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProjectResourceKind {
    State,
    Story,
}

impl ProjectResourceKind {
    pub(crate) fn uri(self, workspace_id: Option<&str>) -> String {
        let suffix = match self {
            Self::State => "active",
            Self::Story => "story",
        };
        match workspace_id {
            Some(id) => format!("storybook://project/{id}/{suffix}"),
            None => format!("storybook://project/{suffix}"),
        }
    }

    pub(crate) fn resource(
        self,
        workspace_id: Option<&str>,
        project_name: Option<&str>,
    ) -> Resource {
        let (name, title, description) = match self {
            Self::State => (
                "active_project",
                "Storybook project",
                "Complete project state as JSON",
            ),
            Self::Story => (
                "story_script",
                "Story script",
                "Tagged story script and current revision",
            ),
        };
        Resource::new(
            self.uri(workspace_id),
            workspace_id.map_or_else(|| name.to_owned(), |id| format!("{name}_{id}")),
        )
        .with_title(
            project_name.map_or_else(|| title.to_owned(), |book| format!("{book} - {title}")),
        )
        .with_description(description)
        .with_mime_type("application/json")
    }
}

pub(crate) fn parse_project_resource(
    uri: &str,
) -> Result<(Option<&str>, ProjectResourceKind), String> {
    match uri {
        ACTIVE_PROJECT_URI => return Ok((None, ProjectResourceKind::State)),
        STORY_SCRIPT_URI => return Ok((None, ProjectResourceKind::Story)),
        _ => (),
    }
    let (workspace_id, suffix) = uri
        .strip_prefix("storybook://project/")
        .and_then(|path| path.split_once('/'))
        .ok_or("STORYBOOK_RESOURCE_UNKNOWN")?;
    if !valid_id(workspace_id, 128) {
        return Err("STORYBOOK_RESOURCE_UNKNOWN".into());
    }
    let kind = match suffix {
        "active" => ProjectResourceKind::State,
        "story" => ProjectResourceKind::Story,
        _ => return Err("STORYBOOK_RESOURCE_UNKNOWN".into()),
    };
    Ok((Some(workspace_id), kind))
}

#[derive(Serialize)]
pub struct McpConnectionInfo {
    pub(crate) endpoint: String,
    pub(crate) access_token: String,
    codex_config: String,
    #[serde(rename = "brokerAvailable")]
    pub(crate) broker_available: bool,
    #[serde(rename = "brokerStatus")]
    broker_status: &'static str,
}

#[derive(Clone)]
struct StorybookMcp {
    app: AppHandle,
    tool_router: ToolRouter<Self>,
    read_evidence: Arc<Mutex<PageReadEvidence>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ToolScope {
    workspace_id: String,
    revision: String,
    language: String,
}

impl ToolScope {
    fn new(workspace_id: String, revision: String, language: String) -> Result<Self, String> {
        if !valid_id(&workspace_id, 128) {
            return Err("PROJECT_CHANGED".to_string());
        }
        if revision.is_empty() || revision.len() > 128 || revision.contains('\0') {
            return Err("STORYBOOK_EDITOR_REVISION_REQUIRED".to_string());
        }
        if !valid_id(&language, 80) {
            return Err("STORYBOOK_EDITOR_LANGUAGE_REQUIRED".to_string());
        }
        Ok(Self {
            workspace_id,
            revision,
            language,
        })
    }

    fn take(args: &mut Map<String, Value>) -> Result<Self, String> {
        let mut take = |key: &str, error: &str| {
            args.remove(key)
                .and_then(|value| value.as_str().map(str::to_owned))
                .ok_or_else(|| error.to_owned())
        };
        Self::new(
            take("workspace_id", "PROJECT_CHANGED")?,
            take(
                "expected_last_modified",
                "STORYBOOK_EDITOR_REVISION_REQUIRED",
            )?,
            take("language", "STORYBOOK_EDITOR_LANGUAGE_REQUIRED")?,
        )
    }

    fn verify(&self, context: &Value) -> Result<(), String> {
        if context["workspaceId"].as_str() != Some(self.workspace_id.as_str()) {
            return Err("PROJECT_CHANGED".to_string());
        }
        if context["lastModified"].as_str() != Some(self.revision.as_str()) {
            return Err("STALE_PROJECT_STATE".to_string());
        }
        if context["language"].as_str() != Some(self.language.as_str()) {
            return Err("STORYBOOK_EDITOR_LANGUAGE_CHANGED".to_string());
        }
        Ok(())
    }

    fn from_context(context: &Value) -> Result<Self, String> {
        Self::new(
            context["workspaceId"]
                .as_str()
                .ok_or("STORYBOOK_EDITOR_REPLY_INVALID")?
                .to_owned(),
            context["lastModified"]
                .as_str()
                .ok_or("STORYBOOK_EDITOR_REPLY_INVALID")?
                .to_owned(),
            context["language"]
                .as_str()
                .ok_or("STORYBOOK_EDITOR_REPLY_INVALID")?
                .to_owned(),
        )
    }
}

#[derive(Default)]
struct PageReadEvidence {
    scope: Option<ToolScope>,
    originals: HashSet<String>,
    previews: HashSet<String>,
}

impl PageReadEvidence {
    fn record(&mut self, scope: &ToolScope, ids: &[String], rendered: bool) {
        if self.scope.as_ref() != Some(scope) {
            self.scope = Some(scope.clone());
            self.originals.clear();
            self.previews.clear();
        }
        let set = if rendered {
            &mut self.previews
        } else {
            &mut self.originals
        };
        set.extend(ids.iter().cloned());
    }

    fn for_scope(&self, scope: &ToolScope) -> (Vec<String>, Vec<String>) {
        if self.scope.as_ref() != Some(scope) {
            return (vec![], vec![]);
        }
        (
            self.originals.iter().cloned().collect(),
            self.previews.iter().cloned().collect(),
        )
    }
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct WorkspaceInput {
    workspace_id: String,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct LanguageInput {
    workspace_id: String,
    /// BCP 47 content language. Omit to use the project's default language.
    language: Option<String>,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct ReplaceStoryScriptInput {
    workspace_id: String,
    /// The last_modified value returned by a preceding read.
    expected_last_modified: String,
    /// BCP 47 content language. Omit to use the project's default language.
    language: Option<String>,
    /// The complete replacement script, including all page tags.
    script: String,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct PageIndexInput {
    workspace_id: String,
    /// BCP 47 content language. Omit to use the project's default language.
    language: Option<String>,
    /// Zero-based editor page index. The cover is page 0.
    page_index: usize,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetPageTextPositionInput {
    workspace_id: String,
    /// The last_modified value returned by a preceding read.
    expected_last_modified: String,
    /// BCP 47 content language. Omit to use the project's default language.
    language: Option<String>,
    /// Zero-based editor page index. The cover is page 0.
    page_index: usize,
    /// Horizontal text offset in canvas pixels.
    offset_x: f64,
    /// Vertical text offset in canvas pixels.
    offset_y: f64,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct EditorPreviewInput {
    /// The workspaceId returned by get_editor_context.
    workspace_id: String,
    /// The lastModified returned by get_editor_context.
    expected_last_modified: String,
    /// The active language returned by get_editor_context.
    language: String,
    /// A stable page id from the context. Omit to preview the selected page.
    page_id: Option<String>,
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct EditorEditInput {
    /// The workspaceId returned by get_editor_context.
    workspace_id: String,
    /// The lastModified returned by get_editor_context.
    expected_last_modified: String,
    /// The active language returned by get_editor_context.
    language: String,
    /// Editor actions with type paginate, edit, style, illustrate, or select. Use pageId from the context and use edit for reversible page typography and image adjustments.
    actions: Vec<Value>,
}

#[derive(Serialize, schemars::JsonSchema)]
struct ProjectOverviewOutput {
    workspace_id: String,
    project_name: String,
    last_modified: String,
    page_count: usize,
    canvas_width: u32,
    canvas_height: u32,
    default_language: String,
    languages: Vec<String>,
}

#[derive(Serialize, schemars::JsonSchema)]
struct StoryScriptOutput {
    workspace_id: String,
    language: String,
    script: String,
    last_modified: String,
}

#[derive(Serialize, schemars::JsonSchema)]
struct PageLayoutOutput {
    workspace_id: String,
    language: String,
    page_index: usize,
    image_filename: String,
    offset_x: f64,
    offset_y: f64,
    text_color: Option<String>,
    last_modified: String,
}

#[derive(Serialize, schemars::JsonSchema)]
struct MutationOutput {
    workspace_id: String,
    success: bool,
    last_modified: String,
}

pub(crate) fn tool_error(error: String) -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(error)])
}

fn requires_editor_scope(name: &str) -> bool {
    !matches!(
        name,
        "get_editor_context" | "describe_editor_tools" | "get_editor_history"
    )
}

pub(crate) fn legacy_project_tool(name: &str) -> bool {
    matches!(
        name,
        "get_project_overview"
            | "get_story_script"
            | "replace_story_script"
            | "get_page_layout"
            | "set_page_text_position"
    )
}

pub(crate) fn legacy_mutation(name: &str) -> bool {
    matches!(name, "replace_story_script" | "set_page_text_position")
}

fn mcp_specification(mut specification: Value, full: bool) -> Value {
    let name = specification["name"].as_str().expect("catalog tool name");
    let mut description = specification["description"]
        .as_str()
        .expect("catalog description")
        .to_owned();
    let mut schema = specification["inputSchema"].clone();
    let read_only = editor_tools::is_read_tool(name);
    if name == "get_editor_history" {
        description.push_str(" External MCP has no internal editor conversation history; this read-only tool returns availability metadata.");
    }
    if name == "restyle_illustration" {
        description.push_str(" For attachment style, list the exact allowed workspace image basenames in both attachments and styleAttachmentFilenames for this call.");
    }
    if name == "get_editor_context" {
        schema["properties"]["workspace_id"] = json!({"type":"string","description":"Optional workspace_id from list_open_projects. Omit to use the project bound to this MCP session."});
        description.push_str(" Pass workspace_id for a direct read of a specific open book, or select_project to bind the session.");
    }
    if requires_editor_scope(name) {
        description.push_str(
            " Pass workspace_id, expected_last_modified and language from get_editor_context.",
        );
        for (key, field) in [
            ("workspace_id", "The workspaceId from get_editor_context."),
            (
                "expected_last_modified",
                "The lastModified from get_editor_context.",
            ),
            (
                "language",
                "The active content language from get_editor_context.",
            ),
        ] {
            schema["properties"][key] = json!({"type":"string","description":field});
            schema["required"]
                .as_array_mut()
                .expect("catalog required fields")
                .push(json!(key));
        }
        if !read_only {
            let mut attachments = editor_tools::attachment_filenames_schema();
            attachments["description"] = json!("Explicit one-time workspace reference asset filenames for this operation, when applicable.");
            if !full {
                editor_tools::compact_schema(&mut attachments);
            }
            schema["properties"]["attachments"] = attachments;
        }
    }
    specification["description"] = json!(description);
    specification["inputSchema"] = schema;
    specification
}

fn shared_mcp_tool(specification: Value) -> Tool {
    let specification = mcp_specification(specification, false);
    let name = specification["name"].as_str().expect("catalog tool name");
    let read_only = editor_tools::is_read_tool(name);
    let destructive = matches!(
        name,
        "edit_pages"
            | "edit_cover"
            | "edit_script_structure"
            | "generate_page"
            | "set_page_layout"
            | "edit_page_regions"
            | "generate_region"
            | "edit_character"
            | "extract_characters"
            | "set_style"
            | "save_style_references"
            | "apply_style_profile"
    );
    let annotations = ToolAnnotations::from_raw(
        None,
        Some(read_only),
        Some(destructive),
        Some(read_only),
        Some(false),
    );
    let mut tool = Tool::new(
        name.to_owned(),
        specification["description"]
            .as_str()
            .expect("catalog description")
            .to_owned(),
        specification["inputSchema"]
            .as_object()
            .expect("catalog input schema")
            .clone(),
    )
    .with_annotations(annotations);
    if !matches!(name, "get_page_images" | "get_region_image") {
        tool = tool.with_raw_output_schema(Arc::new(
            json!({"type":"object"}).as_object().unwrap().clone(),
        ));
    }
    tool
}

pub(crate) fn describe_mcp_tools(names: &[String]) -> Result<Value, String> {
    let definitions = editor_tools::describe_editor_tools(names)?;
    let tools: Vec<_> = definitions["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .cloned()
        .map(|definition| mcp_specification(definition, true))
        .collect();
    Ok(json!({"tools":tools}))
}

pub(crate) fn external_history_unavailable() -> Value {
    json!({"available":false,"reason":"EXTERNAL_MCP_HAS_NO_EDITOR_HISTORY","entries":[],
        "oldestSeq":null,"latestSeq":null,"nextAfterSeq":null})
}

pub(crate) fn external_tool_catalog() -> Vec<Tool> {
    let mut tools = StorybookMcp::catalog_router().list_all();
    for tool in &mut tools {
        if legacy_project_tool(&tool.name) {
            // Legacy public calls still use the session's selected project.
            // The private peer receives an explicit workspace guard injected
            // by the broker, which is deliberately absent from this schema.
            let schema = Arc::make_mut(&mut tool.input_schema);
            if let Some(properties) = schema.get_mut("properties").and_then(Value::as_object_mut) {
                properties.remove("workspace_id");
            }
            if let Some(required) = schema.get_mut("required").and_then(Value::as_array_mut) {
                required.retain(|field| field != "workspace_id");
            }
            let description = tool.description.as_deref().unwrap_or_default();
            tool.description = Some(format!("{description} Uses the project bound by select_project or the single-project read.").into());
        }
    }
    tools
}

fn context_page<'a>(context: &'a Value, id: &str) -> Option<&'a Value> {
    context["pages"]
        .as_array()?
        .iter()
        .find(|page| page["id"].as_str() == Some(id))
}

fn can_read_context_page_image(context: &Value, id: &str, rendered: bool) -> bool {
    valid_id(id, 96)
        && context_page(context, id)
            .is_some_and(|page| rendered || page["hasImage"] == true && page["composed"] != true)
}

fn image_content(items: Vec<Value>) -> Result<Vec<ContentBlock>, String> {
    items
        .into_iter()
        .map(|item| match item["type"].as_str() {
            Some("text") => Ok(ContentBlock::text(
                item["text"]
                    .as_str()
                    .ok_or("STORYBOARD_REFERENCE_INVALID")?,
            )),
            Some("image") => {
                let png = item["url"]
                    .as_str()
                    .and_then(|url| url.strip_prefix("data:image/png;base64,"))
                    .ok_or("STORYBOARD_REFERENCE_INVALID")?;
                Ok(ContentBlock::image(png, "image/png"))
            }
            _ => Err("STORYBOARD_REFERENCE_INVALID".to_owned()),
        })
        .collect()
}

fn take_expected_workspace(arguments: &mut Map<String, Value>) -> Result<String, String> {
    arguments
        .remove("workspace_id")
        .and_then(|value| {
            value
                .as_str()
                .filter(|id| valid_id(id, 128))
                .map(str::to_owned)
        })
        .ok_or_else(|| "PROJECT_CHANGED".to_owned())
}

impl StorybookMcp {
    fn catalog_router() -> ToolRouter<Self> {
        let mut router = Self::tool_router();
        for specification in editor_tools::tool_specs() {
            let attr = shared_mcp_tool(specification);
            router.add_route(ToolRoute::new_dyn(attr, |context| {
                let service: &StorybookMcp = context.service;
                let name = context.name.into_owned();
                let arguments = context.arguments.unwrap_or_default();
                Box::pin(async move {
                    Ok(service
                        .call_shared_tool(&name, arguments)
                        .await
                        .unwrap_or_else(tool_error))
                })
            }));
        }
        router
    }

    async fn current_context(
        &self,
        workspace_id: &str,
        scope: Option<&ToolScope>,
    ) -> Result<(Value, ProjectState), String> {
        let mut context = Value::Object(
            live_editor_request(
                &self.app,
                EditorRequestKind::Context,
                Some(workspace_id),
                scope.map(|scope| scope.revision.as_str()),
                scope.map(|scope| scope.language.as_str()),
                None,
            )
            .await?,
        );
        if context["workspaceId"].as_str() != Some(workspace_id) {
            return Err("PROJECT_CHANGED".into());
        }
        if let Some(scope) = scope {
            scope.verify(&context)?;
        }
        let captured_scope = ToolScope::from_context(&context)?;
        let state = self.checked_project_state(&captured_scope)?;
        annotate_editor_page_facts(&state, &mut context)?;
        Ok((context, state))
    }

    fn checked_project_state(&self, scope: &ToolScope) -> Result<ProjectState, String> {
        let snapshot =
            project_operations::active_project_for_workspace(&self.app, &scope.workspace_id)?;
        if snapshot.state.last_modified != scope.revision {
            return Err("STALE_PROJECT_STATE".to_string());
        }
        Ok(snapshot.state)
    }

    fn record_page_reads(
        &self,
        scope: &ToolScope,
        ids: &[String],
        rendered: bool,
    ) -> Result<(), String> {
        self.read_evidence
            .lock()
            .map_err(|_| "STORYBOOK_EDITOR_UNAVAILABLE")?
            .record(scope, ids, rendered);
        Ok(())
    }

    async fn rendered_page(&self, scope: &ToolScope, id: &str) -> Result<ContentBlock, String> {
        let result = live_editor_request(
            &self.app,
            EditorRequestKind::Preview,
            Some(&scope.workspace_id),
            Some(&scope.revision),
            Some(&scope.language),
            Some(id),
        )
        .await?;
        let url = result
            .get("dataUrl")
            .and_then(Value::as_str)
            .ok_or("STORYBOARD_PREVIEW_INVALID")?;
        Ok(ContentBlock::image(preview_png(url)?, "image/png"))
    }

    async fn read_page_images(
        &self,
        scope: &ToolScope,
        context: &Value,
        ids: &[String],
        rendered: bool,
    ) -> Result<Vec<ContentBlock>, String> {
        if !rendered
            && ids
                .iter()
                .any(|id| context_page(context, id).is_some_and(|page| page["composed"] == true))
        {
            return Err("REGION_IMAGE_REQUIRED".to_owned());
        }
        if ids
            .iter()
            .any(|id| !can_read_context_page_image(context, id, rendered))
        {
            return Err("STORYBOARD_PAGE_INVALID".to_string());
        }
        let mut images = Vec::new();
        if rendered {
            for id in ids {
                images.push(ContentBlock::text(format!(
                    "Rendered page preview including editor layout. Page ID: {id}"
                )));
                images.push(self.rendered_page(scope, id).await?);
            }
        } else {
            let workspace =
                project_storage::get_workspace_dir_for_active(&self.app, &scope.workspace_id)?;
            let revision = scope.revision.clone();
            let language = scope.language.clone();
            let page_ids = ids.to_vec();
            let items: Vec<Value> = tauri::async_runtime::spawn_blocking(move || {
                let filenames = chat_page_sources(&workspace, &revision, &language, &page_ids)?;
                let mut originals = Vec::new();
                for (id, filename) in page_ids.into_iter().zip(filenames) {
                    // An individually labeled original preserves its own normalized crop coordinates.
                    originals.extend(prepare_chat_reference_images(
                        &workspace,
                        &[],
                        &[(id, filename)],
                    )?);
                }
                Ok::<_, String>(originals)
            })
            .await
            .map_err(|_| "STORYBOARD_REFERENCE_INVALID")??;
            images.extend(image_content(items)?);
            self.checked_project_state(scope)?;
        }
        self.record_page_reads(scope, ids, rendered)?;
        Ok(images)
    }

    async fn read_region_image(
        &self,
        scope: &ToolScope,
        context: &Value,
        page_id: &str,
        region_id: &str,
        candidate_id: Option<&str>,
    ) -> Result<Vec<ContentBlock>, String> {
        let region = editor_region(context, page_id, region_id)
            .filter(|region| region["kind"] == "image")
            .ok_or("REGION_NOT_FOUND")?;
        let candidate = if let Some(id) = candidate_id {
            Some((
                id,
                review_candidate(context, page_id, Some(region_id), id)
                    .and_then(|candidate| candidate["candidateImage"].as_str())
                    .ok_or("INVALID_PAGE_CANDIDATE_BASIS")?,
            ))
        } else {
            if region["hasImage"] != true {
                return Err("STORYBOARD_REFERENCE_MISSING".to_owned());
            }
            None
        };
        let workspace =
            project_storage::get_workspace_dir_for_active(&self.app, &scope.workspace_id)?;
        let items = prepare_inspected_region_image(
            &workspace,
            &scope.revision,
            &scope.language,
            page_id,
            region_id,
            candidate,
        )
        .await?;
        self.checked_project_state(scope)?;
        image_content(items)
    }

    fn read_manuscript(
        scope: &ToolScope,
        state: &ProjectState,
        source: ManuscriptSource,
        offset: usize,
        limit: usize,
    ) -> Result<Value, String> {
        let manuscript = match source {
            ManuscriptSource::Stored => state
                .storyboard
                .as_ref()
                .map(|board| board.source.as_str())
                .filter(|text| !text.is_empty()),
            ManuscriptSource::Attached => None,
        };
        let mut result = editor_tools::manuscript_chunk(source, manuscript, offset, limit)?;
        result["workspaceId"] = json!(scope.workspace_id);
        result["lastModified"] = json!(scope.revision);
        result["language"] = json!(scope.language);
        if source == ManuscriptSource::Attached {
            result["reason"] = json!("EXTERNAL_MCP_HAS_NO_ATTACHED_MANUSCRIPT");
        }
        Ok(result)
    }

    async fn execute_plan(
        &self,
        scope: &ToolScope,
        context: &Value,
        state: &ProjectState,
        plan: Value,
        mut attachments: Vec<String>,
    ) -> Result<Map<String, Value>, String> {
        let workspace =
            project_storage::get_workspace_dir_for_active(&self.app, &scope.workspace_id)?;
        if let Some(references) = plan.get("styleReferences").or_else(|| {
            plan.get("styleDesign")
                .and_then(|design| design.get("references"))
        }) {
            let selected = references["attachmentFilenames"]
                .as_array()
                .ok_or("STORYBOARD_REFERENCE_INVALID")?;
            for filename in selected {
                let filename = filename.as_str().ok_or("STORYBOARD_REFERENCE_INVALID")?;
                if !attachments.iter().any(|existing| existing == filename) {
                    attachments.push(filename.to_owned());
                }
            }
            let page_ids: Vec<String> = serde_json::from_value(references["pageIds"].clone())
                .map_err(|_| "STORYBOARD_REFERENCE_INVALID")?;
            style_page_sources(&workspace, &scope.revision, &scope.language, &page_ids)?;
        }
        validate_attachment_names(&attachments)?;
        for filename in &attachments {
            reference_path(&workspace, filename)?;
        }
        let (originals, previews) = self
            .read_evidence
            .lock()
            .map_err(|_| "STORYBOOK_EDITOR_UNAVAILABLE")?
            .for_scope(scope);
        let validated = resolve_tool_plan_for_mcp(
            plan,
            context,
            &originals,
            &previews,
            &attachments,
            project_can_paginate(state, context),
            state,
        )?;
        live_studio_tool_request(
            &self.app,
            &scope.workspace_id,
            &scope.revision,
            &scope.language,
            StudioToolPayload {
                plan: &validated,
                attachments: (!attachments.is_empty()).then_some(attachments.as_slice()),
                source: None,
                message: None,
                target: None,
                page_feedback: None,
            },
        )
        .await
    }

    async fn call_shared_tool(
        &self,
        name: &str,
        mut arguments: Map<String, Value>,
    ) -> Result<CallToolResult, String> {
        if !requires_editor_scope(name) {
            let workspace_id = if name == "get_editor_context" {
                Some(take_expected_workspace(&mut arguments)?)
            } else {
                None
            };
            return match editor_tools::parse_tool_call(name, &Value::Object(arguments))? {
                EditorToolCall::Context(request) => {
                    let (mut context, state) = self
                        .current_context(workspace_id.as_deref().ok_or("PROJECT_CHANGED")?, None)
                        .await?;
                    context["canPaginate"] = json!(project_can_paginate(&state, &context));
                    context["storedManuscriptAvailable"] = json!(state
                        .storyboard
                        .as_ref()
                        .is_some_and(|board| !board.source.is_empty()));
                    Ok(CallToolResult::structured(project_editor_context(
                        &context, &request,
                    )?))
                }
                EditorToolCall::DescribeTools { names } => {
                    Ok(CallToolResult::structured(describe_mcp_tools(&names)?))
                }
                EditorToolCall::History { .. } => {
                    Ok(CallToolResult::structured(external_history_unavailable()))
                }
                _ => Err("STUDIO_TOOL_UNKNOWN".into()),
            };
        }
        let scope = ToolScope::take(&mut arguments)?;
        let attachments = if !editor_tools::is_read_tool(name) {
            arguments
                .remove("attachments")
                .map(serde_json::from_value::<Vec<String>>)
                .transpose()
                .map_err(|_| "STORYBOARD_REFERENCE_INVALID")?
                .unwrap_or_default()
        } else {
            vec![]
        };
        let call = editor_tools::parse_tool_call(name, &Value::Object(arguments))?;
        let (context, state) = self
            .current_context(&scope.workspace_id, Some(&scope))
            .await?;
        match call {
            EditorToolCall::PageImages { page_ids, rendered } => Ok(CallToolResult::success(
                self.read_page_images(&scope, &context, &page_ids, rendered)
                    .await?,
            )),
            EditorToolCall::RegionImage {
                page_id,
                region_id,
                candidate_id,
            } => Ok(CallToolResult::success(
                self.read_region_image(
                    &scope,
                    &context,
                    &page_id,
                    &region_id,
                    candidate_id.as_deref(),
                )
                .await?,
            )),
            EditorToolCall::Manuscript {
                source,
                offset,
                limit,
            } => Ok(CallToolResult::structured(Self::read_manuscript(
                &scope, &state, source, offset, limit,
            )?)),
            EditorToolCall::Plan(plan) => Ok(CallToolResult::structured(Value::Object(
                self.execute_plan(&scope, &context, &state, plan, attachments)
                    .await?,
            ))),
            EditorToolCall::Style(operation) => {
                let outcome = crate::style_fit::execute_style_tool(
                    &self.app,
                    crate::style_fit::StyleToolContext {
                        workspace_id: &scope.workspace_id,
                        revision: &scope.revision,
                        language: &scope.language,
                        attachments: &attachments,
                        current_codex_model: None,
                    },
                    operation,
                )
                .await?;
                match outcome {
                    crate::style_fit::StyleToolResult::Receipt(receipt) => {
                        Ok(CallToolResult::structured(receipt))
                    }
                    crate::style_fit::StyleToolResult::DeferredPlan(plan) => {
                        Ok(CallToolResult::structured(Value::Object(
                            self.execute_plan(&scope, &context, &state, plan, attachments)
                                .await?,
                        )))
                    }
                }
            }
            EditorToolCall::Context(_)
            | EditorToolCall::DescribeTools { .. }
            | EditorToolCall::History { .. } => Err("STUDIO_TOOL_UNKNOWN".to_string()),
        }
    }
}

#[tool_router]
impl StorybookMcp {
    fn new(app: AppHandle) -> Self {
        Self {
            app,
            tool_router: Self::catalog_router(),
            read_evidence: Arc::new(Mutex::new(PageReadEvidence::default())),
        }
    }

    #[tool(
        name = "preview_editor_page",
        description = "Render the current edited page with illustration and text as a PNG at the revision returned by get_editor_context. Pass page_id or use the selected page.",
        annotations(
            title = "Preview editor page",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn preview_editor_page(
        &self,
        Parameters(input): Parameters<EditorPreviewInput>,
    ) -> Result<CallToolResult, CallToolResult> {
        let scope = ToolScope::new(
            input.workspace_id,
            input.expected_last_modified,
            input.language,
        )
        .map_err(tool_error)?;
        let (context, _) = self
            .current_context(&scope.workspace_id, Some(&scope))
            .await
            .map_err(tool_error)?;
        let id = input
            .page_id
            .as_deref()
            .or_else(|| context["selectedPageId"].as_str())
            .ok_or_else(|| tool_error("STUDIO_NO_PAGE_SELECTED".to_string()))?;
        if !valid_id(id, 96) || context_page(&context, id).is_none() {
            return Err(tool_error("STORYBOARD_PAGE_INVALID".to_string()));
        }
        let image = self.rendered_page(&scope, id).await.map_err(tool_error)?;
        self.record_page_reads(&scope, &[id.to_owned()], true)
            .map_err(tool_error)?;
        Ok(CallToolResult::success(vec![image]))
    }

    #[tool(
        name = "edit_storybook",
        description = "Compatibility alias for canonical editor tools. Flat actions: paginate, edit, style, layout, regions, illustrate or select. Sparse edit fields include textLayer, bodyDefault, fontFamily, backdropFeather, imageOffsetX/Y, resetImage, hideText, clearContent; regions support auto_height. Ordinary same-page drawings require distinct regionId values. Existing artwork revisions default to two total attempts with visual checks. Blank artwork draws once by default, or three times when automatic review is explicitly requested without a count. For an explicit single-target attempt budget use autoRefine.maxAttempts (1–5 images including the first). The editor stages reviewed candidates for adoption. Prefer the canonical tools.",
        annotations(
            title = "Edit storybook",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn edit_storybook(
        &self,
        Parameters(input): Parameters<EditorEditInput>,
    ) -> Result<Json<Map<String, Value>>, CallToolResult> {
        let plan = editor_tools::parse_legacy_batch(&input.actions).map_err(tool_error)?;
        let scope = ToolScope::new(
            input.workspace_id,
            input.expected_last_modified,
            input.language,
        )
        .map_err(tool_error)?;
        let (context, state) = self
            .current_context(&scope.workspace_id, Some(&scope))
            .await
            .map_err(tool_error)?;
        self.execute_plan(&scope, &context, &state, plan, vec![])
            .await
            .map(Json)
            .map_err(tool_error)
    }

    #[tool(
        name = "get_project_overview",
        description = "Read the active Storybook project name, revision, page count, and canvas size.",
        annotations(
            title = "Get project overview",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    fn get_project_overview(
        &self,
        Parameters(input): Parameters<WorkspaceInput>,
    ) -> Result<Json<ProjectOverviewOutput>, CallToolResult> {
        let snapshot =
            project_operations::active_project_for_workspace(&self.app, &input.workspace_id)
                .map_err(tool_error)?;
        let default_language = snapshot.state.default_language_tag();
        let mut languages: Vec<_> = snapshot.state.languages.keys().cloned().collect();
        languages.sort();
        if languages.is_empty() {
            languages.push(default_language.clone());
        }
        Ok(Json(ProjectOverviewOutput {
            workspace_id: snapshot.workspace_id,
            project_name: snapshot.state.project_name,
            last_modified: snapshot.state.last_modified,
            page_count: snapshot.state.visible_images.len(),
            canvas_width: snapshot.state.canvas_width,
            canvas_height: snapshot.state.canvas_height,
            default_language,
            languages,
        }))
    }

    #[tool(
        name = "get_story_script",
        description = "Read one complete content-language story script and its revision token.",
        annotations(
            title = "Get story script",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    fn get_story_script(
        &self,
        Parameters(input): Parameters<LanguageInput>,
    ) -> Result<Json<StoryScriptOutput>, CallToolResult> {
        let snapshot =
            project_operations::active_project_for_workspace(&self.app, &input.workspace_id)
                .map_err(tool_error)?;
        let language = input
            .language
            .unwrap_or_else(|| snapshot.state.default_language_tag());
        Ok(Json(StoryScriptOutput {
            workspace_id: snapshot.workspace_id,
            language: language.clone(),
            script: snapshot
                .state
                .story_script(Some(&language))
                .map_err(tool_error)?
                .to_string(),
            last_modified: snapshot.state.last_modified,
        }))
    }

    #[tool(
        name = "replace_story_script",
        description = "Revise wording in one content-language script while retaining its page structure and caption tags. For page count or order changes, apply the complete formatted script in the editor. Read the script first and pass its exact last_modified value.",
        annotations(
            title = "Replace story script",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    fn replace_story_script(
        &self,
        Parameters(input): Parameters<ReplaceStoryScriptInput>,
    ) -> Result<Json<MutationOutput>, CallToolResult> {
        let manager = self.app.state::<ProjectManager>();
        let snapshot = project_operations::replace_story_script(
            &self.app,
            &manager,
            &input.workspace_id,
            &input.expected_last_modified,
            input.language,
            input.script,
            "mcp",
        )
        .map_err(tool_error)?;
        Ok(Json(MutationOutput {
            workspace_id: snapshot.workspace_id,
            success: true,
            last_modified: snapshot.state.last_modified,
        }))
    }

    #[tool(
        name = "get_page_layout",
        description = "Read an editor page's image and page-specific text position.",
        annotations(
            title = "Get page layout",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    fn get_page_layout(
        &self,
        Parameters(input): Parameters<PageIndexInput>,
    ) -> Result<Json<PageLayoutOutput>, CallToolResult> {
        let snapshot =
            project_operations::active_project_for_workspace(&self.app, &input.workspace_id)
                .map_err(tool_error)?;
        let image_filename = snapshot
            .state
            .visible_images
            .get(input.page_index)
            .cloned()
            .ok_or_else(|| tool_error(format!("PAGE_OUT_OF_RANGE: {}", input.page_index)))?;
        let language = input
            .language
            .unwrap_or_else(|| snapshot.state.default_language_tag());
        let page_override = snapshot
            .state
            .page_text_override(Some(&language), input.page_index)
            .map_err(tool_error)?;
        let shared = snapshot
            .state
            .language(Some(&language))
            .map(|language| &language.inner_text_settings)
            .or(snapshot.state.inner_text_settings.as_ref());

        Ok(Json(PageLayoutOutput {
            workspace_id: snapshot.workspace_id,
            language,
            page_index: input.page_index,
            image_filename,
            offset_x: page_override
                .offset_x
                .unwrap_or_else(|| shared.map_or(0.0, |settings| settings.offset_x)),
            offset_y: page_override
                .offset_y
                .unwrap_or_else(|| shared.map_or(0.0, |settings| settings.offset_y)),
            text_color: page_override.text_color,
            last_modified: snapshot.state.last_modified,
        }))
    }

    #[tool(
        name = "set_page_text_position",
        description = "Set the page-specific text position in canvas pixels. Read the page first and pass its exact last_modified value.",
        annotations(
            title = "Set page text position",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    fn set_page_text_position(
        &self,
        Parameters(input): Parameters<SetPageTextPositionInput>,
    ) -> Result<Json<MutationOutput>, CallToolResult> {
        let manager = self.app.state::<ProjectManager>();
        let snapshot = project_operations::set_page_text_position(
            &self.app,
            &manager,
            &input.workspace_id,
            &input.expected_last_modified,
            input.language,
            input.page_index,
            input.offset_x,
            input.offset_y,
            "mcp",
        )
        .map_err(tool_error)?;
        Ok(Json(MutationOutput {
            workspace_id: snapshot.workspace_id,
            success: true,
            last_modified: snapshot.state.last_modified,
        }))
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for StorybookMcp {
    fn get_info(&self) -> ServerInfo {
        ServerInfo::new(
            ServerCapabilities::builder()
                .enable_resources()
                .enable_tools()
                .build(),
        )
        .with_server_info(
            Implementation::new("storybook-co-editor", env!("CARGO_PKG_VERSION"))
                .with_title("Storybook Co-Editor")
                .with_description("Private tools for one scoped Storybook editor instance."),
        )
        .with_instructions(
            "Use get_editor_context for current editor facts and stable IDs. It defaults to selected-page text/scene and a compact book index. Request the needed parts and pageIds or use scope=book; all/book explicitly reads the complete context. Query fonts only as needed. Pass workspaceId, lastModified and language as workspace_id, expected_last_modified and language to scoped tools. describe_editor_tools returns full definitions without a project scope. Use get_page_images for visual context and get_manuscript for stored-source segments (continue with nextOffset). The internal editor chat history is unavailable to external MCP clients. Editor tools return an application, review, queue, navigation or clarification receipt; read again after a conflict. Legacy tools remain available.",
        )
    }

    fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> impl Future<Output = Result<ListResourcesResult, McpError>> + Send + '_ {
        // The external broker enumerates scoped resources. The private service
        // accepts only resource URIs carrying an expected workspace ID.
        ready(Ok(ListResourcesResult::with_all_items(vec![])))
    }

    fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> impl Future<Output = Result<ReadResourceResult, McpError>> + Send + '_ {
        let result = (|| {
            let (workspace_id, kind) = parse_project_resource(&request.uri)
                .map_err(|error| McpError::invalid_params(error, None))?;
            let workspace_id =
                workspace_id.ok_or_else(|| McpError::invalid_params("PROJECT_CHANGED", None))?;
            let snapshot =
                project_operations::active_project_for_workspace(&self.app, workspace_id)
                    .map_err(|error| McpError::internal_error(error, None))?;
            let text = match kind {
                ProjectResourceKind::State => serde_json::to_string_pretty(&snapshot)
                    .map_err(|error| McpError::internal_error(error.to_string(), None))?,
                ProjectResourceKind::Story => serde_json::to_string_pretty(&serde_json::json!({
                    "workspace_id": snapshot.workspace_id,
                    "language": snapshot.state.default_language_tag(),
                    "script": snapshot.state.story_script(None)
                        .map_err(|error| McpError::internal_error(error, None))?,
                    "last_modified": snapshot.state.last_modified,
                }))
                .map_err(|error| McpError::internal_error(error.to_string(), None))?,
            };
            Ok(ReadResourceResult::new(vec![ResourceContents::text(
                text,
                request.uri,
            )
            .with_mime_type("application/json")]))
        })();
        ready(result)
    }
}

fn shared_data_path(app: &AppHandle, filename: &str) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    Ok(directory.join(filename))
}

fn token_path(app: &AppHandle) -> Result<PathBuf, String> {
    shared_data_path(app, TOKEN_FILENAME)
}

fn is_valid_token(token: &str) -> bool {
    token.len() == 64 && token.chars().all(|character| character.is_ascii_hexdigit())
}

fn generate_access_token() -> String {
    let mut bytes = [0_u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn read_regular_file(path: &Path, max_bytes: u64) -> Result<Option<Vec<u8>>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_file() && metadata.len() <= max_bytes => {
            fs::read(path)
                .map(Some)
                .map_err(|_| "MCP_STORAGE_FAILED".into())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        _ => Err("MCP_STORAGE_FAILED".into()),
    }
}

fn read_token(path: &Path) -> Result<Option<String>, String> {
    let Some(bytes) = read_regular_file(path, 128)? else {
        return Ok(None);
    };
    let token = String::from_utf8(bytes).map_err(|_| "MCP_TOKEN_INVALID")?;
    let trimmed = token.trim();
    if !is_valid_token(trimmed) {
        return Err("MCP_TOKEN_INVALID".into());
    }
    secure_token_file(path)?;
    Ok(Some(trimmed.to_owned()))
}

fn load_or_create_token_at(path: &Path) -> Result<String, String> {
    let _lock = app_instance::lock_file(&path.with_extension("lock"))?;
    match read_token(path) {
        Ok(Some(token)) => return Ok(token),
        Ok(None) => (),
        Err(error) if error == "MCP_TOKEN_INVALID" => (),
        Err(error) => return Err(error),
    }
    let token = generate_access_token();
    write_token_atomically(path, &token)?;
    Ok(token)
}

fn rotate_token_at(path: &Path) -> Result<String, String> {
    let _lock = app_instance::lock_file(&path.with_extension("lock"))?;
    // A deliberate rotation can recover a malformed regular token file, but
    // must never follow a symlink or overwrite an unrelated special file.
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_file() => (),
        Err(error) if error.kind() == ErrorKind::NotFound => (),
        _ => return Err("MCP_STORAGE_FAILED".into()),
    }
    let token = generate_access_token();
    write_token_atomically(path, &token)?;
    Ok(token)
}

fn tokens_match(expected: &str, supplied: &str) -> bool {
    let expected = Sha256::digest(expected.as_bytes());
    let supplied = Sha256::digest(supplied.as_bytes());
    expected
        .iter()
        .zip(supplied.iter())
        .fold(0u8, |different, (a, b)| different | (a ^ b))
        == 0
}

fn token_matches_at(path: &Path, supplied: &str) -> bool {
    if !is_valid_token(supplied) {
        return false;
    }
    let Ok(_lock) = app_instance::lock_file(&path.with_extension("lock")) else {
        return false;
    };
    read_token(path)
        .ok()
        .flatten()
        .is_some_and(|expected| tokens_match(&expected, supplied))
}

fn write_token_atomically(path: &Path, token: &str) -> Result<(), String> {
    if !is_valid_token(token) {
        return Err("MCP_TOKEN_ROTATION_FAILED".to_string());
    }
    write_private_file_atomically(path, token.as_bytes())
}

fn write_private_file_atomically(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let directory = path.parent().ok_or("MCP_STORAGE_FAILED")?;
    let filename = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("MCP_STORAGE_FAILED")?;
    let temporary_path = directory.join(format!(
        ".{filename}.{}.{}",
        std::process::id(),
        &generate_access_token()[..16]
    ));
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options
            .open(&temporary_path)
            .map_err(|error| error.to_string())?;
        file.write_all(bytes).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
        fs::rename(&temporary_path, path).map_err(|error| error.to_string())?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary_path);
    }
    result
}

#[cfg(unix)]
fn secure_token_file(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|error| error.to_string())
}

#[cfg(not(unix))]
fn secure_token_file(_path: &Path) -> Result<(), String> {
    Ok(())
}

async fn require_token(
    State(app): State<AppHandle>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let supplied = request
        .headers()
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::to_owned);
    // All brokers observe the persisted credential; another window can rotate
    // it without leaving a surviving listener accepting the old value.
    let authorized = if let Some(token) = supplied {
        tokio::task::spawn_blocking(move || {
            token_path(&app).is_ok_and(|path| token_matches_at(&path, &token))
        })
        .await
        .unwrap_or(false)
    } else {
        false
    };
    if !authorized {
        return (StatusCode::UNAUTHORIZED, "Missing or invalid bearer token").into_response();
    }
    next.run(request).await
}

async fn require_scoped_token(
    State(authorization): State<String>,
    request: Request<Body>,
    next: Next,
) -> Response {
    if request.headers().contains_key(ORIGIN)
        || request
            .headers()
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            != Some(authorization.as_str())
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    next.run(request).await
}

/// A short-lived, authenticated loopback MCP transport for a caller-owned,
/// scoped handler. It has its own listener, token and cancellation lifecycle.
pub(crate) struct ScopedMcpHost {
    worker: JoinHandle<()>,
    config: StreamableHttpServerConfig,
    url: String,
    authorization: String,
}

impl ScopedMcpHost {
    pub(crate) async fn start(handler: impl ServerHandler + Clone) -> std::io::Result<Self> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        let authorization = format!("Bearer {}", generate_access_token());
        let config = StreamableHttpServerConfig::default()
            .with_stateful_mode(false)
            .with_json_response(true);
        let service = StreamableHttpService::new(
            move || Ok(handler.clone()),
            Arc::new(LocalSessionManager::default()),
            config.clone(),
        );
        let router =
            Router::new()
                .nest_service("/mcp", service)
                .layer(middleware::from_fn_with_state(
                    authorization.clone(),
                    require_scoped_token,
                ));
        let worker = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        Ok(Self {
            worker,
            config,
            url: format!("http://127.0.0.1:{port}/mcp"),
            authorization,
        })
    }

    pub(crate) fn url(&self) -> &str {
        &self.url
    }

    pub(crate) fn authorization(&self) -> &str {
        &self.authorization
    }
}

impl Drop for ScopedMcpHost {
    fn drop(&mut self) {
        self.config.cancellation_token.cancel();
        self.worker.abort();
    }
}

pub(crate) fn peer_router(app: AppHandle) -> Result<Router, String> {
    let record = app_instance::local_record(&app)?;
    if !is_valid_token(&record.peer_token) || record.port == 0 {
        return Err("STORYBOOK_MCP_PEER_UNAVAILABLE".into());
    }
    let authorization = format!("Bearer {}", record.peer_token);
    let mut config = StreamableHttpServerConfig::default().with_json_response(true);
    config.allowed_hosts = vec!["127.0.0.1".into(), format!("127.0.0.1:{}", record.port)];
    config.allowed_origins.clear();
    let service = StreamableHttpService::new(
        move || Ok(StorybookMcp::new(app.clone())),
        Arc::new(LocalSessionManager::default()),
        config,
    );
    Ok(Router::new()
        .nest_service("/peer/mcp", service)
        .layer(middleware::from_fn_with_state(
            authorization,
            require_scoped_token,
        )))
}

fn broker_router(app: AppHandle) -> Result<Router, String> {
    load_or_create_token_at(&token_path(&app)?)?;
    let service_app = app.clone();
    let mut config = StreamableHttpServerConfig::default().with_json_response(true);
    config.allowed_hosts = vec![
        "localhost".to_string(),
        format!("localhost:{MCP_PORT}"),
        "127.0.0.1".to_string(),
        format!("127.0.0.1:{MCP_PORT}"),
        "::1".to_string(),
    ];
    config.allowed_origins = vec![
        "http://localhost:5173".to_string(),
        "http://127.0.0.1:5173".to_string(),
        "tauri://localhost".to_string(),
        "https://tauri.localhost".to_string(),
    ];
    let service = StreamableHttpService::new(
        move || {
            crate::mcp_broker::BrokerMcp::new(service_app.clone()).map_err(std::io::Error::other)
        },
        Arc::new(LocalSessionManager::default()),
        config,
    );
    Ok(Router::new()
        .nest_service("/mcp", service)
        .layer(middleware::from_fn_with_state(app, require_token)))
}

const BROKER_OWNER_FILENAME: &str = "mcp-broker-owner.json";
const BROKER_RETRY: Duration = Duration::from_secs(1);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct BrokerOwner {
    instance_id: String,
    port: u16,
}

fn read_broker_owner(path: &Path) -> Result<Option<BrokerOwner>, String> {
    let _lock = app_instance::lock_file(&path.with_extension("lock"))?;
    read_regular_file(path, 2048)?
        .map(|bytes| serde_json::from_slice(&bytes).map_err(|_| "MCP_STORAGE_FAILED".into()))
        .transpose()
}

struct BrokerOwnerGuard {
    path: PathBuf,
    owner: BrokerOwner,
}

impl BrokerOwnerGuard {
    fn publish(path: PathBuf, owner: BrokerOwner) -> Result<Self, String> {
        let _lock = app_instance::lock_file(&path.with_extension("lock"))?;
        let encoded = serde_json::to_vec(&owner).map_err(|_| "MCP_STORAGE_FAILED")?;
        write_private_file_atomically(&path, &encoded)?;
        Ok(Self { path, owner })
    }
}

impl Drop for BrokerOwnerGuard {
    fn drop(&mut self) {
        let Ok(_lock) = app_instance::lock_file(&self.path.with_extension("lock")) else {
            return;
        };
        let current = read_regular_file(&self.path, 2048)
            .ok()
            .flatten()
            .and_then(|bytes| serde_json::from_slice::<BrokerOwner>(&bytes).ok());
        // A successor may already have bound the port and published its own marker.
        if current.as_ref() == Some(&self.owner) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn owner_is_live(owner: &BrokerOwner, instances: &[InstanceRecord]) -> bool {
    owner.port == MCP_PORT
        && instances
            .iter()
            .any(|record| record.instance_id == owner.instance_id)
}

fn broker_status(app: &AppHandle) -> &'static str {
    let marker =
        shared_data_path(app, BROKER_OWNER_FILENAME).and_then(|path| read_broker_owner(&path));
    if let Ok(Some(owner)) = marker {
        if app_instance::live_instances(app)
            .is_ok_and(|instances| owner_is_live(&owner, &instances))
        {
            return "available";
        }
    }
    // No currently leased instance has proved ownership. Detect occupancy
    // without contacting, stopping or otherwise interfering with its owner.
    match std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, MCP_PORT)) {
        Ok(_) => "starting",
        Err(error) if error.kind() == ErrorKind::AddrInUse => "occupied",
        Err(_) => "unavailable",
    }
}

async fn wait_for_broker_listener(port: u16, retry: Duration) -> std::io::Result<TcpListener> {
    loop {
        match TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await {
            Ok(listener) => return Ok(listener),
            Err(error) if error.kind() == ErrorKind::AddrInUse => tokio::time::sleep(retry).await,
            Err(error) => return Err(error),
        }
    }
}

pub(crate) async fn run_broker(app: AppHandle) {
    // Any live instance may serve the stable endpoint. Other windows wait for
    // the OS listener to be released, including when an unrelated/legacy app
    // owns the port. There is no takeover by killing a process or sending it data.
    loop {
        let listener = match wait_for_broker_listener(MCP_PORT, BROKER_RETRY).await {
            Ok(listener) => listener,
            Err(_) => {
                tokio::time::sleep(BROKER_RETRY).await;
                continue;
            }
        };
        let initialized = (|| {
            let record = app_instance::local_record(&app)?;
            let router = broker_router(app.clone())?;
            let owner = BrokerOwner {
                instance_id: record.instance_id,
                port: MCP_PORT,
            };
            let guard =
                BrokerOwnerGuard::publish(shared_data_path(&app, BROKER_OWNER_FILENAME)?, owner)?;
            Ok::<_, String>((router, guard))
        })();
        match initialized {
            Ok((router, _owner)) => {
                let _ = axum::serve(listener, router).await;
            }
            Err(_) => drop(listener),
        }
        tokio::time::sleep(BROKER_RETRY).await;
    }
}

fn connection_info(access_token: String, broker_status: &'static str) -> McpConnectionInfo {
    let codex_config = format!("[mcp_servers.storybook]\nurl = \"{MCP_ENDPOINT}\"\nhttp_headers = {{ Authorization = \"Bearer {access_token}\" }}");
    McpConnectionInfo {
        endpoint: MCP_ENDPOINT.to_string(),
        access_token,
        codex_config,
        broker_available: broker_status == "available",
        broker_status,
    }
}

#[tauri::command]
pub fn get_mcp_connection_info(app: AppHandle) -> Result<McpConnectionInfo, String> {
    let access_token = load_or_create_token_at(&token_path(&app)?)?;
    Ok(connection_info(access_token, broker_status(&app)))
}

#[tauri::command]
pub fn rotate_mcp_access_token(app: AppHandle) -> Result<McpConnectionInfo, String> {
    let access_token = rotate_token_at(&token_path(&app)?)?;
    Ok(connection_info(access_token, broker_status(&app)))
}

#[cfg(test)]
mod tests {
    use super::{
        can_read_context_page_image, describe_mcp_tools, editor_tools,
        external_history_unavailable, external_tool_catalog, generate_access_token, is_valid_token,
        load_or_create_token_at, project_editor_context, requires_editor_scope, rotate_token_at,
        token_matches_at, write_token_atomically, PageReadEvidence, ToolScope, MCP_ENDPOINT,
        TOKEN_FILENAME,
    };
    use crate::editor_context::{EditorContextPart, EditorContextRequest};
    use serde_json::{json, Value};

    #[test]
    fn live_editor_tools_register_object_output_schemas() {
        let tools = super::StorybookMcp::catalog_router().list_all();
        for name in [
            "get_editor_context",
            "edit_storybook",
            "describe_editor_tools",
            "get_editor_history",
            "get_manuscript",
            "restyle_illustration",
        ] {
            let tool = tools.iter().find(|tool| tool.name == name).unwrap();
            assert_eq!(tool.output_schema.as_ref().unwrap()["type"], "object");
        }
        assert!(tools.iter().any(|tool| tool.name == "preview_editor_page"));
        let edit = tools
            .iter()
            .find(|tool| tool.name == "edit_storybook")
            .unwrap();
        let description = edit.description.as_deref().unwrap();
        for field in [
            "textLayer",
            "bodyDefault",
            "fontFamily",
            "backdropFeather",
            "imageOffsetX/Y",
            "resetImage",
        ] {
            assert!(description.contains(field), "{field}");
        }
    }

    #[test]
    fn external_tools_have_exact_dynamic_catalog_arguments_plus_transport_scope() {
        let tools = external_tool_catalog();
        for spec in editor_tools::tool_specs() {
            let name = spec["name"].as_str().unwrap();
            let tool = tools.iter().find(|tool| tool.name == name).unwrap();
            let mut schema = tool.schema_as_json_value();
            if requires_editor_scope(name) {
                for key in ["workspace_id", "expected_last_modified", "language"] {
                    assert!(schema["properties"]
                        .as_object_mut()
                        .unwrap()
                        .remove(key)
                        .is_some());
                    let required = schema["required"].as_array_mut().unwrap();
                    assert!(required.contains(&json!(key)));
                    required.retain(|value| value != key);
                }
                let attachments = schema["properties"]
                    .as_object_mut()
                    .unwrap()
                    .remove("attachments");
                assert_eq!(attachments.is_some(), !editor_tools::is_read_tool(name));
            } else {
                if name == "get_editor_context" {
                    assert!(schema["properties"]
                        .as_object_mut()
                        .unwrap()
                        .remove("workspace_id")
                        .is_some());
                    assert!(!schema["required"]
                        .as_array()
                        .unwrap()
                        .contains(&json!("workspace_id")));
                }
                for key in [
                    "workspace_id",
                    "expected_last_modified",
                    "language",
                    "attachments",
                ] {
                    assert!(schema["properties"].get(key).is_none(), "{name}: {key}");
                }
            }
            assert_eq!(schema, spec["inputSchema"], "{name}");
            assert_eq!(
                tool.annotations
                    .as_ref()
                    .and_then(|annotations| annotations.read_only_hint),
                Some(editor_tools::is_read_tool(name))
            );
        }
        assert!(tools.iter().any(|tool| tool.name == "edit_storybook"));
        assert!(tools.iter().any(|tool| tool.name == "preview_editor_page"));
    }

    #[test]
    fn external_describe_returns_full_actual_schema_and_history_is_unavailable() {
        let definitions = describe_mcp_tools(&[
            "edit_pages".into(),
            "get_editor_context".into(),
            "get_editor_history".into(),
            "generate_page".into(),
            "generate_region".into(),
        ])
        .unwrap();
        let tools = definitions["tools"].as_array().unwrap();
        let edit = &tools[0];
        let schema = &edit["inputSchema"];
        assert!(schema["required"]
            .as_array()
            .unwrap()
            .contains(&json!("workspace_id")));
        assert_eq!(schema["properties"]["edits"]["maxItems"], 120);
        assert_eq!(schema["properties"]["attachments"]["maxItems"], 6);
        assert_eq!(
            tools[1]["inputSchema"]["properties"]["pageIds"]["minItems"],
            0
        );
        assert_eq!(
            tools[1]["inputSchema"]["properties"]["workspace_id"]["type"],
            "string"
        );
        assert!(!tools[1]["inputSchema"]["required"]
            .as_array()
            .unwrap()
            .contains(&json!("workspace_id")));
        assert!(tools[2]["description"]
            .as_str()
            .unwrap()
            .contains("External MCP"));
        assert!(tools[2]["inputSchema"]["properties"]
            .get("workspace_id")
            .is_none());
        for generation in &tools[3..] {
            let schema = &generation["inputSchema"];
            let auto = &schema["properties"]["autoRefine"];
            assert_eq!(auto["additionalProperties"], false);
            assert_eq!(auto["required"], json!(["maxAttempts"]));
            assert_eq!(
                auto["properties"]["maxAttempts"],
                json!({"type":"integer","minimum":1,"maximum":5})
            );
            assert!(!schema["required"]
                .as_array()
                .unwrap()
                .contains(&json!("autoRefine")));
        }
        assert!(describe_mcp_tools(&["unknown".into()]).is_err());
        assert_eq!(
            external_history_unavailable(),
            json!({"available":false,"reason":"EXTERNAL_MCP_HAS_NO_EDITOR_HISTORY","entries":[],"oldestSeq":null,"latestSeq":null,"nextAfterSeq":null})
        );
    }

    #[test]
    fn restyle_tool_exposes_review_only_arguments_under_existing_mcp_scope() {
        let definitions = describe_mcp_tools(&["restyle_illustration".into()]).unwrap();
        let tool = &definitions["tools"][0];
        let schema = &tool["inputSchema"];
        assert_eq!(
            schema["required"],
            json!([
                "pageId",
                "styleSource",
                "workspace_id",
                "expected_last_modified",
                "language"
            ])
        );
        let properties = &schema["properties"];
        assert_eq!(
            properties["styleSource"]["enum"],
            json!(["project", "attachments"])
        );
        assert_eq!(properties["styleAttachmentFilenames"]["minItems"], 1);
        assert_eq!(
            properties["maxAttempts"],
            json!({"type":"integer","minimum":1,"maximum":5,"default":2})
        );
        assert!(properties.get("attachments").is_some());
        for forbidden in ["scene", "review", "candidateId", "autoRefine"] {
            assert!(properties.get(forbidden).is_none(), "{forbidden}");
        }
        assert!(tool["description"]
            .as_str()
            .unwrap()
            .contains("for this call"));
    }

    #[test]
    fn external_manuscript_reads_stored_unicode_chunks_only() {
        use crate::project_model::{ProjectState, Storyboard};
        let state = ProjectState {
            storyboard: Some(Storyboard {
                source: "A猫🐱尾".into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        let scope = ToolScope::new("book".into(), "rev".into(), "zh-CN".into()).unwrap();
        let stored = super::StorybookMcp::read_manuscript(
            &scope,
            &state,
            editor_tools::ManuscriptSource::Stored,
            1,
            2,
        )
        .unwrap();
        assert_eq!(stored["manuscript"], "猫🐱");
        assert_eq!(stored["totalChars"], 4);
        assert_eq!(stored["nextOffset"], 3);
        assert_eq!(stored["workspaceId"], "book");
        let attached = super::StorybookMcp::read_manuscript(
            &scope,
            &state,
            editor_tools::ManuscriptSource::Attached,
            0,
            5,
        )
        .unwrap();
        assert_eq!(attached["available"], false);
        assert_eq!(attached["manuscript"], Value::Null);
        assert_eq!(
            attached["reason"],
            "EXTERNAL_MCP_HAS_NO_ATTACHED_MANUSCRIPT"
        );
    }

    #[test]
    fn scope_and_image_provenance_are_revision_language_and_workspace_bound() {
        let mut args = json!({"workspace_id":"book","expected_last_modified":"revision-1","language":"zh-CN","pageIds":["page-2"]}).as_object().unwrap().clone();
        let scope = ToolScope::take(&mut args).unwrap();
        assert_eq!(Value::Object(args), json!({"pageIds":["page-2"]}));
        let context = json!({"workspaceId":"book","lastModified":"revision-1","language":"zh-CN","selectedPageId":"cover","pages":[{"id":"cover"},{"id":"page-2"}]});
        assert!(scope.verify(&context).is_ok());
        let editor_tools::EditorToolCall::Context(request) =
            editor_tools::parse_tool_call("get_editor_context", &json!({"pageIds":[]})).unwrap()
        else {
            panic!("context read expected");
        };
        let default = project_editor_context(&context, &request).unwrap();
        assert_eq!(default["pages"].as_array().unwrap().len(), 1);
        assert_eq!(default["pages"][0]["id"], "cover");
        assert_eq!(default["pageIndex"].as_array().unwrap().len(), 2);
        let subset = project_editor_context(
            &context,
            &EditorContextRequest {
                page_ids: Some(vec!["page-2".into()]),
                parts: vec![EditorContextPart::Text],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(subset["pages"][0]["id"], "page-2");
        assert!(subset.get("pageIndex").is_none());
        assert!(project_editor_context(
            &context,
            &EditorContextRequest {
                page_ids: Some(vec!["missing".into()]),
                ..Default::default()
            }
        )
        .is_err());
        let mut evidence = PageReadEvidence::default();
        evidence.record(&scope, &["page-2".to_owned()], false);
        evidence.record(&scope, &["cover".to_owned()], true);
        assert_eq!(
            evidence.for_scope(&scope),
            (vec!["page-2".to_owned()], vec!["cover".to_owned()])
        );
        for (field, value) in [
            ("workspaceId", "other"),
            ("lastModified", "revision-2"),
            ("language", "en-US"),
        ] {
            let mut changed = context.clone();
            changed[field] = json!(value);
            assert!(scope.verify(&changed).is_err());
            let changed_scope = ToolScope::new(
                changed["workspaceId"].as_str().unwrap().to_owned(),
                changed["lastModified"].as_str().unwrap().to_owned(),
                changed["language"].as_str().unwrap().to_owned(),
            )
            .unwrap();
            assert_eq!(evidence.for_scope(&changed_scope), (vec![], vec![]));
        }
        let new_revision = ToolScope::new(
            "book".to_owned(),
            "revision-2".to_owned(),
            "zh-CN".to_owned(),
        )
        .unwrap();
        evidence.record(&new_revision, &["cover".to_owned()], true);
        assert_eq!(evidence.for_scope(&scope), (vec![], vec![]));
        assert_eq!(
            evidence.for_scope(&new_revision),
            (vec![], vec!["cover".to_owned()])
        );
    }

    #[test]
    fn page_image_tools_read_every_actual_page_and_require_artwork_only_for_originals() {
        use crate::project_model::{PageSettings, ProjectState, Storyboard};

        let ids = ["cover", "actual-title", "print-body", "body", "last-page"];
        let mut state = ProjectState {
            visible_images: [
                "cover.png",
                "title.png",
                "print.png",
                "body.png",
                "blank://page",
            ]
            .map(str::to_owned)
            .to_vec(),
            storyboard: Some(Storyboard {
                page_ids: ids.map(str::to_owned).to_vec(),
                ..Default::default()
            }),
            ..Default::default()
        };
        state.print_settings.has_back_cover = true;
        for index in [0, 1, 2, 4] {
            state.page_settings.insert(
                index.to_string(),
                PageSettings {
                    print_only: true,
                    ..Default::default()
                },
            );
        }
        let mut context = json!({"pages":[
            {"id":"cover","index":0,"role":"cover","hasImage":true,"printOnly":true},
            {"id":"actual-title","index":1,"role":"title","hasImage":true,"printOnly":true},
            {"id":"print-body","index":2,"role":"body","number":1,"hasImage":true,"printOnly":true},
            {"id":"body","index":3,"role":"body","number":2,"hasImage":true,"printOnly":false},
            {"id":"last-page","index":4,"role":"body","number":3,"hasImage":false,"printOnly":true}
        ]});
        super::annotate_editor_page_facts(&state, &mut context).unwrap();
        let pages = context["pages"].as_array().unwrap();
        for (index, page) in pages.iter().enumerate() {
            assert_eq!(page["editable"], true);
            assert_eq!(page["isBackCover"], index == 4);
            assert_eq!(page["printOnly"], index != 3);
        }
        assert_eq!(pages[4]["role"], "body");
        assert_eq!(pages[4]["number"], 3);
        for rendered in [false, true] {
            for id in &ids[..4] {
                assert!(can_read_context_page_image(&context, id, rendered));
            }
            for id in ["missing", "../last-page", ""] {
                assert!(!can_read_context_page_image(&context, id, rendered));
            }
        }
        assert!(can_read_context_page_image(&context, "last-page", true));
        assert!(!can_read_context_page_image(&context, "last-page", false));
        let subset = project_editor_context(
            &context,
            &EditorContextRequest {
                page_ids: Some(vec!["last-page".to_owned()]),
                parts: vec![EditorContextPart::All],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(subset["pages"], json!([pages[4]]));

        state.visible_images[4] = "back.png".to_owned();
        context["pages"][4]["hasImage"] = json!(true);
        super::annotate_editor_page_facts(&state, &mut context).unwrap();
        assert!(can_read_context_page_image(&context, "last-page", false));
        assert_eq!(context["pages"][4]["printOnly"], true);
        assert_eq!(context["pages"][4]["isBackCover"], true);
    }

    #[test]
    fn connection_constants_are_local_and_stable() {
        assert_eq!(MCP_ENDPOINT, "http://127.0.0.1:14320/mcp");
        assert_eq!(TOKEN_FILENAME, "mcp-access-token");
    }

    #[test]
    fn generated_token_has_256_bits_of_hex_encoded_entropy() {
        let token = generate_access_token();
        assert!(is_valid_token(&token));
        assert_eq!(token.len(), 64);
    }

    #[test]
    fn concurrent_token_creation_and_rotation_share_one_current_token() {
        let directory = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        let path = directory.path().join(TOKEN_FILENAME);
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(5));
        let workers: Vec<_> = (0..5)
            .map(|_| {
                let path = path.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    load_or_create_token_at(&path).unwrap()
                })
            })
            .collect();
        let tokens: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        let first = &tokens[0];
        assert!(tokens.iter().all(|token| token == first));
        assert!(token_matches_at(&path, first));
        let second = rotate_token_at(&path).unwrap();
        assert_ne!(&second, first);
        assert!(!token_matches_at(&path, first));
        assert!(token_matches_at(&path, &second));
        assert_eq!(load_or_create_token_at(&path).unwrap(), second);
    }

    #[test]
    fn atomic_write_replaces_the_existing_token() {
        let directory = std::env::temp_dir().join(format!(
            "storybook-co-editor-mcp-token-test-{}",
            &generate_access_token()[..16]
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join(TOKEN_FILENAME);
        let first = generate_access_token();
        let second = generate_access_token();
        write_token_atomically(&path, &first).unwrap();
        write_token_atomically(&path, &second).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), second);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&directory);
    }

    #[test]
    fn peer_legacy_tools_require_workspace_while_public_catalog_uses_selection() {
        let private = super::StorybookMcp::catalog_router().list_all();
        let public = external_tool_catalog();
        for name in [
            "get_project_overview",
            "get_story_script",
            "get_page_layout",
            "replace_story_script",
            "set_page_text_position",
        ] {
            let peer = private
                .iter()
                .find(|tool| tool.name == name)
                .unwrap()
                .schema_as_json_value();
            assert_eq!(peer["properties"]["workspace_id"]["type"], "string");
            assert!(peer["required"]
                .as_array()
                .unwrap()
                .contains(&json!("workspace_id")));
            let external = public
                .iter()
                .find(|tool| tool.name == name)
                .unwrap()
                .schema_as_json_value();
            assert!(external["properties"].get("workspace_id").is_none());
            assert!(!external["required"]
                .as_array()
                .unwrap()
                .contains(&json!("workspace_id")));
        }
        assert!(serde_json::from_value::<super::ReplaceStoryScriptInput>(
            json!({"script":"new","expected_last_modified":"same-revision"})
        )
        .is_err());
        let scope =
            ToolScope::new("book-a".into(), "same-revision".into(), "en-US".into()).unwrap();
        assert_eq!(scope.verify(&json!({"workspaceId":"book-b","lastModified":"same-revision","language":"en-US"})).unwrap_err(), "PROJECT_CHANGED");
        assert_eq!(
            super::parse_project_resource("storybook://project/book-a/story").unwrap(),
            (Some("book-a"), super::ProjectResourceKind::Story)
        );
        assert!(super::parse_project_resource("storybook://project/book-a/../story").is_err());
    }

    #[test]
    fn owner_marker_cannot_remove_successor_and_checks_live_instance() {
        let directory = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        let path = directory.path().join(super::BROKER_OWNER_FILENAME);
        let first = super::BrokerOwner {
            instance_id: "instance-a".into(),
            port: super::MCP_PORT,
        };
        let next = super::BrokerOwner {
            instance_id: "instance-b".into(),
            port: super::MCP_PORT,
        };
        let first_guard = super::BrokerOwnerGuard::publish(path.clone(), first.clone()).unwrap();
        assert_eq!(
            super::read_broker_owner(&path).unwrap(),
            Some(first.clone())
        );
        let next_guard = super::BrokerOwnerGuard::publish(path.clone(), next.clone()).unwrap();
        drop(first_guard);
        assert_eq!(super::read_broker_owner(&path).unwrap(), Some(next.clone()));
        let live = crate::app_instance::InstanceRecord {
            instance_id: "instance-b".into(),
            port: 45001,
            peer_token: "a".repeat(64),
            workspace_id: None,
            project_name: None,
            project_path: None,
            pid: 42,
        };
        assert!(!super::owner_is_live(&first, std::slice::from_ref(&live)));
        assert!(super::owner_is_live(&next, &[live]));
        drop(next_guard);
        assert!(super::read_broker_owner(&path).unwrap().is_none());
    }

    #[tokio::test]
    async fn waiting_broker_never_displaces_existing_listener_and_acquires_after_release() {
        use super::{wait_for_broker_listener, TcpListener};
        use std::time::Duration;
        let owner = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let port = owner.local_addr().unwrap().port();
        let waiting = tokio::spawn(wait_for_broker_listener(port, Duration::from_millis(20)));
        tokio::time::sleep(Duration::from_millis(75)).await;
        assert!(!waiting.is_finished());
        drop(owner);
        let successor = tokio::time::timeout(Duration::from_secs(2), waiting)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(successor.local_addr().unwrap().port(), port);
    }

    #[tokio::test]
    async fn private_peer_rejects_foreign_token_and_browser_origin() {
        use super::{middleware, require_scoped_token, Router, TcpListener};
        use axum::routing::post;
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let url = format!(
            "http://127.0.0.1:{}/peer/mcp",
            listener.local_addr().unwrap().port()
        );
        let authorization = format!("Bearer {}", generate_access_token());
        let router = Router::new()
            .route("/peer/mcp", post(|| async { "ok" }))
            .layer(middleware::from_fn_with_state(
                authorization.clone(),
                require_scoped_token,
            ));
        let worker = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let denied = http
            .post(&url)
            .bearer_auth(generate_access_token())
            .send()
            .await
            .unwrap();
        assert_eq!(denied.status(), reqwest::StatusCode::UNAUTHORIZED);
        let browser = http
            .post(&url)
            .header("Authorization", &authorization)
            .header("Origin", "http://localhost:5173")
            .send()
            .await
            .unwrap();
        assert_eq!(browser.status(), reqwest::StatusCode::UNAUTHORIZED);
        let internal = http
            .post(&url)
            .header("Authorization", &authorization)
            .send()
            .await
            .unwrap();
        assert!(internal.status().is_success());
        worker.abort();
    }
}
