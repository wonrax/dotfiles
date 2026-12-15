import importlib
import io
import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch


def setup_moltis_db(data_dir: Path, sessions: list[tuple[str, str, int, list[dict]]]) -> None:
    db = sqlite3.connect(data_dir / "moltis.db")
    db.execute(
        "CREATE TABLE sessions (key TEXT PRIMARY KEY, id TEXT, label TEXT, created_at INTEGER, "
        "updated_at INTEGER, message_count INTEGER, channel_binding TEXT, parent_session_key TEXT)"
    )
    db.execute(
        "CREATE TABLE channel_sessions (channel_type TEXT, account_id TEXT, chat_id TEXT, "
        "thread_id TEXT, session_key TEXT, updated_at INTEGER)"
    )
    for key, channel_type, updated_ms, messages in sessions:
        binding = json.dumps({"channel_type": channel_type}) if channel_type else None
        db.execute(
            "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
            (key, key, key, updated_ms, updated_ms, len(messages), binding),
        )
        if channel_type:
            db.execute(
                "INSERT INTO channel_sessions VALUES (?, 'pumpkin', '-1003508166716', '1', ?, ?)",
                (channel_type, key, updated_ms),
            )
        encoded = "k" + key.encode("utf-8").hex()
        parts = [encoded[i : i + 120] for i in range(0, len(encoded), 120)]
        hist = data_dir / "sessions" / "v1" / Path(*parts) / "history.jsonl"
        hist.parent.mkdir(parents=True, exist_ok=True)
        hist.write_text("".join(json.dumps(m) + "\n" for m in messages), encoding="utf-8")
    db.commit()
    db.close()


class DreamerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.data = root / "data"
        self.work = root / "workspace"
        (self.data / "memory").mkdir(parents=True)
        self.work.mkdir(parents=True)
        (self.data / "AGENTS.md").write_text("# User Profile\nInitial fact.\n", encoding="utf-8")
        (self.data / "memory" / "health-context.md").write_text("# Health\nBaseline.\n", encoding="utf-8")

        env = {
            "MOLTIS_DATA_DIR": str(self.data),
            "MOLTIS_WORKSPACE_DIR": str(self.work),
            "DREAMER_ROOT": str(self.work / "dreamer"),
            "DREAMER_PROFILE_CAP": "12000",
        }
        self.env_patch = patch.dict(os.environ, env)
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)

        import dreamer as dreamer_mod

        self.dreamer = importlib.reload(dreamer_mod)

    def run_action(self, *argv: str) -> dict:
        buf = io.StringIO()
        with patch("sys.argv", ["dreamer.py", *argv]), redirect_stdout(buf):
            self.dreamer.main()
        return json.loads(buf.getvalue())

    def test_full_commit_lifecycle_and_filters_cron_sessions(self) -> None:
        setup_moltis_db(
            self.data,
            [
                (
                    "telegram:pumpkin:-1003508166716:1",
                    "telegram",
                    1797300000000,
                    [
                        {"role": "user", "content": "Switched to Moltis on Pumpkin", "created_at": 1797300000000},
                        {"role": "assistant", "content": "Noted.", "created_at": 1797300001000},
                    ],
                ),
                (
                    "cron:dreamer",
                    "",
                    1797300002000,
                    [{"role": "user", "content": "Automated cron prompt", "created_at": 1797300002000}],
                ),
            ],
        )

        prep = self.run_action("prepare")
        self.assertEqual(prep["sessions"], 1)
        self.assertEqual(prep["cap"], 12000)
        run_dir = Path(prep["run"])
        manifest = json.loads((run_dir / "manifest.json").read_text())

        new_note = str(self.data / "memory" / "moltis-notes.md")
        candidate = {
            "reviewed_pages": manifest["required_pages"],
            "reviewed_sessions": [s["id"] for s in manifest["sessions"]],
            "profile_markdown": "# User Profile\nInitial fact.\nRuns Moltis on Pumpkin.\n",
            "changes": ["Added Moltis migration fact"],
            "context_updates": {str(self.data / "memory" / "health-context.md"): "# Health\nUpdated.\n"},
            "context_creates": {new_note: "# Moltis\nMigrated cleanly.\n"},
        }
        (run_dir / "candidate.json").write_text(json.dumps(candidate))

        val = self.run_action("validate", str(run_dir))
        self.assertTrue(val["validated"])
        self.assertTrue(val["profile_changed"])

        self.run_action("notes", str(run_dir))
        self.run_action("commit", str(run_dir))
        rep = self.run_action("finish", str(run_dir))
        self.assertEqual(rep["status"], "committed")
        self.assertIn("Moltis on Pumpkin", (self.data / "AGENTS.md").read_text())
        self.assertEqual((self.data / "memory" / "health-context.md").read_text(), "# Health\nUpdated.\n")
        self.assertEqual(Path(new_note).read_text(), "# Moltis\nMigrated cleanly.\n")
        self.assertTrue((self.work / "dreamer" / "checkpoint.json").exists())

    def test_enforces_12000_char_cap(self) -> None:
        setup_moltis_db(self.data, [])
        prep = self.run_action("prepare")
        run_dir = Path(prep["run"])
        manifest = json.loads((run_dir / "manifest.json").read_text())
        candidate = {
            "reviewed_pages": manifest["required_pages"],
            "reviewed_sessions": [],
            "profile_markdown": "x" * 12005,
            "changes": [],
        }
        (run_dir / "candidate.json").write_text(json.dumps(candidate))
        with self.assertRaises(ValueError):
            self.run_action("validate", str(run_dir))
        # Lease stays active after recoverable ValueError during validate
        self.assertTrue((self.work / "dreamer" / "active-run.json").exists())

    def test_concurrent_edit_refuses_commit_and_aborts(self) -> None:
        setup_moltis_db(self.data, [])
        prep = self.run_action("prepare")
        run_dir = Path(prep["run"])
        manifest = json.loads((run_dir / "manifest.json").read_text())
        candidate = {
            "reviewed_pages": manifest["required_pages"],
            "reviewed_sessions": [],
            "profile_markdown": "# User Profile\nCandidate.\n",
            "changes": ["Edit"],
        }
        (run_dir / "candidate.json").write_text(json.dumps(candidate))
        self.run_action("validate", str(run_dir))
        self.run_action("notes", str(run_dir))
        # Simulate concurrent live edit before commit
        (self.data / "AGENTS.md").write_text("# User Profile\nConcurrent live write!\n", encoding="utf-8")
        with self.assertRaises(RuntimeError):
            self.run_action("commit", str(run_dir))
        self.assertFalse((self.work / "dreamer" / "active-run.json").exists())
        self.assertIn("Concurrent live write", (self.data / "AGENTS.md").read_text())


if __name__ == "__main__":
    unittest.main()
