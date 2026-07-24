import { useState } from "react";
import { useNow } from "@/hooks/useNow";
import { ArrowRight, ChevronDown, Clock, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { postJson, taskPath } from "@/lib/api";
import { fmtTokens, formatMoney, inTime, isHttp, isPrKey, prsOf, prShort, repoName } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { RepoCheckout, TaskEvent, TaskRecord } from "@/lib/types";
import { ForgeIcon } from "./ForgeIcon";
import { StatusDot } from "./StatusDot";

export const taskRepos = (task: TaskRecord): RepoCheckout[] =>
  task.repos?.length
    ? task.repos
    : task.request.repo
    ? [{
      name: repoName(task.request.repo),
      path: task.request.repo,
      vcs: task.vcs ?? "jj",
      base: task.base,
      baseCommit: task.baseCommit,
    }]
    : [];

function metrics(task: TaskRecord) {
  const runs = task.runs ?? [];
  const cost = runs.reduce((sum, run) => sum + (run.llm?.costUsd ?? 0), 0);
  // context belongs to a conversation thread, not the task: report the fullest one and name it
  const latest = new Map<string, { session: string; pct: number; tokens: number; window?: number }>();
  for (const run of runs) {
    if (run.llm?.contextPct == null) continue;
    const node = task.workflow.nodes.find((n) => n.id === run.node);
    const session = node?.session && node.session !== "none" ? node.session : run.node;
    latest.set(session, {
      session,
      pct: run.llm.contextPct,
      tokens: run.llm.contextTokens ?? 0,
      window: run.llm.contextWindow,
    });
  }
  const context = [...latest.values()].sort((a, b) => b.pct - a.pct)[0];
  const done = new Set(runs.filter((r) => !["running", "cancelled"].includes(r.status)).map((r) => r.node)).size;
  return { cost, context, done };
}

export function TaskOverview({ task, events }: { task: TaskRecord; events: TaskEvent[] }) {
  const m = metrics(task);
  const parked = task.status === "waiting" ? task.wait : undefined;
  const blocked = parked?.reason === "blocked";
  const escalations = (task.escalations ?? []).filter((e) => !e.resolved);
  const repos = taskRepos(task);
  const stats: [string, string, string][] = [
    ["Progress", `${m.done} of ${task.workflow.nodes.length} nodes`, "Nodes that have finished at least once"],
    [
      "Cost",
      `${formatMoney(m.cost)}${task.request.maxCostUsd !== undefined ? ` / $${task.request.maxCostUsd}` : ""}`,
      "Spend so far, against the task's own ceiling when it has one",
    ],
    [
      m.context ? `Context · ${m.context.session}` : "Context",
      m.context
        ? `${m.context.pct}% · ${fmtTokens(m.context.tokens)}${m.context.window ? ` / ${fmtTokens(m.context.window)}` : ""}`
        : "—",
      "The fullest conversation thread, and which one",
    ],
    ["Visits", String((task.runs ?? []).length), "Node runs so far, every loop included"],
    ...(task.request.parent ? [["Parent", String(task.request.parent), "The task that spawned this one"] as [string, string, string]] : []),
  ];
  return (
    <div className="flex flex-col gap-3">
      {parked?.reason === "human" && <DecisionCard task={task} events={events} />}
      {(escalations.length > 0 || blocked) && <EscalationCard task={task} />}
      {parked && parked.reason !== "human" && !blocked && <ParkStrip task={task} />}
      {task.setupExit !== undefined && task.setupExit !== 0 && (
        <div className="flex items-center gap-3 rounded-lg border border-st-you/30 bg-st-you-soft px-3 py-2 text-sm">
          <TriangleAlert className="size-4 shrink-0 text-st-you" />
          <span className="font-medium text-st-you">Setup failed · exit {task.setupExit}</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            What it was meant to prepare may be missing, so a gate failing below may be this rather than the change.
          </span>
        </div>
      )}
      {/* stats and facts share one wrapping row, so a long fact starts at the left edge when it wraps */}
      <div className="flex flex-wrap items-start gap-x-8 gap-y-3">
        {stats.map(([label, value, title]) => (
          <div key={label} className="flex flex-col gap-0.5" title={title}>
            <span className="text-sm text-muted-foreground">{label}</span>
            <span className="font-mono text-base tabular-nums">{value}</span>
          </div>
        ))}
        {prsOf(task.meta).length > 0 && (
          <div className="flex flex-col gap-0.5">
            <span className="text-sm text-muted-foreground">{prsOf(task.meta).length > 1 ? "PRs" : "PR"}</span>
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {prsOf(task.meta).map((pr, _, all) => (
                <a
                  key={pr}
                  href={pr}
                  title={pr}
                  target="_blank"
                  rel="noopener"
                  className="inline-flex items-center gap-1.5 font-mono text-base text-st-brand hover:underline"
                >
                  <ForgeIcon url={pr} className="text-foreground" />
                  {prShort(pr, all)}
                </a>
              ))}
            </span>
          </div>
        )}
        {Object.entries(task.meta ?? {}).filter(([key, value]) => !(isPrKey(key) && isHttp(value))).map(([key, value]) => (
          <div key={key} className="flex min-w-0 max-w-full flex-col gap-0.5" title={value}>
            <span className="text-sm text-muted-foreground">{key}</span>
            {isHttp(value)
              ? (
                <a
                  href={value}
                  target="_blank"
                  rel="noopener"
                  className="truncate font-mono text-sm text-st-brand hover:underline"
                >
                  {value.replace(/^https?:\/\/(www\.)?/, "")}
                </a>
              )
              : <span className="truncate font-mono text-sm">{value}</span>}
          </div>
        ))}
      </div>
      {repos.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-muted-foreground">Repos</span>
          {repos.map((r) => (
            <Tooltip key={r.name}>
              <TooltipTrigger asChild>
                {/* baseline-aligned, so the name and its vcs/commit read as one line */}
                <span className="inline-flex items-baseline gap-1.5 rounded-md border bg-card px-2 py-0.5">
                  <span className="text-sm font-medium">{r.name}</span>
                  <span className="font-mono text-xs text-muted-foreground">
                    {r.vcs}{r.baseCommit ? ` · ${r.baseCommit.slice(0, 8)}` : ""}
                  </span>
                </span>
              </TooltipTrigger>
              <TooltipContent>
                {r.path} ({r.vcs}){r.base ? ` · cut from ${r.base}` : ""}
                {r.workspace || task.workspace ? ` · workspace ${r.workspace ?? task.workspace}` : ""}
              </TooltipContent>
            </Tooltip>
          ))}
        </div>
      )}
    </div>
  );
}

function ParkStrip({ task }: { task: TaskRecord }) {
  useNow();
  const wait = task.wait!;
  const why = wait.ask ??
    (wait.until
      ? `runs again ${inTime(wait.until)}, or sooner if you send a note`
      : wait.reason === "event"
      ? "until something happens"
      : `waiting on ${wait.reason}`);
  const poke = async () => {
    try {
      // a budget park is a limit the operator set, so overriding it from the button is deliberate
      await postJson(taskPath(task.id, "/poke"), { force: wait.reason === "budget" });
      toast.success("Running now");
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  return (
    <div
      className={cn(
        "flex items-center gap-2.5 rounded-lg border px-3 py-2 text-sm",
        wait.reason === "budget" || wait.reason === "disk"
          ? "border-st-you/30 bg-st-you-soft"
          : "border-st-park/20 bg-st-park-soft",
      )}
    >
      <Clock
        className={cn(
          "size-4 shrink-0",
          wait.reason === "budget" || wait.reason === "disk" ? "text-st-you" : "text-st-park",
        )}
      />
      <span className="shrink-0 font-medium">Parked at {wait.node} · {wait.reason}</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground">{why}</span>
      <Button size="xs" variant="outline" onClick={poke}>Run now</Button>
    </div>
  );
}

/**
 * Folded away for this question only, so the graph under it has room while you
 * think: a new question opens again, since it is a different thing to answer.
 * Kept for the tab, so moving between tasks does not undo it.
 */
function useFold(key: string): [boolean, () => void] {
  const id = `af.fold.${key}`;
  const [folded, setFolded] = useState(() => {
    try {
      return sessionStorage.getItem(id) === "1";
    } catch {
      return false;
    }
  });
  const toggle = () => {
    const next = !folded;
    setFolded(next);
    try {
      if (next) sessionStorage.setItem(id, "1");
      else sessionStorage.removeItem(id);
    } catch { /* private window: it just won't stick */ }
  };
  return [folded, toggle];
}

/** a card's header row, which folds it; folded, it keeps the question on one line */
function FoldHeader(
  { folded, onToggle, badge, aside, summary }: {
    folded: boolean;
    onToggle: () => void;
    badge: React.ReactNode;
    aside: string;
    summary: string;
  },
) {
  return (
    <button
      type="button"
      aria-expanded={!folded}
      onClick={onToggle}
      className="flex min-w-0 items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {badge}
      <span className="shrink-0 text-sm text-muted-foreground">{aside}</span>
      {folded && <span className="min-w-0 flex-1 truncate text-sm">{summary}</span>}
      <ChevronDown
        className={cn("ml-auto size-4 shrink-0 text-muted-foreground transition-transform", folded && "-rotate-90")}
      />
    </button>
  );
}

const where = (to: string) => to === "@succeeded" ? "finish the task" : to === "@failed" ? "fail the task" : `to ${to}`;

/** What a gate asks, one button per outgoing edge, each saying where it leads. */
function DecisionCard({ task, events }: { task: TaskRecord; events: TaskEvent[] }) {
  const wait = task.wait!;
  const [note, setNote] = useState("");
  const [folded, toggle] = useFold(`${task.id}:${wait.node}:${wait.since}`);
  const answers = new Map<string, string>();
  for (const edge of task.workflow.edges) {
    if (edge.from !== wait.node) continue;
    const label = edge.when ?? "ok";
    if (!answers.has(label)) answers.set(label, edge.to);
  }
  // notes left while the gate held: an answer that finishes the task strands
  // them, which is said once, on that answer, rather than on the card
  const pending = events.filter((e) => e.kind === "operator" && e.at >= wait.since).length;
  const answer = async (label: string) => {
    try {
      await postJson(taskPath(task.id, "/approve"), { label, message: note.trim() || undefined });
      const ends = (answers.get(label) ?? "").startsWith("@");
      toast.success(`Answered "${label}"`, {
        description: ends && pending
          ? `The task ends here, so the ${pending > 1 ? `${pending} notes` : "note"} sent while it waited stay${
            pending > 1 ? "" : "s"
          } unread.`
          : undefined,
      });
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  return (
    <div className={cn("flex flex-col gap-3 rounded-xl border border-st-you/30 bg-st-you-soft/60 p-4", folded && "py-2.5")}>
      <FoldHeader
        folded={folded}
        onToggle={toggle}
        badge={<Badge className="gap-1.5 bg-st-you-soft text-st-you"><StatusDot tone="you" />Waiting for you</Badge>}
        aside={`at ${wait.node}`}
        summary={wait.ask ?? "Waiting for an answer."}
      />
      {!folded && (
        <>
      <p className="text-sm leading-relaxed whitespace-pre-wrap">{wait.ask ?? "Waiting for an answer."}</p>
      <Input
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Anything to tell the agents along with your answer…"
        className="bg-background"
      />
      <div className="flex flex-wrap gap-2">
        {[...answers].map(([label, to], i) => (
          <Button key={label} variant={i === 0 ? "default" : "outline"} onClick={() => answer(label)} className="h-auto py-1.5">
            <span className="font-semibold">{label}</span>
            <ArrowRight className="opacity-60" />
            <span className="font-normal opacity-80">{where(to)}</span>
          </Button>
        ))}
      </div>
        </>
      )}
    </div>
  );
}

/** What the task's nodes asked the operator; a blocking one holds the task in front of its node. */
function EscalationCard({ task }: { task: TaskRecord }) {
  const [note, setNote] = useState("");
  const blocked = task.status === "waiting" && task.wait?.reason === "blocked";
  const node = blocked ? task.wait!.node : undefined;
  const open = (task.escalations ?? []).filter((e) => !e.resolved);
  const labels = blocked
    ? [...new Set(task.workflow.edges.filter((e) => e.from === node).map((e) => e.when ?? "ok"))]
    : [];
  const items = open.length ? open : [{ seq: -1, from: node ?? "", message: task.wait?.ask ?? "", at: "" }];
  // a new notice opens it again
  const [folded, toggle] = useFold(`${task.id}:esc:${items.at(-1)!.seq}:${task.wait?.since ?? ""}`);
  const resolve = async (as?: string) => {
    try {
      await postJson(taskPath(task.id, "/resolve"), { message: note.trim() || undefined, as });
      toast.success(as ? `Continuing as "${as}"` : "Resolved");
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  return (
    <div className={cn("flex flex-col gap-3 rounded-xl border border-st-you/30 bg-st-you-soft/60 p-4", folded && "py-2.5")}>
      <FoldHeader
        folded={folded}
        onToggle={toggle}
        badge={
          <Badge className="gap-1.5 bg-st-you-soft text-st-you">
            <StatusDot tone="you" />
            {blocked ? "Blocked on you" : "For you"}
          </Badge>
        }
        aside={blocked ? `at ${node}` : `${open.length} notice${open.length > 1 ? "s" : ""}`}
        summary={items.at(-1)!.message}
      />
      {!folded && (
        <>
      {items.map((e) => (
        <div key={e.seq} className="flex flex-col gap-0.5">
          <p className="text-sm leading-relaxed whitespace-pre-wrap">{e.message}</p>
          <span className="text-sm text-muted-foreground">
            {e.from}{e.at ? ` · ${new Date(e.at).toLocaleString()}` : ""}
            {("refs" in e ? e.refs ?? [] : []).map((r) => ` · ${r}`)}
          </span>
        </div>
      ))}
      <Input
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="What you did, or what the agent should do now…"
        className="bg-background"
      />
      <div className="flex flex-wrap gap-2">
        {blocked
          ? (
            <>
              <Button onClick={() => resolve()} className="h-auto py-1.5">
                <span className="font-semibold">Fixed</span><ArrowRight className="opacity-60" />
                <span className="font-normal opacity-80">run {node} again</span>
              </Button>
              {labels.map((label) => (
                <Button key={label} variant="outline" onClick={() => resolve(label)} className="h-auto py-1.5">
                  <span className="font-semibold">Done by hand</span><ArrowRight className="opacity-60" />
                  <span className="font-normal opacity-80">continue as {label}</span>
                </Button>
              ))}
            </>
          )
          : <Button onClick={() => resolve()}>Mark read</Button>}
      </div>
        </>
      )}
    </div>
  );
}
