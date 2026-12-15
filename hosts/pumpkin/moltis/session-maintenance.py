#!/usr/bin/env python3
"""Moltis session maintenance: idle compaction and daily 4am session rotation.

Subcommands:
  idle-compact  Compact active Telegram sessions idle >= 1h with >= 50k tokens.
  daily-reset   Rotate active non-empty Telegram sessions to fresh sessions
                while preserving old transcripts for the 03:30 memory dreamer.
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

DATA_DIR = Path(os.environ.get("MOLTIS_DATA_DIR", "/var/lib/moltis/data"))
CONFIG_DIR = Path(os.environ.get("MOLTIS_CONFIG_DIR", "/var/lib/moltis/config"))
STATE_FILE = Path(
    os.environ.get(
        "SESSION_MAINT_STATE_FILE",
        "/var/lib/moltis/session-maintenance/state.json",
    )
)
RPC_URL = os.environ.get("MOLTIS_RPC_URL", "http://127.0.0.1:9119/api/rpc")
API_KEY_PATH = Path(
    os.environ.get(
        "MOLTIS_API_KEY_PATH",
        "/var/lib/moltis/watch-bridge/moltis-api.key",
    )
)
IDLE_AFTER_SECS = int(os.environ.get("IDLE_COMPACT_AFTER_SECS", "3600"))
MIN_TOKENS = int(os.environ.get("IDLE_COMPACT_MIN_TOKENS", "100000"))
ENCODED_COMPONENT_BYTES = 120


def resolve_channel_default_model(
    config_dir: Path, account_id: str, rpc: RpcClient | None = None
) -> str | None:
    """Resolve the default model for a Telegram account from moltis.toml or models.list."""
    toml_path = config_dir / "moltis.toml"
    if toml_path.is_file():
        try:
            import tomllib

            cfg = tomllib.loads(toml_path.read_text(encoding="utf-8"))
        except Exception:
            cfg = {}
        tg_acct = (
            cfg.get("channels", {}).get("telegram", {}).get(account_id, {})
            if isinstance(cfg, dict)
            else {}
        )
        if isinstance(tg_acct, dict):
            model = tg_acct.get("model")
            provider = tg_acct.get("model_provider")
            if isinstance(model, str) and model.strip():
                model = model.strip()
                if "::" in model:
                    return model
                if isinstance(provider, str) and provider.strip():
                    return f"{provider.strip()}::{model}"
                return model
    if rpc is not None:
        try:
            models = rpc.call("models.list", {})
            if isinstance(models, list) and models:
                first_id = models[0].get("id") if isinstance(models[0], dict) else None
                if isinstance(first_id, str) and first_id.strip():
                    return first_id.strip()
        except Exception:
            pass
    return None


def encode_session_key_path(data_dir: Path, key: str) -> Path:
    encoded = "k" + key.encode("utf-8").hex()
    chunks = [
        encoded[i : i + ENCODED_COMPONENT_BYTES]
        for i in range(0, len(encoded), ENCODED_COMPONENT_BYTES)
    ]
    return data_dir / "sessions" / "v1" / Path(*chunks) / "history.jsonl"


def inspect_history_jsonl(data_dir: Path, key: str) -> tuple[int, int]:
    """Return (latest_ts_ms, approx_tokens) from persisted history.jsonl."""
    path = encode_session_key_path(data_dir, key)
    if not path.is_file():
        return 0, 0
    latest_ts_ms = 0
    total_chars = 0
    with path.open("r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            for field in ("created_at", "timestamp", "ts"):
                val = obj.get(field)
                if isinstance(val, (int, float)):
                    ts_ms = int(val * 1000) if val < 10_000_000_000 else int(val)
                    if ts_ms > latest_ts_ms:
                        latest_ts_ms = ts_ms
            content = obj.get("content")
            if isinstance(content, str):
                total_chars += len(content)
            elif isinstance(content, list):
                for part in content:
                    if isinstance(part, dict) and isinstance(part.get("text"), str):
                        total_chars += len(part["text"])
    return latest_ts_ms, total_chars // 4


class RpcClient:
    def __init__(self, url: str, api_key: str, timeout: int = 180) -> None:
        self.url = url
        self.api_key = api_key
        self.timeout = timeout

    def call(self, method: str, params: dict) -> dict:
        payload = json.dumps({"method": method, "params": params}).encode("utf-8")
        req = urllib.request.Request(
            self.url,
            data=payload,
            headers={
                "Authorization": f"Bearer {self.api_key}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            body = json.loads(resp.read().decode("utf-8"))
        if not body.get("ok"):
            raise RuntimeError(f"RPC {method} failed: {body.get('error')}")
        return body.get("payload")


def load_state(path: Path) -> dict:
    if not path.is_file():
        return {"compacted": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("compacted"), dict):
            return data
    except Exception:
        pass
    return {"compacted": {}}


def save_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(prefix=".maint-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            os.fchmod(fh.fileno(), 0o600)
            json.dump(state, fh, indent=2, sort_keys=True)
            fh.write("\n")
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def load_active_telegram_sessions(db_path: Path) -> list[dict]:
    if not db_path.is_file():
        return []
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5.0)
    conn.row_factory = sqlite3.Row
    try:
        rows = conn.execute(
            """
            SELECT
                cs.channel_type,
                cs.account_id,
                cs.chat_id,
                cs.thread_id,
                cs.session_key,
                cs.updated_at AS channel_updated_at,
                s.label,
                s.model,
                s.agent_id,
                s.channel_binding,
                COALESCE(s.message_count, 0) AS message_count,
                COALESCE(s.updated_at, cs.updated_at) AS session_updated_at
            FROM channel_sessions cs
            LEFT JOIN sessions s ON s.key = cs.session_key
            WHERE cs.channel_type = 'telegram'
            """
        ).fetchall()
        result = [dict(r) for r in rows]
        seen_targets = {
            (r["account_id"], r["chat_id"], r["thread_id"]) for r in result
        }

        # Include initial Telegram sessions (`telegram:<acct>:<chat>[:<thread>]`)
        # that do not have a channel_sessions override row yet (prior to first /new).
        default_rows = conn.execute(
            """
            SELECT
                key,
                label,
                model,
                agent_id,
                channel_binding,
                COALESCE(message_count, 0) AS message_count,
                updated_at
            FROM sessions
            WHERE key LIKE 'telegram:%'
            """
        ).fetchall()
        for r in default_rows:
            parts = str(r["key"]).split(":")
            if len(parts) < 3:
                continue
            account_id = parts[1]
            chat_id = parts[2]
            thread_id = parts[3] if len(parts) >= 4 else ""
            if (account_id, chat_id, thread_id) in seen_targets:
                continue
            seen_targets.add((account_id, chat_id, thread_id))
            result.append(
                {
                    "channel_type": "telegram",
                    "account_id": account_id,
                    "chat_id": chat_id,
                    "thread_id": thread_id,
                    "session_key": r["key"],
                    "channel_updated_at": r["updated_at"],
                    "label": r["label"],
                    "model": r["model"],
                    "agent_id": r["agent_id"],
                    "channel_binding": r["channel_binding"],
                    "message_count": r["message_count"],
                    "session_updated_at": r["updated_at"],
                }
            )
        return result
    finally:
        conn.close()


def get_replying_keys(rpc: RpcClient) -> set[str]:
    sessions = rpc.call("sessions.list", {})
    if not isinstance(sessions, list):
        return set()
    return {
        str(s["key"])
        for s in sessions
        if isinstance(s, dict) and s.get("replying") is True and s.get("key")
    }


def run_idle_compact(
    *,
    data_dir: Path,
    state_file: Path,
    rpc: RpcClient,
    idle_after_secs: int,
    min_tokens: int,
    now_ms: int | None = None,
    dry_run: bool = False,
) -> dict:
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    db_path = data_dir / "moltis.db"
    active = load_active_telegram_sessions(db_path)
    replying = get_replying_keys(rpc)
    state = load_state(state_file)
    compacted_map: dict[str, int] = state.setdefault("compacted", {})

    results = []
    changed = False

    for row in active:
        key = row["session_key"]
        if key.startswith("cron:"):
            continue
        if int(row["message_count"]) <= 0:
            results.append({"session": key, "action": "skip", "reason": "empty"})
            continue
        if key in replying:
            results.append({"session": key, "action": "skip", "reason": "replying"})
            continue

        hist_ts_ms, approx_tokens = inspect_history_jsonl(data_dir, key)
        last_activity_ms = max(
            int(row["session_updated_at"] or 0),
            hist_ts_ms,
        )
        idle_secs = (now_ms - last_activity_ms) / 1000.0
        if idle_secs < idle_after_secs:
            results.append(
                {
                    "session": key,
                    "action": "skip",
                    "reason": "not_idle",
                    "idle_secs": int(idle_secs),
                }
            )
            continue

        prev_compacted_ms = int(compacted_map.get(key, 0))
        if prev_compacted_ms >= last_activity_ms:
            results.append(
                {"session": key, "action": "skip", "reason": "already_compacted"}
            )
            continue

        ctx = rpc.call("chat.context", {"_session_key": key})
        usage = ctx.get("tokenUsage", {}) if isinstance(ctx, dict) else {}
        tokens = max(
            int(usage.get("estimatedNextInputTokens") or 0),
            int(usage.get("currentTotal") or 0),
            approx_tokens,
        )
        if tokens < min_tokens:
            results.append(
                {
                    "session": key,
                    "action": "skip",
                    "reason": "below_min_tokens",
                    "tokens": tokens,
                }
            )
            continue

        if dry_run:
            results.append(
                {
                    "session": key,
                    "action": "would_compact",
                    "idle_secs": int(idle_secs),
                    "tokens": tokens,
                }
            )
            continue

        try:
            compact_res = rpc.call("chat.compact", {"_session_key": key})
        except RuntimeError as exc:
            msg = str(exc).lower()
            if "too small" in msg or "nothing to compact" in msg:
                compacted_map[key] = last_activity_ms
                changed = True
                results.append(
                    {
                        "session": key,
                        "action": "skip",
                        "reason": "too_small_to_compact",
                        "tokens": tokens,
                    }
                )
                continue
            raise
        # Re-read updated_at after compaction so the compaction write itself
        # won't re-trigger compaction on the next timer tick.
        post_hist_ts_ms, _ = inspect_history_jsonl(data_dir, key)
        post_rows = {
            r["session_key"]: r for r in load_active_telegram_sessions(db_path)
        }
        post_updated_ms = max(
            now_ms,
            post_hist_ts_ms,
            int(post_rows.get(key, {}).get("session_updated_at") or 0),
        )
        compacted_map[key] = post_updated_ms
        changed = True
        results.append(
            {
                "session": key,
                "action": "compacted",
                "idle_secs": int(idle_secs),
                "tokens_before": tokens,
                "result": compact_res,
            }
        )

    # Prune stale keys no longer active.
    active_keys = {r["session_key"] for r in active}
    stale = [k for k in compacted_map if k not in active_keys]
    for k in stale:
        del compacted_map[k]
        changed = True

    if changed and not dry_run:
        save_state(state_file, state)

    return {"mode": "idle-compact", "checked": len(active), "results": results}


def run_daily_reset(
    *,
    data_dir: Path,
    rpc: RpcClient,
    config_dir: Path | None = None,
    default_model: str | None = None,
    now_ms: int | None = None,
    dry_run: bool = False,
) -> dict:
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    db_path = data_dir / "moltis.db"
    active = load_active_telegram_sessions(db_path)
    replying = get_replying_keys(rpc)

    results = []
    for row in active:
        old_key = row["session_key"]
        if old_key.startswith("cron:"):
            continue
        if int(row["message_count"]) <= 0:
            results.append({"session": old_key, "action": "skip", "reason": "empty"})
            continue
        if old_key in replying:
            results.append({"session": old_key, "action": "skip", "reason": "replying"})
            continue

        new_key = f"session:{uuid.uuid4()}"
        target_model = (
            row.get("model")
            or (
                resolve_channel_default_model(config_dir, row["account_id"], rpc=rpc)
                if config_dir is not None
                else None
            )
            or default_model
        )
        target_agent = row.get("agent_id") or "main"
        binding_json = row.get("channel_binding")
        if not binding_json:
            binding_obj = {
                "channel_type": row["channel_type"],
                "account_id": row["account_id"],
                "chat_id": row["chat_id"],
            }
            if row["thread_id"]:
                binding_obj["thread_id"] = row["thread_id"]
            binding_json = json.dumps(binding_obj)

        if dry_run:
            results.append(
                {
                    "old_session": old_key,
                    "new_session": new_key,
                    "chat_id": row["chat_id"],
                    "thread_id": row["thread_id"],
                    "action": "would_rotate",
                }
            )
            continue

        # 1. Create the new session cleanly via Moltis RPC so UI/events stay in sync.
        rpc.call("sessions.resolve", {"key": new_key})

        # 2. Compute sequential label and atomically update channel_sessions + metadata,
        #    leaving old_key and its history.jsonl intact for the memory dreamer.
        conn = sqlite3.connect(str(db_path), timeout=10.0)
        try:
            conn.execute("BEGIN IMMEDIATE")
            count_row = conn.execute(
                """
                SELECT COUNT(*) FROM sessions
                WHERE channel_binding LIKE ? AND channel_binding LIKE ?
                """,
                (f'%"{row["account_id"]}"%', f'%"{row["chat_id"]}"%'),
            ).fetchone()
            label = f"Telegram {(count_row[0] if count_row else 0) + 1}"

            # Ensure old session retains channel_binding for listing/history.
            conn.execute(
                """
                UPDATE sessions
                SET channel_binding = COALESCE(channel_binding, ?)
                WHERE key = ?
                """,
                (binding_json, old_key),
            )
            conn.execute(
                """
                UPDATE sessions
                SET label = ?, model = ?, agent_id = ?, channel_binding = ?, updated_at = ?
                WHERE key = ?
                """,
                (label, target_model, target_agent, binding_json, now_ms, new_key),
            )
            conn.execute(
                """
                INSERT INTO channel_sessions (channel_type, account_id, chat_id, thread_id, session_key, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(channel_type, account_id, chat_id, thread_id) DO UPDATE SET
                  session_key = excluded.session_key,
                  updated_at = excluded.updated_at
                """,
                (
                    row["channel_type"],
                    row["account_id"],
                    row["chat_id"],
                    row["thread_id"],
                    new_key,
                    now_ms,
                ),
            )
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

        # Keep gateway model/label metadata patched via RPC as well.
        try:
            patch_payload = {"key": new_key, "label": label}
            if target_model:
                patch_payload["model"] = target_model
            rpc.call("sessions.patch", patch_payload)
        except Exception:
            pass

        results.append(
            {
                "old_session": old_key,
                "new_session": new_key,
                "label": label,
                "chat_id": row["chat_id"],
                "thread_id": row["thread_id"],
                "action": "rotated",
            }
        )

    return {"mode": "daily-reset", "checked": len(active), "results": results}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command",
        choices=("idle-compact", "daily-reset"),
        help="Maintenance operation to run",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Report eligible sessions without mutating them",
    )
    args = parser.parse_args()

    if not API_KEY_PATH.is_file():
        print(f"API key not found at {API_KEY_PATH}; skipping", file=sys.stderr)
        return 0
    api_key = API_KEY_PATH.read_text(encoding="utf-8").strip()
    if not api_key:
        print(f"API key empty at {API_KEY_PATH}; skipping", file=sys.stderr)
        return 0

    rpc = RpcClient(RPC_URL, api_key)
    try:
        if args.command == "idle-compact":
            out = run_idle_compact(
                data_dir=DATA_DIR,
                state_file=STATE_FILE,
                rpc=rpc,
                idle_after_secs=IDLE_AFTER_SECS,
                min_tokens=MIN_TOKENS,
                dry_run=args.dry_run,
            )
        else:
            out = run_daily_reset(
                data_dir=DATA_DIR,
                rpc=rpc,
                config_dir=CONFIG_DIR,
                dry_run=args.dry_run,
            )
    except urllib.error.URLError as exc:
        print(f"Moltis RPC unavailable: {exc}", file=sys.stderr)
        return 1

    print(json.dumps(out, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
