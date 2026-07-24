import { CodeBlock } from "@/components/ai-elements/code-block";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { getStatusBadge, Tool, ToolContent } from "@/components/ai-elements/tool";
import { Button } from "@/components/ui/button";
import { CollapsibleTrigger } from "@/components/ui/collapsible";
import { fmtTokens, formatDuration, formatMoney } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  BotIcon,
  ChevronDownIcon,
  FileEditIcon,
  FileTextIcon,
  GlobeIcon,
  SearchIcon,
  SquareTerminalIcon,
  WrenchIcon,
} from "lucide-react";
import { memo, useContext, useMemo, useState } from "react";
import { OpenBgTask, VisitTasks } from "./context";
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
  className?: string;
}

/**
 * One visit's conversation as an agent chat. It does not scroll itself: it
 * sits inside a visit card in a pane that already does, and two nested
 * stick-to-bottom regions fight over the same wheel.
 */
export function Transcript({ raw, prompt, running, parsed, className }: TranscriptProps) {
  const own = useMemo(() => (parsed ? undefined : parseTranscript(raw)), [raw, parsed]);
  const items = parsed?.items ?? own ?? [];
  return (
    <div className={cn("flex flex-col gap-3 text-sm", className)}>
      {prompt?.trim() ? <PromptMessage prompt={prompt} /> : null}
      {items.length
        ? <TranscriptItems items={items} running={running} />
        : (
          <p className="text-muted-foreground text-sm">
            {running ? <Shimmer as="span">Waiting for the first output…</Shimmer> : "No transcript content."}
          </p>
        )}
      {running && items.length > 0 && items.at(-1)?.kind !== "text"
        ? <Shimmer as="p" className="text-sm" duration={1.5}>Working…</Shimmer>
        : null}
    </div>
  );
}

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
        <div key={group.divider?.id ?? group.body[0]?.id ?? g} className="flex flex-col gap-2">
          {group.divider?.kind === "system" ? <Divider text={group.divider.text} /> : null}
          {group.divider?.kind === "result"
            ? <ResultCard item={group.divider} lastText={lastText(items)} />
            : null}
          {group.body.length
            ? (
              <Message from="assistant" className="max-w-full gap-1.5">
                <MessageContent className="w-full gap-1.5">
                  {segments(group.body).map((seg) =>
                    Array.isArray(seg)
                      ? (
                        <ToolChain
                          key={seg[0].id}
                          items={seg}
                          running={running}
                          live={running && seg.includes(last!)}
                          nested={nested}
                        />
                      )
                      : <Item key={seg.id} item={seg} streaming={running && seg === last} running={running} nested={nested} />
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

/**
 * A stretch of tool calls as one line, collapsed until asked for. While the
 * visit is on it, the line says what is running now underneath.
 */
function ToolChain(
  { items, running, live, nested }: { items: TranscriptItem[]; running: boolean; live: boolean; nested: boolean },
) {
  const [open, setOpen] = useState(false);
  const tools = items.filter((i): i is ToolItem => i.kind === "tool");
  const { text, added, removed } = chainSummary(tools);
  const failed = tools.filter((t) => t.state === "error").length;
  const now = live ? tools.findLast((t) => t.state === "running") : undefined;
  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="group flex w-full min-w-0 items-center gap-1.5 py-0.5 text-left text-sm text-muted-foreground hover:text-foreground"
      >
        <span className="min-w-0 truncate">{text}</span>
        {failed ? <span className="shrink-0 text-destructive">({failed} failed)</span> : null}
        {added || removed
          ? (
            <span className="shrink-0 font-mono text-xs tabular-nums">
              {added ? <span className="text-st-ok">+{added}</span> : null}
              {added && removed ? " " : null}
              {removed ? <span className="text-st-fail">−{removed}</span> : null}
            </span>
          )
          : null}
        <ChevronDownIcon className={cn("size-3.5 shrink-0 -rotate-90 transition-transform", open && "rotate-0")} />
      </button>
      {now && !open
        ? (
          <Shimmer as="p" className="truncate pl-3 text-xs" duration={2}>
            {`${toolLabel(now.name)} · ${now.progress?.step ?? toolSummary(now)}`}
          </Shimmer>
        )
        : null}
      {open
        ? (
          <div className="flex flex-col gap-1.5 rounded-lg border p-1.5">
            {items.map((item) => (
              <Item key={item.id} item={item} streaming={false} running={running} nested={nested} />
            ))}
          </div>
        )
        : null}
    </div>
  );
}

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
      return <ToolCall tool={item} running={running} nested={nested} />;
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
      <MessageResponse className="text-sm leading-relaxed" isAnimating={streaming}>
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

const toolIcon = (name: string) =>
  name === "Bash" || name === "shell"
    ? SquareTerminalIcon
    : name === "Read"
    ? FileTextIcon
    : ["Edit", "Write", "MultiEdit", "edit", "NotebookEdit"].includes(name)
    ? FileEditIcon
    : name === "Grep" || name === "Glob"
    ? SearchIcon
    : name === "WebFetch" || name === "WebSearch" || name === "web_search"
    ? GlobeIcon
    : name === "Task" || name === "Agent" || name === "SendMessage"
    ? BotIcon
    : WrenchIcon;

const toolLabel = (name: string) => name.startsWith("mcp__") ? name.split("__")[1] ?? name : name;

function ToolCall({ tool, running, nested }: { tool: ToolItem; running: boolean; nested: boolean }) {
  const Icon = toolIcon(tool.name);
  const summary = toolSummary(tool);
  const openTask = useContext(OpenBgTask);
  // a command that says what it is for reads better as that than as itself
  // deno-lint-ignore no-explicit-any
  const described = (tool.name === "Bash" && typeof (tool.input as any)?.description === "string")
    // deno-lint-ignore no-explicit-any
    ? (tool.input as any).description as string
    : undefined;
  const bg = useContext(VisitTasks)?.find((t) => t.calls.includes(tool));
  // a call the visit never answered is not still running once the visit ended
  const state = tool.state === "running" && !running ? "done" : tool.state;
  const badge = state === "running" ? "input-available" : state === "error" ? "output-error" : "output-available";
  return (
    <Tool className={cn("mb-0 rounded-md bg-card", nested && "bg-background")}>
      <CollapsibleTrigger className="flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left">
        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        {described
          ? <span className="min-w-0 flex-1 truncate text-sm" title={summary}>{described}</span>
          : (
            <>
              <span className="shrink-0 font-medium text-sm">{toolLabel(tool.name)}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={summary}>
                {summary}
              </span>
            </>
          )}
        {tool.children?.length
          ? <span className="shrink-0 text-xs text-muted-foreground">{tool.children.length} steps</span>
          : null}
        {tool.progress?.tokens
          ? (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {tool.progress.toolUses ? `${tool.progress.toolUses} tools · ` : ""}
              {fmtTokens(tool.progress.tokens)} tok
            </span>
          )
          : null}
        {state === "running" && tool.elapsed
          ? <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{tool.elapsed}s</span>
          : null}
        {openTask && bg && (bg.kind === "agent" || tool.children?.length)
          ? (
            <span
              role="button"
              tabIndex={0}
              className="shrink-0 rounded px-1.5 text-xs text-st-brand hover:bg-muted hover:underline"
              onClick={(e) => {
                e.stopPropagation();
                openTask(bg);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  openTask(bg);
                }
              }}
            >
              Open
            </span>
          )
          : null}
        {state === "done" ? null : <span className="shrink-0 [&_[data-slot=badge]]:h-5 [&_[data-slot=badge]]:text-[11px]">{getStatusBadge(badge)}</span>}
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      {state === "running" && tool.progress?.step
        ? (
          <Shimmer as="p" className="truncate px-2.5 pb-1.5 pl-8 text-xs" duration={2}>
            {tool.progress.step}
          </Shimmer>
        )
        : null}
      <ToolContent className="space-y-2 border-t p-2.5">
        <ToolInputView tool={tool} />
        {tool.task?.description || tool.task?.status
          ? (
            <p className="text-xs text-muted-foreground">
              background task{tool.task.description ? `: ${tool.task.description}` : ""}
              {tool.task.status ? ` · ${tool.task.status}` : ""}
            </p>
          )
          : null}
        {tool.children?.length
          ? (
            <div className="flex flex-col gap-2 border-l-2 pl-3">
              <TranscriptItems items={tool.children} running={running && state === "running"} nested />
            </div>
          )
          : null}
        {tool.output !== undefined ? <ToolOutputView text={tool.output} error={tool.isError} /> : null}
      </ToolContent>
    </Tool>
  );
}

const sectionLabel = "mb-1 font-medium text-[11px] text-muted-foreground uppercase tracking-wide";

export function ToolInputView({ tool }: { tool: ToolItem }) {
  // deno-lint-ignore no-explicit-any
  const input = (tool.input ?? {}) as any;
  if ((tool.name === "Bash" || tool.name === "shell") && typeof input.command === "string") {
    return (
      <div>
        <div className={sectionLabel}>{input.description ?? "Command"}</div>
        <CodeBlock className="text-sm" code={input.command} language="bash" />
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
        <div className={sectionLabel}>{input.file_path}</div>
        <CodeBlock className="text-sm" code={diff} language="diff" />
      </div>
    );
  }
  if (tool.name === "Write" && typeof input.content === "string") {
    return (
      <div>
        <div className={sectionLabel}>{input.file_path}</div>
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

export function ToolOutputView({ text, error }: { text: string; error?: boolean }) {
  const cut = text.length > OUTPUT_CAP;
  return (
    <div>
      <div className={cn(sectionLabel, error && "text-destructive")}>{error ? "Error" : "Output"}</div>
      <pre
        className={cn(
          "max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md p-2 font-mono text-xs leading-relaxed",
          error ? "bg-destructive/10 text-destructive" : "bg-muted/50 text-foreground",
        )}
      >
        {cut ? text.slice(0, OUTPUT_CAP) : text || <span className="text-muted-foreground">(empty)</span>}
        {cut ? `\n… ${Math.round((text.length - OUTPUT_CAP) / 1000)}k more characters in the raw log` : ""}
      </pre>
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
