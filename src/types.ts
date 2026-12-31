// Single source of truth for the Rust <-> webview contract.
// Rust owns all projection: the webview only appends/upserts items it is handed,
// and `session_snapshot` returns exactly the same item shapes.

export type ConnKind = "local" | "ssh" | "cloud";

export type ConnState =
  | "idle"
  | "connecting"
  | "ready"
  | "reconnecting"
  | "error"
  | "closed";

export interface HostCfg {
  id: string;
  label: string;
  kind: ConnKind;
  /** ssh alias from ~/.ssh/config; ignored for local/cloud */
  alias?: string;
  /** default working directory offered when creating a session */
  cwdDefault?: string;
  enabled: boolean;
}

export interface ConnStatus {
  connId: string;
  hostId: string;
  state: ConnState;
  error?: string | null;
}

export interface SessionRow {
  connId: string;
  sessionId: string;
  title?: string;
  cwd?: string;
  updatedAt?: string;
  /** ledger vừa được ghi mà qlab không chạy turn nào → phiên đang chạy chỗ khác. */
  live?: boolean;
}

export interface SelectOption {
  value: string;
  name?: string;
  description?: string;
}

export interface ConfigOption {
  id: string;
  type: string;
  category?: string;
  name?: string;
  currentValue?: string;
  options: SelectOption[];
}

export interface SessionMeta {
  connId: string;
  sessionId: string;
  cwd: string;
  /** ACP configOptions as reported by the server — never hardcoded in the UI */
  configOptions: ConfigOption[];
  availableCommands: SlashCommand[];
  running: boolean;
  title?: string;
}

export interface SlashCommand {
  name: string;
  description?: string;
  hint?: string;
}

export interface ToolDiff {
  path: string;
  oldText: string | null;
  newText: string;
  change?: "add" | "delete" | "modify";
}

export interface ToolCallView {
  id: string;
  title: string;
  kind?: string;
  status: "pending" | "in_progress" | "completed" | "failed";
  locations: string[];
  diffs: ToolDiff[];
  /** console/text output blocks collected from content + rawOutput */
  output: string[];
  rawInput?: string;
  rawOutput?: string;
  toolName?: string;
  startedAt: number;
  endedAt?: number;
}

export interface PlanEntry {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: string;
}

export interface UsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  credits?: number;
}

export type TranscriptItem =
  | { seq: number; kind: "user"; text: string }
  | { seq: number; kind: "thought"; text: string; open: boolean }
  | { seq: number; kind: "message"; text: string; open: boolean }
  | { seq: number; kind: "tool"; tool: ToolCallView }
  | { seq: number; kind: "plan"; entries: PlanEntry[] }
  | { seq: number; kind: "system"; text: string; level?: "info" | "warn" | "error" }
  | { seq: number; kind: "turn_end"; stopReason?: string; usage?: UsageInfo; error?: string };

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface PermissionRequest {
  connId: string;
  requestId: number;
  sessionId: string;
  toolCall: ToolCallView;
  options: PermissionOption[];
  /** epoch ms; the Rust side auto-cancels past this */
  expiresAt: number;
}

export interface PermissionResolved {
  connId: string;
  requestId: number;
  reason: "selected" | "expired" | "closed";
  optionId?: string;
}

export interface Snapshot {
  meta: SessionMeta;
  items: TranscriptItem[];
  pending: PermissionRequest[];
}

export interface CloudSession {
  id: string;
  status?: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  agentId?: string;
  environmentId?: string;
}

export interface PatStatus {
  set: boolean;
  /** masked, e.g. pt-…7f3a */
  masked?: string;
  storage: "keyring" | "file" | "env" | "none";
}

export interface UpdateCheck {
  currentVersion: string;
  available: boolean;
  version?: string;
  notes?: string;
  /** published date, ISO */
  date?: string;
}

export interface AppInfo {
  version: string;
  appVersion: string;
  configDir: string;
  dataDir: string;
  logDir: string;
  qoderDetected: boolean;
}

/** Event names emitted by Rust; keep in sync with src-tauri/src/events.rs */
export interface EventPayloads {
  "conn/status": ConnStatus;
  "transcript/append": { connId: string; sessionId: string; item: TranscriptItem };
  "transcript/chunk": { connId: string; sessionId: string; seq: number; text: string };
  "transcript/tool": { connId: string; sessionId: string; tool: ToolCallView };
  "session/meta": SessionMeta;
  "permission/request": PermissionRequest;
  "permission/resolved": PermissionResolved;
  "cloud/sessions": { sessions: CloudSession[] };
  "cloud/event": { sessionId: string; type: string; payload: unknown };
  "update/status": { state: "checking" | "ready" | "installing" | "error"; message?: string };
}
