// Pending permission cards for the active session. This is the reason qlab exists:
// nothing must ever wait for a decision unnoticed.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { isAllow, isReject, store } from "../store";
import type { PermissionRequest } from "../types";
import { cx } from "./common";
import { ToolCard } from "./ToolCard";

function fmtLeft(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}:${String(s % 60).padStart(2, "0")}` : `${s}s`;
}

function ApprovalCard({
  req,
  index,
  now,
}: {
  req: PermissionRequest;
  index: number;
  now: number;
}) {
  const left = req.expiresAt - now;
  const urgent = left < 20_000;
  const total = Math.max(60_000, req.expiresAt - req.toolCall.startedAt);
  const ratio = Math.min(1, Math.max(0, left / total));
  return (
    <div className={cx("appr", urgent && "appr--urgent")}>
      <div className="appr__bar" style={{ width: `${Math.round(ratio * 100)}%` }} aria-hidden="true" />
      <div className="appr__head">
        <span className="appr__idx">{index + 1}</span>
        <span className="appr__title">{req.toolCall.title}</span>
        {req.toolCall.kind ? <span className="chip chip--kind">{req.toolCall.kind}</span> : null}
        <span className={cx("appr__clock", urgent && "appr__clock--urgent")} title="Thời gian còn lại trước khi tự huỷ">
          {fmtLeft(left)}
        </span>
      </div>
      <ToolCard tool={req.toolCall} dense defaultOpen />
      <div className="appr__opts">
        {req.options.map((o, i) => (
          <button
            key={o.optionId}
            type="button"
            className={cx(
              "btn",
              "appr__opt",
              isAllow(o) && "btn--allow",
              isReject(o) && "btn--reject",
              !isAllow(o) && !isReject(o) && "btn--neutral",
            )}
            onClick={() => void store.respond(req.connId, req.sessionId, req.requestId, o.optionId)}
            title={`${o.kind} — phím ${i + 1}`}
          >
            <kbd>{i + 1}</kbd>
            {o.name}
          </button>
        ))}
        <button
          type="button"
          className="btn btn--ghost appr__opt"
          onClick={() => void store.respond(req.connId, req.sessionId, req.requestId, null)}
          title="Huỷ trả lời"
        >
          <kbd>esc</kbd> Huỷ
        </button>
      </div>
    </div>
  );
}

export function Approvals({ connId, sessionId }: { connId: string; sessionId: string }) {
  const key = `${connId}/${sessionId}`;
  const sub = useCallback((l: () => void) => store.subscribeKey(key, l), [key]);
  const get = useCallback(() => store.keyVersion(key), [key]);
  useSyncExternalStore(sub, get);
  const list = store.pendingOf(key);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (list.length === 0) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearInterval(t);
    };
  }, [list.length]);

  if (list.length === 0) return null;

  return (
    <section className="approvals" aria-label="Chờ duyệt quyền">
      <header className="approvals__head">
        <span className="approvals__title">Chờ duyệt · {list.length}</span>
        <span className="approvals__keys">
          <kbd>y</kbd> cho phép · <kbd>n</kbd> từ chối · <kbd>1</kbd>–<kbd>9</kbd> chọn
        </span>
      </header>
      <div className="approvals__list">
        {list.map((r, i) => (
          <ApprovalCard key={`${r.connId}/${r.requestId}`} req={r} index={i} now={now} />
        ))}
      </div>
    </section>
  );
}
