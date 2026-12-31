// Sidebar: one block per host (local, ssh, cloud) with its sessions.
import { useState, useSyncExternalStore } from "react";
import { CLOUD_CONN, keyOf, relTime, shortId, store, usableTitle } from "../store";
import type { HostCfg } from "../types";
import { Badge, cx, StateDot } from "./common";

const KIND_LABEL: Record<HostCfg["kind"], string> = {
  local: "máy này",
  ssh: "ssh",
  cloud: "cloud",
};

function HostBlock(props: { host: HostCfg; query: string }) {
  useSyncExternalStore(store.subscribe, store.getVersion);
  const { host, query } = props;
  const cloud = host.kind === "cloud";
  const status = store.connFor(host.id);
  const connId = cloud ? CLOUD_CONN : status?.connId ?? "";
  const state = store.hostState(host.id);
  const rows = store.rowsFor(connId);
  const q = query.trim().toLowerCase();
  const list = q
    ? rows.filter((r) => (usableTitle(r.title) ?? r.sessionId).toLowerCase().includes(q))
    : rows;
  const active = store.activeKey();
  const ready = cloud || state === "ready";

  return (
    <section className={cx("host", !host.enabled && "host--off")}>
      <header className="host__head">
        <StateDot state={state} />
        <span className="host__label" title={host.alias ?? host.id}>
          {host.label}
        </span>
        <span className="chip chip--host">{KIND_LABEL[host.kind]}</span>
        <span className="host__spacer" />
        {cloud ? (
          <button
            type="button"
            className="iconbtn"
            title="Đồng bộ danh sách cloud"
            onClick={() => void store.refreshSessions(CLOUD_CONN)}
          >
            ↻
          </button>
        ) : ready ? (
          <>
            <button
              type="button"
              className="iconbtn"
              title="Tải lại danh sách phiên"
              onClick={() => void store.refreshSessions(connId)}
            >
              ↻
            </button>
            <button
              type="button"
              className="iconbtn"
              title="Ngắt kết nối"
              onClick={() => void store.disconnect(connId)}
            >
              ⏏
            </button>
          </>
        ) : (
          <button
            type="button"
            className="iconbtn iconbtn--go"
            title={state === "error" ? `Thử lại (${status?.error ?? "lỗi"})` : "Kết nối"}
            onClick={() => void store.connect(host.id)}
          >
            ⇢
          </button>
        )}
        <button
          type="button"
          className="iconbtn"
          disabled={!ready || cloud}
          title={cloud ? "Phiên cloud tạo từ web" : ready ? "Phiên mới (chọn cwd)" : "Cần kết nối trước"}
          onClick={() => store.openPicker({ hostId: host.id, connId, purpose: "new" })}
        >
          +
        </button>
      </header>

      {state === "error" && status?.error ? <p className="host__err">{status.error}</p> : null}

      <ul className="host__list">
        {list.length === 0 ? (
          <li className="host__empty">{ready ? "chưa có phiên nào" : "chưa kết nối"}</li>
        ) : (
          list.map((r) => {
            const key = keyOf(r.connId, r.sessionId);
            const v = store.view(key);
            const n = store.pendingOf(key).length;
            return (
              <li key={key}>
                <div className={cx("srow", active === key && "srow--on")} onClick={() => void store.openSession(r.connId, r.sessionId, r.cwd)}>
                  {n > 0 ? (
                    <span className="srow__pulse" title={`${n} yêu cầu chờ duyệt`} />
                  ) : v?.turnActive ? (
                    <span className="spin spin--sm" title="đang chạy" />
                  ) : store.foreignLive(key) ? (
                    <span className="srow__other" title="đang chạy ở nơi khác" />
                  ) : (
                    <span className="srow__gap" />
                  )}
                  <span className="srow__title">{usableTitle(r.title) ?? shortId(r.sessionId)}</span>
                  <span className="srow__time">{relTime(r.updatedAt)}</span>
                  <Badge n={n} tone="warn" />
                  {v?.turnActive ? <span className="srow__live" title="đang chạy" /> : null}
                  {r.connId !== CLOUD_CONN ? (
                    <span className="srow__acts">
                      <button
                        type="button"
                        className="iconbtn iconbtn--xs"
                        title="Đóng phiên (giữ lịch sử)"
                        onClick={(e) => {
                          e.stopPropagation();
                          void store.closeSession(r.connId, r.sessionId);
                        }}
                      >
                        ×
                      </button>
                      <button
                        type="button"
                        className="iconbtn iconbtn--xs iconbtn--danger"
                        title="Xoá phiên"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (window.confirm(`Xoá phiên ${shortId(r.sessionId)}?`))
                            void store.deleteSession(r.connId, r.sessionId);
                        }}
                      >
                        ⌫
                      </button>
                    </span>
                  ) : null}
                </div>
              </li>
            );
          })
        )}
      </ul>
    </section>
  );
}

export function Sidebar() {
  useSyncExternalStore(store.subscribe, store.getVersion);
  const [query, setQuery] = useState("");
  const hosts = store.hosts();
  const cloudHost = hosts.find((h) => h.kind === "cloud");
  const shown = hosts.filter((h) => h.kind !== "cloud");
  const waiting = store.waitingKeys();
  const pat = store.pat();
  const virtualCloud: HostCfg | null = cloudHost
    ? null
    : (pat?.set ?? false) || store.cloudList().length > 0
      ? { id: CLOUD_CONN, label: "Qoder cloud", kind: "cloud", enabled: true }
      : null;

  return (
    <aside className="sidebar">
      <div className="sidebar__tools">
        <input
          className="sidebar__search"
          placeholder="Tìm phiên…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="button" className="iconbtn" title="Làm mới tất cả" onClick={() => void store.refreshAll()}>
          ⟳
        </button>
      </div>

      {waiting.length > 0 ? (
        <button
          type="button"
          className="sidebar__waiting"
          onClick={() => {
            const k = store.nextWaiting();
            if (k) store.activate(k);
          }}
        >
          {waiting.length} phiên đang chờ bạn
        </button>
      ) : null}

      {shown.length === 0 && !cloudHost && !virtualCloud ? (
        <p className="sidebar__none">
          Chưa có host nào. Mở <kbd>Ctrl</kbd>+<kbd>,</kbd> để thêm ssh host.
        </p>
      ) : null}

      <div className="sidebar__scroll">
        {shown.map((h) => (
          <HostBlock key={h.id} host={h} query={query} />
        ))}
        {cloudHost ? <HostBlock host={cloudHost} query={query} /> : null}
        {virtualCloud ? <HostBlock host={virtualCloud} query={query} /> : null}
      </div>
    </aside>
  );
}
