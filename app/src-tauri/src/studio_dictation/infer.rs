use reqwest::{multipart, Client, Response};
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::Read,
    net::SocketAddr,
    path::{Path, PathBuf},
    time::Duration,
};

const CORE: &str = "infer-runtime.consumer-core@20260813.1";
const TRANSCRIPTION: &str = "infer.audio.transcription@20260814.1";
const LOCAL_UNAVAILABLE: &str = "DICTATION_INFER_UNAVAILABLE";
const LOCAL_CREDENTIAL: &str = "DICTATION_INFER_CREDENTIAL";

pub(super) async fn transcribe(wav: Vec<u8>) -> Result<String, &'static str> {
    let endpoint = discover()?;
    let credential = read_credential()?;
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(38))
        .build()
        .map_err(|_| LOCAL_UNAVAILABLE)?;
    let contract = inspect(&client, &endpoint, "/infer/v1/contract").await?;
    if contract["core_contract"] != CORE || contract["supported_core_contracts"] != json!([CORE]) {
        return Err(LOCAL_UNAVAILABLE);
    }
    let catalog = inspect(&client, &endpoint, "/infer/v1/capabilities").await?;
    if !catalog["capabilities"].as_array().is_some_and(|list| {
        list.iter().any(|item| {
            item["id"] == "infer.audio.transcription" && item["schema_version"] == "20260814.1"
        })
    }) {
        return Err(LOCAL_UNAVAILABLE);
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
                .map_err(|_| LOCAL_UNAVAILABLE)?,
        );
    let response = client
        .post(format!("{endpoint}/v1/audio/transcriptions"))
        .header("Infer-Consumer-Contract", CORE)
        .header("Infer-Capability-Contract", TRANSCRIPTION)
        .bearer_auth(credential)
        .multipart(form)
        .send()
        .await
        .map_err(|_| LOCAL_UNAVAILABLE)?;
    if matches!(response.status().as_u16(), 401 | 403) {
        return Err(LOCAL_CREDENTIAL);
    }
    let result = read_json(response, 96 * 1024).await?;
    result["text"]
        .as_str()
        .map(str::to_owned)
        .ok_or(LOCAL_UNAVAILABLE)
}

async fn inspect(client: &Client, base: &str, route: &str) -> Result<Value, &'static str> {
    let request = client
        .get(format!("{base}{route}"))
        .header("Infer-Consumer-Contract", CORE);
    let response = request.send().await.map_err(|_| LOCAL_UNAVAILABLE)?;
    read_json(response, 512 * 1024).await
}

async fn read_json(mut response: Response, limit: usize) -> Result<Value, &'static str> {
    if !response.status().is_success() {
        return Err(LOCAL_UNAVAILABLE);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| LOCAL_UNAVAILABLE)? {
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(LOCAL_UNAVAILABLE);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| LOCAL_UNAVAILABLE)
}

fn discover() -> Result<String, &'static str> {
    let root = std::env::var_os("INFRA_PROTOCOL_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("infra-protocol"));
    let registrations = root.join("registrations");
    for directory in [&root, &registrations] {
        let metadata = fs::symlink_metadata(directory).map_err(|_| LOCAL_UNAVAILABLE)?;
        if !directory.is_absolute() || !metadata.is_dir() || !owner_only(&metadata) {
            return Err(LOCAL_UNAVAILABLE);
        }
    }
    let bytes = private_file(&registrations.join("infer-runtime--local.json"), 64 * 1024)
        .map_err(|_| LOCAL_UNAVAILABLE)?;
    let registration: Value = serde_json::from_slice(&bytes).map_err(|_| LOCAL_UNAVAILABLE)?;
    read_endpoint(&registration)
}

fn read_endpoint(registration: &Value) -> Result<String, &'static str> {
    if registration["schema"] != "infra.discovery.registration"
        || registration["schema_version"] != "20260812.1"
        || registration["service"]["kind"] != "infer-runtime"
        || registration["service"]["instance_id"] != "local"
    {
        return Err(LOCAL_UNAVAILABLE);
    }
    let mut offers = registration["offers"]
        .as_array()
        .ok_or(LOCAL_UNAVAILABLE)?
        .iter()
        .filter(|offer| {
            offer["protocol"] == "infer-runtime.consumer-core"
                && offer["binding"] == "infer-runtime.http-loopback"
                && offer["protocol_versions"] == json!(["20260813.1"])
        });
    let endpoint = offers
        .next()
        .and_then(|offer| offer["endpoint"].as_str())
        .ok_or(LOCAL_UNAVAILABLE)?;
    let authority = endpoint.strip_prefix("http://").ok_or(LOCAL_UNAVAILABLE)?;
    let address: SocketAddr = authority.parse().map_err(|_| LOCAL_UNAVAILABLE)?;
    if offers.next().is_some()
        || !address.ip().is_loopback()
        || address.port() == 0
        || authority != address.to_string()
    {
        return Err(LOCAL_UNAVAILABLE);
    }
    Ok(endpoint.to_owned())
}

fn read_credential() -> Result<String, &'static str> {
    let path = std::env::var_os("STORYBOOK_INFER_CREDENTIAL_FILE")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::home_dir()
                .map(|home| home.join(".config/storybook-co-editor/infer-credential"))
        })
        .ok_or(LOCAL_CREDENTIAL)?;
    let bytes = private_file(&path, 4096).map_err(|_| LOCAL_CREDENTIAL)?;
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| LOCAL_CREDENTIAL)?
        .trim();
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(LOCAL_CREDENTIAL);
    }
    Ok(text.into())
}

fn private_file(path: &Path, limit: u64) -> std::io::Result<Vec<u8>> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file: File = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || !owner_only(&metadata) {
        return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidData));
    }
    Ok(bytes)
}

fn owner_only(metadata: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        metadata.uid() == unsafe { libc::geteuid() } && metadata.mode() & 0o077 == 0
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_transcription_accepts_only_the_exact_loopback_offer() {
        let mut registration = json!({
            "schema": "infra.discovery.registration", "schema_version": "20260812.1",
            "service": {"kind": "infer-runtime", "instance_id": "local"},
            "offers": [{
                "protocol": "infer-runtime.consumer-core", "binding": "infer-runtime.http-loopback",
                "protocol_versions": ["20260813.1"], "endpoint": "http://127.0.0.1:8787"
            }]
        });
        assert_eq!(
            read_endpoint(&registration),
            Ok("http://127.0.0.1:8787".into())
        );
        registration["offers"][0]["endpoint"] = json!("http://192.168.1.1:8787");
        assert_eq!(read_endpoint(&registration), Err(LOCAL_UNAVAILABLE));
    }
}
