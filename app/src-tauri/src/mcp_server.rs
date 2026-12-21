use crate::codex_image_edit::prepare_chat_reference_images;
use crate::editor_tools::{self, EditorToolCall};
use crate::project_manager::ProjectManager;
use crate::project_model::ProjectState;
use crate::project_operations;
use crate::project_storage;
use crate::storyboard_assets::{
    chat_page_sources, preview_png, reference_path, style_page_sources, validate_attachment_names,
    MAX_SOURCE_UNITS,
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
    http::{header::AUTHORIZATION, Request, StatusCode},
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
    fs::OpenOptions,
    future::{ready, Future},
    io::Write,
    sync::{Arc, Mutex, RwLock},
};
use tauri::{AppHandle, Manager};

const MCP_ENDPOINT: &str = "http://127.0.0.1:14320/mcp";
const ACTIVE_PROJECT_URI: &str = "storybook://project/active";
const STORY_SCRIPT_URI: &str = "storybook://project/story";
const TOKEN_FILENAME: &str = "mcp-access-token";

#[derive(Serialize)]
pub struct McpConnectionInfo {
    pub(crate) endpoint: String,
    pub(crate) access_token: String,
    codex_config: String,
}

#[derive(Clone, Default)]
pub struct McpTokenState {
    expected_hash: Arc<RwLock<Option<[u8; 32]>>>,
    rotation_lock: Arc<Mutex<()>>,
}

impl McpTokenState {
    fn load_current_token(&self, app: &AppHandle) -> Result<String, String> {
        let _rotation_guard = self
            .rotation_lock
            .lock()
            .map_err(|_| "MCP_TOKEN_ROTATION_FAILED".to_string())?;
        let token = load_or_create_token(app)?;
        self.update_expected_hash(&token)?;
        Ok(token)
    }

    fn rotate_token(&self, app: &AppHandle) -> Result<String, String> {
        let _rotation_guard = self
            .rotation_lock
            .lock()
            .map_err(|_| "MCP_TOKEN_ROTATION_FAILED".to_string())?;
        let token = generate_access_token();
        write_token_atomically(&token_path(app)?, &token)
            .map_err(|_| "MCP_TOKEN_ROTATION_FAILED".to_string())?;
        self.update_expected_hash(&token)?;
        Ok(token)
    }

    fn update_expected_hash(&self, token: &str) -> Result<(), String> {
        let mut expected_hash = self
            .expected_hash
            .write()
            .map_err(|_| "MCP_TOKEN_ROTATION_FAILED".to_string())?;
        *expected_hash = Some(Sha256::digest(token.as_bytes()).into());
        Ok(())
    }

    fn matches(&self, token: &str) -> bool {
        let supplied_hash: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        self.expected_hash
            .read()
            .ok()
            .and_then(|expected_hash| *expected_hash)
            .is_some_and(|expected_hash| expected_hash == supplied_hash)
    }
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
struct EmptyInput {}

#[derive(Deserialize, schemars::JsonSchema)]
struct LanguageInput {
    /// BCP 47 content language. Omit to use the project's default language.
    language: Option<String>,
}

#[derive(Deserialize, schemars::JsonSchema)]
struct ReplaceStoryScriptInput {
    /// The last_modified value returned by a preceding read.
    expected_last_modified: String,
    /// BCP 47 content language. Omit to use the project's default language.
    language: Option<String>,
    /// The complete replacement script, including all page tags.
    script: String,
}

#[derive(Deserialize, schemars::JsonSchema)]
struct PageIndexInput {
    /// BCP 47 content language. Omit to use the project's default language.
    language: Option<String>,
    /// Zero-based editor page index. The cover is page 0.
    page_index: usize,
}

#[derive(Deserialize, schemars::JsonSchema)]
struct SetPageTextPositionInput {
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
    language: String,
    script: String,
    last_modified: String,
}

#[derive(Serialize, schemars::JsonSchema)]
struct PageLayoutOutput {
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
    success: bool,
    last_modified: String,
}

fn tool_error(error: String) -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(error)])
}

fn shared_mcp_tool(specification: Value) -> Tool {
    let name = specification["name"].as_str().expect("catalog tool name");
    let mut description = specification["description"]
        .as_str()
        .expect("catalog description")
        .to_owned();
    let mut schema = specification["inputSchema"].clone();
    let read_only = editor_tools::is_read_tool(name);
    if name != "get_editor_context" {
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
            schema["properties"]["attachments"] = attachments;
        }
    }
    let destructive = matches!(
        name,
        "edit_pages"
            | "edit_cover"
            | "generate_page"
            | "set_page_layout"
            | "edit_page_regions"
            | "generate_region"
            | "edit_character"
            | "extract_characters"
            | "set_style"
            | "save_style_references"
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
        description,
        schema.as_object().expect("catalog input schema").clone(),
    )
    .with_annotations(annotations);
    if !matches!(name, "get_page_images" | "get_region_image") {
        tool = tool.with_raw_output_schema(Arc::new(
            json!({"type":"object"}).as_object().unwrap().clone(),
        ));
    }
    tool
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

fn filtered_context(mut context: Value, page_ids: Option<Vec<String>>) -> Result<Value, String> {
    if let Some(ids) = page_ids {
        let pages = ids
            .iter()
            .map(|id| {
                context_page(&context, id)
                    .cloned()
                    .ok_or("STORYBOARD_PAGE_INVALID".to_string())
            })
            .collect::<Result<Vec<_>, _>>()?;
        context["pages"] = json!(pages);
        if let Some(fields) = context.as_object_mut() {
            fields.remove("draftStoryboard");
        }
    }
    Ok(context)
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
        scope: Option<&ToolScope>,
    ) -> Result<(Value, ProjectState), String> {
        let mut context = Value::Object(
            live_editor_request(
                &self.app,
                EditorRequestKind::Context,
                scope.map(|scope| scope.workspace_id.as_str()),
                scope.map(|scope| scope.revision.as_str()),
                scope.map(|scope| scope.language.as_str()),
                None,
            )
            .await?,
        );
        if let Some(scope) = scope {
            scope.verify(&context)?;
        }
        let captured_scope = ToolScope::from_context(&context)?;
        let state = self.checked_project_state(&captured_scope)?;
        annotate_editor_page_facts(&state, &mut context)?;
        Ok((context, state))
    }

    fn checked_project_state(&self, scope: &ToolScope) -> Result<ProjectState, String> {
        let snapshot = project_operations::active_project_from_app(&self.app)?;
        if snapshot.workspace_id != scope.workspace_id {
            return Err("PROJECT_CHANGED".to_string());
        }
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

    fn read_manuscript(scope: &ToolScope, state: &ProjectState) -> Result<Value, String> {
        let manuscript = state
            .storyboard
            .as_ref()
            .map(|board| board.source.as_str())
            .filter(|text| !text.is_empty());
        if manuscript.is_some_and(|text| {
            text.contains('\0') || text.encode_utf16().count() > MAX_SOURCE_UNITS
        }) {
            return Err("STORYBOARD_SOURCE_TOO_LARGE".to_string());
        }
        Ok(
            json!({"workspaceId":scope.workspace_id,"lastModified":scope.revision,"language":scope.language,"manuscript":manuscript}),
        )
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
        if name == "get_editor_context" {
            let EditorToolCall::Context { page_ids } =
                editor_tools::parse_tool_call(name, &Value::Object(arguments))?
            else {
                return Err("STUDIO_TOOL_UNKNOWN".to_string());
            };
            let (mut context, state) = self.current_context(None).await?;
            context["canPaginate"] = json!(project_can_paginate(&state, &context));
            context["storedManuscriptAvailable"] = json!(state
                .storyboard
                .as_ref()
                .is_some_and(|board| !board.source.is_empty()));
            return Ok(CallToolResult::structured(filtered_context(
                context, page_ids,
            )?));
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
        let (context, state) = self.current_context(Some(&scope)).await?;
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
            EditorToolCall::Manuscript => Ok(CallToolResult::structured(Self::read_manuscript(
                &scope, &state,
            )?)),
            EditorToolCall::Plan(plan) => Ok(CallToolResult::structured(Value::Object(
                self.execute_plan(&scope, &context, &state, plan, attachments)
                    .await?,
            ))),
            EditorToolCall::Context { .. } => Err("STUDIO_TOOL_UNKNOWN".to_string()),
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
            .current_context(Some(&scope))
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
        description = "Compatibility alias for the canonical editor tools. Submit a flat actions array: paginate, edit, style, layout, regions, illustrate or select. The same sparse page-edit validation (textLayer, bodyDefault, fontFamily, backdropFeather, imageOffsetX/Y, resetImage), revision checks and review-first execution apply. To generate several independent images in one page, use distinct regionId values with layout and regions in the same atomic batch. New callers can also use set_page_layout, edit_page_regions, generate_region and the other canonical tools directly.",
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
            .current_context(Some(&scope))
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
        Parameters(_input): Parameters<EmptyInput>,
    ) -> Result<Json<ProjectOverviewOutput>, CallToolResult> {
        let snapshot =
            project_operations::active_project_from_app(&self.app).map_err(tool_error)?;
        let default_language = snapshot.state.default_language_tag();
        let mut languages: Vec<_> = snapshot.state.languages.keys().cloned().collect();
        languages.sort();
        if languages.is_empty() {
            languages.push(default_language.clone());
        }
        Ok(Json(ProjectOverviewOutput {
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
            project_operations::active_project_from_app(&self.app).map_err(tool_error)?;
        let language = input
            .language
            .unwrap_or_else(|| snapshot.state.default_language_tag());
        Ok(Json(StoryScriptOutput {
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
        description = "Replace one content-language story script. Read it first and pass its exact last_modified value to prevent overwriting concurrent edits.",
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
            &input.expected_last_modified,
            input.language,
            input.script,
            "mcp",
        )
        .map_err(tool_error)?;
        Ok(Json(MutationOutput {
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
            project_operations::active_project_from_app(&self.app).map_err(tool_error)?;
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
            &input.expected_last_modified,
            input.language,
            input.page_index,
            input.offset_x,
            input.offset_y,
            "mcp",
        )
        .map_err(tool_error)?;
        Ok(Json(MutationOutput {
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
                .with_description("Local tools for reading and editing the active storybook project."),
        )
        .with_instructions(
            "Use get_editor_context for current editor content, pending candidates and stable IDs. Pass its workspaceId, lastModified and language as workspace_id, expected_last_modified and language to the other canonical tools. Use get_page_images and get_manuscript for needed visual or source context. Editor tools return an application, review, queue, navigation or clarification receipt; a queued image has not been generated yet. Read again after a conflict. Legacy tools remain available as compatibility interfaces.",
        )
    }

    fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> impl Future<Output = Result<ListResourcesResult, McpError>> + Send + '_ {
        ready(Ok(ListResourcesResult::with_all_items(vec![
            Resource::new(ACTIVE_PROJECT_URI, "active_project")
                .with_title("Active Storybook project")
                .with_description("Complete active project state as JSON")
                .with_mime_type("application/json"),
            Resource::new(STORY_SCRIPT_URI, "story_script")
                .with_title("Active story script")
                .with_description("Tagged story script and current revision")
                .with_mime_type("application/json"),
        ])))
    }

    fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> impl Future<Output = Result<ReadResourceResult, McpError>> + Send + '_ {
        let result = (|| {
            let snapshot = project_operations::active_project_from_app(&self.app)
                .map_err(|error| McpError::internal_error(error, None))?;
            let text = match request.uri.as_str() {
                ACTIVE_PROJECT_URI => serde_json::to_string_pretty(&snapshot)
                    .map_err(|error| McpError::internal_error(error.to_string(), None))?,
                STORY_SCRIPT_URI => serde_json::to_string_pretty(&serde_json::json!({
                    "language": snapshot.state.default_language_tag(),
                    "script": snapshot.state.story_script(None)
                        .map_err(|error| McpError::internal_error(error, None))?,
                    "last_modified": snapshot.state.last_modified,
                }))
                .map_err(|error| McpError::internal_error(error.to_string(), None))?,
                _ => {
                    return Err(McpError::invalid_params(
                        format!("Unknown resource URI: {}", request.uri),
                        None,
                    ))
                }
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

fn token_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    Ok(directory.join(TOKEN_FILENAME))
}

fn is_valid_token(token: &str) -> bool {
    token.len() == 64 && token.chars().all(|character| character.is_ascii_hexdigit())
}

fn generate_access_token() -> String {
    let mut bytes = [0_u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn load_or_create_token(app: &AppHandle) -> Result<String, String> {
    let path = token_path(app)?;
    if let Ok(token) = std::fs::read_to_string(&path) {
        let token = token.trim();
        if is_valid_token(token) {
            secure_token_file(&path)?;
            return Ok(token.to_string());
        }
    }

    let token = generate_access_token();
    write_token_atomically(&path, &token)?;
    Ok(token)
}

fn write_token_atomically(path: &std::path::Path, token: &str) -> Result<(), String> {
    if !is_valid_token(token) {
        return Err("MCP_TOKEN_ROTATION_FAILED".to_string());
    }
    let directory = path
        .parent()
        .ok_or_else(|| "MCP_TOKEN_ROTATION_FAILED".to_string())?;
    let temporary_path = directory.join(format!(
        ".{TOKEN_FILENAME}.{}.{}",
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
        file.write_all(token.as_bytes())
            .map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
        std::fs::rename(&temporary_path, path).map_err(|error| error.to_string())?;
        secure_token_file(path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary_path);
    }
    result
}

#[cfg(unix)]
fn secure_token_file(path: &std::path::Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|error| error.to_string())
}

#[cfg(not(unix))]
fn secure_token_file(_path: &std::path::Path) -> Result<(), String> {
    Ok(())
}

async fn require_token(
    State(token_state): State<McpTokenState>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let supplied = request
        .headers()
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    let authorized = supplied.is_some_and(|token| token_state.matches(token));

    if !authorized {
        return (StatusCode::UNAUTHORIZED, "Missing or invalid bearer token").into_response();
    }
    next.run(request).await
}

pub fn router(app: AppHandle) -> Result<Router, String> {
    let token_state = app.state::<McpTokenState>().inner().clone();
    token_state.load_current_token(&app)?;
    let service_app = app.clone();
    let mut config = StreamableHttpServerConfig::default();
    config.json_response = true;
    config.allowed_hosts = vec![
        "localhost".to_string(),
        "localhost:14320".to_string(),
        "127.0.0.1".to_string(),
        "127.0.0.1:14320".to_string(),
        "::1".to_string(),
    ];
    config.allowed_origins = vec![
        "http://localhost:5173".to_string(),
        "http://127.0.0.1:5173".to_string(),
        "tauri://localhost".to_string(),
        "https://tauri.localhost".to_string(),
    ];
    let service = StreamableHttpService::new(
        move || Ok(StorybookMcp::new(service_app.clone())),
        Arc::new(LocalSessionManager::default()),
        config,
    );

    Ok(Router::new()
        .nest_service("/mcp", service)
        .layer(middleware::from_fn_with_state(token_state, require_token)))
}

fn connection_info(access_token: String) -> McpConnectionInfo {
    let codex_config = format!(
        "[mcp_servers.storybook]\nurl = \"{MCP_ENDPOINT}\"\nhttp_headers = {{ Authorization = \"Bearer {access_token}\" }}"
    );
    McpConnectionInfo {
        endpoint: MCP_ENDPOINT.to_string(),
        access_token,
        codex_config,
    }
}

#[tauri::command]
pub fn get_mcp_connection_info(app: AppHandle) -> Result<McpConnectionInfo, String> {
    let access_token = app.state::<McpTokenState>().load_current_token(&app)?;
    Ok(connection_info(access_token))
}

#[tauri::command]
pub fn rotate_mcp_access_token(app: AppHandle) -> Result<McpConnectionInfo, String> {
    let access_token = app.state::<McpTokenState>().rotate_token(&app)?;
    Ok(connection_info(access_token))
}

#[cfg(test)]
mod tests {
    use super::{
        can_read_context_page_image, editor_tools, filtered_context, generate_access_token,
        is_valid_token, write_token_atomically, McpTokenState, PageReadEvidence, ToolScope,
        MCP_ENDPOINT, TOKEN_FILENAME,
    };
    use serde_json::{json, Value};

    #[test]
    fn live_editor_tools_register_object_output_schemas() {
        let tools = super::StorybookMcp::catalog_router().list_all();
        for name in ["get_editor_context", "edit_storybook"] {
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
        let tools = super::StorybookMcp::catalog_router().list_all();
        for spec in editor_tools::tool_specs() {
            let name = spec["name"].as_str().unwrap();
            let tool = tools.iter().find(|tool| tool.name == name).unwrap();
            let mut schema = tool.schema_as_json_value();
            if name == "get_editor_context" {
                assert_eq!(schema["properties"]["pageIds"]["minItems"], 0);
                assert!(!schema["required"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("pageIds")));
            } else {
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
            }
            assert_eq!(schema, spec["inputSchema"], "{name}");
        }
        assert!(tools.iter().any(|tool| tool.name == "edit_storybook"));
        assert!(tools.iter().any(|tool| tool.name == "preview_editor_page"));
    }

    #[test]
    fn scope_and_image_provenance_are_revision_language_and_workspace_bound() {
        let mut args = json!({"workspace_id":"book","expected_last_modified":"revision-1","language":"zh-CN","pageIds":["page-2"]}).as_object().unwrap().clone();
        let scope = ToolScope::take(&mut args).unwrap();
        assert_eq!(Value::Object(args), json!({"pageIds":["page-2"]}));
        let context = json!({"workspaceId":"book","lastModified":"revision-1","language":"zh-CN","pages":[{"id":"cover"},{"id":"page-2"}]});
        assert!(scope.verify(&context).is_ok());
        let editor_tools::EditorToolCall::Context { page_ids } =
            editor_tools::parse_tool_call("get_editor_context", &json!({"pageIds":[]})).unwrap()
        else {
            panic!("context read expected");
        };
        assert_eq!(
            filtered_context(context.clone(), page_ids).unwrap(),
            context
        );
        let subset = filtered_context(context.clone(), Some(vec!["page-2".to_string()])).unwrap();
        assert_eq!(subset["pages"], json!([{"id":"page-2"}]));
        assert!(filtered_context(context.clone(), Some(vec!["missing".to_string()])).is_err());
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
            state
                .page_settings
                .insert(index.to_string(), PageSettings { print_only: true });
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
        let subset = filtered_context(context.clone(), Some(vec!["last-page".to_owned()])).unwrap();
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
    fn rotated_state_rejects_the_previous_token() {
        let state = McpTokenState::default();
        let first = generate_access_token();
        let second = generate_access_token();
        state.update_expected_hash(&first).unwrap();
        assert!(state.matches(&first));
        state.update_expected_hash(&second).unwrap();
        assert!(!state.matches(&first));
        assert!(state.matches(&second));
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
}
