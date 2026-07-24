import { useState } from "react";
import { execOf, outcomeTone, toneText } from "@/lib/status";
import type { BranchResult, TallyRow, TaskRecord, WorkflowNode } from "@/lib/types";
import { cn } from "@/lib/utils";

/**
 * What a join or a vote decided, above the node's visits. The visits already
 * show each run's raw output; this is the part that is hard to read out of it:
 * who voted what on which finding, and what each branch of a fork ended on.
 */
export function PanelView({ task, node, onSelect }: {
  task: TaskRecord;
  node: WorkflowNode;
  onSelect?: (id: string) => void;
}) {
  const exec = execOf(node);
  const runs = task.runs.filter((r) => r.node === node.id && r.data !== undefined);
  const run = runs.at(-1);
  if (!run) return null;
  if (exec === "reduce" && node.reduce?.fn === "vote") {
    const rowsOf = (r: typeof run) => (r.data as { tally?: TallyRow[] } | undefined)?.tally ?? [];
    // a clean last round has nothing to show; the round that was argued over
    // is usually the one worth reading, so fall back to it
    const voted = [...runs].reverse().find((r) => rowsOf(r).length > 0);
    if (!rowsOf(run).length && voted) {
      return (
        <>
          <Tally rows={[]} visit={run.visit} />
          <Tally rows={rowsOf(voted)} visit={voted.visit} />
        </>
      );
    }
    return <Tally rows={rowsOf(run)} visit={run.visit} />;
  }
  if (exec === "join") {
    const data = run.data as { order?: string[]; branches?: Record<string, BranchResult> } | undefined;
    return <Branches order={data?.order ?? []} branches={data?.branches ?? {}} visit={run.visit} onSelect={onSelect} />;
  }
  return null;
}

const voteTone: Record<string, string> = {
  uphold: "text-st-ok",
  reject: "text-st-fail",
  withdraw: "text-muted-foreground",
};

function Tally({ rows, visit }: { rows: TallyRow[]; visit: number }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!rows.length) {
    return (
      <section className="border-b px-4 py-3 text-sm text-muted-foreground">
        Round {visit}: no blocking findings, so there was nothing to vote on.
      </section>
    );
  }
  const members = [...new Set(rows.flatMap((r) => [r.member, ...Object.keys(r.votes)]))];
  return (
    <section className="border-b px-4 py-3">
      <div className="mb-2 text-xs font-medium text-muted-foreground">
        Round {visit} · {rows.filter((r) => r.outcome === "blocks").length} of {rows.length} findings upheld
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-[13px]">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="py-1 pr-2 font-medium">Finding</th>
              {members.map((m) => <th key={m} className="px-1.5 py-1 font-medium whitespace-nowrap">{m.replace(/^rev-/, "")}</th>)}
              <th className="py-1 pl-1.5 font-medium">Outcome</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t align-top">
                <td className="w-1/2 min-w-40 py-1.5 pr-2">
                  <span className="font-mono text-xs text-muted-foreground">{r.id}</span>{" "}
                  <span className="break-words">{r.text}</span>
                  <div className="text-xs text-muted-foreground">raised by {r.member.replace(/^rev-/, "")}</div>
                  {open?.startsWith(`${r.id}|`) && (
                    <div className="mt-1 border-l-2 pl-2 text-xs whitespace-pre-wrap">
                      {r.votes[open.slice(r.id.length + 1)]?.reason}
                    </div>
                  )}
                </td>
                {members.map((m) => {
                  const v = r.votes[m];
                  return (
                    <td key={m} className="px-1.5 py-1.5 whitespace-nowrap">
                      {v
                        ? (
                          <button
                            type="button"
                            title={v.reason}
                            onClick={() => setOpen(open === `${r.id}|${m}` ? null : `${r.id}|${m}`)}
                            className={cn("underline decoration-dotted underline-offset-2", voteTone[v.vote] ?? "text-st-run")}
                          >
                            {v.vote}
                          </button>
                        )
                        : <span className="text-muted-foreground">—</span>}
                    </td>
                  );
                })}
                <td className="py-1.5 pl-1.5 whitespace-nowrap">
                  <span className={r.outcome === "blocks" ? "text-st-fail" : "text-muted-foreground"}>
                    {r.outcome === "merged" ? `merged into ${r.mergedInto}` : r.outcome === "blocks" ? "blocks" : "remark"}
                  </span>
                  {r.outcome !== "merged" && (
                    <span className="ml-1 text-xs text-muted-foreground tabular-nums">{r.upheld}/{r.panel}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Branches({ order, branches, visit, onSelect }: {
  order: string[];
  branches: Record<string, BranchResult>;
  visit: number;
  onSelect?: (id: string) => void;
}) {
  return (
    <section className="border-b px-4 py-3">
      <div className="mb-2 text-xs font-medium text-muted-foreground">Visit {visit} · what each branch ended on</div>
      <div className="flex flex-col gap-1 text-[13px]">
        {order.map((head) => {
          const b = branches[head];
          return (
            <div key={head} className="flex min-w-0 items-baseline gap-2">
              <button
                type="button"
                className="shrink-0 font-mono text-xs hover:underline"
                onClick={() => onSelect?.(b?.node ?? head)}
              >
                {b?.node ?? head}
              </button>
              <span className={cn("shrink-0", b ? toneText[outcomeTone(b.label)] : "text-muted-foreground")}>
                {b?.label ?? "did not finish"}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}
