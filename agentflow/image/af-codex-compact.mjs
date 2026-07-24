/**
 * Compact one codex thread. `codex exec` has no way to: `/compact` exists only
 * in its TUI, and exec sends it to the model as a prompt. The app server that
 * comes with the CLI does it, on the same CODEX_HOME, and `codex exec resume`
 * picks the thread up from there. Measured on 0.179.
 *
 * Usage: node af-codex-compact.mjs <thread id> <thread/resume params as JSON>
 * Prints one JSON line: { before, after, total } or { error }.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const [, , threadId, params] = process.argv;
/** a compaction is one model call; past this the server is stuck, not slow */
const LIMIT_MS = 10 * 60_000;

const server = spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "inherit"] });
const finish = (out) => {
  console.log(JSON.stringify(out));
  server.kill();
  process.exit(out.error ? 1 : 0);
};
setTimeout(() => finish({ error: "codex did not finish compacting in 10 minutes" }), LIMIT_MS);
server.on("error", (e) => finish({ error: String(e) }));
server.on("exit", (code) => finish({ error: `codex app-server exited with ${code}` }));

const pending = new Map();
let nextId = 0;
const send = (message) => server.stdin.write(JSON.stringify(message) + "\n");
const call = (method, args) =>
  new Promise((resolve) => {
    pending.set(++nextId, resolve);
    send({ id: nextId, method, params: args });
  });

let before, usage, failure, compacted = false, started = false;
createInterface({ input: server.stdout }).on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.id !== undefined && pending.has(m.id)) {
    const resolve = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) return finish({ error: m.error.message ?? JSON.stringify(m.error) });
    return resolve(m.result);
  }
  const p = m.params ?? {};
  if (p.threadId !== threadId) return;
  if (m.method === "thread/tokenUsage/updated") {
    usage = p.tokenUsage;
    // the first one replays where the thread stood when it was resumed
    before ??= usage?.last?.totalTokens;
  } else if (m.method === "item/completed" && p.item?.type === "contextCompaction") {
    compacted = true;
  } else if (m.method === "error") {
    failure = p.error?.message ?? failure;
  } else if (m.method === "turn/completed" && started) {
    const error = p.turn?.error?.message ?? failure;
    if (error || !compacted) return finish({ error: error ?? "the thread was not compacted" });
    finish({ before, after: usage?.last?.totalTokens, total: usage?.total });
  }
});

await call("initialize", { clientInfo: { name: "agentflow", version: "1" } });
send({ method: "initialized" });
await call("thread/resume", { ...JSON.parse(params ?? "{}"), threadId });
started = true;
await call("thread/compact/start", { threadId });
