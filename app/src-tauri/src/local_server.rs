use axum::{
    extract::{Path as AxumPath, State},
    http::{header, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use std::{io::ErrorKind, path::PathBuf};
use tauri::{AppHandle, Manager};
use tower_http::cors::CorsLayer;

use crate::codex_image_edit::valid_image_filename;
use crate::project_manager::ProjectManager;
use crate::{mcp_server, project_operations, project_storage, storyboard_assets};

pub async fn start_server(app_handle: AppHandle) {
    let cors = CorsLayer::new()
        .allow_origin([
            HeaderValue::from_static("http://localhost:5173"),
            HeaderValue::from_static("http://127.0.0.1:5173"),
            HeaderValue::from_static("tauri://localhost"),
            HeaderValue::from_static("https://tauri.localhost"),
        ])
        .allow_methods([Method::GET, Method::HEAD]);

    let assets = Router::new()
        .route("/images/{filename}", get(serve_image))
        .route("/generated-images/{filename}", get(serve_generated_image))
        .layer(cors)
        .with_state(app_handle.clone());
    let app = match mcp_server::router(app_handle) {
        Ok(mcp) => assets.merge(mcp),
        Err(error) => {
            eprintln!("Failed to initialize MCP server: {error}");
            assets
        }
    };

    let listener = tokio::net::TcpListener::bind("127.0.0.1:14320")
        .await
        .unwrap();
    println!(
        "Local server listening on {}",
        listener.local_addr().unwrap()
    );
    axum::serve(listener, app).await.unwrap();
}

fn active_workspace_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let manager = app.state::<ProjectManager>();
    let workspace_id = project_operations::active_workspace_id(&manager)?;
    project_storage::get_workspace_dir(app, &workspace_id)
}

async fn serve_image(
    State(app): State<AppHandle>,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    if !valid_image_filename(&filename) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(workspace) = active_workspace_dir(&app) else {
        return StatusCode::NOT_FOUND.into_response();
    };

    let path = if storyboard_assets::is_reference_filename(&filename) {
        let Ok(path) = storyboard_assets::reference_path(&workspace, &filename) else {
            return StatusCode::NOT_FOUND.into_response();
        };
        path
    } else {
        workspace.join(&filename)
    };
    match tokio::fs::read(path).await {
        Ok(bytes) => (
            [(header::CONTENT_TYPE, image_content_type(&filename))],
            bytes,
        )
            .into_response(),
        Err(error) if error.kind() == ErrorKind::NotFound => StatusCode::NOT_FOUND.into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "Failed to read").into_response(),
    }
}

fn image_content_type(filename: &str) -> &'static str {
    match std::path::Path::new(filename)
        .extension()
        .and_then(|ext| ext.to_str())
    {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        _ => "image/jpeg",
    }
}

async fn serve_generated_image(
    State(app): State<AppHandle>,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    let is_generated_image = filename
        .strip_prefix("codex-")
        .and_then(|value| value.strip_suffix(".png"))
        .is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()));
    if !is_generated_image {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(workspace) = active_workspace_dir(&app) else {
        return StatusCode::NOT_FOUND.into_response();
    };

    match tokio::fs::read(workspace.join("codex-candidates").join(filename)).await {
        Ok(bytes) => ([(header::CONTENT_TYPE, "image/png")], bytes).into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}
