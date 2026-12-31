//! Event names shared with the webview. Keep in sync with `EventPayloads` in `src/types.ts`.

pub const CONN_STATUS: &str = "conn/status";
pub const TRANSCRIPT_APPEND: &str = "transcript/append";
pub const TRANSCRIPT_CHUNK: &str = "transcript/chunk";
pub const TRANSCRIPT_TOOL: &str = "transcript/tool";
pub const SESSION_META: &str = "session/meta";
pub const PERMISSION_REQUEST: &str = "permission/request";
pub const PERMISSION_RESOLVED: &str = "permission/resolved";
pub const CLOUD_SESSIONS: &str = "cloud/sessions";
pub const CLOUD_EVENT: &str = "cloud/event";
pub const UPDATE_STATUS: &str = "update/status";
