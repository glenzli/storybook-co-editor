mod codex_app_server;
mod codex_binary;
mod codex_image_edit;
mod codex_mcp_config;
mod codex_polish;
mod editor_tools;
mod local_image_import;
mod local_server;
mod mcp_server;
mod pdf_security;
mod project_archive;
mod project_manager;
mod project_model;
mod project_operations;
mod project_storage;
mod publication_archive;
mod publication_image;
mod storyboard_assets;
mod storyboard_chat;
mod storyboard_jobs;
mod storyboard_page_feedback;
mod storybook_editor_bridge;
mod system_fonts;

use project_manager::ProjectManager;
use tauri::Manager;

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            app.manage(mcp_server::McpTokenState::default());
            app.manage(ProjectManager::default());
            app.manage(storyboard_chat::StoryboardChats::default());
            app.manage(storyboard_jobs::StoryboardJobs::default());
            app.manage(storybook_editor_bridge::EditorBridge::default());

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                local_server::start_server(handle).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            project_manager::create_project,
            project_manager::open_project,
            project_manager::save_project,
            project_manager::close_project,
            project_manager::update_project_state,
            project_manager::get_active_project_state,
            local_image_import::import_local_images,
            local_image_import::import_clipboard_image,
            mcp_server::get_mcp_connection_info,
            mcp_server::rotate_mcp_access_token,
            codex_mcp_config::install_mcp_into_codex,
            codex_polish::list_codex_models,
            codex_polish::polish_story_with_codex,
            codex_polish::translate_story_with_codex,
            codex_image_edit::redraw_image_with_codex,
            codex_image_edit::create_image_with_codex,
            codex_image_edit::apply_codex_image_variant,
            codex_image_edit::append_codex_image,
            codex_image_edit::discard_codex_image_variant,
            storyboard_assets::storyboard_read_source,
            storyboard_assets::storyboard_import_reference,
            storyboard_assets::storyboard_collect_style_references,
            storyboard_chat::storyboard_chat,
            storyboard_chat::close_storyboard_chat,
            storyboard_jobs::storyboard_cancel,
            codex_image_edit::storyboard_illustrate,
            codex_image_edit::storyboard_generate_character_reference,
            codex_image_edit::storyboard_generate_style_reference,
            codex_image_edit::storyboard_promote_character_reference,
            storyboard_page_feedback::storyboard_plan_page_feedback,
            codex_image_edit::storyboard_refine_page,
            codex_image_edit::storyboard_revise_scene,
            codex_image_edit::storyboard_promote,
            storybook_editor_bridge::storybook_editor_reply,
            system_fonts::get_system_fonts,
            pdf_security::protect_pdf,
            publication_image::encode_publication_webp,
            publication_archive::write_publication_package,
            greet
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
