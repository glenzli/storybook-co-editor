use crate::infer_local::{read_json, CredentialScope, LocalConnection, LocalError, CORE};
use reqwest::{multipart, Method};
use serde_json::{json, Value};
use std::time::Duration;

const TRANSCRIPTION: &str = "infer.audio.transcription@20260814.1";
const LOCAL_UNAVAILABLE: &str = "DICTATION_INFER_UNAVAILABLE";
const LOCAL_CREDENTIAL: &str = "DICTATION_INFER_CREDENTIAL";

pub(super) async fn transcribe(wav: Vec<u8>) -> Result<String, &'static str> {
    transcribe_local(wav).await.map_err(|error| match error {
        LocalError::Unavailable => LOCAL_UNAVAILABLE,
        LocalError::Credential => LOCAL_CREDENTIAL,
    })
}

async fn transcribe_local(wav: Vec<u8>) -> Result<String, LocalError> {
    let connection = LocalConnection::connect(Duration::from_secs(38), CredentialScope::Dictation)?;
    let inspect = |route| {
        let request = connection.request(Method::GET, route);
        async move {
            let response = request.send().await.map_err(|_| LocalError::Unavailable)?;
            read_json::<Value>(response, 512 * 1024).await
        }
    };
    let contract = inspect("/infer/v1/contract").await?;
    if contract["core_contract"] != CORE || contract["supported_core_contracts"] != json!([CORE]) {
        return Err(LocalError::Unavailable);
    }
    let catalog = inspect("/infer/v1/capabilities").await?;
    if !catalog["capabilities"].as_array().is_some_and(|list| {
        list.iter().any(|item| {
            item["id"] == "infer.audio.transcription" && item["schema_version"] == "20260814.1"
        })
    }) {
        return Err(LocalError::Unavailable);
    }

    let form = multipart::Form::new()
        .text("model", "audio.transcribe")
        .text("response_format", "json")
        .text(
            "metadata",
            json!({
                "infer.placement": "local_only",
                "infer.prefer": "local",
                "infer.offline_required": "true",
                "infer.fallback": "none",
                "infer.max_cost_usd": "0",
            })
            .to_string(),
        )
        .part(
            "file",
            multipart::Part::bytes(wav)
                .file_name("dictation.wav")
                .mime_str("audio/wav")
                .map_err(|_| LocalError::Unavailable)?,
        );
    let response = connection
        .request(Method::POST, "/v1/audio/transcriptions")
        .header("Infer-Capability-Contract", TRANSCRIPTION)
        .multipart(form)
        .send()
        .await
        .map_err(|_| LocalError::Unavailable)?;
    let result: Value = read_json(response, 96 * 1024).await?;
    result["text"]
        .as_str()
        .map(str::to_owned)
        .ok_or(LocalError::Unavailable)
}
