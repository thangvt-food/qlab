mod acp;
mod cloud;
mod commands;
mod config;
mod debug;
mod error;
mod events;
mod registry;
mod secrets;
mod tray;
mod update;

use std::path::PathBuf;
use std::sync::Arc;

use tauri::Manager;

use crate::commands::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // WebKitGTK paints a blank surface on Hyprland/GBM without this; harmless elsewhere.
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    tauri::Builder::default()
        .plugin(
            // `.target()` chỉ nối thêm vào mặc định [Stdout, LogDir{None}], mà
            // LogDir{None} đã trỏ đúng tệp qlab.log rồi -> hai rotator cùng ghi một
            // tệp, mỗi dòng xuất hiện hai lần và ngưỡng xoay mặc định chỉ 40 KB.
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .max_file_size(2_000_000)
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("qlab".into()),
                    }),
                ])
                .build(),
        )
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            log::info!("đã có qlab chạy — focus cửa sổ cũ thay vì mở instance thứ hai");
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_window_state::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::webview_error,
            debug::debug_enabled,
            debug::debug_out,
            commands::hosts_list,
            commands::hosts_upsert,
            commands::hosts_delete,
            commands::conn_connect,
            commands::conn_disconnect,
            commands::conn_list_status,
            commands::fs_candidates,
            commands::sessions_list,
            commands::session_new,
            commands::session_open,
            commands::session_close,
            commands::session_delete,
            commands::session_snapshot,
            commands::session_prompt,
            commands::session_cancel,
            commands::session_set_option,
            commands::permission_respond,
            commands::pat_status,
            commands::pat_set,
            commands::pat_clear,
            commands::cloud_refresh,
            commands::cloud_sessions,
            commands::cloud_prompt,
            commands::cloud_confirm,
            commands::layout_get,
            commands::layout_set,
            update::update_check,
            update::update_install,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let config_dir: PathBuf = handle.path().app_config_dir()?;
            let data_dir: PathBuf = handle.path().app_data_dir()?;
            let store = Arc::new(config::ConfigStore::new(config_dir.clone())?);
            let state = Arc::new(AppState {
                registry: registry::Registry::shared(),
                store: Arc::clone(&store),
                secrets: Arc::new(secrets::Secrets::new(data_dir)),
                cloud: cloud::CloudState::shared(),
                qoder: commands::qoder_binary(),
            });
            app.manage(Arc::clone(&state));
            tray::build(&handle);
            debug::start(handle.clone());
            update::auto_check(handle.clone());
            // Re-connect hosts the user marked enabled, so the window opens with
            // the local agent already available.
            tauri::async_runtime::spawn(async move {
                let hosts = state.store.hosts().unwrap_or_default();
                for host in hosts
                    .into_iter()
                    .filter(|h| h.enabled && h.kind != acp::project::ConnKind::Cloud)
                {
                    let app = handle.clone();
                    let state = Arc::clone(&state);
                    if let Err(e) = commands::connect(&app, &state, &host.id).await {
                        log::warn!("{}: {e}", host.id);
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("qlab khởi động thất bại")
        .run(|_app, event| match event {
            tauri::RunEvent::ExitRequested { code, .. } => {
                log::info!("nhận yêu cầu thoát (code={code:?})");
            }
            tauri::RunEvent::Exit => log::info!("thoát sạch"),
            _ => {}
        });
}
