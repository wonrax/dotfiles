import type { ReactNode } from "react";
import type { ExposedMount, TaskRecord } from "@/lib/types";
import { cn } from "@/lib/utils";

const KIND_LABEL: Record<ExposedMount["kind"], string> = {
  workspace: "harness",
  repo: "checkout",
  mount: "request",
  "agent-config": "host config",
  transcripts: "transcripts",
  nix: "nix store",
  cache: "cache",
  docker: "docker socket",
  dind: "dind",
};

/** env names whose value is a credential, so the operator can see what leaks if the container does */
const SECRET = /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH/i;

/**
 * What an old record can still say about its mounts: the request's own. The
 * defaults the engine adds (nix store, host agent config, workspace) were not
 * recorded before `exposure` existed.
 */
const requested = (task: TaskRecord): ExposedMount[] => [
  // deno-lint-ignore no-explicit-any
  ...(task.request.mounts ?? []).map((m: any) => ({ source: m.host, at: m.at, rw: !!m.rw, kind: "mount" as const })),
  // deno-lint-ignore no-explicit-any
  ...(task.request.cache?.volumes ?? []).map((v: any) => ({ source: v.name, at: v.at, rw: true, kind: "cache" as const })),
  ...task.request.docker === "socket"
    ? [{ source: "docker.sock", at: "/var/run/docker.sock", rw: true, kind: "docker" as const }]
    : [],
];

function Row({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-muted-foreground">{k}</dt>
      <dd className="min-w-0 font-mono break-all">{children}</dd>
    </div>
  );
}

const Dim = ({ children }: { children: ReactNode }) => <span className="text-muted-foreground">{children}</span>;

export function Exposure({ task }: { task: TaskRecord }) {
  const req = task.request;
  const rec = task.exposure;
  const mounts = rec?.mounts ?? requested(task);
  const writable = mounts.filter((m) => m.rw).length;
  const docker = req.docker === "socket"
    ? <span className="text-st-fail">host socket: can start containers on the host</span>
    : req.docker === "dind"
    ? <span className="text-st-you">private dockerd (--privileged)</span>
    : <Dim>none</Dim>;
  const mcp = Object.entries((req.mcp ?? {}) as Record<string, { command?: string; args?: string[]; url?: string }>);
  const retain = req.retain?.container ?? "always";

  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">Exposure</h3>
      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between text-sm text-muted-foreground">
          <span>
            {mounts.length} mount{mounts.length === 1 ? "" : "s"}, {writable} writable
          </span>
          {!rec && <span>from the request only; defaults not recorded</span>}
        </div>
        <div className="overflow-hidden rounded-md border">
          {mounts.map((m, i) => (
            <div key={i} className={cn("flex flex-col gap-0.5 px-2.5 py-1.5 text-sm", i && "border-t")}>
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-mono" title={m.at}>{m.at}</span>
                <span className="shrink-0 text-muted-foreground">{KIND_LABEL[m.kind]}</span>
                <span
                  className={cn(
                    "shrink-0 rounded px-1 font-mono",
                    m.rw ? "bg-st-you-soft text-st-you" : "bg-muted text-muted-foreground",
                  )}
                >
                  {m.rw ? "rw" : "ro"}
                </span>
              </div>
              <span className="truncate font-mono text-muted-foreground" title={m.source}>
                {m.source || "anonymous volume"}
              </span>
            </div>
          ))}
          {!mounts.length && <div className="px-2.5 py-1.5 text-sm text-muted-foreground">nothing recorded</div>}
        </div>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <Row k="image">{rec?.image ?? req.image ?? "agentflow:latest"}</Row>
        <Row k="user">root</Row>
        <Row k="network">default bridge, outbound open</Row>
        <Row k="privileged">{rec?.privileged ?? req.docker === "dind" ? <span className="text-st-you">yes</span> : "no"}</Row>
        <Row k="docker">{docker}</Row>
        <Row k="github">{req.gh ? <span className="text-st-you">GH_TOKEN (can push, open PRs)</span> : <Dim>no token</Dim>}</Row>
        <Row k="env">
          {rec
            ? rec.env.length
              ? (
                <span className="flex flex-wrap gap-x-2">
                  {rec.env.map((e) => <span key={e} className={cn(SECRET.test(e) && "text-st-you")}>{e}</span>)}
                </span>
              )
              : <Dim>none</Dim>
            : Object.keys({ ...req.cache?.env, ...req.env }).join(" ") || <Dim>none recorded</Dim>}
        </Row>
        <Row k="mcp">
          <span className="flex flex-col">
            <span>af <Dim>(agentflow)</Dim></span>
            {mcp.map(([name, s]) => (
              <span key={name}>
                {name} <Dim>{s.url ?? [s.command, ...s.args ?? []].join(" ")}</Dim>
              </span>
            ))}
          </span>
        </Row>
        <Row k="host config">{req.hostAgentConfig === false ? <Dim>not mounted</Dim> : "CLAUDE.md, skills, agents (ro)"}</Row>
        <Row k="retain">
          container {retain}
          {req.retain?.record ? `, record ${req.retain.record}` : ""}
        </Row>
        <Row k="budget">{req.maxCostUsd ? `$${req.maxCostUsd}` : <Dim>no cap</Dim>}</Row>
        <Row k="idle kill">{req.idleMin === 0 ? <Dim>off</Dim> : `${req.idleMin ?? 25}m silent`}</Row>
        {req.nodeTimeoutMin && <Row k="node timeout">{req.nodeTimeoutMin}m</Row>}
        {req.childWorkflows && <Row k="can spawn">{Object.keys(req.childWorkflows).join(", ")}</Row>}
      </dl>
    </section>
  );
}
