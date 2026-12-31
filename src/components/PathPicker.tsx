// cwd picker backed by fs_candidates (the Rust side lists dirs over ssh too).
import { useEffect, useState, useSyncExternalStore } from "react";
import { store } from "../store";
import { Modal } from "./common";

export function PathPicker() {
  useSyncExternalStore(store.subscribe, store.getVersion);
  const target = store.picker();
  if (!target) return null;
  const host = store.hostOf(target.hostId);
  const connId = target.connId || store.hostConnId(target.hostId) || "";

  return (
    <Modal title={`Chọn thư mục làm việc — ${host?.label ?? target.hostId}`} onClose={() => store.closePicker()} width={620}>
      <PickerBody connId={connId} start={host?.cwdDefault ?? ""} purpose={target.purpose} hostId={target.hostId} />
    </Modal>
  );
}

function join(parent: string, name: string): string {
  if (parent === "/" || parent === "") return `/${name}`;
  return `${parent.replace(/\/+$/, "")}/${name}`;
}

function PickerBody(props: { connId: string; start: string; purpose: "new" | "default"; hostId: string }) {
  const { connId, start, purpose, hostId } = props;
  const [path, setPath] = useState(() => start || "~");
  const [items, setItems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const load = async (p: string) => {
    setBusy(true);
    setNote(null);
    const res = await store.candidates(connId, p);
    setBusy(false);
    if (!res) {
      setNote("Không liệt kê được thư mục (connId chưa sẵn sàng?). Nhập tay đường dẫn nếu cần.");
      return;
    }
    setItems(res);
  };

  useEffect(() => {
    void load(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId]);

  const pick = (dir: string) => {
    const next = dir.startsWith("/") || dir.startsWith("~") ? dir : join(path, dir);
    setPath(next);
    void load(next);
  };

  const confirm = () => {
    if (purpose === "new") {
      void store.createSession(connId, path);
    } else {
      const host = store.hostOf(hostId);
      if (host) void store.upsertHost({ ...host, cwdDefault: path });
    }
    store.closePicker();
  };

  return (
    <div className="picker">
      <div className="picker__bar">
        <input
          className="picker__path"
          value={path}
          spellCheck={false}
          onChange={(e) => setPath(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void load(path);
            }
          }}
        />
        <button type="button" className="btn" onClick={() => void load(path)} disabled={busy}>
          {busy ? "…" : "Liệt kê"}
        </button>
      </div>
      {note ? <p className="picker__note">{note}</p> : null}
      <ul className="picker__list">
        {items.length === 0 && !busy ? <li className="picker__empty">không có thư mục con</li> : null}
        {items.map((d) => (
          <li key={d}>
            <button type="button" className="picker__item" onClick={() => pick(d)}>
              {d.includes("/") ? d.split("/").filter((x) => x.length > 0).pop() ?? d : d}
              <span className="picker__raw">{d}</span>
            </button>
          </li>
        ))}
      </ul>
      <footer className="picker__foot">
        <span className="picker__cwd" title={path}>
          {path || "—"}
        </span>
        <button type="button" className="btn btn--ghost" onClick={() => store.closePicker()}>
          Huỷ
        </button>
        <button type="button" className="btn btn--primary" onClick={confirm} disabled={path.trim().length === 0}>
          {purpose === "new" ? "Tạo phiên tại đây" : "Dùng làm cwd mặc định"}
        </button>
      </footer>
    </div>
  );
}
