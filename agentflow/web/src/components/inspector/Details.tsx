import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ChevronRight } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { taskPath } from "@/lib/api";
import type { TaskRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { taskRepos } from "@/components/app/TaskOverview";
import { Exposure } from "./Exposure";
import { TaskStats } from "./TaskStats";

/**
 * A JSON value as something a person reads: multi-line strings (prompts,
 * rubrics, run templates) become blocks instead of one line full of \n.
 */
function Value({ value }: { value: unknown }): ReactNode {
  if (value === null) return <span className="text-muted-foreground">null</span>;
  if (typeof value === "number") return <span className="text-st-brand">{value}</span>;
  if (typeof value === "boolean") return <span className="text-st-you">{String(value)}</span>;
  if (typeof value === "string") {
    if (!value.includes("\n")) return value === "" ? <span className="text-muted-foreground">""</span> : <span>{value}</span>;
    return (
      <div className="my-0.5 border-l-2 pl-2 whitespace-pre-wrap">{value.trimEnd()}</div>
    );
  }
  if (Array.isArray(value)) {
    if (!value.length) return <span className="text-muted-foreground">[]</span>;
    return (
      <div className="flex flex-col">
        {value.map((item, i) => (
          <div key={i} className="flex gap-1.5">
            <span className="text-muted-foreground">-</span>
            <div className="min-w-0 flex-1"><Value value={item} /></div>
          </div>
        ))}
      </div>
    );
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
  if (!entries.length) return <span className="text-muted-foreground">{"{}"}</span>;
  return (
    <div className="flex flex-col">
      {entries.map(([k, v]) => {
        const nested = v !== null && typeof v === "object" && (Array.isArray(v) ? v.length : Object.keys(v).length);
        return nested
          ? (
            <div key={k}>
              <span className="text-st-run">{k}</span>:
              <div className="pl-3"><Value value={v} /></div>
            </div>
          )
          : (
            <div key={k} className="flex gap-1.5">
              <span className="shrink-0 text-st-run">{k}:</span>
              <div className="min-w-0 flex-1 break-words"><Value value={v} /></div>
            </div>
          );
      })}
    </div>
  );
}

/** Long text cut to a few lines, with a toggle; short text shows whole and gets none. */
function Clamp({ text, mono }: { text: string; mono?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !open) setLong(el.scrollHeight > el.clientHeight + 1);
  }, [text, open]);
  return (
    <div className="flex flex-col items-start gap-1">
      <div
        ref={ref}
        className={cn(
          "w-full text-sm leading-relaxed",
          mono ? "overflow-x-auto font-mono whitespace-pre" : "whitespace-pre-wrap",
          !open && "max-h-40 overflow-hidden",
          !open && long && "[mask-image:linear-gradient(to_bottom,black_70%,transparent)]",
        )}
      >
        {text}
      </div>
      {long && (
        <button type="button" className="text-sm text-muted-foreground hover:text-foreground" onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

/** The setup command and, on request, what it printed. Fetched only once opened: it is rarely read. */
function Setup({ task }: { task: TaskRecord }) {
  const cmd = typeof task.request.setup === "string" ? task.request.setup : task.request.setup?.run;
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState<string | null>(null);
  useEffect(() => setRaw(null), [task.id]);
  useEffect(() => {
    if (!open || raw !== null || task.setupExit === undefined) return;
    let alive = true;
    fetch(taskPath(task.id, "/log/setup/0")).then((r) => (r.ok ? r.text() : "")).then((t) => alive && setRaw(t));
    return () => {
      alive = false;
    };
  }, [open, raw, task.id, task.setupExit]);
  if (!cmd) return null;
  const exit = task.setupExit;
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="flex items-baseline gap-2 text-sm font-medium">
        Setup
        <span className={cn("font-normal", exit ? "text-st-fail" : "text-muted-foreground")}>
          {exit === undefined ? "not run yet" : `exited ${exit}`}
          {typeof task.request.setup === "object" && task.request.setup.required ? ", required" : ""}
        </span>
      </h3>
      <Clamp text={cmd.trim()} mono />
      {exit !== undefined && (
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger className="group flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ChevronRight className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
            Output
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="mt-1.5 max-h-96 overflow-auto rounded-md bg-muted/60 p-2.5 font-mono text-sm leading-relaxed whitespace-pre-wrap">
              {raw === null ? "Loading…" : raw || "No setup output was recorded."}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      )}
    </section>
  );
}

export function Details({ task }: { task: TaskRecord }) {
  const record = {
    id: task.id, status: task.status, createdAt: task.createdAt, error: task.error, container: task.container,
    workspace: task.workspace, base: task.base, repos: task.repos, setupExit: task.setupExit, cwd: task.cwd,
    exposure: task.exposure,
    sessions: task.sessions, checkpoint: task.checkpoint, wait: task.wait, meta: task.meta,
    request: task.request, workflow: task.workflow,
  };
  const kv: [string, string][] = [
    ["id", task.id],
    ["workflow", task.workflow.name],
    ["model", task.request.model ?? "default"],
    ["effort", task.request.effort ?? "default"],
    ["gates", task.request.gates ?? "none"],
    ...taskRepos(task).map((r) => [`repo ${r.name}`, `${r.path} (${r.vcs})${r.base ? ` · ${r.base}` : ""}`] as [string, string]),
    ["container", task.container ?? "none"],
    ["cwd", task.cwd ?? "none"],
    ["created", new Date(task.createdAt).toLocaleString()],
  ];
  return (
    <div className="flex flex-col gap-5 p-3">
      <section className="flex flex-col gap-1.5">
        <h3 className="text-sm font-medium">Task prompt</h3>
        <Clamp text={task.request.task} />
      </section>
      {task.request.rubric && (
        <section className="flex flex-col gap-1.5">
          <h3 className="text-sm font-medium">Review rubric</h3>
          <Clamp text={task.request.rubric} />
        </section>
      )}
      <section className="flex flex-col gap-1.5">
        <h3 className="text-sm font-medium">Configuration</h3>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          {kv.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="font-mono wrap-anywhere">{v}</dd>
            </div>
          ))}
        </dl>
      </section>
      <Exposure task={task} />
      <Setup task={task} />
      <TaskStats task={task} />
      <Collapsible>
        <CollapsibleTrigger className="group flex items-center gap-1 text-sm font-medium">
          <ChevronRight className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
          Full record: request, workflow, sessions, checkpoint
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="mt-2 overflow-x-auto rounded-md bg-muted/60 p-2.5 font-mono text-xs leading-relaxed">
            <Value value={record} />
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
