import { useState } from "react";
import { MessageResponse } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { taskPath } from "@/lib/api";
import { isHttp } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { TaskEvent, TaskRecord } from "@/lib/types";

export const EV_FILTERS = [
  ["all", "All"],
  ["delivered", "Delivered"],
  ["verdict", "Verdicts"],
  ["operator", "Operator"],
  ["output", "Output"],
  ["engine", "Engine"],
] as const;
export type EvFilter = (typeof EV_FILTERS)[number][0];
const ENGINE_KINDS = new Set(["spawned", "status", "node", "workflow", "control", "error"]);

export const evMatch = (filter: EvFilter) => (ev: TaskEvent) =>
  filter === "all"
    ? true
    : filter === "delivered"
    ? ev.to !== undefined
    : filter === "verdict" || filter === "operator"
    ? ev.kind === filter
    : filter === "engine"
    ? ENGINE_KINDS.has(ev.kind)
    : !ENGINE_KINDS.has(ev.kind) && ev.kind !== "verdict" && ev.kind !== "operator";

export function EventFilterBar(
  { filter, onFilter, list, noun }: { filter: EvFilter; onFilter: (f: EvFilter) => void; list: TaskEvent[]; noun: string },
) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
      <ToggleGroup
        type="single"
        size="sm"
        variant="outline"
        value={filter}
        onValueChange={(v) => v && onFilter(v as EvFilter)}
      >
        {EV_FILTERS.map(([id, label]) => (
          <ToggleGroupItem key={id} value={id} className="h-6 px-2 text-xs">{label}</ToggleGroupItem>
        ))}
      </ToggleGroup>
      <span className="ml-auto text-xs text-muted-foreground">
        {list.length} {noun} · {list.filter((ev) => ev.to !== undefined).length} delivered
      </span>
    </div>
  );
}

const TONE: Record<string, string> = {
  verdict: "bg-st-brand",
  operator: "bg-st-you",
  error: "bg-st-fail",
  output: "bg-st-ok",
  spawn: "bg-st-run",
  wake: "bg-st-run",
  meta: "bg-st-brand",
};

/** a ref into the task's served directories becomes the URL that serves it */
const refHref = (task: TaskRecord, ref: string) => {
  const m = ref.match(/^\/ws\/([\w-]+)\/(refs|artifacts)\/(.+)$/);
  if (m && m[1] === task.id) {
    return taskPath(task.id, `/${m[2]}/${m[3].split("/").map(encodeURIComponent).join("/")}`);
  }
  return isHttp(ref) ? ref : null;
};

const PAGE = 300;

/** what an event's kind means, said as what its sender did */
const VERB: Record<string, string> = {
  verdict: "returned a verdict",
  output: "finished a turn",
  operator: "left a note",
  meta: "recorded a fact",
  control: "engine",
  error: "error",
  spawned: "task spawned",
  status: "status changed",
  node: "took a turn",
  workflow: "graph changed",
  wake: "woke up",
  ci: "CI update",
  review: "PR activity",
  commit: "new commits",
  merged: "PR merged",
};

const audience = (to: string | string[], name: (id: string) => string) => {
  const list = Array.isArray(to) ? to : [to];
  return list.includes("*") ? "to every agent" : `to ${list.map(name).join(", ")}`;
};

/** One row design for every event; bookkeeping recedes against what reached a prompt. */
export function EventList({ task, events, empty }: { task: TaskRecord; events: TaskEvent[]; empty: string }) {
  const [window, setWindow] = useState(PAGE);
  if (!events.length) return <p className="p-6 text-center text-sm text-muted-foreground">{empty}</p>;
  const nodeIds = new Set(task.workflow.nodes.map((n) => n.id));
  const labels = new Map(task.workflow.nodes.map((n) => [n.id, n.label ?? n.id]));
  const name = (id: string) => labels.get(id) ?? id;
  // which turns actually had each event in their prompt, from what the runs recorded
  const readBy = new Map<number, string[]>();
  const read = (seq: number, node: string) => {
    const list = readBy.get(seq) ?? [];
    if (!list.includes(name(node))) list.push(name(node));
    readBy.set(seq, list);
  };
  for (const run of task.runs ?? []) {
    if (run.received) {
      for (const seq of run.received) read(seq, run.node);
    } else if (run.events) {
      // older runs kept only the range; anything in it addressed to the node is a fair guess
      const [lo, hi] = run.events;
      for (const ev of events) {
        if (ev.seq < lo || ev.seq > hi || ev.to === undefined || ev.from === run.node) continue;
        const to = Array.isArray(ev.to) ? ev.to : [ev.to];
        if (to.includes("*") || to.includes(run.node)) read(ev.seq, run.node);
      }
    }
  }
  const shown = events.slice(-window);
  const hidden = events.length - shown.length;
  return (
    <div className="flex flex-col">
      {hidden > 0 && (
        <Button variant="ghost" size="xs" className="mx-auto my-2" onClick={() => setWindow((w) => w + PAGE)}>
          Show {Math.min(hidden, PAGE)} earlier · {hidden} hidden
        </Button>
      )}
      {shown.map((ev) => {
        const delivered = ev.to !== undefined;
        const from = ev.from ?? (ev.node && nodeIds.has(ev.node) ? ev.node : undefined);
        const who = from === "operator" ? "You" : from ? name(from) : "agentflow";
        const verb = VERB[ev.kind] ?? ev.kind;
        const readers = readBy.get(ev.seq);
        const bar = TONE[ev.kind] ?? (delivered ? "bg-st-ok" : "bg-border");
        return (
          <div key={ev.seq} className={cn("flex gap-2.5 border-b px-3 py-2 last:border-b-0", !delivered && "opacity-70")}>
            <span className={cn("w-0.5 shrink-0 rounded-full", bar)} />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div
                className="flex min-w-0 items-baseline gap-1.5 text-sm"
                title={`${ev.kind} event #${ev.seq}${ev.key ? `; restates "${ev.key}", so only its latest value is delivered` : ""}`}
              >
                <span className="shrink-0 font-medium">{who}</span>
                <span className="min-w-0 truncate text-muted-foreground">
                  {verb}
                  {delivered && <> · {audience(ev.to!, name)}</>}
                </span>
                {ev.urgent && <span className="shrink-0 text-xs font-medium text-st-fail">urgent</span>}
                <span className="ml-auto shrink-0 font-mono text-xs text-muted-foreground" title={new Date(ev.at).toLocaleString()}>
                  {new Date(ev.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
              </div>
              <MessageResponse className="text-sm break-words">{ev.message}</MessageResponse>
              {delivered && (
                <span className="text-xs text-muted-foreground">
                  {readers?.length ? `Read by ${readers.join(", ")}` : "Not in any prompt yet"}
                </span>
              )}
              {ev.refs?.length
                ? (
                  <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                    {ev.refs.map((ref) => {
                      const href = refHref(task, ref);
                      return href
                        ? <a key={ref} href={href} target="_blank" rel="noopener" className="text-st-brand hover:underline">{ref}</a>
                        : <span key={ref}>{ref}</span>;
                    })}
                  </div>
                )
                : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
