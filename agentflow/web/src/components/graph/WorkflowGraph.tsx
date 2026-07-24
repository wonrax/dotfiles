import {
  Background,
  BackgroundVariant,
  type NodeChangeset,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewport,
  type Viewport,
} from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import "./graph.css";
import { Maximize, Minus, Plus, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  execOf,
  nodeKind,
  sessionOf,
  nodeKindFull,
  nodeState,
  nodeStateTone,
  outcomeTone,
  runsByNode,
  stateWords,
} from "@/lib/status";
import type { TaskRecord, WorkflowDef } from "@/lib/types";
import { cn } from "@/lib/utils";
import { type RoutedEdgeType, RoutedEdge } from "./GraphEdge";
import {
  type ForkGroupType,
  ForkGroupView,
  type TerminalNodeType,
  TerminalNodeView,
  type WorkflowNodeType,
  WorkflowNodeView,
} from "./GraphNode";
import { forkScopes } from "@/lib/forks";
import { type Layout, layoutWorkflow, type Point } from "./layout";

const nodeTypes = { workflow: WorkflowNodeView, terminal: TerminalNodeView, forkGroup: ForkGroupView };
const edgeTypes = { routed: RoutedEdge };
const MIN_ZOOM = 0.25, MAX_ZOOM = 2;
/** the overlay along the top is kept clear when fitting */
const FIT_PAD = { top: 56, left: 28, right: 28, bottom: 28 } as const;
/**
 * Fitting never zooms out past this: below it node text stops being readable,
 * so a big graph is shown from its top-left corner and panned instead.
 */
const FIT_MIN_ZOOM = 0.8, FIT_MAX_ZOOM = 1.15;

interface Stored { nodes: Record<string, Point>; view?: Viewport }
const storeKey = (id: string) => `af.graph.${id}`;
function loadStored(id: string): Stored {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storeKey(id)) ?? "null");
    const nodes: Record<string, Point> = {};
    for (const [k, at] of Object.entries<Point>(saved?.nodes ?? {})) {
      if (Number.isFinite(at?.x) && Number.isFinite(at?.y)) nodes[k] = { x: at.x, y: at.y };
    }
    const v = saved?.view;
    const view = Number.isFinite(v?.x) && Number.isFinite(v?.y) && v?.zoom > 0 ? v : undefined;
    return { nodes, view };
  } catch {
    return { nodes: {} };
  }
}
function saveStored(id: string, stored: Stored) {
  try {
    sessionStorage.setItem(storeKey(id), JSON.stringify(stored));
  } catch { /* private mode or a full quota: the arrangement just does not outlive the tab */ }
}

/**
 * What the layout depends on: the graph's shape and the labels it routes on.
 * Run state is deliberately absent, so a stream of updates never re-lays it.
 */
const shapeKey = (wf: WorkflowDef) =>
  JSON.stringify([wf.start, wf.nodes.map((n) => n.id), wf.edges.map((e) => [e.from, e.to, e.when])]);
/** quarter-octave steps of aspect ratio: a resize that changes the shape re-lays, a nudge does not */
const aspectBucket = (w: number, h: number) => Math.round(Math.log2(w / h) * 4);

export interface WorkflowGraphProps {
  task: TaskRecord;
  selected: string | null;
  onSelect: (nodeId: string) => void;
  className?: string;
}

export function WorkflowGraph(props: WorkflowGraphProps) {
  return (
    <ReactFlowProvider>
      <Graph {...props} />
    </ReactFlowProvider>
  );
}

function Graph({ task, selected, onSelect, className }: WorkflowGraphProps) {
  const rf = useReactFlow();
  const wrap = useRef<HTMLDivElement>(null);
  const markerBase = `afm${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const markers = useMemo(
    () => ({ idle: `${markerBase}i`, taken: `${markerBase}t`, run: `${markerBase}r` }),
    [markerBase],
  );

  // ---- container size, bucketed --------------------------------------------
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width < 40 || height < 40) return;
      setSize((prev) =>
        prev && aspectBucket(prev.width, prev.height) === aspectBucket(width, height) ? prev : { width, height }
      );
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ---- layout, async, previous one kept until the next lands ----------------
  const shape = shapeKey(task.workflow);
  const [layout, setLayout] = useState<{ key: string; task: string; layout: Layout } | null>(null);
  const workflowRef = useRef(task.workflow);
  workflowRef.current = task.workflow;
  useEffect(() => {
    if (!size) return;
    const key = `${shape}|${aspectBucket(size.width, size.height)}`;
    let live = true;
    // the pane minus the overlay is what the graph has to fit in
    layoutWorkflow(workflowRef.current, { width: size.width - 56, height: size.height - 84 })
      .then(({ best }) => live && setLayout({ key, task: task.id, layout: best }))
      .catch((e) => console.error("graph layout failed", e));
    return () => {
      live = false;
    };
  }, [shape, size, task.id]);

  // ---- arrangement: dragged positions and the view, per task ----------------
  const [moved, setMoved] = useState<Record<string, Point>>({});
  const storedFor = useRef<string | null>(null);
  const userView = useRef(false);
  const viewRef = useRef<Viewport | undefined>(undefined);
  useEffect(() => {
    const stored = loadStored(task.id);
    storedFor.current = task.id;
    setMoved(stored.nodes);
    viewRef.current = stored.view;
    userView.current = Boolean(stored.view);
  }, [task.id]);
  const persist = useCallback(() => {
    if (storedFor.current !== task.id) return;
    saveStored(task.id, { nodes: movedRef.current, view: viewRef.current });
  }, [task.id]);
  const movedRef = useRef(moved);
  movedRef.current = moved;

  /**
   * Fitted from the layout's own bounds rather than React Flow's measured
   * nodes: right after a layout lands nothing has been measured yet, and
   * fitView then quietly does nothing.
   */
  const boundsRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null);
  const fit = useCallback(() => {
    const el = wrap.current, b = boundsRef.current;
    if (!el || !b) return;
    const availW = el.clientWidth - FIT_PAD.left - FIT_PAD.right;
    const availH = el.clientHeight - FIT_PAD.top - FIT_PAD.bottom;
    const zoom = Math.min(FIT_MAX_ZOOM, Math.max(FIT_MIN_ZOOM, Math.min(availW / b.width, availH / b.height)));
    // centred along an axis the graph fits in, pinned to its start where it overflows
    const place = (pad: number, avail: number, start: number, size: number) =>
      pad + (size * zoom <= avail ? (avail - size * zoom) / 2 : 0) - start * zoom;
    const view = {
      x: place(FIT_PAD.left, availW, b.x, b.width),
      y: place(FIT_PAD.top, availH, b.y, b.height),
      zoom,
    };
    rf.setViewport(view);
    viewRef.current = view;
  }, [rf]);

  // a new layout for a task whose view the operator never moved is fitted;
  // one they did move is put back where they left it
  const placedLayout = useRef<string | null>(null);
  useEffect(() => {
    if (!layout || layout.task !== task.id) return;
    const marker = `${task.id}|${layout.key}`;
    if (placedLayout.current === marker) return;
    placedLayout.current = marker;
    requestAnimationFrame(() => {
      if (userView.current && viewRef.current) rf.setViewport(viewRef.current);
      else fit();
    });
  }, [layout, task.id, rf, fit]);

  // ---- nodes and edges from the layout plus the run state --------------------
  const current = layout?.task === task.id ? layout.layout : null;
  const vertical = current?.direction === "DOWN";
  const byNode = useMemo(() => runsByNode(task), [task]);

  const nodes = useMemo(() => {
    if (!current) return [];
    // a fork's branches run at once, so any number of nodes can be running
    const runningNodes = new Set((task.runs ?? []).filter((r) => r.status === "running").map((r) => r.node));
    const selNode = task.workflow.nodes.find((n) => n.id === selected);
    const selThread = selNode ? sessionOf(selNode) : undefined;
    const out: (WorkflowNodeType | TerminalNodeType | ForkGroupType)[] = [];
    // groups first, outermost first, so they sit underneath what they contain
    const scopes = forkScopes(task.workflow)
      .map((scope) => {
        const ids = [scope.fork, scope.join, ...scope.branches.flatMap((b) => [...b.nodes])];
        return { scope, ids, size: ids.length };
      })
      .sort((a, b) => b.size - a.size);
    scopes.forEach(({ scope, ids }, depth) => {
      const boxes = ids.map((id) => moved[id] ?? current.nodes.get(id)).filter((p) => p !== undefined);
      if (!boxes.length) return;
      const pad = 14, head = 22;
      const x1 = Math.min(...boxes.map((p) => p.x)) - pad;
      const y1 = Math.min(...boxes.map((p) => p.y)) - pad - head;
      const x2 = Math.max(...boxes.map((p) => p.x + 208)) + pad;
      const y2 = Math.max(...boxes.map((p) => p.y + 76)) + pad;
      const forkNode = task.workflow.nodes.find((n) => n.id === scope.fork);
      const running = scope.branches.filter((b) => [...b.nodes].some((id) => runningNodes.has(id))).length;
      out.push({
        id: `group:${scope.fork}`,
        type: "forkGroup",
        position: { x: x1, y: y1 },
        width: x2 - x1,
        height: y2 - y1,
        selectable: false,
        draggable: false,
        focusable: false,
        zIndex: -10 + depth,
        data: {
          label: forkNode?.label ?? scope.fork,
          running,
          branches: scope.branches.length,
          width: x2 - x1,
          height: y2 - y1,
        },
      });
    });
    for (const node of task.workflow.nodes) {
      const at = moved[node.id] ?? current.nodes.get(node.id);
      if (!at) continue;
      const runs = byNode.get(node.id) ?? [];
      const state = nodeState(task, node.id, byNode);
      const wait = execOf(node) === "wait";
      const recent = runs.slice(-8).map((r) => r.status);
      out.push({
        id: node.id,
        type: "workflow",
        position: at,
        width: 208,
        height: 76,
        data: {
          name: node.label ?? node.id,
          kind: nodeKind(node),
          thread: sessionOf(node),
          linked: selected !== node.id && selThread !== undefined && sessionOf(node) === selThread,
          title: `${node.label ?? node.id} — ${nodeKindFull(node)}${
            node.effects === "external" ? " · effects: external" : ""
          }${node.description ? `\n${node.description}` : ""}`,
          words: stateWords(task, state, runs),
          tone: nodeStateTone(task, state),
          count: runs.length,
          wait,
          external: node.effects === "external",
          running: runningNodes.has(node.id),
          selected: selected === node.id,
          ticks: !wait && new Set(recent).size > 1 ? recent.map(outcomeTone) : [],
          vertical,
        },
      });
    }
    for (const id of current.terminals) {
      const at = moved[id] ?? current.nodes.get(id);
      if (!at) continue;
      const reached = task.status === "succeeded" && id === "@succeeded" ||
        task.status === "failed" && id === "@failed";
      out.push({
        id,
        type: "terminal",
        position: at,
        width: 104,
        height: 30,
        data: {
          label: id.slice(1),
          tone: reached ? (id === "@failed" ? "fail" : "ok") : "idle",
          vertical,
        },
      });
    }
    return out;
  }, [current, moved, task, byNode, selected, vertical]);

  // everything drawn: the layout's extent, and any node dragged out of it
  boundsRef.current = current
    ? (() => {
      let x1 = 0, y1 = 0, x2 = current.width, y2 = current.height;
      for (const [id, at] of Object.entries(moved)) {
        const w = id.startsWith("@") ? 104 : 208, h = id.startsWith("@") ? 30 : 76;
        x1 = Math.min(x1, at.x);
        y1 = Math.min(y1, at.y);
        x2 = Math.max(x2, at.x + w);
        y2 = Math.max(y2, at.y + h);
      }
      return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
    })()
    : null;

  const edges = useMemo((): RoutedEdgeType[] => {
    if (!current) return [];
    const runs = task.runs ?? [];
    // a node routes on the label its run ended with, so those runs are the
    // traffic of every edge it has on that label
    const taken = new Map<string, number>();
    for (const run of runs) {
      if (run.status === "running" || run.status === "cancelled") continue;
      const key = `${run.node}|${run.status}`;
      taken.set(key, (taken.get(key) ?? 0) + 1);
    }
    const outgoing = new Map<string, number>();
    for (const r of current.routes) outgoing.set(r.from, (outgoing.get(r.from) ?? 0) + 1);
    // an edge is live while its target runs and its source's latest result is what led there
    const lastDone = new Map<string, (typeof runs)[number]>();
    const runningAt = new Map<string, string>();
    for (const run of runs) {
      if (run.status === "running") runningAt.set(run.node, run.startedAt);
      else if (run.status !== "cancelled") lastDone.set(run.node, run);
    }
    return current.routes.map((route) => {
      const count = route.whens.reduce((n, w) => n + (taken.get(`${route.from}|${w}`) ?? 0), 0);
      const plain = route.whens.length === 1 && route.whens[0] === "ok" &&
        (outgoing.get(route.from) ?? 0) <= 1;
      const text = plain && !count ? undefined : `${route.whens.join(" · ")}${count ? ` ×${count}` : ""}`;
      return {
        id: route.id,
        source: route.from,
        target: route.to,
        type: "routed",
        data: {
          points: route.points,
          label: route.label,
          text,
          taken: count > 0,
          active: (() => {
            const since = runningAt.get(route.to);
            const src = lastDone.get(route.from);
            return since !== undefined && src !== undefined && route.whens.includes(src.status) &&
              (src.finishedAt ?? "") <= since;
          })(),
          stale: Boolean(moved[route.from] || moved[route.to]),
          markers,
        },
      };
    });
  }, [current, task.runs, moved, markers]);

  // ---- drags ------------------------------------------------------------------
  const onNodesChange = useCallback((changes: NodeChangeset<WorkflowNodeType | TerminalNodeType | ForkGroupType>) => {
    const next: Record<string, Point> = {};
    for (const change of changes.getByType("position")) {
      if (change.position) {
        next[change.id] = { x: Math.round(change.position.x), y: Math.round(change.position.y) };
      }
    }
    if (Object.keys(next).length) setMoved((m) => ({ ...m, ...next }));
  }, []);
  const reset = () => {
    setMoved({});
    movedRef.current = {};
    userView.current = false;
    viewRef.current = undefined;
    try {
      sessionStorage.removeItem(storeKey(task.id));
    } catch { /* nothing stored is the same as cleared */ }
    requestAnimationFrame(fit);
  };

  // ---- the wheel: gentle zoom with ctrl/cmd (and trackpad pinch), pan otherwise
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      const scale = event.deltaMode === 1 ? 20 : event.deltaMode === 2 ? 400 : 1;
      const factor = Math.min(1.1, Math.max(0.9, Math.exp(-event.deltaY * scale * 0.0015)));
      const { x, y, zoom } = rf.getViewport();
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom * factor));
      const rect = el.getBoundingClientRect();
      const mx = event.clientX - rect.left, my = event.clientY - rect.top;
      const view = { x: mx - ((mx - x) / zoom) * next, y: my - ((my - y) / zoom) * next, zoom: next };
      rf.setViewport(view);
      userView.current = true;
      viewRef.current = view;
      persistSoon();
    };
    el.addEventListener("wheel", onWheel, { capture: true, passive: false });
    return () => el.removeEventListener("wheel", onWheel, { capture: true });
  });
  const saveTimer = useRef<number | undefined>(undefined);
  const persistSoon = () => {
    clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(persist, 350);
  };

  const zoomBy = (factor: number) => {
    const el = wrap.current;
    if (!el) return;
    const { x, y, zoom } = rf.getViewport();
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom * factor));
    const cx = el.clientWidth / 2, cy = el.clientHeight / 2;
    const view = { x: cx - ((cx - x) / zoom) * next, y: cy - ((cy - y) / zoom) * next, zoom: next };
    rf.setViewport(view, { duration: 120 });
    userView.current = true;
    viewRef.current = view;
    persistSoon();
  };

  return (
    <div
      ref={wrap}
      data-layout={current ? `${current.direction}/${current.wrapping}` : undefined}
      className={cn("af-graph relative h-full min-h-0 w-full overflow-hidden", className)}>
      <svg className="absolute size-0" aria-hidden>
        <defs>
          {([
            [markers.idle, "color-mix(in oklab, var(--muted-foreground) 60%, transparent)"],
            [markers.taken, "color-mix(in oklab, var(--foreground) 72%, transparent)"],
            [markers.run, "var(--st-run)"],
          ] as const).map(([id, color]) => (
            <marker
              key={id}
              id={id}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              markerUnits="userSpaceOnUse"
              orient="auto-start-reverse"
            >
              <path d="M0,1 L9,5 L0,9 z" style={{ fill: color }} />
            </marker>
          ))}
        </defs>
      </svg>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onNodeClick={(_, node) => node.type === "workflow" && onSelect(node.id)}
        onNodeDragStop={persist}
        onMoveEnd={(event, view) => {
          viewRef.current = view;
          // only a pan or zoom the operator made; fitting is not a preference
          if (event) userView.current = true;
          persistSoon();
        }}
        nodeDragThreshold={4}
        nodesConnectable={false}
        elementsSelectable={false}
        edgesFocusable={false}
        panOnScroll
        zoomOnScroll={false}
        zoomOnPinch={false}
        zoomOnDoubleClick={false}
        minZoom={MIN_ZOOM}
        maxZoom={MAX_ZOOM}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} />
      </ReactFlow>

      <div className="pointer-events-none absolute inset-x-3 top-3 flex items-start gap-2">
        <div className="pointer-events-auto flex h-8 min-w-0 items-center gap-3 rounded-lg border bg-background/80 px-3 text-xs shadow-xs backdrop-blur">
          <span className="truncate font-medium">
            <span className="text-muted-foreground">Workflow ·</span> {task.workflow.name}
          </span>
          <span className="hidden items-center gap-3 text-muted-foreground md:flex">
            <Legend kind="taken" />
            <Legend kind="idle" />
            <Legend kind="wait" />
          </span>
        </div>
        <span className="flex-1" />
        <div className="pointer-events-auto flex h-8 items-center gap-0.5 rounded-lg border bg-background/80 px-1 shadow-xs backdrop-blur">
          <ZoomLabel />
          <ToolButton label="Zoom out" onClick={() => zoomBy(1 / 1.2)}><Minus /></ToolButton>
          <ToolButton label="Zoom in" onClick={() => zoomBy(1.2)}><Plus /></ToolButton>
          <ToolButton
            label="Fit graph"
            onClick={() => {
              userView.current = false;
              fit();
            }}
          >
            <Maximize />
          </ToolButton>
          <ToolButton label="Reset arrangement" onClick={reset} disabled={!Object.keys(moved).length}>
            <RotateCcw />
          </ToolButton>
        </div>
      </div>
    </div>
  );
}

const ZoomLabel = () => {
  const { zoom } = useViewport();
  return (
    <span className="w-11 text-center font-mono text-[11px] text-muted-foreground tabular-nums">
      {Math.round(zoom * 100)}%
    </span>
  );
};

function ToolButton(
  { label, children, onClick, disabled }: {
    label: string;
    children: React.ReactNode;
    onClick: () => void;
    disabled?: boolean;
  },
) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-xs" aria-label={label} onClick={onClick} disabled={disabled}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

function Legend({ kind }: { kind: "taken" | "idle" | "wait" }) {
  if (kind === "wait") {
    return (
      <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
        <span className="h-2.5 w-4 rounded-full border border-dashed border-st-park/70 bg-st-park-soft" />
        wait
      </span>
    );
  }
  return (
    <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
      <svg width="18" height="6" aria-hidden>
        <path
          d="M1 3h16"
          style={{
            stroke: kind === "taken"
              ? "color-mix(in oklab, var(--foreground) 72%, transparent)"
              : "var(--muted-foreground)",
            strokeWidth: 1.6,
            strokeDasharray: kind === "taken" ? undefined : "3 3",
          }}
        />
      </svg>
      {kind === "taken" ? "taken" : "not yet"}
    </span>
  );
}
