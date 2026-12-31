// Small shared primitives: formatting, the connection dot, modal shell, error boundary.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportError } from "../api";
import type { ConnState } from "../types";

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter((p): p is string => typeof p === "string" && p.length > 0).join(" ");
}

export const CONN_LABEL: Record<ConnState, string> = {
  idle: "chưa kết nối",
  connecting: "đang kết nối",
  ready: "sẵn sàng",
  reconnecting: "đang thử lại",
  error: "lỗi",
  closed: "đã đóng",
};

export function StateDot({ state }: { state: ConnState }) {
  return (
    <span
      className={cx("dot", `dot--${state}`)}
      role="img"
      aria-label={CONN_LABEL[state]}
      title={CONN_LABEL[state]}
    />
  );
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function Modal(props: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  width?: number;
}) {
  return (
    <div
      className="modal-scrim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
        style={props.width ? { width: `${props.width}px` } : undefined}
      >
        <header className="modal-head">
          <h2 className="modal-title">{props.title}</h2>
          <button type="button" className="btn btn--ghost" onClick={props.onClose}>
            Đóng <kbd>Esc</kbd>
          </button>
        </header>
        <div className="modal-body">{props.children}</div>
      </div>
    </div>
  );
}

interface BoundaryProps {
  children: ReactNode;
  label: string;
}

interface BoundaryState {
  error: string | null;
}

export class ErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(e: unknown): BoundaryState {
    return { error: e instanceof Error ? e.message : String(e) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportError(`[qlab:${this.props.label}] ${error.message}${info.componentStack ?? ""}`);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="pane-error">
          <p className="pane-error__title">{this.props.label} gặp lỗi hiển thị</p>
          <p className="pane-error__body">{this.state.error}</p>
          <button
            type="button"
            className="btn"
            onClick={() => this.setState({ error: null })}
          >
            Thử lại
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export function Badge({ n, tone }: { n: number; tone: "warn" | "run" | "muted" }) {
  if (n <= 0) return null;
  return <span className={cx("badge", `badge--${tone}`)}>{n}</span>;
}
