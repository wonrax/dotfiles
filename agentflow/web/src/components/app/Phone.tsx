import { lazy, Suspense, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  FileText,
  Info,
  LayoutList,
  type LucideIcon,
  MessageSquareText,
  MoreHorizontal,
  Radio,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { TaskStream } from "@/hooks/useTask";
import type { Route, Tab } from "@/hooks/useRoute";
import { useNow } from "@/hooks/useNow";
import { formatMoney } from "@/lib/format";
import { nodeKind, nodeState, nodeStateTone, runsByNode } from "@/lib/status";
import type { TaskRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { StatusDot } from "./StatusDot";
import { MainAction, menuTask, StatusLine } from "./TaskHeader";
import { type TaskAction, TaskMenu } from "./TaskMenu";
import { TaskOverview } from "./TaskOverview";

const WorkflowGraph = lazy(() => import("@/components/graph/WorkflowGraph").then((m) => ({ default: m.WorkflowGraph })));
const Inspector = lazy(() => import("@/components/inspector/Inspector").then((m) => ({ default: m.Inspector })));

const TABS: [Tab, string, LucideIcon][] = [
  ["overview", "Overview", LayoutList],
  ["node", "Node", MessageSquareText],
  ["events", "Events", Radio],
  ["artifacts", "Artifacts", FileText],
  ["details", "Details", Info],
];

const Loading = () => <p className="p-6 text-center text-sm text-muted-foreground">Loading…</p>;

interface Props {
  stream: TaskStream;
  route: Route;
  go: (to: Partial<Route>, push?: boolean) => void;
  selNode: string | null;
  onAction: (action: TaskAction) => void;
}

/** One task filling a phone: a header, one view at a time, and the views along the bottom edge. */
export function PhoneTask({ stream, route, go, selNode, onAction }: Props) {
  const { task, error, live } = stream;
  const { tab } = route;
  /** a node opened from the list is a step back can undo; a tab is a sideways move */
  const openNode = (id: string) => go({ tab: "node", node: id }, true);
  return (
    <div className="flex h-full min-w-0 flex-col">
      <header className="flex shrink-0 items-center gap-1 border-b bg-background pt-[env(safe-area-inset-top)] pr-[max(0.5rem,env(safe-area-inset-right))] pl-[max(0.25rem,env(safe-area-inset-left))]">
        <Button variant="ghost" size="icon-sm" aria-label="All tasks" onClick={() => go({ task: null, tab: "overview", node: null }, true)}>
          <ChevronLeft className="size-5" />
        </Button>
        <div className="flex min-w-0 flex-1 flex-col gap-1 py-2">
          <h1 className="truncate text-[15px] leading-5 font-semibold">
            {task ? task.request.title ?? task.request.task : error ? "Task not found" : "Loading…"}
          </h1>
          {task && <StatusLine task={task} live={live} className="self-start px-1.5 text-[13px]" />}
        </div>
        {task && (
          <>
            <MainAction task={task} onAction={onAction} iconOnly />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label="Task options"><MoreHorizontal /></Button>
              </DropdownMenuTrigger>
              <TaskMenu task={menuTask(task)} onAction={onAction} />
            </DropdownMenu>
          </>
        )}
      </header>
      <div className="min-h-0 flex-1">
        {!task
          ? <p className="p-6 text-center text-sm text-muted-foreground">{error ?? "Loading…"}</p>
          : tab === "overview"
          ? <Overview task={task} stream={stream} onNode={openNode} selNode={selNode} />
          : (
            <Suspense fallback={<Loading />}>
              <Inspector
                phone
                stream={stream}
                selNode={selNode}
                mode={tab}
                onMode={(mode) => go({ tab: mode })}
                onSelectNode={(node) => go({ tab: "node", node })}
              />
            </Suspense>
          )}
      </div>
      {task && (
        <nav className="af-phone-nav flex shrink-0 border-t bg-background pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]">
          {TABS.map(([id, label, Icon]) => {
            const count = id === "artifacts" ? stream.artifacts?.files.length : undefined;
            return (
              <button
                key={id}
                type="button"
                aria-current={tab === id ? "page" : undefined}
                onClick={() => go({ tab: id })}
                className={cn(
                  "flex h-13 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium text-muted-foreground transition-colors active:bg-muted",
                  tab === id && "text-foreground",
                )}
              >
                <span className="relative">
                  <Icon className="size-5" strokeWidth={tab === id ? 2.25 : 1.75} />
                  {count
                    ? (
                      <span className="absolute -top-1.5 left-3.5 min-w-4 rounded-full bg-st-brand px-1 text-center font-mono text-[10px] leading-4 font-semibold text-white dark:text-background">
                        {count > 99 ? "99+" : count}
                      </span>
                    )
                    : null}
                </span>
                {label}
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
}

function Overview(
  { task, stream, onNode, selNode }: {
    task: TaskRecord;
    stream: TaskStream;
    onNode: (id: string) => void;
    selNode: string | null;
  },
) {
  const [view, setView] = useState<"summary" | "graph">("summary");
  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 px-3 pt-3 pb-2">
        <ToggleGroup type="single" variant="outline" value={view} onValueChange={(v) => v && setView(v as typeof view)} className="w-full">
          <ToggleGroupItem value="summary" className="flex-1 text-sm">Summary</ToggleGroupItem>
          <ToggleGroupItem value="graph" className="flex-1 text-sm">Graph</ToggleGroupItem>
        </ToggleGroup>
      </div>
      {view === "graph"
        // a pane of its own: inside a page that scrolls, a finger on it could mean either
        ? (
          <div className="relative min-h-0 flex-1 border-t">
            <Suspense fallback={<Loading />}>
              <WorkflowGraph task={task} selected={selNode} onSelect={onNode} className="absolute inset-0" />
            </Suspense>
          </div>
        )
        : (
          <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-3 pt-1 pb-6">
            <TaskOverview task={task} events={stream.events} />
            <NodeList task={task} onNode={onNode} />
          </div>
        )}
    </div>
  );
}

/** the graph's nodes as rows: what each is doing, and the way into it */
function NodeList({ task, onNode }: { task: TaskRecord; onNode: (id: string) => void }) {
  useNow();
  const runs = runsByNode(task);
  return (
    <section className="flex flex-col gap-1.5">
      <h2 className="text-sm font-medium">Nodes</h2>
      <ul className="divide-y overflow-hidden rounded-xl border bg-card">
        {task.workflow.nodes.map((node) => {
          const mine = task.runs.filter((r) => r.node === node.id);
          const state = nodeState(task, node.id, runs);
          const cost = mine.reduce((sum, r) => sum + (r.llm?.costUsd ?? 0), 0);
          return (
            <li key={node.id}>
              <button
                type="button"
                onClick={() => onNode(node.id)}
                className="flex min-h-14 w-full items-center gap-3 px-3 py-2 text-left active:bg-muted"
              >
                <StatusDot tone={nodeStateTone(task, state)} pulse={state === "running"} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm font-medium">{node.label ?? node.id}</span>
                  <span className="truncate text-xs text-muted-foreground">{nodeKind(node)}</span>
                </span>
                <span className="flex shrink-0 flex-col items-end font-mono text-xs text-muted-foreground tabular-nums">
                  <span>{mine.length ? mine.at(-1)!.status : "not yet"}{mine.length > 1 ? ` ×${mine.length}` : ""}</span>
                  {cost > 0 && <span>{formatMoney(cost)}</span>}
                </span>
                <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
