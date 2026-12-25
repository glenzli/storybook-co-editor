use axum::{
    extract::{Path as AxumPath, State},
    http::{header, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use std::{
    fs::{self, File},
    io::{ErrorKind, Read},
    net::{Ipv4Addr, TcpListener},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};
use tower_http::cors::CorsLayer;

use crate::codex_image_edit::valid_image_filename;
use crate::project_manager::ProjectManager;
use crate::{mcp_server, project_operations, project_storage, storyboard_assets};

pub(crate) fn bind_listener() -> std::io::Result<TcpListener> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

pub async fn start_server(app_handle: AppHandle, listener: TcpListener) {
    let cors = CorsLayer::new()
        .allow_origin([
            HeaderValue::from_static("http://localhost:5173"),
            HeaderValue::from_static("http://127.0.0.1:5173"),
            HeaderValue::from_static("tauri://localhost"),
            HeaderValue::from_static("https://tauri.localhost"),
        ])
        .allow_methods([Method::GET, Method::HEAD]);

    let assets = Router::new()
        .route(
            "/workspaces/{workspace_id}/images/{filename}",
            get(serve_image),
        )
        .route(
            "/workspaces/{workspace_id}/generated-images/{filename}",
            get(serve_generated_image),
        )
        .layer(cors)
        .with_state(app_handle.clone());
    #[cfg(target_os = "macos")]
    let assets = assets.merge(notification_peer_router(app_handle.clone()));
    let app = match mcp_server::peer_router(app_handle) {
        Ok(mcp) => assets.merge(mcp),
        Err(_) => {
            log::error!("Failed to initialize Storybook instance MCP server");
            assets
        }
    };

    let listener = match tokio::net::TcpListener::from_std(listener) {
        Ok(listener) => listener,
        Err(error) => {
            log::error!("Failed to adopt Storybook listener: {error}");
            return;
        }
    };
    if let Err(error) = axum::serve(listener, app).await {
        log::error!("Storybook instance server exited: {error}");
    }
}

#[cfg(target_os = "macos")]
fn notification_peer_router(app: AppHandle) -> Router {
    Router::new()
        .route(
            crate::illustration_notification::NOTIFICATION_OPEN_PATH,
            axum::routing::post(illustration_notification_open),
        )
        .layer(axum::extract::DefaultBodyLimit::max(1024))
        .with_state(app)
}

#[cfg(target_os = "macos")]
fn validate_notification_peer_headers(
    headers: &axum::http::HeaderMap,
    port: u16,
    peer_token: &str,
) -> Result<(), StatusCode> {
    let one = |name| {
        let headers = headers.get_all(name);
        let mut values = headers.iter();
        let value = values.next()?.to_str().ok()?;
        values.next().is_none().then_some(value)
    };
    if headers.contains_key(header::ORIGIN)
        || one(header::HOST) != Some(format!("127.0.0.1:{port}").as_str())
    {
        return Err(StatusCode::FORBIDDEN);
    }
    if one(header::AUTHORIZATION).and_then(|value| value.strip_prefix("Bearer "))
        != Some(peer_token)
    {
        return Err(StatusCode::UNAUTHORIZED);
    }
    if one(header::CONTENT_TYPE) != Some("application/json") {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
async fn illustration_notification_open(
    State(app): State<AppHandle>,
    headers: axum::http::HeaderMap,
    body: axum::body::Bytes,
) -> StatusCode {
    let Ok(record) = crate::app_instance::local_record(&app) else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    if let Err(status) =
        validate_notification_peer_headers(&headers, record.port, &record.peer_token)
    {
        return status;
    }
    if crate::illustration_notification::receive_peer_open(&app, &body).await {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    }
}

fn active_workspace_dir(app: &AppHandle, workspace_id: &str) -> Result<PathBuf, String> {
    let manager = app.state::<ProjectManager>();
    project_operations::require_workspace(&manager, workspace_id)?;
    project_storage::get_workspace_dir(app, workspace_id)
}

#[derive(Clone, Copy)]
enum AssetKind {
    Image,
    Generated,
}

fn regular_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir())
}

fn regular_workspace(workspace: &Path) -> bool {
    regular_directory(workspace) && workspace.parent().is_some_and(regular_directory)
}

fn image_content_type(filename: &str) -> Option<&'static str> {
    let extension = Path::new(filename)
        .extension()?
        .to_str()?
        .to_ascii_lowercase();
    Some(match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "avif" => "image/avif",
        _ => return None,
    })
}

fn artwork_path(workspace: &Path, filename: &str, allow_legacy_trash: bool) -> Option<PathBuf> {
    let root = workspace.join(filename);
    match fs::symlink_metadata(&root) {
        Ok(metadata) => metadata.is_file().then_some(root),
        Err(error) if allow_legacy_trash && error.kind() == ErrorKind::NotFound => {
            let trash = workspace.join("trash");
            if !regular_directory(&trash) {
                return None;
            }
            let path = trash.join(filename);
            if !fs::symlink_metadata(&path).is_ok_and(|metadata| metadata.is_file()) {
                return None;
            }
            // Only listed discards are restorable; older folders can also
            // contain unrelated debris that does not belong to the book.
            project_storage::load_state(workspace)
                .ok()?
                .trashed_images
                .iter()
                .any(|discard| discard == filename)
                .then_some(path)
        }
        Err(_) => None,
    }
}

fn asset_path(
    workspace: &Path,
    filename: &str,
    kind: AssetKind,
) -> Option<(PathBuf, &'static str)> {
    if !valid_image_filename(filename) || !regular_workspace(workspace) {
        return None;
    }
    let (path, content_type) = match kind {
        AssetKind::Image => {
            let path = if storyboard_assets::is_reference_filename(filename) {
                storyboard_assets::reference_path(workspace, filename).ok()?
            } else {
                artwork_path(workspace, filename, true)?
            };
            (path, image_content_type(filename)?)
        }
        AssetKind::Generated => {
            let hash = filename.strip_prefix("codex-")?.strip_suffix(".png")?;
            if hash.len() != 64 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return None;
            }
            let directory = workspace.join("codex-candidates");
            if !regular_directory(&directory) {
                return None;
            }
            (directory.join(filename), "image/png")
        }
    };
    fs::symlink_metadata(&path)
        .is_ok_and(|metadata| metadata.is_file())
        .then_some((path, content_type))
}

fn open_regular_file(path: &Path) -> Option<File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).ok()?;
    file.metadata().ok()?.is_file().then_some(file)
}

pub(crate) fn open_project_artwork(
    workspace: &Path,
    filename: &str,
    allow_legacy_trash: bool,
) -> Option<File> {
    if !valid_image_filename(filename)
        || image_content_type(filename).is_none()
        || storyboard_assets::is_reference_filename(filename)
        || !regular_workspace(workspace)
    {
        return None;
    }
    open_regular_file(&artwork_path(workspace, filename, allow_legacy_trash)?)
}

fn read_asset(
    workspace: &Path,
    filename: &str,
    kind: AssetKind,
) -> Option<(Vec<u8>, &'static str)> {
    let (path, content_type) = asset_path(workspace, filename, kind)?;
    let mut file = open_regular_file(&path)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    Some((bytes, content_type))
}

async fn serve_asset(
    app: AppHandle,
    workspace_id: String,
    filename: String,
    kind: AssetKind,
) -> Response {
    let Ok(workspace) = active_workspace_dir(&app, &workspace_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let result = tokio::task::spawn_blocking(move || read_asset(&workspace, &filename, kind)).await;
    // Do not serve the prior workspace if a project closed during the read.
    if active_workspace_dir(&app, &workspace_id).is_err() {
        return StatusCode::NOT_FOUND.into_response();
    }
    match result {
        Ok(Some((bytes, content_type))) => (
            [
                (header::CONTENT_TYPE, content_type),
                (header::CACHE_CONTROL, "no-store"),
            ],
            bytes,
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn serve_image(
    State(app): State<AppHandle>,
    AxumPath((workspace_id, filename)): AxumPath<(String, String)>,
) -> Response {
    serve_asset(app, workspace_id, filename, AssetKind::Image).await
}

async fn serve_generated_image(
    State(app): State<AppHandle>,
    AxumPath((workspace_id, filename)): AxumPath<(String, String)>,
) -> Response {
    serve_asset(app, workspace_id, filename, AssetKind::Generated).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storyboard_jobs::TaskDirectory;

    #[cfg(target_os = "macos")]
    #[test]
    fn illustration_notification_peer_requires_local_host_no_origin_and_exact_token() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:6655"));
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        assert_eq!(
            validate_notification_peer_headers(&headers, 6655, "test-token"),
            Err(StatusCode::UNAUTHORIZED)
        );
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer test-token"),
        );
        assert!(validate_notification_peer_headers(&headers, 6655, "test-token").is_ok());
        assert_eq!(
            validate_notification_peer_headers(&headers, 6656, "test-token"),
            Err(StatusCode::FORBIDDEN)
        );
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("tauri://localhost"),
        );
        assert_eq!(
            validate_notification_peer_headers(&headers, 6655, "test-token"),
            Err(StatusCode::FORBIDDEN)
        );
        headers.remove(header::ORIGIN);
        headers.append(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer other"),
        );
        assert_eq!(
            validate_notification_peer_headers(&headers, 6655, "test-token"),
            Err(StatusCode::UNAUTHORIZED)
        );
    }

    #[test]
    fn listeners_have_distinct_loopback_ports() {
        let first = bind_listener().unwrap();
        let second = bind_listener().unwrap();
        let first = first.local_addr().unwrap();
        let second = second.local_addr().unwrap();
        assert!(first.ip().is_loopback());
        assert!(second.ip().is_loopback());
        assert_ne!(first.port(), second.port());
    }

    #[test]
    fn asset_reads_remain_scoped_to_the_current_workspace_and_kind() {
        let directory = TaskDirectory::create().unwrap();
        let first = directory.path().join("first");
        let second = directory.path().join("second");
        for (workspace, content) in [(&first, "first"), (&second, "second")] {
            fs::create_dir(workspace).unwrap();
            fs::create_dir(workspace.join("codex-candidates")).unwrap();
            fs::write(workspace.join("cover.png"), content).unwrap();
            fs::write(
                workspace
                    .join("codex-candidates")
                    .join(format!("codex-{}.png", "a".repeat(64))),
                content,
            )
            .unwrap();
            fs::write(workspace.join("project.json"), "state").unwrap();
        }
        let candidate = format!("codex-{}.png", "a".repeat(64));
        for (workspace, content) in [(&first, "first"), (&second, "second")] {
            assert_eq!(
                read_asset(workspace, "cover.png", AssetKind::Image),
                Some((content.as_bytes().to_vec(), "image/png"))
            );
            assert_eq!(
                read_asset(workspace, &candidate, AssetKind::Generated),
                Some((content.as_bytes().to_vec(), "image/png"))
            );
            assert!(read_asset(workspace, &candidate, AssetKind::Image).is_none());
            assert!(read_asset(workspace, "project.json", AssetKind::Image).is_none());
            assert!(read_asset(workspace, "../cover.png", AssetKind::Image).is_none());
            assert!(read_asset(workspace, "cover.png", AssetKind::Generated).is_none());
        }
        let manager = ProjectManager::default();
        let first_id = uuid::Uuid::new_v4().to_string();
        let second_id = uuid::Uuid::new_v4().to_string();
        manager
            .active_workspace
            .send_replace(Some(first_id.clone()));
        assert!(project_operations::require_workspace(&manager, &first_id).is_ok());
        manager
            .active_workspace
            .send_replace(Some(second_id.clone()));
        assert!(project_operations::require_workspace(&manager, &first_id).is_err());
        assert!(project_operations::require_workspace(&manager, &second_id).is_ok());
        manager.active_workspace.send_replace(None);
        assert!(project_operations::require_workspace(&manager, &second_id).is_err());
    }

    #[test]
    fn listed_legacy_trash_is_read_only_root_first_and_explicit_for_clipboard() {
        let directory = TaskDirectory::create().unwrap();
        let workspace = directory.path().join("workspace");
        fs::create_dir_all(workspace.join("trash")).unwrap();
        fs::create_dir_all(workspace.join("codex-candidates")).unwrap();
        fs::write(workspace.join("trash/old.png"), b"legacy").unwrap();
        fs::write(workspace.join("trash/untracked.png"), b"discarded").unwrap();
        let candidate = format!("codex-{}.png", "a".repeat(64));
        fs::write(
            workspace.join("codex-candidates").join(&candidate),
            b"candidate",
        )
        .unwrap();
        let state = crate::project_model::ProjectState {
            trashed_images: vec!["old.png".into()],
            ..Default::default()
        };
        project_storage::save_state(&workspace, &state).unwrap();

        let expected = Some((b"legacy".to_vec(), "image/png"));
        assert_eq!(
            read_asset(&workspace, "old.png", AssetKind::Image),
            expected
        );
        assert!(open_project_artwork(&workspace, "old.png", false).is_none());
        let mut file = open_project_artwork(&workspace, "old.png", true).unwrap();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"legacy");
        assert!(!workspace.join("old.png").exists());
        assert!(open_project_artwork(&workspace, "untracked.png", true).is_none());
        assert!(read_asset(&workspace, "untracked.png", AssetKind::Image).is_none());
        assert!(open_project_artwork(&workspace, "trash/old.png", true).is_none());
        assert!(open_project_artwork(&workspace, &candidate, true).is_none());
        assert!(read_asset(&workspace, "old.png", AssetKind::Generated).is_none());

        fs::write(workspace.join("old.png"), b"restored").unwrap();
        assert_eq!(
            read_asset(&workspace, "old.png", AssetKind::Image),
            Some((b"restored".to_vec(), "image/png"))
        );
        let mut restored = open_project_artwork(&workspace, "old.png", false).unwrap();
        bytes.clear();
        restored.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"restored");
        assert_eq!(
            fs::read(workspace.join("trash/old.png")).unwrap(),
            b"legacy"
        );
    }

    #[cfg(unix)]
    #[test]
    fn asset_reads_reject_symlink_files_and_directories() {
        use std::os::unix::fs::symlink;
        let directory = TaskDirectory::create().unwrap();
        let workspace = directory.path().join("workspace");
        let outside = directory.path().join("outside");
        fs::create_dir(&workspace).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("cover.png"), "private").unwrap();
        symlink(outside.join("cover.png"), workspace.join("cover.png")).unwrap();
        assert!(read_asset(&workspace, "cover.png", AssetKind::Image).is_none());
        let candidate = format!("codex-{}.png", "a".repeat(64));
        fs::write(outside.join(&candidate), "private").unwrap();
        symlink(&outside, workspace.join("codex-candidates")).unwrap();
        assert!(read_asset(&workspace, &candidate, AssetKind::Generated).is_none());
        let alias = directory.path().join("alias-workspace");
        symlink(&outside, &alias).unwrap();
        assert!(read_asset(&alias, "cover.png", AssetKind::Image).is_none());

        let state = crate::project_model::ProjectState {
            trashed_images: vec!["old.png".into(), "linked.png".into()],
            ..Default::default()
        };
        project_storage::save_state(&workspace, &state).unwrap();
        fs::write(outside.join("old.png"), "private").unwrap();
        symlink(&outside, workspace.join("trash")).unwrap();
        assert!(read_asset(&workspace, "old.png", AssetKind::Image).is_none());
        assert!(open_project_artwork(&workspace, "old.png", true).is_none());
        fs::remove_file(workspace.join("trash")).unwrap();
        fs::create_dir(workspace.join("trash")).unwrap();
        symlink(outside.join("old.png"), workspace.join("trash/linked.png")).unwrap();
        assert!(read_asset(&workspace, "linked.png", AssetKind::Image).is_none());
        assert!(open_project_artwork(&workspace, "linked.png", true).is_none());
    }
}
