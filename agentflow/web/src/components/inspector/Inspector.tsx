import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ChevronDown, Clock, MessagesSquare, RotateCcw, SendHorizontal, Sparkles, Zap } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { StatusDot } from "@/components/app/StatusDot";
import { ApiError, postJson, taskPath } from "@/lib/api";
import { execOf, nodeKindFull, nodeState, nodeStateTone, runsByNode, sessionOf, threadMates } from "@/lib/status";
import { cn } from "@/lib/utils";
import { NoteBoxSlot } from "@/components/transcript/context";
import { useFollow } from "@/hooks/useFollow";
import { useTouch } from "@/hooks/useMedia";
import type { TaskRecord } from "@/lib/types";
import type { TaskStream } from "@/hooks/useTask";
import { ArtifactGrid } from "./Artifacts";
import { ConfigView } from "./ConfigView";
import { Details } from "./Details";
import { EventFilterBar, EventList, type EvFilter, evMatch } from "./EventList";
import { PanelView } from "./PanelView";
import { type VisitMode, Visits } from "./Visits";

export type RailMode = "node" | "events" | "artifacts" | "details";
type NodeMode = VisitMode | "events" | "config";

interface Props {
  stream: TaskStream;
  selNode: string | null;
  mode: RailMode;
  onMode: (m: RailMode) => void;
  /** jump to another node, e.g. from a join's list of branches */
  onSelectNode?: (id: string) => void;
  /** filling a phone, which has the tabs along its bottom edge instead */
  phone?: boolean;
}

/** kept across a phone's screens, which take this off the page and put it back */
let lastNodeMode: NodeMode = "summary";

export function Inspector({ stream, selNode, mode, onMode, onSelectNode, phone = false }: Props) {
  const task = stream.task;
  const [nodeMode, setNodeModeState] = useState<NodeMode>(lastNodeMode);
  const setNodeMode = (m: NodeMode) => {
    lastNodeMode = m;
    setNodeModeState(m);
  };
  const [evFilter, setEvFilter] = useState<EvFilter>("all");
  const pane = useRef<HTMLDivElement>(null);
  const [composerH, setComposerH] = useState(96);
  const { artifacts } = stream;
  const [slot, setSlot] = useState<HTMLElement | null>(null);

  // on a phone the note box is only where there is someone to talk to
  const composing = !phone || mode === "node" || mode === "events";
  const bottom = composing ? composerH : 0;
  const streaming = mode === "events" || (mode === "node" && nodeMode !== "config");

  const content = useRef<HTMLDivElement>(null);
  const view = streaming && task ? [task.id, mode === "node" ? selNode : "", mode, nodeMode].join("/") : null;
  const { away, toLatest } = useFollow(pane, content, view);

  if (!task) {
    return (
      <div className="flex h-full items-center justify-center bg-sidebar p-6 text-center text-sm text-muted-foreground">
        The selected node, the task's event stream and its record show up here.
      </div>
    );
  }
  const node = task.workflow.nodes.find((n) => n.id === selNode);
  const nodeEvents = stream.events.filter((ev) => {
    if (ev.to === undefined) return false;
    const to = Array.isArray(ev.to) ? ev.to : [ev.to];
    return to.includes("*") || (selNode !== null && to.includes(selNode));
  });

  return (
    <div className="flex h-full min-w-0 flex-col bg-sidebar">
      {!phone && <Tabs value={mode} onValueChange={(v) => onMode(v as RailMode)} className="shrink-0 gap-0 border-b px-3 pt-2.5 pb-2">
        <TabsList className="w-full">
          <TabsTrigger value="node" className="text-sm">Node</TabsTrigger>
          <TabsTrigger value="events" className="text-sm">
            Events
            <TabCount n={stream.events.length} />
          </TabsTrigger>
          <TabsTrigger value="artifacts" className="text-sm">
            Artifacts
            {artifacts?.files.length ? <TabCount n={artifacts.files.length} /> : null}
          </TabsTrigger>
          <TabsTrigger value="details" className="text-sm">Details</TabsTrigger>
        </TabsList>
      </Tabs>}

      {mode === "node" && node && (
        <NodeHead task={task} nodeId={node.id} mode={nodeMode} onMode={setNodeMode} onPick={phone ? onSelectNode : undefined} />
      )}
      {mode === "node" && node && nodeMode === "events" && (
        <EventFilterBar filter={evFilter} onFilter={setEvFilter} list={nodeEvents} noun={`to ${selNode}`} />
      )}
      {mode === "events" && (
        <EventFilterBar filter={evFilter} onFilter={setEvFilter} list={stream.events} noun="events" />
      )}

      <div className="relative min-h-0 flex-1">
        <div
          ref={pane}
          data-scroll-root
          // it holds its own place (useFollow), in the browsers that would and the ones that would not
          className="absolute inset-0 overflow-y-auto overscroll-contain [overflow-anchor:none]"
        >
          <div ref={content}>
          {mode === "node" && !node && (
            <p className="p-6 text-center text-sm text-muted-foreground">Select a node in the graph to inspect it.</p>
          )}
          {mode === "node" && node && nodeMode === "summary" && (
            <PanelView task={task} node={node} onSelect={onSelectNode} />
          )}
          {mode === "node" && node && (nodeMode === "summary" || nodeMode === "full") && (
            <NoteBoxSlot.Provider value={slot}>
            <Visits
              task={task}
              node={node.id}
              mode={nodeMode}
              logTick={stream.logTick[node.id] ?? 0}
              liveLlm={stream.liveLlm[node.id]}
              onWatchLive={() => setNodeMode("full")}
            />
            </NoteBoxSlot.Provider>
          )}
          {mode === "node" && node && nodeMode === "events" && (
            <EventList task={task} events={nodeEvents.filter(evMatch(evFilter))} empty={`Nothing has been delivered to ${node.id} yet.`} />
          )}
          {mode === "node" && node && nodeMode === "config" && (
            <ConfigView task={task} node={node} />
          )}
          {mode === "events" && (
            <EventList task={task} events={stream.events.filter(evMatch(evFilter))} empty="No events match." />
          )}
          {mode === "artifacts" && <ArtifactGrid task={task} listing={artifacts} />}
          {mode === "details" && <Details task={task} />}
          {/* room to scroll the last item out from under the composer band */}
          <div aria-hidden style={{ height: bottom + 12 }} />
          </div>
        </div>
        {streaming && away && (
          <Button
            size="xs"
            variant="secondary"
            className="absolute left-1/2 z-10 -translate-x-1/2 shadow-md"
            style={{ bottom: bottom + 12 }}
            onClick={toLatest}
          >
            <ArrowDown />Latest
          </Button>
        )}
        {composing && <Composer task={task} selNode={selNode} onHeight={setComposerH} slotRef={setSlot} compact={phone} />}
      </div>
    </div>
  );
}

function NodeHead(
  { task, nodeId, mode, onMode, onPick }: {
    task: TaskRecord;
    nodeId: string;
    mode: NodeMode;
    onMode: (m: NodeMode) => void;
    /** makes the node's name a way to switch to another, where the graph is not beside it */
    onPick?: (id: string) => void;
  },
) {
  const node = task.workflow.nodes.find((n) => n.id === nodeId)!;
  const state = nodeState(task, nodeId, runsByNode(task));
  const tone = nodeStateTone(task, state);
  const parkedHere = task.status === "waiting" && task.wait?.node === nodeId && task.wait.reason !== "human";
  const wait = execOf(node) === "wait";
  const thread = sessionOf(node);
  const mates = threadMates(task.workflow.nodes, node).map((n) => n.label ?? n.id);
  /**
   * Never forced up front: the daemon refuses with a 409 when a rerun would
   * stop a running turn or repeat a node with external effects, and that
   * refusal says which. It is shown with a button to go ahead, so the push or
   * PR reply that could be duplicated is named before anyone agrees to it.
   */
  const rerun = async (session: "keep" | "fresh", force = false) => {
    try {
      await postJson(taskPath(task.id, "/rerun"), { from: nodeId, session, force });
      toast.success(
        session === "fresh" ? `Rerunning from ${nodeId} on a new ${thread} conversation` : `Rerunning from ${nodeId}`,
      );
    } catch (e) {
      if (!force && e instanceof ApiError && e.status === 409) {
        toast.warning(e.message, {
          duration: 20_000,
          action: { label: "Rerun anyway", onClick: () => void rerun(session, true) },
        });
      } else {
        toast.error((e as Error).message);
      }
    }
  };
  const poke = async () => {
    try {
      await postJson(taskPath(task.id, "/poke"), { force: task.wait?.reason === "budget" });
      toast.success("Running now");
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  return (
    <div className="flex shrink-0 flex-col gap-2.5 border-b px-3 py-2.5">
      <div className="flex items-center gap-2">
        {wait ? <Clock className={cn("size-4 shrink-0", tone === "idle" ? "text-muted-foreground" : `text-st-${tone === "ok" ? "ok" : tone}`)} /> : <StatusDot tone={tone} pulse={state === "running"} />}
        {onPick
          ? <NodePicker task={task} nodeId={nodeId} onPick={onPick} />
          : (
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm leading-5 font-semibold">{node.label ?? node.id}</span>
              <span className="truncate text-sm text-muted-foreground" title={nodeKindFull(node)}>{nodeKindFull(node)}</span>
            </div>
          )}
        {parkedHere && <Button size="xs" variant="outline" onClick={poke}>Run now</Button>}
        {thread
          ? (
            <ButtonGroup>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button size="xs" variant="outline" onClick={() => rerun("keep")}><RotateCcw />Rerun</Button>
                </TooltipTrigger>
                <TooltipContent>Re-enter the graph here, continuing the {thread} conversation</TooltipContent>
              </Tooltip>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="xs" variant="outline" aria-label="Rerun options" className="px-1.5"><ChevronDown /></Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-72">
                  <DropdownMenuItem onSelect={() => rerun("keep")} className="items-start">
                    <MessagesSquare className="mt-0.5" />
                    <span className="flex flex-col gap-0.5">
                      <span>Continue the {thread} conversation</span>
                      <span className="text-xs text-muted-foreground">It remembers its earlier attempts.</span>
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => rerun("fresh")} className="items-start">
                    <Sparkles className="mt-0.5" />
                    <span className="flex flex-col gap-0.5">
                      <span>Start a new {thread} conversation</span>
                      <span className="text-xs text-muted-foreground">
                        {mates.length
                          ? `${[node.label ?? node.id, ...mates].join(", ")} will all use the new one from here on.`
                          : "It starts from the full prompt with no memory of earlier attempts."}
                      </span>
                    </span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </ButtonGroup>
          )
          : (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button size="xs" variant="outline" onClick={() => rerun("keep")}><RotateCcw />Rerun</Button>
              </TooltipTrigger>
              <TooltipContent>Re-enter the graph at this node</TooltipContent>
            </Tooltip>
          )}
      </div>
      <Tabs value={mode} onValueChange={(v) => onMode(v as NodeMode)} className="gap-0">
        <TabsList className="w-full">
          <TabsTrigger value="summary" className="text-sm">Output</TabsTrigger>
          <TabsTrigger value="full" className="text-sm">Transcript</TabsTrigger>
          <TabsTrigger value="events" className="text-sm">Events</TabsTrigger>
          <TabsTrigger value="config" className="text-sm">Config</TabsTrigger>
        </TabsList>
      </Tabs>
    </div>
  );
}

function NodePicker({ task, nodeId, onPick }: { task: TaskRecord; nodeId: string; onPick: (id: string) => void }) {
  const node = task.workflow.nodes.find((n) => n.id === nodeId)!;
  const runs = runsByNode(task);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="-my-1 flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1 text-left outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50">
        <span className="flex min-w-0 flex-col">
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate text-sm leading-5 font-semibold">{node.label ?? node.id}</span>
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
          </span>
          <span className="truncate text-xs text-muted-foreground">{nodeKindFull(node)}</span>
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[60dvh] w-72 overflow-y-auto">
        {task.workflow.nodes.map((n) => {
          const state = nodeState(task, n.id, runs);
          return (
            <DropdownMenuItem key={n.id} onSelect={() => onPick(n.id)} className={cn(n.id === nodeId && "bg-muted font-medium")}>
              <StatusDot tone={nodeStateTone(task, state)} pulse={state === "running"} />
              <span className="truncate">{n.label ?? n.id}</span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Typing while looking at a node means talking to that node, so the target
 * follows the selection until it is picked by hand. Shell and wait nodes are
 * absent: nobody there reads it.
 */
/**
 * Floats over the bottom of the pane rather than taking a band of its own, so
 * the pane keeps its full height; the pane pads its end by the composer's
 * measured height so nothing stays hidden under it.
 */
function Composer(
  { task, selNode, onHeight, slotRef, compact }: {
    task: TaskRecord;
    selNode: string | null;
    onHeight: (h: number) => void;
    slotRef: (el: HTMLElement | null) => void;
    /** one line until it is being written in */
    compact: boolean;
  },
) {
  const touch = useTouch();
  const [focused, setFocused] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const el = form.current;
    if (!el) return;
    const ro = new ResizeObserver(() => onHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [onHeight]);
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => setPicked(null), [task.id]);
  const agents = useMemo(
    () => task.workflow.nodes.filter((n) => !["shell", "wait", "fork", "join", "reduce"].includes(execOf(n))),
    [task.workflow.nodes],
  );
  const running = new Set(task.runs.filter((r) => r.status === "running").map((r) => r.node));
  const target = picked ?? (agents.some((n) => n.id === selNode) ? selNode! : "*");
  const send = async (urgent: boolean) => {
    const message = text.trim();
    if (!message) return;
    try {
      await postJson(taskPath(task.id, "/interject"), { message, target: target === "*" ? undefined : target, urgent });
      setText("");
      const reaches = target === "*" ? running.size > 0 : running.has(target);
      toast.success(
        urgent
          ? "Sent; the running node was interrupted"
          : reaches
          ? "Sent; delivered after the agent's next tool call"
          : `Sent; ${target === "*" ? "the next agent" : target} reads it in its next prompt`,
      );
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  const folded = compact && !focused && !text;
  return (
    <form
      ref={form}
      onFocus={(e) => !e.target.closest("[data-note-slot]") && setFocused(true)}
      // to the send button or the target picker is still in here; the picker's list is not, but holds the text
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setFocused(false)}
      // floats a little wider than the cards it covers, with the pane's own
      // background filling in underneath so nothing scrolls out below it
      className="pointer-events-none absolute inset-x-2 bottom-0 z-20 pb-2"
      onSubmit={(e) => {
        e.preventDefault();
        send(false);
      }}
    >
      <div aria-hidden className="absolute -inset-x-2 top-1/2 bottom-0 bg-sidebar" />
      {/* a copy of the card in the pane's background, 1px higher: only its top edge
          shows, a hairline cutting the card out of what scrolls behind it */}
      <div aria-hidden className="absolute inset-x-0 top-0 bottom-2 -translate-y-px rounded-xl bg-sidebar" />
      <div className="pointer-events-auto relative flex flex-col overflow-hidden rounded-xl border bg-background shadow-lg transition-shadow focus-within:shadow-xl focus-within:ring-2 focus-within:ring-ring/40">
        <div ref={slotRef} data-note-slot />
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // Enter sends at the next boundary, Shift+Enter interrupts now
            // an on-screen keyboard has no Shift+Enter to spare, so there it is a new line
            if (e.key === "Enter" && !touch && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send(e.shiftKey);
            }
          }}
          rows={folded ? 1 : 2}
          placeholder={`Tell ${target === "*" ? "the agents" : target} something…`}
          aria-label="Note to the agents"
          className={cn("max-h-[35dvh] resize-none border-0 bg-transparent text-sm shadow-none focus-visible:ring-0 dark:bg-transparent", folded ? "min-h-0 overflow-hidden py-2.5 placeholder:whitespace-nowrap" : "min-h-14")}
        />
        <div className={cn("flex items-center gap-1.5 px-2 pb-2", folded && "hidden")}>
          <Select value={target} onValueChange={setPicked}>
            <SelectTrigger size="sm" className="h-7 border-0 bg-muted/60 text-sm shadow-none">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="*">to all agents</SelectItem>
              {agents.map((n) => <SelectItem key={n.id} value={n.id}>to {n.label ?? n.id}</SelectItem>)}
            </SelectContent>
          </Select>
          <span className="flex-1" />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" size="xs" variant="destructive" onClick={() => send(true)}><Zap />Interrupt</Button>
            </TooltipTrigger>
            <TooltipContent>Deliver now, interrupting the running node (Shift+Enter)</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="submit" size="xs"><SendHorizontal />Send</Button>
            </TooltipTrigger>
            <TooltipContent>Deliver after the running agent's next tool call, or in the next prompt (Enter)</TooltipContent>
          </Tooltip>
        </div>
      </div>
    </form>
  );
}

export { Badge };

/** a tab's item count, as a tinted pill so it reads at a glance */
function TabCount({ n }: { n: number }) {
  return (
    <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-st-brand px-1.5 font-mono text-[11px] leading-none font-semibold text-white tabular-nums dark:text-background">
      {n}
    </span>
  );
}
