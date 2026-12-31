// Single external store (useSyncExternalStore). Rust owns projection; we only
// append, upsert and buffer. Two notification channels:
//   global -> structural changes (hosts, conns, rows, tabs, approvals, toasts)
//   key    -> text content of one session (chunks, tool upserts)
// so a typing stream in one pane never re-renders the sidebar.
import {
  cmd,
  errorMessage,
  inTauri,
  subscribeEvents,
  type Handlers,
  type Layout,
  type LayoutTab,
} from "./api";
import type {
  AppInfo,
  CloudSession,
  ConfigOption,
  ConnState,
  ConnStatus,
  HostCfg,
  PatStatus,
  PermissionOption,
  PermissionRequest,
  PermissionResolved,
  SessionMeta,
  SessionRow,
  Snapshot,
  TranscriptItem,
  ToolCallView,
  UpdateCheck,
} from "./types";

/** Frontend-local pseudo conn id for Qoder cloud sessions (no ACP conn exists). */
export const CLOUD_CONN = "cloud";
const CLOUD_ALLOW = "__allow";
const CLOUD_DENY = "__deny";

export function keyOf(connId: string, sessionId: string): string {
  return `${connId}/${sessionId}`;
}

export function parseKey(key: string): { connId: string; sessionId: string } {
  const i = key.indexOf("/");
  return i < 0 ? { connId: key, sessionId: "" } : { connId: key.slice(0, i), sessionId: key.slice(i + 1) };
}

export function relTime(iso?: string): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 45) return "vừa xong";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} phút trước`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} giờ trước`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} ngày trước`;
  return new Date(t).toLocaleDateString("vi-VN");
}

export function shortId(id: string, n = 8): string {
  return id.length <= n ? id : id.slice(0, n);
}

/**
 * Nhãn do CLI đặt thì vô dụng với phiên tạo qua ACP: index title không cập nhật nên
 * "Empty conversation" dính trên cả tab lẫn sidebar, còn text CLI chèn thì mở đầu
 * bằng `<` (`<local-command-caveat>`). Xem qua những cái đó mới tới nhãn thật.
 */
export function usableTitle(title?: string): string | undefined {
  const t = title?.trim();
  if (!t || t === "Empty conversation" || t.startsWith("<")) return undefined;
  return t;
}

export function isAllow(o: PermissionOption): boolean {
  return o.kind.startsWith("allow");
}

export function isReject(o: PermissionOption): boolean {
  return o.kind.startsWith("reject");
}

export interface Toast {
  id: number;
  text: string;
  level: "info" | "warn" | "error";
  at: number;
}

export interface SessionView {
  meta: SessionMeta | null;
  items: TranscriptItem[];
  /** seq -> index in items, rebuilt whenever items is replaced */
  seqAt: Map<number, number>;
  pending: PermissionRequest[];
  /** requestId -> cloud toolUseId, only for synthetic cloud approvals */
  toolUseOf: Map<number, string>;
  draft: string;
  snapshotLimit: number;
  loaded: boolean;
  loading: boolean;
  /** session_open/session_new succeeded: the CLI side of this session is live */
  resumed: boolean;
  turnActive: boolean;
  /**
   * epoch ms lần cuối chính qlab làm động ledger (turn kết thúc, `session/load` xong).
   * Ledger còn "tươi" một lúc sau đó nên phải trừ, nếu không mỗi lần bật app là mấy
   * tab restore mọc dấu "chạy ở nơi khác" — `session/load` tự nó đã chạm tệp.
   */
  ownTouchAt: number;
  error: string | null;
  seqSeed: number;
  lastCloudType: string | null;
}

export interface PickerTarget {
  hostId: string;
  connId: string;
  purpose: "new" | "default";
}

interface State {
  ready: boolean;
  app: AppInfo | null;
  hosts: HostCfg[];
  conns: ConnStatus[];
  rows: Map<string, SessionRow[]>;
  views: Map<string, SessionView>;
  cloud: CloudSession[];
  pat: PatStatus | null;
  update: UpdateCheck | null;
  updateState: string | null;
  layout: Layout;
  toasts: Toast[];
  picker: PickerTarget | null;
  settingsOpen: boolean;
}

function newView(): SessionView {
  return {
    meta: null,
    items: [],
    seqAt: new Map(),
    pending: [],
    toolUseOf: new Map(),
    draft: "",
    snapshotLimit: 200,
    loaded: false,
    loading: false,
    resumed: false,
    turnActive: false,
    ownTouchAt: 0,
    error: null,
    seqSeed: 1_000_000,
    lastCloudType: null,
  };
}

function normalizeTool(t: ToolCallView): ToolCallView {
  return {
    ...t,
    status: t.status ?? "pending",
    locations: Array.isArray(t.locations) ? t.locations : [],
    diffs: Array.isArray(t.diffs) ? t.diffs : [],
    output: Array.isArray(t.output) ? t.output : [],
    startedAt: typeof t.startedAt === "number" ? t.startedAt : Date.now(),
  };
}

const DEFAULT_SIDEBAR = 268;
/** Số tab nhớ lại giữa các lần mở app; nhiều hơn là CLI phải load lại cả chục transcript. */
const MAX_RESTORED_TABS = 5;
/** Phiên mở ở terminal khác không phát tín hiệu gì cho qlab nên phải tự hỏi lại. */
const SESSION_POLL_MS = 20000;
/** Cửa sổ ẩn thì chậm lại chứ không ngừng: qlab là màn hình theo dõi chạy nền. */
const HIDDEN_POLL_MS = 60000;
/** Ngưỡng `is_fresh` bên Rust; turn của mình vừa xong thì ledger cũng còn "tươi". */
const OWN_TURN_MS = 90_000;

class Store {
  private s: State = {
    ready: false,
    app: null,
    hosts: [],
    conns: [],
    rows: new Map(),
    views: new Map(),
    cloud: [],
    pat: null,
    update: null,
    updateState: null,
    layout: { openTabs: [], activeTab: undefined, sidebarWidth: DEFAULT_SIDEBAR },
    toasts: [],
    picker: null,
    settingsOpen: false,
  };

  private globalListeners = new Set<() => void>();
  private keyListeners = new Map<string, Set<() => void>>();
  private gv = 0;
  private kv = new Map<string, number>();

  private chunkBuf = new Map<string, Map<number, string[]>>();
  private toolBuf = new Map<string, Map<string, ToolCallView>>();
  private dirtyKeys = new Set<string>();
  private flushTimer: number | null = null;
  private rafId: number | null = null;
  private layoutTimer: number | null = null;
  private toastSeq = 1;
  private cloudReqSeq = -1;
  private pendingIndex = new Map<string, string>();
  private stopEvents: (() => void) | null = null;
  private booted = false;
  /**
   * Đang resume mấy tab của lần chạy trước. Fail ở đây là chuyện thường (host chưa
   * lên, phiên Xoá mất rồi) — tuyệt đối không toast kèm app mở lên toàn lỗi.
   */
  private restoring = false;
  private scanning = false;
  private tick: number | null = null;
  private scan: number | null = null;
  private onVisibility: (() => void) | null = null;

  // ---------------------------------------------------------------- subscribe

  subscribe = (l: () => void): (() => void) => {
    this.globalListeners.add(l);
    return () => {
      this.globalListeners.delete(l);
    };
  };

  getVersion = (): number => this.gv;

  subscribeKey = (key: string, l: () => void): (() => void) => {
    let set = this.keyListeners.get(key);
    if (!set) {
      set = new Set();
      this.keyListeners.set(key, set);
    }
    const bag = set;
    bag.add(l);
    return () => {
      bag.delete(l);
    };
  };

  keyVersion = (key: string): number => this.kv.get(key) ?? 0;

  private bump() {
    this.gv += 1;
    for (const l of Array.from(this.globalListeners)) l();
  }

  private bumpKey(key: string) {
    this.kv.set(key, (this.kv.get(key) ?? 0) + 1);
    const set = this.keyListeners.get(key);
    if (set) for (const l of Array.from(set)) l();
  }

  // ------------------------------------------------------------------ getters

  get ready(): boolean {
    return this.s.ready;
  }

  appInfo(): AppInfo | null {
    return this.s.app;
  }

  hosts(): HostCfg[] {
    return this.s.hosts;
  }

  cloudList(): CloudSession[] {
    return this.s.cloud;
  }

  pat(): PatStatus | null {
    return this.s.pat;
  }

  updateInfo(): UpdateCheck | null {
    return this.s.update;
  }

  updatePhase(): string | null {
    return this.s.updateState;
  }

  toasts(): Toast[] {
    return this.s.toasts;
  }

  picker(): PickerTarget | null {
    return this.s.picker;
  }

  settingsOpen(): boolean {
    return this.s.settingsOpen;
  }

  tabs(): Layout["openTabs"] {
    return this.s.layout.openTabs;
  }

  activeKey(): string | null {
    return this.s.layout.activeTab ?? null;
  }

  /** Bản tóm tắt cho cầu nối debug (`QLAB_DEBUG=1`): đủ để biết UI đang ở đâu. */
  debugState(): Record<string, unknown> {
    return {
      ready: this.s.ready,
      activeKey: this.activeKey(),
      tabs: this.s.layout.openTabs,
      conns: this.s.conns.map((c) => ({ id: c.connId, state: c.state, error: c.error ?? null })),
      sessions: [...this.s.views.entries()].map(([key, v]) => ({
        key,
        loaded: v.loaded,
        loading: v.loading,
        resumed: v.resumed,
        turnActive: v.turnActive,
        items: v.items.length,
        pending: v.pending.map((p) => ({
          id: p.requestId,
          tool: p.toolCall.id,
          title: p.toolCall.title.slice(0, 80),
          options: p.options.map((o) => `${o.optionId}:${o.kind}`),
        })),
        config: (v.meta?.configOptions ?? []).map(
          (o) => `${o.id}=${o.currentValue ?? "?"}/${o.options.length}`,
        ),
        error: v.error,
      })),
      rows: [...this.s.rows.entries()].map(([k, r]) => `${k}:${r.length}`),
      cloud: this.s.cloud.length,
      pat: this.s.pat ? { set: this.s.pat.set, storage: this.s.pat.storage } : null,
      update: this.s.update ? { available: this.s.update.available, version: this.s.update.version } : null,
      updateState: this.s.updateState,
      settingsOpen: this.s.settingsOpen,
      toasts: this.s.toasts.map((t) => t.text),
    };
  }

  sidebarWidth(): number {
    return this.s.layout.sidebarWidth ?? DEFAULT_SIDEBAR;
  }

  rowsFor(connId: string): SessionRow[] {
    return this.s.rows.get(connId) ?? [];
  }

  connFor(hostId: string): ConnStatus | null {
    let found: ConnStatus | null = null;
    for (const c of this.s.conns) if (c.hostId === hostId) found = c;
    return found;
  }

  statusOf(connId: string): ConnStatus | null {
    for (const c of this.s.conns) if (c.connId === connId) return c;
    return null;
  }

  hostState(hostId: string): ConnState {
    if (hostId === CLOUD_CONN) return this.s.cloud.length > 0 ? "ready" : "idle";
    const c = this.connFor(hostId);
    return c ? c.state : "idle";
  }

  /** The connId commands should use for a host, when one exists. */
  hostConnId(hostId: string): string | null {
    if (hostId === CLOUD_CONN) return CLOUD_CONN;
    const c = this.connFor(hostId);
    return c ? c.connId : null;
  }

  hostOf(hostId: string): HostCfg | undefined {
    return this.s.hosts.find((h) => h.id === hostId);
  }

  hostOfConn(connId: string): HostCfg | undefined {
    const c = this.statusOf(connId);
    return c ? this.hostOf(c.hostId) : this.hostOf(connId);
  }

  titleOf(key: string): string {
    const view = this.s.views.get(key);
    const meta = usableTitle(view?.meta?.title);
    if (meta) return meta;
    const { connId, sessionId } = parseKey(key);
    const row = this.rowsFor(connId).find((r) => r.sessionId === sessionId);
    const listed = usableTitle(row?.title);
    if (listed) return listed;
    const head = view?.items.find((i) => i.kind === "user");
    if (head?.kind === "user") {
      const said = head.text.trim();
      if (said) return said.slice(0, 48);
    }
    return shortId(sessionId);
  }

  /**
   * Ledger được ghi lúc qlab không đụng vào phiên nào → có chỗ khác đang làm việc trên
   * phiên đó. Phải trừ cửa sổ bằng đúng ngưỡng `is_fresh` bên Rust kể từ lần qlab tự
   * chạm ledger: turn vừa xong lẫn `session/load` lúc restore tab đều để lại tệp "tươi".
   */
  foreignLive(key: string): boolean {
    const { connId, sessionId } = parseKey(key);
    const row = this.rowsFor(connId).find((r) => r.sessionId === sessionId);
    if (!row?.live) return false;
    const v = this.s.views.get(key);
    if (v?.turnActive) return false;
    return Date.now() - (v?.ownTouchAt ?? 0) > OWN_TURN_MS;
  }

  cwdOf(key: string): string {
    const { connId, sessionId } = parseKey(key);
    const view = this.s.views.get(key);
    if (view?.meta?.cwd) return view.meta.cwd;
    const row = this.rowsFor(connId).find((r) => r.sessionId === sessionId);
    return row?.cwd ?? "";
  }

  view(key: string): SessionView | undefined {
    return this.s.views.get(key);
  }

  private ensure(key: string): SessionView {
    let v = this.s.views.get(key);
    if (!v) {
      v = newView();
      this.s.views.set(key, v);
    }
    return v;
  }

  pendingOf(key: string): PermissionRequest[] {
    return this.s.views.get(key)?.pending ?? [];
  }

  waitingKeys(): string[] {
    const out: string[] = [];
    for (const [key, v] of this.s.views) if (v.pending.length > 0) out.push(key);
    out.sort((a, b) => this.expiryOf(a) - this.expiryOf(b));
    return out;
  }

  private expiryOf(key: string): number {
    return this.pendingOf(key)[0]?.expiresAt ?? Number.MAX_SAFE_INTEGER;
  }

  waitingCount(): number {
    let n = 0;
    for (const v of this.s.views.values()) n += v.pending.length;
    return n;
  }

  runningCount(): number {
    let n = 0;
    for (const v of this.s.views.values()) if (v.turnActive) n += 1;
    return n;
  }

  readyCount(): number {
    let n = 0;
    for (const c of this.s.conns) if (c.state === "ready") n += 1;
    return n;
  }

  /** Next session (round-robin from the active one) that is waiting for input. */
  nextWaiting(): string | null {
    const keys = this.waitingKeys();
    if (keys.length === 0) return null;
    const active = this.activeKey();
    const idx = active ? keys.indexOf(active) : -1;
    return keys[(idx + 1) % keys.length] ?? keys[0] ?? null;
  }

  optionsFor(key: string, configId: string): ConfigOption | undefined {
    const list = this.s.views.get(key)?.meta?.configOptions ?? [];
    return list.find((o) => o.id === configId);
  }

  configOptions(key: string): ConfigOption[] {
    return this.s.views.get(key)?.meta?.configOptions ?? [];
  }

  slashCommands(key: string): string[] {
    return (this.s.views.get(key)?.meta?.availableCommands ?? []).map((c) => c.name);
  }

  // -------------------------------------------------------------------- toast

  toast(text: string, level: Toast["level"] = "info") {
    const t: Toast = { id: this.toastSeq++, text, level, at: Date.now() };
    this.s.toasts = [...this.s.toasts, t].slice(-4);
    this.bump();
    window.setTimeout(() => this.dismissToast(t.id), level === "error" ? 9000 : 4200);
  }

  dismissToast(id: number) {
    const next = this.s.toasts.filter((t) => t.id !== id);
    if (next.length !== this.s.toasts.length) {
      this.s.toasts = next;
      this.bump();
    }
  }

  private fail(where: string, e: unknown) {
    const msg = errorMessage(e);
    // Tab restore thất bại thì cứ để trắng — người dùng bấm vào sẽ tải lại.
    if (this.restoring) return;
    this.toast(msg, "error");
    const key = this.activeKey();
    if (key) {
      this.pushItem(key, { seq: this.localSeq(key), kind: "system", text: `${where}: ${msg}`, level: "error" });
      this.bumpKey(key);
    }
  }

  private localSeq(key: string): number {
    const v = this.ensure(key);
    v.seqSeed += 1;
    return v.seqSeed;
  }

  /** Value-returning call wrapper: failure -> toast + null, never a throw. */
  private async guard<T>(where: string, run: () => Promise<T>): Promise<T | null> {
    try {
      return await run();
    } catch (e) {
      this.fail(where, e);
      return null;
    }
  }

  /** Same, but reports success so callers can roll back an optimistic edit. */
  private async attempt(where: string, run: () => Promise<unknown>): Promise<boolean> {
    try {
      await run();
      return true;
    } catch (e) {
      this.fail(where, e);
      return false;
    }
  }

  // -------------------------------------------------------------------- items

  private replaceItems(v: SessionView, items: TranscriptItem[]) {
    v.items = items;
    v.seqAt = new Map();
    for (let i = 0; i < items.length; i++) v.seqAt.set(items[i].seq, i);
  }

  private closeOpen(v: SessionView) {
    let changed = false;
    const items = v.items.map((it) => {
      if ((it.kind === "thought" || it.kind === "message") && it.open) {
        changed = true;
        return { ...it, open: false };
      }
      return it;
    });
    if (changed) this.replaceItems(v, items);
  }

  private pushItem(key: string, item: TranscriptItem) {
    const v = this.ensure(key);
    if (item.kind === "tool") {
      this.upsertToolById(key, item.tool, item.seq);
      return;
    }
    this.closeOpen(v);
    if (item.kind === "plan") {
      const last = v.items[v.items.length - 1];
      if (last && last.kind === "plan") {
        // A plan is a live document: revise in place instead of stacking checklists.
        const items = v.items.slice();
        items[items.length - 1] = item;
        this.replaceItems(v, items);
        this.bumpKey(key);
        return;
      }
    }
    this.replaceItems(v, [...v.items, item]);
    if (item.kind === "turn_end" && v.turnActive) {
      v.turnActive = false;
      v.ownTouchAt = Date.now();
      this.bump();
    }
    this.bumpKey(key);
  }

  private upsertToolById(key: string, raw: ToolCallView, seq?: number) {
    const v = this.ensure(key);
    const tool = normalizeTool(raw);
    const at = v.items.findIndex((it) => it.kind === "tool" && it.tool.id === tool.id);
    if (at < 0) {
      this.closeOpen(v);
      this.replaceItems(v, [...v.items, { seq: seq ?? this.localSeq(key), kind: "tool", tool }]);
    } else {
      const prev = v.items[at];
      const items = v.items.slice();
      items[at] = { seq: prev ? prev.seq : 0, kind: "tool", tool };
      this.replaceItems(v, items);
    }
    this.bumpKey(key);
  }

  // ------------------------------------------------------------------- batcher

  private scheduleFlush() {
    if (this.flushTimer !== null || this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      // rAF is throttled in a hidden window; the timer guarantees progress.
      this.flushTimer = window.setTimeout(() => {
        this.flushTimer = null;
        this.flush();
      }, 100);
    });
  }

  private flush() {
    const chunks = this.chunkBuf;
    const tools = this.toolBuf;
    const dirty = this.dirtyKeys;
    this.chunkBuf = new Map();
    this.toolBuf = new Map();
    this.dirtyKeys = new Set();

    for (const key of Array.from(dirty)) {
      const v = this.s.views.get(key);
      if (!v) continue;

      const bySeq = chunks.get(key);
      if (bySeq) {
        let items: TranscriptItem[] | null = null;
        for (const [seq, parts] of bySeq) {
          const at = v.seqAt.get(seq);
          if (at === undefined) continue;
          const it = v.items[at];
          if (!it) continue;
          const text = parts.join("");
          let next: TranscriptItem | null = null;
          if (it.kind === "thought" || it.kind === "message" || it.kind === "user" || it.kind === "system") {
            next = { ...it, text: it.text + text };
          }
          if (!next) continue;
          if (!items) items = v.items.slice();
          items[at] = next;
        }
        if (items) this.replaceItems(v, items);
      }

      const byId = tools.get(key);
      if (byId) for (const tool of byId.values()) this.upsertToolById(key, tool);

      this.bumpKey(key);
    }
  }

  private bufferChunk(key: string, seq: number, text: string) {
    let bySeq = this.chunkBuf.get(key);
    if (!bySeq) {
      bySeq = new Map();
      this.chunkBuf.set(key, bySeq);
    }
    const parts = bySeq.get(seq);
    if (parts) parts.push(text);
    else bySeq.set(seq, [text]);
    this.dirtyKeys.add(key);
    this.scheduleFlush();
  }

  private bufferTool(key: string, tool: ToolCallView) {
    let byId = this.toolBuf.get(key);
    if (!byId) {
      byId = new Map();
      this.toolBuf.set(key, byId);
    }
    byId.set(tool.id, tool);
    this.dirtyKeys.add(key);
    this.scheduleFlush();
  }

  // -------------------------------------------------------------------- start

  async start(): Promise<void> {
    if (!inTauri()) {
      this.bump();
      return;
    }
    if (this.booted) {
      // StrictMode remount: listeners were detached by stop(), re-attach them.
      await this.ensureEvents();
      return;
    }
    this.booted = true;
    try {
      const [app, hosts, conns, layout] = await Promise.all([
        cmd.appInfo(),
        cmd.hostsList(),
        cmd.connListStatus(),
        cmd.layoutGet().catch(
          (): Layout => ({ openTabs: [], sidebarWidth: DEFAULT_SIDEBAR }),
        ),
      ]);
      this.s.app = app;
      this.s.hosts = hosts;
      this.s.conns = conns;
      this.s.layout = {
        openTabs: Array.isArray(layout.openTabs) ? layout.openTabs : [],
        activeTab: layout.activeTab,
        sidebarWidth: typeof layout.sidebarWidth === "number" ? layout.sidebarWidth : DEFAULT_SIDEBAR,
      };
      this.s.ready = true;
      this.bump();

      await this.ensureEvents();

      void this.guard("pat_status", () => cmd.patStatus().then((p) => this.applyPat(p)));
      void this.guard("cloud_sessions", () => cmd.cloudSessions().then((c) => this.setCloud(c)));
      await this.loadSessionsForConnected();
      this.restoreTabs();

      const local = hosts.find((h) => h.kind === "local" && h.enabled);
      if (local && !this.connFor(local.id)) void this.connect(local.id);
    } catch (e) {
      this.fail("khởi động", e);
    }
    if (this.tick === null) this.tick = window.setInterval(() => this.bump(), 30000);
    // `boot()` chạy lại khi reconnect nên phải guards kẻo chồng timer.
    if (this.scan === null) this.scheduleScan();
    if (!this.onVisibility) {
      this.onVisibility = () => {
        // Cửa sổ hiện lại thì quét ngay, khỏi chờ nốt nhịp 60 s khi người dùng quay về.
        if (!document.hidden) void this.rescan();
      };
      document.addEventListener("visibilitychange", this.onVisibility);
    }
  }

  /**
   * App chạy nền chính là lúc cần biết phiên mới, nên cửa sổ ẩn chỉ giãn nhịp chứ không
   * dừng — ẩn cửa sổ rồi mở qodercli ở terminal là trường hợp người dùng phàn nàn nhất.
   */
  private scheduleScan() {
    const ms = document.hidden ? HIDDEN_POLL_MS : SESSION_POLL_MS;
    this.scan = window.setTimeout(() => {
      void this.rescan().finally(() => this.scheduleScan());
    }, ms);
  }

  private async ensureEvents() {
    if (this.stopEvents) return;
    this.stopEvents = await subscribeEvents(this.handlers());
  }

  /** Detach every Tauri listener + timer (call on unmount). */
  stop() {
    if (this.stopEvents) {
      this.stopEvents();
      this.stopEvents = null;
    }
    if (this.tick !== null) {
      window.clearInterval(this.tick);
      this.tick = null;
    }
    if (this.scan !== null) {
      window.clearTimeout(this.scan);
      this.scan = null;
    }
    if (this.onVisibility) {
      document.removeEventListener("visibilitychange", this.onVisibility);
      this.onVisibility = null;
    }
    if (this.flushTimer !== null) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.layoutTimer !== null) {
      window.clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
  }

  private async loadSessionsForConnected() {
    const ready = this.s.conns.filter((c) => c.state === "ready");
    for (const c of ready) await this.refreshSessions(c.connId);
  }

  /**
   * qodercli mở ở terminal khác chẳng báo gì cho qlab nên danh sách phải tự đi hỏi
   * lại; thiếu bước này là phiên mới ở nơi khác không bao giờ xuất hiện. Cloud đã có
   * SSE riêng nên không nổ API định kỳ, và lỗi thì im lặng giữ danh sách đang hiển
   * thị — CLI đang quay turn có thể chưa trả lời ngay, báo lỗi là toast mọc đều.
   */
  private async rescan() {
    if (this.restoring || this.scanning) return;
    this.scanning = true;
    try {
      for (const c of this.s.conns.filter((k) => k.state === "ready" && k.connId !== CLOUD_CONN)) {
        try {
          const rows = await cmd.sessionsList(c.connId);
          if (rows) {
            this.s.rows.set(c.connId, rows);
            this.bump();
          }
        } catch {
          /* để lại danh sách cũ */
        }
      }
    } finally {
      this.scanning = false;
    }
  }

  private restoreTabs() {
    // `session/load` phát lại nguyên transcript, nên gọi đồng loạt chục phiên một
    // lượt là UI đứng hình — ưu tiên tab đang chọn rồi đi dần qua các tab khác.
    const active = this.s.layout.activeTab;
    const rank = (t: LayoutTab) => (keyOf(t.connId, t.sessionId) === active ? 0 : 1);
    const queue = this.s.layout.openTabs
      .filter((t) => t.connId !== CLOUD_CONN)
      .sort((a, b) => rank(a) - rank(b))
      .slice(0, MAX_RESTORED_TABS);
    void (async () => {
      this.restoring = true;
      try {
        for (const t of queue) {
          // CLI còn đang spawn thì `session/load` chỉ trả "chưa kết nối".
          if (!(await this.waitReady(t.connId))) break;
          await this.ensureLoaded(t.connId, t.sessionId, t.cwd ?? undefined);
        }
      } finally {
        this.restoring = false;
        this.bump();
      }
    })();
  }

  /** Phải `session/load` (đính phiên vào CLI) thì snapshot mới có nội dung. */
  private async ensureLoaded(connId: string, sessionId: string, cwd?: string) {
    if (!(await this.resume(keyOf(connId, sessionId), cwd))) return;
    await this.loadSnapshot(connId, sessionId);
  }

  private async waitReady(connId: string, tries = 40): Promise<boolean> {
    for (let i = 0; i < tries; i += 1) {
      if (this.connFor(connId)?.state === "ready") return true;
      await new Promise((r) => window.setTimeout(r, 250));
    }
    return false;
  }

  // ------------------------------------------------------------------ handlers

  private handlers(): Handlers {
    return {
      "conn/status": (p) => this.onConnStatus(p),
      "transcript/append": (p) => this.pushItem(keyOf(p.connId, p.sessionId), p.item),
      "transcript/chunk": (p) => this.bufferChunk(keyOf(p.connId, p.sessionId), p.seq, p.text),
      "transcript/tool": (p) => this.bufferTool(keyOf(p.connId, p.sessionId), p.tool),
      "session/meta": (p) => this.onMeta(p),
      "permission/request": (p) => this.onPermission(p),
      "permission/resolved": (p) => this.onResolved(p),
      "cloud/sessions": (p) => this.setCloud(p.sessions),
      "cloud/event": (p) => this.onCloudEvent(p),
      "update/status": (p) => {
        this.s.updateState = p.state;
        if (p.message) this.toast(p.message, p.state === "error" ? "error" : "info");
        this.bump();
      },
    };
  }

  private applyPat(pat: PatStatus) {
    this.s.pat = pat;
    this.bump();
  }

  private setCloud(list: CloudSession[]) {
    this.s.cloud = list;
    this.s.rows.set(CLOUD_CONN, cloudRows(list));
    this.bump();
  }

  private onConnStatus(p: ConnStatus) {
    const prev = this.statusOf(p.connId);
    const known = this.s.conns.some((c) => c.connId === p.connId);
    this.s.conns = known
      ? this.s.conns.map((c) => (c.connId === p.connId ? p : c))
      : [...this.s.conns, p];

    if (prev?.state === p.state) return;

    if (p.state === "error") this.toast(`Kết nối lỗi: ${p.error ?? p.connId}`, "error");
    if (p.state === "ready" && prev && prev.state !== "ready") void this.refreshSessions(p.connId);
    if (p.state === "closed" || p.state === "error") {
      const text = p.state === "error" ? `Kết nối lỗi: ${p.error ?? ""}` : "Kết nối đã đóng";
      for (const [key, v] of Array.from(this.s.views)) {
        if (parseKey(key).connId !== p.connId) continue;
        v.turnActive = false;
        v.pending = [];
        v.error = p.error ?? null;
        this.pushItem(key, {
          seq: this.localSeq(key),
          kind: "system",
          text,
          level: p.state === "error" ? "error" : "warn",
        });
      }
    }
    this.bump();
  }

  private onMeta(meta: SessionMeta) {
    const key = keyOf(meta.connId, meta.sessionId);
    const v = this.ensure(key);
    v.meta = meta;
    v.resumed = true;
    v.ownTouchAt = Date.now();
    v.turnActive = meta.running;
    v.error = null;
    v.loaded = true;
    this.bumpKey(key);
    this.bump();
  }

  private onPermission(req: PermissionRequest) {
    const key = keyOf(req.connId, req.sessionId);
    const v = this.ensure(key);
    if (v.pending.some((p) => p.requestId === req.requestId)) return;
    v.pending = [...v.pending, req];
    this.pendingIndex.set(`${req.connId}/${req.requestId}`, key);
    this.upsertToolById(key, req.toolCall);
    this.bump();
  }

  private onResolved(p: PermissionResolved) {
    const key = this.pendingIndex.get(`${p.connId}/${p.requestId}`);
    if (!key) return;
    const v = this.s.views.get(key);
    if (!v) return;
    if (!v.pending.some((x) => x.requestId === p.requestId)) return;
    v.pending = v.pending.filter((x) => x.requestId !== p.requestId);
    v.toolUseOf.delete(p.requestId);
    this.pendingIndex.delete(`${p.connId}/${p.requestId}`);
    const label =
      p.reason === "expired"
        ? "Yêu cầu duyệt đã hết hạn"
        : p.reason === "closed"
          ? "Phiên đóng — yêu cầu duyệt bị huỷ"
          : "Đã gửi trả lời yêu cầu duyệt";
    this.pushItem(key, {
      seq: this.localSeq(key),
      kind: "system",
      text: `${label}${p.optionId ? ` (${p.optionId})` : ""}`,
      level: p.reason === "selected" ? "info" : "warn",
    });
    this.bump();
  }

  private onCloudEvent(p: { sessionId: string; type: string; payload: unknown }) {
    const key = keyOf(CLOUD_CONN, p.sessionId);
    const v = this.ensure(key);
    const rec = asRecord(p.payload);
    const type = p.type.toLowerCase();
    const toolUseId = str(rec?.toolUseId) ?? str(rec?.tool_use_id);

    if (toolUseId && /confirm|approval|permission|approv|pending/.test(type)) {
      const req = this.cloudRequest(p.sessionId, toolUseId, rec);
      if (!v.pending.some((x) => x.requestId === req.requestId)) {
        v.pending = [...v.pending, req];
        v.toolUseOf.set(req.requestId, toolUseId);
        this.pendingIndex.set(`${CLOUD_CONN}/${req.requestId}`, key);
        this.upsertToolById(key, req.toolCall);
        this.bump();
      }
      return;
    }

    if (toolUseId && /resolved|answered|confirmed|cancelled|denied|expired|completed/.test(type)) {
      const drop = v.pending.filter((x) => v.toolUseOf.get(x.requestId) === toolUseId);
      if (drop.length === 0) return;
      for (const d of drop) {
        v.pending = v.pending.filter((x) => x !== d);
        v.toolUseOf.delete(d.requestId);
        this.pendingIndex.delete(`${CLOUD_CONN}/${d.requestId}`);
      }
      this.bump();
      return;
    }

    const text = str(rec?.text) ?? str(rec?.delta) ?? str(rec?.content) ?? str(rec?.message) ?? stringify(rec ?? p.payload);
    const kind: "thought" | "message" | "user" | "system" = /think|reason/.test(type)
      ? "thought"
      : /err|fail/.test(type)
        ? "system"
        : /user|prompt/.test(type)
          ? "user"
          : "message";

    const last: TranscriptItem | undefined = v.items[v.items.length - 1];
    const openPrev =
      last !== undefined && (last.kind === "thought" || last.kind === "message") && last.open;
    const mergeable = openPrev && v.lastCloudType === p.type && (kind === "thought" || kind === "message");

    if (mergeable && last && (last.kind === "thought" || last.kind === "message")) {
      const items = v.items.slice();
      items[items.length - 1] = { ...last, text: `${last.text}${text}` };
      this.replaceItems(v, items);
    } else if (kind === "user") {
      this.pushItem(key, { seq: this.localSeq(key), kind: "user", text });
    } else if (kind === "system") {
      this.pushItem(key, {
        seq: this.localSeq(key),
        kind: "system",
        text: text || p.type,
        level: /err|fail/.test(type) ? "error" : "info",
      });
    } else {
      this.pushItem(key, { seq: this.localSeq(key), kind, text, open: true });
    }
    v.lastCloudType = p.type;
    this.bumpKey(key);
  }

  private cloudRequest(sessionId: string, toolUseId: string, rec: Record<string, unknown> | null): PermissionRequest {
    const title = str(rec?.title) ?? str(rec?.name) ?? `Tool ${shortId(toolUseId, 6)}`;
    const tool = normalizeTool({
      id: `cloud-${toolUseId}`,
      title,
      kind: str(rec?.kind),
      status: "pending",
      locations: [],
      diffs: [],
      output: [],
      toolName: str(rec?.toolName) ?? str(rec?.tool),
      startedAt: Date.now(),
    });
    return {
      connId: CLOUD_CONN,
      sessionId,
      requestId: this.cloudReqSeq--,
      toolCall: tool,
      expiresAt: Date.now() + 10 * 60 * 1000,
      options: [
        { optionId: CLOUD_ALLOW, name: "Cho phép", kind: "allow_once" },
        { optionId: CLOUD_DENY, name: "Từ chối", kind: "reject_once" },
      ],
    };
  }

  // ------------------------------------------------------------------ actions

  async refreshSessions(connId: string) {
    if (connId === CLOUD_CONN) {
      await this.attempt("cloud_refresh", () => cmd.cloudRefresh());
      const list = await this.guard("cloud_sessions", () => cmd.cloudSessions());
      if (list) this.setCloud(list);
      return;
    }
    const rows = await this.guard("sessions_list", () => cmd.sessionsList(connId));
    if (rows) {
      this.s.rows.set(connId, rows);
      this.bump();
    }
  }

  async refreshAll() {
    const hosts = await this.guard("hosts_list", () => cmd.hostsList());
    if (hosts) this.s.hosts = hosts;
    const conns = await this.guard("conn_list_status", () => cmd.connListStatus());
    if (conns) this.s.conns = conns;
    this.bump();
    await this.loadSessionsForConnected();
  }

  async connect(hostId: string) {
    const st = await this.guard("conn_connect", () => cmd.connConnect(hostId));
    if (!st) return;
    const known = this.s.conns.some((c) => c.connId === st.connId);
    this.s.conns = known
      ? this.s.conns.map((c) => (c.connId === st.connId ? st : c))
      : [...this.s.conns, st];
    this.bump();
    if (st.state === "ready") await this.refreshSessions(st.connId);
  }

  async disconnect(connId: string) {
    await this.attempt("conn_disconnect", () => cmd.connDisconnect(connId));
    const conns = await this.guard("conn_list_status", () => cmd.connListStatus());
    if (conns) this.s.conns = conns;
    this.bump();
  }

  async loadSnapshot(connId: string, sessionId: string, limit?: number) {
    const key = keyOf(connId, sessionId);
    const v = this.ensure(key);
    if (connId === CLOUD_CONN) {
      v.loaded = true;
      this.bumpKey(key);
      return;
    }
    if (v.loading) return;
    v.loading = true;
    this.bumpKey(key);
    const useLimit = limit ?? (v.loaded ? Math.max(v.snapshotLimit * 3, 400) : v.snapshotLimit);
    const snap: Snapshot | null = await this.guard("session_snapshot", () =>
      cmd.sessionSnapshot(connId, sessionId, useLimit),
    );
    v.loading = false;
    if (!snap) {
      this.bumpKey(key);
      return;
    }
    v.meta = snap.meta;
    v.turnActive = snap.meta.running;
    this.replaceItems(v, Array.isArray(snap.items) ? snap.items : []);
    v.pending = Array.isArray(snap.pending) ? snap.pending : [];
    for (const p of v.pending) this.pendingIndex.set(`${p.connId}/${p.requestId}`, key);
    v.snapshotLimit = useLimit;
    v.loaded = true;
    v.error = null;
    // `session_snapshot` đính phiên vào CLI và CLI chạm tệp ledger ngay lúc đó.
    v.ownTouchAt = Date.now();
    this.bumpKey(key);
    this.bump();
  }

  async openSession(connId: string, sessionId: string, cwd?: string) {
    const key = keyOf(connId, sessionId);
    this.openTab({ connId, sessionId, cwd });
    if (connId === CLOUD_CONN) {
      this.ensure(key).loaded = true;
      return;
    }
    await this.resume(key, cwd);
    await this.loadSnapshot(connId, sessionId);
  }

  /** Make sure the CLI side of a session is attached before prompting it. */
  private async resume(key: string, cwd?: string) {
    const { connId, sessionId } = parseKey(key);
    const v = this.ensure(key);
    if (connId === CLOUD_CONN || v.resumed) return true;
    const dir = cwd ?? this.cwdOf(key);
    const meta = await this.guard("session_open", () => cmd.sessionOpen(connId, sessionId, dir));
    if (!meta) return false;
    v.resumed = true;
    v.ownTouchAt = Date.now();
    this.onMeta(meta);
    // cwd chỉ biết chắc sau `session/load`, mà layout ghi lúc mở tab thì kịp trước
    // đó — lưu lại lần nữa để lần sau bật app mở đúng phiên.
    this.persistLayout();
    return true;
  }

  openTab(tab: Layout["openTabs"][number]) {
    const key = keyOf(tab.connId, tab.sessionId);
    const tabs = this.s.layout.openTabs.filter((t) => keyOf(t.connId, t.sessionId) !== key);
    tabs.push(tab);
    this.s.layout = { ...this.s.layout, openTabs: tabs, activeTab: key };
    this.persistLayout();
    this.bump();
  }

  closeTab(key: string) {
    const tabs = this.s.layout.openTabs.filter((t) => keyOf(t.connId, t.sessionId) !== key);
    let active = this.s.layout.activeTab;
    if (active === key) {
      const next = tabs[Math.max(0, tabs.length - 1)];
      active = next ? keyOf(next.connId, next.sessionId) : undefined;
    }
    this.s.layout = { ...this.s.layout, openTabs: tabs, activeTab: active };
    this.persistLayout();
    this.bump();
  }

  activate(key: string) {
    if (this.s.layout.activeTab === key) return;
    this.s.layout = { ...this.s.layout, activeTab: key };
    this.persistLayout();
    this.bump();
    const { connId, sessionId } = parseKey(key);
    const v = this.s.views.get(key);
    if ((!v || !v.loaded) && connId !== CLOUD_CONN) void this.ensureLoaded(connId, sessionId);
  }

  cycleTab(delta: number) {
    const tabs = this.s.layout.openTabs;
    if (tabs.length === 0) return;
    const cur = tabs.findIndex((t) => keyOf(t.connId, t.sessionId) === this.s.layout.activeTab);
    const n = (cur + delta + tabs.length) % tabs.length;
    const t = tabs[n];
    if (t) this.activate(keyOf(t.connId, t.sessionId));
  }

  setSidebarWidth(px: number) {
    const w = Math.min(460, Math.max(180, Math.round(px)));
    if (w === this.s.layout.sidebarWidth) return;
    this.s.layout = { ...this.s.layout, sidebarWidth: w };
    this.persistLayout();
    this.bump();
  }

  private persistLayout() {
    if (this.layoutTimer !== null) window.clearTimeout(this.layoutTimer);
    this.layoutTimer = window.setTimeout(() => {
      this.layoutTimer = null;
      // Chỉ nhớ mấy tab gần nhất và chỉ khi đã chắc cwd — resume thiếu cwd là CLI
      // báo -32602 ngay lúc bật app.
      const tabs = this.s.layout.openTabs
        .filter((t) => t.connId !== CLOUD_CONN)
        .map((t) => {
          const key = keyOf(t.connId, t.sessionId);
          const cwd = t.cwd || this.cwdOf(key);
          return { ...t, cwd: cwd || undefined };
        })
        .filter((t) => !!t.cwd)
        .slice(-MAX_RESTORED_TABS);
      void this.attempt("layout_set", () =>
        cmd.layoutSet({ ...this.s.layout, openTabs: tabs }),
      );
    }, 500);
  }

  async createSession(connId: string, cwd: string) {
    const meta = await this.guard("session_new", () => cmd.sessionNew(connId, cwd));
    if (!meta) return;
    this.onMeta(meta);
    this.openTab({ connId: meta.connId, sessionId: meta.sessionId, cwd: meta.cwd });
    void this.refreshSessions(connId);
    this.toast(`Đã mở phiên ${shortId(meta.sessionId)}`, "info");
  }

  async closeSession(connId: string, sessionId: string) {
    await this.attempt("session_close", () => cmd.sessionClose(connId, sessionId));
    this.closeTab(keyOf(connId, sessionId));
    await this.refreshSessions(connId);
  }

  async deleteSession(connId: string, sessionId: string) {
    const ok = await this.attempt("session_delete", () => cmd.sessionDelete(connId, sessionId));
    if (!ok) return;
    this.closeTab(keyOf(connId, sessionId));
    this.s.views.delete(keyOf(connId, sessionId));
    await this.refreshSessions(connId);
    this.toast("Đã xoá phiên", "info");
  }

  async send(key: string, text: string) {
    const body = text.trim();
    if (!body) return;
    const { connId, sessionId } = parseKey(key);
    if (connId !== CLOUD_CONN) {
      const live = await this.resume(key);
      if (!live) return;
    }
    const v = this.ensure(key);
    v.draft = "";
    v.turnActive = true;
    this.bumpKey(key);
    this.bump();
    if (connId === CLOUD_CONN) {
      const ok = await this.attempt("cloud_prompt", () => cmd.cloudPrompt(sessionId, body));
      if (ok) this.pushItem(key, { seq: this.localSeq(key), kind: "user", text: body });
      return;
    }
    await this.attempt("session_prompt", () => cmd.sessionPrompt(connId, sessionId, body));
  }

  async cancel(key: string) {
    const { connId, sessionId } = parseKey(key);
    if (connId === CLOUD_CONN) {
      this.toast("Cloud: huỷ đang chạy chưa khả dụng", "warn");
      return;
    }
    const ok = await this.attempt("session_cancel", () => cmd.sessionCancel(connId, sessionId));
    if (!ok) return;
    const v = this.ensure(key);
    v.turnActive = false;
    v.ownTouchAt = Date.now();
    this.bumpKey(key);
    this.bump();
  }

  setDraft(key: string, text: string) {
    this.ensure(key).draft = text;
  }

  async setOption(key: string, configId: string, value: string) {
    const { connId, sessionId } = parseKey(key);
    const v = this.ensure(key);
    const before = v.meta;
    if (before) {
      v.meta = {
        ...before,
        configOptions: before.configOptions.map((o) => (o.id === configId ? { ...o, currentValue: value } : o)),
      };
      this.bumpKey(key);
    }
    const ok = await this.attempt("session_set_option", () =>
      cmd.sessionSetOption(connId, sessionId, configId, value),
    );
    if (!ok && before) {
      v.meta = before;
      this.bumpKey(key);
    }
  }

  async respond(connId: string, sessionId: string, requestId: number, optionId: string | null) {
    const key = keyOf(connId, sessionId);
    const v = this.ensure(key);
    const held = v.pending.find((p) => p.requestId === requestId);
    if (!held) return;
    v.pending = v.pending.filter((p) => p.requestId !== requestId);
    this.pendingIndex.delete(`${connId}/${requestId}`);
    this.bumpKey(key);
    this.bump();

    const restore = () => {
      v.pending = [...v.pending, held];
      this.pendingIndex.set(`${connId}/${requestId}`, key);
      this.bump();
    };

    if (connId === CLOUD_CONN) {
      const toolUseId = v.toolUseOf.get(requestId);
      v.toolUseOf.delete(requestId);
      if (!toolUseId) {
        this.toast("Cloud: thiếu toolUseId", "warn");
        return;
      }
      const ok = await this.attempt("cloud_confirm", () =>
        cmd.cloudConfirm(sessionId, toolUseId, optionId === CLOUD_ALLOW),
      );
      if (!ok) {
        v.toolUseOf.set(requestId, toolUseId);
        restore();
      }
      return;
    }
    const ok = await this.attempt("permission_respond", () =>
      cmd.permissionRespond(connId, requestId, optionId),
    );
    if (!ok) restore();
  }

  // ----------------------------------------------------------------- settings

  openSettings() {
    this.s.settingsOpen = true;
    this.bump();
  }

  closeSettings() {
    this.s.settingsOpen = false;
    this.bump();
  }

  openPicker(target: PickerTarget) {
    this.s.picker = target;
    this.bump();
  }

  closePicker() {
    this.s.picker = null;
    this.bump();
  }

  async candidates(connId: string, path: string): Promise<string[] | null> {
    return this.guard("fs_candidates", () => cmd.fsCandidates(connId, path));
  }

  async upsertHost(host: HostCfg) {
    const ok = await this.attempt("hosts_upsert", () => cmd.hostsUpsert(host));
    if (!ok) return false;
    const list = await this.guard("hosts_list", () => cmd.hostsList());
    if (list) this.s.hosts = list;
    this.bump();
    return true;
  }

  async deleteHost(id: string) {
    const ok = await this.attempt("hosts_delete", () => cmd.hostsDelete(id));
    if (!ok) return false;
    const list = await this.guard("hosts_list", () => cmd.hostsList());
    if (list) this.s.hosts = list;
    this.bump();
    return true;
  }

  async setPat(token: string) {
    const ok = await this.attempt("pat_set", () => cmd.patSet(token));
    if (!ok) return;
    const st = await this.guard("pat_status", () => cmd.patStatus());
    if (st) this.applyPat(st);
    this.toast("Đã lưu token Qoder", "info");
  }

  async clearPat() {
    const ok = await this.attempt("pat_clear", () => cmd.patClear());
    if (!ok) return;
    const st = await this.guard("pat_status", () => cmd.patStatus());
    if (st) this.applyPat(st);
    this.toast("Đã xoá token", "warn");
  }

  async checkUpdate() {
    const u = await this.guard("update_check", () => cmd.updateCheck());
    if (!u) return;
    this.s.update = u;
    this.bump();
    this.toast(u.available ? `Có bản mới ${u.version ?? ""}` : "Bạn đang dùng bản mới nhất", "info");
  }

  async installUpdate() {
    await this.attempt("update_install", () => cmd.updateInstall());
  }
}

export function cloudRows(list: CloudSession[]): SessionRow[] {
  return list.map((c) => ({
    connId: CLOUD_CONN,
    sessionId: c.id,
    title: c.title ? `${c.title} · ${c.status ?? "?"}` : `${shortId(c.id)} · ${c.status ?? "?"}`,
    updatedAt: c.updatedAt ?? c.createdAt,
  }));
}

function asRecord(v: unknown): Record<string, unknown> | null {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  return null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function stringify(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2) ?? "";
  } catch {
    return "";
  }
}

export const store = new Store();
export type { Store };
