/**
 * A node's log as display items. Three producers write these logs: Claude
 * Code's `--output-format stream-json`, codex's `--json`, and copilot's
 * `--output-format json`. All are read loosely on
 * purpose: the formats move, and an event this file does not recognise becomes
 * a compact `event` item rather than vanishing, so a node never reads as doing
 * nothing when it was doing something new.
 */

export type ToolState = "running" | "done" | "error";

export type TranscriptItem =
  | { kind: "text"; id: string; text: string }
  | { kind: "reasoning"; id: string; text: string }
  | {
    kind: "tool";
    id: string;
    name: string;
    input: unknown;
    output?: string;
    /** the output's real length, when the daemon sent only the start of it */
    cut?: number;
    isError?: boolean;
    state: ToolState;
    /** when it was called and answered, in ms; codex says neither */
    startedAt?: number;
    endedAt?: number;
    /** seconds a long-running call has reported so far, from heartbeats */
    elapsed?: number;
    /** what a subagent or background task spawned by this call did */
    children?: TranscriptItem[];
    /** background-task description and status, when the call started one */
    task?: { description?: string; status?: string };
    /**
     * A subagent's running tally from claude's `task_progress` ticks: what it is
     * doing now and what it has spent. One per tick otherwise, dozens a minute.
     */
    progress?: { step?: string; tokens?: number; toolUses?: number; durationMs?: number };
  }
  | { kind: "system"; id: string; text: string }
  | {
    kind: "result";
    id: string;
    subtype?: string;
    isError?: boolean;
    turns?: number;
    costUsd?: number;
    durationMs?: number;
    text?: string;
  }
  | { kind: "event"; id: string; type: string; text: string }
  | { kind: "raw"; id: string; text: string };

export type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

/**
 * Something a turn left running beside itself: a subagent, or a shell command
 * sent to the background. Keyed by claude's task id, which is also the agent
 * id a `SendMessage` resumes it by, so a subagent resumed in a later turn is
 * the same task again with one more call on it.
 */
export interface BgTask {
  id: string;
  kind: "agent" | "shell" | "other";
  description: string;
  /** "running" until claude says otherwise: completed, failed, stopped, killed */
  status: string;
  /**
   * the turn goes on without waiting for it. Claude announces every command as a
   * task, and the ones it is waiting for are the turn, not something beside it
   */
  background: boolean;
  startedAt?: number;
  /** the calls that started or resumed it, oldest first: an Agent call, then SendMessages */
  calls: ToolItem[];
  /** what claude said when it ended */
  summary?: string;
  progress?: ToolItem["progress"];
}

export const isLive = (t: BgTask) => !t.status || ["running", "started", "pending"].includes(t.status);

export interface ParsedTranscript {
  items: TranscriptItem[];
  tasks: BgTask[];
}

// deno-lint-ignore no-explicit-any
type Json = any;

const clip = (s: string, n: number) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n)}…` : flat;
};

/** a tool_result's content, which is a string or a list of text/image blocks */
const resultText = (content: Json): string => {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part: Json) =>
      part?.type === "text"
        ? String(part.text ?? "")
        : part?.type === "image"
        ? "[image]"
        : typeof part === "string"
        ? part
        : JSON.stringify(part)
    ).join("\n");
  }
  return JSON.stringify(content, null, 2);
};

/**
 * Events that are bookkeeping the transcript has no use for on their own:
 * token-count ticks, rate-limit snapshots. Recognised, so not shown as unknown.
 */
const CLAUDE_QUIET_SYSTEM = new Set(["thinking_tokens", "background_tasks_changed", "hook_response"]);
const QUIET_TYPES = new Set(["rate_limit_event", "stream_event"]);
/** copilot's streaming fragments and turn markers; the whole message follows each */
const COPILOT_QUIET = new Set([
  "assistant.message_start",
  "assistant.message_delta",
  "assistant.reasoning_delta",
  "assistant.reasoning",
  "assistant.turn_start",
  "assistant.turn_end",
  "assistant.tool_call_delta",
  "assistant.idle",
  "model.call_start",
  "model.call_finished",
  "model.call_final_result",
  "instruction.update",
  // a command's output as it streams; the whole of it lands on execution_complete
  "tool.shell_output",
]);

export function parseTranscript(raw: string): TranscriptItem[] {
  return parseSession(raw).items;
}

const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);

const timeOf = (ev: Json): number | undefined => Date.parse(ev.timestamp ?? ev.written_at ?? "") || undefined;

/**
 * `head` is the few lines from before `raw` that it refers back to: read for
 * the calls and background tasks they name, and not shown.
 */
export function parseSession(raw: string, head?: string): ParsedTranscript {
  const items: TranscriptItem[] = [];
  const tasks = new Map<string, BgTask>();
  /** tool calls by id, wherever they sit (top level or nested), for results to land on */
  const tools = new Map<string, ToolItem>();
  /** background task ids → the tool call that started them */
  const taskTools = new Map<string, ToolItem>();
  /** content blocks already emitted, by message id + block index: stream-json repeats them */
  const seenBlocks = new Set<string>();
  /** codex items by id, so started/updated/completed are one item */
  const codexItems = new Map<string, TranscriptItem>();
  let n = 0;
  const nextId = () => `t${n++}`;

  /**
   * Where an item with this parent goes: under the call that spawned it, else
   * top level. A subagent resumed by SendMessage keeps naming the Agent call
   * that first spawned it, which lives in an earlier visit's log, so its lines
   * are found by their `agent_id` instead — the task id the resume announced —
   * and land under the SendMessage that woke it. One this log never announced
   * at all gets a call of its own rather than spilling into the main thread.
   */
  const sink = (parent?: string | null, ev?: Json): TranscriptItem[] => {
    if (!parent) return items;
    const owner = tools.get(parent);
    if (owner) return owner.children ??= [];
    const agentId = typeof ev?.agent_id === "string" ? ev.agent_id : undefined;
    if (!agentId) return items;
    const bg = tasks.get(agentId);
    const call = bg?.calls.at(-1);
    if (call) {
      tools.set(parent, call);
      return call.children ??= [];
    }
    const made: ToolItem = {
      kind: "tool",
      id: parent,
      name: "Agent",
      input: { description: ev.task_description, subagent_type: ev.subagent_type },
      state: "running",
    };
    tools.set(parent, made);
    items.push(made);
    tasks.set(agentId, {
      id: agentId,
      kind: "agent",
      description: String(ev.task_description ?? "subagent"),
      status: "running",
      background: true,
      startedAt: timeOf(ev),
      calls: [made],
    });
    taskTools.set(agentId, made);
    return made.children = [];
  };

  const early = head ? head.split("\n") : [];
  /** where the shown items start */
  let shown = 0;
  /** a result whose call lies before what was read is part of what is not shown yet */
  const partial = head !== undefined;
  for (const [n, line] of [...early, ...raw.split("\n")].entries()) {
    if (n === early.length) shown = items.length;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let ev: Json;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      // consecutive raw lines read as one block, not a list of one-liners
      const last = items.at(-1);
      if (last?.kind === "raw") last.text += `\n${line}`;
      else items.push({ kind: "raw", id: nextId(), text: line });
      continue;
    }
    if (!ev || typeof ev !== "object") {
      items.push({ kind: "raw", id: nextId(), text: trimmed });
      continue;
    }
    const type = String(ev.type ?? "");
    if (QUIET_TYPES.has(type)) continue;

    // ---- Claude Code stream-json ----
    if (type === "system") {
      const sub = ev.subtype ?? "";
      if (CLAUDE_QUIET_SYSTEM.has(sub)) continue;
      if (sub === "init") {
        items.push({
          kind: "system",
          id: nextId(),
          text: ["session started", ev.model].filter(Boolean).join(" · "),
        });
        continue;
      }
      if (sub === "task_started" || sub === "task_notification" || sub === "task_updated") {
        const owner = ev.tool_use_id ? tools.get(ev.tool_use_id) : taskTools.get(ev.task_id);
        if (ev.task_id) {
          let bg = tasks.get(ev.task_id);
          if (!bg && owner) {
            const kind = ev.task_type === "local_agent" || SUBAGENT_TOOLS.has(owner.name) ||
                owner.name === "SendMessage"
              ? "agent"
              : ev.task_type === "local_bash" || owner.name === "Bash"
              ? "shell"
              : "other";
            bg = {
              id: ev.task_id,
              kind,
              description: "",
              status: "running",
              // older logs do not say, but a command was asked for that way
              background: kind !== "shell" || (owner.input as Json)?.run_in_background === true,
              startedAt: timeOf(ev),
              calls: [],
            };
            tasks.set(ev.task_id, bg);
          }
          if (bg) {
            if (typeof ev.description === "string" && ev.description) bg.description = ev.description;
            if (sub === "task_started") bg.status = "running";
            // also said later, of a command that outlasted its time limit
            const moved = ev.is_backgrounded ?? ev.patch?.is_backgrounded;
            if (typeof moved === "boolean") bg.background = moved;
            const status = ev.status ?? ev.patch?.status;
            if (typeof status === "string" && sub !== "task_started") bg.status = status;
            if (typeof ev.summary === "string" && ev.summary) bg.summary = ev.summary;
            // a SendMessage that woke it is one more call on the same task
            if (owner && !bg.calls.includes(owner)) bg.calls.push(owner);
          }
        }
        if (owner) {
          if (ev.task_id) taskTools.set(ev.task_id, owner);
          owner.task = {
            description: ev.description ?? ev.summary ?? owner.task?.description,
            status: ev.status ?? ev.patch?.status ?? (sub === "task_started" ? "started" : owner.task?.status),
          };
          continue;
        }
        if (ev.task_id && taskTools.has(ev.task_id)) continue;
      }
      if (sub === "task_progress") {
        const owner = (ev.tool_use_id ? tools.get(ev.tool_use_id) : undefined) ?? taskTools.get(ev.task_id);
        const bg = ev.task_id ? tasks.get(ev.task_id) : undefined;
        if (owner) {
          owner.progress = {
            step: typeof ev.description === "string" ? ev.description : owner.progress?.step,
            tokens: ev.usage?.total_tokens ?? owner.progress?.tokens,
            toolUses: ev.usage?.tool_uses ?? owner.progress?.toolUses,
            durationMs: ev.usage?.duration_ms ?? owner.progress?.durationMs,
          };
          if (bg) bg.progress = owner.progress;
        }
        // a tick for a call this log never showed has nothing to attach to,
        // and one row per tick is the noise this exists to remove
        continue;
      }
      if (sub === "compact_boundary") {
        items.push({ kind: "system", id: nextId(), text: "context compacted" });
        continue;
      }
      items.push({ kind: "event", id: nextId(), type: `system:${sub}`, text: clip(trimmed, 200) });
      continue;
    }

    if (type === "tool_progress") {
      const owner = tools.get(ev.parent_tool_use_id ?? "") ?? tools.get(String(ev.tool_use_id ?? "").replace(/-heartbeat-\d+$/, ""));
      if (owner && typeof ev.elapsed_time_seconds === "number") owner.elapsed = ev.elapsed_time_seconds;
      continue;
    }

    if (type === "assistant" && ev.message) {
      const msgId = ev.message.id ?? nextId();
      const target = sink(ev.parent_tool_use_id, ev);
      const content = Array.isArray(ev.message.content) ? ev.message.content : [];
      content.forEach((part: Json, index: number) => {
        // stream-json writes one line per block, and some versions repeat the
        // message with every block so far; the id + position is the block
        const key = `${msgId}:${part?.id ?? index}:${part?.type}`;
        if (seenBlocks.has(key)) return;
        seenBlocks.add(key);
        if (part?.type === "text" && part.text?.trim()) {
          target.push({ kind: "text", id: key, text: part.text });
        } else if (part?.type === "thinking" && part.thinking?.trim()) {
          target.push({ kind: "reasoning", id: key, text: part.thinking });
        } else if (part?.type === "tool_use" || part?.type === "server_tool_use") {
          const tool: ToolItem = {
            kind: "tool",
            id: part.id ?? nextId(),
            name: String(part.name ?? "tool"),
            input: part.input ?? {},
            startedAt: timeOf(ev),
            state: "running",
          };
          tools.set(tool.id, tool);
          target.push(tool);
        }
      });
      continue;
    }

    if (type === "user" && ev.message) {
      const content = ev.message.content;
      if (typeof content === "string") {
        // a subagent's brief arrives as its first user message: it is what the
        // call was asked, and its input already says so
        if (!ev.parent_tool_use_id && content.trim()) {
          sink(ev.parent_tool_use_id).push({ kind: "event", id: nextId(), type: "user", text: clip(content, 200) });
        }
        continue;
      }
      for (const part of Array.isArray(content) ? content : []) {
        if (part?.type === "tool_result") {
          const tool = tools.get(part.tool_use_id);
          const text = resultText(part.content);
          if (tool) {
            tool.output = text;
            tool.cut = part.af_cut;
            tool.endedAt = timeOf(ev);
            tool.isError = Boolean(part.is_error);
            tool.state = part.is_error ? "error" : "done";
          } else if (!partial) {
            sink(ev.parent_tool_use_id, ev).push({ kind: "event", id: nextId(), type: "tool_result", text: clip(text, 200) });
          }
        }
      }
      continue;
    }

    // claude's and copilot's both; copilot's has an exit code and no subtype
    if (type === "result") {
      items.push({
        kind: "result",
        id: nextId(),
        subtype: ev.subtype,
        isError: Boolean(ev.is_error) || (typeof ev.exitCode === "number" && ev.exitCode !== 0),
        turns: ev.num_turns,
        costUsd: ev.total_cost_usd,
        durationMs: ev.duration_ms ?? ev.usage?.sessionDurationMs,
        text: typeof ev.result === "string" ? ev.result : undefined,
      });
      continue;
    }

    // ---- copilot --output-format json ----
    if (COPILOT_QUIET.has(type)) continue;
    if (type === "assistant.message" && ev.data) {
      const d = ev.data;
      const target = sink(d.parentToolCallId);
      if (typeof d.reasoningText === "string" && d.reasoningText.trim()) {
        target.push({ kind: "reasoning", id: nextId(), text: d.reasoningText });
      }
      if (typeof d.content === "string" && d.content.trim()) {
        target.push({ kind: "text", id: nextId(), text: d.content });
      }
      for (const req of Array.isArray(d.toolRequests) ? d.toolRequests : []) {
        const id = String(req?.toolCallId ?? nextId());
        if (tools.has(id)) continue;
        const tool: ToolItem = { kind: "tool", id, name: String(req?.name ?? "tool"), input: req?.arguments ?? {}, startedAt: timeOf(ev), state: "running" };
        tools.set(id, tool);
        target.push(tool);
      }
      continue;
    }
    if (type === "tool.execution_start" && ev.data) {
      const d = ev.data;
      const id = String(d.toolCallId ?? nextId());
      if (!tools.has(id)) {
        const tool: ToolItem = { kind: "tool", id, name: String(d.toolName ?? "tool"), input: d.arguments ?? {}, startedAt: timeOf(ev), state: "running" };
        tools.set(id, tool);
        sink(d.parentToolCallId).push(tool);
      }
      continue;
    }
    if (type === "tool.execution_complete" && ev.data) {
      const d = ev.data;
      const tool = tools.get(String(d.toolCallId ?? ""));
      const r = d.result ?? d.error;
      const text = r == null ? "" : typeof r === "string" ? r : String(r.content ?? r.message ?? JSON.stringify(r));
      if (tool) {
        tool.output = text;
        tool.cut = d.af_cut;
        tool.endedAt = timeOf(ev);
        tool.isError = d.success === false;
        tool.state = d.success === false ? "error" : "done";
      } else if (!partial) {
        items.push({ kind: "event", id: nextId(), type: "tool_result", text: clip(text, 200) });
      }
      continue;
    }
    // the first is the prompt, which the visit already shows above the
    // transcript; later ones are corrections, which nothing else shows
    if (type === "user.message") {
      const content = String(ev.data?.content ?? "");
      if (seenBlocks.has("copilot-prompt") && content.trim()) {
        items.push({ kind: "event", id: nextId(), type: "user", text: clip(content, 200) });
      }
      seenBlocks.add("copilot-prompt");
      continue;
    }
    if (type === "session.model_change" || type === "session.tools_updated") {
      const model = ev.data?.newModel ?? ev.data?.model;
      if (model && !seenBlocks.has(`copilot-model:${model}`)) {
        seenBlocks.add(`copilot-model:${model}`);
        items.push({ kind: "system", id: nextId(), text: `session started · ${model}` });
      }
      continue;
    }
    if (type.startsWith("session.")) {
      if (/compaction_complete/.test(type)) items.push({ kind: "system", id: nextId(), text: "context compacted" });
      else if (/error|warning/.test(type)) {
        items.push({ kind: "event", id: nextId(), type, text: clip(String(ev.data?.message ?? JSON.stringify(ev.data ?? {})), 400) });
      }
      continue;
    }

    // ---- codex --json ----
    if (type === "thread.started") {
      items.push({ kind: "system", id: nextId(), text: `thread ${ev.thread_id ?? ""}`.trim() });
      continue;
    }
    if (type === "turn.started") continue;
    if (type === "turn.completed") {
      const u = ev.usage ?? {};
      items.push({
        kind: "system",
        id: nextId(),
        text: `turn complete · ${u.input_tokens ?? "?"} in${u.cached_input_tokens ? ` (${u.cached_input_tokens} cached)` : ""} · ${u.output_tokens ?? "?"} out`,
      });
      continue;
    }
    if (type === "turn.failed" || type === "error") {
      const message = ev.error?.message ?? ev.message ?? ev.error ?? "";
      items.push({ kind: "event", id: nextId(), type, text: clip(String(message), 400) });
      continue;
    }
    if (type === "item.started" || type === "item.updated" || type === "item.completed") {
      const it = ev.item ?? {};
      const id = String(it.id ?? nextId());
      const done = type === "item.completed";
      const next = codexItem(it, id, done);
      if (!next) continue;
      const prior = codexItems.get(id);
      if (prior) Object.assign(prior, next);
      else {
        codexItems.set(id, next);
        items.push(next);
      }
      continue;
    }

    items.push({ kind: "event", id: nextId(), type: type || "json", text: clip(trimmed, 200) });
  }

  // a subagent run in the foreground announces no task: its call is the whole of it
  const owned = new Set([...tasks.values()].flatMap((t) => t.calls));
  for (const tool of tools.values()) {
    if (!SUBAGENT_TOOLS.has(tool.name) || owned.has(tool)) continue;
    const input = (tool.input ?? {}) as Json;
    tasks.set(tool.id, {
      background: false,
      id: tool.id,
      kind: "agent",
      description: String(input.description ?? input.subagent_type ?? "subagent"),
      status: tool.state === "running" ? "running" : tool.state === "error" ? "failed" : "completed",
      calls: [tool],
      progress: tool.progress,
    });
  }
  return { items: items.slice(shown), tasks: [...tasks.values()] };
}

/** one codex item as a display item; the same id later replaces it in place */
function codexItem(it: Json, id: string, done: boolean): TranscriptItem | undefined {
  const status = String(it.status ?? "");
  const failed = status === "failed" || status === "declined" ||
    (typeof it.exit_code === "number" && it.exit_code !== 0);
  const state: ToolState = failed ? "error" : done || status === "completed" ? "done" : "running";
  switch (it.type) {
    case "agent_message":
      return { kind: "text", id, text: String(it.text ?? "") };
    case "reasoning":
      return { kind: "reasoning", id, text: String(it.text ?? "") };
    case "command_execution": {
      const out = it.aggregated_output ?? it.output;
      return {
        kind: "tool",
        id,
        name: "shell",
        input: { command: it.command ?? "" },
        output: out == null ? undefined : `${out}${typeof it.exit_code === "number" && it.exit_code !== 0 ? `\n[exit ${it.exit_code}]` : ""}`,
        cut: it.af_cut,
        isError: failed,
        state,
      };
    }
    case "mcp_tool_call": {
      const result = it.result ?? it.error;
      return {
        kind: "tool",
        id,
        name: `${it.server ?? "mcp"}/${it.tool ?? ""}`,
        input: it.arguments ?? {},
        output: result == null
          ? undefined
          : typeof result === "string"
          ? result
          : resultText(result.content ?? result),
        isError: failed || Boolean(it.error),
        state,
      };
    }
    case "file_change":
      return {
        kind: "tool",
        id,
        name: "edit",
        input: { changes: it.changes ?? [] },
        output: (it.changes ?? []).map((c: Json) => `${c.kind ?? "update"} ${c.path}`).join("\n") || undefined,
        isError: failed,
        state,
      };
    case "todo_list":
      return {
        kind: "tool",
        id,
        name: "todo",
        input: { items: it.items ?? [] },
        output: (it.items ?? []).map((t: Json) => `${t.completed ? "[x]" : "[ ]"} ${t.text}`).join("\n"),
        state: done ? "done" : "running",
      };
    case "web_search":
      return { kind: "tool", id, name: "web_search", input: { query: it.query ?? "" }, state };
    case "error":
      return { kind: "event", id, type: "error", text: clip(String(it.message ?? ""), 400) };
    default:
      return { kind: "event", id, type: `item:${it.type ?? "?"}`, text: clip(JSON.stringify(it), 200) };
  }
}

/** a one-line summary of what a tool call was for, for its collapsed header */
export function toolSummary(tool: ToolItem): string {
  const input = (tool.input ?? {}) as Json;
  const pick = (...keys: string[]) => {
    for (const key of keys) if (typeof input[key] === "string" && input[key]) return input[key] as string;
    return "";
  };
  const name = tool.name;
  if (name === "Bash" || name === "shell" || name === "bash") return clip(pick("command", "cmd"), 160);
  if (["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "view", "create"].includes(name)) {
    return pick("file_path", "notebook_path", "path");
  }
  if (name === "Grep" || name === "Glob") {
    const where = pick("path", "glob");
    return `${pick("pattern")}${where ? `  in ${where}` : ""}`;
  }
  if (name === "WebFetch") return pick("url");
  if (name === "WebSearch" || name === "web_search") return pick("query");
  if (name === "Task" || name === "Agent") return pick("description", "subagent_type");
  if (name === "SendMessage") return `→ ${pick("to")}${input.message ? ` · ${clip(String(input.message), 100)}` : ""}`;
  if (name === "Skill") return pick("skill", "command");
  if (name === "TodoWrite") return `${(input.todos ?? []).length} items`;
  if (name === "edit") return (input.changes ?? []).map((c: Json) => c.path).join(", ");
  if (name.startsWith("mcp__")) {
    const [, server, ...rest] = name.split("__");
    const first = Object.values(input).find((v) => typeof v === "string") as string | undefined;
    return `${server}/${rest.join("__")}${first ? ` · ${clip(first, 80)}` : ""}`;
  }
  const first = Object.values(input).find((v) => typeof v === "string") as string | undefined;
  return first ? clip(first, 120) : "";
}
