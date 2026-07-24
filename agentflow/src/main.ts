import { describe, reachable } from "./reflect.ts";
import { stateDir } from "./engine.ts";
import { serveLocally } from "./listen.ts";
import { boardLive, eventStream, taskLive } from "./live.ts";
import { fullOutput, readLogWindow } from "./logview.ts";
import { bundled } from "./workflows.ts";
import {
  grepTranscript,
  indexTranscript,
  renderTranscript,
  sliceTranscript,
} from "./transcript.ts";
import type { TaskEventRecord } from "./model.ts";
import * as store from "./store.ts";
import * as tasks from "./tasks.ts";

const PORT = Number(Deno.env.get("AGENTFLOW_PORT") ?? 4200);
// The dashboard, built from web/. The nix package builds it into a store path
// of its own and points this at it; from a checkout it is web/dist, which
// `npm run build` writes.
const WEB_ROOT = Deno.env.get("AGENTFLOW_WEB_ROOT") ??
  new URL("../web/dist", import.meta.url).pathname;
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

// A rejected fire-and-forget promise anywhere must not kill the daemon.
globalThis.addEventListener("unhandledrejection", (e) => {
  console.error("unhandled rejection:", e.reason);
  e.preventDefault();
});

await Deno.mkdir(`${stateDir()}/ws`, { recursive: true });
await tasks.loadConfig();
await store.load();

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

const text = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

const sse = (setup: (send: (event: string, data: unknown) => void) => () => void) => {
  let cleanup: (() => void) | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          // controller already closed; cancel() handles cleanup
        }
      };
      ping = setInterval(() => send("ping", Date.now()), 15_000);
      cleanup = setup(send);
    },
    cancel() {
      clearInterval(ping);
      cleanup?.();
    },
  });
  return new Response(body, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
};

/**
 * Live task stream. With ?since=<seq> the backlog is replayed first, so a
 * dispatcher that was away misses nothing. The stream lives in memory, so the
 * backlog and the subscription are taken in one tick and nothing can land in
 * between — the seq check is belt-and-braces against a double send.
 */
const taskStream = (id: string, since?: number) =>
  sse((send) => {
    if (since === undefined) return store.subscribeTask(id, send);

    let lastSeq = since;
    for (const ev of store.events(id, since)) {
      lastSeq = Math.max(lastSeq, ev.seq);
      send("event", ev);
    }
    const unsubscribe = store.subscribeTask(id, (event, data) => {
      if (event === "event") {
        const ev = data as TaskEventRecord;
        if (ev.seq <= lastSeq) return;
        lastSeq = ev.seq;
      }
      send(event, data);
    });
    const task = store.get(id);
    if (task) send("update", store.updateFrame(task));
    return unsubscribe;
  });

/**
 * Transcript views: raw by default, an index / slice / grep of it, the
 * dashboard's windows of it, or one call's whole output.
 */
const transcript = async (id: string, node: string, visit: string, q: URLSearchParams) => {
  const path = `${stateDir()}/logs/${id}/${node}-${visit}.log`;
  let raw: string;
  try {
    if (q.has("window")) {
      const at = (key: string) => q.has(key) ? Number(q.get(key)) || 0 : undefined;
      return json(
        await readLogWindow(path, {
          from: at("from"),
          before: at("before"),
          final: q.has("final"),
        }),
      );
    }
    raw = await Deno.readTextFile(path);
  } catch {
    return text("no transcript", 404);
  }
  const output = q.get("output");
  if (output) {
    const whole = fullOutput(raw, output);
    return whole === undefined ? text("no such call", 404) : text(whole);
  }
  if (q.get("index") !== null) return json(indexTranscript(raw));
  const grep = q.get("grep");
  if (grep) {
    try {
      return json(grepTranscript(raw, grep, Number(q.get("context") ?? 1)));
    } catch (e) {
      return json({ error: `bad grep pattern: ${e instanceof Error ? e.message : e}` }, 400);
    }
  }
  const events = q.get("events");
  if (events) {
    const [from, to] = events.split("-").map(Number);
    if (!Number.isFinite(from)) return json({ error: "events wants A-B, e.g. 40-55" }, 400);
    raw = sliceTranscript(raw, from, Number.isFinite(to) ? to : from);
  }
  return text(q.get("render") !== null ? renderTranscript(raw) : raw);
};

const MEDIA: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};
const TEXT = new Set(
  (".txt .log .md .json .jsonl .yaml .yml .toml .csv .diff .patch .html .htm .xml .sh .ts .js " +
    ".py .rs .go .sql .out .err").split(" "),
);

/**
 * A file out of a directory that was written from inside a container, which
 * is what makes two refusals necessary that a plain read would not need. A
 * path that resolves outside the directory — `..`, or a symlink the agent
 * planted, and the operator's codex credential sits on the same mount — is
 * checked after every link is resolved, not before. And nothing is served
 * with a type the browser would execute on this origin: HTML arrives as text,
 * every response is sandboxed and nosniffed, because a page the container
 * authored running here has the unauthenticated API of every task on the box.
 */
const serveFile = async (root: string, encoded: string, req: Request): Promise<Response> => {
  const segments = encoded.split("/").map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return "";
    }
  });
  if (segments.some((s) => !s || s === "." || s === ".." || /[\0/\\]/.test(s))) {
    return text("not found", 404);
  }
  const rel = segments.join("/");
  let rootReal: string;
  let fileReal: string;
  try {
    rootReal = await Deno.realPath(root);
    fileReal = await Deno.realPath(`${root}/${rel}`);
  } catch {
    return text("not found", 404);
  }
  if (!fileReal.startsWith(`${rootReal}/`)) return text("not found", 404);
  const stat = await Deno.stat(fileReal).catch(() => undefined);
  if (!stat?.isFile) return text("not found", 404);
  // the dashboard redraws its thumbnails on every update frame; a screenshot
  // that has not changed should cost a revalidation, not a download
  const etag = `"${stat.size}-${stat.mtime?.getTime() ?? 0}"`;
  if (req.headers.get("if-none-match")?.replace(/^W\//, "") === etag) {
    return new Response(null, { status: 304 });
  }
  const ext = rel.slice(rel.lastIndexOf(".")).toLowerCase();
  const type = MEDIA[ext] ??
    (TEXT.has(ext) ? "text/plain; charset=utf-8" : "application/octet-stream");
  const file = await Deno.open(fileReal, { read: true });
  return new Response(file.readable, {
    headers: {
      "content-type": type,
      "content-length": String(stat.size),
      etag,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      // an agent overwrites its screenshot; the operator reloads and sees the
      // new one
      "cache-control": "no-cache",
    },
  });
};

const route = async (req: Request, path: string, q: URLSearchParams): Promise<Response> => {
  const post = req.method === "POST";
  const body = post ? await req.json().catch(() => ({})) : {};

  if (path === "/api/board") return json(store.list());
  if (path === "/api/workflows") return json(bundled);
  if (path === "/api/board/order" && post) {
    const ids: unknown = body.projects;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
      return json({ error: "projects wants a list of project ids" }, 400);
    }
    await store.setProjectOrder(ids);
    return json({ projects: ids });
  }
  if (path === "/api/board/live") return eventStream(req, boardLive);
  if (path === "/api/board/events") return sse((send) => store.subscribeBoard(send));
  // every open escalation on the board: what an operator, person or agent, owes an answer
  if (path === "/api/inbox") return json(tasks.inbox());

  // the same checks and resolution a spawn makes, reported instead of acted on
  if (path === "/api/spawn/check" && post) return json(tasks.checkSpawn(body));
  // the check, plus the first turn one node would be handed: { request, node }
  if (path === "/api/spawn/render" && post) {
    return json(await tasks.renderSpawn(body.request ?? {}, String(body.node ?? "")));
  }
  // the request and graph types with their doc comments, read from model.ts
  if (path === "/api/schema") return json(reachable(["SpawnRequest"]).map(describe));
  if (path === "/api/spawn" && post) {
    const { task, joined } = tasks.spawn(body);
    return json({ id: task.id, joined, record: task });
  }

  /**
   * A task is addressable by id or by key, because whoever is emitting into "the
   * task for PR 42" knows the PR and not the id agentflow gave it.
   */
  const m = path.match(/^\/api\/task\/([\w.:-]+)(\/.*)?$/);
  if (!m) return text("not found", 404);
  const [, handle, rest = ""] = m;
  const id = store.resolve(handle)?.id ?? handle;

  if (!rest) {
    const task = store.get(id);
    return task ? json(task) : json({ error: `no task "${id}"` }, 404);
  }

  if (rest === "/live") {
    if (!store.get(id)) return json({ error: `no task "${id}"` }, 404);
    return eventStream(req, (send) => taskLive(id, Number(q.get("since")) || 0, send));
  }
  // a run's prompt, which the live stream leaves out
  const asked = rest.match(/^\/prompt\/([\w-]+)\/(\d+)$/);
  if (asked) {
    const run = store.get(id)?.runs.find((r) =>
      r.node === asked[1] && r.visit === Number(asked[2])
    );
    return text(run?.prompt ?? "", run ? 200 : 404);
  }
  if (rest === "/events") {
    const since = q.get("since");
    return taskStream(id, since === null ? undefined : Number(since) || 0);
  }
  if (rest === "/log") return json(store.events(id, Number(q.get("since") ?? 0)));

  if (rest === "/paths") return json(tasks.paths(id));
  if (rest === "/artifacts") return json(await tasks.artifacts(id));
  if (rest === "/meta") return json(post ? tasks.setMeta(id, body) : tasks.meta(id));
  // files out of the two directories agents write to: artifacts outlive the
  // workspace, refs go with it
  const file = rest.match(/^\/(artifacts|refs)\/(.+)$/);
  if (file && !post) {
    const p = tasks.paths(id);
    return await serveFile(file[1] === "refs" ? p.refs : p.artifacts, file[2], req);
  }
  // GET reads the ceilings that could park it and what each has spent; POST
  // moves this task's own, and resumes it when the move is what was holding it
  if (rest === "/budget") return json(post ? tasks.setBudget(id, body) : tasks.budget(id));
  if (rest === "/interject" && post) return json(tasks.interject(id, body));
  if (rest === "/emit" && post) return json(tasks.emit(id, body));
  if (rest === "/stop" && post) return json(await tasks.stop(id));
  if (rest === "/archive" && post) return json(tasks.archive(id, body.archived !== false));
  if (rest === "/resume" && post) return json(tasks.resume(id));
  if (rest === "/poke" && post) return json(tasks.poke(id, body));
  if (rest === "/approve" && post) return json(tasks.approve(id, body));
  if (rest === "/resolve" && post) return json(tasks.resolve(id, body));
  if (rest === "/rerun" && post) return json(await tasks.rerun(id, body));
  if (rest === "/cleanup" && post) return json(await tasks.cleanup(id, body));
  if (rest === "/remove" && post) {
    return json({ removed: id, ...await tasks.remove(id) });
  }
  if (rest === "/workflow") {
    const task = store.get(id);
    if (!task) return json({ error: `no task "${id}"` }, 404);
    if (!post) return json(task.workflow);
    return json(tasks.setWorkflow(id, body.workflow ?? body, { interrupt: body.interrupt }));
  }
  if (rest === "/child-workflows") {
    const task = store.get(id);
    if (!task) return json({ error: `no task "${id}"` }, 404);
    if (!post) return json(task.request.childWorkflows ?? {});
    return json(tasks.setChildWorkflows(id, body.childWorkflows ?? body));
  }
  if (rest === "/task") {
    const task = store.get(id);
    if (!task) return json({ error: `no task "${id}"` }, 404);
    if (!post) return json({ task: task.request.task });
    return json(tasks.setTask(id, body.task ?? body.text, { interrupt: body.interrupt }));
  }

  const log = rest.match(/^\/log\/([\w-]+)\/(\d+)$/);
  if (log) return await transcript(id, log[1], log[2], q);

  return text("not found", 404);
};

serveLocally(PORT, async (req) => {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path.startsWith("/api/")) {
    try {
      return await route(req, path, url.searchParams);
    } catch (e) {
      const status = e instanceof tasks.TaskError ? e.status : 500;
      const message = e instanceof Error ? e.message : String(e);
      if (status === 500) console.error(`${path} failed:`, e);
      // the field it is about, when it is about one, so a form can say it there
      const field = e instanceof tasks.TaskError ? e.field : undefined;
      return json({ error: message, ...(field ? { field } : {}) }, status);
    }
  }

  if (path === "/sdk.ts" || path === "/sdk") {
    const src = await Deno.readTextFile(new URL("../sdk/standalone.ts", import.meta.url));
    return new Response(src, { headers: { "content-type": "application/typescript" } });
  }

  const file = path === "/" ? "/index.html" : path;
  try {
    const body = await Deno.readFile(`${WEB_ROOT}${file}`);
    const ext = file.slice(file.lastIndexOf("."));
    // assets carry a content hash in their name, so only the page itself can go stale
    const cache = file.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
    return new Response(body, {
      headers: { "content-type": TYPES[ext] ?? "text/plain", "cache-control": cache },
    });
  } catch {
    return text("not found", 404);
  }
});

console.log(`agentflow dashboard: http://127.0.0.1:${PORT}`);

/**
 * The sweep runs the clock: due timers, settled bursts of events, and turns that
 * have gone silent long enough to be worth probing. Auto-resume comes after it
 * so a task the restart interrupted is picked up by a daemon that is already
 * watching, and after `serve` so the dashboard answers while containers start.
 */
tasks.startSweep();

/**
 * Task containers run as root and write into the operator's repo and state
 * dir. On Linux that is only safe under a rootless daemon, where container
 * root is the operator's uid; a rootful one leaves root-owned files that the
 * daemon, running as the operator, then cannot remove — a git worktree that
 * stays registered, a branch that will not delete. Said once at start, since
 * the failures it causes surface much later and somewhere else.
 */
if (Deno.build.os === "linux") {
  new Deno.Command("docker", {
    args: ["info", "-f", "{{json .SecurityOptions}}"],
    stdout: "piped",
    stderr: "null",
  })
    .output()
    .then((r) => {
      const opts = new TextDecoder().decode(r.stdout);
      if (r.success && !opts.includes("rootless")) {
        console.error(
          `warning: docker (${Deno.env.get("DOCKER_HOST") ?? "the default socket"}) is not ` +
            `rootless. Task containers write into your repos as root, and teardown will not be ` +
            `able to remove what they leave; point DOCKER_HOST at a rootless daemon (see README).`,
        );
      }
    })
    .catch(() => {});
}

tasks.autoResume().catch((e) => console.error("auto-resume failed:", e));

// Graceful shutdown: interrupt running workflows (their checkpoint at the
// current node is already persisted), kill in-container agent turns so a later
// revive doesn't contend with orphans on the same session, flush pending writes.
let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: checkpointing running tasks and shutting down…`);
  await tasks.stopAllForShutdown().catch((e) => console.error("shutdown sweep failed:", e));
  await store.flush();
  Deno.exit(0);
};
Deno.addSignalListener("SIGINT", () => shutdown("SIGINT"));
Deno.addSignalListener("SIGTERM", () => shutdown("SIGTERM"));
