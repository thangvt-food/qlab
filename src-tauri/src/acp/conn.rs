//! ACP connection: NDJSON JSON-RPC 2.0 over the child's stdio.
//! Verified against qodercli 1.2.8 — one message per line, LF terminated, no
//! Content-Length framing. Keeping stdin open matters: EOF shuts the child's
//! thread manager down and every later request answers `ThreadManager is shut down`.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use dashmap::DashMap;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

use crate::acp::project::{
    permission_options, tool_view_from, ConnState, PermissionRequest, PermissionResolved,
};
use crate::error::{Error, Result};
use crate::events;
use crate::registry::Registry;

pub const PERMISSION_TTL: Duration = Duration::from_secs(600);

pub struct Conn {
    pub id: String,
    pub host_id: String,
    stdin: Arc<AsyncMutex<ChildStdin>>,
    child: Arc<AsyncMutex<Child>>,
    next_id: AtomicU64,
    pub alive: AtomicBool,
    pending: Arc<DashMap<u64, oneshot::Sender<Result<Value>>>>,
}

impl Conn {
    pub fn new(
        id: String,
        host_id: String,
        io: crate::acp::transport::ChildIo,
    ) -> (Arc<Self>, ChildStdout) {
        let conn = Arc::new(Self {
            stdin: Arc::new(AsyncMutex::new(io.stdin)),
            child: Arc::new(AsyncMutex::new(io.child)),
            id,
            host_id,
            next_id: AtomicU64::new(1),
            alive: AtomicBool::new(true),
            pending: Arc::new(DashMap::new()),
        });
        (conn, io.stdout)
    }

    pub async fn write(&self, msg: &Value) -> Result<()> {
        // `to_string` is compact, so the payload can never contain a newline and
        // break one-message-per-line framing.
        let mut payload = msg.to_string();
        payload.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin
            .write_all(payload.as_bytes())
            .await
            .map_err(Error::Io)?;
        stdin.flush().await.map_err(Error::Io)?;
        Ok(())
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<()> {
        self.write(&json!({ "jsonrpc": "2.0", "method": method, "params": params }))
            .await
    }

    pub async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        if !self.alive.load(Ordering::Relaxed) {
            return Err(Error::NotConnected);
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.insert(id, tx);
        if let Err(e) = self
            .write(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await
        {
            self.pending.remove(&id);
            return Err(e);
        }
        match tokio::time::timeout(timeout, rx).await {
            Err(_) => {
                self.pending.remove(&id);
                Err(Error::Timeout)
            }
            Ok(Err(_)) => {
                self.pending.remove(&id);
                Err(Error::Acp("kết nối đã đóng".into()))
            }
            Ok(Ok(res)) => res,
        }
    }

    /// `Sender` is neither `Copy` nor `Clone` and dashmap only hands out shared
    /// references, so the whole map has to be drained before the replies go out.
    fn take_pending(&self) -> Vec<oneshot::Sender<Result<Value>>> {
        let ids: Vec<u64> = self.pending.iter().map(|e| *e.key()).collect();
        ids.into_iter()
            .filter_map(|id| self.pending.remove(&id).map(|(_, tx)| tx))
            .collect()
    }

    pub async fn kill(&self) {
        self.alive.store(false, Ordering::Relaxed);
        let mut child = self.child.lock().await;
        let _ = child.start_kill();
        for tx in self.take_pending() {
            let _ = tx.send(Err(Error::Cancelled));
        }
    }

    pub fn fail_all(&self, reason: &str) {
        self.alive.store(false, Ordering::Relaxed);
        for tx in self.take_pending() {
            let _ = tx.send(Err(Error::Acp(reason.to_string())));
        }
    }
}

pub async fn reader_loop(
    app: AppHandle,
    registry: Arc<Registry>,
    conn: Arc<Conn>,
    stdout: ChildStdout,
) {
    let mut lines = BufReader::new(stdout).lines();
    loop {
        match lines.next_line().await {
            Ok(None) => break,
            Err(e) => {
                log::warn!("{}: luồng đọc dừng: {e}", conn.id);
                break;
            }
            Ok(Some(line)) => {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                let msg: Value = match serde_json::from_str(line) {
                    Ok(v) => v,
                    Err(_) => {
                        log::debug!(
                            "{}: bỏ qua dòng không phải JSON ({} byte)",
                            conn.id,
                            line.len()
                        );
                        continue;
                    }
                };
                dispatch(&app, &registry, &conn, msg).await;
            }
        }
    }
    conn.fail_all("luồng stdio đã đóng");
    log::info!("{}: child kết thúc, đóng kết nối", conn.id);
    let closed = registry.take_permissions_for(&conn.id);
    for p in closed {
        let _ = app.emit(
            events::PERMISSION_RESOLVED,
            PermissionResolved {
                conn_id: conn.id.clone(),
                request_id: p.req.request_id,
                reason: "closed".into(),
                option_id: None,
            },
        );
    }
    registry.status(
        &app,
        &conn.id,
        &conn.host_id,
        ConnState::Closed,
        Some("child kết thúc".into()),
    );
}

async fn dispatch(app: &AppHandle, registry: &Arc<Registry>, conn: &Arc<Conn>, msg: Value) {
    let Some(method) = msg.get("method").and_then(Value::as_str) else {
        // Không có `method` ⇒ đây là phản hồi cho request ta đã gửi; id luôn là số
        // vì ta tự cấp số.
        if let Some(id) = msg.get("id").and_then(Value::as_u64) {
            if let Some((_, tx)) = conn.pending.remove(&id) {
                if let Some(err) = msg.get("error") {
                    let code = err.get("code").and_then(Value::as_i64).unwrap_or(-1);
                    let message = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("lỗi")
                        .to_string();
                    let _ = tx.send(Err(Error::Rpc(format!("{message} (code {code})"))));
                } else {
                    let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                }
            }
        }
        return;
    };

    // JSON-RPC cho phép id kiểu chuỗi, nên phải giữ nguyên bản để trả về; và request
    // có id mà ta im lặng thì CLI treo tới hết timeout của nó.
    let raw_id = msg.get("id").cloned();
    match method {
        "session/update" | "session/request_permission" => {
            let registry = registry.clone();
            let app = app.clone();
            let conn = Arc::clone(conn);
            let msg = msg.clone();
            let method = method.to_string();
            let num_id = raw_id.as_ref().and_then(Value::as_u64);
            // Never block the read loop on a human decision.
            tauri::async_runtime::spawn(async move {
                handle_server_request(&app, &registry, &conn, &method, msg, num_id, raw_id).await;
            });
        }
        "session/set_config_option" | "session/set_mode" | "session/set_model" => {
            let registry = registry.clone();
            let app = app.clone();
            let conn = Arc::clone(conn);
            let msg = msg.clone();
            let method = method.to_string();
            tauri::async_runtime::spawn(async move {
                handle_config_notice(&app, &registry, &conn, &method, &msg, raw_id).await;
            });
        }
        other => {
            if let Some(id) = raw_id {
                let _ = conn
                    .write(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32601, "message": "client does not implement this method" }
                    }))
                    .await;
                log::warn!(
                    "{}: từ chối yêu cầu {other} từ server (params {} byte)",
                    conn.id,
                    msg.get("params")
                        .map(|p| p.to_string().len())
                        .unwrap_or_default()
                );
            }
        }
    }
}

/// qodercli đẩy ngược cho client mỗi lần config đổi — kể cả khi chính ta là người
/// gọi. Bỏ qua thì select mode/model trên UI lệch mãi so với CLI.
async fn handle_config_notice(
    app: &AppHandle,
    registry: &Arc<Registry>,
    conn: &Arc<Conn>,
    method: &str,
    msg: &Value,
    raw_id: Option<Value>,
) {
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    if let Some(id) = raw_id {
        let _ = conn
            .write(&json!({ "jsonrpc": "2.0", "id": id, "result": {} }))
            .await;
    }
    let Some(session_id) = params.get("sessionId").and_then(Value::as_str) else {
        return;
    };
    let (config_id, value) = match method {
        "session/set_mode" => (
            "mode",
            params.get("modeId").and_then(Value::as_str).unwrap_or(""),
        ),
        "session/set_model" => (
            "model",
            params.get("modelId").and_then(Value::as_str).unwrap_or(""),
        ),
        _ => (
            params.get("configId").and_then(Value::as_str).unwrap_or(""),
            params
                .get("value")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        ),
    };
    if config_id.is_empty() || value.is_empty() {
        return;
    }
    log::info!("phiên {session_id}: CLI báo config đổi → {config_id}={value}");
    registry.apply_config_option(app, &conn.id, session_id, config_id, value);
}

async fn handle_server_request(
    app: &AppHandle,
    registry: &Arc<Registry>,
    conn: &Arc<Conn>,
    method: &str,
    msg: Value,
    id: Option<u64>,
    raw_id: Option<Value>,
) {
    if method == "session/update" {
        if let Some(id) = raw_id {
            let _ = conn
                .write(&json!({ "jsonrpc": "2.0", "id": id, "result": {} }))
                .await;
        }
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        registry.apply_session_update(app, &conn.id, &params);
        return;
    }

    // session/request_permission
    let Some(req_id) = id else {
        // Bảng pending chỉ khoá theo số; id dạng khác thì trả lời huỷ để CLI đi tiếp.
        if let Some(id) = raw_id {
            let _ = conn
                .write(&json!({
                    "jsonrpc": "2.0", "id": id,
                    "result": { "outcome": { "outcome": "cancelled" } }
                }))
                .await;
            log::warn!("{}: request_permission có id không phải số", conn.id);
        }
        return;
    };
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let tool_call = tool_view_from(params.get("toolCall").unwrap_or(&Value::Null));
    let options = permission_options(&params);
    if options.is_empty() {
        let _ = conn
            .write(&json!({
                "jsonrpc": "2.0", "id": req_id,
                "result": { "outcome": { "outcome": "cancelled" } }
            }))
            .await;
        return;
    }
    let expires_at = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or_default())
        + PERMISSION_TTL.as_millis() as f64;

    let req = PermissionRequest {
        conn_id: conn.id.clone(),
        request_id: req_id,
        session_id: session_id.clone(),
        tool_call,
        options,
        expires_at,
    };
    let (tx, rx) = oneshot::channel();
    registry.park_permission(crate::registry::Parked {
        req: req.clone(),
        reply: tx,
    });
    let _ = app.emit(events::PERMISSION_REQUEST, req.clone());
    registry.notify_attention(app, &req);
    log::info!(
        "{}: xin duyệt req={req_id} session={session_id} tool_call={}",
        conn.id,
        req.tool_call.id
    );

    let choice = tokio::select! {
        v = rx => v.unwrap_or(None),
        _ = tokio::time::sleep(PERMISSION_TTL) => None,
    };
    let expired = choice.is_none();
    registry.forget_permission(&conn.id, req_id);
    log::info!(
        "{}: req={req_id} hết chờ bằng cách {}",
        conn.id,
        if expired {
            "hết hạn"
        } else {
            "người dùng chọn"
        }
    );

    let outcome = match &choice {
        Some(option_id) => json!({ "outcome": { "outcome": "selected", "optionId": option_id } }),
        None => json!({ "outcome": { "outcome": "cancelled" } }),
    };
    if let Err(e) = conn
        .write(&json!({ "jsonrpc": "2.0", "id": req_id, "result": outcome }))
        .await
    {
        log::warn!("{}: không gửi được trả lời permission: {e}", conn.id);
    }
    let _ = app.emit(
        events::PERMISSION_RESOLVED,
        PermissionResolved {
            conn_id: conn.id.clone(),
            request_id: req_id,
            reason: if expired {
                "expired".into()
            } else {
                "selected".into()
            },
            option_id: choice,
        },
    );
}
