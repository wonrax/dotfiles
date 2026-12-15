#!/usr/bin/env python3
"""Moltis Memory Dreamer transactional guard.

Manages lease locking, incremental Telegram session paging for delegated
reviewers, candidate validation against the resident profile cap (12,000 chars),
concurrent-drift detection, atomic commits of supporting memory notes and the
resident profile (data_dir/AGENTS.md), and checkpoint advancement.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import fcntl
import hashlib
import json
import os
import shutil
import sqlite3
import tempfile
import uuid
from pathlib import Path
from zoneinfo import ZoneInfo

DATA_DIR = Path(os.environ.get("MOLTIS_DATA_DIR", "/var/lib/moltis/data")).resolve()
AGENT_DIR = (DATA_DIR / "agents" / "main") if (DATA_DIR / "agents" / "main").is_dir() else DATA_DIR
WORK_DIR = Path(os.environ.get("MOLTIS_WORKSPACE_DIR", "/var/lib/moltis/workspace")).resolve()
ROOT = Path(os.environ.get("DREAMER_ROOT", str(WORK_DIR / "dreamer"))).resolve()
PROFILE = AGENT_DIR / "AGENTS.md"
NOTES_DIR = AGENT_DIR / "memory"
STATE = ROOT / "checkpoint.json"
TZ = ZoneInfo("Asia/Ho_Chi_Minh")
CAP = int(os.environ.get("DREAMER_PROFILE_CAP", "12000"))
KEEP = 14
LEASE_SECONDS = 1500
PAGE_MAX_CHARS = 35000
ENCODED_COMPONENT_BYTES = 120


def now() -> str:
    return dt.datetime.now(TZ).isoformat()


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_json(path: Path) -> dict:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def atomic(path: Path, text: str, create: bool = False) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(prefix=".dreamer-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            os.fchmod(f.fileno(), 0o600)
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        if create:
            os.link(tmp, path)
        else:
            os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def save(path: Path, data: dict) -> None:
    atomic(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def encode_session_key_path(key: str) -> Path:
    """Mirror moltis_sessions::storage_layout::encoded_key_path."""
    encoded = "k" + key.encode("utf-8").hex()
    parts = [
        encoded[i : i + ENCODED_COMPONENT_BYTES]
        for i in range(0, len(encoded), ENCODED_COMPONENT_BYTES)
    ]
    return Path(*parts)


def session_history_path(session_key: str) -> Path:
    return DATA_DIR / "sessions" / "v1" / encode_session_key_path(session_key) / "history.jsonl"


def run_path(value: str) -> Path:
    p = Path(value).resolve()
    if p.parent != (ROOT / "runs").resolve() or not (p / "manifest.json").exists():
        raise ValueError("Expected an existing dreamer run directory")
    return p


@contextlib.contextmanager
def state_lock():
    ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(ROOT / ".state.lock", "a", encoding="utf-8") as handle:
        os.chmod(handle.name, 0o600)
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        yield


def assert_current(m: dict, run: Path) -> None:
    current = read_json(STATE) if STATE.exists() else {"through_timestamp": 0, "session_hashes": {}}
    if current != m["checkpoint_before"]:
        raise RuntimeError("Obsolete checkpoint: prepare again before committing")
    lease = read_json(ROOT / "active-run.json")
    if lease["run"] != str(run) or dt.datetime.now(TZ).timestamp() > lease["expires"]:
        raise RuntimeError("Expired or superseded run; prepare again")


def is_telegram_session(row: dict) -> bool:
    key = str(row.get("key") or "")
    binding = str(row.get("channel_binding") or "")
    if key.startswith("cron:"):
        return False
    if key.startswith("telegram:"):
        return True
    if binding:
        try:
            obj = json.loads(binding)
            if isinstance(obj, dict) and obj.get("channel_type") == "telegram":
                return True
        except ValueError:
            pass
    return False


def normalize_message_content(content: object) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        chunks = []
        for part in content:
            if isinstance(part, str):
                chunks.append(part)
            elif isinstance(part, dict):
                if isinstance(part.get("text"), str):
                    chunks.append(part["text"])
                elif part.get("type") == "image_url":
                    chunks.append("[image]")
        return "\n".join(chunks)
    if content is None:
        return ""
    return json.dumps(content, ensure_ascii=False)


def tool_metadata(calls: object) -> list[dict]:
    if not calls or not isinstance(calls, list):
        return []
    result = []
    for call in calls:
        if not isinstance(call, dict):
            continue
        fn = call.get("function", call) if isinstance(call.get("function"), dict) else call
        args = fn.get("arguments", {})
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except ValueError:
                args = {}
        cues = (
            {k: args[k] for k in ("path", "target", "action", "query", "session_key") if k in args}
            if isinstance(args, dict)
            else {}
        )
        result.append(
            {
                "name": fn.get("name"),
                "argument_chars": len(str(fn.get("arguments", ""))),
                "source_cues": cues,
            }
        )
    return result


def load_telegram_sessions() -> dict[str, tuple[dict, list[dict]]]:
    db_path = DATA_DIR / "moltis.db"
    if not db_path.exists():
        return {}
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        rows = [
            dict(r)
            for r in conn.execute(
                "SELECT key, id, label, created_at, updated_at, message_count, "
                "channel_binding, parent_session_key FROM sessions ORDER BY created_at, key"
            ).fetchall()
        ]
        tg_keys = {
            r[0]
            for r in conn.execute(
                "SELECT session_key FROM channel_sessions WHERE channel_type = 'telegram'"
            ).fetchall()
        }
    finally:
        conn.close()

    groups: dict[str, tuple[dict, list[dict]]] = {}
    for meta in rows:
        key = meta["key"]
        if key not in tg_keys and not is_telegram_session(meta):
            continue
        hist = session_history_path(key)
        if not hist.exists():
            continue
        messages: list[dict] = []
        for idx, line in enumerate(hist.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if isinstance(msg, dict):
                msg.setdefault("_seq", idx)
                messages.append(msg)
        if messages:
            groups[key] = (meta, messages)
    return groups


def msg_timestamp_secs(msg: dict, fallback_ms: int) -> float:
    for field in ("created_at", "timestamp", "ts"):
        val = msg.get(field)
        if isinstance(val, (int, float)) and val > 0:
            return float(val) / 1000.0 if val > 1e11 else float(val)
    return float(fallback_ms) / 1000.0 if fallback_ms > 1e11 else float(fallback_ms)


def collect_source_paths() -> list[Path]:
    paths: list[Path] = []
    if PROFILE.exists():
        paths.append(PROFILE)
    if NOTES_DIR.exists():
        for path in sorted(NOTES_DIR.rglob("*.md")):
            if path.is_file():
                paths.append(path)
    return paths


def prepare() -> None:
    lease_path = ROOT / "active-run.json"
    if lease_path.exists() and read_json(lease_path)["expires"] > dt.datetime.now(TZ).timestamp():
        raise RuntimeError("Another dreamer run owns the 25-minute lease; do not overlap runs")
    ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(ROOT, 0o700)

    checkpoint = (
        read_json(STATE) if STATE.exists() else {"through_timestamp": 0, "session_hashes": {}}
    )
    run = ROOT / "runs" / (dt.datetime.now(TZ).strftime("%Y%m%dT%H%M%S") + "-" + uuid.uuid4().hex[:8])
    run.mkdir(parents=True, mode=0o700)

    all_groups = load_telegram_sessions()
    hashes = {
        key: digest(json.dumps(messages, sort_keys=True, ensure_ascii=False).encode("utf-8"))
        for key, (_, messages) in all_groups.items()
    }
    previous_hashes = checkpoint.get("session_hashes", {})
    overlap = max(
        0.0, min(float(checkpoint.get("through_timestamp", 0)), dt.datetime.now(TZ).timestamp()) - 86400.0
    )

    affected_keys = []
    for key, (meta, messages) in all_groups.items():
        if hashes[key] != previous_hashes.get(key):
            affected_keys.append(key)
            continue
        updated_s = msg_timestamp_secs({}, int(meta.get("updated_at") or 0))
        if updated_s >= overlap:
            affected_keys.append(key)

    snapshots: dict[str, dict] = {}
    for path in collect_source_paths():
        if path.is_symlink():
            raise ValueError(f"Memory source must be a regular file: {path}")
        if path != PROFILE and not path.resolve().is_relative_to(NOTES_DIR.resolve()):
            raise ValueError(f"Supporting note must live under {NOTES_DIR}: {path}")
        raw = path.read_bytes()
        rel = Path("AGENTS.md") if path == PROFILE else Path("memory") / path.relative_to(NOTES_DIR)
        target = run / "before" / rel
        atomic(target, raw.decode("utf-8"))
        snapshots[str(path)] = {"sha256": digest(raw), "snapshot": str(target)}

    pages: list[str] = []
    sessions_manifest: list[dict] = []
    total_messages = 0
    max_ts = float(checkpoint.get("through_timestamp", 0))

    for number, key in enumerate(affected_keys, 1):
        meta, messages = all_groups[key]
        total_messages += len(messages)
        full = run / f"session-{number:04d}.jsonl"
        atomic(full, "".join(json.dumps(m, ensure_ascii=False) + "\n" for m in messages))

        header = f"SESSION {key}; label={meta.get('label')!r}\n"
        parts: list[str] = []
        buf = header
        fallback_ms = int(meta.get("updated_at") or meta.get("created_at") or 0)
        for m in messages:
            ts = msg_timestamp_secs(m, fallback_ms)
            if ts > max_ts:
                max_ts = ts
            role = m.get("role")
            if role not in ("user", "assistant"):
                continue
            stamp = dt.datetime.fromtimestamp(ts, TZ).isoformat() if ts > 0 else "unknown"
            text = normalize_message_content(m.get("content"))
            block = f"\nMESSAGE {m.get('_seq')} {stamp} role={role}\n{text}\n"
            if len(buf) > len(header) and len(buf) + len(block) > PAGE_MAX_CHARS:
                parts.append(buf)
                buf = header
            buf += block
        if len(buf) > len(header):
            parts.append(buf)

        session_pages: list[str] = []
        for i, part in enumerate(parts, 1):
            page = run / f"conversation-{number:04d}-{i:03d}.txt"
            atomic(page, part)
            pages.append(str(page))
            session_pages.append(str(page))

        index = run / f"tool-index-{number:04d}.txt"
        tool_index = header + f"FULL BOUNDED RAW TRANSCRIPT: {full}\n"
        for m in messages:
            if m.get("role") not in ("user", "assistant") or m.get("tool_calls"):
                text = normalize_message_content(m.get("content"))
                tool_index += (
                    json.dumps(
                        {
                            "seq": m.get("_seq"),
                            "role": m.get("role"),
                            "tool_name": m.get("tool_name") or m.get("name"),
                        },
                        ensure_ascii=False,
                    )
                    + f" content_chars={len(text)} tool_calls="
                    + json.dumps(tool_metadata(m.get("tool_calls")), ensure_ascii=False)
                    + "\n"
                )
        atomic(index, tool_index)
        pages.append(str(index))
        sessions_manifest.append(
            {
                "id": key,
                "messages": len(messages),
                "required_tool_index": str(index),
                "full_transcript": str(full),
                "conversation_pages": session_pages,
            }
        )

    manifest = {
        "run": str(run),
        "prepared_at": now(),
        "today": dt.datetime.now(TZ).date().isoformat(),
        "timezone": str(TZ),
        "cap": CAP,
        "profile_path": str(PROFILE),
        "notes_dir": str(NOTES_DIR),
        "checkpoint_before": checkpoint,
        "through_timestamp": min(dt.datetime.now(TZ).timestamp(), max_ts),
        "session_hashes": hashes,
        "session_count": len(affected_keys),
        "message_count": total_messages,
        "sessions": sessions_manifest,
        "required_pages": pages,
        "sources": snapshots,
    }
    save(run / "manifest.json", manifest)
    save(ROOT / "active-run.json", {"run": str(run), "expires": dt.datetime.now(TZ).timestamp() + LEASE_SECONDS})
    print(
        json.dumps(
            {
                "run": str(run),
                "manifest": str(run / "manifest.json"),
                "sessions": len(affected_keys),
                "messages": total_messages,
                "required_pages": len(pages),
                "cap": CAP,
                "first_run": not STATE.exists(),
                "instruction": (
                    "Read manifest, all source snapshots, and every required page. "
                    "Write candidate.json with reviewed_pages, reviewed_sessions, profile_markdown, "
                    "changes, context_updates, and context_creates, then run validate -> notes -> commit -> finish."
                ),
            },
            ensure_ascii=False,
        )
    )


def get_candidate(run: Path) -> tuple[dict, dict]:
    m = read_json(run / "manifest.json")
    c = read_json(run / "candidate.json")
    if set(c.get("reviewed_pages", [])) != set(m["required_pages"]):
        raise ValueError("Review coverage is incomplete or contains unknown pages")
    if set(c.get("reviewed_sessions", [])) != {s["id"] for s in m["sessions"]}:
        raise ValueError("Review session count mismatch")

    profile_text = c.get("profile_markdown")
    if not isinstance(profile_text, str) or not profile_text.strip():
        raise ValueError("profile_markdown must be a non-empty string")
    profile_text = profile_text.rstrip() + "\n"
    c["profile_markdown"] = profile_text
    if len(profile_text) > m["cap"]:
        raise ValueError(f"Candidate profile_markdown exceeds {m['cap']}-character cap ({len(profile_text)} chars)")

    if not isinstance(c.get("changes"), list):
        raise ValueError("Expected concise changes list")

    allowed = set(m["sources"]) - {str(PROFILE)}
    updates = c.get("context_updates", {})
    if not isinstance(updates, dict) or (set(updates) - allowed):
        raise ValueError("Only snapshotted supporting notes under data/memory may be updated")
    if not all(isinstance(text, str) and text.strip() for text in updates.values()):
        raise ValueError("Context updates must not empty a note")

    creates = c.get("context_creates", {})
    if not isinstance(creates, dict):
        raise ValueError("context_creates must map new note paths to text")
    note_root = NOTES_DIR.resolve()
    for filename, text in creates.items():
        path = Path(filename)
        if (
            not path.is_absolute()
            or path.suffix != ".md"
            or path != path.resolve()
            or not path.resolve().is_relative_to(note_root)
            or str(path) in m["sources"]
        ):
            raise ValueError(f"New context notes must be new canonical .md paths under {note_root}")
        if not isinstance(text, str) or not text.strip():
            raise ValueError("New context notes must not be empty")
    return m, c


def check_new_notes(c: dict) -> None:
    for filename in c.get("context_creates", {}):
        path = Path(filename)
        if path.exists() or path.is_symlink():
            raise RuntimeError(f"New note target already exists; prepare again: {filename}")


def check_sources(m: dict, allow_notes: bool = False) -> None:
    for filename, info in m["sources"].items():
        path = Path(filename)
        if allow_notes and path != PROFILE:
            continue
        if not path.exists() or digest(path.read_bytes()) != info["sha256"]:
            raise RuntimeError(f"Concurrent edit of {path}; abort, prepare again and re-synthesize")


def validate(run: Path) -> None:
    m, c = get_candidate(run)
    assert_current(m, run)
    check_sources(m)
    check_new_notes(c)
    old_text = (
        Path(m["sources"][str(PROFILE)]["snapshot"]).read_text(encoding="utf-8")
        if str(PROFILE) in m["sources"]
        else ""
    )
    changed = c["profile_markdown"] != old_text
    pinned_files = [run / "manifest.json", run / "candidate.json"] + [
        Path(info["snapshot"]) for info in m["sources"].values()
    ]
    save(
        run / "validated.json",
        {"pinned": {str(p): digest(p.read_bytes()) for p in pinned_files}, "at": now()},
    )
    print(
        json.dumps(
            {
                "validated": True,
                "profile_changed": changed,
                "chars": len(c["profile_markdown"]),
                "cap": m["cap"],
                "context_updates": len(c.get("context_updates", {})),
                "context_creates": len(c.get("context_creates", {})),
            },
            ensure_ascii=False,
        )
    )


def validated(run: Path) -> tuple[dict, dict]:
    m, c = get_candidate(run)
    v = read_json(run / "validated.json")
    for filename, expected in v["pinned"].items():
        if digest(Path(filename).read_bytes()) != expected:
            raise RuntimeError(f"Transaction input changed after validation: {filename}")
    assert_current(m, run)
    return m, c


def notes(run: Path) -> None:
    m, c = validated(run)
    check_sources(m)
    check_new_notes(c)
    for filename, text in c.get("context_creates", {}).items():
        atomic(Path(filename), text.rstrip() + "\n", create=True)
    for filename, text in c.get("context_updates", {}).items():
        atomic(Path(filename), text.rstrip() + "\n")
    note_paths = (set(m["sources"]) - {str(PROFILE)}) | set(c.get("context_creates", {}))
    save(
        run / "notes-applied.json",
        {filename: digest(Path(filename).read_bytes()) for filename in note_paths},
    )
    print(json.dumps({"notes_ready": True, "next": "run commit then finish"}, ensure_ascii=False))


def commit(run: Path) -> None:
    m, c = validated(run)
    check_sources(m, allow_notes=True)
    atomic(PROFILE, c["profile_markdown"])
    print(
        json.dumps(
            {"committed": True, "profile": str(PROFILE), "chars": len(c["profile_markdown"])},
            ensure_ascii=False,
        )
    )


def finish(run: Path, dry: bool = False) -> None:
    m, c = validated(run)
    old_text = (
        Path(m["sources"][str(PROFILE)]["snapshot"]).read_text(encoding="utf-8")
        if str(PROFILE) in m["sources"]
        else ""
    )
    if dry:
        check_sources(m)
        check_new_notes(c)
        status = "dry_run"
    else:
        if not PROFILE.exists() or PROFILE.read_text(encoding="utf-8") != c["profile_markdown"]:
            raise RuntimeError("Persisted AGENTS.md differs from candidate; checkpoint NOT advanced")
        expected_notes = {
            filename: digest(
                (
                    c["context_updates"][filename].rstrip() + "\n"
                    if filename in c.get("context_updates", {})
                    else Path(info["snapshot"]).read_text(encoding="utf-8")
                ).encode("utf-8")
            )
            for filename, info in m["sources"].items()
            if filename != str(PROFILE)
        }
        expected_notes.update(
            {
                filename: digest((text.rstrip() + "\n").encode("utf-8"))
                for filename, text in c.get("context_creates", {}).items()
            }
        )
        receipt = read_json(run / "notes-applied.json")
        if receipt != expected_notes:
            raise RuntimeError("Notes receipt differs from candidate/source hashes; no checkpoint")
        for filename, expected in expected_notes.items():
            if digest(Path(filename).read_bytes()) != expected:
                raise RuntimeError(f"Concurrent or failed context update: {filename}; checkpoint NOT advanced")
        status = (
            "committed"
            if old_text != c["profile_markdown"] or c.get("context_updates") or c.get("context_creates")
            else "no_op"
        )
        save(
            STATE,
            {
                "through_timestamp": m["through_timestamp"],
                "session_hashes": m["session_hashes"],
            },
        )

    report = {
        "status": status,
        "at": now(),
        "run": str(run),
        "sessions_reviewed": m["session_count"],
        "messages": m["message_count"],
        "old_chars": len(old_text),
        "new_chars": len(c["profile_markdown"]),
        "changes": c["changes"],
        "safety_review": c.get("safety_review"),
        "conflicts": c.get("conflicts", []),
    }
    save(run / "report.json", report)
    if not dry:
        bundles = sorted((p for p in (ROOT / "runs").iterdir() if p.is_dir()), key=lambda p: p.name)
        changed = [
            p for p in bundles if (p / "report.json").exists() and read_json(p / "report.json")["status"] == "committed"
        ]
        other = [p for p in bundles if p not in changed and p != run]
        for old_run in changed[:-KEEP] + other[:-KEEP]:
            shutil.rmtree(old_run)
    shutil.rmtree(run / "before", ignore_errors=True)
    lease = ROOT / "active-run.json"
    if lease.exists() and read_json(lease)["run"] == str(run):
        lease.unlink()
    print(json.dumps(report, ensure_ascii=False))


def abort(run: Path) -> None:
    lease = ROOT / "active-run.json"
    released = False
    if lease.exists():
        if read_json(lease)["run"] != str(run):
            raise RuntimeError("Lease belongs to another run; refusing abort")
        lease.unlink()
        released = True
    save(
        run / "abort-report.json",
        {
            "status": "aborted",
            "at": now(),
            "run": str(run),
            "lease_released": released,
            "checkpoint_advanced": False,
        },
    )
    print(json.dumps({"status": "aborted", "lease_released": released}, ensure_ascii=False))


def main() -> None:
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "action", choices=["prepare", "validate", "notes", "commit", "finish", "dry-finish", "abort"]
    )
    parser.add_argument("run", nargs="?")
    args = parser.parse_args()
    with state_lock():
        if args.action == "prepare":
            prepare()
        else:
            run = run_path(args.run)
            try:
                {
                    "validate": validate,
                    "notes": notes,
                    "commit": commit,
                    "finish": finish,
                    "dry-finish": lambda r: finish(r, dry=True),
                    "abort": abort,
                }[args.action](run)
            except Exception as exc:
                if not (args.action == "validate" and isinstance(exc, ValueError)):
                    lease = ROOT / "active-run.json"
                    if lease.exists() and read_json(lease)["run"] == str(run):
                        abort(run)
                raise


if __name__ == "__main__":
    main()
