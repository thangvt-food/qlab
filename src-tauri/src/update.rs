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
            date: u.date.map(|d| d.to_string()),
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
        log::info!(
            "updater: có bản mới {} (đang chạy {})",
            info.version.clone().unwrap_or_default(),
            info.current_version
        );
        status(
            &app,
            "ready",
            Some(info.version.clone().unwrap_or_default()),
        );
    } else {
        log::info!("updater: đã là bản mới nhất ({})", info.current_version);
    }
    Ok(info)
}

#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    // Transfer ~80 MB từ GitHub thi thoảng gãy giữa chừng (`error decoding response
    // body`, quan sát 12/31 14:41) — thêm một lần thử lại khỏi bắt người dùng bấm lại.
    let mut last = String::new();
    for attempt in 1..=2 {
        match install_once(&app).await {
            Ok(true) => {
                log::info!("updater: cài xong (lần {attempt}), khởi động lại");
                status(&app, "ready", Some("đã cài, khởi động lại".into()));
                relaunch(&app);
                return Ok(());
            }
            Ok(false) => return Ok(()),
            Err(e) => {
                last = e;
                log::warn!("updater: lần {attempt} thất bại: {last}");
                if attempt == 1 {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                }
            }
        }
    }
    status(&app, "error", Some(last.clone()));
    Err(last)
}

async fn install_once(app: &AppHandle) -> Result<bool, String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(false);
    };
    log::info!("updater: bắt đầu cài {}", update.version);
    status(&app, "installing", Some(update.version.clone()));
    update
        .download_and_install(|_chunk, _total| {}, || {})
        .await
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// `app.restart()` re-exec `current_exe()`, mà của AppImage thì nằm trong mount tạm
/// vừa bị gỡ đúng lúc tiến trình cũ thoát — instance mới bật được ~1 s rồi chết
/// (nhật ký 12/31 14:45). Runtime đặt `APPIMAGE` = đường dẫn tệp thật, chạy cái đó.
fn relaunch(app: &AppHandle) {
    if let Ok(img) = std::env::var("APPIMAGE") {
        match std::process::Command::new(&img).spawn() {
            Ok(_) => {
                log::info!("updater: mở lại từ {img}");
                return app.exit(0);
            }
            Err(e) => log::warn!("updater: không mở lại được ({e}) — phải tự bật lại"),
        }
    }
    app.restart()
}

/// Periodic background check so a finished Actions build shows up in the open
/// window without the user asking for it.
pub fn auto_check(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        log::info!(
            "updater: kiểm tra tự động sau {}s, lặp mỗi {} giờ",
            STARTUP_DELAY.as_secs(),
            CHECK_INTERVAL.as_secs() / 3600
        );
        tokio::time::sleep(STARTUP_DELAY).await;
        loop {
            match app.updater() {
                Ok(updater) => match updater.check().await {
                    Ok(Some(u)) => {
                        log::info!("updater: bản mới {} sẵn sàng tự báo", u.version);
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
                    Err(e) => log::warn!("updater: kiểm tra thất bại: {e}"),
                },
                Err(e) => {
                    log::warn!("updater: không dùng được: {e}");
                    return;
                }
            }
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}
