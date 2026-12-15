#!/usr/bin/env python3
"""Tailscale HTTP bridge for Apple Shortcuts -> Moltis."""

from __future__ import annotations

import json
import os
import secrets
import sqlite3
import sys
import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HOST = os.environ.get("WATCH_BRIDGE_HOST", "0.0.0.0")
PORT = int(os.environ.get("WATCH_BRIDGE_PORT", "8788"))
WORKSPACE = Path(os.environ.get("WATCH_BRIDGE_WORKSPACE", "/var/lib/moltis/workspace"))
DATA_DIR = Path(os.environ.get("MOLTIS_DATA_DIR", "/var/lib/moltis/data"))
TOKEN_PATH = Path(os.environ.get("WATCH_BRIDGE_TOKEN_PATH", str(WORKSPACE / "watch-bridge" / ".token")))
API_KEY_PATH = Path(os.environ.get("WATCH_BRIDGE_MOLTIS_API_KEY_PATH", "/var/lib/moltis/watch-bridge/moltis-api.key"))
MOLTIS_RPC_URL = os.environ.get("WATCH_BRIDGE_MOLTIS_RPC_URL", "http://127.0.0.1:9119/api/rpc")
TELEGRAM_CHAT_ID = os.environ.get("WATCH_BRIDGE_TG_CHAT_ID", "")
TELEGRAM_THREAD_ID = os.environ.get("WATCH_BRIDGE_TG_THREAD_ID", "1")
TELEGRAM_ACCOUNT_ID = os.environ.get("WATCH_BRIDGE_TG_ACCOUNT_ID", "pumpkin")
TELEGRAM_PROXY_URL = os.environ.get("WATCH_BRIDGE_TG_PROXY_URL", "")
TG_BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
TURN_LOCK = threading.Lock()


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


def load_moltis_api_key() -> str:
    env_key = os.environ.get("MOLTIS_API_KEY", "").strip()
    if env_key:
        return env_key
    if API_KEY_PATH.exists():
        return API_KEY_PATH.read_text().strip()
    return ""


TOKEN = load_or_create_token()


def resolve_active_session_key() -> str:
    db_path = DATA_DIR / "moltis.db"
    if db_path.exists() and TELEGRAM_CHAT_ID:
        try:
            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
            row = conn.execute(
                "SELECT session_key FROM channel_sessions "
                "WHERE channel_type = 'telegram' AND chat_id = ? AND thread_id = ? "
                "ORDER BY updated_at DESC LIMIT 1",
                (TELEGRAM_CHAT_ID, TELEGRAM_THREAD_ID),
            ).fetchone()
            if not row:
                row = conn.execute(
                    "SELECT session_key FROM channel_sessions "
                    "WHERE channel_type = 'telegram' AND chat_id = ? "
                    "ORDER BY updated_at DESC LIMIT 1",
                    (TELEGRAM_CHAT_ID,),
                ).fetchone()
            if not row:
                # Before the first /new, Moltis stores the active Telegram session
                # directly under sessions.key without a channel_sessions override row.
                base_key = f"telegram:{TELEGRAM_ACCOUNT_ID}:{TELEGRAM_CHAT_ID}"
                thread_key = f"{base_key}:{TELEGRAM_THREAD_ID}"
                row = conn.execute(
                    "SELECT key FROM sessions WHERE key IN (?, ?) "
                    "ORDER BY updated_at DESC LIMIT 1",
                    (base_key, thread_key),
                ).fetchone()
            conn.close()
            if row and row[0]:
                return str(row[0]).strip()
        except Exception as exc:
            sys.stderr.write(f"[watch-bridge] session lookup failed: {exc}\n")
            sys.stderr.flush()
    if TELEGRAM_CHAT_ID:
        if TELEGRAM_THREAD_ID in ("", "1"):
            return f"telegram:{TELEGRAM_ACCOUNT_ID}:{TELEGRAM_CHAT_ID}"
        return f"telegram:{TELEGRAM_ACCOUNT_ID}:{TELEGRAM_CHAT_ID}:{TELEGRAM_THREAD_ID}"
    return "main"


def extract_reply_text(rpc_resp: dict) -> str:
    payload = rpc_resp.get("payload")
    if isinstance(payload, dict):
        for key in ("text", "reply", "content", "message", "output"):
            val = payload.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        # Handle nested message object
        msg = payload.get("message")
        if isinstance(msg, dict) and isinstance(msg.get("content"), str):
            return msg["content"].strip()
    elif isinstance(payload, str) and payload.strip():
        return payload.strip()
    return ""


def call_moltis_sync(prompt: str, session_key: str) -> str:
    api_key = load_moltis_api_key()
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    body = json.dumps(
        {
            "id": f"watch-{secrets.token_hex(4)}",
            "method": "chat.send_sync",
            "params": {
                "text": prompt,
                "_session_key": session_key,
            },
        }
    ).encode("utf-8")

    # Never route local loopback RPC through any inherited HTTP_PROXY.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(MOLTIS_RPC_URL, data=body, headers=headers, method="POST")
    with opener.open(req, timeout=90) as resp:
        raw = json.loads(resp.read().decode("utf-8"))

    if raw.get("ok") is False:
        err = raw.get("error")
        msg = err.get("message") if isinstance(err, dict) else str(err)
        raise RuntimeError(msg or "moltis rpc failed")

    reply = extract_reply_text(raw)
    if reply:
        return reply

    # Fallback: read the latest assistant message from chat.history if send_sync omitted text.
    hist_body = json.dumps(
        {
            "id": f"watch-h-{secrets.token_hex(4)}",
            "method": "chat.history",
            "params": {"_session_key": session_key},
        }
    ).encode("utf-8")
    hreq = urllib.request.Request(MOLTIS_RPC_URL, data=hist_body, headers=headers, method="POST")
    with opener.open(hreq, timeout=15) as resp:
        hraw = json.loads(resp.read().decode("utf-8"))
    msgs = hraw.get("payload")
    if isinstance(msgs, dict):
        msgs = msgs.get("messages", [])
    if isinstance(msgs, list):
        for item in reversed(msgs):
            if isinstance(item, dict) and item.get("role") == "assistant":
                content = item.get("content")
                if isinstance(content, str) and content.strip():
                    return content.strip()
    return "(empty reply)"


def mirror_to_telegram(prompt_text: str, reply_text: str = "", device: str = "") -> None:
    if not TELEGRAM_CHAT_ID or not TG_BOT_TOKEN:
        return
    label = f"⚡ shortcut ({device})" if device else "⚡ shortcut"
    body = f"{label}: {prompt_text}\n\n{reply_text}" if reply_text else f"{label}: {prompt_text}"
    msg: dict[str, object] = {
        "chat_id": TELEGRAM_CHAT_ID,
        "text": body[:4000],
    }
    # Telegram rejects message_thread_id=1 for a forum's General topic; omit it there.
    if TELEGRAM_THREAD_ID and TELEGRAM_THREAD_ID.isdigit() and TELEGRAM_THREAD_ID != "1":
        msg["message_thread_id"] = int(TELEGRAM_THREAD_ID)

    payload = json.dumps(msg).encode("utf-8")
    proxies = {"https": TELEGRAM_PROXY_URL, "http": TELEGRAM_PROXY_URL} if TELEGRAM_PROXY_URL else {}
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(proxies))
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendMessage",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with opener.open(req, timeout=15) as resp:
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
        if urlparse(self.path).path == "/health":
            self._send(200, "ok\n")
            return
        self._send(404, "not found\n")

    def do_POST(self) -> None:
        if urlparse(self.path).path != "/ask":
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

        try:
            with TURN_LOCK:
                session_key = resolve_active_session_key()
                reply = call_moltis_sync(prompt, session_key)
        except TimeoutError:
            self._send(504, "timed out waiting for moltis\n")
            return
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace").strip()
            self._send(502, f"moltis http {exc.code}: {detail}\n")
            return
        except Exception as exc:
            self._send(502, f"moltis error: {exc}\n")
            return

        threading.Thread(
            target=mirror_to_telegram,
            args=(text, reply, device),
            daemon=True,
        ).start()
        self._send(200, reply + "\n")

    def log_message(self, fmt: str, *args: object) -> None:
        sys.stderr.write(f"[watch-bridge] {self.address_string()} - {fmt % args}\n")
        sys.stderr.flush()


if __name__ == "__main__":
    server = ThreadingHTTPServer((HOST, PORT), WatchHandler)
    print(f"watch-bridge listening on http://{HOST}:{PORT}", flush=True)
    server.serve_forever()
