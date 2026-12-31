// App shell: three panes, keyboard-first dispatch, sidebar resize, toasts.
import {
  useEffect,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as RPointerEvent,
} from "react";
import { inTauri } from "./api";
import { isAllow, isReject, parseKey, store } from "./store";
import { Approvals } from "./components/Approvals";
import { AttentionStrip, TabBar, TopBar } from "./components/Chrome";
import { Composer } from "./components/Composer";
import { ErrorBoundary } from "./components/common";
import { PathPicker } from "./components/PathPicker";
import { Settings } from "./components/Settings";
import { Sidebar } from "./components/Sidebar";
import { Transcript } from "./components/Transcript";

function isTyping(): boolean {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (el instanceof HTMLElement && el.isContentEditable);
}

/** y / n / 1..9 against the first waiting approval of the active session. */
function answer(pick: "allow" | "reject" | number) {
  const key = store.activeKey();
  if (!key) return;
  const req = store.pendingOf(key)[0];
  if (!req) return;
  const options = req.options;
  const opt =
    pick === "allow"
      ? options.find(isAllow) ?? options.find((o) => o.kind === "allow_always")
      : pick === "reject"
        ? options.find(isReject)
        : options[pick];
  const { connId, sessionId } = parseKey(key);
  void store.respond(connId, sessionId, req.requestId, opt?.optionId ?? null);
}

function focusComposer() {
  const el = document.querySelector<HTMLTextAreaElement>(".composer__input");
  if (el) el.focus();
}

function useGlobalKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (store.picker()) {
          store.closePicker();
          return;
        }
        if (store.settingsOpen()) {
          store.closeSettings();
          return;
        }
      }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key === ",") {
        e.preventDefault();
        if (store.settingsOpen()) store.closeSettings();
        else store.openSettings();
        return;
      }
      if (mod && (e.key === "w" || e.key === "W")) {
        e.preventDefault();
        const k = store.activeKey();
        if (k) store.closeTab(k);
        return;
      }
      if (mod && e.key === "Enter") {
        e.preventDefault();
        focusComposer();
        return;
      }
      if (e.altKey && (e.key === "a" || e.key === "A")) {
        e.preventDefault();
        const k = store.nextWaiting();
        if (k) store.activate(k);
        return;
      }
      if (e.altKey && (e.key === "[" || e.key === "]")) {
        e.preventDefault();
        store.cycleTab(e.key === "[" ? -1 : 1);
        return;
      }
      if (e.altKey && /^[1-9]$/.test(e.key)) {
        e.preventDefault();
        const tabs = store.tabs();
        const t = tabs[Number(e.key) - 1];
        if (t) store.activate(`${t.connId}/${t.sessionId}`);
        return;
      }
      if (isTyping() || mod) return;
      if (e.key === "y" || e.key === "Y") {
        e.preventDefault();
        answer("allow");
        return;
      }
      if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        answer("reject");
        return;
      }
      if (/^[1-9]$/.test(e.key)) {
        e.preventDefault();
        answer(Number(e.key) - 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, []);
}

function SessionPane(props: { connId: string; sessionId: string }) {
  const { connId, sessionId } = props;
  const key = `${connId}/${sessionId}`;
  const view = store.view(key);
  const waiting = store.pendingOf(key).length;
  return (
    <div className="pane">
      {view?.error ? <p className="pane__err">{view.error}</p> : null}
      <ErrorBoundary label="Transcript">
        <Transcript connId={connId} sessionId={sessionId} />
      </ErrorBoundary>
      {waiting > 0 ? (
        <ErrorBoundary label="Bảng duyệt quyền">
          <Approvals connId={connId} sessionId={sessionId} />
        </ErrorBoundary>
      ) : null}
      <ErrorBoundary label="Ô nhập lệnh">
        <Composer connId={connId} sessionId={sessionId} />
      </ErrorBoundary>
    </div>
  );
}

function Toasts() {
  const list = store.toasts();
  return (
    <div className="toasts" aria-live="polite">
      {list.map((t) => (
        <button key={t.id} type="button" className={`toast toast--${t.level}`} onClick={() => store.dismissToast(t.id)}>
          {t.text}
        </button>
      ))}
    </div>
  );
}

function NotInsideTauri() {
  return (
    <div className="fallback">
      <h1>qlab</h1>
      <p>
        Trang này cần chạy trong cửa sổ ứng dụng <b>qlab</b> (Tauri). Mở bản build desktop thay vì trình duyệt.
      </p>
      <p className="fallback__hint">`npm run tauri dev` để khởi động app.</p>
    </div>
  );
}

export default function App() {
  useSyncExternalStore(store.subscribe, store.getVersion);
  useGlobalKeys();
  const grid = useRef<HTMLDivElement | null>(null);
  const dragging = useRef<number | null>(null);

  useEffect(() => {
    void store.start();
    return () => {
      store.stop();
    };
  }, []);

  const active = store.activeKey();
  const width = store.sidebarWidth();

  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (dragging.current === null || !grid.current) return;
      grid.current.style.setProperty("--sidebar-w", `${e.clientX}px`);
    };
    const up = (e: PointerEvent) => {
      if (dragging.current === null) return;
      dragging.current = null;
      store.setSidebarWidth(e.clientX);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, []);

  const startDrag = (e: RPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragging.current = e.clientX;
  };

  if (!inTauri()) return <NotInsideTauri />;

  const { connId, sessionId } = active ? parseKey(active) : { connId: "", sessionId: "" };

  return (
    <div className="app" ref={grid} style={{ "--sidebar-w": `${width}px` } as unknown as CSSProperties}>
      <TopBar />
      <AttentionStrip />
      <div className="app__body">
        <Sidebar />
        <div className="gutter" onPointerDown={startDrag} role="separator" aria-orientation="vertical" />
        <main className="main">
          <TabBar />
          {active ? (
            <ErrorBoundary label="Phiên làm việc">
              <SessionPane key={active} connId={connId} sessionId={sessionId} />
            </ErrorBoundary>
          ) : (
            <div className="blank">
              <p>Chọn một phiên trong danh sách bên trái để bắt đầu.</p>
              <ul>
                <li>
                  <kbd>Alt</kbd>
                  <kbd>A</kbd> nhảy tới phiên đang chờ duyệt
                </li>
                <li>
                  <kbd>Ctrl</kbd>
                  <kbd>,</kbd> thêm host ssh / đặt token cloud
                </li>
              </ul>
            </div>
          )}
        </main>
      </div>
      <Settings />
      <PathPicker />
      <Toasts />
    </div>
  );
}
