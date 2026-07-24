/**
 * Where a workflow's nodes, edges and edge labels go.
 *
 * ELK's layered algorithm (Sugiyama: break cycles, assign layers, minimise
 * crossings, place nodes, route edges) with orthogonal routing. Labels are
 * part of the layout rather than painted on afterwards: ELK turns each one
 * into a dummy node with a size, so space is reserved for it and nothing
 * routes under it or puts it on top of a node. Orthogonal routing also means
 * every edge meets its node square on, so an arrowhead always lines up with
 * the segment it ends.
 *
 * A workflow is mostly a chain with loops hanging off it. It is laid out
 * top-down and unwrapped, as a spine you scroll along, with loops routed
 * around the side of the nodes they skip (ELK's feedback-edge routing).
 * Wrapping the chain into rows used to buy a whole-graph fit at the cost of
 * the reading order: the main line zigzagged across the pane, and every edge
 * from the end of one row to the start of the next crossed the whole graph.
 * Left-to-right is kept for a graph small enough to fit at a readable zoom.
 *
 * Terminals are not shared sinks: every edge into @failed or @succeeded gets
 * its own small stub beside its source, because one @failed reached from six
 * nodes was six long edges across everything for no information.
 */
import ELK from "elkjs/lib/elk-api.js";
import type { ElkExtendedEdge, ElkNode } from "elkjs/lib/elk-api";
import type { WorkflowDef } from "../../lib/types.ts";

export const NODE_W = 228;
export const NODE_H = 86;
export const TERM_W = 116;
export const TERM_H = 34;
export const LABEL_H = 20;
/** labels are set in a 12px monospace face, so width is a character count */
export const LABEL_CHAR_W = 7.3;
export const LABEL_PAD = 16;

export type Direction = "RIGHT" | "DOWN";
export type Wrapping = "OFF" | "SINGLE_EDGE" | "MULTI_EDGE";

export interface Point { x: number; y: number }
export interface Route {
  id: string;
  from: string;
  to: string;
  /** the labels edges between these two nodes route on, in graph order */
  whens: string[];
  /** route through ELK's bend points, start and end on the node borders */
  points: Point[];
  /** centre of the space reserved for the label */
  label?: Point;
}
export interface Layout {
  direction: Direction;
  wrapping: Wrapping;
  width: number;
  height: number;
  /** top-left corner of every box, workflow nodes and terminals alike */
  nodes: Map<string, Point>;
  terminals: string[];
  routes: Route[];
  /** zoom at which the whole layout fits the container it was chosen for */
  fit: number;
  /** labels that found no spot clear of nodes and other labels */
  crowded: number;
}

/** edges between the same two nodes are one road, labels joined */
export function mergeRoutes(workflow: WorkflowDef) {
  const known = new Set(workflow.nodes.map((n) => n.id));
  const routes = new Map<string, { from: string; to: string; whens: string[] }>();
  for (const edge of workflow.edges) {
    if (!known.has(edge.from)) continue;
    if (!known.has(edge.to) && !edge.to.startsWith("@")) continue;
    const key = `${edge.from}|${edge.to}`;
    const route = routes.get(key) ?? { from: edge.from, to: edge.to, whens: [] };
    const when = edge.when ?? "ok";
    if (!route.whens.includes(when)) route.whens.push(when);
    routes.set(key, route);
  }
  return [...routes.values()];
}

/**
 * Room for the label as it will be drawn at its widest: the joined labels
 * plus a traffic count, which grows while the task runs and must not push the
 * label into a node when it does.
 */
export const labelWidth = (whens: string[]) =>
  Math.ceil(`${whens.join(" · ")} ×99`.length * LABEL_CHAR_W + LABEL_PAD);

// in a worker: a dozen candidate layouts are seconds of work on a big graph,
// and the 1.5MB engine stays out of the page's own bundle
const elk = new ELK({
  workerFactory: () => new Worker(new URL("elkjs/lib/elk-worker.min.js", import.meta.url)),
});

const baseOptions = (direction: Direction, wrapping: Wrapping, aspect: number, layerGap: number) => ({
  "elk.algorithm": "layered",
  "elk.direction": direction,
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.aspectRatio": String(aspect),
  "elk.padding": "[top=16,left=16,bottom=16,right=16]",
  "elk.spacing.nodeNode": "40",
  "elk.spacing.edgeNode": "20",
  // parallel edges sit a label's height apart, so two labels side by side on
  // a pair of edges between the same nodes both fit
  "elk.spacing.edgeEdge": String(LABEL_H + 4),
  "elk.spacing.edgeLabel": "4",
  "elk.layered.spacing.nodeNodeBetweenLayers": String(layerGap),
  "elk.layered.spacing.edgeNodeBetweenLayers": "20",
  "elk.layered.spacing.edgeEdgeBetweenLayers": "14",
  "elk.edgeLabels.placement": "CENTER",
  "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
  // the graph's own order is the reading order: the start node first, and
  // the loops back to it are the edges that get reversed, not the main line
  "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
  "elk.layered.cycleBreaking.strategy": "MODEL_ORDER",
  "elk.layered.crossingMinimization.forceNodeModelOrder": "false",
  "elk.layered.wrapping.strategy": wrapping,
  // loops run around the side of the nodes they skip rather than through them
  "elk.layered.feedbackEdges": "true",
  "elk.layered.wrapping.additionalEdgeSpacing": "14",
  "elk.layered.wrapping.correctionFactor": "1.0",
  "elk.separateConnectedComponents": "false",
});

/** start node first, then the order the graph was written in */
function modelOrder(workflow: WorkflowDef) {
  const start = workflow.start ?? workflow.nodes[0]?.id;
  return [...workflow.nodes].sort((a, b) => (a.id === start ? -1 : b.id === start ? 1 : 0));
}

async function runOne(
  workflow: WorkflowDef,
  direction: Direction,
  wrapping: Wrapping,
  container: { width: number; height: number },
  aspect: number,
): Promise<Layout> {
  // each edge into a terminal gets its own stub, named terminal|source
  const merged = mergeRoutes(workflow).map((r) => r.to.startsWith("@") ? { ...r, to: `${r.to}|${r.from}` } : r);
  // ELK reserves label room itself only when it is not wrapping; see the top
  const reserve = wrapping === "OFF";
  const widest = Math.max(0, ...merged.map((r) => labelWidth(r.whens)));
  const layerGap = reserve ? 56 : direction === "RIGHT" ? widest + 28 : LABEL_H + 44;
  const terminals = [...new Set(merged.map((r) => r.to).filter((to) => to.startsWith("@")))].sort();
  const graph: ElkNode = {
    id: "root",
    layoutOptions: baseOptions(direction, wrapping, aspect, layerGap),
    children: [
      ...modelOrder(workflow).map((n) => ({ id: n.id, width: NODE_W, height: NODE_H })),
      ...terminals.map((id) => ({ id, width: TERM_W, height: TERM_H })),
    ],
    edges: merged.map((r, i): ElkExtendedEdge => ({
      id: `e${i}`,
      sources: [r.from],
      targets: [r.to],
      labels: reserve
        ? [{ id: `l${i}`, text: r.whens.join(" · "), width: labelWidth(r.whens), height: LABEL_H }]
        : [],
    })),
  };
  const out = await elk.layout(graph);
  const nodes = new Map<string, Point>();
  for (const child of out.children ?? []) nodes.set(child.id, { x: child.x ?? 0, y: child.y ?? 0 });
  const routes: Route[] = merged.map((r, i) => {
    const edge = (out.edges ?? []).find((e) => e.id === `e${i}`) as ElkExtendedEdge | undefined;
    const points: Point[] = [];
    for (const section of edge?.sections ?? []) {
      if (!points.length) points.push(section.startPoint);
      points.push(...(section.bendPoints ?? []), section.endPoint);
    }
    const l = edge?.labels?.[0];
    return {
      id: `${r.from}|${r.to}`,
      ...r,
      points,
      label: l?.x !== undefined ? { x: l.x + (l.width ?? 0) / 2, y: (l.y ?? 0) + (l.height ?? 0) / 2 } : undefined,
    };
  });
  const width = out.width ?? 0, height = out.height ?? 0;
  let crowded = 0;
  if (!reserve) {
    const boxes: Box[] = [...nodes].map(([id, at]) => ({
      x: at.x,
      y: at.y,
      w: id.startsWith("@") ? TERM_W : NODE_W,
      h: id.startsWith("@") ? TERM_H : NODE_H,
    }));
    crowded = placeLabels(routes, boxes);
  }
  // ELK's own extent for a wrapped layout includes room it never drew in, so
  // the layout is measured off what is actually there and moved to the origin
  const PAD = 12;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  const take = (x: number, y: number, w = 0, h = 0) => {
    x1 = Math.min(x1, x);
    y1 = Math.min(y1, y);
    x2 = Math.max(x2, x + w);
    y2 = Math.max(y2, y + h);
  };
  for (const [id, at] of nodes) {
    take(at.x, at.y, id.startsWith("@") ? TERM_W : NODE_W, id.startsWith("@") ? TERM_H : NODE_H);
  }
  for (const r of routes) {
    for (const p of r.points) take(p.x, p.y);
    if (r.label) {
      const w = labelWidth(r.whens);
      take(r.label.x - w / 2, r.label.y - LABEL_H / 2, w, LABEL_H);
    }
  }
  if (!Number.isFinite(x1)) x1 = y1 = x2 = y2 = 0;
  const dx = PAD - x1, dy = PAD - y1;
  const shift = (p: Point) => ({ x: p.x + dx, y: p.y + dy });
  for (const [id, at] of nodes) nodes.set(id, shift(at));
  for (const r of routes) {
    r.points = r.points.map(shift);
    if (r.label) r.label = shift(r.label);
  }
  const contentW = x2 - x1 + PAD * 2, contentH = y2 - y1 + PAD * 2;
  void width, void height;
  return {
    direction,
    wrapping,
    width: contentW,
    height: contentH,
    nodes,
    terminals,
    routes,
    fit: Math.min(container.width / contentW, container.height / contentH),
    crowded,
  };
}

interface Box { x: number; y: number; w: number; h: number }
const overlaps = (a: Box, b: Box, margin = 0) =>
  a.x < b.x + b.w + margin && a.x + a.w + margin > b.x &&
  a.y < b.y + b.h + margin && a.y + a.h + margin > b.y;

/**
 * Each label goes on its own route, on the first clear spot: the longest
 * segments first and their middles before their ends, away from every node
 * and every label already down. A route with no clear spot keeps its label at
 * the middle of its longest segment, which is still on its own line.
 */
export function placeLabels(routes: Route[], nodes: Box[]) {
  const placed: Box[] = [];
  let crowded = 0;
  // the longest routes have the most room, so the short ones choose first
  const order = [...routes].sort((a, b) => length(a.points) - length(b.points));
  for (const route of order) {
    const w = labelWidth(route.whens), h = LABEL_H;
    const segments = route.points.slice(1).map((p, i) => [route.points[i], p] as const)
      .sort((a, b) => dist(b[0], b[1]) - dist(a[0], a[1]));
    const clear = (at: Point) => {
      const box = { x: at.x - w / 2, y: at.y - h / 2, w, h };
      return !nodes.some((n) => overlaps(box, n, 4)) && !placed.some((p) => overlaps(box, p, 2));
    };
    const along = (a: Point, b: Point, t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    let spot: Point | undefined;
    // on the line first; failing that, just beside it, touching it, which
    // still reads as that line's label when parallel edges leave no room on
    search: for (const beside of [false, true]) {
      for (const [a, b] of segments) {
        const vertical = Math.abs(a.x - b.x) < Math.abs(a.y - b.y);
        const offsets = !beside
          ? [{ x: 0, y: 0 }]
          : vertical
          ? [{ x: w / 2 + 3, y: 0 }, { x: -(w / 2 + 3), y: 0 }]
          : [{ x: 0, y: -(h / 2 + 3) }, { x: 0, y: h / 2 + 3 }];
        for (const t of SPOTS) {
          for (const o of offsets) {
            const at = along(a, b, t);
            const moved = { x: at.x + o.x, y: at.y + o.y };
            if (clear(moved)) {
              spot = moved;
              break search;
            }
          }
        }
      }
    }
    if (!spot && segments.length) {
      crowded++;
      const [a, b] = segments[0];
      spot = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
    if (!spot) continue;
    route.label = spot;
    placed.push({ x: spot.x - w / 2, y: spot.y - h / 2, w, h });
  }
  return crowded;
}
/** middle first, then outwards in small steps */
const SPOTS = [0.5, ...Array.from({ length: 11 }, (_, i) => (i + 1) * 0.04).flatMap((d) => [0.5 - d, 0.5 + d])];
const dist = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);
const length = (points: Point[]) =>
  points.slice(1).reduce((sum, p, i) => sum + dist(points[i], p), 0);

const CANDIDATES: [Direction, Wrapping, number][] = [
  ["DOWN", "OFF", 1],
  ["RIGHT", "OFF", 1],
];
/** below this a node's text stops being readable */
const READABLE = 0.85;

/**
 * Left-to-right when the whole graph fits at a readable zoom; otherwise
 * top-down, scored on its width alone, since its height is what scrolling is
 * for. A top-down graph too wide to read is the one case left-to-right can
 * still win, on its height.
 */
export async function layoutWorkflow(
  workflow: WorkflowDef,
  container: { width: number; height: number },
): Promise<{ best: Layout; all: Layout[] }> {
  const settled = await Promise.allSettled(
    CANDIDATES.map(([d, w, k]) =>
      runOne(workflow, d, w, container, (container.width / container.height) * k)
    ),
  );
  const all = settled.flatMap((s) => s.status === "fulfilled" ? [s.value] : []);
  if (!all.length) throw (settled[0] as PromiseRejectedResult).reason;
  const across = (l: Layout) =>
    l.direction === "DOWN" ? container.width / l.width : container.height / l.height;
  const right = all.find((l) => l.direction === "RIGHT");
  const down = all.find((l) => l.direction === "DOWN");
  if (right && right.fit >= READABLE && (!down || down.fit < READABLE || right.fit > down.fit)) {
    return { best: right, all };
  }
  // a pane scrolls down far more naturally than sideways, so top-down holds
  // until its width alone would push the text below legible
  if (down && (across(down) >= 0.6 || !right)) return { best: down, all };
  return { best: right ?? all[0], all };
}

/** an orthogonal polyline with its corners rounded off */
export function roundedPath(points: Point[], radius = 7) {
  if (points.length < 2) return "";
  const r1 = (n: number) => Math.round(n * 10) / 10;
  let d = `M${r1(points[0].x)},${r1(points[0].y)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1], at = points[i], next = points[i + 1];
    const inLen = Math.hypot(at.x - prev.x, at.y - prev.y);
    const outLen = Math.hypot(next.x - at.x, next.y - at.y);
    const r = Math.min(radius, inLen / 2, outLen / 2);
    if (r < 0.5) {
      d += ` L${r1(at.x)},${r1(at.y)}`;
      continue;
    }
    const a = { x: at.x - ((at.x - prev.x) / inLen) * r, y: at.y - ((at.y - prev.y) / inLen) * r };
    const b = { x: at.x + ((next.x - at.x) / outLen) * r, y: at.y + ((next.y - at.y) / outLen) * r };
    d += ` L${r1(a.x)},${r1(a.y)} Q${r1(at.x)},${r1(at.y)} ${r1(b.x)},${r1(b.y)}`;
  }
  const last = points.at(-1)!;
  return `${d} L${r1(last.x)},${r1(last.y)}`;
}
