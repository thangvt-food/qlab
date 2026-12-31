// Dependency-free markdown-lite for agent output. Builds React nodes only —
// no dangerouslySetInnerHTML anywhere, so streamed text cannot inject markup.
import { useState, type ReactNode } from "react";
import { copyText } from "./common";

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w.+-]*)\s*$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET = /^\s*([-*+])\s+/;
const NUMBERED = /^\s*(\d+)[.)]\s+/;
const RULE = /^\s*([-*_])\s*(?:\1\s*){2,}$/;
const INLINE =
  /`([^`\n]+)`|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|\*([^*\n]+?)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g;

/** Non-participating capture groups are undefined at runtime but typed string. */
function cap(m: RegExpExecArray, i: number): string | undefined {
  return i < m.length ? m[i] : undefined;
}

function inline(src: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let k = 0;
  INLINE.lastIndex = 0;
  let m: RegExpExecArray | null = INLINE.exec(src);
  while (m !== null) {
    if (m.index > last) nodes.push(src.slice(last, m.index));
    const code = cap(m, 1);
    const boldA = cap(m, 2);
    const boldB = cap(m, 3);
    const em = cap(m, 4);
    const linkText = cap(m, 5);
    const linkHref = cap(m, 6);
    if (code !== undefined) nodes.push(<code key={k++} className="md-icode">{code}</code>);
    else if (boldA !== undefined || boldB !== undefined)
      nodes.push(<strong key={k++}>{boldA ?? boldB}</strong>);
    else if (em !== undefined) nodes.push(<em key={k++}>{em}</em>);
    else if (linkText !== undefined && linkHref !== undefined)
      nodes.push(
        <a key={k++} className="md-link" href={linkHref} target="_blank" rel="noreferrer noopener">
          {linkText}
        </a>,
      );
    last = m.index + m[0].length;
    m = INLINE.exec(src);
  }
  if (last < src.length) nodes.push(src.slice(last));
  return nodes;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="md-code">
      <div className="md-code__bar">
        <span className="md-code__lang">{lang || "code"}</span>
        <button
          type="button"
          className="btn btn--tiny"
          onClick={() => {
            void copyText(code).then((ok) => {
              if (ok) {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1400);
              }
            });
          }}
        >
          {copied ? "Đã chép" : "Chép"}
        </button>
      </div>
      <pre className="md-code__pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function Heading({ level, children }: { level: number; children: ReactNode[] }) {
  if (level === 1) return <h1 className="md-h md-h1">{children}</h1>;
  if (level === 2) return <h2 className="md-h md-h2">{children}</h2>;
  if (level === 3) return <h3 className="md-h md-h3">{children}</h3>;
  return <h4 className="md-h md-h4">{children}</h4>;
}

export function renderMarkdown(src: string): ReactNode[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const lang = fence[2];
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !new RegExp(`^\\s*\\${marker}{3,}\\s*$`).test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      i += 1; // closing fence (absent while streaming — body is the remainder)
      out.push(<CodeBlock key={key++} lang={lang} code={body.join("\n")} />);
      continue;
    }

    if (line.trim() === "") {
      i += 1;
      continue;
    }

    if (RULE.test(line)) {
      out.push(<hr key={key++} className="md-rule" />);
      i += 1;
      continue;
    }

    const head = HEADING.exec(line);
    if (head) {
      out.push(
        <Heading key={key++} level={head[1].length}>
          {inline(head[2])}
        </Heading>,
      );
      i += 1;
      continue;
    }

    if (BULLET.test(line) || NUMBERED.test(line)) {
      const ordered = NUMBERED.test(line);
      const items: ReactNode[] = [];
      let sk = 0;
      while (i < lines.length) {
        const l = lines[i];
        const stripped = l.replace(BULLET, "").replace(NUMBERED, "");
        if (l.trim() === "" || !(BULLET.test(l) || NUMBERED.test(l))) break;
        items.push(<li key={sk++}>{inline(stripped)}</li>);
        i += 1;
      }
      out.push(ordered ? <ol key={key++} className="md-list">{items}</ol> : <ul key={key++} className="md-list">{items}</ul>);
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoted.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      out.push(
        <blockquote key={key++} className="md-quote">
          {inline(quoted.join(" "))}
        </blockquote>,
      );
      continue;
    }

    const para: string[] = [];
    while (i < lines.length) {
      const l = lines[i];
      if (l.trim() === "" || FENCE.test(l) || HEADING.test(l) || BULLET.test(l) || NUMBERED.test(l)) break;
      para.push(l);
      i += 1;
    }
    out.push(
      <p key={key++} className="md-p">
        {inline(para.join("\n"))}
      </p>,
    );
  }

  return out;
}

export function Markdown({ text }: { text: string }) {
  return <div className="md">{renderMarkdown(text)}</div>;
}
