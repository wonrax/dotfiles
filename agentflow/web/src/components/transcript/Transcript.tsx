import { CodeBlock } from "@/components/ai-elements/code-block";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Button } from "@/components/ui/button";
import { fmtTokens, formatDuration, formatMoney } from "@/lib/format";
import { useNow } from "@/hooks/useNow";
import { cn } from "@/lib/utils";
import {
  BotIcon,
  ChevronRightIcon,
  PencilIcon,
  FileTextIcon,
  GlobeIcon,
  SearchIcon,
  TerminalIcon,
  WrenchIcon,
} from "lucide-react";
import { memo, useContext, useMemo, useState } from "react";
import { OpenBgTask, VisitLogPath, VisitTasks } from "./context";
import { type ParsedTranscript, parseTranscript, type ToolItem, toolSummary, type TranscriptItem } from "./parse";

export { parseSession, parseTranscript, toolSummary } from "./parse";
export type { BgTask, ParsedTranscript, ToolItem, TranscriptItem } from "./parse";

/** text past this is behind a toggle: a 300 KB final message is a wall, not an answer */
const TEXT_CAP = 20000;
/** tool output past this is cut; the raw log still has it */
const OUTPUT_CAP = 200000;
const PROMPT_LINES = 12;

export interface TranscriptProps {
  /** the node's log: newline-delimited stream-json (claude) or --json (codex) */
  raw: string;
  /** what the visit was asked, shown as the user turn */
  prompt?: string;
  /** the visit is still going: the tail streams and a working line shows */
  running: boolean;
  /** `raw` already parsed, by a caller that needed the parse itself */
  parsed?: ParsedTranscript;
  /** between the prompt and the first item: the way to what came before it */
  before?: React.ReactNode;
  className?: string;
}

/**
 * One visit's conversation as an agent chat. It does not scroll itself: it
 * sits inside a visit card in a pane that already does, and two nested
 * stick-to-bottom regions fight over the same wheel.
 */
export function Transcript({ raw, prompt, running, parsed, before, className }: TranscriptProps) {
  const own = useMemo(() => (parsed ? undefined : parseTranscript(raw)), [raw, parsed]);
  const items = parsed?.items ?? own ?? [];
  return (
    <div className={cn("flex flex-col gap-2.5 text-sm", className)}>
      {prompt?.trim() ? <PromptMessage prompt={prompt} /> : null}
      {before}
      {items.length
        ? <TranscriptItems items={items} running={running} />
        : (
          <p className="text-muted-foreground text-sm">
            {running ? <Shimmer as="span">Waiting for the first output…</Shimmer> : "No transcript content."}
          </p>
        )}
      {/* a call that is under way says so itself */}
      {running && items.length > 0 && items.at(-1)?.kind !== "text" && !items.some(isRunning)
        ? <Shimmer as="p" className="text-sm" duration={1.5}>Working…</Shimmer>
        : null}
    </div>
  );
}

const isRunning = (i: TranscriptItem): i is ToolItem => i.kind === "tool" && i.state === "running";

export function PromptMessage({ prompt, label = "Prompt" }: { prompt: string; label?: string }) {
  const lines = prompt.trimEnd().split("\n");
  const long = lines.length > PROMPT_LINES;
  const [open, setOpen] = useState(false);
  const shown = long && !open ? lines.slice(0, PROMPT_LINES).join("\n") : prompt;
  return (
    <Message from="user" className="max-w-full">
      <MessageContent className="w-full px-3! py-2! text-sm">
        <div className="mb-1 font-medium text-xs text-muted-foreground uppercase tracking-wide">
          {label}
        </div>
        <div className={cn("relative", long && !open && "max-h-64 overflow-hidden")}>
          <MessageResponse className="text-sm">{shown}</MessageResponse>
          {long && !open
            ? <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-linear-to-t from-secondary" />
            : null}
        </div>
        {long
          ? (
            <Button
              variant="link"
              size="sm"
              className="h-auto self-start p-0 text-sm"
              onClick={() => setOpen(!open)}
            >
              {open ? "Show less" : `Show full prompt · ${lines.length} lines`}
            </Button>
          )
          : null}
      </MessageContent>
    </Message>
  );
}

/** ids the agent gave are the same in every parse; the counted ones shift as more of the log is read */
const anchorOf = (item: TranscriptItem) => (/^t\d+$/.test(item.id) ? undefined : item.id);

/**
 * The items as a flat list, assistant turns grouped between the notices that
 * separate them. Exported for a caller that parses once and renders itself.
 */
export const TranscriptItems = memo(function TranscriptItems(
  { items, running, nested = false }: { items: TranscriptItem[]; running: boolean; nested?: boolean },
) {
  const groups: { divider?: TranscriptItem; body: TranscriptItem[] }[] = [];
  for (const item of items) {
    // a notice opens a new group; everything after it, up to the next, is its turn
    if (item.kind === "system" || item.kind === "result") groups.push({ divider: item, body: [] });
    else if (groups.length) groups.at(-1)!.body.push(item);
    else groups.push({ body: [item] });
  }
  const last = items.at(-1);
  return (
    <>
      {groups.map((group, g) => (
        <div key={group.divider?.id ?? group.body[0]?.id ?? g} className="flex flex-col gap-2.5">
          {group.divider?.kind === "system" ? <Divider text={group.divider.text} /> : null}
          {group.divider?.kind === "result"
            ? <ResultCard item={group.divider} lastText={lastText(items)} />
            : null}
          {group.body.length
            ? (
              <Message from="assistant" className="max-w-full">
                <MessageContent className="w-full gap-2.5">
                  {segments(group.body).map((seg) =>
                    Array.isArray(seg)
                      ? (
                        <div key={seg[0].id} data-anchor={anchorOf(seg[0])}>
                          <ToolChain
                            items={seg}
                            running={running}
                            live={running && seg.includes(last!)}
                            nested={nested}
                          />
                        </div>
                      )
                      : (
                        <div key={seg.id} data-anchor={anchorOf(seg)}>
                          <Item item={seg} streaming={running && seg === last} running={running} nested={nested} />
                        </div>
                      )
                  )}
                </MessageContent>
              </Message>
            )
            : null}
        </div>
      ))}
    </>
  );
});

/**
 * A turn's body as what was said and, between, the work done to say it: every
 * stretch of tool calls (with the thinking and notices among them) becomes
 * one chain, collapsed to a line saying what it did. A stretch of thinking
 * alone stays as it is.
 */
function segments(body: TranscriptItem[]): (TranscriptItem | TranscriptItem[])[] {
  const out: (TranscriptItem | TranscriptItem[])[] = [];
  let run: TranscriptItem[] = [];
  const flush = () => {
    if (run.some((i) => i.kind === "tool")) out.push(run);
    else out.push(...run);
    run = [];
  };
  for (const item of body) {
    if (item.kind === "text" || item.kind === "raw") {
      flush();
      out.push(item);
    } else run.push(item);
  }
  flush();
  return out;
}

const base = (path: unknown) => (typeof path === "string" ? path.split("/").filter(Boolean).at(-1) ?? path : "");
const lines = (text: unknown) => (typeof text === "string" && text ? text.split("\n").length : 0);
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many.replace("#", String(n)));
const andList = (names: string[], noun: string) =>
  names.length === 1
    ? names[0]
    : names.length === 2
    ? `${names[0]} and ${names[1]}`
    : `${names.length} ${noun}`;

/** "Edited README.md and cli.ts, ran 3 commands", the lines it changed, and what went wrong */
function chainSummary(tools: ToolItem[]) {
  type Bucket = { names: string[]; n: number };
  const buckets = new Map<string, Bucket>();
  const add = (key: string, name?: string) => {
    const b = buckets.get(key) ?? { names: [], n: 0 };
    b.n++;
    if (name && !b.names.includes(name)) b.names.push(name);
    buckets.set(key, b);
  };
  let added = 0, removed = 0;
  for (const tool of tools) {
    // deno-lint-ignore no-explicit-any
    const input = (tool.input ?? {}) as any;
    const n = tool.name;
    if (n === "Bash" || n === "shell" || n === "bash") add("ran");
    else if (n === "Read" || n === "view") add("read", base(input.file_path ?? input.path));
    else if (["Edit", "MultiEdit", "Write", "NotebookEdit", "edit", "create"].includes(n)) {
      if (n === "edit") for (const c of input.changes ?? []) add("edited", base(c.path));
      else add("edited", base(input.file_path ?? input.notebook_path ?? input.path));
      for (const e of input.edits ?? (input.old_string !== undefined ? [input] : [])) {
        removed += lines(e.old_string);
        added += lines(e.new_string);
      }
      if (n === "Write") added += lines(input.content);
    } else if (n === "Grep" || n === "Glob") add("searched");
    else if (n === "WebFetch") add("fetched");
    else if (n === "WebSearch" || n === "web_search") add("websearch");
    else if (n === "Task" || n === "Agent") add("agent");
    else if (n === "SendMessage") add("message");
    else if (n === "TodoWrite" || n === "todo") add("todo");
    else if (n.startsWith("mcp__")) add("mcp", n.split("__")[1]);
    else add("other", toolLabel(n));
  }
  const parts: string[] = [];
  for (const [key, b] of buckets) {
    switch (key) {
      case "ran": parts.push(plural(b.n, "ran a command", "ran # commands")); break;
      case "read": parts.push(`read ${andList(b.names, "files")}`); break;
      case "edited": parts.push(`edited ${andList(b.names, "files")}`); break;
      case "searched": parts.push(plural(b.n, "searched the code", "searched # times")); break;
      case "fetched": parts.push(plural(b.n, "fetched a page", "fetched # pages")); break;
      case "websearch": parts.push(plural(b.n, "searched the web", "searched the web # times")); break;
      case "agent": parts.push(plural(b.n, "ran a subagent", "ran # subagents")); break;
      case "message": parts.push(plural(b.n, "messaged a subagent", "messaged # subagents")); break;
      case "todo": parts.push("updated the todo list"); break;
      case "mcp": parts.push(`used ${andList(b.names, "connectors")}`); break;
      default: parts.push(`used ${andList(b.names, "tools")}`);
    }
  }
  const text = parts.join(", ");
  return { text: text.charAt(0).toUpperCase() + text.slice(1), added, removed };
}

/** how long a call took, or has been going; nothing for a log that does not say when it began */
function CallTime({ tool, running }: { tool: ToolItem; running: boolean }) {
  const now = useNow();
  if (!tool.startedAt) return null;
  const ms = Math.max(0, (tool.endedAt ?? now) - tool.startedAt);
  if (!running && !tool.endedAt) return null;
  return (
    <span className={cn("shrink-0 font-mono text-xs tabular-nums", running && "text-st-run")}>
      {shortDuration(ms)}
    </span>
  );
}

export const shortDuration = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : formatDuration(ms));

export const Spinner = () => (
  <span
    aria-hidden
    className="size-3.5 shrink-0 animate-spin rounded-full border-2 border-border border-t-st-run motion-reduce:[animation-duration:4s]"
  />
);

/**
 * A stretch of tool calls as one line, collapsed until asked for. What is
 * running now is under it, a line each.
 */
function ToolChain(
  { items, running, live, nested }: { items: TranscriptItem[]; running: boolean; live: boolean; nested: boolean },
) {
  const [open, setOpen] = useState(false);
  const tools = items.filter((i): i is ToolItem => i.kind === "tool");
  const { text, added, removed } = chainSummary(tools);
  const failed = tools.filter((t) => t.state === "error").length;
  const now = live && !open ? tools.filter(isRunning) : [];
  const Icon = toolIcon(tools[0].name);
  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="group flex w-fit max-w-full min-w-0 items-center gap-[7px] rounded-md text-left text-[13px] leading-5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <Icon className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">{text}</span>
        {failed ? <span className="shrink-0"><span aria-hidden>· </span><span className="text-destructive">{failed} failed</span></span> : null}
        {added || removed
          ? (
            <span className="shrink-0 font-mono text-xs tabular-nums">
              {added ? <span className="text-st-ok">+{added}</span> : null}
              {added && removed ? " " : null}
              {removed ? <span className="text-st-fail">−{removed}</span> : null}
            </span>
          )
          : null}
        <ChevronRightIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
      </button>
      {now.slice(-MAX_LIVE).map((tool) => (
        <div key={tool.id} className="flex min-w-0 items-center gap-2 text-[13px] leading-5 text-muted-foreground">
          <Spinner />
          <span className="shrink-0 text-foreground/80">Running</span>
          <span className="min-w-0 flex-1 truncate font-mono text-xs">{tool.progress?.step ?? callText(tool)}</span>
          <CallTime tool={tool} running />
        </div>
      ))}
      {open
        ? (
          <div className="mb-1 divide-y overflow-hidden rounded-[10px] border bg-background shadow-xs">
            {items.map((item) =>
              item.kind === "tool"
                ? <ToolCall key={item.id} tool={item} running={running} />
                : (
                  <div key={item.id} className="px-3 py-2">
                    <Item item={item} streaming={false} running={running} nested={nested} />
                  </div>
                )
            )}
          </div>
        )
        : null}
    </div>
  );
}

/** calls running at once that get a line; a turn rarely has more than a few */
const MAX_LIVE = 4;

const lastText = (items: TranscriptItem[]) => {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "text") return item.text;
  }
  return undefined;
};

function Item(
  { item, streaming, running, nested }: { item: TranscriptItem; streaming: boolean; running: boolean; nested: boolean },
) {
  switch (item.kind) {
    case "text":
      return <TextBlock text={item.text} streaming={streaming} />;
    case "reasoning":
      return (
        <Reasoning className="mb-0" isStreaming={streaming} defaultOpen={streaming ? undefined : false}>
          <ReasoningTrigger className="text-sm" />
          <ReasoningContent className="mt-1.5 border-l-2 pl-3 text-sm">{item.text}</ReasoningContent>
        </Reasoning>
      );
    case "tool":
      return <ToolCall tool={item} running={running} />;
    case "event":
      return (
        <div className="truncate font-mono text-xs text-muted-foreground" title={item.text}>
          <span className="mr-1.5 rounded bg-muted px-1 py-px">{item.type}</span>
          {item.text}
        </div>
      );
    case "raw":
      return (
        <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2 font-mono text-xs text-muted-foreground">
          {item.text}
        </pre>
      );
    default:
      return null;
  }
}

function TextBlock({ text, streaming }: { text: string; streaming: boolean }) {
  const [all, setAll] = useState(false);
  const capped = !all && text.length > TEXT_CAP;
  return (
    <div className="min-w-0">
      <MessageResponse
        className="text-[0.9375rem] leading-[1.6] text-pretty [&_[data-streamdown=inline-code]]:rounded-[4px] [&_[data-streamdown=inline-code]]:px-[0.35em] [&_[data-streamdown=inline-code]]:py-[0.1em] [&_[data-streamdown=inline-code]]:text-[0.8125em]"
        isAnimating={streaming}
      >
        {capped ? text.slice(0, TEXT_CAP) : text}
      </MessageResponse>
      {capped
        ? (
          <Button variant="link" size="sm" className="h-auto p-0 text-sm" onClick={() => setAll(true)}>
            Show the remaining {Math.round((text.length - TEXT_CAP) / 1000)}k characters
          </Button>
        )
        : null}
    </div>
  );
}

const isShell = (name: string) => name === "Bash" || name === "shell" || name === "bash";
/** calls whose icon says what they are, so their name does not have to */
const SELF_EVIDENT = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Grep", "Glob", "edit", "view", "create"]);

const toolIcon = (name: string) =>
  isShell(name)
    ? TerminalIcon
    : name === "Read"
    ? FileTextIcon
    : ["Edit", "Write", "MultiEdit", "edit", "NotebookEdit"].includes(name)
    ? PencilIcon
    : name === "Grep" || name === "Glob"
    ? SearchIcon
    : name === "WebFetch" || name === "WebSearch" || name === "web_search"
    ? GlobeIcon
    : name === "Task" || name === "Agent" || name === "SendMessage"
    ? BotIcon
    : WrenchIcon;

const toolLabel = (name: string) => name.startsWith("mcp__") ? name.split("__")[1] ?? name : name;

/** the call in one line: the command, the path, or its name and what it was given */
const callText = (tool: ToolItem) => {
  const summary = toolSummary(tool);
  if (isShell(tool.name) || SELF_EVIDENT.has(tool.name)) return summary || toolLabel(tool.name);
  return [toolLabel(tool.name), summary].filter(Boolean).join(" · ");
};

function ToolCall({ tool, running }: { tool: ToolItem; running: boolean }) {
  const [open, setOpen] = useState(false);
  const Icon = toolIcon(tool.name);
  const openTask = useContext(OpenBgTask);
  // deno-lint-ignore no-explicit-any
  const input = (tool.input ?? {}) as any;
  const command: string | undefined = isShell(tool.name) ? input.command ?? input.cmd : undefined;
  // a command that says what it is for reads better as that than as itself
  const described = command && typeof input.description === "string" ? input.description as string : undefined;
  // a short command opens in its own row; a script gets the space under it
  const unwraps = command !== undefined && !described && command.length < 400 && command.split("\n").length < 6;
  const bg = useContext(VisitTasks)?.find((t) => t.calls.includes(tool));
  // a call the visit never answered is not still running once the visit ended
  const state = tool.state === "running" && !running ? "done" : tool.state;
  return (
    <div>
      <div className={cn("flex items-start text-muted-foreground hover:bg-muted/50", open && "bg-muted/30")}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-start gap-[9px] px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
        >
          <span className="flex h-5 shrink-0 items-center">
            {state === "running" ? <Spinner /> : <Icon className={cn("size-3.5", state === "error" && "text-destructive")} />}
          </span>
          <span
            className={cn(
              "min-w-0 flex-1 leading-5 text-foreground",
              described ? "text-[13px]" : "font-mono text-xs leading-5",
              open && unwraps ? "whitespace-pre-wrap wrap-anywhere" : "truncate",
            )}
          >
            {open && unwraps ? command : described ?? callText(tool)}
          </span>
          <span className="flex h-5 shrink-0 items-center gap-2 text-xs">
            {tool.children?.length ? <span>{tool.children.length} steps</span> : null}
            {tool.progress?.tokens ? <span className="tabular-nums">{fmtTokens(tool.progress.tokens)} tok</span> : null}
            {state === "error" ? <span className="text-destructive">failed</span> : null}
            <CallTime tool={tool} running={state === "running"} />
            <ChevronRightIcon className={cn("size-3.5 transition-transform", open && "rotate-90")} />
          </span>
        </button>
        {openTask && bg && (bg.kind === "agent" || tool.children?.length)
          ? (
            <button
              type="button"
              className="mt-1.5 mr-2 shrink-0 rounded px-1.5 text-xs leading-6 text-st-brand outline-none hover:bg-muted hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
              onClick={() => openTask(bg)}
            >
              Open
            </button>
          )
          : null}
      </div>
      {open
        ? (
          <div className="flex flex-col gap-2 bg-muted/30 px-3 pb-3 sm:pl-[35px]">
            {unwraps ? null : <ToolInputView tool={tool} />}
            {tool.task?.description || tool.task?.status
              ? (bg?.background
                ? (
                  <p className="text-xs text-muted-foreground">
                    background task{tool.task.description ? `: ${tool.task.description}` : ""}
                    {tool.task.status ? ` · ${tool.task.status}` : ""}
                  </p>
                )
                : null)
              : null}
            {tool.children?.length
              ? (
                <div className="flex flex-col gap-2.5 border-l-2 pl-3">
                  <TranscriptItems items={tool.children} running={running && state === "running"} nested />
                </div>
              )
              : null}
            {tool.output !== undefined ? <ToolOutputView text={tool.output} error={tool.isError} cut={tool.cut} call={tool.id} /> : null}
          </div>
        )
        : null}
    </div>
  );
}

const sectionLabel = "mb-1 font-medium text-[11px] text-muted-foreground uppercase tracking-wide";

export function ToolInputView({ tool }: { tool: ToolItem }) {
  // deno-lint-ignore no-explicit-any
  const input = (tool.input ?? {}) as any;
  if ((tool.name === "Bash" || tool.name === "shell") && typeof input.command === "string") {
    return (
      <div>
        <CodeBlock className="max-h-80 overflow-auto text-sm" code={input.command} language="bash" />
      </div>
    );
  }
  if ((tool.name === "Edit" || tool.name === "MultiEdit") && (input.old_string !== undefined || input.edits)) {
    const edits: { old_string: string; new_string: string }[] = input.edits ?? [input];
    const diff = edits.map((e) =>
      [
        ...String(e.old_string ?? "").split("\n").map((l) => `-${l}`),
        ...String(e.new_string ?? "").split("\n").map((l) => `+${l}`),
      ].join("\n")
    ).join("\n@@\n");
    return (
      <div>
        <CodeBlock className="text-sm" code={diff} language="diff" />
      </div>
    );
  }
  if (tool.name === "Write" && typeof input.content === "string") {
    return (
      <div>
        <CodeBlock className="max-h-80 overflow-auto text-sm" code={input.content.slice(0, OUTPUT_CAP)} language="markdown" />
      </div>
    );
  }
  if ((tool.name === "Task" || tool.name === "Agent") && typeof input.prompt === "string") {
    return (
      <div>
        <div className={sectionLabel}>{[input.subagent_type, input.description].filter(Boolean).join(" · ") || "Brief"}</div>
        <div className="max-h-80 overflow-auto rounded-md bg-muted/50 p-2 text-sm">
          <MessageResponse className="text-sm">{input.prompt}</MessageResponse>
        </div>
      </div>
    );
  }
  if (tool.name === "SendMessage" && typeof input.message === "string") {
    return (
      <div>
        <div className={sectionLabel}>to {String(input.to ?? "?")}</div>
        <div className="max-h-80 overflow-auto rounded-md bg-muted/50 p-2 text-sm">
          <MessageResponse className="text-sm">{input.message}</MessageResponse>
        </div>
      </div>
    );
  }
  if (input && typeof input === "object" && !Object.keys(input).length) return null;
  return (
    <div>
      <div className={sectionLabel}>Input</div>
      <CodeBlock className="max-h-80 overflow-auto text-sm" code={JSON.stringify(input, null, 2)} language="json" />
    </div>
  );
}

export function ToolOutputView(
  { text: sent, error, cut: size, call }: { text: string; error?: boolean; cut?: number; call?: string },
) {
  const log = useContext(VisitLogPath);
  const [whole, setWhole] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const text = whole ?? sent;
  const more = whole === null && size && log && call;
  const load = async () => {
    setLoading(true);
    try {
      const r = await fetch(`${log}?output=${encodeURIComponent(call!)}`);
      if (r.ok) setWhole(await r.text());
    } finally {
      setLoading(false);
    }
  };
  const cut = text.length > OUTPUT_CAP;
  return (
    <div>
      <pre
        aria-label={error ? "Error" : "Output"}
        className={cn(
          "max-h-80 overflow-auto font-mono text-xs leading-[1.65] whitespace-pre-wrap wrap-anywhere",
          error ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {cut ? text.slice(0, OUTPUT_CAP) : text || "No output"}
        {cut ? `\n… ${Math.round((text.length - OUTPUT_CAP) / 1000)}k more characters in the raw log` : ""}
      </pre>
      {more
        ? (
          <Button variant="link" size="sm" className="h-auto p-0 pt-1 text-sm" disabled={loading} onClick={load}>
            {loading ? "Loading…" : `Show the whole output · ${Math.round(size / 1000)}k characters`}
          </Button>
        )
        : null}
    </div>
  );
}

function Divider({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      <span className="h-px flex-1 bg-border" />
      <span className="shrink-0">{text}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

function ResultCard(
  { item, lastText }: { item: Extract<TranscriptItem, { kind: "result" }>; lastText?: string },
) {
  const facts = [
    item.subtype && item.subtype !== "success" ? item.subtype : undefined,
    item.turns != null ? `${item.turns} turns` : undefined,
    // claude's running total for the whole conversation, not this turn's spend
    item.costUsd != null ? `${formatMoney(item.costUsd)} conversation total` : undefined,
    item.durationMs != null ? formatDuration(item.durationMs) : undefined,
  ].filter(Boolean).join(" · ");
  const extra = item.text?.trim() && item.text.trim() !== lastText?.trim() ? item.text : undefined;
  return (
    <div
      className={cn(
        "rounded-md border px-3 py-2 text-sm",
        item.isError ? "border-destructive/40 bg-destructive/5" : "bg-muted/40",
      )}
    >
      <div className="flex items-center gap-2">
        <span className={cn("font-medium", item.isError && "text-destructive")}>
          {item.isError ? "Turn ended with an error" : "Turn finished"}
        </span>
        <span className="text-muted-foreground">{facts}</span>
      </div>
      {extra ? <MessageResponse className="mt-1.5 text-sm">{extra}</MessageResponse> : null}
    </div>
  );
}
