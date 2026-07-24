import { useCallback, useEffect, useRef, useState } from "react";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { TaskList } from "@/components/app/TaskList";
import { TaskHeader, type TaskAction } from "@/components/app/TaskHeader";
import { TaskOverview } from "@/components/app/TaskOverview";
import { EditDialog, type EditSpec } from "@/components/dialogs/EditDialog";
import { SpawnDialog } from "@/components/dialogs/SpawnDialog";
import { Inspector, type RailMode } from "@/components/inspector/Inspector";
import { toast } from "sonner";
import { postJson, requestJson, taskPath } from "@/lib/api";
import type { TaskRecord } from "@/lib/types";
import { WorkflowGraph } from "@/components/graph/WorkflowGraph";
import { useBoard } from "@/hooks/useBoard";
import { useTask } from "@/hooks/useTask";
import { needsYou } from "@/lib/status";

const stored = (key: string) => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};

export default function App() {
  const { tasks, live, reload } = useBoard();
  const [selected, setSelected] = useState<string | null>(() => decodeURIComponent(location.hash.slice(1)) || null);
  const stream = useTask(selected);
  const searchRef = useRef<HTMLInputElement>(null);
  const [sideOff, setSideOff] = useState(() => stored("af.sideOff"));
  const [railOff, setRailOff] = useState(() => stored("af.railOff"));

  const select = useCallback((id: string) => {
    setSelected(id);
    history.replaceState(null, "", `#${encodeURIComponent(id)}`);
  }, []);

  // land on the first task when the address names none
  useEffect(() => {
    if (!selected && tasks?.length) select(tasks[0].id);
  }, [tasks, selected, select]);

  // the tab title and favicon carry the count of tasks that need a person
  useEffect(() => {
    const count = (tasks ?? []).filter(needsYou).length;
    document.title = count ? `(${count}) Agentflow` : "Agentflow";
    const link = document.getElementById("favicon") as HTMLLinkElement | null;
    if (link) {
      link.href = `data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="11" fill="${
        count ? "%23c23c32" : "%236b6f8a"
      }"/></svg>`;
    }
  }, [tasks]);

  useEffect(() => {
    const onHash = () => {
      const id = decodeURIComponent(location.hash.slice(1));
      if (id) setSelected(id);
    };
    const onKey = (e: KeyboardEvent) => {
      const typing = ["INPUT", "TEXTAREA", "SELECT"].includes((document.activeElement as HTMLElement)?.tagName);
      if ((e.key === "/" && !typing) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k")) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    addEventListener("hashchange", onHash);
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("hashchange", onHash);
      removeEventListener("keydown", onKey);
    };
  }, []);

  const setSide = (off: boolean) => {
    setSideOff(off);
    try {
      localStorage.setItem("af.sideOff", off ? "1" : "");
    } catch { /* private mode */ }
  };
  const toggleRail = () => {
    setRailOff((off) => {
      try {
        localStorage.setItem("af.railOff", off ? "" : "1");
      } catch { /* private mode */ }
      return !off;
    });
  };

  const task = stream.task;
  const [selNode, setSelNode] = useState<string | null>(null);
  const [railMode, setRailMode] = useState<RailMode>("node");
  const [spawnOpen, setSpawnOpen] = useState(false);
  const [edit, setEdit] = useState<EditSpec | null>(null);

  // a new task starts on its running node, or where it is parked, or its start
  useEffect(() => setSelNode(null), [selected]);
  useEffect(() => {
    if (!task || selNode) return;
    const running = [...task.runs].reverse().find((r) => r.status === "running")?.node;
    setSelNode(running ?? task.wait?.node ?? task.workflow.start ?? task.workflow.nodes[0]?.id ?? null);
  }, [task, selNode]);

  const pickNode = useCallback((id: string) => {
    setSelNode(id);
    setRailMode("node");
    setRailOff(false);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !spawnOpen) setSpawnOpen(true);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [spawnOpen]);

  const applied = (record: TaskRecord, message: string) => {
    if (record?.id === task?.id) stream.setTask(record);
    toast.success(message);
  };
  const parseJson = (text: string) => {
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error(`not valid JSON: ${(e as Error).message}`);
    }
  };

  const onAction = async (action: TaskAction) => {
    if (!task) return;
    const id = task.id;
    try {
      switch (action) {
        case "copy":
          await navigator.clipboard.writeText(task.request.task);
          return void toast.success("Task prompt copied");
        case "edittask":
          return setEdit({
            title: "Edit task text",
            hint: "Replacing the text is how a requirement is withdrawn; a note can only add one.",
            value: task.request.task,
            interruptible: true,
            save: async (text, interrupt) =>
              applied(await postJson<TaskRecord>(taskPath(id, "/task"), { task: text, interrupt }), "Task text replaced"),
          });
        case "editworkflow":
          return setEdit({
            title: "Edit workflow graph",
            hint: "Checked the way a spawn checks it. Applies at the next node boundary.",
            value: JSON.stringify(task.workflow, null, 2),
            mono: true,
            interruptible: true,
            save: async (text, interrupt) =>
              applied(
                await postJson<TaskRecord>(taskPath(id, "/workflow"), { workflow: parseJson(text), interrupt }),
                "Workflow saved",
              ),
          });
        case "editchildren":
          return setEdit({
            title: "Child workflows",
            hint: "The graphs this task's agents may spawn children with, by name. Children already running keep theirs.",
            value: JSON.stringify(task.request.childWorkflows ?? {}, null, 2),
            mono: true,
            save: async (text) =>
              applied(
                await postJson<TaskRecord>(taskPath(id, "/child-workflows"), { childWorkflows: parseJson(text) }),
                "Child workflows saved",
              ),
          });
        case "budget":
          return setEdit({
            title: "Cost ceiling",
            hint: "In USD for this task and everything it spawns. On breach it parks rather than fails; raising it resumes a task parked on cost.",
            value: String(task.request.maxCostUsd ?? ""),
            number: "Ceiling in USD (empty for none)",
            save: async (value) => {
              const maxCostUsd = value.trim() === "" ? null : Number(value);
              await postJson(taskPath(id, "/budget"), { maxCostUsd });
              applied(
                await requestJson<TaskRecord>(taskPath(id)),
                maxCostUsd === null ? "Ceiling removed" : `Ceiling set to $${maxCostUsd}`,
              );
            },
          });
        case "remove":
          if (!confirm(`Delete "${task.request.title ?? id}"? This removes its container, workspace, and task history.`)) return;
          await postJson(taskPath(id, "/remove"));
          history.replaceState(null, "", location.pathname);
          setSelected(null);
          await reload();
          return void toast.success("Task deleted");
        case "stop":
        case "resume":
        case "poke":
          stream.setTask(await postJson<TaskRecord>(taskPath(id, `/${action}`)));
          return void toast.success(action === "stop" ? "Task stopped" : action === "resume" ? "Task resumed" : "Running now");
        default:
          stream.setTask(await postJson<TaskRecord>(taskPath(id, "/cleanup"), {
            container: action === "ctr" || action === "both",
            workspace: action === "ws" || action === "both",
          }));
          return void toast.success("Resources cleaned");
      }
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  return (
    <TooltipProvider delayDuration={300}>
      <ResizablePanelGroup orientation="horizontal" className="h-full">
        {!sideOff && (
          <>
            <ResizablePanel id="side" defaultSize="20%" minSize="200px" maxSize="40%">
              <TaskList
                tasks={tasks}
                live={live}
                selected={selected}
                onSelect={select}
                onNew={() => setSpawnOpen(true)}
                onRefresh={() => reload()}
                onHide={() => setSide(true)}
                searchRef={searchRef}
              />
            </ResizablePanel>
            <ResizableHandle />
          </>
        )}
        <ResizablePanel id="main" minSize="360px">
          <div className="flex h-full min-w-0 flex-col">
            <TaskHeader
              task={task}
              sideHidden={sideOff}
              onShowSide={() => setSide(false)}
              onToggleRail={toggleRail}
              onAction={onAction}
            />
            <main className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
              {task
                ? (
                  <>
                    <TaskOverview task={task} events={stream.events} />
                    <div className="relative min-h-[360px] flex-1 overflow-hidden rounded-xl border bg-card">
                      <WorkflowGraph task={task} selected={selNode} onSelect={pickNode} className="absolute inset-0" />
                    </div>
                  </>
                )
                : (
                  <div className="m-auto text-center">
                    <h2 className="font-semibold">Pick a task</h2>
                    <p className="text-sm text-muted-foreground">Choose one from the list, or start something new.</p>
                  </div>
                )}
            </main>
          </div>
        </ResizablePanel>
        {!railOff && (
          <>
            <ResizableHandle />
            <ResizablePanel id="rail" defaultSize="32%" minSize="320px" maxSize="60%">
              <Inspector stream={stream} selNode={selNode} mode={railMode} onMode={setRailMode} onSelectNode={setSelNode} />
            </ResizablePanel>
          </>
        )}
      </ResizablePanelGroup>
      <SpawnDialog
        open={spawnOpen}
        onClose={() => setSpawnOpen(false)}
        onStarted={async (id, joined) => {
          await reload();
          select(id);
          toast.success(joined ? `Joined ${id}, which already held that key` : "Task started");
        }}
      />
      <EditDialog spec={edit} onClose={() => setEdit(null)} />
      <Toaster position="bottom-center" />
    </TooltipProvider>
  );
}
