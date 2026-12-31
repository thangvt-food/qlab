use std::sync::Arc;

use dashmap::DashMap;
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::{oneshot, Mutex as AsyncMutex};

use crate::acp::conn::Conn;
use crate::acp::project::{ConnState, ConnStatus, PermissionRequest, SessionState, Snapshot};
use crate::events;

pub struct Parked {
    pub req: PermissionRequest,
    pub reply: oneshot::Sender<Option<String>>,
}

#[derive(Default)]
struct Inner {
    conns: DashMap<String, Arc<Conn>>,
    sessions: DashMap<(String, String), Arc<AsyncMutex<SessionState>>>,
    permissions: DashMap<(String, u64), Parked>,
    states: DashMap<String, ConnStatus>,
}

/// The single owner of live state: child processes, projected transcripts and
/// the pending-approval queue. The webview never holds any of this.
pub struct Registry {
    inner: Inner,
}

impl Registry {
    pub fn shared() -> Arc<Self> {
        Arc::new(Self {
            inner: Inner::default(),
        })
    }

    pub fn insert_conn(&self, conn: Arc<Conn>) {
        self.inner.conns.insert(conn.id.clone(), conn);
    }

    pub fn conn(&self, id: &str) -> Option<Arc<Conn>> {
        self.inner.conns.get(id).map(|c| c.value().clone())
    }

    pub async fn remove_conn(&self, id: &str) {
        if let Some((_, conn)) = self.inner.conns.remove(id) {
            conn.kill().await;
        }
        let keys: Vec<(String, String)> = self
            .inner
            .sessions
            .iter()
            .filter(|s| s.key().0 == id)
            .map(|s| s.key().clone())
            .collect();
        for k in keys {
            self.inner.sessions.remove(&k);
        }
        self.take_permissions_for(id);
    }

    pub fn status(
        &self,
        app: &AppHandle,
        conn_id: &str,
        host_id: &str,
        state: ConnState,
        error: Option<String>,
    ) {
        let status = ConnStatus {
            conn_id: conn_id.to_string(),
            host_id: host_id.to_string(),
            state,
            error,
        };
        self.inner
            .states
            .insert(conn_id.to_string(), status.clone());
        let _ = app.emit(events::CONN_STATUS, status);
    }

    pub fn all_status(&self) -> Vec<ConnStatus> {
        self.inner
            .states
            .iter()
            .map(|s| s.value().clone())
            .collect()
    }

    pub fn session(
        &self,
        conn_id: &str,
        session_id: &str,
        cwd: &str,
    ) -> Arc<AsyncMutex<SessionState>> {
        let key = (conn_id.to_string(), session_id.to_string());
        if let Some(existing) = self.inner.sessions.get(&key) {
            return existing.clone();
        }
        let created = Arc::new(AsyncMutex::new(SessionState::new(conn_id, session_id, cwd)));
        self.inner.sessions.insert(key, created.clone());
        created
    }

    pub fn drop_session(&self, conn_id: &str, session_id: &str) {
        self.inner
            .sessions
            .remove(&(conn_id.to_string(), session_id.to_string()));
    }

    pub fn apply_session_update(&self, app: &AppHandle, conn_id: &str, params: &Value) {
        let Some(sid) = params.get("sessionId").and_then(Value::as_str) else {
            return;
        };
        let state = self.session(conn_id, sid, "");
        let guard = state.try_lock();
        let Ok(mut guard) = guard else {
            log::debug!("bỏ qua update vì {sid} đang bận");
            return;
        };
        let update = params.get("update").unwrap_or(params);
        if guard.meta.cwd.is_empty() {
            if let Some(cwd) = params.get("cwd").and_then(Value::as_str) {
                guard.meta.cwd = cwd.to_string();
            }
        }
        guard.apply_update(app, update);
    }

    pub fn set_running(&self, app: &AppHandle, conn_id: &str, session_id: &str, running: bool) {
        let state = self.session(conn_id, session_id, "");
        tauri::async_runtime::spawn({
            let app = app.clone();
            let state = Arc::clone(&state);
            async move {
                let mut g = state.lock().await;
                g.set_running(&app, running);
            }
        });
    }

    /// Giá trị mode/model mà CLI báo ngược về — áp vào projection rồi emit meta để
    /// select trên UI không lệch với thực tế.
    pub fn apply_config_option(
        &self,
        app: &AppHandle,
        conn_id: &str,
        session_id: &str,
        config_id: &str,
        value: &str,
    ) {
        let state = self.session(conn_id, session_id, "");
        let app = app.clone();
        let config_id = config_id.to_string();
        let value = value.to_string();
        tauri::async_runtime::spawn(async move {
            let mut g = state.lock().await;
            crate::acp::project::set_current_value(&mut g.meta.config_options, &config_id, &value);
            g.emit_meta(&app);
        });
    }

    pub fn snapshot(&self, conn_id: &str, session_id: &str, limit: usize) -> Snapshot {
        let pending = self.pending_for(conn_id, session_id);
        match self
            .inner
            .sessions
            .get(&(conn_id.to_string(), session_id.to_string()))
        {
            Some(state) => {
                let guard = state.try_lock();
                match guard {
                    Ok(g) => g.snapshot(limit, pending),
                    Err(_) => Snapshot {
                        meta: SessionState::new(conn_id, session_id, "").meta,
                        items: Vec::new(),
                        pending,
                    },
                }
            }
            None => Snapshot {
                meta: SessionState::new(conn_id, session_id, "").meta,
                items: Vec::new(),
                pending,
            },
        }
    }

    pub fn park_permission(&self, parked: Parked) {
        self.inner
            .permissions
            .insert((parked.req.conn_id.clone(), parked.req.request_id), parked);
    }

    pub fn take_permission(&self, conn_id: &str, request_id: u64) -> Option<Parked> {
        self.inner
            .permissions
            .remove(&(conn_id.to_string(), request_id))
            .map(|(_, parked)| parked)
    }

    pub fn forget_permission(&self, conn_id: &str, request_id: u64) {
        self.inner
            .permissions
            .remove(&(conn_id.to_string(), request_id))
            .map(|(_, parked)| parked);
    }

    pub fn take_permissions_for(&self, conn_id: &str) -> Vec<Parked> {
        let ids: Vec<u64> = self
            .inner
            .permissions
            .iter()
            .filter(|p| p.key().0 == conn_id)
            .map(|p| p.key().1)
            .collect();
        ids.into_iter()
            .filter_map(|id| {
                self.inner
                    .permissions
                    .remove(&(conn_id.to_string(), id))
                    .map(|(_, parked)| parked)
            })
            .collect()
    }

    pub fn pending_for(&self, conn_id: &str, session_id: &str) -> Vec<PermissionRequest> {
        self.inner
            .permissions
            .iter()
            .filter(|p| p.key().0 == conn_id && p.req.session_id == session_id)
            .map(|p| p.req.clone())
            .collect()
    }

    pub fn pending_count(&self) -> usize {
        self.inner.permissions.len()
    }

    /// One notification per build-up of waiting approvals, so a burst of tool
    /// calls does not spam the desktop.
    pub fn notify_attention(&self, app: &AppHandle, req: &PermissionRequest) {
        if self.pending_count() > 1 {
            return;
        }
        let _ = app
            .notification()
            .builder()
            .title("qlab — đang chờ bạn duyệt")
            .body(req.tool_call.title.chars().take(140).collect::<String>())
            .show();
    }
}
