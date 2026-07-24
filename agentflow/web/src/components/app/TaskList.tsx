import { useEffect, useMemo, useState } from "react";
import { useNow } from "@/hooks/useNow";
import {
  Check,
  ChevronDown,
  ChevronRight,
  GripVertical,
  MoreHorizontal,
  Circle,
  CircleDollarSign,
  HardDrive,
  CircleStop,
  CircleX,
  Clock,
  Hand,
  LoaderCircle,
  type LucideIcon,
  MessageCircleQuestion,
  PanelLeftClose,
  Play,
  Plus,
  RefreshCw,
  Search,
  Workflow,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { formatMoney, inTime, isHttp, prShort, projectOf, relativeTime, reposShort } from "@/lib/format";
import { needsAttention, needsYou, taskTone, toneBg, toneText } from "@/lib/status";
import type { TaskSummary } from "@/lib/types";
import { ArrangeProjects, type Grab } from "./ArrangeProjects";
import { StatusDot } from "./StatusDot";
import { type TaskAction, TaskMenu } from "./TaskMenu";

const LIVE = ["running", "starting", "waiting"];
/**
 * Within a project, what needs you comes first, then what is still going, then
 * the rest, each newest first. Running and waiting are one group: a poller goes
 * between them all day, and its row would jump every time.
 */
const statusRank = (task: TaskSummary) => needsAttention(task) ? 0 : LIVE.includes(task.status) ? 1 : 2;

const COLLAPSED_KEY = "af.tasklist.collapsed";
const loadCollapsed = () => {
  try {
    return new Set<string>(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]"));
  } catch {
    return new Set<string>();
  }
};

type Filter = "all" | "active" | "attention" | "archived";

interface Props {
  tasks: TaskSummary[] | null;
  live: boolean;
  selected: string | null;
  onSelect: (id: string) => void;
  /** project ids as arranged; one that is not in it is new, and goes on top */
  order: string[];
  onArrange: (ids: string[]) => void;
  onAction: (action: TaskAction, id: string) => void;
  onArchive: (ids: string[]) => void;
  /** filling a phone's screen rather than a side panel */
  phone?: boolean;
  onNew: () => void;
  onRefresh: () => void;
  onHide: () => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
}

export function TaskList(
  { tasks, live, selected, onSelect, order, onArrange, onAction, onArchive, phone, onNew, onRefresh, onHide, searchRef }: Props,
) {
  useNow();
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  // parents whose spawned children are shown; collapsed by default
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // repo sections the operator folded away, remembered per browser
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed);
  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
    } catch { /* private window: folding just won't stick */ }
  }, [collapsed]);

  const [grab, setGrab] = useState<Grab | null>(null);
  // the row whose menu a right click opened
  const [menu, setMenu] = useState<string | null>(null);

  const { groups, kids, empty } = useMemo(() => {
    const list = tasks ?? [];
    const q = query.toLowerCase();
    const visible = list.filter((task) => {
      if (Boolean(task.archivedAt) !== (filter === "archived")) return false;
      if (filter === "active" && !["running", "starting", "waiting"].includes(task.status)) return false;
      if (filter === "attention" && !needsAttention(task)) return false;
      const hay = `${task.title ?? task.task} ${task.repo ?? ""} ${(task.repos ?? []).join(" ")} ${task.id} ${
        task.key ?? ""
      }`.toLowerCase();
      return hay.includes(q);
    });
    visible.sort((a, b) => statusRank(a) - statusRank(b) || b.createdAt.localeCompare(a.createdAt));
    // children nest under a visible parent: forty PR reviewers are one row that opens
    const ids = new Set(visible.map((t) => t.id));
    const kids = new Map<string, TaskSummary[]>();
    for (const t of visible) {
      if (!t.parent || !ids.has(t.parent)) continue;
      if (!kids.has(t.parent)) kids.set(t.parent, []);
      kids.get(t.parent)!.push(t);
    }
    const top = visible.filter((t) => !(t.parent && ids.has(t.parent)));
    // one section per project, where the operator put it; which of its repos a
    // task touches is on the task's own row
    const byProject = new Map<string, { label: string; title: string; members: TaskSummary[] }>();
    for (const t of top) {
      const p = projectOf(t.repo, t.repos);
      if (!byProject.has(p.id)) byProject.set(p.id, { label: p.label, title: p.title, members: [] });
      byProject.get(p.id)!.members.push(t);
    }
    // Its place never depends on what its tasks are doing. A project nobody has
    // placed goes by when it first appeared, counted over every task there is.
    const began = new Map<string, string>();
    for (const t of list) {
      const { id } = projectOf(t.repo, t.repos);
      const at = began.get(id);
      if (!at || t.createdAt < at) began.set(id, t.createdAt);
    }
    const place = new Map(order.map((id, i) => [id, i]));
    const groups = [...byProject.entries()]
      .map(([id, g]) => ({ id, ...g, attention: g.members.some(needsAttention) }))
      .sort((a, b) =>
        (place.get(a.id) ?? -1) - (place.get(b.id) ?? -1) ||
        (began.get(b.id) ?? "").localeCompare(began.get(a.id) ?? "")
      );
    return { groups, kids, empty: !visible.length };
  }, [tasks, filter, query, order]);

  /** a filter hides projects; the ones it hid keep their places around the ones that moved */
  const arrange = (ids: string[]) => {
    const moved = new Set(ids);
    const rest = order.filter((id) => !moved.has(id));
    const next = [...ids];
    for (const id of rest) {
      const before = order.slice(0, order.indexOf(id)).findLast((x) => next.includes(x));
      next.splice(before ? next.indexOf(before) + 1 : 0, 0, id);
    }
    onArrange(next);
  };
  const nudge = (id: string, by: number) => {
    const ids = groups.map((g) => g.id);
    const at = ids.indexOf(id), to = at + by;
    if (to < 0 || to >= ids.length) return;
    [ids[at], ids[to]] = [ids[to], ids[at]];
    arrange(ids);
  };

  const flip = (id: string) => (s: Set<string>) => {
    const next = new Set(s);
    if (!next.delete(id)) next.add(id);
    return next;
  };
  const toggle = (id: string) => setExpanded(flip(id));

  const row = (task: TaskSummary): React.ReactNode => {
    const notice = task.attention && task.waitingOn !== "blocked"
      ? `${task.attention.from} says: ${task.attention.latest}`
      : null;
    // the status leads the line in its own colour, since repo sections no longer say it;
    // a narrow row swaps the word for its icon and keeps the detail
    const { word, detail, Icon } = statusParts(task);
    const scope = reposShort(task.repo, task.repos);
    const scopeTitle = (task.repos?.length ? task.repos : task.repo ? [task.repo] : []).join("\n");
    const rest = [notice, task.costUsd ? formatMoney(task.costUsd) : null].filter(Boolean).join(" · ");
    const brood = kids.get(task.id) ?? [];
    const open = expanded.has(task.id);
    // once a task stops, what it still holds is a cleanup list rather than a status
    const stale = ["succeeded", "failed", "stopped"].includes(task.status);
    const tone = taskTone(task);
    const n = Math.min(task.totalNodes, 8);
    const toned = cn(toneText[tone], needsYou(task) && "text-st-you");
    // one segment per node up to 8; past that the fill is scaled, and floored so
    // the bar only reads full once every node is done
    const done = task.totalNodes <= n
      ? Math.min(task.completedNodes, n)
      : Math.min(n, Math.floor((task.completedNodes / task.totalNodes) * n));
    return (
      <div key={task.id}>
        <div
          className={cn(
            "group/row relative flex items-stretch rounded-md transition-colors hover:bg-muted/70",
            task.id === selected && "bg-muted",
          )}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu(task.id);
          }}
        >
          <button
            type="button"
            className="@container/row flex min-w-0 flex-1 flex-col gap-1 px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50 rounded-md"
            onClick={() => onSelect(task.id)}
          >
            <span className="flex items-center gap-2">
              <StatusDot tone={tone} pulse={tone === "run"} />
              <span className="flex min-w-0 flex-1 items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-sm font-medium leading-5">
                  {task.title ?? task.task}
                </span>
                <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                  {relativeTime(task.updatedAt)}
                </span>
              </span>
            </span>
            {/* baseline, so the mono count, the status text and the chips share one line of type */}
            <span className="flex items-baseline gap-2 pl-4">
              <span
                className="hidden shrink-0 font-mono text-xs text-muted-foreground tabular-nums @max-[25rem]/row:inline"
                title={`${task.completedNodes} of ${task.totalNodes} nodes done`}
              >
                {task.completedNodes}/{task.totalNodes}
              </span>
              <span
                className="flex shrink-0 gap-0.5 self-center @max-[25rem]/row:hidden"
                aria-hidden
                title={`${task.completedNodes} of ${task.totalNodes} nodes done`}
              >
                {Array.from({ length: n }, (_, i) => (
                  <span
                    key={i}
                    className={cn(
                      "h-1 w-2 rounded-full",
                      i < done ? "bg-foreground/45" : i === done && tone !== "idle" && tone !== "ok"
                        ? toneBg[tone]
                        : "bg-border",
                    )}
                  />
                ))}
              </span>
              <span className="min-w-4 flex-1 truncate text-sm text-muted-foreground">
                <Icon
                  aria-label={word}
                  className={cn("mr-1 hidden size-3.5 align-[-0.15em] @max-[25rem]/row:inline", toned)}
                />
                <span className={cn("font-medium", toned)}>
                  <span className="@max-[25rem]/row:hidden">{word}{detail && " · "}</span>
                  {detail}
                </span>
                {rest && (detail
                  ? ` · ${rest}`
                  : <><span className="@max-[25rem]/row:hidden"> · </span>{rest}</>)}
              </span>
              {(task.prs ?? (task.pr ? [task.pr] : [])).filter(isHttp).map((pr, _, all) => (
                <span
                  key={pr}
                  role="link"
                  // too small for a finger, which means the row it is on
                  className="min-w-7 truncate rounded bg-st-brand-soft px-1 font-mono text-[11px] leading-4 text-st-brand hover:underline pointer-coarse:pointer-events-none"
                  title={pr}
                  onClick={(e) => {
                    e.stopPropagation();
                    window.open(pr, "_blank", "noopener");
                  }}
                >
                  {prShort(pr, all)}
                </span>
              ))}
              {scope && (
                <span
                  title={scopeTitle}
                  className="max-w-[40%] shrink truncate font-mono text-[11px] leading-4 text-muted-foreground @max-[25rem]/row:hidden"
                >
                  {scope}
                </span>
              )}
              {task.container && (
                <Chip stale={stale} title={stale ? "Container still up — free it from the task menu" : "Running in its own container"}>
                  ctr
                </Chip>
              )}
              {task.workspace && (
                <Chip stale={stale} title={stale ? "Workspace still on disk — free it from the task menu" : "Has checkouts on disk"}>
                  ws
                </Chip>
              )}
            </span>
          </button>
          {brood.length > 0 && (
            <button
              type="button"
              aria-expanded={open}
              title={`${open ? "Hide" : "Show"} ${brood.length} spawned task${brood.length === 1 ? "" : "s"}`}
              onClick={() => toggle(task.id)}
              className="flex shrink-0 items-center gap-0.5 self-center rounded px-1.5 py-1 font-mono text-xs text-muted-foreground hover:bg-background hover:text-foreground"
            >
              <ChevronRight className={cn("size-3 transition-transform", open && "rotate-90")} />
              {brood.length}
            </button>
          )}
          <DropdownMenu open={menu === task.id} onOpenChange={(o) => setMenu(o ? task.id : null)}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`Options for ${task.title ?? task.id}`}
                // over the row's corner rather than beside it: with a mouse it is only there on hover
                className="absolute top-1.5 right-1.5 bg-muted text-muted-foreground opacity-0 shadow-xs group-hover/row:opacity-100 hover:bg-background focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:static pointer-coarse:mr-1 pointer-coarse:self-center pointer-coarse:bg-transparent pointer-coarse:opacity-100 pointer-coarse:shadow-none"
              >
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <TaskMenu task={task} run onAction={(action) => onAction(action, task.id)} />
          </DropdownMenu>
        </div>
        {open && brood.length > 0 && (
          <div className="ml-3.5 border-l pl-1.5">{brood.map((child) => row(child))}</div>
        )}
      </div>
    );
  };

  return (
    <div className="flex h-full min-w-0 flex-col bg-sidebar">
      <div className="flex min-h-12 shrink-0 items-center gap-2 px-3 max-md:pt-[env(safe-area-inset-top)]">
        <Workflow className="size-4" />
        <span className="text-sm font-semibold tracking-tight">agentflow</span>
        <Tooltip>
          <TooltipTrigger asChild>
            <span className={cn("size-1.5 rounded-full", live ? "bg-st-ok" : "bg-st-fail")} />
          </TooltipTrigger>
          <TooltipContent>{live ? "Connected; updates stream live" : "Disconnected from the daemon"}</TooltipContent>
        </Tooltip>
        <span className="flex-1" />
        <Button variant="ghost" size="icon-sm" onClick={onRefresh} aria-label="Refresh tasks">
          <RefreshCw />
        </Button>
        {!phone && (
          <Button variant="ghost" size="icon-sm" onClick={onHide} aria-label="Hide the task list">
            <PanelLeftClose />
          </Button>
        )}
      </div>
      <div className="flex shrink-0 flex-col gap-2 px-3 pb-2">
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search tasks"
              aria-label="Search tasks"
              className="h-8 pr-8 pl-7 text-sm"
            />
            <Kbd className="absolute top-1/2 right-1.5 -translate-y-1/2 pointer-coarse:hidden">/</Kbd>
          </div>
          <Button size="sm" className="h-8" onClick={onNew} title="New task (Ctrl+Enter)">
            <Plus />New
          </Button>
        </div>
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={filter}
          onValueChange={(v) => v && setFilter(v as Filter)}
          className="w-full"
        >
          <ToggleGroupItem value="all" className="flex-1 px-1 text-[13px]">All</ToggleGroupItem>
          <ToggleGroupItem value="active" className="flex-1 px-1 text-[13px]">Active</ToggleGroupItem>
          <ToggleGroupItem value="attention" className="flex-1 px-1 text-[13px]">Attention</ToggleGroupItem>
          <ToggleGroupItem value="archived" className="flex-1 px-1 text-[13px]">Archived</ToggleGroupItem>
        </ToggleGroup>
      </div>
      <div className="relative min-h-0 flex-1">
      {grab && (
        <ArrangeProjects
          projects={groups}
          grab={grab}
          onDone={(ids) => {
            setGrab(null);
            if (ids.some((id, i) => id !== groups[i]?.id)) arrange(ids);
          }}
        />
      )}
      <ScrollArea className="h-full">
        <div className="flex flex-col gap-3 px-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {tasks && empty && (
            <p className="px-3 py-8 text-center text-sm text-muted-foreground">
              {filter === "archived" && !query
                ? "Nothing archived. Finished tasks can be put away from their menu."
                : tasks.length
                ? "No tasks match this view."
                : "No tasks yet. Start one when you're ready."}
            </p>
          )}
          {groups.map((g) => {
            // a search should never be hidden behind a fold
            const open = query !== "" || !collapsed.has(g.id);
            return (
              <section key={g.id} className="flex flex-col gap-0.5">
                <div className="group/project flex items-center">
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setCollapsed(flip(g.id))}
                  title={g.title}
                  className="group/head flex min-w-0 items-center gap-1 rounded-md px-2.5 py-1 text-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <span className="truncate">{g.label}</span>
                  <ChevronDown className={cn("size-3.5 shrink-0 transition-transform", !open && "-rotate-90")} />
                  {!open && (
                    <span className="ml-1 font-mono text-xs tabular-nums">{g.members.length}</span>
                  )}
                  {!open && g.attention && (
                    <span className="ml-1 size-1.5 shrink-0 rounded-full bg-st-you" title="Something in here needs you" />
                  )}
                </button>
                <span className="flex-1" />
                {filter !== "archived" && <ProjectMenu members={g.members} onArchive={onArchive} />}
                {groups.length > 1 && (
                  <button
                    type="button"
                    aria-label={`Move ${g.label}: drag, or use the arrow keys`}
                    title="Drag to rearrange"
                    className="mr-1 flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground opacity-0 outline-none group-hover/project:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:opacity-100"
                    onPointerDown={(e) => {
                      if (e.button) return;
                      e.preventDefault();
                      // a finger's moves otherwise go on being sent to this button alone
                      e.currentTarget.releasePointerCapture?.(e.pointerId);
                      setGrab({ id: g.id, y: e.clientY });
                    }}
                    onKeyDown={(e) => {
                      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                      e.preventDefault();
                      nudge(g.id, e.key === "ArrowUp" ? -1 : 1);
                    }}
                  >
                    <GripVertical className="size-4" />
                  </button>
                )}
                </div>
                {open && g.members.map((t) => row(t))}
              </section>
            );
          })}
        </div>
      </ScrollArea>
      </div>
    </div>
  );
}

/** putting a project's finished tasks away together, which is most of what archiving is for */
function ProjectMenu({ members, onArchive }: { members: TaskSummary[]; onArchive: (ids: string[]) => void }) {
  const over = members.filter((t) => !LIVE.includes(t.status) && !needsAttention(t));
  if (!over.length) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Project options"
          className="text-muted-foreground opacity-0 group-hover/project:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuItem onSelect={() => onArchive(over.map((t) => t.id))}>
          Archive {over.length} finished task{over.length === 1 ? "" : "s"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Chip({ stale, title, children }: { stale: boolean; title: string; children: React.ReactNode }) {
  return (
    <span
      title={title}
      className={cn(
        "shrink-0 rounded px-1 font-mono text-[11px] leading-4",
        // a narrow row keeps only the chips that ask for a cleanup
        stale ? "bg-st-you-soft text-st-you" : "bg-muted text-muted-foreground @max-[25rem]/row:hidden",
      )}
    >
      {children}
    </span>
  );
}

/** a task's status as a word, its detail, and the icon that stands in for the word when narrow */
function statusParts(task: TaskSummary): { word: string; detail: string; Icon: LucideIcon } {
  if (task.status === "waiting") {
    if (task.waitingOn === "human") return { word: "needs your answer", detail: "", Icon: MessageCircleQuestion };
    if (task.waitingOn === "blocked") {
      return { word: "blocked", detail: task.attention?.latest ?? task.ask ?? "asked you for help", Icon: Hand };
    }
    if (task.waitingOn === "budget") return { word: "cost ceiling reached", detail: "", Icon: CircleDollarSign };
    if (task.waitingOn === "usage") {
      return {
        word: "usage limit",
        detail: task.waitUntil ? `runs again ${inTime(task.waitUntil)}` : "",
        Icon: Clock,
      };
    }
    if (task.waitingOn === "disk") return { word: "host disk low", detail: "free disk to continue", Icon: HardDrive };
    return {
      word: "parked",
      detail: task.waitUntil ? `next ${inTime(task.waitUntil)}` : `on ${task.waitingOn}`,
      Icon: Clock,
    };
  }
  if (task.status === "running" || task.status === "starting") {
    return { word: task.status, detail: task.activeNode ?? "", Icon: task.status === "running" ? Play : LoaderCircle };
  }
  if (task.status === "succeeded") return { word: "done", detail: "", Icon: Check };
  if (task.status === "failed") return { word: "failed", detail: "", Icon: CircleX };
  if (task.status === "stopped") return { word: "stopped", detail: "", Icon: CircleStop };
  return { word: task.status, detail: "", Icon: Circle };
}
