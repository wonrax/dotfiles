import {
  BaseEdge,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getSmoothStepPath,
} from "@xyflow/react";
import { memo } from "react";
import { cn } from "@/lib/utils";
import { LABEL_H, type Point, roundedPath } from "./layout";

export type RoutedEdgeData = {
  points: Point[];
  label?: Point;
  text?: string;
  taken: boolean;
  active: boolean;
  /** an end was dragged off the spot the route was computed for */
  stale: boolean;
  markers: { idle: string; taken: string; run: string };
  /** a node is hovered and this edge does not touch it */
  dim?: boolean;
  /** a node is hovered and this edge does touch it */
  lit?: boolean;
};
export type RoutedEdgeType = Edge<RoutedEdgeData, "routed">;

/**
 * An edge drawn along the route the layout computed. Once either end has
 * been dragged that route points at empty space, so the edge falls back to a
 * plain stepped path between the handles until the arrangement is reset.
 */
export const RoutedEdge = memo((props: EdgeProps<RoutedEdgeType>) => {
  const data = props.data!;
  let path: string, label = data.label;
  if (data.stale || data.points.length < 2) {
    const [d, lx, ly] = getSmoothStepPath({
      sourceX: props.sourceX,
      sourceY: props.sourceY,
      sourcePosition: props.sourcePosition,
      targetX: props.targetX,
      targetY: props.targetY,
      targetPosition: props.targetPosition,
      borderRadius: 7,
      offset: 18,
    });
    path = d;
    label = { x: lx, y: ly };
  } else {
    path = roundedPath(data.points);
  }
  const marker = data.active ? data.markers.run : data.taken ? data.markers.taken : data.markers.idle;
  return (
    <>
      <BaseEdge
        id={props.id}
        path={path}
        markerEnd={`url(#${marker})`}
        interactionWidth={0}
        className={cn(data.active && "af-edge-active")}
        style={{
          stroke: data.active
            ? "var(--st-run)"
            : data.taken
            ? "color-mix(in oklab, var(--foreground) 72%, transparent)"
            : "color-mix(in oklab, var(--muted-foreground) 55%, transparent)",
          strokeWidth: data.active || data.lit ? 2 : data.taken ? 1.6 : 1.3,
          opacity: data.dim ? 0.18 : 1,
          transition: "opacity 120ms",
          strokeDasharray: data.active ? "6 4" : data.taken ? undefined : "4 4",
        }}
      />
      {data.text && label && (
        <EdgeLabelRenderer>
          <div
            className={cn(
              "nodrag nopan pointer-events-none absolute flex items-center rounded-full border px-2 font-mono text-xs whitespace-nowrap",
              data.active
                ? "border-st-run/40 bg-st-run-soft text-st-run"
                : data.taken
                ? "border-border bg-background text-foreground"
                : "border-dashed border-border bg-background/90 text-muted-foreground",
            )}
            style={{
              opacity: data.dim ? 0.25 : 1,
              height: LABEL_H,
              transform: `translate(-50%, -50%) translate(${label.x}px, ${label.y}px)`,
            }}
          >
            {data.text}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});
