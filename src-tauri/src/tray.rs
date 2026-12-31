//! Tray entry: the window can be hidden while approvals keep arriving.

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};

const TRAY_ID: &str = "qlab-tray";

pub fn build(app: &AppHandle) {
    let show = match MenuItem::with_id(app, "show", "Hiện qlab", true, None::<&str>) {
        Ok(i) => i,
        Err(e) => {
            log::warn!("tray menu: {e}");
            return;
        }
    };
    let quit = match MenuItem::with_id(app, "quit", "Thoát", true, None::<&str>) {
        Ok(i) => i,
        Err(e) => {
            log::warn!("tray menu: {e}");
            return;
        }
    };
    let separator = match PredefinedMenuItem::separator(app) {
        Ok(i) => i,
        Err(e) => {
            log::warn!("tray menu: {e}");
            return;
        }
    };
    let menu = match Menu::with_items(app, &[&show, &separator, &quit]) {
        Ok(m) => m,
        Err(e) => {
            log::warn!("tray menu: {e}");
            return;
        }
    };

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("qlab")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
            "quit" => app.exit(0),
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    // TrayIcon removes itself on drop, so the handle has to stay owned by the app.
    match builder.build(app) {
        Ok(tray) => {
            app.manage(tray);
        }
        Err(e) => log::warn!("không tạo được tray: {e}"),
    };
}
