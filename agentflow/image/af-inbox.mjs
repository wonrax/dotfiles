/**
 * A post-tool-use hook that hands a running turn the events published since its
 * prompt was built. Without it, news addressed to a node mid-turn waited for the
 * turn to end, and the only way to say something sooner was `urgent`, which
 * kills the turn and pays for it again.
 *
 * The host appends one line per event to /ws/<task>/inbox/<node>.jsonl while
 * the node runs. This prints whatever is past the offset file and moves the
 * offset, and the offset is the acknowledgement: at the end of the turn the host
 * reads it to learn what the thread has been shown, so a later visit is not
 * handed the same events again. Whatever lies past it when the turn ends was
 * never shown, and reaches the node's next prompt instead.
 *
 * Usage: node af-inbox.mjs claude|codex|copilot. Each CLI wants the context back
 * in its own shape. Prints nothing when there is nothing to say, so a hook that
 * fires after every tool call costs a file stat.
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

const FORMAT = process.argv[2] ?? "claude";
// beside the outbox, which is the task's directory on the workspace mount
const OUTBOX = process.env.AF_OUTBOX;
const NODE = process.env.AF_NODE;
/** a lock older than any hook should live belongs to one that was killed */
const STALE_MS = 30_000;

/**
 * Whether a subagent's tool call fired this. Claude runs a session's hooks for
 * its subagents' tool calls too, marking those with `agent_id`, and context a
 * hook returns there goes to the subagent, not to the node's own thread. A note
 * delivered there was gone: the subagent read it, the offset moved, the engine
 * counted it as shown, and the agent it was written for never saw it — not
 * mid-turn and not in its next prompt. Exactly when a node is busiest, sat
 * waiting on the subagents it dispatched, every tool call is one of theirs.
 * Left alone, the note waits for the node's own next tool call, or its next
 * prompt.
 */
const fromSubagent = () => {
  try {
    const input = JSON.parse(readFileSync(0, "utf8") || "{}");
    return Boolean(input.agent_id ?? input.agentId ?? input.parentToolCallId);
  } catch {
    return false;
  }
};

const main = () => {
  if (!OUTBOX || !NODE) return;
  if (fromSubagent()) return;
  const base = `${dirname(OUTBOX)}/inbox/${NODE}`;
  // Parallel tool calls fire their hooks at once, and two hooks reading the
  // same offset would both deliver. The loser prints nothing: whatever it
  // would have said reaches the next tool call.
  const lock = `${base}.lock`;
  try {
    mkdirSync(lock);
  } catch {
    try {
      if (Date.now() - statSync(lock).mtimeMs < STALE_MS) return;
      rmdirSync(lock);
      mkdirSync(lock);
    } catch {
      return;
    }
  }
  try {
    let offset = 0;
    try {
      offset = Number.parseInt(readFileSync(`${base}.offset`, "utf8"), 10) || 0;
    } catch { /* nothing delivered yet */ }
    let fd;
    try {
      fd = openSync(`${base}.jsonl`, "r");
    } catch {
      return; // nothing published since the turn started
    }
    const chunks = [];
    const buf = Buffer.alloc(64 * 1024);
    let pos = offset;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      pos += n;
    }
    closeSync(fd);
    const data = Buffer.concat(chunks);
    // whole lines only: a partial one is a write still in flight
    const end = data.lastIndexOf(0x0a);
    if (end < 0) return;
    const lines = data.subarray(0, end).toString("utf8").split("\n").filter(Boolean);
    const texts = [];
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (typeof entry.text === "string") texts.push(entry.text);
      } catch { /* skip a line that is not ours */ }
    }
    if (texts.length) {
      const context = "[events] published by the rest of this task while you were working, " +
        "oldest first. Nothing behind a ref has been fetched for you.\n" + texts.join("\n");
      const out = FORMAT === "copilot"
        ? { additionalContext: context }
        : { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } };
      process.stdout.write(JSON.stringify(out));
    }
    // after printing: a hook killed in between delivers twice rather than never
    writeFileSync(`${base}.offset`, String(offset + end + 1));
  } finally {
    try {
      rmdirSync(lock);
    } catch { /* already gone */ }
  }
};

try {
  main();
} catch {
  // a broken inbox must never fail the tool call it rode in on
}
process.exit(0);
