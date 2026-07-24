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
import { memo, useMemo, useState } from "react";
import { parseTranscript, type ToolItem, toolSummary, type TranscriptItem } from "./parse";

export { parseTranscript, toolSummary } from "./parse";
export type { ToolItem, TranscriptItem } from "./parse";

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
  className?: string;
}

/**
 * One visit's conversation as an agent chat. It does not scroll itself: it
 * sits inside a visit card in a pane that already does, and two nested
 * stick-to-bottom regions fight over the same wheel.
 */
export function Transcript({ raw, prompt, running, className }: TranscriptProps) {
  const items = useMemo(() => parseTranscript(raw), [raw]);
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

function PromptMessage({ prompt }: { prompt: string }) {
  const lines = prompt.trimEnd().split("\n");
  const long = lines.length > PROMPT_LINES;
  const [open, setOpen] = useState(false);
  const shown = long && !open ? lines.slice(0, PROMPT_LINES).join("\n") : prompt;
  return (
    <Message from="user" className="max-w-full">
      <MessageContent className="w-full px-3! py-2! text-sm">
        <div className="mb-1 font-medium text-xs text-muted-foreground uppercase tracking-wide">
          Prompt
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
                  {group.body.map((item) => (
                    <Item key={item.id} item={item} streaming={running && item === last} running={running} nested={nested} />
                  ))}
                </MessageContent>
              </Message>
            )
            : null}
        </div>
      ))}
    </>
  );
});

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
    : name === "Task" || name === "Agent"
    ? BotIcon
    : WrenchIcon;

const toolLabel = (name: string) => name.startsWith("mcp__") ? name.split("__")[1] ?? name : name;

function ToolCall({ tool, running, nested }: { tool: ToolItem; running: boolean; nested: boolean }) {
  const Icon = toolIcon(tool.name);
  const summary = toolSummary(tool);
  // a call the visit never answered is not still running once the visit ended
  const state = tool.state === "running" && !running ? "done" : tool.state;
  const badge = state === "running" ? "input-available" : state === "error" ? "output-error" : "output-available";
  return (
    <Tool className={cn("mb-0 rounded-md bg-card", nested && "bg-background")}>
      <CollapsibleTrigger className="flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left">
        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 font-medium text-sm">{toolLabel(tool.name)}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={summary}>
          {summary}
        </span>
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

function ToolInputView({ tool }: { tool: ToolItem }) {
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
  if (input && typeof input === "object" && !Object.keys(input).length) return null;
  return (
    <div>
      <div className={sectionLabel}>Input</div>
      <CodeBlock className="max-h-80 overflow-auto text-sm" code={JSON.stringify(input, null, 2)} language="json" />
    </div>
  );
}

function ToolOutputView({ text, error }: { text: string; error?: boolean }) {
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
