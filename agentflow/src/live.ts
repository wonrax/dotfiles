/**
 * The dashboard's streams: a snapshot first, then only what changed. The
 * plain streams (`/events`, `/board/events`) send the whole record or board on
 * every change, which is what a script wants and what a phone cannot afford: a
 * day-old task is half a megabyte, several times a minute.
 */
import { createGzip } from "node:zlib";
import * as store from "./store.ts";
import * as tasks from "./tasks.ts";
import type { TaskEventRecord, TaskRecord } from "./model.ts";

type Send = (event: string, data: unknown) => void;

/** changes closer together than this are one frame */
const SETTLE_MS = 200;
const LOG_MS = 900;
const ARTIFACTS_MS = 3000;
const PING_MS = 15_000;

/** runs `fn` at most once per `ms`, always after the last call */
const settled = (fn: () => void, ms: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    poke: () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        fn();
      }, ms);
    },
    stop: () => clearTimeout(timer),
  };
};

/**
 * Server-sent events, gzipped when the client takes it and flushed after every
 * frame, so that compressing does not hold a frame back.
 */
export const eventStream = (req: Request, setup: (send: Send) => () => void): Response => {
  const gzip = /\bgzip\b/.test(req.headers.get("accept-encoding") ?? "") ? createGzip() : undefined;
  let stop = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const push = (bytes: Uint8Array) => {
        try {
          controller.enqueue(bytes);
        } catch {
          // closed under us; cancel() cleans up
        }
      };
      gzip?.on("data", (chunk: Uint8Array) => push(new Uint8Array(chunk)));
      const enc = new TextEncoder();
      const send: Send = (event, data) => {
        const bytes = enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        if (!gzip) return push(bytes);
        gzip.write(bytes);
        gzip.flush();
      };
      const ping = setInterval(() => send("ping", Date.now()), PING_MS);
      const cleanup = setup(send);
      stop = () => {
        clearInterval(ping);
        cleanup();
        gzip?.destroy();
      };
    },
    cancel: () => stop(),
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      // no-transform also keeps the server from compressing it a second time
      "cache-control": "no-cache, no-transform",
      ...(gzip ? { "content-encoding": "gzip" } : {}),
    },
  });
};

/** what changed between two snapshots of keyed things, remembering the last one */
export const differ = () => {
  let last = new Map<string, string>();
  return (entries: Iterable<[string, unknown]>) => {
    const next = new Map<string, string>();
    const set: [string, unknown][] = [];
    for (const [key, value] of entries) {
      if (value === undefined) continue;
      const json = JSON.stringify(value);
      next.set(key, json);
      if (last.get(key) !== json) set.push([key, value]);
    }
    const gone = [...last.keys()].filter((key) => !next.has(key));
    last = next;
    return { set, gone };
  };
};

/**
 * `board` frames: `{ all, set: TaskSummary[], gone: ids, order }`. The first has
 * every task; `order` is there when the projects were rearranged.
 */
export const boardLive = (send: Send) => {
  const diff = differ();
  let first = true;
  let sent: string[] | undefined;
  const flush = () => {
    const { set, gone } = diff(store.list().map((t) => [t.id, t]));
    const order = store.projectOrder();
    if (first || set.length || gone.length || order !== sent) {
      send("board", {
        all: first,
        set: set.map(([, t]) => t),
        gone,
        order: order === sent ? undefined : order,
      });
    }
    first = false;
    sent = order;
  };
  const later = settled(flush, SETTLE_MS);
  flush();
  const unsubscribe = store.subscribeBoard(() => later.poke());
  return () => {
    unsubscribe();
    later.stop();
  };
};

/** the parts of a log line the live stats are counted from; undefined for a line with none */
export const statsLine = (line: string): string | undefined => {
  if (!line.startsWith("{")) return undefined;
  // deno-lint-ignore no-explicit-any
  let ev: any;
  try {
    ev = JSON.parse(line);
  } catch {
    return undefined;
  }
  const { type, subtype, model, message, parent_tool_use_id, usage, data } = ev;
  switch (type) {
    case "system":
      return subtype === "init" ? JSON.stringify({ type, subtype, model }) : undefined;
    case "assistant":
      return message?.usage && !parent_tool_use_id
        ? JSON.stringify({ type, message: { model: message.model, usage: message.usage } })
        : undefined;
    case "turn.completed":
      return JSON.stringify({ type, usage });
    case "assistant.turn_start":
      return JSON.stringify({ type });
    case "assistant.message":
      return JSON.stringify({
        type,
        data: { model: data?.model, outputTokens: data?.outputTokens },
      });
  }
};

const runKey = (r: { node: string; visit: number }) => `${r.node}:${r.visit}`;

/**
 * One task, live. Frames: `events` (a list, the backlog past `since` first),
 * `task` ({ all, set, unset, runs, gone }; runs come without their prompts, see
 * `store.updateFrame`), `log` ({ node, chunk } with only what the stats need, a
 * sign that the node wrote more), and `artifacts` (the listing, on any change:
 * agents write files without announcing them).
 */
export const taskLive = (id: string, since: number, send: Send) => {
  const fields = differ(), runs = differ();
  let first = true;
  const flush = () => {
    const task = store.get(id);
    if (!task) return;
    const { runs: list, ...rest } = store.updateFrame(task);
    const f = fields(Object.entries(rest as Omit<TaskRecord, "runs">));
    const r = runs(list.map((run) => [runKey(run), run]));
    if (first || f.set.length || f.gone.length || r.set.length || r.gone.length) {
      send("task", {
        all: first,
        set: Object.fromEntries(f.set),
        unset: f.gone,
        runs: r.set.map(([, run]) => run),
        gone: r.gone,
      });
    }
    first = false;
  };
  const task = settled(flush, SETTLE_MS);

  const partial = new Map<string, string>();
  const logs = new Map<string, string[]>();
  const log = settled(() => {
    for (const [node, lines] of logs) send("log", { node, chunk: lines.join("\n") });
    logs.clear();
  }, LOG_MS);

  let lastSeq = since;
  let fresh: TaskEventRecord[] = store.events(id, since);
  const flushEvents = () => {
    if (!fresh.length) return;
    lastSeq = fresh.at(-1)!.seq;
    send("events", fresh);
    fresh = [];
  };
  const events = settled(flushEvents, SETTLE_MS);

  flush();
  flushEvents();
  const unsubscribe = store.subscribeTask(id, (event, data) => {
    if (event === "event") {
      const ev = data as TaskEventRecord;
      if (ev.seq > lastSeq) fresh.push(ev);
      events.poke();
    } else if (event === "log") {
      const { node, chunk } = data as { node: string; chunk: string };
      const lines = ((partial.get(node) ?? "") + chunk).split("\n");
      partial.set(node, lines.pop()!);
      const held = logs.get(node) ?? [];
      logs.set(node, held);
      for (const line of lines) {
        const kept = statsLine(line);
        if (kept) held.push(kept);
      }
      log.poke();
    } else task.poke();
  });

  let listing = "", walking = false, over = false;
  const walk = async () => {
    if (walking) return;
    walking = true;
    try {
      const next = await tasks.artifacts(id);
      const json = JSON.stringify(next);
      if (json !== listing && !over) send("artifacts", next);
      listing = json;
    } catch {
      // the task was removed
    } finally {
      walking = false;
    }
  };
  walk();
  const walker = setInterval(walk, ARTIFACTS_MS);
  return () => {
    over = true;
    clearInterval(walker);
    unsubscribe();
    for (const s of [task, log, events]) s.stop();
  };
};
