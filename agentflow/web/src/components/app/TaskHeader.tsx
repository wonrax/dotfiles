import { MoreHorizontal, PanelLeftOpen, PanelRight, Play, Square } from "lucide-react";
import { useNow } from "@/hooks/useNow";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { formatDuration, inTime, repoName } from "@/lib/format";
import { needsYou, taskTone, toneSoft } from "@/lib/status";
import type { TaskRecord } from "@/lib/types";
import { StatusDot } from "./StatusDot";

export type TaskAction =
  | "stop" | "resume" | "poke" | "copy" | "edittask" | "editworkflow" | "editchildren" | "budget"
  | "ctr" | "ws" | "both" | "remove";

/** one line saying what the task is doing right now, in words */
function nowLine(task: TaskRecord) {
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

interface Props {
  task: TaskRecord | null;
  sideHidden: boolean;
  onShowSide: () => void;
  onToggleRail: () => void;
  onAction: (action: TaskAction) => void;
}

export function TaskHeader({ task, sideHidden, onShowSide, onToggleRail, onAction }: Props) {
  useNow();
  const showSide = sideHidden && (
    <Button variant="ghost" size="icon-xs" onClick={onShowSide} aria-label="Show the task list">
      <PanelLeftOpen />
    </Button>
  );
  if (!task) {
    return (
      <header className="flex h-16 shrink-0 items-center gap-2 border-b px-4">
        {showSide}
        <h1 className="text-base font-semibold">Pick a task</h1>
      </header>
    );
  }
  const running = ["running", "starting"].includes(task.status);
  const parked = task.status === "waiting" && task.wait;
  const answer = parked && (task.wait!.reason === "human" || task.wait!.reason === "blocked");
  const tone = taskTone({ status: task.status, waitingOn: task.wait?.reason });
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
        {/* the status and what it means in one tinted line; the line says the status itself */}
        <p
          className={cn(
            "mt-1 inline-flex max-w-full items-center gap-2 self-start rounded-md px-2 py-0.5 text-sm font-medium",
            toneSoft[tone],
          )}
          title={task.status === "waiting" ? `waiting · ${task.wait?.reason ?? ""}` : task.status}
        >
          <StatusDot tone={tone} pulse={running} />
          <span className="truncate">{nowLine(task)}</span>
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 pt-1">
        {running
          ? (
            <Button variant="outline" size="sm" onClick={() => onAction("stop")}>
              <Square />Stop
            </Button>
          )
          : answer
          ? null
          : parked
          ? (
            <Button variant="outline" size="sm" onClick={() => onAction("poke")}>
              <Play />Run now
            </Button>
          )
          : task.checkpoint
          ? (
            <Button variant="outline" size="sm" onClick={() => onAction("resume")}>
              <Play />Resume
            </Button>
          )
          : null}
        <Button variant="ghost" size="icon-sm" onClick={onToggleRail} aria-label="Show or hide the side panel">
          <PanelRight />
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Task options">
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem onSelect={() => onAction("copy")}>Copy task prompt</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onAction("edittask")}>Edit task text…</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onAction("editworkflow")}>Edit workflow graph…</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onAction("editchildren")}>Child workflows…</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onAction("budget")}>Cost ceiling…</DropdownMenuItem>
            {(task.container || task.workspace || task.cwd) && <DropdownMenuSeparator />}
            {task.container && <DropdownMenuItem onSelect={() => onAction("ctr")}>Clean container</DropdownMenuItem>}
            {(task.workspace || task.cwd) && (
              <DropdownMenuItem onSelect={() => onAction("ws")}>Clean workspace</DropdownMenuItem>
            )}
            {task.container && (task.workspace || task.cwd) && (
              <DropdownMenuItem onSelect={() => onAction("both")}>Clean container + workspace</DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => onAction("remove")}>Delete task…</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}

export { needsYou };
