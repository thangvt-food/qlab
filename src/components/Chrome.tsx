// Window chrome: top bar, the global attention strip (pending approvals everywhere)
// and the session tab bar.
import { useEffect, useSyncExternalStore } from "react";
import { CLOUD_CONN, keyOf, parseKey, shortId, store } from "../store";
import { cx, StateDot } from "./common";

export function TopBar() {
  useSyncExternalStore(store.subscribe, store.getVersion);
  const app = store.appInfo();
  const hosts = store.hosts();
  const ready = store.readyCount();
  const running = store.runningCount();
  return (
    <header className="topbar">
      <span className="topbar__brand">
        qlab<sup>β</sup>
      </span>
      <span className="topbar__ver" title={app?.dataDir}>
        {app?.appVersion ?? app?.version ?? "—"}
      </span>
      {app && !app.qoderDetected ? (
        <span className="chip chip--warn" title="Không tìm thấy qodercli trong PATH">
          không thấy qodercli
        </span>
      ) : null}
      <span className="topbar__spacer" />
      <span className="topbar__stat" title="kết nối sẵn sàng / phiên đang chạy">
        {ready}/{hosts.length} host · {running} đang chạy
      </span>
      <button type="button" className="btn btn--ghost" onClick={() => store.openSettings()}>
        Cài đặt <kbd>Ctrl</kbd>
        <kbd>,</kbd>
      </button>
    </header>
  );
}

export function AttentionStrip() {
  useSyncExternalStore(store.subscribe, store.getVersion);
  const waiting = store.waitingKeys();
  const total = store.waitingCount();
  const running = store.runningCount();
  const active = store.activeKey();

  useEffect(() => {
    document.title = total > 0 ? `(${total}) qlab — chờ duyệt` : "qlab";
  }, [total]);

  return (
    <div className={cx("attention", total > 0 && "attention--hot")} role="group" aria-label="Chú ý">
      {total > 0 ? (
        <>
          <button type="button" className="attention__jump" onClick={() => {
            const k = store.nextWaiting();
            if (k) store.activate(k);
          }}>
            <span className="attention__count">{total}</span>
            <span className="attention__label">yêu cầu chờ duyệt — nhảy tới phiên tiếp theo</span>
            <kbd>Alt</kbd>
            <kbd>A</kbd>
          </button>
          <ul className="attention__list">
            {waiting.slice(0, 6).map((k) => {
              const { connId } = parseKey(k);
              const host = store.hostOfConn(connId);
              const n = store.pendingOf(k).length;
              const left = Math.max(0, Math.round((store.pendingOf(k)[0]?.expiresAt ?? Date.now()) - Date.now()) / 1000);
              return (
                <li key={k}>
                  <button
                    type="button"
                    className={cx("attention__chip", active === k && "attention__chip--on")}
                    title={`${store.titleOf(k)} · còn ${left}s`}
                    onClick={() => store.activate(k)}
                  >
                    <b>{n}</b>
                    {store.titleOf(k).slice(0, 22)}
                    <i>{host?.label ?? shortId(connId, 6)}</i>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <p className="attention__quiet">
          <span className="attention__ok">✓</span> Không có gì chờ bạn
          {running > 0 ? <span className="attention__run">{running} phiên đang chạy</span> : null}
        </p>
      )}
    </div>
  );
}

export function TabBar() {
  useSyncExternalStore(store.subscribe, store.getVersion);
  const tabs = store.tabs();
  const active = store.activeKey();

  if (tabs.length === 0) {
    return (
      <div className="tabbar tabbar--empty">
        <span>Chưa mở phiên nào — chọn một phiên ở cột trái, hoặc bấm “+” để tạo mới.</span>
      </div>
    );
  }

  return (
    <div className="tabbar" role="tablist">
      {tabs.map((t) => {
        const key = keyOf(t.connId, t.sessionId);
        const n = store.pendingOf(key).length;
        const v = store.view(key);
        const on = active === key;
        const status = store.statusOf(t.connId);
        const dead = t.connId !== CLOUD_CONN && status !== null && status.state !== "ready";
        return (
          <div
            key={key}
            role="tab"
            aria-selected={on}
            className={cx("tab", on && "tab--on", dead && "tab--dead")}
            onClick={() => store.activate(key)}
            onAuxClick={(e) => {
              if (e.button === 1) store.closeTab(key);
            }}
            title={`${store.titleOf(key)} · ${t.cwd ?? store.cwdOf(key)}`}
          >
            {t.connId === CLOUD_CONN ? <span className="chip chip--host">cloud</span> : <StateDot state={status?.state ?? "idle"} />}
            <span className="tab__title">{store.titleOf(key)}</span>
            {n > 0 ? <span className="tab__badge">{n}</span> : null}
            {v?.turnActive ? <span className="spin" title="đang chạy" /> : null}
            <button
              type="button"
              className="tab__close"
              title="Đóng tab (Ctrl+W)"
              onClick={(e) => {
                e.stopPropagation();
                store.closeTab(key);
              }}
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}
