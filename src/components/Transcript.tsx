// Transcript for one session. Subscribes to its own store key only, so streaming
// in a background session costs nothing here and vice versa.
import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { store } from "../store";
import type { PlanEntry, TranscriptItem } from "../types";
import { cx } from "./common";
import { Markdown } from "./Markdown";
import { ToolCard } from "./ToolCard";

const PAGE = 300;
const BOTTOM_EPS = 48;

function Peek({ text }: { text: string }) {
  const line = text.trim().split("\n").filter((l) => l.trim().length > 0).pop() ?? "";
  return <span className="peek">{line.length > 160 ? `…${line.slice(-160)}` : line}</span>;
}

function ThoughtBlock({ text, open }: { text: string; open: boolean }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className={cx("thought", open && "thought--live")}>
      <button type="button" className="thought__head" onClick={() => setExpanded((v) => !v)}>
        <span className="thought__tag">{open ? "đang nghĩ" : "suy nghĩ"}</span>
        {!expanded ? <Peek text={text} /> : null}
        <span className="thought__act">{expanded ? "thu gọn" : "mở rộng"}</span>
      </button>
      {expanded ? <pre className="thought__body">{text}</pre> : null}
    </div>
  );
}

const PLAN_MARK: Record<PlanEntry["status"], string> = {
  pending: "○",
  in_progress: "◐",
  completed: "●",
};

function PlanBlock({ entries }: { entries: PlanEntry[] }) {
  const done = entries.filter((e) => e.status === "completed").length;
  return (
    <div className="plan">
      <div className="plan__head">
        Kế hoạch
        <span className="plan__count">
          {done}/{entries.length}
        </span>
      </div>
      <ul className="plan__list">
        {entries.map((e, i) => (
          <li key={i} className={cx("plan__item", `plan__item--${e.status}`)}>
            <span className="plan__mark">{PLAN_MARK[e.status]}</span>
            <span className="plan__text">{e.content}</span>
            {e.priority ? <span className="plan__prio">{e.priority}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function TurnEndBlock({ item }: { item: Extract<TranscriptItem, { kind: "turn_end" }> }) {
  const u = item.usage;
  const parts: string[] = [];
  if (u?.inputTokens !== undefined) parts.push(`${u.inputTokens} in`);
  if (u?.outputTokens !== undefined) parts.push(`${u.outputTokens} ra`);
  if (u?.totalTokens !== undefined) parts.push(`${u.totalTokens} tổng`);
  if (u?.credits !== undefined) parts.push(`${u.credits} credit`);
  return (
    <div className={cx("turnend", item.error && "turnend--error")}>
      <span className="turnend__reason">{item.error ? "lỗi" : item.stopReason ?? "xong"}</span>
      {parts.length ? <span className="turnend__usage">{parts.join(" · ")}</span> : null}
      {item.error ? <span className="turnend__err">{item.error}</span> : null}
    </div>
  );
}

const ItemRow = memo(function ItemRow({ item }: { item: TranscriptItem }) {
  if (item.kind === "user") {
    return (
      <div className="row row--user">
        <div className="bubble">{item.text}</div>
      </div>
    );
  }
  if (item.kind === "thought") return <ThoughtBlock text={item.text} open={item.open} />;
  if (item.kind === "message") {
    return (
      <div className={cx("row row--message", item.open && "row--live")}>
        <Markdown text={item.text} />
        {item.open ? <span className="caret" aria-hidden="true" /> : null}
      </div>
    );
  }
  if (item.kind === "tool") return <ToolCard tool={item.tool} />;
  if (item.kind === "plan") return <PlanBlock entries={item.entries} />;
  if (item.kind === "turn_end") return <TurnEndBlock item={item} />;
  return (
    <div className={cx("row row--system", `row--${item.level ?? "info"}`)}>
      <span className="system-text">{item.text}</span>
    </div>
  );
});

export function Transcript({ connId, sessionId }: { connId: string; sessionId: string }) {
  const key = `${connId}/${sessionId}`;
  const sub = useCallback((l: () => void) => store.subscribeKey(key, l), [key]);
  const get = useCallback(() => store.keyVersion(key), [key]);
  const version = useSyncExternalStore(sub, get);
  const view = store.view(key);
  const items = view?.items ?? [];

  const scroller = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [visible, setVisible] = useState(PAGE);

  useEffect(() => {
    pinned.current = true;
    setVisible(PAGE);
  }, [key]);

  useEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [version, items.length]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_EPS;
    pinned.current = bottom;
    if (bottom !== atBottom) setAtBottom(bottom);
  };

  const start = Math.max(0, items.length - visible);
  const shown = items.slice(start);
  const hasMoreLoaded = start > 0;
  const loading = view?.loading ?? false;

  const loadEarlier = () => {
    const el = scroller.current;
    // distance from the bottom stays constant while older rows are prepended
    const anchor = el ? el.scrollHeight - el.clientHeight - el.scrollTop : 0;
    if (hasMoreLoaded) {
      setVisible((v) => v + PAGE);
    } else {
      void store.loadEarlier(key);
    }
    window.requestAnimationFrame(() => {
      const box = scroller.current;
      if (box) box.scrollTop = box.scrollHeight - box.clientHeight - anchor;
    });
  };

  const toBottom = () => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    pinned.current = true;
    setAtBottom(true);
  };

  const empty = items.length === 0;
  const shortSession = sessionId.slice(0, 8);

  return (
    <div className="transcript">
      <div className="transcript__scroll" ref={scroller} onScroll={onScroll} tabIndex={0}>
        {empty ? (
          <p className="transcript__empty">
            {loading ? "đang tải hội thoại…" : "Chưa có nội dung. Gõ lệnh ở ô dưới để bắt đầu turn của "}
            {!loading ? <code>{shortSession}</code> : null}
          </p>
        ) : (
          <>
            <button
              type="button"
              className="btn btn--ghost transcript__more"
              onClick={loadEarlier}
              disabled={loading}
            >
              {loading
                ? "đang tải…"
                : hasMoreLoaded
                  ? `Xem thêm ${Math.min(PAGE, start)} tin trước`
                  : "Tải hội thoại cũ hơn"}
            </button>
            {shown.map((it, i) => (
              <ItemRow key={`${it.seq}-${i}`} item={it} />
            ))}
          </>
        )}
      </div>
      {!atBottom ? (
        <button type="button" className="jump" onClick={toBottom}>
          ↓ cuối hội thoại
        </button>
      ) : null}
    </div>
  );
}
