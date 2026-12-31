#!/usr/bin/env python3
"""Drive `qoder --acp` over stdio and record every frame, so the Rust client is
written against captured fixtures instead of guesses.

Usage: python3 -I tools/acp_probe.py --cwd /tmp/acp-spike --out tools/fixtures
"""
import argparse
import itertools
import json
import os
import subprocess
import sys
import threading
import time
from queue import Empty, Queue


class Conn:
    def __init__(self, argv, permission_policy, log):
        self.proc = subprocess.Popen(
            argv,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
        )
        self.log = log
        self.q = Queue()
        self.ids = itertools.count(1)
        self.lock = threading.Lock()
        self.permission_policy = permission_policy
        self.permissions_seen = []
        self.live_updates = []
        threading.Thread(target=self._reader, daemon=True).start()

    def _reader(self):
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            self.q.put(line)

    def _write(self, obj):
        with self.lock:
            self.proc.stdin.write((json.dumps(obj, separators=(",", ":")) + "\n").encode())
            self.proc.stdin.flush()
        self.log.write(json.dumps({"dir": "->", **obj}) + "\n")
        self.log.flush()

    def request(self, method, params, timeout=60):
        rid = next(self.ids)
        self._write({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        return self._await(rid, timeout)

    def notify(self, method, params):
        self._write({"jsonrpc": "2.0", "method": method, "params": params})

    def _await(self, rid, timeout):
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                line = self.q.get(timeout=0.5)
            except Empty:
                if self.proc.poll() is not None:
                    raise SystemExit(f"child exited early rc={self.proc.returncode}")
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                print(f"  ! non-JSON line: {line[:200]!r}", file=sys.stderr)
                continue
            self.log.write(json.dumps({"dir": "<-", **msg}) + "\n")
            self.log.flush()
            if "id" in msg and "method" in msg:
                self._handle_server_request(msg)
            elif msg.get("method") == "session/update":
                self.live_updates.append(msg["params"])
            elif msg.get("id") == rid:
                return msg
            elif "id" in msg:
                print(f"  ! unmatched response id={msg['id']}", file=sys.stderr)
        raise TimeoutError(f"no response to id={rid} ({method_hint(rid)}) within {timeout}s")

    def _handle_server_request(self, msg):
        method = msg["method"]
        rid = msg["id"]
        if method == "session/request_permission":
            p = msg["params"]
            opts = p.get("options", [])
            self.permissions_seen.append({"toolCall": p.get("toolCall"), "options": opts})
            kind_want = {"allow": "allow_once", "deny": "reject_once"}.get(
                self.permission_policy, "allow_once"
            )
            chosen = next(
                (o for o in opts if o.get("kind") == kind_want),
                next((o for o in opts if o.get("kind") == "reject_once"), None),
            )
            print(f"  * permission request: {p.get('toolCall', {}).get('title')!r} -> {chosen}")
            self._write(
                {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "result": {
                        "outcome": {"outcome": "selected", "optionId": chosen["optionId"]}
                        if chosen
                        else {"outcome": "cancelled"}
                    },
                }
            )
        elif method == "session/update":
            pass
        else:
            print(f"  * unhandled server request: {method}", file=sys.stderr)
            self._write(
                {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "error": {"code": -32601, "message": "unsupported by probe"},
                }
            )

    def drain_updates(self, seconds, sink):
        deadline = time.time() + seconds
        while time.time() < deadline:
            try:
                line = self.q.get(timeout=0.3)
            except Empty:
                continue
            msg = json.loads(line)
            self.log.write(json.dumps({"dir": "<-", **msg}) + "\n")
            self.log.flush()
            if msg.get("method") == "session/update":
                sink.append(msg["params"])
            elif "id" in msg and "method" in msg:
                self._handle_server_request(msg)

    def kill(self):
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        self.proc.kill()
        self.proc.wait(timeout=5)


def method_hint(rid):
    return f"request {rid}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--qoder", default=os.path.expanduser("~/.qoder/entry/qoder"))
    ap.add_argument("--cwd", default="/tmp/acp-spike")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "fixtures"))
    ap.add_argument("--prompt", default="Create the file probe.txt containing the word hi, then run `pwd`.")
    ap.add_argument("--permission", choices=["allow", "deny"], default="allow")
    ap.add_argument("--capabilities", default="{}", help="JSON for clientCapabilities")
    ap.add_argument("--skip-prompt", action="store_true")
    ap.add_argument("--load-session", action="store_true", help="also exercise session/load on the new id")
    ap.add_argument("--timeout", type=int, default=180)
    args = ap.parse_args()

    os.makedirs(args.out, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    log_path = os.path.join(args.out, f"frames-{stamp}.jsonl")
    summary = {}

    with open(log_path, "w", encoding="utf-8") as log:
        conn = Conn([args.qoder, "--acp"], args.permission, log)

        init = conn.request(
            "initialize",
            {"protocolVersion": 1, "clientCapabilities": json.loads(args.capabilities)},
            timeout=60,
        )
        caps = init.get("result", {}).get("agentCapabilities", {})
        summary["protocolVersion"] = init.get("result", {}).get("protocolVersion")
        summary["authMethods"] = [
            m.get("id") for m in init.get("result", {}).get("authMethods", [])
        ]
        summary["agentInfo"] = init.get("result", {}).get("agentInfo")
        summary["loadSession"] = caps.get("loadSession")
        summary["sessionCapabilities"] = sorted((caps.get("sessionCapabilities") or {}).keys())
        summary["promptCapabilities"] = sorted((caps.get("promptCapabilities") or {}).keys())
        print("initialize ->", json.dumps(init.get("result", {}))[:400])

        new = conn.request(
            "session/new", {"cwd": args.cwd, "mcpServers": []}, timeout=120
        )
        print("session/new ->", json.dumps(new)[:600])
        res = new.get("result", {})
        session_id = res.get("sessionId")
        summary["sessionNewKeys"] = sorted(res.keys())
        summary["configOptions"] = [
            {"id": c.get("id"), "category": c.get("category"), "type": c.get("type"),
             "options": [o.get("value") for o in c.get("options", [])]}
            for c in res.get("configOptions", [])
        ]
        summary["models"] = [m.get("modelId") for m in res.get("models", {}).get("availableModels", [])]
        summary["modes"] = [m.get("id") for m in res.get("modes", {}).get("availableModes", [])]
        if not session_id:
            summary["error"] = "session/new returned no sessionId"
        updates = []

        if session_id and not args.skip_prompt:
            turn = conn.request(
                "session/prompt",
                {
                    "sessionId": session_id,
                    "prompt": [{"type": "text", "text": args.prompt}],
                },
                timeout=args.timeout,
            )
            conn.drain_updates(2, updates)
            tr = turn.get("result", {})
            summary["promptKeys"] = sorted(tr.keys())
            summary["stopReason"] = tr.get("stopReason")
            summary["usage"] = tr.get("usage")
            summary["turnError"] = turn.get("error")
        else:
            conn.drain_updates(3, updates)

        summary["updateKinds"] = sorted(
            {u.get("update", {}).get("sessionUpdate") for u in updates}
        )
        summary["toolCalls"] = [
            {"status": u["update"].get("status"), "kind": u["update"].get("kind"),
             "keys": sorted(u["update"].keys())}
            for u in updates
            if u.get("update", {}).get("sessionUpdate", "").startswith("tool_call")
        ]
        summary["permissions"] = [
            {"optionIds": [o.get("optionId") for o in p["options"]],
             "optionKinds": [o.get("kind") for o in p["options"]],
             "toolCallKeys": sorted((p.get("toolCall") or {}).keys())}
            for p in conn.permissions_seen
        ]
        probe_file = os.path.join(args.cwd, "probe.txt")
        summary["writeToolWorked"] = os.path.exists(probe_file)

        lst = conn.request("session/list", {}, timeout=60)
        lr = lst.get("result", {})
        rows = lr.get("sessions", [])
        summary["listNoCwd"] = {"count": len(rows), "sample": rows[:2], "keys": sorted(rows[0].keys()) if rows else []}
        lst2 = conn.request("session/list", {"cwd": args.cwd}, timeout=60)
        rows2 = lst2.get("result", {}).get("sessions", [])
        summary["listWithCwd"] = {"count": len(rows2), "sample": rows2[:2]}

        if session_id and args.load_session:
            loaded = conn.request(
                "session/load",
                {"sessionId": session_id, "cwd": args.cwd, "mcpServers": []},
                timeout=120,
            )
            summary["loadKeys"] = sorted((loaded.get("result") or loaded.get("error") or {}).keys())
            late = []
            conn.drain_updates(5, late)
            summary["loadReplayKinds"] = sorted({u.get("update", {}).get("sessionUpdate") for u in late})

        conn.kill()

    with open(os.path.join(args.out, f"summary-{stamp}.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2, ensure_ascii=False)
    print(json.dumps(summary, indent=2, ensure_ascii=False)[:4000])
    print(f"\nframes: {log_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
