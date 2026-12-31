use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::acp::conn::{reader_loop, Conn};
use crate::acp::project::{ConnKind, ConnState, ConnStatus, SessionMeta, SessionRow, Snapshot};
use crate::acp::transport;
use crate::cloud::{self, CloudState};
use crate::config::{ConfigStore, HostCfg, Layout, CLOUD_HOST_ID};
use crate::error::Error;
use crate::events;
use crate::registry::Registry;
use crate::secrets::Secrets;

/// One ACP turn can run for many minutes.
const TURN_TIMEOUT: Duration = Duration::from_secs(3600);
const RPC_TIMEOUT: Duration = Duration::from_secs(60);

pub struct AppState {
    pub registry: Arc<Registry>,
    pub store: Arc<ConfigStore>,
    pub secrets: Arc<Secrets>,
    pub cloud: Arc<CloudState>,
    pub qoder: PathBuf,
}

pub fn qoder_binary() -> PathBuf {
    if let Ok(p) = std::env::var("QLAB_QODER_BIN") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    let home = std::env::var("HOME").unwrap_or_default();
    let entry = PathBuf::from(&home).join(".qoder/entry/qoder");
    if entry.exists() {
        return entry;
    }
    PathBuf::from("qoder")
}

fn state<'a>(st: &'a State<'a, Arc<AppState>>) -> &'a AppState {
    st
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub app_version: String,
    pub config_dir: String,
    pub data_dir: String,
    pub log_dir: String,
    pub qoder_detected: bool,
}

#[tauri::command]
pub fn app_info(app: AppHandle, st: State<'_, Arc<AppState>>) -> AppInfo {
    let st = state(&st);
    let path = app.path();
    AppInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        app_version: app.package_info().version.to_string(),
        config_dir: path
            .app_config_dir()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        data_dir: path
            .app_data_dir()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        log_dir: path
            .app_log_dir()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        qoder_detected: st.qoder.exists() || which("qoder"),
    }
}

fn which(bin: &str) -> bool {
    std::env::var("PATH").ok().is_some_and(|paths| {
        paths
            .split(':')
            .any(|dir| PathBuf::from(dir).join(bin).exists())
    })
}

/// Lỗi phía webview không có đường nào xuống `qlab.log` (target Webview của
/// tauri-plugin-log chỉ đi một chiều Rust → console), nên màn trắng không để lại
/// dấu vết. Đây là kênh duy nhất còn lại.
#[tauri::command]
pub fn webview_error(msg: String) {
    log::error!("[webview] {msg}");
}

#[tauri::command]
pub fn hosts_list(st: State<'_, Arc<AppState>>) -> Result<Vec<HostCfg>, String> {
    state(&st).store.hosts().map_err(Error::msg)
}

#[tauri::command]
pub fn hosts_upsert(host: HostCfg, st: State<'_, Arc<AppState>>) -> Result<Vec<HostCfg>, String> {
    let st = state(&st);
    if host.kind == ConnKind::Ssh {
        if let Some(alias) = &host.alias {
            transport::check_ssh_alias(alias).map_err(Error::msg)?;
        } else {
            return Err("host ssh cần alias".into());
        }
    }
    st.store.upsert_host(host).map_err(Error::msg)
}

#[tauri::command]
pub async fn hosts_delete(
    id: String,
    st: State<'_, Arc<AppState>>,
) -> Result<Vec<HostCfg>, String> {
    let st = state(&st);
    st.registry.remove_conn(&id).await;
    st.store.delete_host(&id).map_err(Error::msg)
}

#[tauri::command]
pub fn conn_list_status(st: State<'_, Arc<AppState>>) -> Vec<ConnStatus> {
    state(&st).registry.all_status()
}

#[tauri::command]
pub async fn conn_connect(
    host_id: String,
    app: AppHandle,
    st: State<'_, Arc<AppState>>,
) -> Result<ConnStatus, String> {
    connect(&app, &st, &host_id).await
}

/// Shared by the command and the startup auto-connect so both paths behave the same.
pub async fn connect(
    app: &AppHandle,
    st: &Arc<AppState>,
    host_id: &str,
) -> Result<ConnStatus, String> {
    let registry = Arc::clone(&st.registry);
    let host = st
        .store
        .host(host_id)
        .map_err(Error::msg)?
        .ok_or_else(|| format!("không tìm thấy host {host_id}"))?;

    if host.kind == ConnKind::Cloud {
        let Some(pat) = st.secrets.pat() else {
            let err = "chưa có PAT cho cloud".to_string();
            registry.status(app, host_id, host_id, ConnState::Error, Some(err.clone()));
            return Err(err);
        };
        registry.status(app, host_id, host_id, ConnState::Connecting, None);
        match cloud::list_sessions(&st.cloud, &pat).await {
            Ok(list) => {
                let _ = app.emit(events::CLOUD_SESSIONS, json!({ "sessions": list }));
                registry.status(app, host_id, host_id, ConnState::Ready, None);
            }
            Err(e) => {
                let msg = e.to_string();
                registry.status(app, host_id, host_id, ConnState::Error, Some(msg.clone()));
                return Err(msg);
            }
        }
        return Ok(ConnStatus {
            conn_id: host_id.to_string(),
            host_id: host_id.to_string(),
            state: ConnState::Ready,
            error: None,
        });
    }

    if let Some(existing) = registry.conn(host_id) {
        if existing.alive.load(std::sync::atomic::Ordering::Relaxed) {
            return Ok(ConnStatus {
                conn_id: host_id.to_string(),
                host_id: host_id.to_string(),
                state: ConnState::Ready,
                error: None,
            });
        }
        registry.remove_conn(host_id).await;
    }

    registry.status(app, host_id, host_id, ConnState::Connecting, None);
    log::info!("kết nối {host_id} ({:?})", host.kind);
    let spawned = match host.kind {
        ConnKind::Ssh => {
            let alias = host.alias.clone().unwrap_or_default();
            let remote = host
                .remote_cmd
                .clone()
                .unwrap_or_else(|| transport::REMOTE_CMD_DEFAULT.to_string());
            let control = st.store.root().join("ssh");
            transport::spawn_ssh(&alias, &remote, &control).await
        }
        _ => transport::spawn_local(&st.qoder, None::<&Path>).await,
    };
    let io = match spawned {
        Ok(io) => io,
        Err(e) => {
            let msg = e.to_string();
            log::error!("kết nối {host_id} thất bại: {msg}");
            registry.status(app, host_id, host_id, ConnState::Error, Some(msg.clone()));
            return Err(msg);
        }
    };

    let (conn, stdout) = Conn::new(host_id.to_string(), host_id.to_string(), io);
    registry.insert_conn(Arc::clone(&conn));
    tauri::async_runtime::spawn(reader_loop(
        app.clone(),
        Arc::clone(&registry),
        Arc::clone(&conn),
        stdout,
    ));

    match conn
        .request(
            "initialize",
            json!({ "protocolVersion": 1, "clientCapabilities": {} }),
            RPC_TIMEOUT,
        )
        .await
    {
        Ok(_) => {
            registry.status(app, host_id, host_id, ConnState::Ready, None);
            Ok(ConnStatus {
                conn_id: host_id.to_string(),
                host_id: host_id.to_string(),
                state: ConnState::Ready,
                error: None,
            })
        }
        Err(e) => {
            let msg = e.to_string();
            conn.kill().await;
            registry.remove_conn(host_id).await;
            registry.status(app, host_id, host_id, ConnState::Error, Some(msg.clone()));
            Err(msg)
        }
    }
}

#[tauri::command]
pub async fn conn_disconnect(
    conn_id: String,
    app: AppHandle,
    st: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    let st = state(&st);
    if conn_id == CLOUD_HOST_ID {
        st.cloud.stop_all();
    }
    st.registry.remove_conn(&conn_id).await;
    st.registry
        .status(&app, &conn_id, &conn_id, ConnState::Idle, None);
    Ok(())
}

#[tauri::command]
pub async fn fs_candidates(
    conn_id: String,
    path: String,
    st: State<'_, Arc<AppState>>,
) -> Result<Vec<String>, String> {
    let st = state(&st);
    let host = st.store.host(&conn_id).map_err(Error::msg)?;
    let dir = if path.trim().is_empty() {
        host.as_ref()
            .and_then(|h| h.cwd_default.clone())
            .unwrap_or_else(|| std::env::var("HOME").unwrap_or_else(|_| "/".into()))
    } else {
        path
    };
    let is_ssh = host.as_ref().is_some_and(|h| h.kind == ConnKind::Ssh);
    let mut out = Vec::new();
    if is_ssh {
        let alias = host.and_then(|h| h.alias).ok_or("host không có alias")?;
        transport::check_ssh_alias(&alias).map_err(Error::msg)?;
        let out_cmd = tokio::process::Command::new("ssh")
            .arg("-T")
            .arg("-o")
            .arg("BatchMode=yes")
            .arg("--")
            .arg(&alias)
            .arg(format!(
                "cd {} 2>/dev/null && ls -1d ./*/ 2>/dev/null; pwd",
                shell_quote(&dir)
            ))
            .output()
            .await
            .map_err(|e| e.to_string())?;
        for line in String::from_utf8_lossy(&out_cmd.stdout).lines() {
            let l = line.trim().trim_end_matches('/');
            if !l.is_empty() && l != "." {
                out.push(l.to_string());
            }
        }
    } else {
        let rd = std::fs::read_dir(&dir).map_err(|e| format!("{dir}: {e}"))?;
        for entry in rd.flatten() {
            if entry.path().is_dir() {
                out.push(entry.file_name().to_string_lossy().to_string());
            }
        }
        out.sort();
        out.truncate(300);
    }
    Ok(out)
}

/// Only used for a fixed `cd` target on the remote side; the alias itself is
/// passed as a separate argv element.
fn shell_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for c in s.chars() {
        if c == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(c);
        }
    }
    out.push('\'');
    out
}

/// qodercli chỉ chịu `session/load` khi được đưa đúng project root, còn
/// `session/list` thì trả `cwd:""` cho mọi phiên nằm ngoài project hiện hành.
/// Ledger `<project>/<sessionId>.jsonl` cất cwd thật, nhưng vị trí bản ghi thì
/// không cố định (`workspace-directories` có thể nằm tận dòng 26 của 28), nên quét
/// tối đa 256 dòng / 1 MiB và nhận cả khoá `cwd` của các bản ghi message.
fn cwd_from_ledger(session_id: &str) -> Option<String> {
    if session_id.is_empty()
        || !session_id
            .chars()
            .all(|c| c.is_ascii_hexdigit() || c == '-')
    {
        return None;
    }
    let home = std::env::var("HOME").unwrap_or_default();
    let rd = std::fs::read_dir(Path::new(&home).join(".qoder/projects")).ok()?;
    let mut loose: Option<String> = None;
    for dir in rd.flatten() {
        let Ok(file) = std::fs::File::open(dir.path().join(format!("{session_id}.jsonl"))) else {
            continue;
        };
        // Đọc tối đa 1 MiB: ledger của phiên dài có thể hàng chục MB, mà cwd thì
        // nằm ở các bản ghi đầu.
        let reader = std::io::BufReader::new(std::io::Read::take(file, 1 << 20));
        for line in std::io::BufRead::lines(reader).take(256).flatten() {
            let Ok(record) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if record.get("type").and_then(Value::as_str) == Some("workspace-directories") {
                if let Some(cwd) = record
                    .get("directories")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    return Some(cwd.to_string());
                }
                continue;
            }
            if loose.is_none() {
                loose = record
                    .get("cwd")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string);
            }
        }
    }
    loose
}

/// qodercli giữ title trong index riêng và index không cập nhật cho phiên tạo qua
/// ACP: `session/list` trả "Empty conversation" đúng cho mấy phiên mới nhất, nên
/// đầu sidebar toàn nhãn vô nghĩa. Ledger `<project>/<sessionId>.jsonl` thì có đủ,
/// mà bản ghi nhắn đầu nằm rất gần đầu tệp (đo: 7 phiên ~3 ms, cả 54 ~95 ms).
///
/// Quét một lượt `~/.qoder/projects/*` thay vì tìm theo từng dòng: 54 tệp chỉ tốn
/// đúng một lần readdir mỗi thư mục con, và mtime tiện thể báo phiên đang chạy ở
/// nơi khác.
fn ledger_index() -> HashMap<String, (PathBuf, SystemTime)> {
    let mut out = HashMap::new();
    let root = Path::new(&std::env::var("HOME").unwrap_or_default()).join(".qoder/projects");
    let Ok(projects) = std::fs::read_dir(root) else {
        return out;
    };
    for project in projects.flatten() {
        let Ok(files) = std::fs::read_dir(project.path()) else {
            continue;
        };
        for file in files.flatten() {
            let path = file.path();
            if path.extension().and_then(OsStr::to_str) != Some("jsonl") {
                continue;
            }
            let Some(id) = path.file_stem().and_then(OsStr::to_str) else {
                continue;
            };
            if id.is_empty() || !id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
                continue;
            }
            let Ok(md) = file.metadata() else {
                continue;
            };
            let key = id.to_string();
            out.insert(key, (path, md.modified().unwrap_or(SystemTime::UNIX_EPOCH)));
        }
    }
    out
}

/// Ledger được ghi từng record một, nên tệp sửa trong vòng 90 giây mà qlab không
/// chạy turn nào nghĩa là có qodercli khác đang làm việc trên phiên đó
/// (đo: phiên sống 1-21 s, phiên ngủ ≥475 s).
fn is_fresh(when: SystemTime) -> bool {
    when.elapsed().is_ok_and(|age| age.as_secs() < 90)
}

fn title_from_ledger_file(file: &Path) -> Option<String> {
    let Ok(handle) = std::fs::File::open(file) else {
        return None;
    };
    let reader = std::io::BufReader::new(std::io::Read::take(handle, 256 * 1024));
    for line in std::io::BufRead::lines(reader).take(512).flatten() {
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Some(message) = record.get("message") else {
            continue;
        };
        let human = record.get("type").and_then(Value::as_str) == Some("human")
            || message.get("role").and_then(Value::as_str) == Some("user");
        if !human || record.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let text = match message.get("content") {
            Some(Value::String(s)) => Some(s.as_str()),
            Some(Value::Array(parts)) => parts.iter().find_map(|p| {
                (p.get("type").and_then(Value::as_str) == Some("text"))
                    .then(|| p.get("text").and_then(Value::as_str))
                    .flatten()
            }),
            _ => None,
        };
        // Bản ghi `<local-command-caveat>…` là text do CLI chèn, không phải câu hỏi.
        let said = text
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('<'));
        if let Some(said) = said {
            let one = said.split_whitespace().collect::<Vec<_>>().join(" ");
            return Some(one.chars().take(80).collect());
        }
    }
    None
}

#[tauri::command]
pub async fn sessions_list(
    conn_id: String,
    cwd: Option<String>,
    app: AppHandle,
    st: State<'_, Arc<AppState>>,
) -> Result<Vec<SessionRow>, String> {
    let st = state(&st);
    let host_kind = st
        .store
        .host(&conn_id)
        .map_err(Error::msg)?
        .map(|h| h.kind)
        .unwrap_or(ConnKind::Local);
    if host_kind == ConnKind::Cloud {
        let pat = st.secrets.pat().ok_or("chưa có PAT")?;
        let list = cloud::list_sessions(&st.cloud, &pat)
            .await
            .map_err(|e| e.to_string())?;
        let _ = app.emit(events::CLOUD_SESSIONS, json!({ "sessions": list }));
        return Ok(list
            .into_iter()
            .map(|c| SessionRow {
                conn_id: conn_id.clone(),
                session_id: c.id,
                title: c.title,
                cwd: c.environment_id,
                updated_at: c.updated_at,
                // Cloud không có ledger ở máy này nên không biết phiên sống hay ngủ.
                live: None,
            })
            .collect());
    }
    let conn = st.registry.conn(&conn_id).ok_or("chưa kết nối")?;
    let mut params = json!({});
    if let Some(cwd) = cwd.filter(|c| !c.trim().is_empty()) {
        params["cwd"] = json!(cwd);
    }
    let res = conn
        .request("session/list", params, RPC_TIMEOUT)
        .await
        .map_err(|e| e.to_string())?;
    let rows = res
        .get("sessions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let index = ledger_index();
    Ok(rows
        .iter()
        .filter_map(|r| {
            let session_id = r.get("sessionId")?.as_str()?.to_string();
            let listed = r
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|t| !t.is_empty() && *t != "Empty conversation")
                .map(str::to_string);
            let ledger = index.get(&session_id);
            Some(SessionRow {
                conn_id: conn_id.clone(),
                title: listed.or_else(|| ledger.and_then(|(file, _)| title_from_ledger_file(file))),
                session_id,
                cwd: r
                    .get("cwd")
                    .and_then(Value::as_str)
                    .filter(|c| !c.is_empty())
                    .map(str::to_string),
                updated_at: r
                    .get("updatedAt")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                live: ledger.map(|(_, when)| is_fresh(*when)),
            })
        })
        .collect())
}

#[tauri::command]
pub async fn session_new(
    conn_id: String,
    cwd: String,
    app: AppHandle,
    st: State<'_, Arc<AppState>>,
) -> Result<SessionMeta, String> {
    let st = state(&st);
    let conn = st.registry.conn(&conn_id).ok_or("chưa kết nối")?;
    let res = conn
        .request(
            "session/new",
            json!({ "cwd": cwd, "mcpServers": [] }),
            TURN_TIMEOUT,
        )
        .await
        .map_err(|e| e.to_string())?;
    let sid = res
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or("session/new không trả về sessionId")?
        .to_string();
    let state = st.registry.session(&conn_id, &sid, &cwd);
    let meta = {
        let mut g = state.lock().await;
        g.apply_create_result(&app, &res, &cwd);
        g.meta.clone()
    };
    Ok(meta)
}

#[tauri::command]
pub async fn session_open(
    conn_id: String,
    session_id: String,
    cwd: String,
    app: AppHandle,
    st: State<'_, Arc<AppState>>,
) -> Result<SessionMeta, String> {
    let st = state(&st);
    let host = st.store.host(&conn_id).map_err(Error::msg)?;
    let host_kind = host.as_ref().map(|h| h.kind).unwrap_or(ConnKind::Local);

    if host_kind == ConnKind::Cloud {
        let pat = st.secrets.pat().ok_or("chưa có PAT")?;
        let events = cloud::fetch_events(&st.cloud, &pat, &session_id)
            .await
            .map_err(|e| e.to_string())?;
        for ev in events {
            cloud::project_event(&app, &st.registry, &conn_id, &session_id, &ev);
        }
        if !st.cloud.is_streaming(&session_id) {
            st.cloud.start_stream(
                app.clone(),
                Arc::clone(&st.registry),
                Arc::clone(&st.secrets),
                conn_id.clone(),
                session_id.clone(),
            );
        }
        let snap = st.registry.snapshot(&conn_id, &session_id, 1);
        return Ok(snap.meta);
    }

    let conn = st.registry.conn(&conn_id).ok_or("chưa kết nối")?;
    // cwd rỗng thì CLI chỉ trả -32602 khó hiểu, nên tự dò project root trong ledger;
    // phiên rỗng không có bản ghi nào thì lấy thư mục mặc định của host.
    let cwd = match cwd.trim() {
        c if !c.is_empty() => c.to_string(),
        _ => cwd_from_ledger(&session_id)
            .or_else(|| {
                host.and_then(|h| h.cwd_default)
                    .filter(|d| !d.trim().is_empty())
            })
            .unwrap_or_default(),
    };
    if cwd.trim().is_empty() {
        return Err(format!(
            "không xác định được thư mục dự án của phiên {session_id}"
        ));
    }
    let res = conn
        .request(
            "session/load",
            json!({ "sessionId": session_id, "cwd": cwd, "mcpServers": [] }),
            TURN_TIMEOUT,
        )
        .await;
    let state = st.registry.session(&conn_id, &session_id, &cwd);
    let meta = match res {
        Ok(res) => {
            let mut g = state.lock().await;
            g.apply_create_result(&app, &res, &cwd);
            log::info!(
                "mở phiên {session_id} ok: cwd={cwd} configOptions={}",
                g.meta.config_options.len()
            );
            g.meta.clone()
        }
        // The CLI refuses to load a session the process still holds open; that
        // means our projection is already authoritative.
        Err(e) if e.to_string().contains("already open") => {
            let g = state.lock().await;
            g.meta.clone()
        }
        Err(e) => {
            let msg = e.to_string();
            log::warn!("session/load {session_id} thất bại: {msg}");
            return Err(msg);
        }
    };
    Ok(meta)
}

#[tauri::command]
pub async fn session_close(
    conn_id: String,
    session_id: String,
    st: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    let st = state(&st);
    if let Some(conn) = st.registry.conn(&conn_id) {
        let _ = conn
            .request(
                "session/close",
                json!({ "sessionId": session_id }),
                RPC_TIMEOUT,
            )
            .await;
    }
    st.cloud.stop_stream(&session_id);
    st.registry.drop_session(&conn_id, &session_id);
    Ok(())
}

#[tauri::command]
pub async fn session_delete(
    conn_id: String,
    session_id: String,
    st: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    let st = state(&st);
    let host_kind = st
        .store
        .host(&conn_id)
        .map_err(Error::msg)?
        .map(|h| h.kind)
        .unwrap_or(ConnKind::Local);
    if host_kind == ConnKind::Cloud {
        let pat = st.secrets.pat().ok_or("chưa có PAT")?;
        cloud::archive(&st.cloud, &pat, &session_id)
            .await
            .map_err(|e| e.to_string())?;
        st.cloud.stop_stream(&session_id);
        st.registry.drop_session(&conn_id, &session_id);
        return Ok(());
    }
    let conn = st.registry.conn(&conn_id).ok_or("chưa kết nối")?;
    conn.request(
        "session/delete",
        json!({ "sessionId": session_id }),
        RPC_TIMEOUT,
    )
    .await
    .map_err(|e| e.to_string())?;
    st.registry.drop_session(&conn_id, &session_id);
    Ok(())
}

#[tauri::command]
pub fn session_snapshot(
    conn_id: String,
    session_id: String,
    limit: Option<usize>,
    st: State<'_, Arc<AppState>>,
) -> Snapshot {
    state(&st)
        .registry
        .snapshot(&conn_id, &session_id, limit.unwrap_or(400))
}

#[tauri::command]
pub async fn session_prompt(
    conn_id: String,
    session_id: String,
    text: String,
    app: AppHandle,
    st: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    let st = state(&st);
    if text.trim().is_empty() {
        return Err("prompt rỗng".into());
    }
    let host_kind = st
        .store
        .host(&conn_id)
        .map_err(Error::msg)?
        .map(|h| h.kind)
        .unwrap_or(ConnKind::Local);

    if host_kind == ConnKind::Cloud {
        let pat = st.secrets.pat().ok_or("chưa có PAT")?;
        let cloud = Arc::clone(&st.cloud);
        let registry = Arc::clone(&st.registry);
        let app2 = app.clone();
        tauri::async_runtime::spawn(async move {
            match cloud::send_prompt(&cloud, &pat, &session_id, &text).await {
                Ok(_) => {
                    registry.set_running(&app2, &conn_id, &session_id, true);
                }
                Err(e) => {
                    let state = registry.session(&conn_id, &session_id, "");
                    let mut g = state.lock().await;
                    g.system_note(&app2, &e.to_string(), "error");
                }
            }
        });
        return Ok(());
    }

    let conn = st.registry.conn(&conn_id).ok_or("chưa kết nối")?;
    let state = st.registry.session(&conn_id, &session_id, "");
    {
        let mut g = state.lock().await;
        g.apply_update(
            &app,
            &json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": text } }),
        );
        g.set_running(&app, true);
    }
    let app2 = app.clone();
    let registry = Arc::clone(&st.registry);
    tauri::async_runtime::spawn(async move {
        let params = json!({
            "sessionId": session_id,
            "prompt": [{ "type": "text", "text": text }],
        });
        let outcome = conn.request("session/prompt", params, TURN_TIMEOUT).await;
        let state = registry.session(&conn_id, &session_id, "");
        let mut g = state.lock().await;
        match outcome {
            Ok(res) => {
                let reason = res.get("stopReason").and_then(Value::as_str);
                log::info!("prompt {session_id} xong: stopReason={reason:?}");
                let usage = crate::acp::project::parse_usage(&res);
                g.apply_turn_end(&app2, reason, usage, None);
            }
            Err(e) => {
                let msg = e.to_string();
                log::warn!("prompt {session_id} lỗi: {msg}");
                g.apply_turn_end(&app2, None, None, Some(&msg));
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub async fn session_cancel(
    conn_id: String,
    session_id: String,
    app: AppHandle,
    st: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    let st = state(&st);
    let host_kind = st
        .store
        .host(&conn_id)
        .map_err(Error::msg)?
        .map(|h| h.kind)
        .unwrap_or(ConnKind::Local);
    if host_kind == ConnKind::Cloud {
        let pat = st.secrets.pat().ok_or("chưa có PAT")?;
        cloud::cancel(&st.cloud, &pat, &session_id)
            .await
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    let conn = st.registry.conn(&conn_id).ok_or("chưa kết nối")?;
    conn.notify("session/cancel", json!({ "sessionId": session_id }))
        .await
        .map_err(|e| e.to_string())?;
    st.registry.set_running(&app, &conn_id, &session_id, false);
    Ok(())
}

#[tauri::command]
pub async fn session_set_option(
    conn_id: String,
    session_id: String,
    config_id: String,
    value: String,
    app: AppHandle,
    st: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    let st = state(&st);
    let conn = st.registry.conn(&conn_id).ok_or("chưa kết nối")?;
    let (method, params) = match config_id.as_str() {
        "mode" => (
            "session/set_mode",
            json!({ "sessionId": session_id, "modeId": value }),
        ),
        "model" => (
            "session/set_model",
            json!({ "sessionId": session_id, "modelId": value }),
        ),
        other => (
            "session/set_config_option",
            json!({ "sessionId": session_id, "configId": other, "value": value }),
        ),
    };
    conn.request(method, params, RPC_TIMEOUT)
        .await
        .map_err(|e| e.to_string())?;
    let state = st.registry.session(&conn_id, &session_id, "");
    let mut g = state.lock().await;
    crate::acp::project::set_current_value(&mut g.meta.config_options, &config_id, &value);
    g.emit_meta(&app);
    Ok(())
}

#[tauri::command]
pub async fn permission_respond(
    conn_id: String,
    request_id: u64,
    option_id: Option<String>,
    st: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    let st = state(&st);
    match st.registry.take_permission(&conn_id, request_id) {
        Some(parked) => {
            let _ = parked.reply.send(option_id);
            Ok(())
        }
        None => Err("yêu cầu duyệt không còn tồn tại".into()),
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatStatus {
    pub set: bool,
    pub masked: Option<String>,
    pub storage: &'static str,
}

#[tauri::command]
pub fn pat_status(st: State<'_, Arc<AppState>>) -> PatStatus {
    let st = state(&st);
    let pat = st.secrets.pat();
    PatStatus {
        set: pat.is_some(),
        masked: pat.as_deref().map(Secrets::masked),
        storage: st.secrets.source(),
    }
}

#[tauri::command]
pub fn pat_set(token: String, st: State<'_, Arc<AppState>>) -> Result<PatStatus, String> {
    let st = state(&st);
    st.secrets.set(&token).map_err(Error::msg)?;
    Ok(PatStatus {
        set: true,
        masked: Some(Secrets::masked(token.trim())),
        storage: st.secrets.source(),
    })
}

#[tauri::command]
pub fn pat_clear(st: State<'_, Arc<AppState>>) -> Result<(), String> {
    state(&st).secrets.clear().map_err(Error::msg)
}

fn is_active(status: Option<&str>) -> bool {
    matches!(
        status.map(|s| s.to_ascii_lowercase()).as_deref(),
        Some("running") | Some("active") | Some("processing") | Some("awaiting_input")
    )
}

#[tauri::command]
pub async fn cloud_refresh(
    app: AppHandle,
    st: State<'_, Arc<AppState>>,
) -> Result<Vec<cloud::CloudSession>, String> {
    let st = state(&st);
    let pat = st.secrets.pat().ok_or("chưa có PAT")?;
    let list = cloud::list_sessions(&st.cloud, &pat)
        .await
        .map_err(|e| e.to_string())?;
    let _ = app.emit(events::CLOUD_SESSIONS, json!({ "sessions": list.clone() }));
    for row in list
        .iter()
        .filter(|r| is_active(r.status.as_deref()))
        .take(8)
    {
        if !st.cloud.is_streaming(&row.id) {
            st.cloud.start_stream(
                app.clone(),
                Arc::clone(&st.registry),
                Arc::clone(&st.secrets),
                CLOUD_HOST_ID.to_string(),
                row.id.clone(),
            );
        }
    }
    Ok(list)
}

#[tauri::command]
pub async fn cloud_sessions(
    app: AppHandle,
    st: State<'_, Arc<AppState>>,
) -> Result<Vec<cloud::CloudSession>, String> {
    cloud_refresh(app, st).await
}

/// Cloud sessions have no ACP process to attach to: the SSE reader is what keeps
/// a tab alive, so it starts with the first prompt instead of with session/load.
#[tauri::command]
pub async fn cloud_prompt(
    session_id: String,
    text: String,
    app: AppHandle,
    st: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    let st = state(&st);
    if text.trim().is_empty() {
        return Err("prompt rỗng".into());
    }
    let pat = st.secrets.pat().ok_or("chưa có PAT")?;
    cloud::send_prompt(&st.cloud, &pat, &session_id, &text)
        .await
        .map_err(|e| e.to_string())?;
    st.registry
        .set_running(&app, CLOUD_HOST_ID, &session_id, true);
    if !st.cloud.is_streaming(&session_id) {
        st.cloud.start_stream(
            app.clone(),
            Arc::clone(&st.registry),
            Arc::clone(&st.secrets),
            CLOUD_HOST_ID.to_string(),
            session_id.clone(),
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn cloud_confirm(
    session_id: String,
    tool_use_id: String,
    allow: bool,
    message: Option<String>,
    st: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    let st = state(&st);
    let pat = st.secrets.pat().ok_or("chưa có PAT")?;
    cloud::send_confirmation(
        &st.cloud,
        &pat,
        &session_id,
        &tool_use_id,
        allow,
        message.as_deref(),
    )
    .await
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn layout_get(st: State<'_, Arc<AppState>>) -> Result<Layout, String> {
    state(&st).store.layout().map_err(Error::msg)
}

#[tauri::command]
pub fn layout_set(layout: Layout, st: State<'_, Arc<AppState>>) -> Result<(), String> {
    state(&st).store.save_layout(&layout).map_err(Error::msg)
}
