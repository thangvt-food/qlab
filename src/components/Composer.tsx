// Composer: prompt input + mode/model selects built from configOptions (CLI is authority).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CLOUD_CONN, store } from "../store";
import type { ConfigOption } from "../types";
import { cx } from "./common";

const MAX_H = 240;

function OptionControl({ k, o }: { k: string; o: ConfigOption }) {
  const label = o.name ?? o.id;
  if (o.type && !o.type.includes("select")) {
    return (
      <label className="opt">
        <span className="opt__label">{label}</span>
        <input
          className="opt__input"
          defaultValue={o.currentValue ?? ""}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void store.setOption(k, o.id, (e.target as HTMLInputElement).value);
            }
          }}
        />
      </label>
    );
  }
  const cur = o.currentValue ?? "";
  const known = o.options.some((x) => x.value === cur);
  return (
    <label className="opt" title={o.category ? `${label} (${o.category})` : label}>
      <span className="opt__label">{label}</span>
      <select
        className="opt__select"
        value={cur}
        onChange={(e) => void store.setOption(k, o.id, e.target.value)}
      >
        {known ? null : <option value={cur}>{cur || "—"}</option>}
        {o.options.map((x) => (
          <option key={x.value} value={x.value} title={x.description}>
            {x.name ?? x.value}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Composer({ connId, sessionId }: { connId: string; sessionId: string }) {
  const k = `${connId}/${sessionId}`;
  const sub = useCallback((l: () => void) => store.subscribeKey(k, l), [k]);
  const get = useCallback(() => store.keyVersion(k), [k]);
  useSyncExternalStore(sub, get);

  const view = store.view(k);
  const running = view?.turnActive ?? false;
  const options = store.configOptions(k);
  const commands = store.slashCommands(k);
  const isCloud = connId === CLOUD_CONN;

  const [text, setText] = useState(() => view?.draft ?? "");
  const ta = useRef<HTMLTextAreaElement | null>(null);
  const [hintIdx, setHintIdx] = useState(0);

  useEffect(() => {
    setText(store.view(k)?.draft ?? "");
  }, [k]);

  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_H)}px`;
  }, [text]);

  const slash = text.startsWith("/") ? text.slice(1).trim().split(/\s+/)[0] ?? "" : null;
  const hints = slash === null ? [] : commands.filter((c) => c.startsWith(slash)).slice(0, 6);

  const submit = () => {
    const body = text.trim();
    if (!body) return;
    setText("");
    store.setDraft(k, "");
    void store.send(k, body);
  };

  const connLabel = isCloud ? "cloud" : connId;

  return (
    <div className="composer">
      {hints.length > 0 ? (
        <div className="composer__hints">
          {hints.map((c, i) => (
            <button
              key={c}
              type="button"
              className={cx("hint", i === hintIdx && "hint--on")}
              onMouseEnter={() => setHintIdx(i)}
              onClick={() => {
                setText(`/${c} `);
                ta.current?.focus();
              }}
            >
              /{c}
            </button>
          ))}
        </div>
      ) : null}
      <textarea
        ref={ta}
        className="composer__input"
        value={text}
        rows={2}
        spellCheck={false}
        placeholder={
          running ? "đang chạy turn — Enter để xếp lệnh tiếp theo…" : "Nhắn cho agent… (Enter gửi, Shift+Enter xuống dòng)"
        }
        onChange={(e) => {
          setText(e.target.value);
          store.setDraft(k, e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
            return;
          }
          if (e.key === "Escape" && hints.length > 0) {
            e.preventDefault();
            setText("");
          }
        }}
      />
      <div className="composer__row">
        <div className="composer__opts">
          {options.length === 0 ? (
            <span className="composer__pending">chưa có configOptions từ CLI…</span>
          ) : (
            options.map((o) => <OptionControl key={o.id} k={k} o={o} />)
          )}
        </div>
        <div className="composer__actions">
          {running ? (
            <button type="button" className="btn btn--danger" onClick={() => void store.cancel(k)}>
              Huỷ turn
            </button>
          ) : null}
          <button type="button" className="btn btn--primary" onClick={submit} disabled={text.trim().length === 0}>
            Gửi <kbd>↵</kbd>
          </button>
        </div>
      </div>
      <div className="composer__meta">
        <span>{connLabel}</span>
        <span title={view?.meta?.cwd ?? ""}>{view?.meta?.cwd ?? "không rõ cwd"}</span>
        {isCloud ? <span>cloud: không hỗ trợ huỷ giữa turn</span> : null}
      </div>
    </div>
  );
}
