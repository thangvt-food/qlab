// Settings: ssh host CRUD, cloud PAT, updates, environment info, shortcuts.
import { useState, useSyncExternalStore } from "react";
import type { HostCfg } from "../types";
import { CLOUD_CONN, store } from "../store";
import { cx, Modal } from "./common";

const ALIAS = /^[A-Za-z0-9._-]{1,64}$/;

function validateAlias(v: string): string | null {
  const s = v.trim();
  if (s.length === 0) return "Cần alias (tên trong ~/.ssh/config)";
  if (!ALIAS.test(s)) return "Alias chỉ được gồm chữ, số, . _ - và tối đa 64 ký tự";
  if (s.startsWith("-")) return "Alias không được bắt đầu bằng dấu -";
  return null;
}

function HostForm(props: { initial: HostCfg | null; onDone: () => void }) {
  const [h, setH] = useState<HostCfg>(
    () => props.initial ?? { id: `ssh-${Date.now().toString(36)}`, label: "", kind: "ssh", alias: "", enabled: true },
  );
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const patch = (p: Partial<HostCfg>) => setH((prev) => ({ ...prev, ...p }));

  const save = async () => {
    if (h.label.trim().length === 0) {
      setErr("Nhập nhãn để nhận diện máy");
      return;
    }
    if (h.kind === "ssh") {
      const bad = validateAlias(h.alias ?? "");
      if (bad) {
        setErr(bad);
        return;
      }
    }
    setErr(null);
    setBusy(true);
    const ok = await store.upsertHost({ ...h, label: h.label.trim(), alias: h.alias?.trim() || undefined });
    setBusy(false);
    if (ok) props.onDone();
  };

  return (
    <div className="form">
      <div className="form__grid">
        <label className="field">
          <span>Nhãn (label)</span>
          <input value={h.label} onChange={(e) => patch({ label: e.target.value })} placeholder="work box" />
        </label>
        <label className="field">
          <span>Loại</span>
          <select value={h.kind} onChange={(e) => patch({ kind: e.target.value as HostCfg["kind"] })}>
            <option value="ssh">ssh</option>
            <option value="local">local</option>
            <option value="cloud">cloud</option>
          </select>
        </label>
        <label className={cx("field", h.kind !== "ssh" && "field--mute")}>
          <span>Alias ssh</span>
          <input
            value={h.alias ?? ""}
            disabled={h.kind !== "ssh"}
            onChange={(e) => patch({ alias: e.target.value })}
            placeholder="home-server"
            spellCheck={false}
          />
        </label>
        <label className="field">
          <span>cwd mặc định</span>
          <input
            value={h.cwdDefault ?? ""}
            onChange={(e) => patch({ cwdDefault: e.target.value })}
            placeholder="~/Dự án"
            spellCheck={false}
          />
        </label>
        <label className="field field--check">
          <span>Bật</span>
          <input type="checkbox" checked={h.enabled} onChange={(e) => patch({ enabled: e.target.checked })} />
        </label>
      </div>
      {err ? <p className="form__err">{err}</p> : null}
      <div className="form__acts">
        <button type="button" className="btn btn--ghost" onClick={props.onDone}>
          Bỏ qua
        </button>
        <button type="button" className="btn btn--primary" onClick={() => void save()} disabled={busy}>
          {busy ? "đang lưu…" : "Lưu host"}
        </button>
      </div>
    </div>
  );
}

function HostsSection() {
  const [editing, setEditing] = useState<HostCfg | null>(null);
  const [adding, setAdding] = useState(false);
  const hosts = store.hosts();
  return (
    <section className="sec">
      <h3 className="sec__title">Máy chủ & kết nối</h3>
      <table className="tbl">
        <thead>
          <tr>
            <th>Nhãn</th>
            <th>Loại</th>
            <th>Alias</th>
            <th>cwd</th>
            <th>Trạng thái</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {hosts.length === 0 ? (
            <tr>
              <td colSpan={6} className="tbl__empty">
                Chưa có host nào
              </td>
            </tr>
          ) : (
            hosts.map((h) => (
              <tr key={h.id}>
                <td>{h.label}</td>
                <td>
                  <span className="chip chip--host">{h.kind}</span>
                </td>
                <td className="mono">{h.alias ?? "—"}</td>
                <td className="mono tbl__path" title={h.cwdDefault}>
                  {h.cwdDefault ?? "—"}
                </td>
                <td>{store.hostState(h.id)}</td>
                <td className="tbl__acts">
                  <button
                    type="button"
                    className="btn btn--tiny"
                    onClick={() => {
                      setAdding(false);
                      setEditing(h);
                    }}
                  >
                    Sửa
                  </button>
                  <button
                    type="button"
                    className="btn btn--tiny btn--danger"
                    onClick={() => {
                      if (window.confirm(`Xoá host ${h.label}?`)) void store.deleteHost(h.id);
                    }}
                  >
                    Xoá
                  </button>
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      {adding || editing ? (
        <HostForm
          initial={editing}
          onDone={() => {
            setAdding(false);
            setEditing(null);
          }}
        />
      ) : (
        <button type="button" className="btn" onClick={() => setAdding(true)}>
          + Thêm host ssh
        </button>
      )}
    </section>
  );
}

function CloudSection() {
  const pat = store.pat();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const fileWarn = pat?.storage === "file";
  return (
    <section className="sec">
      <h3 className="sec__title">Qoder cloud</h3>
      {fileWarn ? (
        <p className="banner banner--warn">
          Token đang lưu trong <code>config dir</code> dưới dạng file thô, không qua keyring. Hạn chế dùng máy chung.
        </p>
      ) : null}
      <p className="kv">
        Trạng thái: {pat?.set ? <code>{pat.masked ?? "đã đặt"}</code> : "chưa đặt"} · lưu tại: {pat?.storage ?? "?"}
      </p>
      <div className="form__row">
        <input
          type="password"
          className="grow"
          value={token}
          spellCheck={false}
          placeholder="pt-… (PAT từ qoder.com)"
          onChange={(e) => setToken(e.target.value)}
        />
        <button
          type="button"
          className="btn btn--primary"
          disabled={token.trim().length === 0 || busy}
          onClick={() => {
            setBusy(true);
            void store.setPat(token.trim()).then(() => {
              setToken("");
              setBusy(false);
            });
          }}
        >
          Lưu token
        </button>
        <button type="button" className="btn btn--danger" disabled={!pat?.set} onClick={() => void store.clearPat()}>
          Xoá token
        </button>
        <button type="button" className="btn" onClick={() => void store.refreshSessions(CLOUD_CONN)}>
          Đồng bộ phiên
        </button>
      </div>
      <p className="note">
        Webview không bao giờ đọc được PAT thật — chỉ nhận <code>pat_status().masked</code>.
      </p>
    </section>
  );
}

function UpdateSection() {
  const u = store.updateInfo();
  const phase = store.updatePhase();
  const app = store.appInfo();
  return (
    <section className="sec">
      <h3 className="sec__title">Cập nhật</h3>
      <p className="kv">
        Bản hiện tại: <code>{app?.appVersion ?? app?.version ?? "—"}</code>
        {u ? (
          <>
            {" · "}
            {u.available ? <b className="ok">có bản {u.version}</b> : <span>bản mới nhất</span>}
            {u.date ? <span> · {u.date}</span> : null}
          </>
        ) : null}
        {phase ? <span className="chip chip--host">{phase}</span> : null}
      </p>
      {u?.notes ? <p className="notes">{u.notes}</p> : null}
      <div className="form__row">
        <button type="button" className="btn" onClick={() => void store.checkUpdate()}>
          Kiểm tra bản mới
        </button>
        <button type="button" className="btn btn--primary" disabled={!u?.available} onClick={() => void store.installUpdate()}>
          Cài đặt
        </button>
      </div>
    </section>
  );
}

function SystemSection() {
  const app = store.appInfo();
  const rows: Array<[string, string | undefined]> = [
    ["app", app?.appVersion],
    ["tauri/core", app?.version],
    ["config", app?.configDir],
    ["data", app?.dataDir],
    ["log", app?.logDir],
    ["qodercli", app?.qoderDetected ? "detected" : "không thấy"],
  ];
  return (
    <section className="sec">
      <h3 className="sec__title">Hệ thống</h3>
      <dl className="kvlist">
        {rows.map(([k, v]) => (
          <div key={k} className="kvlist__row">
            <dt>{k}</dt>
            <dd className="mono">{v ?? "—"}</dd>
          </div>
        ))}
      </dl>
      <h4 className="sec__sub">Phím tắt</h4>
      <ul className="keys">
        <li>
          <kbd>Alt</kbd>
          <kbd>A</kbd> nhảy tới phiên chờ duyệt kế tiếp
        </li>
        <li>
          <kbd>y</kbd> cho phép · <kbd>n</kbd> từ chối · <kbd>1</kbd>–<kbd>9</kbd> chọn phương án
        </li>
        <li>
          <kbd>Alt</kbd>
          <kbd>[</kbd> / <kbd>]</kbd> chuyển tab · <kbd>Ctrl</kbd>
          <kbd>W</kbd> đóng tab
        </li>
        <li>
          <kbd>Ctrl</kbd>
          <kbd>,</kbd> cài đặt · <kbd>Esc</kbd> đóng hộp thoại
        </li>
        <li>
          <kbd>Ctrl</kbd>
          <kbd>Enter</kbd> gửi prompt khi ô nhập đang focus
        </li>
      </ul>
    </section>
  );
}

export function Settings() {
  useSyncExternalStore(store.subscribe, store.getVersion);
  if (!store.settingsOpen()) return null;
  return (
    <Modal title="Cài đặt qlab" onClose={() => store.closeSettings()} width={780}>
      <HostsSection />
      <CloudSection />
      <UpdateSection />
      <SystemSection />
    </Modal>
  );
}
