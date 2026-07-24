import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { MessageResponse } from "@/components/ai-elements/message";
import { Transcript } from "@/components/transcript/Transcript";
import { BackgroundStrip, BgTaskSheet } from "@/components/transcript/BgTasks";
import { type BgTask, isLive, type ParsedTranscript, parseSession } from "@/components/transcript/parse";
import { NoteBoxSlot, OpenBgTask, VisitLogPath, VisitTasks } from "@/components/transcript/context";
import { StatusDot } from "@/components/app/StatusDot";
import { letGo } from "@/hooks/useFollow";
import { usePrompt, useVisitLog, type VisitLog } from "@/hooks/useTask";
import { taskPath } from "@/lib/api";
import { useNow } from "@/hooks/useNow";
import { clockTime, fmtBytes, formatDuration, formatMoney, relativeTime } from "@/lib/format";
import { execOf, outcomeRank, outcomeTone, toneBg, toneSoft } from "@/lib/status";
import { cn } from "@/lib/utils";
import type { LlmStats, NodeRun, TaskRecord } from "@/lib/types";

export type VisitMode = "summary" | "full";
type RunFilter = "all" | "changes" | "fail";
type Row = { run: NodeRun } | { group: NodeRun[] };

const ROW_PAGE = 12;
const groupKey = (g: NodeRun[]) => `${g[0].node}:${g[0].visit}`;

/** equal outcomes in a row fold into one; under a filter only the visits worth a look are rows */
function visitRows(runs: NodeRun[], filter: RunFilter): Row[] {
  if (filter !== "all") {
    const want = filter === "fail"
      ? (r: NodeRun) => ["fail", "cancelled", "request_changes"].includes(r.status)
      : (r: NodeRun, i: number) => i === 0 || runs[i - 1].status !== r.status;
    return runs.filter(want).map((run) => ({ run }));
  }
  const rows: Row[] = [];
  for (let i = 0; i < runs.length;) {
    let j = i;
    while (j + 1 < runs.length && runs[j + 1].status === runs[i].status && runs[j + 1].status !== "running") j++;
    if (j - i + 1 >= 3) rows.push({ group: runs.slice(i, j + 1) });
    else for (let k = i; k <= j; k++) rows.push({ run: runs[k] });
    i = j + 1;
  }
  return rows;
}

function visitStats(run: NodeRun, live?: LlmStats) {
  const stats = run.status === "running" ? live : run.llm;
  return [
    stats?.model,
    stats?.turns != null ? `${stats.turns} turns` : null,
    stats?.contextPct != null ? `ctx ${stats.contextPct}%` : null,
    stats?.costUsd != null ? formatMoney(stats.costUsd) : null,
    stats?.subagents ? `${stats.subagents} subagent${stats.subagents === 1 ? "" : "s"}` : null,
    run.exitCode !== undefined ? `exit ${run.exitCode}` : null,
  ].filter(Boolean).join(" · ");
}

function visitTiming(run: NodeRun) {
  if (!run.startedAt) return { text: "", title: "" };
  const started = new Date(run.startedAt);
  const finished = run.finishedAt ? new Date(run.finishedAt) : null;
  const took = formatDuration((finished ?? new Date()).getTime() - started.getTime());
  return {
    text: finished ? `${took} · ${clockTime(run.finishedAt!)}` : took,
    title: `started ${started.toLocaleString()}\n${finished ? `finished ${finished.toLocaleString()}` : "still running"}`,
  };
}

const StatusTag = ({ status }: { status: string }) => (
  <Badge className={cn("h-5 px-1.5 font-mono text-[11px] uppercase", toneSoft[outcomeTone(status)])}>{status}</Badge>
);

interface Props {
  task: TaskRecord;
  node: string;
  mode: VisitMode;
  logTick: number;
  liveLlm?: LlmStats;
  onWatchLive: () => void;
}

const NOT_AGENTS = ["shell", "wait", "fork", "join", "reduce"];

export function Visits(props: Props) {
  const { task, node, mode } = props;
  const def = task.workflow.nodes.find((n) => n.id === node);
  const runs = useMemo(() => task.runs.filter((r) => r.node === node), [task.runs, node]);
  // an agent's visits are one conversation, so its transcript reads as one
  if (mode === "full" && def && !NOT_AGENTS.includes(execOf(def)) && runs.length) {
    return <SessionHistory key={`${task.id}:${node}`} {...props} runs={runs} />;
  }
  return <VisitList {...props} />;
}

function VisitList({ task, node, mode, logTick, liveLlm, onWatchLive }: Props) {
  const runs = useMemo(() => task.runs.filter((r) => r.node === node), [task.runs, node]);
  const [filter, setFilter] = useState<RunFilter>("all");
  const [rowWindow, setRowWindow] = useState(ROW_PAGE);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [groupsOpen, setGroupsOpen] = useState<Map<string, number>>(new Map());
  const [hit, setHit] = useState<number | null>(null);
  const [goto, setGoto] = useState("");
  // which visit the panel opened by itself, so the next one replaces it and a visit opened by hand stays
  const autoOpen = useRef<number | null>(null);
  const last = runs.at(-1);

  // a new node resets what was opened, filtered and jumped to; only the newest visit starts open
  useEffect(() => {
    setFilter("all");
    setRowWindow(ROW_PAGE);
    setGroupsOpen(new Map());
    setHit(null);
    const newest = task.runs.filter((r) => r.node === node).at(-1)?.visit;
    autoOpen.current = newest ?? null;
    setOpen(new Set(newest !== undefined ? [newest] : []));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id, node]);

  // a visit that just started is the one worth watching
  useEffect(() => {
    if (last?.status !== "running" || autoOpen.current === last.visit) return;
    setOpen((s) => {
      const next = new Set(s);
      if (autoOpen.current !== null) next.delete(autoOpen.current);
      next.add(last.visit);
      return next;
    });
    autoOpen.current = last.visit;
  }, [last?.visit, last?.status]);

  if (!runs.length) return <p className="p-6 text-center text-sm text-muted-foreground">This node has not run yet.</p>;

  const rows = visitRows(runs, filter);
  const shown = rows.slice(-rowWindow);
  const hidden = rows.length - shown.length;

  const jumpTo = (visit: number) => {
    const target = runs.find((r) => r.visit === visit) ?? runs.at(-1)!;
    const all = visitRows(runs, "all");
    const at = all.findIndex((row) => ("run" in row ? row.run === target : row.group.includes(target)));
    setFilter("all");
    setHit(target.visit);
    if (at >= 0) {
      setRowWindow((w) => Math.max(w, all.length - at));
      const row = all[at];
      if ("group" in row) {
        const k = groupKey(row.group);
        setGroupsOpen((m) => new Map(m).set(k, Math.max(m.get(k) ?? 5, row.group.at(-1)!.visit - target.visit + 1)));
      }
    }
    setOpen((s) => new Set(s).add(target.visit));
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const at = document.getElementById(`visit-${node}-${target.visit}`);
        letGo(at);
        at?.scrollIntoView({ block: "center" });
      })
    );
  };

  const toggle = (visit: number) =>
    setOpen((s) => {
      const next = new Set(s);
      if (!next.delete(visit)) next.add(visit);
      return next;
    });

  const card = (run: NodeRun) => (
    <VisitCard
      key={run.visit}
      task={task}
      run={run}
      mode={mode}
      open={open.has(run.visit)}
      hit={hit === run.visit}
      onToggle={() => toggle(run.visit)}
      logTick={logTick}
      liveLlm={liveLlm}
      onWatchLive={onWatchLive}
    />
  );

  return (
    <div className="flex flex-col gap-2 p-3">
      {runs.length > 1 && (
        <Overview runs={runs} hit={hit} onJump={jumpTo}>
          <ToggleGroup type="single" size="sm" variant="outline" value={filter} onValueChange={(v) => {
            if (!v) return;
            setFilter(v as RunFilter);
            setRowWindow(ROW_PAGE);
          }}>
            <ToggleGroupItem value="all" className="h-6 px-2 text-xs">All</ToggleGroupItem>
            <ToggleGroupItem value="changes" className="h-6 px-2 text-xs">Outcome changes</ToggleGroupItem>
            <ToggleGroupItem value="fail" className="h-6 px-2 text-xs">Failures</ToggleGroupItem>
          </ToggleGroup>
          <form
            className="ml-auto flex items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              const n = Number.parseInt(goto, 10);
              if (Number.isFinite(n)) jumpTo(n);
            }}
          >
            <span className="text-xs text-muted-foreground">Go to #</span>
            <Input value={goto} onChange={(e) => setGoto(e.target.value)} inputMode="numeric" className="h-6 w-14 px-1.5 text-sm" />
          </form>
        </Overview>
      )}
      {hidden > 0 && (
        <Button variant="ghost" size="xs" className="mx-auto" onClick={() => setRowWindow((w) => w + ROW_PAGE)}>
          Show {Math.min(hidden, ROW_PAGE)} earlier rows · {hidden} hidden
        </Button>
      )}
      {shown.map((row) => {
        if ("run" in row) return card(row.run);
        const group = row.group, k = groupKey(group), isOpen = groupsOpen.has(k);
        const took = group.map((r) => (r.finishedAt && r.startedAt ? +new Date(r.finishedAt) - +new Date(r.startedAt) : 0));
        const avg = took.reduce((a, b) => a + b, 0) / group.length;
        const showing = isOpen ? group.slice(-groupsOpen.get(k)!) : [];
        return (
          <div key={k} className="flex flex-col gap-2">
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => setGroupsOpen((m) => {
                const next = new Map(m);
                if (!next.delete(k)) next.set(k, 5);
                return next;
              })}
              className="flex items-center gap-2 rounded-lg border border-dashed px-2.5 py-1.5 text-sm hover:bg-muted/60"
            >
              <ChevronRight className={cn("size-3.5 text-muted-foreground transition-transform", isOpen && "rotate-90")} />
              <span className="font-mono text-muted-foreground">#{group[0].visit}–#{group.at(-1)!.visit}</span>
              <StatusTag status={group[0].status} />
              <span className="font-mono font-medium">×{group.length}</span>
              <span className="ml-auto text-muted-foreground">{avg ? `~${formatDuration(avg)} each` : ""}</span>
            </button>
            {isOpen && (
              <>
                <p className="text-center text-xs text-muted-foreground">
                  showing the newest {showing.length} of {group.length}
                  {showing.length < group.length && (
                    <Button variant="link" size="xs" className="h-auto px-1 text-xs" onClick={() => setGroupsOpen((m) => new Map(m).set(k, (m.get(k) ?? 5) + 20))}>
                      show 20 more
                    </Button>
                  )}
                </p>
                {showing.map(card)}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** a tick covering several visits takes the loudest, so one failure among forty still shows */
function TickBar({ runs, hit, onJump, className }: { runs: NodeRun[]; hit: number | null; onJump: (v: number) => void; className?: string }) {
  const per = Math.max(1, Math.ceil(runs.length / 120));
  const ticks: { visit: number; status: string; label: string; hit: boolean }[] = [];
  for (let i = 0; i < runs.length; i += per) {
    const slice = runs.slice(i, i + per);
    const loud = slice.reduce((a, b) => (outcomeRank(b.status) > outcomeRank(a.status) ? b : a), slice[0]);
    const first = slice[0].visit, lastV = slice.at(-1)!.visit;
    ticks.push({
      visit: per > 1 ? first : loud.visit,
      status: loud.status,
      label: first === lastV ? `#${first} ${loud.status}` : `#${first}–#${lastV} · ${loud.status}`,
      hit: hit !== null && hit >= first && hit <= lastV,
    });
  }
  return (
    <div className={cn("flex h-4 items-stretch gap-px", className)}>
      {ticks.map((t) => (
        <Tooltip key={t.visit}>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={t.label}
              onClick={() => onJump(t.visit)}
              className={cn("min-w-[2px] flex-1 rounded-[1px] transition-opacity hover:opacity-70", toneBg[outcomeTone(t.status)], t.status === "running" && "animate-pulse", t.hit && "ring-2 ring-foreground")}
            />
          </TooltipTrigger>
          <TooltipContent>{t.label}</TooltipContent>
        </Tooltip>
      ))}
    </div>
  );
}

/** every visit at a glance */
function Overview({ runs, hit, onJump, children }: { runs: NodeRun[]; hit: number | null; onJump: (v: number) => void; children: React.ReactNode }) {
  const counts = new Map<string, number>();
  for (const run of runs) counts.set(run.status, (counts.get(run.status) ?? 0) + 1);
  const breakdown = [...counts].sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${n}`).join(" · ");
  const per = Math.max(1, Math.ceil(runs.length / 120));
  return (
    <div className="flex flex-col gap-2 rounded-lg border bg-card p-2.5">
      <div className="flex items-baseline gap-2 text-sm">
        <span className="font-medium">{runs.length} visits</span>
        <span className="truncate text-muted-foreground">{breakdown}</span>
      </div>
      <TickBar runs={runs} hit={hit} onJump={onJump} />
      <div className="flex justify-between font-mono text-[11px] text-muted-foreground">
        <span>#{runs[0].visit}{runs[0].startedAt ? ` · ${clockTime(runs[0].startedAt)}` : ""}</span>
        <span>{per > 1 ? `1 tick = ${per} visits` : ""}</span>
        <span>#{runs.at(-1)!.visit}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

interface CardProps {
  task: TaskRecord;
  run: NodeRun;
  mode: VisitMode;
  open: boolean;
  hit: boolean;
  onToggle: () => void;
  logTick: number;
  liveLlm?: LlmStats;
  onWatchLive: () => void;
}

function VisitCard({ task, run, mode, open, hit, onToggle, logTick, liveLlm, onWatchLive }: CardProps) {
  useNow();
  const timing = visitTiming(run);
  const running = run.status === "running";
  return (
    <section
      id={`visit-${run.node}-${run.visit}`}
      className={cn("rounded-lg border bg-card", hit && "ring-2 ring-st-brand/60", running && "border-st-run/40")}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left text-sm"
      >
        <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
        <span className="shrink-0 font-medium">Visit {run.visit}</span>
        {running ? <StatusDot tone="run" pulse /> : <StatusTag status={run.status} />}
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{visitStats(run, liveLlm)}</span>
        <span className="shrink-0 font-mono text-xs text-muted-foreground" title={timing.title}>{timing.text}</span>
      </button>
      {open && (
        <div className="border-t px-3 py-2.5">
          {mode === "summary"
            ? <VisitOutput run={run} onWatchLive={onWatchLive} />
            : <VisitTranscript task={task} run={run} tick={logTick} />}
        </div>
      )}
    </section>
  );
}

function VisitOutput({ run, onWatchLive }: { run: NodeRun; onWatchLive: () => void }) {
  useNow();
  // a running visit has concluded nothing yet; the transcript is where to watch it
  if (run.status === "running") {
    const since = run.startedAt ? new Date(run.startedAt).toLocaleTimeString() : "";
    const quiet = run.lastOutputAt ? relativeTime(run.lastOutputAt) : null;
    const said = quiet === "now" ? "talking now" : quiet ? `last spoke ${quiet} ago` : null;
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <StatusDot tone="run" pulse />
        <span className="flex-1">
          Running{since ? ` since ${since}` : ""}{said ? ` · ${said}` : ""}. What it concludes lands here when the visit ends.
        </span>
        <Button size="xs" variant="outline" onClick={onWatchLive}>Watch it live</Button>
      </div>
    );
  }
  if (!run.output?.trim()) return <p className="text-sm text-muted-foreground">This visit produced no output.</p>;
  return <MessageResponse className="text-sm">{run.output}</MessageResponse>;
}

function VisitTranscript({ task, run, tick }: { task: TaskRecord; run: NodeRun; tick: number }) {
  const { log, parsed } = useParsedVisit(task, run, tick, true);
  const prompt = usePrompt(task.id, run);
  if (!log.window) return <p className="text-sm text-muted-foreground">Loading transcript…</p>;
  return (
    <VisitLogPath.Provider value={logPath(task, run)}>
      <Transcript raw="" parsed={parsed} prompt={prompt} before={<Earlier log={log} />} running={run.status === "running"} />
    </VisitLogPath.Provider>
  );
}

// ---------------------------------------------------------------------------
// an agent node's visits as one conversation

const logPath = (task: TaskRecord, run: NodeRun) => taskPath(task.id, `/log/${run.node}/${run.visit}`);

/** a window's parse, for as long as the window itself is held */
const parses = new WeakMap<object, ParsedTranscript>();

function useParsedVisit(task: TaskRecord, run: NodeRun, tick: number, enabled: boolean) {
  const log = useVisitLog(task.id, run, tick, enabled);
  const { window } = log;
  const parsed = useMemo(() => {
    if (!window) return undefined;
    const next = parses.get(window) ?? parseSession(window.text, window.start > 0 ? window.head ?? "" : undefined);
    parses.set(window, next);
    return next;
  }, [window]);
  return { log, parsed };
}

/** Reads the stretch before what is shown, once scrolling comes near it. */
function Earlier({ log }: { log: VisitLog }) {
  const ref = useRef<HTMLDivElement>(null);
  const { window, earlier, loading } = log;
  const start = window?.start ?? 0;
  const load = useRef(async () => {});
  load.current = async () => {
    if (!loading) await earlier();
  };
  useEffect(() => {
    const el = ref.current;
    if (!el || !start) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) void load.current();
    }, { root: el.closest("[data-scroll-root]"), rootMargin: "600px 0px 0px 0px" });
    // not on the first frames: the pane opens at its top and is then moved to its end
    let frame = requestAnimationFrame(() => (frame = requestAnimationFrame(() => io.observe(el))));
    return () => {
      cancelAnimationFrame(frame);
      io.disconnect();
    };
  }, [start]);
  if (!start) return null;
  return (
    <div ref={ref} className="flex justify-center">
      <Button variant="ghost" size="xs" disabled={loading} onClick={() => void load.current()}>
        {loading ? "Loading earlier…" : `Load earlier · ${fmtBytes(start)} of log before this`}
      </Button>
    </div>
  );
}

function SessionHistory(
  { task, node, logTick, liveLlm, runs }: Props & { runs: NodeRun[] },
) {
  const [hit, setHit] = useState<number | null>(null);
  const [goto, setGoto] = useState("");
  // by id, so the newest visit's copy is the one shown and it stays live; the
  // snapshot is for a task from an earlier visit, which cannot change
  const [sheet, setSheet] = useState<{ id: string; snapshot?: BgTask } | null>(null);
  const slot = useContext(NoteBoxSlot);
  const last = runs.at(-1)!;
  const running = last.status === "running";
  const latest = useParsedVisit(task, last, logTick, true);
  // nothing outlives the process: once the visit ends, nothing it started is running
  const live = running ? (latest.parsed?.tasks.filter((t) => t.background && isLive(t)) ?? []) : [];
  const fromLatest = sheet && sheet.snapshot === undefined ? latest.parsed?.tasks.find((t) => t.id === sheet.id) : undefined;
  const sheetTask = sheet ? sheet.snapshot ?? fromLatest : undefined;

  const jumpTo = (visit: number) => {
    const target = runs.find((r) => r.visit === visit) ?? (visit > last.visit ? last : runs[0]);
    setHit(target.visit);
    const at = document.getElementById(`visit-${node}-${target.visit}`);
    letGo(at);
    at?.scrollIntoView({ block: "start" });
  };

  return (
    <OpenBgTask.Provider value={(t) => setSheet({ id: t.id, snapshot: latest.parsed?.tasks.includes(t) ? undefined : t })}>
    <div className="flex flex-col">
      {runs.length > 1 && (
        <div className="sticky top-0 z-10 flex items-center gap-2 border-b bg-sidebar/95 px-3 py-1.5 backdrop-blur supports-backdrop-filter:bg-sidebar/80">
          <span className="shrink-0 text-xs font-medium tabular-nums">{runs.length} visits</span>
          <TickBar runs={runs} hit={hit} onJump={jumpTo} className="min-w-0 flex-1" />
          <form
            className="flex shrink-0 items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              const n = Number.parseInt(goto, 10);
              if (Number.isFinite(n)) jumpTo(n);
            }}
          >
            <span className="text-xs text-muted-foreground">#</span>
            <Input value={goto} onChange={(e) => setGoto(e.target.value)} inputMode="numeric" aria-label="Go to visit" className="h-6 w-12 px-1.5 text-sm" />
          </form>
        </div>
      )}
      <div className="flex flex-col gap-4 p-3">
        {runs.map((run) => (
          <HistoryVisit
            key={run.visit}
            task={task}
            run={run}
            hit={hit === run.visit}
            latest={run === last ? latest : undefined}
            liveLlm={run === last ? liveLlm : undefined}
          />
        ))}
      </div>
      {slot && createPortal(<BackgroundStrip tasks={live} onOpen={(id) => setSheet({ id })} />, slot)}
      <BgTaskSheet task={sheetTask} running={running && sheetTask === fromLatest} onClose={() => setSheet(null)} />
    </div>
    </OpenBgTask.Provider>
  );
}

/**
 * One visit in the history: a marker, then its conversation. A visit's log is
 * only fetched once it comes within a couple of screens of view, so opening a
 * node with forty visits reads the newest one and not all forty.
 */
function HistoryVisit(
  { task, run, hit, latest, liveLlm }: {
    task: TaskRecord;
    run: NodeRun;
    hit: boolean;
    latest?: { log: VisitLog; parsed?: ParsedTranscript };
    liveLlm?: LlmStats;
  },
) {
  useNow();
  const ref = useRef<HTMLElement>(null);
  const [near, setNear] = useState(latest !== undefined);
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (near || !el) return;
    const root = el.closest("[data-scroll-root]");
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setNear(true);
    }, { root, rootMargin: "1500px 0px" });
    // Not on the first frames: the pane starts at its top and is moved to its
    // newest end by an effect that runs after this one, and a first look from
    // the top would load every visit on the way down.
    let frame = requestAnimationFrame(() => (frame = requestAnimationFrame(() => io.observe(el))));
    return () => {
      cancelAnimationFrame(frame);
      io.disconnect();
    };
  }, [near]);
  const timing = visitTiming(run);
  const running = run.status === "running";
  return (
    <section ref={ref} id={`visit-${run.node}-${run.visit}`} data-anchor={`visit-${run.node}-${run.visit}`} className="flex scroll-mt-10 flex-col gap-3">
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed(!collapsed)}
        className={cn(
          "group flex items-center gap-2 rounded-md py-1 text-left text-xs text-muted-foreground",
          hit && "ring-2 ring-st-brand/60",
        )}
      >
        <span className="h-px w-3 shrink-0 bg-border" />
        <ChevronRight className={cn("size-3 shrink-0 transition-transform", !collapsed && "rotate-90")} />
        <span className="shrink-0 font-medium text-foreground">Visit {run.visit}</span>
        {running ? <StatusDot tone="run" pulse /> : <StatusTag status={run.status} />}
        <span className="min-w-0 truncate font-mono">{visitStats(run, liveLlm)}</span>
        <span className="h-px min-w-4 flex-1 bg-border" />
        <span className="shrink-0 font-mono" title={timing.title}>{timing.text}</span>
      </button>
      {collapsed ? null : near
        ? <HistoryBody task={task} run={run} latest={latest} />
        // tall enough that only the visits near the screen come within reach of loading
        : <div className="h-[70vh] text-sm text-muted-foreground">Visit {run.visit}…</div>}
    </section>
  );
}

function HistoryBody(
  { task, run, latest }: { task: TaskRecord; run: NodeRun; latest?: { log: VisitLog; parsed?: ParsedTranscript } },
) {
  // the newest visit is parsed by the history itself, which needs its tasks
  const own = useParsedVisit(task, run, 0, latest === undefined);
  const { log, parsed } = latest ?? own;
  const prompt = usePrompt(task.id, run);
  if (!log.window) return <p className="min-h-32 text-sm text-muted-foreground">Loading visit {run.visit}…</p>;
  return (
    <VisitLogPath.Provider value={logPath(task, run)}>
      <VisitTasks.Provider value={parsed?.tasks ?? null}>
        <Transcript raw="" parsed={parsed} prompt={prompt} before={<Earlier log={log} />} running={run.status === "running"} />
      </VisitTasks.Provider>
    </VisitLogPath.Provider>
  );
}
