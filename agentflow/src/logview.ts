/**
 * A node's log as the dashboard reads it. A long turn logs tens of megabytes,
 * nearly all of it things the page never shows (screenshots as base64, each
 * tool result a second time in claude's own shape), so the page asks for a
 * window of the file, newest first, with those left out.
 *
 * `start` and `end` are byte offsets in the file whatever was left out of
 * `text`, so windows join up and a running visit is followed from `end`.
 */
export interface LogWindow {
  start: number;
  end: number;
  size: number;
  text: string;
  /**
   * The few earlier lines this window does not make sense without: calls whose
   * results or subagents are in it, and what is still running in the background.
   */
  head?: string;
}

/** how much slimmed text a window aims for, and how much file it may read to get it */
const WINDOW_CHARS = 300_000;
const WINDOW_BYTES = 24_000_000;
const STEP = 1_000_000;
/** a tool's output past this is cut; `fullOutput` has the rest */
const OUTPUT_CHARS = 6_000;

// deno-lint-ignore no-explicit-any
type Json = any;

/** lines the page's parser recognises and shows nothing for */
const QUIET = new Set([
  "rate_limit_event",
  "stream_event",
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
  "tool.shell_output",
]);
const QUIET_SYSTEM = new Set(["thinking_tokens", "background_tasks_changed", "hook_response"]);

/** cut `holder[key]` when it is long, leaving its real length in `af_cut` on `mark` */
const cut = (holder: Json, key: string, mark: Json) => {
  const value = holder?.[key];
  if (typeof value !== "string" || value.length <= OUTPUT_CHARS) return;
  holder[key] = value.slice(0, OUTPUT_CHARS);
  mark.af_cut = value.length;
};

/** one log line without what the page does not show, or undefined for none of it */
export const slimLine = (line: string): string | undefined => {
  if (!line.startsWith("{")) return line;
  let ev: Json;
  try {
    ev = JSON.parse(line);
  } catch {
    return line;
  }
  if (QUIET.has(ev.type) || (ev.type === "system" && QUIET_SYSTEM.has(ev.subtype))) {
    return undefined;
  }
  delete ev.tool_use_result;
  if (ev.type === "user" && Array.isArray(ev.message?.content)) {
    for (const part of ev.message.content) {
      if (part?.type !== "tool_result") continue;
      cut(part, "content", part);
      if (!Array.isArray(part.content)) continue;
      for (const block of part.content) {
        if (block?.type === "image") delete block.source;
        else cut(block, "text", part);
      }
    }
  }
  if (ev.item) cut(ev.item, "aggregated_output", ev.item);
  if (ev.type === "tool.execution_complete" && ev.data) {
    delete ev.data.toolTelemetry;
    if (typeof ev.data.result === "string") cut(ev.data, "result", ev.data);
    else if (ev.data.result) {
      delete ev.data.result.detailedContent;
      cut(ev.data.result, "content", ev.data);
    }
  }
  return JSON.stringify(ev);
};

const slim = (raw: string) => {
  const out: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const kept = slimLine(line);
    if (kept !== undefined) out.push(kept);
  }
  return out.length ? out.join("\n") + "\n" : "";
};

const NEWLINE = 10;
const read = async (file: Deno.FsFile, from: number, to: number): Promise<Uint8Array> => {
  const bytes = new Uint8Array(Math.max(0, to - from));
  await file.seek(from, Deno.SeekMode.Start);
  let at = 0;
  while (at < bytes.length) {
    const n = await file.read(bytes.subarray(at));
    if (n === null) break;
    at += n;
  }
  return bytes.subarray(0, at);
};
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/**
 * `from` reads on from an offset; otherwise the window ends at `before`, or at
 * the end of the file. Windows hold whole lines: one still being written is
 * left for the next read, unless the visit is over and it is all there will be.
 */
export const readLogWindow = async (
  path: string,
  { from, before, final }: { from?: number; before?: number; final?: boolean } = {},
): Promise<LogWindow> => {
  using file = await Deno.open(path);
  const { size } = await file.stat();
  // a file shorter than what was read is another file: start over from its end
  if (from !== undefined && from <= size) {
    let to = Math.min(size, from + WINDOW_BYTES);
    const bytes = await read(file, from, to);
    if (!(final && to === size)) to = from + bytes.lastIndexOf(NEWLINE) + 1;
    return { start: from, end: to, size, text: slim(decode(bytes.subarray(0, to - from))) };
  }

  let end = Math.min(before ?? size, size);
  let start = end;
  let text = "";
  let carried = new Uint8Array();
  let trimmed = before !== undefined || final;
  while (start > 0 && text.length < WINDOW_CHARS && end - start < WINDOW_BYTES) {
    const at = Math.max(0, start - carried.length - STEP);
    const step = await read(file, at, start - carried.length);
    let bytes = new Uint8Array(step.length + carried.length);
    bytes.set(step);
    bytes.set(carried, step.length);
    if (!trimmed) {
      const whole = bytes.lastIndexOf(NEWLINE) + 1;
      if (!whole && at > 0) {
        carried = bytes;
        continue;
      }
      trimmed = true;
      end = start = at + whole;
      bytes = bytes.subarray(0, whole);
    }
    const line = at === 0 ? 0 : bytes.indexOf(NEWLINE) + 1;
    // one line longer than a step: read further back before using any of it
    if (at > 0 && (line === 0 || line === bytes.length)) {
      carried = bytes;
      continue;
    }
    text = slim(decode(bytes.subarray(line))) + text;
    carried = new Uint8Array();
    start = at + line;
  }
  if (!trimmed) end = start = 0;
  const head = start > 0 ? headFor(decode(await read(file, 0, start)), text) : undefined;
  return { start, end, size, text, head };
};

const TASK_EVENT = /"subtype":\s*"task_(started|notification|updated)"/;

/** see `LogWindow.head`; claude's format only, the others keep nothing running between lines */
export const headFor = (before: string, window: string): string | undefined => {
  const calls = new Map<string, string>();
  const tasks = new Map<string, { lines: string[]; call?: string; over: boolean }>();
  for (const line of before.split("\n")) {
    if (line.startsWith('{"type":"assistant"') && line.includes('"tool_use"')) {
      for (const m of line.matchAll(/"id":\s*"(toolu_[\w-]+)"/g)) calls.set(m[1], line);
    } else if (TASK_EVENT.test(line)) {
      let ev: Json;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (!ev.task_id) continue;
      const task = tasks.get(ev.task_id) ?? { lines: [], over: false };
      const status = ev.status ?? ev.patch?.status;
      task.over = ev.subtype !== "task_started" && !!status &&
        !["running", "started", "pending"].includes(status);
      task.call ??= ev.tool_use_id;
      // its start, its move to the background, and the latest word on it
      task.lines = [
        ...task.lines.filter((l, i) => i === 0 || l.includes('"is_backgrounded":true')),
        line,
      ];
      tasks.set(ev.task_id, task);
    }
  }
  const wanted = new Set<string>();
  for (const m of window.matchAll(/"(?:parent_tool_use_id|tool_use_id)":\s*"(toolu_[\w-]+)"/g)) {
    wanted.add(m[1]);
  }
  const kept = [...tasks].filter(([id, t]) =>
    !t.over || (t.call && wanted.has(t.call)) || window.includes(`"task_id":"${id}"`)
  );
  for (const [, t] of kept) if (t.call) wanted.add(t.call);
  const lines = new Set<string>();
  for (const [id, line] of calls) if (wanted.has(id)) lines.add(line);
  for (const [, t] of kept) for (const line of t.lines) lines.add(line);
  return lines.size ? slim([...lines].join("\n")) : undefined;
};

/** one call's whole output, for a reader that was shown a cut one */
export const fullOutput = (raw: string, id: string): string | undefined => {
  let found: string | undefined;
  for (const line of raw.split("\n")) {
    if (!line.includes(id)) continue;
    let ev: Json;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (Array.isArray(ev.message?.content)) {
      const part = ev.message.content.find((p: Json) =>
        p?.type === "tool_result" && p.tool_use_id === id
      );
      if (!part) continue;
      found = Array.isArray(part.content)
        ? part.content.map((b: Json) => b?.type === "image" ? "[image]" : b?.text ?? "").join("\n")
        : String(part.content ?? "");
    } else if (ev.item?.id === id) found = ev.item.aggregated_output ?? found;
    else if (ev.type === "tool.execution_complete" && ev.data?.toolCallId === id) {
      const r = ev.data.result;
      found = typeof r === "string" ? r : r?.content ?? found;
    }
  }
  return found;
};
