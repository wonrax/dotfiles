import type { WorkflowDef } from "./types";

/** one fork, its join, and the nodes of each branch; mirrors `forkScopes` in src/workflows.ts */
export interface ForkScope {
  fork: string;
  join: string;
  branches: { head: string; nodes: Set<string> }[];
}

/**
 * A branch is everything reachable from its head without passing through the
 * fork's join. The daemon validates the structure; this only reads it back for
 * drawing, so a malformed graph simply draws no group.
 */
export function forkScopes(wf: WorkflowDef): ForkScope[] {
  const out: ForkScope[] = [];
  for (const n of wf.nodes) {
    if (n.exec !== "fork" || !n.fork?.join) continue;
    const join = n.fork.join;
    const heads = [...new Set(wf.edges.filter((e) => e.from === n.id).map((e) => e.to))];
    out.push({
      fork: n.id,
      join,
      branches: heads.map((head) => {
        const nodes = new Set<string>();
        const queue = [head];
        while (queue.length) {
          const id = queue.shift()!;
          if (id === join || id.startsWith("@") || nodes.has(id)) continue;
          nodes.add(id);
          for (const e of wf.edges) if (e.from === id) queue.push(e.to);
        }
        return { head, nodes };
      }),
    });
  }
  return out;
}
