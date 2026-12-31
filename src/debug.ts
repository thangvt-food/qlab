// Cầu nối debug. Chỉ được cài khi app chạy với QLAB_DEBUG=1 và cổng HTTP phía Rust
// chỉ bind 127.0.0.1. Đây là đường duy nhất để lái UI từ ngoài: Wayland thuần
// không nhận inject chuột, nên mọi click/typing đều phải đi qua đây.
import { invoke } from "@tauri-apps/api/core";
import { cmd, inTauri } from "./api";
import { store } from "./store";

function send(obj: unknown): void {
  let msg: string;
  try {
    msg = JSON.stringify(obj);
  } catch {
    msg = `{"unserializable":${String(obj)}}`;
  }
  invoke("debug_out", { msg }).catch(() => {});
}

function one<T extends Element>(sel: string): T | null {
  return document.querySelector(sel) as T | null;
}

function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function setSelect(el: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

const bridge = {
  state: () => send(store.debugState()),
  ping: () => send({ pong: true, title: document.title }),
  text: (sel: string) => send({ sel, text: one(sel)?.textContent?.slice(0, 800) ?? null }),
  rect: (sel: string) => {
    const r = one(sel)?.getBoundingClientRect();
    send({ sel, rect: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null });
  },
  list: (sel: string) =>
    send({ sel, items: [...document.querySelectorAll(sel)].map((e) => e.textContent?.trim().slice(0, 80) ?? "") }),
  click: (sel: string) => {
    const el = one<HTMLElement>(sel);
    if (!el) {
      send({ click: sel, ok: false });
      return;
    }
    el.scrollIntoView({ block: "center" });
    el.focus();
    el.click();
    send({ click: sel, ok: true, tag: el.tagName });
  },
  fill: (sel: string, value: string) => {
    const el = one<HTMLInputElement | HTMLTextAreaElement>(sel);
    if (!el) {
      send({ fill: sel, ok: false });
      return;
    }
    el.focus();
    setValue(el, value);
    send({ fill: sel, ok: true, len: el.value.length });
  },
  pick: (sel: string, value: string) => {
    const el = one<HTMLSelectElement>(sel);
    if (!el) {
      send({ pick: sel, ok: false });
      return;
    }
    setSelect(el, value);
    send({ pick: sel, ok: true, now: el.value });
  },
  options: (sel: string) => {
    const el = one<HTMLSelectElement>(sel);
    send({ sel, values: el ? [...el.options].map((o) => o.value) : null, current: el?.value ?? null });
  },
  press: (sel: string, key: string, mods?: string[]) => {
    const el = one<HTMLElement>(sel) ?? document.body;
    el.focus();
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ctrlKey: mods?.includes("ctrl") ?? false,
        shiftKey: mods?.includes("shift") ?? false,
        altKey: mods?.includes("alt") ?? false,
      }),
    );
    send({ press: sel, key, ok: true });
  },
  call: (command: string, args?: Record<string, unknown>) => {
    invoke(command, args).then(
      (r) => send({ command, ok: true, result: r }),
      (e) => send({ command, ok: false, error: String(e) }),
    );
  },
};

export async function installDebugBridge(): Promise<void> {
  if (!inTauri()) return;
  const on = await cmd.debugEnabled().catch(() => false);
  if (!on) return;
  (window as Window & { __qlabDebug?: typeof bridge }).__qlabDebug = bridge;
  send({ bridge: "ready" });
}
