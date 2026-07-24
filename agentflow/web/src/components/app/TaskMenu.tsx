import { DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import type { TaskStatus } from "@/lib/types";

export type TaskAction =
  | "stop" | "resume" | "poke" | "copy" | "edittask" | "editworkflow" | "editchildren" | "budget"
  | "ctr" | "ws" | "both" | "archive" | "unarchive" | "remove";

/** what the menu needs to know of a task; a board row and a full record both have it */
export interface MenuTask {
  status: TaskStatus;
  archivedAt?: string;
  container?: string | boolean;
  workspace?: string | boolean;
  /** why it is parked, when it is */
  waitingOn?: string;
}

const LIVE = ["running", "starting", "waiting"];

/** everything that can be done to a task, the same from its header and from its row in the list */
export function TaskMenu(
  { task, onAction, run = false }: {
    task: MenuTask;
    onAction: (action: TaskAction) => void;
    /** with stop, resume and run now, where no button beside the menu has them */
    run?: boolean;
  },
) {
  const live = LIVE.includes(task.status);
  const item = (action: TaskAction, label: string) => (
    <DropdownMenuItem onSelect={() => onAction(action)}>{label}</DropdownMenuItem>
  );
  const asks = task.waitingOn === "human" || task.waitingOn === "blocked";
  return (
    <DropdownMenuContent align="end" className="w-60">
      {run && (
        <>
          {task.status === "waiting" && !asks && item("poke", "Run now")}
          {live && item("stop", "Stop")}
          {["stopped", "failed"].includes(task.status) && item("resume", "Resume")}
          {task.status !== "succeeded" && <DropdownMenuSeparator />}
        </>
      )}
      {item("copy", "Copy task prompt")}
      {item("edittask", "Edit task text…")}
      {item("editworkflow", "Edit workflow graph…")}
      {item("editchildren", "Child workflows…")}
      {item("budget", "Cost ceiling…")}
      {(task.container || task.workspace) && <DropdownMenuSeparator />}
      {task.container && item("ctr", "Clean container")}
      {task.workspace && item("ws", "Clean workspace")}
      {task.container && task.workspace && item("both", "Clean container + workspace")}
      <DropdownMenuSeparator />
      {task.archivedAt
        ? item("unarchive", "Unarchive")
        : (
          <DropdownMenuItem disabled={live} onSelect={() => onAction("archive")}>
            Archive
            {live && <span className="ml-auto text-xs text-muted-foreground">stop it first</span>}
          </DropdownMenuItem>
        )}
      <DropdownMenuItem variant="destructive" onSelect={() => onAction("remove")}>Delete task…</DropdownMenuItem>
    </DropdownMenuContent>
  );
}
