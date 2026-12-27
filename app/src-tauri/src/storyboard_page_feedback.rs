use crate::codex_image_edit::valid_refined_scene;
use serde::{Deserialize, Serialize};

const INVALID_RESPONSE: &str = "CODEX_INVALID_RESPONSE";

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PageFeedbackMode {
    #[default]
    Auto,
    Scene,
    Illustration,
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const REVISION: &str = "A fox with a green scarf stands by the window.";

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
            let result = serde_json::from_value(raw.clone())
                .map_err(|_| INVALID_RESPONSE)
                .and_then(resolve_chat_page_plan);
            assert_eq!(result, Err(INVALID_RESPONSE), "{raw}");
        }
    }
}
