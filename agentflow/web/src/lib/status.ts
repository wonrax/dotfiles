import type { NodeRun, TaskRecord, TaskSummary, WorkflowNode } from "./types";
import { formatDuration, inTime } from "./format";

/**
 * One meaning per colour, everywhere: blue is working, orange is waiting on a
 * person, red is broken, green is done, grey is idle on purpose. The tokens
 * live in index.css as --st-*.
 */
export type Tone = "run" | "park" | "you" | "ok" | "fail" | "idle" | "brand";

/** A task waiting on a person is the one state nothing else will clear. */
export const needsYou = (task: Pick<TaskSummary, "status" | "waitingOn" | "attention">) =>
  Boolean(task.attention) ||
  (task.status === "waiting" &&
    (task.waitingOn === "human" || task.waitingOn === "budget" || task.waitingOn === "blocked" ||
      task.waitingOn === "disk"));

export const needsAttention = (task: TaskSummary) => task.status === "failed" || needsYou(task);

export const taskTone = (task: Pick<TaskSummary, "status" | "waitingOn" | "attention">): Tone =>
  needsYou(task)
    ? "you"
    : task.status === "running" || task.status === "starting"
    ? "run"
    : task.status === "succeeded"
    ? "ok"
    : task.status === "failed"
    ? "fail"
    : task.status === "waiting"
    ? "park"
    : "idle";

/** outcomes that say nothing happened recede so the ones that matter stand out */
export const QUIET = new Set(["idle", "tick", "due", "awaiting"]);

export const outcomeTone = (status: string): Tone =>
  ["ok", "approve", "pass", "succeeded"].includes(status)
    ? "ok"
    : status === "fail" || status === "failed"
    ? "fail"
    : ["request_changes", "changes", "waiting-you"].includes(status)
    ? "you"
    : status === "running"
    ? "run"
    : status === "waiting"
    ? "park"
    : status === "cancelled" || QUIET.has(status)
    ? "idle"
    : "brand";

export const outcomeRank = (status: string) =>
  status === "fail"
    ? 4
    : ["request_changes", "changes"].includes(status)
    ? 3
    : status === "running"
    ? 2.5
    : QUIET.has(status) || status === "cancelled"
    ? 0
    : 2;

/** text colour class per tone */
export const toneText: Record<Tone, string> = {
  run: "text-st-run",
  park: "text-st-park",
  you: "text-st-you",
  ok: "text-st-ok",
  fail: "text-st-fail",
  idle: "text-muted-foreground",
  brand: "text-st-brand",
};
/** solid fill class per tone, for dots and ticks */
export const toneBg: Record<Tone, string> = {
  run: "bg-st-run",
  park: "bg-st-park",
  you: "bg-st-you",
  ok: "bg-st-ok",
  fail: "bg-st-fail",
  idle: "bg-st-idle",
  brand: "bg-st-brand",
};
/** the colour itself, for things painted outside CSS classes (the minimap) */
export const toneVar = (tone: Tone) => `var(--st-${tone})`;
/** soft badge class per tone */
export const toneSoft: Record<Tone, string> = {
  run: "bg-st-run-soft text-st-run border-transparent",
  park: "bg-st-park-soft text-st-park border-transparent",
  you: "bg-st-you-soft text-st-you border-transparent",
  ok: "bg-st-ok-soft text-st-ok border-transparent",
  fail: "bg-st-fail-soft text-st-fail border-transparent",
  idle: "bg-muted text-muted-foreground border-transparent",
  brand: "bg-st-brand-soft text-st-brand border-transparent",
};

export const execOf = (node: WorkflowNode) =>
  node.exec ?? (node.type === "shell" ? "shell" : "claude");

/** a wait node's purpose in its spec's own words, short enough for one line */
export function waitKind(node: WorkflowNode) {
  const spec = node.wait ?? {};
  if (spec.ask) return "gate · asks you";
  const parts: string[] = [];
  const kinds = spec.on ?? [];
  if (kinds.length) {
    parts.push(kinds.length <= 2 ? kinds.map((t) => t.kind).join("/") : `${kinds.length} events`);
  }
  if (spec.after) parts.push(`${spec.after.min}${spec.after.max ? `→${spec.after.max}` : ""}`);
  return parts.length ? `wait · ${parts.join(" · ")}` : "wait";
}

/**
 * The conversation a node's turns continue, or undefined when every visit
 * starts a new one. Mirrors the daemon's normalizeNode: a legacy
 * `type: "agent"` node with no exec is on "coder" without saying so.
 */
export function sessionOf(node: WorkflowNode): string | undefined {
  const exec = execOf(node);
  if (exec === "wait" || exec === "shell" || exec === "fork" || exec === "join" || exec === "reduce") {
    return undefined;
  }
  const legacy = !node.exec && (node.type ?? "agent") === "agent" &&
    (node as { resume?: boolean }).resume !== false;
  const key = node.session ?? (legacy ? "coder" : "none");
  return key === "none" ? undefined : key;
}

/** the other nodes whose turns land in the same conversation as this one */
export function threadMates(nodes: WorkflowNode[], node: WorkflowNode) {
  const key = sessionOf(node);
  return key ? nodes.filter((n) => n.id !== node.id && sessionOf(n) === key) : [];
}

/** what kind of step a node is; which conversation it runs in is `sessionOf` */
export function nodeKind(node: WorkflowNode) {
  const exec = execOf(node);
  if (exec === "wait") return waitKind(node);
  if (exec === "shell") return "shell";
  if (exec === "fork") return "fork · runs branches at once";
  if (exec === "join") {
    const w = node.join?.wait ?? "all";
    return `join · ${w === "all" ? "waits for all" : w === "any" ? "first to finish" : `quorum of ${w.quorum}`}`;
  }
  if (exec === "reduce") return `reduce · ${node.reduce?.fn ?? "?"}`;
  return exec;
}

/** a node's conversation in words */
export function conversationWords(node: WorkflowNode) {
  const key = sessionOf(node);
  return key ? `continues the ${key} conversation` : "new conversation each visit";
}

export function nodeKindFull(node: WorkflowNode) {
  const exec = execOf(node);
  if (exec === "shell" || exec === "fork" || exec === "join" || exec === "reduce") return nodeKind(node);
  if (exec !== "wait") return `${nodeKind(node)} · ${conversationWords(node)}`;
  const spec = node.wait ?? {};
  const parts: string[] = [];
  if (spec.ask) parts.push(`asks: ${spec.ask}`);
  if (spec.on?.length) parts.push(`wakes on ${spec.on.map((t) => `${t.kind}→${t.label}`).join(", ")}`);
  if (spec.after) {
    parts.push(
      `timer ${spec.after.min}${spec.after.max ? ` growing to ${spec.after.max}` : ""}→${
        spec.after.label ?? "tick"
      }`,
    );
  }
  if (spec.settle) parts.push(`settles ${spec.settle}`);
  return parts.join(" · ");
}

export function runsByNode(task: TaskRecord) {
  const byNode = new Map<string, NodeRun[]>();
  for (const run of task.runs ?? []) {
    let list = byNode.get(run.node);
    if (!list) byNode.set(run.node, list = []);
    list.push(run);
  }
  return byNode;
}

/** a parked task's position is the node it is parked at, which no run records yet */
export function nodeState(task: TaskRecord, nodeId: string, byNode: Map<string, NodeRun[]>) {
  if (task.status === "waiting" && task.wait?.node === nodeId) return "waiting";
  return byNode.get(nodeId)?.at(-1)?.status ?? "awaiting";
}

export const nodeStateTone = (task: TaskRecord, state: string): Tone =>
  state === "waiting"
    ? task.wait?.reason === "human" || task.wait?.reason === "blocked" ? "you" : "park"
    : state === "awaiting"
    ? "idle"
    : outcomeTone(state);

/** what a node's last run said, in the words a person would use */
export function stateWords(task: TaskRecord, state: string, runs: NodeRun[]) {
  if (state === "running") {
    const run = runs.at(-1);
    return run?.startedAt
      ? `running · ${formatDuration(Date.now() - new Date(run.startedAt).getTime())}`
      : "running";
  }
  if (state === "waiting") {
    if (task.wait?.reason === "human") return "waiting for you";
    if (task.wait?.reason === "blocked") return "blocked on you";
    return task.wait?.until ? `parked · ${inTime(task.wait.until).replace(/^in /, "")}` : "parked";
  }
  if (state === "awaiting") return runs.length ? "queued" : "not reached";
  if (state === "request_changes") return "changes requested";
  if (state === "cancelled") return "stopped";
  return state;
}
