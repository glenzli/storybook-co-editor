use serde_json::{Map, Value};

pub(super) fn profile_status(value: &str) -> &str {
    match value {
        "text-only"
        | "unvalidated"
        | "experimental"
        | "draft"
        | "validated"
        | "validated-with-references"
        | "validated-text-only"
        | "pilot-passed"
        | "pilot-passed-with-references" => value,
        _ => "unvalidated",
    }
}

fn evaluation_status(value: &str) -> Option<&str> {
    match value {
        "passed"
        | "failed"
        | "untested"
        | "exploratory"
        | "single-scene exploratory"
        | "pilot-passed"
        | "pilot-passed-with-references"
        | "experimental"
        | "draft"
        | "validated"
        | "validated-with-references"
        | "validated-text-only"
        | "text-only"
        | "unvalidated" => Some(value),
        _ => None,
    }
}

fn condition(value: &str) -> Option<&str> {
    matches!(value, "references" | "textOnly").then_some(value)
}

fn model_token(value: &str) -> Option<&str> {
    // Provider identifiers are not URLs or filesystem paths.
    (!value.is_empty()
        && value.len() <= 96
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'+')))
    .then_some(value)
}

fn effort(value: &str) -> Option<&str> {
    matches!(
        value,
        "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "auto"
    )
    .then_some(value)
}

fn provider(value: &str) -> Option<&str> {
    matches!(value, "codex" | "agy" | "gemini" | "openai" | "google").then_some(value)
}

fn round_label(value: &str) -> Option<&str> {
    matches!(
        value,
        "a-baseline" | "a-refined-1" | "a-refined-2" | "b-baseline" | "b-fitted" | "b-text-only"
    )
    .then_some(value)
}

fn insert_token(
    output: &mut Map<String, Value>,
    key: &str,
    value: Option<&Value>,
    validate: fn(&str) -> Option<&str>,
) {
    if let Some(value) = value.and_then(Value::as_str).and_then(validate) {
        output.insert(key.to_owned(), Value::String(value.to_owned()));
    }
}

fn score(value: Option<&Value>, maximum: f64) -> Option<Value> {
    let value = value?;
    let numeric = value.as_f64()?;
    (0.0..=maximum).contains(&numeric).then(|| value.clone())
}

fn insert_score(output: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    if let Some(score) = score(value, 100.0) {
        output.insert(key.to_owned(), score);
    }
}

fn insert_bool(output: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    if let Some(value) = value.and_then(Value::as_bool) {
        output.insert(key.to_owned(), Value::Bool(value));
    }
}

pub(super) fn generator(value: Option<&Value>) -> Option<Value> {
    let input = value?.as_object()?;
    let mut output = Map::new();
    insert_token(&mut output, "provider", input.get("provider"), provider);
    for key in ["model", "criticModel"] {
        insert_token(&mut output, key, input.get(key), model_token);
    }
    for key in ["effort", "criticEffort"] {
        insert_token(&mut output, key, input.get(key), effort);
    }
    insert_token(
        &mut output,
        "cliVersion",
        input.get("cliVersion").or_else(|| input.get("cli_version")),
        model_token,
    );
    insert_token(
        &mut output,
        "imageBackendVersion",
        input
            .get("imageBackendVersion")
            .or_else(|| input.get("image_backend_version"))
            .or_else(|| input.get("backend")),
        model_token,
    );
    (!output.is_empty()).then_some(Value::Object(output))
}

fn insert_dimensions(output: &mut Map<String, Value>, value: Option<&Value>) {
    let Some(dimensions) = value.and_then(Value::as_object) else {
        return;
    };
    let dimensions: Map<_, _> = ["materials", "lines", "forms", "color", "composition"]
        .into_iter()
        .filter_map(|key| score(dimensions.get(key), 4.0).map(|score| (key.to_owned(), score)))
        .collect();
    if !dimensions.is_empty() {
        output.insert("dimensions".to_owned(), Value::Object(dimensions));
    }
}

fn selected_legacy_evaluation(input: &Map<String, Value>) -> Option<&Value> {
    let selected = input.get("selectedRoundId")?.as_str()?;
    let round = input
        .get("rounds")?
        .as_array()?
        .iter()
        .find(|round| round.get("id").and_then(Value::as_str) == Some(selected))?;
    round.get("evaluation")
}

pub(super) fn validation(value: Option<&Value>) -> Option<Value> {
    let input = value?.as_object()?;
    let mut output = Map::new();
    for key in ["state", "status", "referenceAssisted", "textOnly"] {
        insert_token(&mut output, key, input.get(key), evaluation_status);
    }
    insert_token(&mut output, "condition", input.get("condition"), condition);
    insert_token(&mut output, "round", input.get("round"), round_label);
    for key in [
        "score",
        "visualScore",
        "holdoutScore",
        "threshold",
        "referenceAssistedScore",
        "textOnlyScore",
    ] {
        insert_score(&mut output, key, input.get(key));
    }
    for key in [
        "validationPassed",
        "contentPass",
        "referenceAssistedContentPass",
        "textOnlyContentPass",
    ] {
        insert_bool(&mut output, key, input.get(key));
    }
    for key in ["referenceAssistedChecks", "textOnlyChecks"] {
        if let Some(value) = input
            .get(key)
            .and_then(Value::as_u64)
            .filter(|value| *value <= 128)
        {
            output.insert(key.to_owned(), value.into());
        }
    }
    insert_dimensions(&mut output, input.get("dimensions"));
    if let Some(evaluation) = selected_legacy_evaluation(input) {
        // Salvage only the selected legacy round's scalar results.
        if !output.contains_key("score") {
            insert_score(&mut output, "score", evaluation.get("score"));
        }
        if !output.contains_key("contentPass") {
            insert_bool(&mut output, "contentPass", evaluation.get("contentPass"));
        }
        if !output.contains_key("dimensions") {
            insert_dimensions(&mut output, evaluation.get("dimensions"));
        }
    }
    (!output.is_empty()).then_some(Value::Object(output))
}
