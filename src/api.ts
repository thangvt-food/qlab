// Typed bridge to the Rust core. Nothing here renders or stores state:
// `cmd` is the command surface, `subscribeEvents` is the single listener registry.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  AppInfo,
  CloudSession,
  ConnStatus,
  EventPayloads,
  HostCfg,
  PatStatus,
  SessionMeta,
  SessionRow,
  Snapshot,
  UpdateCheck,
} from "./types";

/**
 * Persisted UI layout. NOTE: not declared in types.ts (see report) — the Rust side
 * should treat this as an opaque JSON blob it stores verbatim.
 */
export interface Layout {
  openTabs: LayoutTab[];
  activeTab?: string;
  sidebarWidth?: number;
}

export interface LayoutTab {
  connId: string;
  sessionId: string;
  cwd?: string;
}

export class ApiError extends Error {
  readonly command: string;
  constructor(command: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.command = command;
  }
}

export type Stop = () => void;

/** True only inside a Tauri webview; we never throw at import time. */
export function inTauri(): boolean {
  return (
    typeof window !== "undefined" &&
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ != null
  );
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return "Lỗi không xác định";
  }
}

/** console.error chưa đủ để lần ra lỗi sau này — ghi hẳn xuống `qlab.log`. */
export function reportError(msg: string): void {
  console.error(msg);
  call<void>("webview_error", { msg }).catch(() => {});
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!inTauri()) {
    throw new ApiError(command, "qlab chỉ chạy trong cửa sổ ứng dụng Tauri");
  }
  try {
    return await invoke<T>(command, args);
  } catch (e) {
    // Unknown command / bad args must never crash the webview.
    throw new ApiError(command, `${command}: ${errorMessage(e)}`);
  }
}

/** Optional arg keys are omitted rather than sent as undefined/null. */
function withArgs(base: Record<string, unknown>, extra?: Record<string, unknown>): Record<string, unknown> {
  if (!extra) return base;
  const out: Record<string, unknown> = { ...base };
  for (const k of Object.keys(extra)) {
    const v = extra[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export const cmd = {
  appInfo: () => call<AppInfo>("app_info"),
  debugEnabled: () => call<boolean>("debug_enabled"),

  hostsList: () => call<HostCfg[]>("hosts_list"),
  hostsUpsert: (host: HostCfg) => call<void>("hosts_upsert", { host }),
  hostsDelete: (id: string) => call<void>("hosts_delete", { id }),

  connConnect: (hostId: string) => call<ConnStatus>("conn_connect", { hostId }),
  connDisconnect: (connId: string) => call<void>("conn_disconnect", { connId }),
  connListStatus: () => call<ConnStatus[]>("conn_list_status"),

  fsCandidates: (connId: string, path: string) =>
    call<string[]>("fs_candidates", { connId, path }),

  sessionsList: (connId: string, cwd?: string) =>
    call<SessionRow[]>("sessions_list", withArgs({ connId }, { cwd })),
  sessionNew: (connId: string, cwd: string) => call<SessionMeta>("session_new", { connId, cwd }),
  sessionOpen: (connId: string, sessionId: string, cwd: string) =>
    call<SessionMeta>("session_open", { connId, sessionId, cwd }),
  sessionClose: (connId: string, sessionId: string) =>
    call<void>("session_close", { connId, sessionId }),
  sessionDelete: (connId: string, sessionId: string) =>
    call<void>("session_delete", { connId, sessionId }),
  sessionSnapshot: (connId: string, sessionId: string, limit?: number) =>
    call<Snapshot>("session_snapshot", withArgs({ connId, sessionId }, { limit })),
  sessionPrompt: (connId: string, sessionId: string, text: string) =>
    call<void>("session_prompt", { connId, sessionId, text }),
  sessionCancel: (connId: string, sessionId: string) =>
    call<void>("session_cancel", { connId, sessionId }),
  sessionSetOption: (connId: string, sessionId: string, configId: string, value: string) =>
    call<void>("session_set_option", { connId, sessionId, configId, value }),

  permissionRespond: (connId: string, requestId: number, optionId: string | null) =>
    call<void>("permission_respond", { connId, requestId, optionId }),

  patStatus: () => call<PatStatus>("pat_status"),
  patSet: (token: string) => call<void>("pat_set", { token }),
  patClear: () => call<void>("pat_clear"),

  cloudRefresh: () => call<void>("cloud_refresh"),
  cloudSessions: () => call<CloudSession[]>("cloud_sessions"),
  cloudPrompt: (sessionId: string, text: string) => call<void>("cloud_prompt", { sessionId, text }),
  cloudConfirm: (sessionId: string, toolUseId: string, allow: boolean, message?: string) =>
    call<void>("cloud_confirm", withArgs({ sessionId, toolUseId, allow }, { message })),

  updateCheck: () => call<UpdateCheck>("update_check"),
  updateInstall: () => call<void>("update_install"),

  layoutGet: () => call<Layout>("layout_get"),
  layoutSet: (layout: Layout) => call<void>("layout_set", { layout }),
};

export type Handlers = { [K in keyof EventPayloads]: (payload: EventPayloads[K]) => void };

/** One explicit registration per event keeps payload inference trivial + safe. */
async function one<K extends keyof EventPayloads>(h: Handlers, name: K, stops: Stop[]): Promise<void> {
  const fn = await listen<EventPayloads[K]>(name, (ev) => {
    h[name](ev.payload);
  });
  stops.push(fn);
}

/** Subscribe once to every contract event; the returned stop detaches all of them. */
export async function subscribeEvents(h: Handlers): Promise<Stop> {
  const stops: Stop[] = [];
  await one(h, "conn/status", stops);
  await one(h, "transcript/append", stops);
  await one(h, "transcript/chunk", stops);
  await one(h, "transcript/tool", stops);
  await one(h, "session/meta", stops);
  await one(h, "permission/request", stops);
  await one(h, "permission/resolved", stops);
  await one(h, "cloud/sessions", stops);
  await one(h, "cloud/event", stops);
  await one(h, "update/status", stops);
  return () => {
    for (const s of stops) s();
    stops.length = 0;
  };
}
