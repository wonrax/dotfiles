#!/usr/bin/env python3
"""Tailscale HTTP bridge for Apple Shortcuts -> Hermes."""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import sys
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HOST = os.environ.get("WATCH_BRIDGE_HOST", "0.0.0.0")
PORT = int(os.environ.get("WATCH_BRIDGE_PORT", "8787"))
WORKSPACE = Path(os.environ.get("WATCH_BRIDGE_WORKSPACE", "/var/lib/hermes/workspace"))
TOKEN_PATH = Path(os.environ.get("WATCH_BRIDGE_TOKEN_PATH", str(WORKSPACE / "watch-bridge" / ".token")))
HERMES_HOME = Path(os.environ.get("HERMES_HOME", "/var/lib/hermes/.hermes"))
ENV_PATH = HERMES_HOME / ".env"
SESSIONS_PATH = HERMES_HOME / "sessions" / "sessions.json"
HERMES_BIN = os.environ.get("WATCH_BRIDGE_HERMES_BIN", "/run/current-system/sw/bin/hermes")
TELEGRAM_CHAT_ID = os.environ.get("WATCH_BRIDGE_TG_CHAT_ID", "")
SESSION_KEY = os.environ.get("WATCH_BRIDGE_SESSION_KEY", "")
HERMES_LOCK = threading.Lock()


def resolve_active_session_id() -> str:
    if not SESSION_KEY or not SESSIONS_PATH.exists():
        return ""
    try:
        data = json.loads(SESSIONS_PATH.read_text())
        entry = data.get(SESSION_KEY)
        if isinstance(entry, dict):
            return str(entry.get("session_id") or "").strip()
    except Exception:
        pass
    return ""


def load_tg_bot_token() -> str:
    env_tok = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    if env_tok:
        return env_tok
    if ENV_PATH.exists():
        for line in ENV_PATH.read_text().splitlines():
            line = line.strip()
            if line.startswith("TELEGRAM_BOT_TOKEN="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    return ""


def load_or_create_token() -> str:
    if TOKEN_PATH.exists():
        tok = TOKEN_PATH.read_text().strip()
        if tok:
            return tok
    tok = secrets.token_urlsafe(24)
    TOKEN_PATH.parent.mkdir(parents=True, exist_ok=True)
    TOKEN_PATH.write_text(tok + "\n")
    TOKEN_PATH.chmod(0o600)
    return tok


TOKEN = load_or_create_token()
TG_BOT_TOKEN = load_tg_bot_token()


def mirror_to_telegram(prompt_text: str, reply_text: str = "", device: str = "") -> None:
    if not TELEGRAM_CHAT_ID or not TG_BOT_TOKEN:
        return
    label = f"⚡ shortcut ({device})" if device else "⚡ shortcut"
    body = f"{label}: {prompt_text}\n\n{reply_text}" if reply_text else f"{label}: {prompt_text}"
    payload = json.dumps(
        {
            "chat_id": TELEGRAM_CHAT_ID,
            "text": body,
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendMessage",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            resp.read()
    except Exception as exc:
        sys.stderr.write(f"[watch-bridge] telegram mirror failed: {exc}\n")
        sys.stderr.flush()


class WatchHandler(BaseHTTPRequestHandler):
    def _send(self, code: int, body: str) -> None:
        data = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _authorized(self) -> bool:
        auth = self.headers.get("Authorization", "").strip()
        if auth == f"Bearer {TOKEN}":
            return True
        if self.headers.get("X-Watch-Token", "").strip() == TOKEN:
            return True
        qs = parse_qs(urlparse(self.path).query)
        return qs.get("token", [""])[0].strip() == TOKEN

    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if path == "/health":
            self._send(200, "ok\n")
            return
        self._send(404, "not found\n")

    def do_POST(self) -> None:
        path = urlparse(self.path).path
        if path != "/ask":
            self._send(404, "not found\n")
            return
        if not self._authorized():
            self._send(401, "unauthorized\n")
            return

        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8", errors="replace").strip()
        text = raw
        device = ""
        if raw.startswith("{"):
            try:
                obj = json.loads(raw)
                text = str(obj.get("text") or obj.get("prompt") or "").strip()
                device = str(
                    obj.get("device") or obj.get("device_model") or obj.get("model") or ""
                ).strip()
            except json.JSONDecodeError:
                pass

        if not text:
            self._send(400, "empty prompt\n")
            return

        source_label = f"Apple Shortcut ({device})" if device else "Apple Shortcut"
        prompt = (
            f"[{source_label}: reply concisely in plain text; "
            "carry out requested tool actions directly.]\n\n"
            f"{text}"
        )

        def run_hermes(session_id: str) -> subprocess.CompletedProcess[str]:
            if session_id:
                cmd = [HERMES_BIN, "chat", "-Q", "--resume", session_id, "-q", prompt]
            else:
                cmd = [HERMES_BIN, "--reasoning", "low", "-z", prompt]
            return subprocess.run(
                cmd,
                cwd=str(WORKSPACE),
                capture_output=True,
                text=True,
                timeout=90,
            )

        resumed = False
        try:
            with HERMES_LOCK:
                sid = resolve_active_session_id()
                if sid:
                    resumed = True
                    threading.Thread(
                        target=mirror_to_telegram,
                        args=(text, "", device),
                        daemon=True,
                    ).start()
                proc = run_hermes(sid)
                if sid and proc.returncode != 0 and "No session found" in (proc.stderr or ""):
                    resumed = False
                    proc = run_hermes("")
        except subprocess.TimeoutExpired:
            self._send(504, "timed out waiting for hermes\n")
            return
        except Exception as exc:
            self._send(500, f"error: {exc}\n")
            return

        reply = proc.stdout.strip()
        if proc.returncode != 0 and not reply:
            err = (proc.stderr or "hermes failed").strip().splitlines()[-1]
            self._send(502, f"hermes error: {err}\n")
            return

        final_reply = reply or "(empty reply)"
        if not resumed:
            threading.Thread(
                target=mirror_to_telegram,
                args=(text, final_reply, device),
                daemon=True,
            ).start()
        self._send(200, final_reply + "\n")

    def log_message(self, fmt: str, *args: object) -> None:
        sys.stderr.write(f"[watch-bridge] {self.address_string()} - {fmt % args}\n")
        sys.stderr.flush()


if __name__ == "__main__":
    server = ThreadingHTTPServer((HOST, PORT), WatchHandler)
    print(f"watch-bridge listening on http://{HOST}:{PORT}", flush=True)
    server.serve_forever()
