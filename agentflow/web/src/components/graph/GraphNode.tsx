import { Handle, type Node, type NodeProps, Position } from "@xyflow/react";
import { ArrowUpRight, Clock, MessagesSquare } from "lucide-react";
import { memo } from "react";
import { cn } from "@/lib/utils";
import { type Tone, toneBg, toneText } from "@/lib/status";
import { NODE_H, NODE_W, TERM_H, TERM_W } from "./layout";

export type WorkflowNodeData = {
  name: string;
  kind: string;
  /** the conversation its turns continue; undefined when each visit starts a new one */
  thread?: string;
  /** shares that conversation with the selected node */
  linked: boolean;
  /** the tooltip: the kind spelled out, and what the node is for */
  title: string;
  words: string;
  tone: Tone;
  count: number;
  wait: boolean;
  external: boolean;
  running: boolean;
  selected: boolean;
  /** tones of the last few visits, only when they differ */
  ticks: Tone[];
  vertical: boolean;
  /** something else is hovered and this is not next to it */
  dim?: boolean;
};
export type WorkflowNodeType = Node<WorkflowNodeData, "workflow">;

export type TerminalData = { label: string; tone: Tone; vertical: boolean; dim?: boolean };
export type TerminalNodeType = Node<TerminalData, "terminal">;

/**
 * Edges carry their own routes from the layout, so these handles are only
 * React Flow's anchor for an edge that has to be redrawn after a drag; they
 * are invisible either way.
 */
const Anchors = ({ vertical }: { vertical: boolean }) => (
  <>
    <Handle
      type="target"
      position={vertical ? Position.Top : Position.Left}
      className="!pointer-events-none !opacity-0"
      isConnectable={false}
    />
    <Handle
      type="source"
      position={vertical ? Position.Bottom : Position.Right}
      className="!pointer-events-none !opacity-0"
      isConnectable={false}
    />
  </>
);

export const WorkflowNodeView = memo(({ data }: NodeProps<WorkflowNodeType>) => (
  <div
    title={data.title}
    style={{ width: NODE_W, height: NODE_H }}
    className={cn(
      "group flex flex-col justify-center gap-0.5 border bg-card text-card-foreground shadow-xs transition-[box-shadow,border-color]",
      data.wait ? "rounded-full border-dashed px-6" : "rounded-xl px-3.5",
      data.wait && data.tone === "park" && "border-st-park/60 bg-st-park-soft",
      data.wait && data.tone === "you" && "border-st-you/60 bg-st-you-soft",
      !data.wait && "border-border hover:border-foreground/25",
      data.running && "ring-2 ring-st-run/45 animate-[pulse-ring_2s_ease-in-out_infinite]",
      data.linked && "border-st-brand/60 ring-2 ring-st-brand/20",
      data.selected && "border-foreground/70 ring-2 ring-foreground/15",
      "transition-opacity",
      data.dim && "opacity-35",
    )}
  >
    <div className="flex h-6 min-w-0 items-center gap-2">
      {data.wait
        ? <Clock className={cn("size-4 shrink-0", toneText[data.tone])} strokeWidth={2.25} />
        : (
          <span className="flex size-4 shrink-0 items-center justify-center">
            <span
              className={cn(
                "size-2 rounded-full",
                toneBg[data.tone],
                data.running && "animate-pulse",
              )}
            />
          </span>
        )}
      <span className="min-w-0 truncate text-[15px] leading-6 font-semibold">{data.name}</span>
      {data.external && (
        <span
          title="Effects outside the workspace: a push, a PR, a deploy"
          className="flex h-[18px] shrink-0 items-center gap-0.5 rounded-sm bg-st-you-soft px-1 text-[11px] leading-4 font-semibold tracking-wide text-st-you uppercase"
        >
          <ArrowUpRight className="size-3" strokeWidth={2.5} />ext
        </span>
      )}
      <span className="flex-1" />
      {data.count > 0 && (
        <span className="shrink-0 font-mono text-xs leading-6 text-muted-foreground tabular-nums">
          ×{data.count}
        </span>
      )}
    </div>
    {!data.wait && (
      <div className="flex h-5 min-w-0 items-center gap-2 pl-6">
        <span className="shrink-0 text-[13px] leading-5 text-muted-foreground">{data.kind}</span>
        {data.thread
          ? (
            <span
              title={`Continues the ${data.thread} conversation`}
              className={cn(
                "flex h-[18px] min-w-0 items-center gap-1 rounded-sm px-1 text-[11px] leading-4 font-medium",
                data.linked || data.selected ? "bg-st-brand-soft text-st-brand" : "bg-muted text-muted-foreground",
              )}
            >
              <MessagesSquare className="size-3 shrink-0" strokeWidth={2.25} />
              <span className="truncate">{data.thread}</span>
            </span>
          )
          : data.kind !== "shell" && (
            <span className="min-w-0 truncate text-[13px] leading-5 text-muted-foreground/70">· fresh each visit</span>
          )}
        <span className="flex-1" />
        {data.ticks.length > 0 && (
          <span className="flex shrink-0 items-center gap-[2px]" aria-hidden>
            {data.ticks.map((tone, i) => (
              <span key={i} className={cn("size-1.5 rounded-[1px]", toneBg[tone])} />
            ))}
          </span>
        )}
      </div>
    )}
    <div
      className={cn(
        "h-5 truncate pl-6 text-[13px] leading-5 font-medium",
        toneText[data.tone],
      )}
    >
      {data.words}
    </div>
    <Anchors vertical={data.vertical} />
  </div>
));

export const TerminalNodeView = memo(({ data }: NodeProps<TerminalNodeType>) => (
  <div
    style={{ width: TERM_W, height: TERM_H }}
    className={cn(
      "flex items-center justify-center gap-1.5 rounded-full border border-dashed bg-muted/60 text-[13px] leading-none font-medium transition-opacity",
      toneText[data.tone],
      data.dim && "opacity-35",
    )}
  >
    <span className={cn("size-1.5 rounded-full", toneBg[data.tone])} />
    {data.label}
    <Anchors vertical={data.vertical} />
  </div>
));

export type ForkGroupData = {
  label: string;
  /** branches still running, of how many */
  running: number;
  branches: number;
  width: number;
  height: number;
};
export type ForkGroupType = Node<ForkGroupData, "forkGroup">;

/**
 * The box behind a fork's branches. Drawn from the laid-out positions rather
 * than by the layout itself, so it never moves a node; it is decoration and
 * takes no pointer events.
 */
export const ForkGroupView = memo(({ data }: NodeProps<ForkGroupType>) => (
  <div
    style={{ width: data.width, height: data.height }}
    className={cn(
      "pointer-events-none rounded-2xl border border-dashed bg-muted/30",
      data.running ? "border-st-run/50" : "border-border",
    )}
  >
    <div className="flex h-6 items-center gap-1.5 px-3 text-[12px] leading-6 font-medium text-muted-foreground">
      <span className="truncate">{data.label}</span>
      <span className="shrink-0 tabular-nums">
        · {data.running ? `${data.running}/${data.branches} running` : `${data.branches} at once`}
      </span>
    </div>
  </div>
));
