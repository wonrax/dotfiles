#!/usr/bin/env python3
"""Unit tests for Moltis session-maintenance.py."""

from __future__ import annotations

import importlib.util
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).resolve().parent / "session-maintenance.py"
SPEC = importlib.util.spec_from_file_location("session_maintenance", MODULE_PATH)
assert SPEC and SPEC.loader
sm = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sm)


def init_db(db_path: Path) -> None:
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE sessions (
            key TEXT PRIMARY KEY,
            id TEXT NOT NULL,
            label TEXT,
            model TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            message_count INTEGER NOT NULL DEFAULT 0,
            channel_binding TEXT,
            agent_id TEXT
        );
        CREATE TABLE channel_sessions (
            channel_type TEXT NOT NULL,
            account_id TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            thread_id TEXT NOT NULL DEFAULT '',
            session_key TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (channel_type, account_id, chat_id, thread_id)
        );
        """
    )
    conn.commit()
    conn.close()


class FakeRpc:
    def __init__(self, db_path: Path, replying: set[str], tokens_by_key: dict[str, int]):
        self.db_path = db_path
        self.replying = replying
        self.tokens_by_key = tokens_by_key
        self.calls: list[tuple[str, dict]] = []

    def call(self, method: str, params: dict):
        self.calls.append((method, params))
        if method == "sessions.list":
            return [{"key": k, "replying": True} for k in self.replying]
        if method == "chat.context":
            key = params["_session_key"]
            return {
                "tokenUsage": {
                    "estimatedNextInputTokens": self.tokens_by_key.get(key, 0),
                    "currentTotal": self.tokens_by_key.get(key, 0),
                }
            }
        if method == "chat.compact":
            return {"compacted": True}
        if method == "sessions.resolve":
            key = params["key"]
            conn = sqlite3.connect(str(self.db_path))
            conn.execute(
                """
                INSERT OR IGNORE INTO sessions (key, id, created_at, updated_at, message_count)
                VALUES (?, ?, 1000, 1000, 0)
                """,
                (key, key),
            )
            conn.commit()
            conn.close()
            return {"entry": {"key": key}, "history": []}
        if method == "sessions.patch":
            return {"ok": True}
        raise AssertionError(f"unexpected RPC method: {method}")


class SessionMaintenanceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.tmp.name) / "data"
        self.data_dir.mkdir(parents=True)
        self.db_path = self.data_dir / "moltis.db"
        self.state_file = Path(self.tmp.name) / "state.json"
        init_db(self.db_path)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _seed_session(
        self,
        key: str,
        *,
        chat_id: str = "-1003508166716",
        thread_id: str = "1",
        updated_at: int,
        message_count: int = 10,
        model: str = "github-copilot::gemini-4-neon",
    ) -> None:
        binding = json.dumps(
            {
                "channel_type": "telegram",
                "account_id": "pumpkin",
                "chat_id": chat_id,
                "thread_id": thread_id,
            }
        )
        conn = sqlite3.connect(str(self.db_path))
        conn.execute(
            """
            INSERT INTO sessions (key, id, label, model, created_at, updated_at, message_count, channel_binding, agent_id)
            VALUES (?, ?, 'Telegram 1', ?, ?, ?, ?, ?, 'main')
            """,
            (key, key, model, updated_at - 1000, updated_at, message_count, binding),
        )
        conn.execute(
            """
            INSERT INTO channel_sessions (channel_type, account_id, chat_id, thread_id, session_key, updated_at)
            VALUES ('telegram', 'pumpkin', ?, ?, ?, ?)
            """,
            (chat_id, thread_id, key, updated_at),
        )
        conn.commit()
        conn.close()

    def test_idle_compact_gates_and_deduplicates(self) -> None:
        now_ms = 10_000_000_000
        old_ms = now_ms - (3700 * 1000)
        fresh_ms = now_ms - (300 * 1000)

        self._seed_session("s:eligible", thread_id="1", updated_at=old_ms)
        self._seed_session("s:low_tok", thread_id="2", updated_at=old_ms)
        self._seed_session("s:fresh", thread_id="3", updated_at=fresh_ms)
        self._seed_session("s:busy", thread_id="4", updated_at=old_ms)

        rpc = FakeRpc(
            self.db_path,
            replying={"s:busy"},
            tokens_by_key={"s:eligible": 62000, "s:low_tok": 12000, "s:fresh": 90000},
        )
        res1 = sm.run_idle_compact(
            data_dir=self.data_dir,
            state_file=self.state_file,
            rpc=rpc,
            idle_after_secs=3600,
            min_tokens=50000,
            now_ms=now_ms,
        )
        by_sess = {r["session"]: r for r in res1["results"]}
        self.assertEqual(by_sess["s:eligible"]["action"], "compacted")
        self.assertEqual(by_sess["s:low_tok"]["reason"], "below_min_tokens")
        self.assertEqual(by_sess["s:fresh"]["reason"], "not_idle")
        self.assertEqual(by_sess["s:busy"]["reason"], "replying")

        # Second run 10 min later with no new messages must skip already_compacted.
        res2 = sm.run_idle_compact(
            data_dir=self.data_dir,
            state_file=self.state_file,
            rpc=rpc,
            idle_after_secs=3600,
            min_tokens=50000,
            now_ms=now_ms + 600_000,
        )
        by_sess2 = {r["session"]: r for r in res2["results"]}
        self.assertEqual(by_sess2["s:eligible"]["reason"], "already_compacted")
        compact_calls = [c for c in rpc.calls if c[0] == "chat.compact"]
        self.assertEqual(len(compact_calls), 1)

    def test_daily_reset_rotates_and_preserves_old_session(self) -> None:
        now_ms = 10_000_000_000
        cfg_dir = Path(self.tmp.name) / "config"
        cfg_dir.mkdir(parents=True)
        (cfg_dir / "moltis.toml").write_text(
            '[channels.telegram.pumpkin]\nmodel = "gemini-4-neon"\nmodel_provider = "github-copilot"\n',
            encoding="utf-8",
        )
        self._seed_session("s:active", thread_id="1", updated_at=now_ms - 5000, message_count=12, model=None)
        self._seed_session("s:empty", thread_id="2", updated_at=now_ms - 5000, message_count=0)
        self._seed_session("s:busy", thread_id="3", updated_at=now_ms - 5000, message_count=5)

        rpc = FakeRpc(self.db_path, replying={"s:busy"}, tokens_by_key={})
        res = sm.run_daily_reset(
            data_dir=self.data_dir,
            rpc=rpc,
            config_dir=cfg_dir,
            now_ms=now_ms,
        )
        actions = {r.get("old_session", r.get("session")): r for r in res["results"]}
        self.assertEqual(actions["s:active"]["action"], "rotated")
        self.assertEqual(actions["s:empty"]["reason"], "empty")
        self.assertEqual(actions["s:busy"]["reason"], "replying")

        new_key = actions["s:active"]["new_session"]
        conn = sqlite3.connect(str(self.db_path))
        active_key = conn.execute(
            "SELECT session_key FROM channel_sessions WHERE thread_id = '1'"
        ).fetchone()[0]
        old_exists = conn.execute(
            "SELECT message_count FROM sessions WHERE key = 's:active'"
        ).fetchone()
        new_row = conn.execute(
            "SELECT model, agent_id, channel_binding FROM sessions WHERE key = ?",
            (new_key,),
        ).fetchone()
        conn.close()

        self.assertEqual(active_key, new_key)
        self.assertEqual(old_exists, (12,))
        self.assertEqual(new_row[0], "github-copilot::gemini-4-neon")
        self.assertEqual(new_row[1], "main")
        self.assertIn("-1003508166716", new_row[2])


if __name__ == "__main__":
    unittest.main()
