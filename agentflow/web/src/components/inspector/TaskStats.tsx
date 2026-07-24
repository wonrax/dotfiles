import type { ReactNode } from "react";
import { useNow } from "@/hooks/useNow";
import type { TaskRecord } from "@/lib/types";
import { fmtTokens, formatDuration, formatMoney } from "@/lib/format";
import { outcomeTone } from "@/lib/status";

const SETTLED = new Set(["succeeded", "failed", "stopped"]);

interface NodeStat {
  node: string;
  visits: number;
  costUsd: number;
  ms: number;
  output: number;
  failed: number;
}

const ms = (from: string, to?: string) => Math.max(0, new Date(to ?? Date.now()).getTime() - new Date(from).getTime());

function Tile({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-md bg-muted/60 px-2.5 py-2">
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className="font-mono text-sm tabular-nums">{value}</span>
      {hint && <span className="text-sm text-muted-foreground">{hint}</span>}
    </div>
  );
}

export function TaskStats({ task }: { task: TaskRecord }) {
  useNow();
  const runs = task.runs;
  const sum = (f: (r: (typeof runs)[number]) => number | undefined) => runs.reduce((a, r) => a + (f(r) ?? 0), 0);

  const cost = sum((r) => r.llm?.costUsd);
  const compactUsd = sum((r) => r.llm?.idleCompactUsd);
  const input = sum((r) => r.llm?.inputTokens);
  const output = sum((r) => r.llm?.outputTokens);
  const cacheRead = sum((r) => r.llm?.cacheRead);
  const cacheWrite = sum((r) => r.llm?.cacheWrite);
  const prompt = input + cacheRead + cacheWrite;
  const turns = sum((r) => r.llm?.turns);
  const apiMs = sum((r) => r.llm?.apiMs);
  const subagents = sum((r) => r.llm?.subagents);
  const busyMs = sum((r) => ms(r.startedAt, r.finishedAt));
  const lastEnd = runs.reduce<string | undefined>(
    (a, r) => (r.finishedAt && (!a || r.finishedAt > a) ? r.finishedAt : a),
    undefined,
  );
  const wallMs = ms(task.createdAt, SETTLED.has(task.status) ? lastEnd : undefined);
  const agentRuns = runs.filter((r) => r.llm);
  const failed = runs.filter((r) => outcomeTone(r.status) === "fail").length;
  const escalations = task.escalations ?? [];
  const open = escalations.filter((e) => !e.resolved).length;

  const byNode = new Map<string, NodeStat>();
  for (const r of runs) {
    const s = byNode.get(r.node) ?? { node: r.node, visits: 0, costUsd: 0, ms: 0, output: 0, failed: 0 };
    s.visits++;
    s.costUsd += r.llm?.costUsd ?? 0;
    s.ms += ms(r.startedAt, r.finishedAt);
    s.output += r.llm?.outputTokens ?? 0;
    if (outcomeTone(r.status) === "fail") s.failed++;
    byNode.set(r.node, s);
  }
  const nodes = [...byNode.values()].sort((a, b) => b.costUsd - a.costUsd || b.ms - a.ms);
  const maxCost = Math.max(...nodes.map((n) => n.costUsd), 0);

  const sessions = Object.entries(
    task.sessions as Record<string, { nodes?: string[]; contextTokens?: number; compactedAt?: string; lastTurnAt?: string }>,
  );

  return (
    <section className="@container flex flex-col gap-2">
      <h3 className="text-sm font-medium">Statistics</h3>
      <div className="grid grid-cols-2 gap-1.5 @sm:grid-cols-3">
        <Tile
          label="LLM spend"
          value={formatMoney(cost)}
          hint={compactUsd ? `${formatMoney(compactUsd)} on idle compaction` : task.request.maxCostUsd
            ? `${Math.round((cost / task.request.maxCostUsd) * 100)}% of $${task.request.maxCostUsd} cap`
            : undefined}
        />
        <Tile label="Wall clock" value={formatDuration(wallMs) || "—"} hint={SETTLED.has(task.status) ? "created → last run" : "so far"} />
        <Tile
          label="Running"
          value={formatDuration(busyMs) || "—"}
          hint={wallMs ? `${Math.round((busyMs / wallMs) * 100)}% of wall clock` : undefined}
        />
        <Tile label="Visits" value={runs.length} hint={failed ? `${failed} failed` : `${agentRuns.length} by agents`} />
        <Tile label="Agent turns" value={turns || "—"} hint={subagents ? `${subagents} subagents` : undefined} />
        <Tile
          label="API time"
          value={formatDuration(apiMs) || "—"}
          hint="subagents add up in parallel"
        />
        <Tile label="Prompt tokens" value={prompt ? fmtTokens(prompt) : "—"} hint={prompt ? `${Math.round((cacheRead / prompt) * 100)}% cache hits` : undefined} />
        <Tile
          label="Output tokens"
          value={output ? fmtTokens(output) : "—"}
          hint={cacheWrite ? `${fmtTokens(cacheWrite)} cache writes` : undefined}
        />
        <Tile label="Events" value={task.seq} hint={escalations.length ? `${escalations.length} escalations, ${open} open` : undefined} />
      </div>

      {nodes.length > 0 && (
        <div className="overflow-hidden rounded-md border text-sm">
          <div className="grid grid-cols-[1fr_auto_auto_auto] gap-x-3 bg-muted/60 px-2.5 py-1 text-muted-foreground">
            <span>node</span>
            <span className="text-right">visits</span>
            <span className="w-14 text-right">time</span>
            <span className="w-14 text-right">cost</span>
          </div>
          {nodes.map((n) => (
            <div key={n.node} className="relative grid grid-cols-[1fr_auto_auto_auto] gap-x-3 border-t px-2.5 py-1 font-mono tabular-nums">
              {maxCost > 0 && (
                <div
                  className="absolute inset-y-0 left-0 bg-st-brand-soft"
                  style={{ width: `${(n.costUsd / maxCost) * 100}%` }}
                />
              )}
              <span className="relative truncate">{n.node}</span>
              <span className="relative text-right">
                {n.visits}
                {n.failed ? <span className="text-st-fail"> ({n.failed}✗)</span> : null}
              </span>
              <span className="relative w-14 text-right">{formatDuration(n.ms)}</span>
              <span className="relative w-14 text-right">{formatMoney(n.costUsd)}</span>
            </div>
          ))}
        </div>
      )}

      {sessions.length > 0 && (
        <div className="overflow-hidden rounded-md border text-sm">
          <div className="grid grid-cols-[auto_1fr_auto] gap-x-3 bg-muted/60 px-2.5 py-1 text-muted-foreground">
            <span>conversation</span>
            <span>nodes</span>
            <span className="text-right">context</span>
          </div>
          {sessions.map(([key, s]) => (
            <div key={key} className="grid grid-cols-[auto_1fr_auto] gap-x-3 border-t px-2.5 py-1 font-mono">
              <span>{key}</span>
              <span className="truncate text-muted-foreground">{s.nodes?.join(", ") ?? ""}</span>
              <span className="text-right tabular-nums" title={s.compactedAt ? `compacted ${new Date(s.compactedAt).toLocaleString()}` : undefined}>
                {s.contextTokens ? fmtTokens(s.contextTokens) : "—"}
                {s.compactedAt ? " ⇣" : ""}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
