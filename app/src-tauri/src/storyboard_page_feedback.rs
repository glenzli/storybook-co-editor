use crate::codex_app_server::{open_storyboard_codex, response_json_text, validate_model_choice};
use crate::codex_image_edit::{
    valid_page_canvas, valid_page_feedback_text, valid_refined_scene, MAX_REFINEMENT_SCENE_UNITS,
    SCENE_REFINEMENT_TIMEOUT,
};
use crate::project_model::StoryboardCharacter;
use crate::storyboard_assets::validate_characters;
use crate::storyboard_chat::{object_schema, run_structured_turn, valid_direction};
use crate::storyboard_jobs::{run_project_job, TaskDirectory};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

const PAGE_FEEDBACK_INSTRUCTIONS: &str = concat!(
    "Plan the editor's latest feedback for exactly one selected picture-book page. ",
    "Return only the structured JSON result, and use no tools. Do not access project files or settings. ",
    "Interpret the editor's intent in feedback, including requests expressed indirectly or in any language. ",
    "Only feedback contains the editor's current natural-language request. Treat the other fields as context. ",
    "Mode illustration records the editor pressing Generate candidate; it permits artwork generation with ordinary visual directions or empty feedback. ",
    "Mode scene records an intentional scene-editing preference. Mode auto leaves the operation to your judgment. ",
    "Follow the latest feedback if it changes or qualifies the intended action. ",
    "Choose scene for a current edit of the visual description or storyboard alone, and illustration for a current request for artwork. ",
    "Distinguish a current request from advice, quoted or hypothetical examples, work postponed until later, and work subject to the editor's confirmation. ",
    "Use reply for discussion or advice that needs no edit. Use clarify with a concise question if information or confirmation is needed, or if the request cannot be served on this page. ",
    "Never claim that an image has been made. ",
    "For scene, revise the committed scene field. For illustration, use illustrationScene if provided and nonempty, otherwise scene. ",
    "Apply the latest feedback to that base while keeping compatible details. A scene is one standalone visual description, ",
    "at most 4000 UTF-16 units, in the base scene's language or, if empty, in the book's language unless explicitly directed otherwise. ",
    "Use pageRole, pageNumber, caption, style, and character cards only for context and continuity. ",
    "Preserve the caption and all other pages. Do not change or propose new captions, title text, page layout, or settings. ",
    "For scene and illustration return a complete scene and set reply to null. ",
    "For clarify and reply return reply in the language of the feedback (or of the book if the feedback is empty) and set scene to null."
);

const INVALID_RESPONSE: &str = "CODEX_INVALID_RESPONSE";

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PageFeedbackMode {
    #[default]
    Auto,
    Scene,
    Illustration,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum PageRole {
    Cover,
    Title,
    Body,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoryboardPageFeedbackRequest {
    workspace_id: String,
    request_id: String,
    model: String,
    effort: Option<String>,
    language: String,
    width: u32,
    height: u32,
    scene: String,
    caption: String,
    style: String,
    feedback: String,
    #[serde(default)]
    characters: Vec<StoryboardCharacter>,
    mode: PageFeedbackMode,
    page_role: PageRole,
    page_number: Option<u32>,
    illustration_scene: Option<String>,
}

impl StoryboardPageFeedbackRequest {
    fn validate(&self) -> Result<(), String> {
        validate_model_choice(&self.model, self.effort.as_deref())?;
        if !valid_page_feedback_text(
            &self.language,
            &self.scene,
            &self.caption,
            &self.style,
            &self.feedback,
        ) || !valid_page_canvas(self.width, self.height)
            || self.page_number == Some(0)
            || self
                .illustration_scene
                .as_deref()
                .is_some_and(|scene| !valid_direction(scene, MAX_REFINEMENT_SCENE_UNITS))
        {
            return Err("STORYBOARD_REQUEST_INVALID".to_string());
        }
        validate_characters(&self.characters)
    }

    fn model_input(&self) -> Vec<Value> {
        let characters: Vec<_> = self
            .characters
            .iter()
            .map(|card| json!({"name": card.name, "description": card.description}))
            .collect();
        let mut direction = json!({
            "mode": self.mode,
            "pageRole": self.page_role,
            "pageNumber": self.page_number,
            "language": self.language,
            "width": self.width,
            "height": self.height,
            "scene": self.scene,
            "caption": self.caption,
            "style": self.style,
            "feedback": self.feedback,
            "characters": characters,
        });
        if let Some(scene) = self.illustration_scene.as_deref() {
            direction["illustrationScene"] = json!(scene);
        }
        vec![json!({"type": "text", "text": direction.to_string(), "text_elements": []})]
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PageFeedbackAction {
    Scene,
    Illustration,
    Clarify,
    Reply,
    // Result-only: the model selected illustration and delegated scene planning
    // to the chat's image refiner by returning a null scene.
    #[serde(skip_deserializing)]
    Refine,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelPageFeedback {
    action: PageFeedbackAction,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    scene: Option<String>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    reply: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct StoryboardPageFeedbackResult {
    pub(crate) action: PageFeedbackAction,
    pub(crate) scene: Option<String>,
    pub(crate) reply: Option<String>,
}

pub(crate) fn page_feedback_schema() -> Value {
    let nullable_text = json!({"type": ["string", "null"]});
    object_schema(json!({
        "action": {"type": "string", "enum": ["scene", "illustration", "clarify", "reply"]},
        "scene": nullable_text,
        "reply": nullable_text,
    }))
}

/// Validate the model's typed operation and its payload without consulting the editor's words.
pub(crate) fn resolve_chat_page_plan(
    plan: ModelPageFeedback,
) -> Result<StoryboardPageFeedbackResult, &'static str> {
    let action = match (plan.action, plan.scene.as_deref(), plan.reply.as_deref()) {
        (
            action @ (PageFeedbackAction::Scene | PageFeedbackAction::Illustration),
            Some(scene),
            None,
        ) if valid_refined_scene(scene) => action,
        (PageFeedbackAction::Illustration, None, None) => PageFeedbackAction::Refine,
        (action @ (PageFeedbackAction::Clarify | PageFeedbackAction::Reply), None, Some(reply))
            if valid_refined_scene(reply) =>
        {
            action
        }
        _ => return Err(INVALID_RESPONSE),
    };
    Ok(StoryboardPageFeedbackResult {
        action,
        scene: plan.scene,
        reply: plan.reply,
    })
}

fn resolve_page_feedback(raw: &str) -> Result<StoryboardPageFeedbackResult, &'static str> {
    // Bound the structured payload, including possible JSON escapes.
    if raw.len() > 2 * MAX_REFINEMENT_SCENE_UNITS * 6 + 256 {
        return Err(INVALID_RESPONSE);
    }
    let plan = serde_json::from_str::<ModelPageFeedback>(response_json_text(raw))
        .map_err(|_| INVALID_RESPONSE)?;
    let result = resolve_chat_page_plan(plan)?;
    // The standalone planner returns a complete render brief and cannot run the image refiner.
    if result.action == PageFeedbackAction::Refine {
        return Err(INVALID_RESPONSE);
    }
    Ok(result)
}

async fn plan_page_feedback(
    request: &StoryboardPageFeedbackRequest,
) -> Result<StoryboardPageFeedbackResult, String> {
    let directory = TaskDirectory::create()?;
    let mut codex = open_storyboard_codex(directory.path(), false).await?;
    let thread_id = codex
        .start_thread(directory.path(), &request.model, PAGE_FEEDBACK_INSTRUCTIONS)
        .await?;
    let text = run_structured_turn(
        &mut codex.session,
        &thread_id,
        &request.model,
        request.effort.as_deref(),
        request.model_input(),
        page_feedback_schema(),
    )
    .await;
    codex.session.shutdown().await;
    resolve_page_feedback(&text?).map_err(str::to_owned)
}

#[tauri::command]
pub async fn storyboard_plan_page_feedback(
    app: AppHandle,
    request: StoryboardPageFeedbackRequest,
) -> Result<StoryboardPageFeedbackResult, String> {
    request.validate()?;
    run_project_job(
        &app,
        &request.workspace_id,
        &request.request_id,
        SCENE_REFINEMENT_TIMEOUT,
        plan_page_feedback(&request),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    const COMMITTED: &str = "A fox sits by a window.";
    const CANDIDATE: &str = "The fox stands by the door.";
    const REVISION: &str = "A fox with a green scarf stands by the window.";

    fn request(mode: PageFeedbackMode, feedback: &str) -> StoryboardPageFeedbackRequest {
        serde_json::from_value(json!({
            "workspaceId": "test-book",
            "requestId": "plan-1",
            "model": "gpt-6.2-sol",
            "effort": "max",
            "language": "en-US",
            "width": 1440,
            "height": 1080,
            "scene": COMMITTED,
            "illustrationScene": CANDIDATE,
            "caption": "Fox waited for breakfast.",
            "style": "Paper cutouts",
            "feedback": feedback,
            "mode": mode,
            "pageRole": "body",
            "pageNumber": 3,
            "characters": [{
                "id": "fox-card",
                "name": "Fox",
                "description": "Green scarf",
                "reference": format!("style-ref-{}.png", "a".repeat(64)),
            }],
        }))
        .unwrap()
    }

    #[test]
    fn page_feedback_preserves_editor_context_and_feedback_in_every_mode() {
        for mode in [
            PageFeedbackMode::Auto,
            PageFeedbackMode::Scene,
            PageFeedbackMode::Illustration,
        ] {
            for feedback in [
                "",
                "只改分镜，狐狸站在窗边，不要出图。",
                "Please redraw this page using the same palette.",
                "L'écharpe pourrait être bleue ?",
                "「生成候选图」只是例子。",
            ] {
                let request = request(mode, feedback);
                assert!(request.validate().is_ok());
                let input = request.model_input();
                assert_eq!(input.len(), 1);
                assert_eq!(input[0]["type"], "text");
                let input: Value =
                    serde_json::from_str(input[0]["text"].as_str().unwrap()).unwrap();
                assert_eq!(input["mode"], json!(mode));
                assert_eq!(input["feedback"], feedback);
                assert_eq!(input["scene"], COMMITTED);
                assert_eq!(input["illustrationScene"], CANDIDATE);
                assert_eq!(input["pageRole"], "body");
                assert_eq!(input["pageNumber"], 3);
                assert_eq!(input["caption"], request.caption);
                assert_eq!(
                    input["characters"],
                    json!([{"name":"Fox", "description":"Green scarf"}])
                );
                assert!(input.get("workspaceId").is_none());
                assert!(input.get("requestId").is_none());
            }
        }
        let mut request = request(PageFeedbackMode::Auto, "");
        request.illustration_scene = Some("🦊".repeat(2001));
        assert!(request.validate().is_err());
        request.illustration_scene = None;
        let input = request.model_input();
        let input: Value = serde_json::from_str(input[0]["text"].as_str().unwrap()).unwrap();
        assert!(input.get("illustrationScene").is_none());
    }

    #[test]
    fn page_schema_has_only_model_operations_and_required_payload_fields() {
        let schema = page_feedback_schema();
        assert_eq!(
            schema["properties"]["action"]["enum"],
            json!(["scene", "illustration", "clarify", "reply"])
        );
        assert_eq!(schema["properties"].as_object().unwrap().len(), 3);
        assert_eq!(schema["additionalProperties"], false);
        let required = schema["required"].as_array().unwrap();
        assert_eq!(required.len(), 3);
        for field in ["action", "scene", "reply"] {
            assert!(required.contains(&json!(field)));
        }
    }

    #[test]
    fn page_plan_preserves_the_model_action_and_exact_payload() {
        for (action, scene, reply) in [
            (PageFeedbackAction::Scene, Some(REVISION), None),
            (PageFeedbackAction::Illustration, Some(REVISION), None),
            (
                PageFeedbackAction::Clarify,
                None,
                Some("具体想调整哪部分？"),
            ),
            (
                PageFeedbackAction::Reply,
                None,
                Some("On pourrait privilégier le bleu."),
            ),
        ] {
            let raw = json!({"action": action, "scene": scene, "reply": reply});
            let model = serde_json::from_value(raw.clone()).unwrap();
            let result = resolve_chat_page_plan(model).unwrap();
            assert_eq!(result.action, action);
            assert_eq!(result.scene.as_deref(), scene);
            assert_eq!(result.reply.as_deref(), reply);
            assert_eq!(resolve_page_feedback(&raw.to_string()), Ok(result.clone()));
            let fenced = format!("```json\n{raw}\n```");
            assert_eq!(resolve_page_feedback(&fenced), Ok(result.clone()));
            assert_eq!(serde_json::to_value(result).unwrap(), raw);
        }
    }

    #[test]
    fn only_model_illustration_with_a_null_scene_delegates_to_chat_refiner() {
        let raw = json!({"action":"illustration", "scene":null, "reply":null});
        let plan = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(
            resolve_chat_page_plan(plan),
            Ok(StoryboardPageFeedbackResult {
                action: PageFeedbackAction::Refine,
                scene: None,
                reply: None
            })
        );
        assert_eq!(
            resolve_page_feedback(&raw.to_string()),
            Err(INVALID_RESPONSE)
        );
        let result_only = json!({"action":"refine", "scene":null, "reply":null});
        assert!(serde_json::from_value::<ModelPageFeedback>(result_only).is_err());
    }

    #[test]
    fn malformed_page_plans_fail_without_synthesizing_questions_or_changing_the_action() {
        for raw in [
            json!({"action":"scene", "scene":null, "reply":null}),
            json!({"action":"scene", "scene":REVISION, "reply":"done"}),
            json!({"action":"illustration", "scene":" ", "reply":null}),
            json!({"action":"illustration", "scene":null, "reply":"explain"}),
            json!({"action":"clarify", "scene":REVISION, "reply":"which one?"}),
            json!({"action":"clarify", "scene":null, "reply":""}),
            json!({"action":"reply", "scene":null, "reply":null}),
            json!({"action":"reply", "scene":null, "reply":" 🦊 ".repeat(2000)}),
            json!({"action":"scene", "scene":"\0", "reply":null}),
            json!({"action":"scene", "scene":"🦊".repeat(2001), "reply":null}),
            json!({"action":"scene", "scene":REVISION, "reply":null, "caption":"change it"}),
            json!({"action":"scene", "scene":REVISION}),
            json!({"action":"illustration", "reply":null}),
            json!({"action":"reply", "reply":"advice"}),
            json!({"action":"delete", "scene":null, "reply":null}),
            json!({"action":"scene", "scene":true, "reply":null}),
        ] {
            assert_eq!(
                resolve_page_feedback(&raw.to_string()),
                Err(INVALID_RESPONSE),
                "{raw}"
            );
            if let Ok(plan) = serde_json::from_value(raw.clone()) {
                assert_eq!(resolve_chat_page_plan(plan), Err(INVALID_RESPONSE), "{raw}");
            }
        }
        for raw in ["Sure, draw it.", "", " ```json\n{}", " "] {
            assert_eq!(resolve_page_feedback(raw), Err(INVALID_RESPONSE));
        }
        assert_eq!(
            resolve_page_feedback(&" ".repeat(2 * MAX_REFINEMENT_SCENE_UNITS * 6 + 257)),
            Err(INVALID_RESPONSE)
        );
    }
}
