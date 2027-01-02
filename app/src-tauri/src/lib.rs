mod agy_chat;
mod ai_runtime;
mod app_instance;
mod chat_followups;
mod codex_app_server;
mod codex_binary;
mod codex_image_edit;
mod codex_mcp_config;
mod codex_polish;
mod conversation_store;
mod decoration_raster;
mod editor_context;
mod editor_tools;
mod illustration_notification;
mod infer_local;
mod instance_lock;
mod keyboard_shortcuts;
mod local_image_import;
mod local_server;
mod mcp_broker;
mod mcp_server;
mod paint_exchange;
mod pdf_security;
mod project_archive;
mod project_manager;
mod project_model;
mod project_operations;
mod project_storage;
mod project_versions;
mod publication_archive;
mod publication_image;
mod publication_images;
mod publication_watermark;
mod recent_projects;
mod storyboard_assets;
mod storyboard_chat;
mod storyboard_illustration_review;
mod storyboard_jobs;
mod storyboard_page_feedback;
mod storyboard_prompt;
mod storyboard_restyle;
mod storybook_editor_bridge;
mod studio_dictation;
mod style_fit;
mod style_library;
mod system_fonts;

use project_manager::ProjectManager;
use tauri::Manager;

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(target_os = "macos")]
    illustration_notification::install_delegate(&context.config().identifier);
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            ai_runtime::initialize(&app.path().app_config_dir()?);
            // Bind the actual private port before the WebView can request its
            // instance descriptor or load a project.
            let listener = local_server::bind_listener()?;
            let port = listener.local_addr()?.port();
            app.manage(
                app_instance::InstanceState::initialize(app.handle(), port)
                    .map_err(std::io::Error::other)?,
            );
            app.manage(ProjectManager::default());
            #[cfg(target_os = "macos")]
            app.manage(illustration_notification::IllustrationNotificationJobs::default());
            app.manage(local_image_import::ArtworkClipboard::default());
            app.manage(paint_exchange::PaintExchanges::default());
            app.manage(storyboard_chat::StoryboardChats::default());
            app.manage(studio_dictation::StudioDictation::default());
            app.manage(storyboard_jobs::StoryboardJobs::default());
            app.manage(storybook_editor_bridge::EditorBridge::default());
            #[cfg(target_os = "macos")]
            illustration_notification::bind_delegate(app.handle());

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                local_server::start_server(handle, listener).await;
            });
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                mcp_server::run_broker(handle).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_instance::get_storybook_instance,
            app_instance::open_storybook_window,
            recent_projects::list_recent_storybook_projects,
            recent_projects::remember_recent_storybook_project,
            recent_projects::forget_recent_storybook_project,
            keyboard_shortcuts::get_keyboard_shortcut_settings,
            keyboard_shortcuts::save_keyboard_shortcut_settings,
            project_manager::create_project,
            project_manager::open_project,
            project_manager::save_project,
            project_manager::close_project,
            project_manager::update_project_state,
            project_manager::get_active_project_state,
            project_versions::list_project_versions,
            project_versions::set_project_version_limit,
            project_versions::get_project_version,
            project_versions::pin_project_version,
            project_versions::unpin_project_version,
            project_versions::export_project_version,
            conversation_store::list_storyboard_conversations,
            conversation_store::create_storyboard_conversation,
            conversation_store::open_storyboard_conversation,
            conversation_store::save_storyboard_conversation,
            local_image_import::import_local_images,
            local_image_import::import_clipboard_image,
            local_image_import::copy_project_artwork_to_clipboard,
            local_image_import::copy_rendered_page_to_clipboard,
            mcp_server::get_mcp_connection_info,
            mcp_server::rotate_mcp_access_token,
            codex_mcp_config::install_mcp_into_codex,
            ai_runtime::get_ai_runtime_status,
            ai_runtime::set_ai_runtime_path,
            ai_runtime::get_ai_quota,
            codex_polish::list_codex_models,
            ai_runtime::list_agy_models,
            codex_polish::translate_story,
            storyboard_assets::storyboard_read_source,
            storyboard_assets::storyboard_import_reference,
            storyboard_assets::storyboard_pin_illustration_baseline,
            storyboard_assets::storyboard_collect_style_references,
            style_library::style_profiles_list,
            style_library::style_profile_get,
            style_library::style_profile_asset,
            style_library::style_profile_import,
            style_library::style_profile_export,
            style_library::style_profile_save_current,
            style_library::style_profile_apply,
            style_library::style_profile_remove,
            style_fit::style_fit_start,
            style_fit::style_fit_list,
            style_fit::style_fit_get,
            style_fit::style_fit_asset,
            style_fit::style_fit_cancel,
            style_fit::style_fit_continue,
            style_fit::style_fit_save_profile,
            storyboard_chat::storyboard_chat,
            storyboard_chat::storyboard_chat_followup,
            studio_dictation::start_studio_dictation,
            studio_dictation::stop_studio_dictation,
            studio_dictation::studio_dictation_audio_played,
            storyboard_chat::close_storyboard_chat,
            storyboard_jobs::storyboard_cancel,
            codex_image_edit::storyboard_illustrate,
            codex_image_edit::storyboard_draw_restyle,
            codex_image_edit::storyboard_generate_character_reference,
            codex_image_edit::storyboard_generate_style_reference,
            codex_image_edit::storyboard_generate_decoration,
            paint_exchange::open_paint_exchange,
            paint_exchange::paint_exchange_status,
            paint_exchange::close_paint_exchange,
            paint_exchange::import_paint_exchange,
            codex_image_edit::storyboard_promote_character_reference,
            codex_image_edit::storyboard_refine_page,
            storyboard_illustration_review::storyboard_check_illustration,
            illustration_notification::get_illustration_notification_permission,
            illustration_notification::request_illustration_notification_permission,
            illustration_notification::notify_illustration_ready,
            codex_image_edit::storyboard_promote,
            storybook_editor_bridge::storybook_editor_reply,
            system_fonts::get_system_fonts,
            pdf_security::protect_pdf,
            publication_image::encode_publication_webp,
            publication_archive::write_publication_package,
            publication_images::begin_publication_images,
            publication_images::append_publication_image,
            publication_images::finish_publication_images,
            publication_images::abort_publication_images,
            publication_watermark::check_publication_watermark,
            publication_watermark::encode_watermarked_publication_image,
            publication_watermark::verify_publication_watermark,
            publication_watermark::records::remember_publication_watermark,
            greet
        ])
        .run(context)
        .expect("error while running tauri application");
}
