import { useEffect, useRef, useState } from "react";
import { requestJson, taskPath } from "@/lib/api";
import { contextWindow } from "@/lib/format";
import type { LlmStats, NodeRun, TaskEvent, TaskRecord } from "@/lib/types";

export interface TaskStream {
  task: TaskRecord | null;
  events: TaskEvent[];
  /** per node: bumped whenever its running visit wrote more, the signal to refetch the log */
  logTick: Record<string, number>;
  /** per node: usage read off the running visit's stream, until its record lands */
  liveLlm: Record<string, LlmStats>;
  /** bumped when an agent announces a file under artifacts/ */
  artifactTick: number;
  error?: string;
  setTask: (task: TaskRecord) => void;
}

/**
 * One task, live: its record, its whole event stream (since=0 replays the
 * backlog before going live), and the signals that a running visit's log grew.
 * State updates are batched onto animation frames, because a replayed backlog
 * arrives thousands of events at a time and a running node writes a chunk
 * every few milliseconds.
 */
export function useTask(id: string | null): TaskStream {
  const [task, setTask] = useState<TaskRecord | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [logTick, setLogTick] = useState<Record<string, number>>({});
  const [liveLlm, setLiveLlm] = useState<Record<string, LlmStats>>({});
  const [artifactTick, setArtifactTick] = useState(0);
  const [error, setError] = useState<string>();
  const pending = useRef({ events: [] as TaskEvent[], ticks: new Set<string>(), frame: 0 });

  useEffect(() => {
    setTask(null);
    setEvents([]);
    setLogTick({});
    setLiveLlm({});
    setError(undefined);
    if (!id) return;
    let alive = true;
    requestJson<TaskRecord>(taskPath(id))
      .then((record) => alive && setTask(record))
      .catch((e) => alive && setError(String(e.message ?? e)));

    const buf = pending.current;
    buf.events = [];
    buf.ticks.clear();
    const flush = () => {
      buf.frame = 0;
      if (!alive) return;
      if (buf.events.length) {
        const batch = buf.events;
        buf.events = [];
        setEvents((list) => list.concat(batch));
      }
      if (buf.ticks.size) {
        const nodes = [...buf.ticks];
        buf.ticks.clear();
        setLogTick((ticks) => {
          const next = { ...ticks };
          for (const node of nodes) next[node] = (next[node] ?? 0) + 1;
          return next;
        });
      }
    };
    const schedule = () => buf.frame ||= requestAnimationFrame(flush);

    const source = new EventSource(taskPath(id, "/events?since=0"));
    source.addEventListener("event", (e) => {
      const record = JSON.parse((e as MessageEvent).data) as TaskEvent;
      buf.events.push(record);
      if (record.refs?.some((ref) => ref.includes("/artifacts/"))) setArtifactTick((n) => n + 1);
      schedule();
    });
    source.addEventListener("update", (e) => {
      const next = JSON.parse((e as MessageEvent).data) as TaskRecord;
      // the update frame leaves out run prompts; carry across the ones already held
      setTask((prev) => {
        const held = new Map(
          (prev?.runs ?? []).filter((run) => run.prompt !== undefined)
            .map((run) => [`${run.node}:${run.visit}`, run.prompt]),
        );
        for (const run of next.runs) run.prompt ??= held.get(`${run.node}:${run.visit}`);
        return next;
      });
    });
    source.addEventListener("node", (e) => {
      const run = JSON.parse((e as MessageEvent).data) as NodeRun;
      setTask((prev) => {
        if (!prev) return prev;
        const runs = prev.runs.slice();
        const at = runs.findIndex((r) => r.node === run.node && r.visit === run.visit);
        if (at >= 0) runs[at] = { ...run, prompt: run.prompt ?? runs[at].prompt };
        else runs.push(run);
        return { ...prev, runs };
      });
      if (run.status === "running") {
        setLiveLlm((m) => {
          const { [run.node]: _, ...rest } = m;
          return rest;
        });
      }
    });
    source.addEventListener("log", (e) => {
      const { node, chunk } = JSON.parse((e as MessageEvent).data) as { node: string; chunk: string };
      buf.ticks.add(node);
      const stats = statsFrom(chunk);
      if (stats) {
        setLiveLlm((m) => ({ ...m, [node]: merge(m[node] ?? {}, stats) }));
      }
      schedule();
    });
    return () => {
      alive = false;
      source.close();
      if (buf.frame) cancelAnimationFrame(buf.frame);
      buf.frame = 0;
    };
  }, [id]);

  return { task, events, logTick, liveLlm, artifactTick, error, setTask };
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

/**
 * A visit's log. A finished visit is fetched once and cached; a running one is
 * refetched off the file (not assembled from chunks, so a visit picked up
 * mid-turn still reads from its first word) whenever `tick` moves, at most
 * every 900ms, and a quarter as often once it passes a megabyte.
 */
const cache = new Map<string, Promise<string>>();
export function useVisitLog(taskId: string, run: NodeRun, tick: number, enabled: boolean) {
  const [text, setText] = useState<string | null>(null);
  const running = run.status === "running";
  const last = useRef({ at: 0, timer: 0 as number | undefined, len: 0 });
  const url = taskPath(taskId, `/log/${run.node}/${run.visit}`);

  useEffect(() => {
    if (!enabled || running) return;
    let alive = true;
    let p = cache.get(url);
    if (!p) {
      p = fetch(url).then((r) => (r.ok ? r.text() : run.output ?? "")).catch(() => run.output ?? "");
      cache.set(url, p);
      // a cache across every task ever opened is how the old tab grew without bound
      if (cache.size > 60) cache.delete(cache.keys().next().value!);
    }
    p.then((t) => alive && setText(t));
    return () => {
      alive = false;
    };
  }, [url, enabled, running, run.output]);

  useEffect(() => {
    if (!enabled || !running) return;
    const state = last.current;
    const every = state.len > 1e6 ? 3600 : 900;
    const pull = () => {
      state.timer = undefined;
      state.at = Date.now();
      fetch(url).then((r) => (r.ok ? r.text() : "")).then((t) => {
        state.len = t.length;
        setText(t);
      }).catch(() => {});
    };
    if (state.timer) return;
    const wait = Math.max(0, every - (Date.now() - state.at));
    state.timer = window.setTimeout(pull, wait);
  }, [url, enabled, running, tick]);

  useEffect(() => () => clearTimeout(last.current.timer), []);

  return text;
}
