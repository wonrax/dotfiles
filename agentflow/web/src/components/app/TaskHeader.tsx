import { MoreHorizontal, PanelLeftOpen, PanelRight, Play, Square } from "lucide-react";
import { useNow } from "@/hooks/useNow";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { formatDuration, inTime, repoName } from "@/lib/format";
import { needsYou, taskTone, toneSoft } from "@/lib/status";
import type { TaskRecord } from "@/lib/types";
import { StatusDot } from "./StatusDot";
import { type MenuTask, type TaskAction, TaskMenu } from "./TaskMenu";

/** one line saying what the task is doing right now, in words */
export function nowLine(task: TaskRecord) {
  const live = [...(task.runs ?? [])].reverse().find((run) => run.status === "running");
  if (live) {
    const took = live.startedAt ? formatDuration(Date.now() - new Date(live.startedAt).getTime()) : "";
    return `${live.node} is running · visit ${live.visit}${took ? ` · ${took} so far` : ""}`;
  }
  if (task.status === "waiting" && task.wait) {
    const w = task.wait;
    if (w.reason === "human") return `Waiting for your answer at ${w.node}`;
    if (w.reason === "blocked") return `${w.node} is blocked and asked you for help`;
    if (w.reason === "budget") return `Parked at ${w.node}: a cost ceiling was reached`;
    if (w.reason === "slot") return `Waiting for a free slot before ${w.node}`;
    if (w.reason === "usage") {
      return `Parked at ${w.node}: the usage limit was hit${w.until ? ` · runs again ${inTime(w.until)}` : ""}`;
    }
    if (w.reason === "disk") return `Parked at ${w.node}: the host is low on disk`;
    return `Parked at ${w.node} ${w.until ? `· runs again ${inTime(w.until)}` : "until something happens"}`;
  }
  if (task.status === "failed") return task.error ? task.error.split("\n")[0] : "Failed";
  if (task.status === "stopped") {
    return `Stopped${task.stoppedBy ? ` by ${task.stoppedBy}` : ""}${
      task.checkpoint ? ` · resumes at ${task.checkpoint.node}` : ""
    }`;
  }
  if (task.status === "succeeded") return `Finished after ${(task.runs ?? []).length} visits`;
  return "Starting";
}

export const menuTask = (task: TaskRecord): MenuTask => ({
  status: task.status,
  archivedAt: task.archivedAt,
  container: task.container,
  workspace: task.workspace ?? task.cwd,
  waitingOn: task.wait?.reason,
});

/** the one thing most worth doing to a task as it stands, or nothing when it wants an answer */
export function MainAction(
  { task, onAction, iconOnly }: { task: TaskRecord; onAction: (action: TaskAction) => void; iconOnly?: boolean },
) {
  const asks = task.wait?.reason === "human" || task.wait?.reason === "blocked";
  const [action, label, Icon] = ["running", "starting"].includes(task.status)
    ? ["stop", "Stop", Square] as const
    : task.status === "waiting" && task.wait
    ? asks ? [] : ["poke", "Run now", Play] as const
    : task.checkpoint
    ? ["resume", "Resume", Play] as const
    : [];
  if (!action) return null;
  return iconOnly
    ? <Button variant="ghost" size="icon-sm" onClick={() => onAction(action)} aria-label={label}><Icon /></Button>
    : <Button variant="outline" size="sm" onClick={() => onAction(action)}><Icon />{label}</Button>;
}

/** the status and what it means in one tinted line */
export function StatusLine({ task, live, className }: { task: TaskRecord; live: boolean; className?: string }) {
  useNow();
  const tone = taskTone({ status: task.status, waitingOn: task.wait?.reason });
  return (
    <p
      className={cn("flex min-w-0 max-w-full items-center gap-2 rounded-md px-2 py-0.5 text-sm font-medium", toneSoft[tone], className)}
      title={task.status === "waiting" ? `waiting · ${task.wait?.reason ?? ""}` : task.status}
    >
      <StatusDot tone={tone} pulse={["running", "starting"].includes(task.status)} />
      <span className="truncate">{live ? nowLine(task) : "Reconnecting…"}</span>
      {task.archivedAt && <span className="shrink-0 font-normal opacity-80">· archived</span>}
    </p>
  );
}

interface Props {
  task: TaskRecord | null;
  /** the task's stream is up, so what is shown is current */
  live: boolean;
  /** why there is no task */
  error?: string;
  sideHidden: boolean;
  onShowSide: () => void;
  onToggleRail: () => void;
  onAction: (action: TaskAction) => void;
}

export function TaskHeader({ task, live, error, sideHidden, onShowSide, onToggleRail, onAction }: Props) {
  const showSide = sideHidden && (
    <Button variant="ghost" size="icon-xs" onClick={onShowSide} aria-label="Show the task list">
      <PanelLeftOpen />
    </Button>
  );
  if (!task) {
    return (
      <header className="flex h-16 shrink-0 items-center gap-2 border-b px-4">
        {showSide}
        <h1 className="text-base font-semibold">{error ? "Task not found" : "Pick a task"}</h1>
      </header>
    );
  }
  const repos = task.repos?.length
    ? task.repos.map((r) => r.name)
    : task.request.repo
    ? [repoName(task.request.repo)]
    : [];
  const title = task.request.title ?? task.request.task;
  return (
    <header className="flex shrink-0 items-start gap-3 border-b px-4 py-2.5">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {/* one line: repo and id both give way, each down to a few characters and an ellipsis */}
        <div className="flex min-w-0 items-center gap-1.5 text-sm whitespace-nowrap text-muted-foreground">
          {showSide}
          <span className="shrink-0">Tasks</span>
          <span className="shrink-0">/</span>
          <span className="min-w-12 truncate" title={repos.join(" + ")}>
            {repos.length ? repos.join(" + ") : "scratch"}
          </span>
          <span className="shrink-0">/</span>
          <span className="min-w-12 truncate font-mono" title={task.id}>{task.id}</span>
        </div>
        <h1 className="truncate text-base leading-6 font-semibold" title={title}>{title}</h1>
        <StatusLine task={task} live={live} className="mt-1 self-start" />
      </div>
      <div className="flex shrink-0 items-center gap-1.5 pt-1">
        <MainAction task={task} onAction={onAction} />
        <Button variant="ghost" size="icon-sm" onClick={onToggleRail} aria-label="Show or hide the side panel">
          <PanelRight />
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Task options">
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <TaskMenu task={menuTask(task)} onAction={onAction} />
        </DropdownMenu>
      </div>
    </header>
  );
}

export { needsYou };
