import { useEffect, useRef, useState } from "react";
import { ApiError, requestJson, taskPath } from "@/lib/api";
import { contextWindow } from "@/lib/format";
import { openLive } from "@/lib/live";
import type { ArtifactListing, LlmStats, NodeRun, TaskEvent, TaskRecord } from "@/lib/types";

export interface TaskStream {
  task: TaskRecord | null;
  events: TaskEvent[];
  /** per node: bumped whenever its running visit wrote more, the signal to read on in the log */
  logTick: Record<string, number>;
  /** per node: usage read off the running visit's stream, until its record lands */
  liveLlm: Record<string, LlmStats>;
  /** the task's artifacts directory, sent again whenever a file in it changes */
  artifacts: ArtifactListing | null;
  /** the stream is up; false while it is being reconnected */
  live: boolean;
  /** why there is no task to show */
  error?: string;
}

interface TaskFrame {
  all: boolean;
  set: Partial<TaskRecord>;
  unset: string[];
  runs: NodeRun[];
  gone: string[];
}

const runKey = (run: NodeRun) => `${run.node}:${run.visit}`;

const patched = (prev: TaskRecord | null, frame: TaskFrame): TaskRecord | null => {
  if (frame.all) return { ...frame.set, runs: frame.runs } as TaskRecord;
  if (!prev) return prev;
  const next = { ...prev, ...frame.set };
  for (const key of frame.unset) delete (next as unknown as Record<string, unknown>)[key];
  if (frame.runs.length || frame.gone.length) {
    const gone = new Set(frame.gone);
    const runs = prev.runs.filter((run) => !gone.has(runKey(run)));
    const at = new Map(runs.map((run, i) => [runKey(run), i]));
    for (const run of frame.runs) {
      const i = at.get(runKey(run));
      if (i === undefined) runs.push(run);
      else runs[i] = run;
    }
    next.runs = runs;
  }
  return next;
};

/**
 * One task, live: its record, its events and its artifacts, off one stream
 * that sends everything once and then what changed. Reconnecting asks only for
 * the events it has not seen, and is told the record afresh.
 */
export function useTask(id: string | null): TaskStream {
  const [task, setTask] = useState<TaskRecord | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [logTick, setLogTick] = useState<Record<string, number>>({});
  const [liveLlm, setLiveLlm] = useState<Record<string, LlmStats>>({});
  const [artifacts, setArtifacts] = useState<ArtifactListing | null>(null);
  const [live, setLive] = useState(true);
  const [error, setError] = useState<string>();

  useEffect(() => {
    setTask(null);
    setEvents([]);
    setLogTick({});
    setLiveLlm({});
    setArtifacts(null);
    setLive(true);
    setError(undefined);
    if (!id) return;
    let alive = true;
    let lastSeq = 0;
    const running = new Set<string>();
    const tick = (nodes: string[]) =>
      nodes.length && setLogTick((ticks) => {
        const next = { ...ticks };
        for (const node of nodes) next[node] = (next[node] ?? 0) + 1;
        return next;
      });

    const close = openLive({
      url: () => taskPath(id, `/live?since=${lastSeq}`),
      onState: (up) => {
        setLive(up);
        if (up) return;
        // a task that was deleted refuses the stream, which says nothing about why
        requestJson(taskPath(id, "/meta")).catch((e) => {
          if (alive && e instanceof ApiError && e.status === 404) {
            setError(e.message);
            close();
          }
        });
      },
      // what a running visit wrote meanwhile went unannounced
      onReopen: () => tick([...running].map((key) => key.slice(0, key.lastIndexOf(":")))),
      on: {
        task: (frame: TaskFrame) => {
          if (frame.all) running.clear();
          for (const run of frame.runs) {
            const key = runKey(run);
            if (run.status !== "running") running.delete(key);
            else if (!running.has(key)) {
              running.add(key);
              // counted from nothing for each visit
              setLiveLlm(({ [run.node]: _, ...rest }) => rest);
            }
          }
          setTask((prev) => patched(prev, frame));
        },
        events: (list: TaskEvent[]) => {
          const fresh = list.filter((ev) => ev.seq > lastSeq);
          if (!fresh.length) return;
          lastSeq = fresh.at(-1)!.seq;
          setEvents((held) => held.concat(fresh));
        },
        log: ({ node, chunk }: { node: string; chunk: string }) => {
          const stats = statsFrom(chunk);
          if (stats) setLiveLlm((m) => ({ ...m, [node]: merge(m[node] ?? {}, stats) }));
          tick([node]);
        },
        artifacts: setArtifacts,
      },
    });
    return () => {
      alive = false;
      close();
    };
  }, [id]);

  return { task, events, logTick, liveLlm, artifacts, live, error };
}

type Delta = {
  model?: string;
  turns: number;
  usage?: Record<string, number>;
  codex?: Record<string, number>;
  copilotOutput?: number;
};

function statsFrom(chunk: string): Delta | undefined {
  let found: Delta | undefined;
  for (const line of chunk.split("\n")) {
    if (!line.startsWith("{")) continue;
    // deno-lint-ignore no-explicit-any
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "system" && event.subtype === "init") {
      found ??= { turns: 0 };
      found.model = event.model;
    }
    // a subagent's messages carry the call that spawned them; their usage is not this thread's context
    if (event.type === "assistant" && event.message?.usage && !event.parent_tool_use_id) {
      found ??= { turns: 0 };
      found.model ??= event.message.model;
      found.turns++;
      found.usage = event.message.usage;
    }
    if (event.type === "turn.completed") {
      found ??= { turns: 0 };
      found.turns++;
      found.codex = event.usage ?? {};
    }
    // copilot says only output tokens as it goes; input arrives when it exits
    if (event.type === "assistant.turn_start") {
      found ??= { turns: 0 };
      found.turns++;
    }
    if (event.type === "assistant.message" && event.data) {
      found ??= { turns: 0 };
      found.model ??= event.data.model;
      found.copilotOutput = (found.copilotOutput ?? 0) + (event.data.outputTokens ?? 0);
    }
  }
  return found;
}

/**
 * Claude's usage is per message, so turns and output add up and context is the
 * latest message's. Codex reports the whole thread on every turn.completed, so
 * those are assigned rather than added.
 */
function merge(stats: LlmStats, d: Delta): LlmStats {
  const next = { ...stats };
  if (d.model) next.model ??= d.model;
  next.turns = (next.turns ?? 0) + d.turns;
  if (d.usage) {
    const u = d.usage;
    next.outputTokens = (next.outputTokens ?? 0) + (u.output_tokens ?? 0);
    next.contextTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) +
      (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
    next.contextWindow = contextWindow(next.model);
    next.contextPct = next.contextWindow
      ? Math.round((next.contextTokens / next.contextWindow) * 100)
      : undefined;
  }
  if (d.codex) {
    next.inputTokens = d.codex.input_tokens ?? 0;
    next.outputTokens = d.codex.output_tokens ?? 0;
  }
  if (d.copilotOutput) next.outputTokens = (next.outputTokens ?? 0) + d.copilotOutput;
  return next;
}

interface LogWindow {
  /** byte offsets in the file: what lies before `start` has not been read */
  start: number;
  end: number;
  size: number;
  text: string;
  head?: string;
}

export interface VisitLog {
  /** null until something was read */
  window: LogWindow | null;
  /** read the stretch before what is held */
  earlier: () => Promise<void>;
  loading: boolean;
}

/**
 * Visits as far as they were read. Coming back to a finished one (`whole`) is
 * instant, and to a running one it reads on from there.
 */
const kept = new Map<string, { window: LogWindow; whole: boolean }>();
const keep = (key: string, window: LogWindow, whole: boolean) => {
  kept.delete(key);
  kept.set(key, { window, whole });
  if (kept.size > 40) kept.delete(kept.keys().next().value!);
};

/**
 * A visit's log, from its end backwards. The newest stretch is read first,
 * earlier ones when asked for, and a running visit is read on from where the
 * last read stopped, at most every 900ms.
 */
export function useVisitLog(taskId: string, run: NodeRun, tick: number, enabled: boolean): VisitLog {
  const running = run.status === "running";
  const path = taskPath(taskId, `/log/${run.node}/${run.visit}`);
  // a visit that was rerun under the same number is another log
  const key = `${path}@${run.startedAt ?? ""}`;
  const [state, setState] = useState<{ key: string; window: LogWindow } | null>(null);
  const [loading, setLoading] = useState(false);
  const held = useRef<{ key: string; window: LogWindow } | null>(null);
  /** reads of one log run one after another: each starts where the last ended */
  const queue = useRef<Promise<void>>(Promise.resolve());
  const readAt = useRef(0);
  const output = useRef(run.output);
  output.current = run.output;

  const put = (window: LogWindow, whole = false) => {
    keep(key, window, whole);
    held.current = { key, window };
    setState({ key, window });
  };
  const get = async (query: string): Promise<LogWindow> => {
    const r = await fetch(`${path}?window&${query}`);
    // a node that never logged still concluded something
    if (r.status === 404) return { start: 0, end: 0, size: 0, text: output.current ?? "" };
    if (!r.ok) throw new Error(`log read failed (${r.status})`);
    return r.json();
  };
  const current = () => held.current?.key === key ? held.current.window : undefined;

  const readOn = async (final: boolean) => {
    const last = final ? "final" : "";
    const before = current();
    if (!before) return put(await get(last));
    const next = await get(`from=${before.end}&${last}`);
    // shorter than what was read: the file was started over
    if (next.start !== before.end) return put(next);
    if (next.end === before.end) return;
    put({ ...before, end: next.end, size: next.size, text: before.text + next.text });
    // more than one read's worth had piled up
    if (next.end < next.size && next.text) await readOn(final);
  };
  const enqueue = (job: () => Promise<void>) =>
    queue.current = queue.current.then(job).catch((e) => console.error("log read failed", e));

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const hit = kept.get(key);
    if (hit && !current()) put(hit.window, hit.whole);
    if (!running) {
      if (!kept.get(key)?.whole) {
        enqueue(async () => {
          if (!alive) return;
          await readOn(true);
          const window = current();
          if (window) keep(key, window, true);
        });
      }
      return () => {
        alive = false;
      };
    }
    const wait = Math.max(0, 900 - (Date.now() - readAt.current));
    const timer = window.setTimeout(() => {
      readAt.current = Date.now();
      enqueue(async () => {
        if (alive || !current()) await readOn(false);
      });
    }, wait);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, running, tick]);

  const earlier = () => {
    setLoading(true);
    return enqueue(async () => {
      const before = current();
      if (!before?.start) return;
      const more = await get(`before=${before.start}`);
      const next = { ...before, start: more.start, head: more.head, text: more.text + before.text };
      put(next, kept.get(key)?.whole);
    }).finally(() => setLoading(false));
  };

  return { window: state?.key === key ? state.window : null, earlier, loading };
}

/** what a visit was asked; read when it is about to be shown, since a poller has megabytes of them */
const prompts = new Map<string, Promise<string>>();
export function usePrompt(taskId: string, run: NodeRun): string | undefined {
  const url = taskPath(taskId, `/prompt/${run.node}/${run.visit}`);
  const key = `${url}@${run.startedAt ?? ""}`;
  const [got, setGot] = useState<{ key: string; text: string }>();
  useEffect(() => {
    let alive = true;
    let p = prompts.get(key);
    if (!p) {
      p = fetch(url).then((r) => {
        if (!r.ok) throw new Error(String(r.status));
        return r.text();
      });
      prompts.set(key, p);
      p.catch(() => prompts.delete(key));
      if (prompts.size > 60) prompts.delete(prompts.keys().next().value!);
    }
    p.then((text) => alive && setGot({ key, text }), () => {});
    return () => {
      alive = false;
    };
  }, [url, key]);
  return got?.key === key ? got.text : undefined;
}
