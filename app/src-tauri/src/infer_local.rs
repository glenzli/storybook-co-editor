use reqwest::{Client, Method, RequestBuilder, Response};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::{
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::Read,
    net::SocketAddr,
    path::{Path, PathBuf},
    time::Duration,
};

pub(crate) const CORE: &str = "infer-runtime.consumer-core@20260813.1";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LocalError {
    Unavailable,
    Credential,
}

#[derive(Clone, Copy)]
pub(crate) enum CredentialScope {
    Dictation,
    PixelSeal,
}

pub(crate) struct LocalConnection {
    client: Client,
    endpoint: String,
    credential: String,
}

impl LocalConnection {
    pub(crate) fn connect(timeout: Duration, scope: CredentialScope) -> Result<Self, LocalError> {
        let endpoint = discover()?;
        let credential = read_credential(scope)?;
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3))
            .timeout(timeout)
            .build()
            .map_err(|_| LocalError::Unavailable)?;
        Ok(Self {
            client,
            endpoint,
            credential,
        })
    }

    pub(crate) fn request(&self, method: Method, route: &str) -> RequestBuilder {
        self.client
            .request(method, format!("{}{route}", self.endpoint))
            .header("Infer-Consumer-Contract", CORE)
            .bearer_auth(&self.credential)
    }
}

pub(crate) fn check_access(response: &Response) -> Result<(), LocalError> {
    if matches!(response.status().as_u16(), 401 | 403) {
        return Err(LocalError::Credential);
    }
    Ok(())
}

pub(crate) async fn read_body(mut response: Response, limit: usize) -> Result<Vec<u8>, LocalError> {
    check_access(&response)?;
    if !response.status().is_success() {
        return Err(LocalError::Unavailable);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| LocalError::Unavailable)?
    {
        if chunk.len() > limit - bytes.len() {
            return Err(LocalError::Unavailable);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(crate) async fn read_json<T: DeserializeOwned>(
    response: Response,
    limit: usize,
) -> Result<T, LocalError> {
    serde_json::from_slice(&read_body(response, limit).await?).map_err(|_| LocalError::Unavailable)
}

fn discover() -> Result<String, LocalError> {
    let root = std::env::var_os("INFRA_PROTOCOL_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("infra-protocol"));
    let registrations = root.join("registrations");
    for directory in [&root, &registrations] {
        let metadata = fs::symlink_metadata(directory).map_err(|_| LocalError::Unavailable)?;
        if !directory.is_absolute() || !metadata.is_dir() || !owner_only(&metadata) {
            return Err(LocalError::Unavailable);
        }
    }
    let bytes = private_file(&registrations.join("infer-runtime--local.json"), 64 * 1024)
        .map_err(|_| LocalError::Unavailable)?;
    let registration: Value =
        serde_json::from_slice(&bytes).map_err(|_| LocalError::Unavailable)?;
    read_endpoint(&registration)
}

fn read_endpoint(registration: &Value) -> Result<String, LocalError> {
    if registration["schema"] != "infra.discovery.registration"
        || registration["schema_version"] != "20260812.1"
        || registration["service"]["kind"] != "infer-runtime"
        || registration["service"]["instance_id"] != "local"
    {
        return Err(LocalError::Unavailable);
    }
    let mut offers = registration["offers"]
        .as_array()
        .ok_or(LocalError::Unavailable)?
        .iter()
        .filter(|offer| {
            offer["protocol"] == "infer-runtime.consumer-core"
                && offer["binding"] == "infer-runtime.http-loopback"
                && offer["protocol_versions"] == json!(["20260813.1"])
        });
    let endpoint = offers
        .next()
        .and_then(|offer| offer["endpoint"].as_str())
        .ok_or(LocalError::Unavailable)?;
    let authority = endpoint
        .strip_prefix("http://")
        .ok_or(LocalError::Unavailable)?;
    let address: SocketAddr = authority.parse().map_err(|_| LocalError::Unavailable)?;
    if offers.next().is_some()
        || !address.ip().is_loopback()
        || address.port() == 0
        || authority != address.to_string()
    {
        return Err(LocalError::Unavailable);
    }
    Ok(endpoint.to_owned())
}

fn credential_file(
    scope: CredentialScope,
    directory: Option<&Path>,
    shared_override: Option<OsString>,
    watermark_override: Option<OsString>,
) -> Option<PathBuf> {
    if matches!(scope, CredentialScope::PixelSeal) {
        if let Some(path) = watermark_override {
            return Some(path.into());
        }
        if let Some(path) = directory.map(|dir| dir.join("pixelseal-credential")) {
            // A configured but unusable credential should report its own
            // error. Only an absent file uses the shared Storybook grant.
            if !matches!(fs::symlink_metadata(&path), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
            {
                return Some(path);
            }
        }
    }
    shared_override
        .map(PathBuf::from)
        .or_else(|| directory.map(|dir| dir.join("infer-credential")))
}

fn read_credential(scope: CredentialScope) -> Result<String, LocalError> {
    let directory = std::env::home_dir().map(|home| home.join(".config/storybook-co-editor"));
    let path = credential_file(
        scope,
        directory.as_deref(),
        std::env::var_os("STORYBOOK_INFER_CREDENTIAL_FILE"),
        std::env::var_os("STORYBOOK_PIXELSEAL_CREDENTIAL_FILE"),
    )
    .ok_or(LocalError::Credential)?;
    let bytes = private_file(&path, 4096).map_err(|_| LocalError::Credential)?;
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| LocalError::Credential)?
        .trim();
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(LocalError::Credential);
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
    fn watermark_and_dictation_keep_their_own_credentials() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let fallback = root.join("infer-credential");
        let watermark = root.join("pixelseal-credential");
        assert_eq!(
            credential_file(CredentialScope::PixelSeal, Some(root), None, None),
            Some(fallback.clone())
        );
        File::create(&watermark).unwrap();
        assert_eq!(
            credential_file(CredentialScope::PixelSeal, Some(root), None, None),
            Some(watermark)
        );
        assert_eq!(
            credential_file(
                CredentialScope::Dictation,
                Some(root),
                None,
                Some("dedicated.token".into())
            ),
            Some(fallback),
        );
        let configured = OsString::from("configured-watermark.token");
        assert_eq!(
            credential_file(
                CredentialScope::PixelSeal,
                Some(root),
                Some("shared.token".into()),
                Some(configured.clone())
            ),
            Some(configured.into()),
        );
    }

    #[test]
    fn accepts_only_the_exact_loopback_offer() {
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
        assert_eq!(read_endpoint(&registration), Err(LocalError::Unavailable));
    }
}
