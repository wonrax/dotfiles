import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { TaskList } from "@/components/app/TaskList";
import { PhoneTask } from "@/components/app/Phone";
import { TaskHeader } from "@/components/app/TaskHeader";
import type { TaskAction } from "@/components/app/TaskMenu";
import { TaskOverview } from "@/components/app/TaskOverview";
import type { EditSpec } from "@/components/dialogs/EditDialog";
import type { RailMode } from "@/components/inspector/Inspector";
import { toast } from "sonner";
import { postJson, requestJson, taskPath } from "@/lib/api";
import type { TaskRecord } from "@/lib/types";
import { useBoard } from "@/hooks/useBoard";
import { useKeyboardInset, usePhone } from "@/hooks/useMedia";
import { useRoute } from "@/hooks/useRoute";
import { useTask } from "@/hooks/useTask";
import { needsYou } from "@/lib/status";

// the graph engine and the markdown and highlighting behind a transcript are
// most of the bundle, and the task list needs none of it
const WorkflowGraph = lazy(() => import("@/components/graph/WorkflowGraph").then((m) => ({ default: m.WorkflowGraph })));
const Inspector = lazy(() => import("@/components/inspector/Inspector").then((m) => ({ default: m.Inspector })));
const SpawnDialog = lazy(() => import("@/components/dialogs/SpawnDialog").then((m) => ({ default: m.SpawnDialog })));
const EditDialog = lazy(() => import("@/components/dialogs/EditDialog").then((m) => ({ default: m.EditDialog })));

const stored = (key: string) => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};

export default function App() {
  const { tasks, live, reload, order, arrange } = useBoard();
  const phone = usePhone();
  useKeyboardInset();
  const { route, go } = useRoute();
  const selected = route.task;
  const stream = useTask(selected);
  const searchRef = useRef<HTMLInputElement>(null);
  const [sideOff, setSideOff] = useState(() => stored("af.sideOff"));
  const [railOff, setRailOff] = useState(() => stored("af.railOff"));

  // on a phone the list is a screen of its own, which going back returns to
  const select = useCallback(
    (id: string) => go({ task: id, tab: "overview", node: null }, phone),
    [go, phone],
  );

  // land on the first task when the address names none; a phone lands on the list
  useEffect(() => {
    const first = tasks?.find((t) => !t.archivedAt);
    if (!phone && !selected && first) select(first.id);
  }, [tasks, selected, select, phone]);

  // the tab title and favicon carry the count of tasks that need a person
  useEffect(() => {
    const count = (tasks ?? []).filter((t) => !t.archivedAt && needsYou(t)).length;
    document.title = count ? `(${count}) Agentflow` : "Agentflow";
    const link = document.getElementById("favicon") as HTMLLinkElement | null;
    if (link) {
      link.href = `data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="11" fill="${
        count ? "%23c23c32" : "%236b6f8a"
      }"/></svg>`;
    }
  }, [tasks]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = ["INPUT", "TEXTAREA", "SELECT"].includes((document.activeElement as HTMLElement)?.tagName);
      if ((e.key === "/" && !typing) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k")) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    addEventListener("keydown", onKey);
    return () => {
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

  // Nothing here puts an answer to a POST on the screen: the stream brings the
  // change itself, and an answer that arrives after it would undo newer news.
  const archive = async (ids: string[], archived: boolean) => {
    const done = await Promise.allSettled(ids.map((id) => postJson(taskPath(id, "/archive"), { archived })));
    const failed = done.find((d) => d.status === "rejected");
    if (failed) toast.error((failed.reason as Error).message);
    const moved = ids.filter((_, i) => done[i].status === "fulfilled");
    if (!moved.length) return;
    const what = moved.length === 1 ? "Task" : `${moved.length} tasks`;
    if (!archived) return void toast.success(`${what} back on the board`);
    toast.success(`${what} archived`, { action: { label: "Undo", onClick: () => void archive(moved, false) } });
  };
  const parseJson = (text: string) => {
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error(`not valid JSON: ${(e as Error).message}`);
    }
  };

  /** `id` may be any task on the board, not only the one that is open */
  const onAction = async (action: TaskAction, id = task?.id) => {
    if (!id) return;
    try {
      if (action === "archive" || action === "unarchive") return void await archive([id], action === "archive");
      const needsRecord = ["copy", "edittask", "editworkflow", "editchildren", "budget", "remove"].includes(action);
      const held = task?.id === id ? task : needsRecord ? await requestJson<TaskRecord>(taskPath(id)) : null;
      switch (action) {
        case "copy":
          await navigator.clipboard.writeText(held!.request.task);
          return void toast.success("Task prompt copied");
        case "edittask":
          return setEdit({
            title: "Edit task text",
            hint: "Replacing the text is how a requirement is withdrawn; a note can only add one.",
            value: held!.request.task,
            interruptible: true,
            save: async (text, interrupt) =>
              { await postJson(taskPath(id, "/task"), { task: text, interrupt }); toast.success("Task text replaced"); },
          });
        case "editworkflow":
          return setEdit({
            title: "Edit workflow graph",
            hint: "Checked the way a spawn checks it. Applies at the next node boundary.",
            value: JSON.stringify(held!.workflow, null, 2),
            mono: true,
            interruptible: true,
            save: async (text, interrupt) =>
              { await postJson(taskPath(id, "/workflow"), { workflow: parseJson(text), interrupt }); toast.success("Workflow saved"); },
          });
        case "editchildren":
          return setEdit({
            title: "Child workflows",
            hint: "The graphs this task's agents may spawn children with, by name. Children already running keep theirs.",
            value: JSON.stringify(held!.request.childWorkflows ?? {}, null, 2),
            mono: true,
            save: async (text) =>
              { await postJson(taskPath(id, "/child-workflows"), { childWorkflows: parseJson(text) }); toast.success("Child workflows saved"); },
          });
        case "budget":
          return setEdit({
            title: "Cost ceiling",
            hint: "In USD for this task and everything it spawns. On breach it parks rather than fails; raising it resumes a task parked on cost.",
            value: String(held!.request.maxCostUsd ?? ""),
            number: "Ceiling in USD (empty for none)",
            save: async (value) => {
              const maxCostUsd = value.trim() === "" ? null : Number(value);
              await postJson(taskPath(id, "/budget"), { maxCostUsd });
              toast.success(maxCostUsd === null ? "Ceiling removed" : `Ceiling set to $${maxCostUsd}`);
            },
          });
        case "remove":
          if (!confirm(`Delete "${held!.request.title ?? id}"? This removes its container, workspace, and task history.`)) return;
          await postJson(taskPath(id, "/remove"));
          if (selected === id) go({ task: null, tab: "overview", node: null });
          return void toast.success("Task deleted");
        case "stop":
        case "resume":
        case "poke":
          await postJson(taskPath(id, `/${action}`));
          return void toast.success(action === "stop" ? "Task stopped" : action === "resume" ? "Task resumed" : "Running now");
        default:
          await postJson(taskPath(id, "/cleanup"), {
            container: action === "ctr" || action === "both",
            workspace: action === "ws" || action === "both",
          });
          return void toast.success("Resources cleaned");
      }
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const list = (
    <TaskList
      tasks={tasks}
      live={live}
      selected={selected}
      onSelect={select}
      order={order}
      onArrange={arrange}
      onAction={onAction}
      onArchive={(ids) => archive(ids, true)}
      phone={phone}
      onNew={() => setSpawnOpen(true)}
      onRefresh={() => reload()}
      onHide={() => setSide(true)}
      searchRef={searchRef}
    />
  );
  const loading = <p className="p-6 text-center text-sm text-muted-foreground">Loading…</p>;

  return (
    <TooltipProvider delayDuration={300}>
      {phone
        ? selected
          ? <PhoneTask stream={stream} route={route} go={go} selNode={route.node ?? selNode} onAction={onAction} />
          : list
        : (
      <ResizablePanelGroup orientation="horizontal" className="h-full">
        {!sideOff && (
          <>
            <ResizablePanel id="side" defaultSize="20%" minSize="200px" maxSize="40%">
              {list}
            </ResizablePanel>
            <ResizableHandle />
          </>
        )}
        <ResizablePanel id="main" minSize="360px">
          <div className="flex h-full min-w-0 flex-col">
            <TaskHeader
              task={task}
              live={stream.live}
              error={stream.error}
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
                      <Suspense fallback={loading}>
                        <WorkflowGraph task={task} selected={selNode} onSelect={pickNode} className="absolute inset-0" />
                      </Suspense>
                    </div>
                  </>
                )
                : (
                  <div className="m-auto text-center">
                    <h2 className="font-semibold">{stream.error ? "Task not found" : selected ? "Loading…" : "Pick a task"}</h2>
                    <p className="text-sm text-muted-foreground">
                      {stream.error ?? (selected ? "" : "Choose one from the list, or start something new.")}
                    </p>
                  </div>
                )}
            </main>
          </div>
        </ResizablePanel>
        {!railOff && (
          <>
            <ResizableHandle />
            <ResizablePanel id="rail" defaultSize="32%" minSize="320px" maxSize="60%">
              <Suspense fallback={loading}>
                <Inspector stream={stream} selNode={selNode} mode={railMode} onMode={setRailMode} onSelectNode={setSelNode} />
              </Suspense>
            </ResizablePanel>
          </>
        )}
      </ResizablePanelGroup>
        )}
      <Suspense fallback={null}>
      {spawnOpen && <SpawnDialog
        open={spawnOpen}
        onClose={() => setSpawnOpen(false)}
        onStarted={async (id, joined) => {
          select(id);
          toast.success(joined ? `Joined ${id}, which already held that key` : "Task started");
        }}
      />}
      {edit && <EditDialog spec={edit} onClose={() => setEdit(null)} />}
      </Suspense>
      <Toaster position={phone ? "top-center" : "bottom-center"} offset={16} mobileOffset={{ top: "calc(env(safe-area-inset-top) + 0.5rem)" }} />
    </TooltipProvider>
  );
}
