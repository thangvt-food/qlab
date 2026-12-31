//! Qoder Cloud Agents REST + SSE. Documented surface only:
//! `https://api.qoder.com/api/v1/cloud`. The private `/api/v1/remote/*` used by the
//! web console is deliberately not touched.

use std::sync::Arc;
use std::time::Duration;

use dashmap::DashMap;
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::acp::project::{tool_view_from, ConnState};
use crate::error::{Error, Result};
use crate::events;
use crate::registry::Registry;
use crate::secrets::Secrets;

pub const CLOUD_BASE: &str = "https://api.qoder.com/api/v1/cloud";

pub struct CloudState {
    pub http: reqwest::Client,
    /// session_id -> event id of the last projected event, used as SSE cursor
    cursors: DashMap<String, String>,
    streams: DashMap<String, tokio::sync::broadcast::Sender<()>>,
}

impl CloudState {
    pub fn shared() -> Arc<Self> {
        Arc::new(Self {
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(60))
                .build()
                .unwrap_or_default(),
            cursors: DashMap::new(),
            streams: DashMap::new(),
        })
    }
}

impl CloudState {
    pub fn is_streaming(&self, session_id: &str) -> bool {
        self.streams.contains_key(session_id)
    }

    /// One SSE reader per cloud session; the kept sender is what stops the
    /// receiver from ending the task early.
    pub fn start_stream(
        self: &Arc<Self>,
        app: AppHandle,
        registry: Arc<Registry>,
        secrets: Arc<Secrets>,
        conn_id: String,
        session_id: String,
    ) {
        let (tx, _) = tokio::sync::broadcast::channel(4);
        let rx = tx.subscribe();
        self.streams.insert(session_id.clone(), tx);
        let cloud = Arc::clone(self);
        tauri::async_runtime::spawn(stream_session(
            app, registry, cloud, secrets, conn_id, session_id, rx,
        ));
    }

    pub fn stop_stream(&self, session_id: &str) {
        if let Some((_, tx)) = self.streams.remove(session_id) {
            let _ = tx.send(());
        }
    }

    pub fn stop_all(&self) {
        for entry in self.streams.iter() {
            let _ = entry.value().send(());
        }
        self.streams.clear();
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CloudSession {
    pub id: String,
    pub status: Option<String>,
    pub title: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub agent_id: Option<String>,
    pub environment_id: Option<String>,
}

fn s(v: &Value, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(s) = v.get(*k).and_then(Value::as_str) {
            return Some(s.to_string());
        }
    }
    None
}

fn bearer(http: reqwest::RequestBuilder, pat: &str) -> reqwest::RequestBuilder {
    http.bearer_auth(pat)
}

pub async fn list_sessions(cloud: &CloudState, pat: &str) -> Result<Vec<CloudSession>> {
    let url = format!("{CLOUD_BASE}/sessions?limit=50");
    let resp = bearer(cloud.http.get(&url), pat)
        .send()
        .await
        .map_err(|e| Error::Http(e.to_string()))?;
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(Error::Http(format!(
            "{status}: {}",
            clip(&body.to_string(), 300)
        )));
    }
    let rows = body
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .or_else(|| body.as_array().cloned())
        .unwrap_or_default();
    Ok(rows
        .iter()
        .filter_map(|r| {
            Some(CloudSession {
                id: s(r, &["id", "session_id"])?,
                status: s(r, &["status", "state"]),
                title: s(r, &["title", "name"]),
                created_at: s(r, &["created_at", "createdAt"]),
                updated_at: s(r, &["updated_at", "updatedAt"]),
                agent_id: s(r, &["agent_id"]).or_else(|| {
                    r.pointer("/agent/id")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                }),
                environment_id: s(r, &["environment_id"]),
            })
        })
        .collect())
}

pub async fn fetch_events(cloud: &CloudState, pat: &str, session_id: &str) -> Result<Vec<Value>> {
    let url = format!("{CLOUD_BASE}/sessions/{session_id}/events?limit=100&order=asc");
    let resp = bearer(cloud.http.get(&url), pat).send().await?;
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(Error::Http(format!(
            "{status}: {}",
            clip(&body.to_string(), 300)
        )));
    }
    Ok(body
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .or_else(|| body.as_array().cloned())
        .unwrap_or_default())
}

pub async fn post_events(
    cloud: &CloudState,
    pat: &str,
    session_id: &str,
    events: Vec<Value>,
) -> Result<Value> {
    let url = format!("{CLOUD_BASE}/sessions/{session_id}/events");
    let resp = bearer(cloud.http.post(&url), pat)
        .json(&json!({ "events": events }))
        .send()
        .await?;
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(Error::Http(format!(
            "{status}: {}",
            clip(&body.to_string(), 300)
        )));
    }
    Ok(body)
}

pub async fn send_prompt(
    cloud: &CloudState,
    pat: &str,
    session_id: &str,
    text: &str,
) -> Result<Value> {
    post_events(
        cloud,
        pat,
        session_id,
        vec![json!({ "type": "user.message", "content": [{ "type": "text", "text": text }] })],
    )
    .await
}

pub async fn send_confirmation(
    cloud: &CloudState,
    pat: &str,
    session_id: &str,
    tool_use_id: &str,
    allow: bool,
    message: Option<&str>,
) -> Result<Value> {
    let mut ev = json!({
        "type": "user.tool_confirmation",
        "tool_use_id": tool_use_id,
        "result": if allow { "allow" } else { "deny" },
    });
    if !allow {
        if let Some(m) = message.filter(|m| !m.trim().is_empty()) {
            ev["deny_message"] = json!(m);
        }
    }
    post_events(cloud, pat, session_id, vec![ev]).await
}

pub async fn cancel(cloud: &CloudState, pat: &str, session_id: &str) -> Result<Value> {
    let url = format!("{CLOUD_BASE}/sessions/{session_id}/cancel");
    let resp = bearer(cloud.http.post(&url), pat).send().await?;
    Ok(resp.json().await.unwrap_or(Value::Null))
}

pub async fn archive(cloud: &CloudState, pat: &str, session_id: &str) -> Result<Value> {
    let url = format!("{CLOUD_BASE}/sessions/{session_id}/archive");
    let resp = bearer(cloud.http.post(&url), pat).send().await?;
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(Error::Http(format!(
            "{status}: {}",
            clip(&body.to_string(), 300)
        )));
    }
    Ok(body)
}

/// Project one cloud event into the local transcript model so the UI renders
/// cloud and ACP sessions identically.
pub fn project_event(
    app: &AppHandle,
    registry: &Registry,
    conn_id: &str,
    session_id: &str,
    ev: &Value,
) {
    let ty = ev.get("type").and_then(Value::as_str).unwrap_or("");
    let state = registry.session(conn_id, session_id, "");
    let mut g = match state.try_lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    match ty {
        "user.message" => {
            let text = text_of(ev);
            if !text.is_empty() {
                g.apply_update(
                    app,
                    &json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": text } }),
                );
            }
        }
        "agent.message" => {
            let text = text_of(ev);
            if !text.is_empty() {
                g.apply_update(
                    app,
                    &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": text } }),
                );
            }
        }
        "agent.thinking" => {
            let text = text_of(ev);
            if !text.is_empty() {
                g.apply_update(
                    app,
                    &json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": text } }),
                );
            }
        }
        "agent.tool_use" => {
            let id = s(ev, &["tool_use_id", "id"]).unwrap_or_default();
            let name = s(ev, &["tool_name", "name"]).unwrap_or_else(|| "tool".into());
            let input = ev.get("input").cloned().unwrap_or(Value::Null);
            let mut view = tool_view_from(&json!({
                "toolCallId": id,
                "title": format!("{name} {}", clip(&input.to_string(), 120)),
                "status": if ev.get("evaluated_permission").and_then(Value::as_str) == Some("deny") { "failed" } else { "pending" },
                "kind": "other",
                "rawInput": input,
            }));
            view.tool_name = Some(name);
            g.upsert_tool(app, view);
        }
        "agent.tool_result" => {
            let id = s(ev, &["tool_use_id", "id"]).unwrap_or_default();
            let out = text_of(ev);
            let mut view = tool_view_from(&json!({
                "toolCallId": id,
                "title": id,
                "status": if ev.get("is_error").and_then(Value::as_bool).unwrap_or(false) { "failed" } else { "completed" },
                "rawOutput": out,
            }));
            view.tool_name = None;
            g.upsert_tool(app, view);
        }
        "session.status_running" => {
            g.set_running(app, true);
        }
        "session.status_idle" => {
            let reason = s(ev, &["stop_reason"]);
            let usage =
                ev.get("credits")
                    .and_then(Value::as_f64)
                    .map(|c| crate::acp::project::UsageInfo {
                        credits: Some(c),
                        ..Default::default()
                    });
            g.apply_turn_end(app, reason.as_deref(), usage, None);
        }
        "session.error" | "error" => {
            let msg = s(ev, &["message", "error"]).unwrap_or_else(|| "lỗi cloud".into());
            g.system_note(app, &msg, "error");
        }
        _ => {}
    }
    g.emit_meta(app);
}

fn text_of(ev: &Value) -> String {
    if let Some(t) = ev.get("text").and_then(Value::as_str) {
        return t.to_string();
    }
    ev.get("content")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default()
}

fn clip(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push('…');
    out
}

/// Long-lived SSE reader. Reconnects with `Last-Event-ID` so a dropped Wi-Fi link
/// does not lose the tail of a turn.
pub async fn stream_session(
    app: AppHandle,
    registry: Arc<Registry>,
    cloud: Arc<CloudState>,
    secrets: Arc<Secrets>,
    conn_id: String,
    session_id: String,
    mut cancel: tokio::sync::broadcast::Receiver<()>,
) {
    let mut backoff = Duration::from_secs(1);
    loop {
        let Some(pat) = secrets.pat() else {
            registry.status(
                &app,
                &conn_id,
                &conn_id,
                ConnState::Error,
                Some("chưa có PAT".into()),
            );
            return;
        };
        let url = format!("{CLOUD_BASE}/sessions/{session_id}/events/stream");
        let last = cloud.cursors.get(&session_id).map(|c| c.value().clone());
        let mut req = cloud.http.get(&url).bearer_auth(&pat);
        if let Some(last) = &last {
            req = req.header("Last-Event-ID", last);
        }
        let resp = tokio::select! {
            r = req.send() => r,
            _ = cancel.recv() => return,
        };
        match resp {
            Err(e) => {
                log::warn!("cloud SSE {session_id}: {e}");
                registry.status(
                    &app,
                    &conn_id,
                    &conn_id,
                    ConnState::Reconnecting,
                    Some(e.to_string()),
                );
            }
            Ok(resp) => {
                if !resp.status().is_success() {
                    let code = resp.status();
                    registry.status(
                        &app,
                        &conn_id,
                        &conn_id,
                        ConnState::Error,
                        Some(format!("SSE {code}")),
                    );
                    return;
                }
                registry.status(&app, &conn_id, &conn_id, ConnState::Ready, None);
                backoff = Duration::from_secs(1);
                let mut stream = resp.bytes_stream();
                let mut buf = String::new();
                let mut broken = false;
                loop {
                    let next = tokio::select! {
                        v = stream.next() => v,
                        _ = cancel.recv() => return,
                    };
                    match next {
                        None => {
                            broken = true;
                            break;
                        }
                        Some(Err(e)) => {
                            log::warn!("cloud stream lỗi: {e}");
                            broken = true;
                            break;
                        }
                        Some(Ok(bytes)) => {
                            buf.push_str(&String::from_utf8_lossy(&bytes));
                            while let Some(pos) = buf.find("\n\n") {
                                let frame: String = buf.drain(..pos + 2).collect();
                                if let Some(ev) = parse_sse_frame(&frame) {
                                    if let Some(id) = ev.get("id").and_then(Value::as_str) {
                                        cloud.cursors.insert(session_id.clone(), id.to_string());
                                    }
                                    project_event(&app, &registry, &conn_id, &session_id, &ev);
                                    let _ = app.emit(
                                        events::CLOUD_EVENT,
                                        json!({ "sessionId": session_id, "type": ev.get("type"), "payload": ev }),
                                    );
                                }
                            }
                        }
                    }
                }
                if !broken {
                    return;
                }
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(backoff) => {}
            _ = cancel.recv() => return,
        }
        backoff = (backoff * 2).min(Duration::from_secs(30));
    }
}

fn parse_sse_frame(frame: &str) -> Option<Value> {
    let mut data = String::new();
    let mut id: Option<String> = None;
    for line in frame.lines() {
        let line = line.trim_end_matches('\r');
        if line.starts_with(':') {
            continue; // heartbeat
        }
        if let Some(rest) = line.strip_prefix("data:") {
            data.push_str(rest.trim_start());
        } else if let Some(rest) = line.strip_prefix("id:") {
            id = Some(rest.trim().to_string());
        }
    }
    if data.trim().is_empty() || data.trim() == "[DONE]" {
        return None;
    }
    let mut value = serde_json::from_str::<Value>(&data).ok()?;
    // Last-Event-ID needs the frame id even when the payload omits it.
    if let (Some(id), Some(obj)) = (id, value.as_object_mut()) {
        obj.entry("id").or_insert(Value::String(id));
    }
    Some(value)
}
