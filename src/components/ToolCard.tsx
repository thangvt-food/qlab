// Tool call card: header, diff viewer, console output, raw payloads behind a disclosure.
import { useState, type ReactNode } from "react";
import type { ToolCallView, ToolDiff } from "../types";
import { copyText, cx } from "./common";
import { shortId } from "../store";

const KIND_LABEL: Record<string, string> = {
  read: "đọc",
  edit: "sửa",
  delete: "xoá",
  move: "dời",
  search: "tìm",
  execute: "chạy",
  think: "suy nghĩ",
  fetch: "tải",
  other: "khác",
};

const STATUS_LABEL: Record<ToolCallView["status"], string> = {
  pending: "chờ",
  in_progress: "đang chạy",
  completed: "xong",
  failed: "lỗi",
};

type Row = { t: "+" | "-" | " "; s: string };

/** Line diff by trimming the common prefix/suffix: honest, cheap, no LCS library. */
function diffRows(oldText: string | null, newText: string): Row[] {
  const a = oldText && oldText.length ? oldText.split("\n") : [];
  const b = newText && newText.length ? newText.split("\n") : [];
  if (a.length === b.length && a.join("\n") === b.join("\n")) return [];
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s += 1;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) {
    ea -= 1;
    eb -= 1;
  }
  const rows: Row[] = [];
  const ctx = 3;
  for (let i = Math.max(0, s - ctx); i < s; i++) rows.push({ t: " ", s: a[i] });
  for (let i = s; i < ea; i++) rows.push({ t: "-", s: a[i] });
  for (let i = s; i < eb; i++) rows.push({ t: "+", s: b[i] });
  const tail = Math.min(a.length, b.length);
  for (let i = ea; i < Math.min(ea + ctx, tail); i++) rows.push({ t: " ", s: b[i] });
  return rows;
}

function DiffBlock({ diff }: { diff: ToolDiff }) {
  const [all, setAll] = useState(false);
  const rows = diffRows(diff.oldText, diff.newText);
  const shown = all ? rows : rows.slice(0, 60);
  const added = rows.filter((r) => r.t === "+").length;
  const removed = rows.filter((r) => r.t === "-").length;
  return (
    <div className="diff">
      <div className="diff__head">
        <span className="diff__change">{diff.change === "add" ? "mới" : diff.change === "delete" ? "xoá" : "sửa"}</span>
        <button
          type="button"
          className="diff__path"
          title={`${diff.path} — nhấn để chép`}
          onClick={() => void copyText(diff.path)}
        >
          {diff.path}
        </button>
        <span className="diff__stat">
          <em className="add">+{added}</em> <em className="del">-{removed}</em>
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="diff__empty">Không có thay đổi dòng nào.</p>
      ) : (
        <div className="diff__rows">
          {shown.map((r, i) => (
            <div key={i} className={cx("drow", r.t === "+" ? "drow--add" : r.t === "-" ? "drow--del" : "drow--ctx")}>
              <span className="drow__sign">{r.t}</span>
              <span className="drow__text">{r.s}</span>
            </div>
          ))}
          {!all && rows.length > shown.length ? (
            <button type="button" className="btn btn--tiny" onClick={() => setAll(true)}>
              +{rows.length - shown.length} dòng nữa
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

function Disclosure({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="disc">
      <button type="button" className="disc__toggle" onClick={() => setOpen(!open)}>
        {open ? "▾" : "▸"} {label}
      </button>
      {open ? <div className="disc__body">{children}</div> : null}
    </div>
  );
}

function PreBlock({ text }: { text: string }) {
  return (
    <div className="prewrap">
      <pre className="pre">{text}</pre>
      <button type="button" className="btn btn--tiny prewrap__copy" onClick={() => void copyText(text)}>
        Chép
      </button>
    </div>
  );
}

export function ToolCard({
  tool,
  defaultOpen,
  dense,
}: {
  tool: ToolCallView;
  defaultOpen?: boolean;
  dense?: boolean;
}) {
  const [open, setOpen] = useState<boolean>(
    defaultOpen ?? (tool.status === "in_progress" || tool.status === "failed"),
  );
  const busy = tool.status === "in_progress" || tool.status === "pending";
  const dur =
    tool.endedAt && tool.startedAt ? `${Math.max(0, Math.round((tool.endedAt - tool.startedAt) / 100) / 10)}s` : "";
  const out = tool.output.join("\n\n");
  return (
    <div className={cx("tool", `tool--${tool.status}`, dense && "tool--dense")}>
      <div className="tool__head">
        <button type="button" className="tool__twist" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? "▾" : "▸"}
        </button>
        {tool.kind ? <span className="chip chip--kind">{KIND_LABEL[tool.kind] ?? tool.kind}</span> : null}
        <span className="tool__title" title={tool.title}>
          {tool.title}
        </span>
        <span className={cx("chip", `chip--${tool.status}`)}>
          {busy ? <span className="spin" aria-hidden="true" /> : null}
          {STATUS_LABEL[tool.status]}
        </span>
        {dur ? <span className="tool__dur">{dur}</span> : null}
        {tool.toolName ? <span className="tool__name">{tool.toolName}</span> : null}
      </div>
      {open ? (
        <div className="tool__body">
          {tool.locations.length > 0 ? (
            <div className="tool__locs">
              {tool.locations.map((l, i) => (
                <button
                  key={i}
                  type="button"
                  className="loc"
                  title={`${l} — nhấn để chép`}
                  onClick={() => void copyText(l)}
                >
                  {l}
                </button>
              ))}
            </div>
          ) : null}
          {tool.diffs.length > 0 ? tool.diffs.map((d, i) => <DiffBlock key={`${d.path}-${i}`} diff={d} />) : null}
          {out ? (
            <Disclosure label={`Console (${tool.output.length})`}>
              <PreBlock text={out} />
            </Disclosure>
          ) : null}
          {tool.rawInput ? (
            <Disclosure label="rawInput">
              <PreBlock text={tool.rawInput} />
            </Disclosure>
          ) : null}
          {tool.rawOutput ? (
            <Disclosure label="rawOutput">
              <PreBlock text={tool.rawOutput} />
            </Disclosure>
          ) : null}
          {!dense ? <p className="tool__id">id {shortId(tool.id, 12)}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
