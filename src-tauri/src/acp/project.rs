use std::collections::HashMap;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::Emitter;

use crate::events;

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or_default()
}

#[derive(serde::Deserialize, Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum ConnKind {
    Local,
    Ssh,
    Cloud,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum ConnState {
    Idle,
    Connecting,
    Ready,
    Reconnecting,
    Error,
    Closed,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ConnStatus {
    pub conn_id: String,
    pub host_id: String,
    pub state: ConnState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionRow {
    pub conn_id: String,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    /// Phiên có ledger vừa được ghi dù qlab không chạy turn nào → đang chạy ở nơi khác.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live: Option<bool>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SelectOption {
    pub value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ConfigOption {
    pub id: String,
    pub r#type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_value: Option<String>,
    pub options: Vec<SelectOption>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SlashCommand {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    pub conn_id: String,
    pub session_id: String,
    pub cwd: String,
    pub config_options: Vec<ConfigOption>,
    pub available_commands: Vec<SlashCommand>,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ToolDiff {
    pub path: String,
    pub old_text: Option<String>,
    pub new_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub change: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallView {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub status: String,
    pub locations: Vec<String>,
    pub diffs: Vec<ToolDiff>,
    pub output: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_input: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    pub started_at: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<f64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PlanEntry {
    pub content: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credits: Option<f64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UserItem {
    pub seq: u64,
    pub text: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TextItem {
    pub seq: u64,
    pub text: String,
    pub open: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ToolItem {
    pub seq: u64,
    pub tool: ToolCallView,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PlanItem {
    pub seq: u64,
    pub entries: Vec<PlanEntry>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SystemItem {
    pub seq: u64,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TurnEndItem {
    pub seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TranscriptItem {
    User(UserItem),
    Thought(TextItem),
    Message(TextItem),
    Tool(ToolItem),
    Plan(PlanItem),
    System(SystemItem),
    TurnEnd(TurnEndItem),
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub option_id: String,
    pub name: String,
    pub kind: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequest {
    pub conn_id: String,
    pub request_id: u64,
    pub session_id: String,
    pub tool_call: ToolCallView,
    pub options: Vec<PermissionOption>,
    pub expires_at: f64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PermissionResolved {
    pub conn_id: String,
    pub request_id: u64,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub option_id: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub meta: SessionMeta,
    pub items: Vec<TranscriptItem>,
    pub pending: Vec<PermissionRequest>,
}

const MAX_ITEMS: usize = 4000;
const PRUNE_TO: usize = 3000;

#[derive(Clone, Copy, PartialEq, Eq)]
enum TextKind {
    User,
    Thought,
    Message,
}

/// Canonical per-session projection. Rust is the only place ACP updates are
/// interpreted, so a reloaded webview and a live session render identically.
pub struct SessionState {
    pub meta: SessionMeta,
    pub items: Vec<TranscriptItem>,
    pub seq: u64,
    tool_index: HashMap<String, usize>,
}

impl SessionState {
    pub fn new(conn_id: &str, session_id: &str, cwd: &str) -> Self {
        Self {
            meta: SessionMeta {
                conn_id: conn_id.to_string(),
                session_id: session_id.to_string(),
                cwd: cwd.to_string(),
                config_options: Vec::new(),
                available_commands: Vec::new(),
                running: false,
                title: None,
            },
            items: Vec::new(),
            seq: 0,
            tool_index: HashMap::new(),
        }
    }

    fn next_seq(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    pub fn emit_meta(&self, app: &tauri::AppHandle) {
        let _ = app.emit(events::SESSION_META, self.meta.clone());
    }

    fn push(&mut self, app: &tauri::AppHandle, item: TranscriptItem) {
        let conn_id = self.meta.conn_id.clone();
        let session_id = self.meta.session_id.clone();
        self.items.push(item.clone());
        if self.items.len() > MAX_ITEMS {
            self.prune();
        }
        let _ = app.emit(
            events::TRANSCRIPT_APPEND,
            json!({ "connId": conn_id, "sessionId": session_id, "item": item }),
        );
    }

    fn prune(&mut self) {
        let cut = self.items.len().saturating_sub(PRUNE_TO);
        if cut == 0 {
            return;
        }
        self.items.drain(..cut);
        self.rebuild_tool_index();
    }

    fn rebuild_tool_index(&mut self) {
        self.tool_index.clear();
        for (i, item) in self.items.iter().enumerate() {
            if let TranscriptItem::Tool(t) = item {
                self.tool_index.insert(t.tool.id.clone(), i);
            }
        }
    }

    pub fn system_note(&mut self, app: &tauri::AppHandle, text: &str, level: &str) {
        let seq = self.next_seq();
        self.push(
            app,
            TranscriptItem::System(SystemItem {
                seq,
                text: text.to_string(),
                level: Some(level.to_string()),
            }),
        );
    }

    fn append_text(&mut self, app: &tauri::AppHandle, kind: TextKind, text: &str) {
        if text.is_empty() {
            return;
        }
        let conn_id = self.meta.conn_id.clone();
        let session_id = self.meta.session_id.clone();

        // A chunk continues the previous item only while that item is the tail of
        // the transcript; a tool call or plan in between always starts a new block.
        let tail_kind = self.items.last().and_then(|it| match it {
            TranscriptItem::User(_) => Some(TextKind::User),
            TranscriptItem::Thought(_) => Some(TextKind::Thought),
            TranscriptItem::Message(_) => Some(TextKind::Message),
            _ => None,
        });
        let continues = tail_kind == Some(kind);
        if continues {
            if let Some(last) = self.items.last_mut() {
                match last {
                    TranscriptItem::User(t) if kind == TextKind::User => t.text.push_str(text),
                    TranscriptItem::Thought(t) if kind == TextKind::Thought => {
                        t.text.push_str(text)
                    }
                    TranscriptItem::Message(t) if kind == TextKind::Message => {
                        t.text.push_str(text)
                    }
                    _ => {}
                }
            }
            let seq = match self.items.last() {
                Some(TranscriptItem::User(t)) => t.seq,
                Some(TranscriptItem::Thought(t)) => t.seq,
                Some(TranscriptItem::Message(t)) => t.seq,
                _ => 0,
            };
            let _ = app.emit(
                events::TRANSCRIPT_CHUNK,
                json!({ "connId": conn_id, "sessionId": session_id, "seq": seq, "text": text }),
            );
            return;
        }

        let seq = self.next_seq();
        let item = match kind {
            TextKind::User => TranscriptItem::User(UserItem {
                seq,
                text: text.to_string(),
            }),
            TextKind::Thought => TranscriptItem::Thought(TextItem {
                seq,
                text: text.to_string(),
                open: true,
            }),
            TextKind::Message => TranscriptItem::Message(TextItem {
                seq,
                text: text.to_string(),
                open: true,
            }),
        };
        self.push(app, item);
    }

    pub fn upsert_tool(&mut self, app: &tauri::AppHandle, view: ToolCallView) {
        let conn_id = self.meta.conn_id.clone();
        let session_id = self.meta.session_id.clone();
        let mut view = view;
        if let Some(idx) = self.tool_index.get(&view.id).copied() {
            if let Some(TranscriptItem::Tool(existing)) = self.items.get_mut(idx) {
                let started = existing.tool.started_at;
                view.started_at = started;
                if view.ended_at.is_none() {
                    view.ended_at = existing.tool.ended_at;
                }
                if view.raw_input.is_none() {
                    view.raw_input = existing.tool.raw_input.clone();
                }
                if view.raw_output.is_none() {
                    view.raw_output = existing.tool.raw_output.clone();
                }
                if view.output.is_empty() {
                    view.output = existing.tool.output.clone();
                }
                if view.diffs.is_empty() {
                    view.diffs = existing.tool.diffs.clone();
                }
                existing.tool = view.clone();
            }
        } else {
            let seq = self.next_seq();
            let idx = self.items.len();
            self.items.push(TranscriptItem::Tool(ToolItem {
                seq,
                tool: view.clone(),
            }));
            self.tool_index.insert(view.id.clone(), idx);
            if self.items.len() > MAX_ITEMS {
                self.prune();
            }
        }
        let _ = app.emit(
            events::TRANSCRIPT_TOOL,
            json!({ "connId": conn_id, "sessionId": session_id, "tool": view }),
        );
    }

    /// `session/new` / `session/load` result.
    pub fn apply_create_result(&mut self, app: &tauri::AppHandle, result: &Value, cwd: &str) {
        if let Some(sid) = result.get("sessionId").and_then(Value::as_str) {
            self.meta.session_id = sid.to_string();
        }
        self.meta.cwd = cwd.to_string();
        self.meta.config_options = parse_config_options(result);
        if let Some(mode) = result
            .pointer("/modes/currentModeId")
            .and_then(Value::as_str)
        {
            set_current_value(&mut self.meta.config_options, "mode", mode);
        }
        if let Some(model) = result
            .pointer("/models/currentModelId")
            .and_then(Value::as_str)
        {
            set_current_value(&mut self.meta.config_options, "model", model);
        }
        self.emit_meta(app);
    }

    pub fn set_running(&mut self, app: &tauri::AppHandle, running: bool) {
        if self.meta.running != running {
            self.meta.running = running;
            self.emit_meta(app);
        }
    }

    pub fn apply_update(&mut self, app: &tauri::AppHandle, update: &Value) {
        let kind = update
            .get("sessionUpdate")
            .and_then(Value::as_str)
            .unwrap_or("");
        match kind {
            "agent_message_chunk" => {
                let text = chunk_text(update);
                self.append_text(app, TextKind::Message, &text);
            }
            "agent_thought_chunk" => {
                let text = chunk_text(update);
                self.append_text(app, TextKind::Thought, &text);
            }
            "user_message_chunk" => {
                let text = chunk_text(update);
                self.append_text(app, TextKind::User, &text);
            }
            "tool_call" | "tool_call_update" => {
                let view = tool_view_from(update);
                self.upsert_tool(app, view);
            }
            "plan" => {
                let entries = update
                    .get("entries")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|e| {
                                Some(PlanEntry {
                                    content: e.get("content")?.as_str()?.to_string(),
                                    status: e
                                        .get("status")
                                        .and_then(Value::as_str)
                                        .unwrap_or("pending")
                                        .to_string(),
                                    priority: e
                                        .get("priority")
                                        .and_then(Value::as_str)
                                        .map(str::to_string),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let seq = self.next_seq();
                self.push(app, TranscriptItem::Plan(PlanItem { seq, entries }));
            }
            "available_commands_update" => {
                self.meta.available_commands = parse_commands(update);
                self.emit_meta(app);
            }
            "config_option_update" => {
                let opts = parse_config_options(update);
                if !opts.is_empty() {
                    self.meta.config_options = opts;
                    self.emit_meta(app);
                }
            }
            "current_mode_update" => {
                if let Some(m) = update.get("currentModeId").and_then(Value::as_str) {
                    set_current_value(&mut self.meta.config_options, "mode", m);
                    self.emit_meta(app);
                }
            }
            "session_info_update" => {
                if let Some(t) = update.get("title").and_then(Value::as_str) {
                    self.meta.title = Some(t.to_string());
                    self.emit_meta(app);
                }
            }
            "usage_update" => {}
            other => {
                if !other.is_empty() {
                    log::debug!("bỏ qua sessionUpdate {other}");
                }
            }
        }
    }

    pub fn apply_turn_end(
        &mut self,
        app: &tauri::AppHandle,
        stop_reason: Option<&str>,
        usage: Option<UsageInfo>,
        error: Option<&str>,
    ) {
        self.set_running(app, false);
        let seq = self.next_seq();
        self.push(
            app,
            TranscriptItem::TurnEnd(TurnEndItem {
                seq,
                stop_reason: stop_reason.map(str::to_string),
                usage,
                error: error.map(str::to_string),
            }),
        );
    }

    pub fn snapshot(&self, limit: usize, pending: Vec<PermissionRequest>) -> Snapshot {
        let start = self.items.len().saturating_sub(limit);
        Snapshot {
            meta: self.meta.clone(),
            items: self.items[start..].to_vec(),
            pending,
        }
    }
}

pub fn set_current_value(opts: &mut Vec<ConfigOption>, id: &str, value: &str) {
    if let Some(o) = opts.iter_mut().find(|o| o.id == id) {
        o.current_value = Some(value.to_string());
    } else {
        opts.push(ConfigOption {
            id: id.to_string(),
            r#type: "select".to_string(),
            category: Some(id.to_string()),
            name: Some(id.to_string()),
            current_value: Some(value.to_string()),
            options: Vec::new(),
        });
    }
}

pub fn parse_config_options(v: &Value) -> Vec<ConfigOption> {
    v.get("configOptions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|c| {
                    Some(ConfigOption {
                        id: c.get("id")?.as_str()?.to_string(),
                        r#type: c
                            .get("type")
                            .and_then(Value::as_str)
                            .unwrap_or("select")
                            .to_string(),
                        category: c
                            .get("category")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        name: c.get("name").and_then(Value::as_str).map(str::to_string),
                        current_value: c
                            .get("currentValue")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        options: c
                            .get("options")
                            .and_then(Value::as_array)
                            .map(|os| {
                                os.iter()
                                    .filter_map(|o| {
                                        Some(SelectOption {
                                            value: o.get("value")?.as_str()?.to_string(),
                                            name: o
                                                .get("name")
                                                .and_then(Value::as_str)
                                                .map(str::to_string),
                                            description: o
                                                .get("description")
                                                .and_then(Value::as_str)
                                                .map(str::to_string),
                                        })
                                    })
                                    .collect()
                            })
                            .unwrap_or_default(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub fn parse_commands(v: &Value) -> Vec<SlashCommand> {
    v.get("availableCommands")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|c| {
                    Some(SlashCommand {
                        name: c.get("name")?.as_str()?.to_string(),
                        description: c
                            .get("description")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        hint: c
                            .pointer("/input/hint")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn chunk_text(update: &Value) -> String {
    update
        .get("content")
        .and_then(|c| {
            if c.is_array() {
                c.as_array().map(|a| text_of_array(a))
            } else {
                c.get("text").and_then(Value::as_str).map(str::to_string)
            }
        })
        .unwrap_or_default()
}

fn text_of_array(arr: &[Value]) -> String {
    arr.iter()
        .filter_map(|i| {
            i.get("text")
                .and_then(Value::as_str)
                .or_else(|| i.pointer("/content/text").and_then(Value::as_str))
                .map(str::to_string)
        })
        .collect::<Vec<_>>()
        .join("")
}

pub fn tool_view_from(u: &Value) -> ToolCallView {
    let id = u
        .get("toolCallId")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let mut view = ToolCallView {
        id: id.clone(),
        title: u
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("(tool)")
            .to_string(),
        kind: u.get("kind").and_then(Value::as_str).map(str::to_string),
        status: u
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("pending")
            .to_string(),
        locations: Vec::new(),
        diffs: Vec::new(),
        output: Vec::new(),
        raw_input: None,
        raw_output: None,
        tool_name: u
            .pointer("/_meta/qoder/toolName")
            .and_then(Value::as_str)
            .map(str::to_string),
        started_at: now_ms(),
        ended_at: None,
    };
    if let Some(locs) = u.get("locations").and_then(Value::as_array) {
        view.locations = locs
            .iter()
            .filter_map(|l| l.get("path").and_then(Value::as_str).map(str::to_string))
            .collect();
    }
    if let Some(items) = u.get("content").and_then(Value::as_array) {
        for item in items {
            match item.get("type").and_then(Value::as_str) {
                Some("diff") => view.diffs.push(ToolDiff {
                    path: item
                        .get("path")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    old_text: item
                        .get("oldText")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    new_text: item
                        .get("newText")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    change: item
                        .pointer("/_meta/kind")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                }),
                Some("content") => {
                    let t = item
                        .pointer("/content/text")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if !t.is_empty() {
                        view.output.push(t.to_string());
                    }
                }
                _ => {
                    let t = item.get("text").and_then(Value::as_str).unwrap_or("");
                    if !t.is_empty() {
                        view.output.push(t.to_string());
                    }
                }
            }
        }
    }
    if let Some(ri) = u.get("rawInput") {
        if !ri.is_null() {
            view.raw_input = Some(stringify(ri));
        }
    }
    if let Some(ro) = u.get("rawOutput") {
        if !ro.is_null() {
            view.raw_output = Some(stringify(ro));
        }
    }
    if matches!(view.status.as_str(), "completed" | "failed") {
        view.ended_at = Some(now_ms());
    }
    view
}

fn stringify(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    }
}

pub fn parse_usage(v: &Value) -> Option<UsageInfo> {
    let u = v.get("usage")?;
    let g = |k: &str| u.get(k).and_then(Value::as_u64);
    let info = UsageInfo {
        input_tokens: g("inputTokens"),
        output_tokens: g("outputTokens"),
        total_tokens: g("totalTokens"),
        credits: v
            .pointer("/_meta/quota/total_credits")
            .and_then(Value::as_f64),
    };
    if info.input_tokens.is_none() && info.output_tokens.is_none() && info.credits.is_none() {
        None
    } else {
        Some(info)
    }
}

pub fn permission_options(v: &Value) -> Vec<PermissionOption> {
    v.get("options")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|o| {
                    Some(PermissionOption {
                        option_id: o.get("optionId")?.as_str()?.to_string(),
                        name: o
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("?")
                            .to_string(),
                        kind: o
                            .get("kind")
                            .and_then(Value::as_str)
                            .unwrap_or("allow_once")
                            .to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}
