import type { TaskEvent, TaskRecord, WorkflowNode } from "./types";

const AGENT_EXECS = new Set(["claude", "codex", "copilot"]);
const listens = (n: WorkflowNode) =>
  (n.exec === undefined ? n.type !== "shell" : AGENT_EXECS.has(n.exec)) && (n.events ?? n.notes) !== false;

export interface Recipient {
  node: string;
  /** the run whose prompt, or mid-turn hook, carried it; or the node sharing its thread that did */
  via?: { node: string; visit: number };
}

export type Delivery =
  /** for the operator, not for an agent: an escalation and whether it was answered */
  | { kind: "operator"; answered?: { at: string; note?: string } }
  /** a later event saying the same thing replaced it before anyone was shown it */
  | { kind: "superseded"; by: number }
  /** addressed to nodes that never take events (shell, wait), or to no node at all */
  | { kind: "none" }
  | { kind: "agents"; state: "full" | "partial" | "pending"; recipients: Recipient[] };

/**
 * Who each event was meant for and who actually got it, worked out from what
 * the runs recorded. Mirrors the engine's selection (model.ts selectEvents):
 * an agent node that listens, is named or reached by `*`, did not send it, and
 * does not filter its kind out. Nodes on one persistent thread count as one
 * reader: whatever one of them was shown is in the thread the others continue.
 */
export function deliveries(task: TaskRecord, events: TaskEvent[]): Map<number, Delivery> {
  const nodes = task.workflow.nodes;
  const thread = (id: string) => nodes.find((n) => n.id === id)?.session ?? `node:${id}`;
  const got = new Map<number, Map<string, { node: string; visit: number }>>();
  const mark = (seq: number, node: string, visit: number) => {
    const m = got.get(seq) ?? new Map();
    if (!m.has(thread(node))) m.set(thread(node), { node, visit });
    got.set(seq, m);
  };
  for (const run of task.runs ?? []) {
    if (run.received) for (const seq of run.received) mark(seq, run.node, run.visit);
    else if (run.events) {
      const [lo, hi] = run.events;
      for (const ev of events) {
        if (ev.seq < lo || ev.seq > hi || ev.to === undefined || ev.from === run.node) continue;
        const to = Array.isArray(ev.to) ? ev.to : [ev.to];
        if (to.includes("*") || to.includes(run.node)) mark(ev.seq, run.node, run.visit);
      }
    }
  }
  const escalations = new Map((task.escalations ?? []).map((e) => [e.seq, e]));
  // the newest seq per key, so an older restatement knows what replaced it
  const latestByKey = new Map<string, number>();
  for (const ev of events) if (ev.key !== undefined) latestByKey.set(ev.key, ev.seq);

  const out = new Map<number, Delivery>();
  for (const ev of events) {
    if (ev.to === undefined) continue;
    const to = Array.isArray(ev.to) ? ev.to : [ev.to];
    if (to.includes("operator") || ev.kind === "escalation") {
      const esc = escalations.get(ev.seq);
      // deno-lint-ignore no-explicit-any
      const r = esc?.resolved as any;
      out.set(ev.seq, { kind: "operator", answered: r ? { at: r.at, note: r.note } : undefined });
      continue;
    }
    const meant = nodes.filter((n) =>
      listens(n) && (to.includes("*") || to.includes(n.id)) && n.id !== ev.from &&
      !(n.accepts && !n.accepts.includes(ev.kind)) && !(n.ignores ?? []).includes(ev.kind)
    );
    const seen = got.get(ev.seq);
    if (!meant.length) {
      out.set(ev.seq, { kind: "none" });
      continue;
    }
    const newer = ev.key !== undefined ? latestByKey.get(ev.key) : undefined;
    if (!seen?.size && newer !== undefined && newer !== ev.seq) {
      out.set(ev.seq, { kind: "superseded", by: newer });
      continue;
    }
    const recipients = meant.map((n) => ({ node: n.id, via: seen?.get(thread(n.id)) }));
    const n = recipients.filter((r) => r.via).length;
    out.set(ev.seq, {
      kind: "agents",
      state: n === recipients.length ? "full" : n ? "partial" : "pending",
      recipients,
    });
  }
  return out;
}
