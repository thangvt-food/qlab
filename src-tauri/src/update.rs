//! Self-update through tauri-plugin-updater. The manifest and the minisign
//! signature are produced by GitHub Actions.

use std::time::Duration;

use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::UpdaterExt;

use crate::events;

const STARTUP_DELAY: Duration = Duration::from_secs(20);
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 3600);

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current_version: String,
    pub available: bool,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub date: Option<String>,
}

fn status(app: &AppHandle, state: &str, message: Option<String>) {
    let _ = app.emit(
        events::UPDATE_STATUS,
        json!({ "state": state, "message": message }),
    );
}

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<UpdateInfo, String> {
    status(&app, "checking", None);
    let updater = app.updater().map_err(|e| e.to_string())?;
    let found = updater.check().await.map_err(|e| e.to_string())?;
    let current = app.package_info().version.to_string();
    let info = match found {
        Some(u) => UpdateInfo {
            current_version: current.clone(),
            available: true,
            version: Some(u.version.clone()),
            notes: u.body.clone(),
            date: u.date.map(|d| d.rfc3339().to_string()),
        },
        None => UpdateInfo {
            current_version: current,
            available: false,
            version: None,
            notes: None,
            date: None,
        },
    };
    if info.available {
        status(
            &app,
            "ready",
            Some(info.version.clone().unwrap_or_default()),
        );
    }
    Ok(info)
}

#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(());
    };
    status(&app, "installing", Some(update.version.clone()));
    let result = update
        .download_and_install(|_chunk, _total| {}, || {})
        .await;
    if let Err(e) = result {
        let msg = e.to_string();
        status(&app, "error", Some(msg));
        return Err(msg);
    }
    status(&app, "ready", Some("đã cài, khởi động lại".into()));
    app.restart()
}

/// Periodic background check so a finished Actions build shows up in the open
/// window without the user asking for it.
pub fn auto_check(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(STARTUP_DELAY).await;
        loop {
            match app.updater() {
                Ok(updater) => match updater.check().await {
                    Ok(Some(u)) => {
                        let _ = app.emit(
                            events::UPDATE_STATUS,
                            json!({
                                "state": "ready",
                                "message": u.version,
                                "notes": u.body,
                            }),
                        );
                    }
                    Ok(None) => {}
                    Err(e) => log::debug!("updater: {e}"),
                },
                Err(e) => {
                    log::debug!("updater unavailable: {e}");
                    return;
                }
            }
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}
