//! Paint edits a temporary raster. Storybook alone decides how to adopt it.
use crate::{
    decoration_raster, local_image_import, project_manager::ProjectManager,
    storyboard_jobs::TaskDirectory,
};
use base64::Engine;
use serde::Serialize;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

const ERROR: &str = "PAINT_EXCHANGE_UNAVAILABLE";

struct Exchange {
    workspace_id: String,
    directory: TaskDirectory,
    dimensions: (u32, u32),
}

impl Exchange {
    fn file(&self, name: &str) -> bool {
        fs::symlink_metadata(self.directory.path().join(name))
            .is_ok_and(|metadata| metadata.is_file())
    }
}

#[derive(Default)]
pub(crate) struct PaintExchanges(Mutex<HashMap<String, Exchange>>);

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub(crate) enum ExchangeStatus {
    Waiting,
    Editing,
    Ready { path: String },
    Cancelled,
}

fn launch_paint(directory: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut command = std::process::Command::new("/usr/bin/open");
        command.arg("-n");
        if let Some(bundle) = std::env::var_os("STORYBOOK_PAINT_APP") {
            command.arg("-a").arg(bundle);
        } else {
            command.args(["-b", "com.glenzli.paint"]);
        }
        return command
            .args(["--args", "--storybook-exchange"])
            .arg(directory)
            .output()
            .ok()
            .filter(|output| output.status.success())
            .map(|_| ())
            .ok_or_else(|| ERROR.into());
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = directory;
        Err(ERROR.into())
    }
}

#[tauri::command]
pub(crate) async fn open_paint_exchange(
    app: AppHandle,
    workspace_id: String,
    png_base64: String,
) -> Result<String, String> {
    crate::project_storage::get_workspace_dir_for_active(&app, &workspace_id)?;
    if png_base64.len() as u64 > decoration_raster::MAX_EXCHANGE_BYTES.div_ceil(3) * 4 {
        return Err("DECORATION_IMAGE_TOO_LARGE".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let png = base64::engine::general_purpose::STANDARD
            .decode(png_base64)
            .map_err(|_| ERROR)?;
        let dimensions = decoration_raster::exchange_dimensions(&png)?;
        let directory = TaskDirectory::create()?;
        fs::write(directory.path().join("input.png"), png).map_err(|_| ERROR)?;
        launch_paint(directory.path())?;
        let id = Uuid::new_v4().simple().to_string();
        app.state::<PaintExchanges>()
            .0
            .lock()
            .map_err(|_| ERROR)?
            .insert(
                id.clone(),
                Exchange {
                    workspace_id,
                    directory,
                    dimensions,
                },
            );
        Ok(id)
    })
    .await
    .map_err(|_| ERROR)?
}

#[tauri::command]
pub(crate) fn paint_exchange_status(
    exchanges: State<'_, PaintExchanges>,
    id: String,
    workspace_id: String,
) -> Result<ExchangeStatus, String> {
    let pending = exchanges.0.lock().map_err(|_| ERROR)?;
    let exchange = pending
        .get(&id)
        .filter(|task| task.workspace_id == workspace_id)
        .ok_or(ERROR)?;
    Ok(if exchange.file("cancelled") {
        ExchangeStatus::Cancelled
    } else if exchange.file("result.png") {
        ExchangeStatus::Ready {
            path: exchange
                .directory
                .path()
                .join("result.png")
                .to_string_lossy()
                .into(),
        }
    } else if exchange.file("opened") {
        ExchangeStatus::Editing
    } else {
        ExchangeStatus::Waiting
    })
}

#[tauri::command]
pub(crate) fn close_paint_exchange(
    exchanges: State<'_, PaintExchanges>,
    id: String,
    workspace_id: String,
) -> Result<(), String> {
    let mut pending = exchanges.0.lock().map_err(|_| ERROR)?;
    if pending
        .get(&id)
        .is_some_and(|task| task.workspace_id == workspace_id)
    {
        pending.remove(&id);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn import_paint_exchange(
    app: AppHandle,
    id: String,
    workspace_id: String,
) -> Result<local_image_import::ImportedImage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let exchanges = app.state::<PaintExchanges>();
        let pending = exchanges.0.lock().map_err(|_| ERROR)?;
        let exchange = pending
            .get(&id)
            .filter(|task| {
                task.workspace_id == workspace_id
                    && task.file("result.png")
                    && !task.file("cancelled")
            })
            .ok_or(ERROR)?;
        let mut bytes = Vec::new();
        File::open(exchange.directory.path().join("result.png"))
            .map_err(|_| ERROR)?
            .take(decoration_raster::MAX_EXCHANGE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| ERROR)?;
        if decoration_raster::exchange_dimensions(&bytes)? != exchange.dimensions {
            return Err("PAINT_EXCHANGE_SIZE_CHANGED".into());
        }
        let prepared = local_image_import::prepare_image(bytes)?;
        let manager = app.state::<ProjectManager>();
        let _guard = manager
            .operation_lock
            .lock()
            .map_err(|_| "PROJECT_LOCK_POISONED")?;
        let workspace = crate::project_storage::get_workspace_dir_for_active(&app, &workspace_id)?;
        local_image_import::persist_image(&workspace, prepared)
    })
    .await
    .map_err(|_| ERROR)?
}
