import type { JsonSchema } from "./schema.ts";
export type { JsonSchema } from "./schema.ts";

/**
 * What actually runs when a node executes. "wait" runs nothing: it parks the
 * task until something wakes it, which is what lets a workflow outlive the work
 * — watching a PR, waiting on the operator, sitting out a rate limit.
 *
 * The coding agent is the exec rather than a `provider` field beside it, so a
 * node cannot name a model its agent has never heard of: every default resolves
 * under the key it applies to. A workflow may mix them — implement on claude,
 * review on codex, or either on GitHub Copilot's CLI.
 */
export type NodeExec =
  | "shell"
  | "claude"
  | "codex"
  | "copilot"
  | "wait"
  | "fork"
  | "join"
  | "reduce";

/**
 * A fork starts every outgoing edge at once; each edge's target heads a branch,
 * and every branch runs until it takes an edge into the fork's join. Branches
 * are disjoint, never leave except into their join, and may contain loops,
 * wait nodes and forks of their own (see `validateWorkflow`).
 */
export interface ForkSpec {
  /** the join that closes this fork */
  join: string;
  /**
   * "shared": every branch works in the task's one workspace, which is
   * read-only for the length of the fork; a branch that changes the tree fails
   * the join. "isolated" is reserved for branches with checkouts of their own
   * and is not implemented yet.
   */
  workspace?: "shared" | "isolated";
}

/**
 * The barrier closing a fork. It records what each branch ended on and emits
 * one label: "ok" when its wait policy was met, "fail" when it cannot be, or
 * whatever its classifier says. For "all", met means at least one branch
 * finished on something other than "fail"; whatever labels they ended on are
 * in the join's data for the graph to act on.
 */
export interface JoinSpec {
  /** the fork this join closes */
  fork: string;
  /**
   * "all" waits for every branch. "any" ends at the first branch to finish on
   * an accepted label and cancels the rest. A quorum ends once `n` branches
   * finished on an accepted label, or once that can no longer happen, and
   * cancels the rest.
   */
  wait?: "all" | "any" | { quorum: number };
  /** labels that count toward "any" and a quorum (default: the workflow's successLabels) */
  accept?: string[];
  /** a built-in classifier that picks the join's label from the branch results */
  classify?: string;
}

/**
 * A deterministic built-in step: it reads other nodes' validated data and
 * produces a validated object and a label, with no process and no model.
 */
export interface ReduceSpec {
  /** the built-in reducer, e.g. "collect" or "vote" */
  fn: string;
  /**
   * Nodes whose data feeds the reducer. A trailing "?" marks an input as
   * optional: it is ignored when absent, and when it last ran before the
   * newest required input, because it then belongs to an earlier round.
   */
  inputs: string[];
  /** reducer-specific settings */
  options?: Record<string, unknown>;
}

/** the execs that run a coding agent, as opposed to a command or nothing */
export type AgentExec = "claude" | "codex" | "copilot";

export const isAgentExec = (exec?: NodeExec): exec is AgentExec =>
  exec === "claude" || exec === "codex" || exec === "copilot";

type EventAudience = { id: string; accepts?: string[]; ignores?: string[] };

/**
 * The events a node should be shown, out of `list`.
 *
 * `speakers` are the nodes whose own announcements this node's thread already
 * holds: itself, and on a shared session every node on that session — Ship
 * does not need Polish's output repeated when Polish was the same thread.
 * Handing a cold judge its own last verdict back is how you anchor it to a
 * position instead of letting it look again, which is why a node is always
 * its own speaker. Nothing is dropped for length — a delivered event omitted
 * to save tokens is the one piece of context the run needed — but restated
 * facts collapse to their latest value, because six rounds of "gates failed"
 * is five stale claims and one true one.
 */
export const selectEvents = (
  list: TaskEventRecord[],
  node: EventAudience,
  speakers: ReadonlySet<string> = new Set([node.id]),
): TaskEventRecord[] => {
  const addressed = list.filter((ev) => {
    if (ev.to === undefined) return false;
    if (ev.from === node.id || (ev.from !== undefined && speakers.has(ev.from))) return false;
    const to = Array.isArray(ev.to) ? ev.to : [ev.to];
    if (!to.includes("*") && !to.includes(node.id)) return false;
    if (node.accepts && !node.accepts.includes(ev.kind)) return false;
    return !(node.ignores ?? []).includes(ev.kind);
  });
  const superseded = new Set<number>();
  const latest = new Map<string, number>();
  for (const ev of addressed) {
    if (ev.key === undefined) continue;
    const prev = latest.get(ev.key);
    if (prev !== undefined) superseded.add(prev);
    latest.set(ev.key, ev.seq);
  }
  return addressed.filter((ev) => !superseded.has(ev.seq));
};

/**
 * Reasoning budget. The three both agents agree on — codex also takes "minimal"
 * and "xhigh", and naming those here would make a workflow that used one fail
 * only once it was pointed at claude.
 */
export type Effort = "low" | "medium" | "high";

/** what to run a provider's turns as, when a node does not say */
export interface AgentDefaults {
  model?: string;
  effort?: Effort;
  /**
   * The context size the agent treats as its window, so it compacts on its own
   * mid-turn before reaching it (default 400k). A 1M window is mostly a way to
   * pay for re-reading a long history on every call; the cap is applied through
   * whatever knob the provider's CLI offers, and the model's real window still
   * wins when it is smaller.
   */
  contextCap?: number;
  /**
   * Compact a persistent session that has gone idle just before its prompt
   * cache would expire, when it holds at least this many tokens (default 100k,
   * 0 turns it off). Resuming after expiry re-writes the whole history to cache;
   * compacting while it is still warm reads it at the cached rate and leaves a
   * summary that is cheap to re-write. Skipped for models whose cache is not
   * known to last half an hour.
   */
  idleCompactAt?: number;
}

/** legacy sugar, desugared into exec/session/outcome at load time */
export type NodeType = "agent" | "shell" | "review";

/**
 * A duration, as a number followed by s/m/h/d ("30s", "5m", "2h", "1d"). Bare
 * numbers are seconds. Parsed by `parseDuration` in workflows.ts.
 */
export type Duration = string;

/** an event kind that wakes a wait node, and the outcome label it produces */
export interface WaitTrigger {
  kind: string;
  /** edges route on this, exactly as they route on a shell node's exit */
  label: string;
}

/**
 * The timer half of a wait: fires when nothing else did. The delay grows by
 * `factor` on each consecutive firing that found nothing new and drops back to
 * `min` the moment a real event arrives, so a quiet PR is polled hourly and an
 * active one every minute without anyone tuning it.
 */
export interface WaitBackoff {
  /** first delay, and the one it returns to after any real activity */
  min: Duration;
  /** ceiling on the grown delay (default: min, i.e. a fixed interval) */
  max?: Duration;
  /** multiplier per consecutive quiet firing (default 2; 1 for a fixed interval) */
  factor?: number;
  /** outcome label when the timer is what fired (default "tick") */
  label?: string;
  /**
   * Labels which, on the run that led back here, mean the growth should start
   * over. The counter otherwise only resets when a real event wakes the node,
   * which is right for a node that waits on news and wrong for a poll loop: a
   * sweep that found work and looped back is evidence the world is busy, and
   * without naming its label here the next sleep would be as long as if it had
   * found nothing.
   */
  resetOn?: string[];
}

/**
 * What a wait node is waiting for. Any combination: `on` alone parks until
 * something happens, `after` alone is a poll loop, both together is a poll loop
 * that reacts sooner if it hears something first.
 */
export interface WaitSpec {
  on?: WaitTrigger[];
  after?: WaitBackoff;
  /**
   * After the first matching event, hold this long for more before waking, and
   * restart the hold on each one. A review left as eight comments is one thing
   * that happened, and without this it is eight rounds of rework.
   */
  settle?: Duration;
  /**
   * A question for the operator. Its presence makes this an approval gate: the
   * task parks, the dashboard shows the question with one button per outgoing
   * edge, and nothing proceeds until a human answers.
   */
  ask?: string;
  /**
   * Label produced by `af poke`, which means "stop waiting, go now". Defaults
   * to the timer's label, then the first trigger's. A gate with `ask` is never
   * poked — there is no way to guess which answer the operator meant.
   */
  poke?: string;
}

/**
 * Why a task is parked; the dashboard groups on it and `af poke` behaves per
 * case. "blocked" is an agent that escalated to the operator: the park sits in
 * front of the node that asked, which runs again once someone resolves it.
 */
export type WaitReason =
  | "event"
  | "timer"
  | "human"
  | "budget"
  | "slot"
  | "blocked"
  /** the account's usage limit refused a turn; `until` is when it resets */
  | "usage"
  /** the host is short of disk; the sweep wakes it once there is room */
  | "disk";

/**
 * What a resolved park that has no label of its own resolves to: run the node it
 * was held in front of. Nothing routes on it.
 */
export const PROCEED = "proceed";

/**
 * The parks the host imposes rather than the graph: money, slots, the account's
 * usage limit, disk. A hold is an admission gate in front of a node, never
 * something the node did. It must not replace the node's own park (a wait
 * node's timer, a gate's answer, an escalation) and must not be read as one:
 * answering it means "the node may run now", not "the node produced proceed".
 * Before holds kept what they covered, a disk hold in front of a wait node
 * dropped the tick it had already been woken with, took the node's operator
 * wakes as its own, and was finally routed as the wait node's result.
 */
export const HOST_HOLDS: readonly WaitReason[] = ["budget", "slot", "usage", "disk"];

export const isHostHold = (w: WaitState | undefined): w is WaitState =>
  w !== undefined && HOST_HOLDS.includes(w.reason);

/** the node's own park, under whatever hold the host stacked on top of it */
export const ownPark = (w: WaitState | undefined): WaitState | undefined =>
  isHostHold(w) ? w.beneath : w;

/**
 * Put a host hold in front of `hold.node`, keeping whatever park the graph
 * already had under it. Not only one on the same node: a hold in front of a
 * fork covers the park one of its branches surfaced. The only way a hold is
 * written, so nothing the graph was parked on, or already woken with, is lost.
 */
export const holdInFront = (
  current: WaitState | undefined,
  hold: Omit<WaitState, "beneath" | "resolved" | "resolvedBy">,
): WaitState => {
  const own = ownPark(current);
  return own ? { ...hold, beneath: own } : { ...hold };
};

/**
 * Something a node addressed to the operator. Kept on the record, not only in the
 * event log, because "is anyone waiting on me" is asked of every task on the
 * board every time any of them changes, and the log is the one thing that grows
 * without bound.
 */
export interface Escalation {
  /** the event's seq on the task's stream */
  seq: number;
  at: string;
  /** node that raised it */
  from: string;
  message: string;
  refs?: string[];
  /** the node cannot go on until this is answered; the task parks in front of it */
  block?: boolean;
  /** absent while open */
  resolved?: {
    at: string;
    /** "operator", or what cleared it otherwise: a resume, a rerun */
    by: string;
    /** the answer, as delivered to the node */
    note?: string;
    /** the label the operator routed the node on instead of re-running it */
    as?: string;
  };
}

/**
 * A parked task, persisted on the record. Deadlines are absolute because the
 * host sleeps: a laptop that shut its lid over a 30-minute timer should wake up
 * already due, not start the 30 minutes again.
 */
export interface WaitState {
  /** node that runs when this resolves — a wait node, or one a gate held back */
  node: string;
  reason: WaitReason;
  since: string;
  /** when the timer fires, if there is one */
  until?: string;
  /** consecutive quiet firings, driving the backoff */
  attempt?: number;
  /** matching events arrived; wake once this passes with no further ones */
  settleUntil?: string;
  /** label the settling events will produce */
  pending?: string;
  /**
   * Set when something has woken this; the engine consumes it and routes. A
   * label, or PROCEED for a park in front of an ordinary node. For a
   * "blocked" park, any other label routes that node's edges as though it had
   * produced it, without running it — the operator did the work by hand.
   */
  resolved?: string;
  /** who resolved it: an event kind, "timer", "operator" */
  resolvedBy?: string;
  /** the operator's question, copied off the node so the UI need not walk the graph */
  ask?: string;
  /**
   * On a host hold only (`isHostHold`): the node's own park the hold was put in
   * front of, as it stood — possibly already resolved. The engine peels the
   * hold off before it looks at the node, so this is what the node sees once
   * the host lets it run. Write holds with `holdInFront`, never by hand.
   */
  beneath?: WaitState;
}

/**
 * How a node's result becomes an edge label.
 *
 * "pattern" scrapes a regex out of the raw output. It suits deterministic
 * producers — a shell script that prints `ROUTE: bug` — and has no correction
 * loop, because there is nobody to ask.
 *
 * "schema" is for agents. The node declares the JSON object it must return;
 * the engine puts that contract in the prompt, validates the reply, and on a
 * mismatch asks for the whole object again with the specific errors quoted.
 * The reply carries the reasoning AND the label together, so a correction
 * replaces a complete answer with another complete answer. The older
 * last-line convention could not do that: correcting a malformed verdict got
 * back a bare verdict, and the review it was attached to was lost.
 */
export type OutcomeContract =
  | {
    kind: "pattern";
    /** regex source, matched case-insensitively; group 1 is the key */
    pattern: string;
    /** captured text (exact, or uppercased) -> edge label */
    map: Record<string, string>;
    /** label when nothing matches (default "fail") */
    fallback?: string;
    /** match only the last non-empty line (default true) */
    lastLineOnly?: boolean;
  }
  | {
    kind: "schema";
    /** the object the reply must be; shown to the agent as a TypeScript type */
    schema: JsonSchema;
    /** property carrying the routing label (must be a string field) */
    label: string;
    /** label value -> edge label; identity when omitted */
    map?: Record<string, string>;
    /** label used when the reply never validates (default "fail") */
    fallback?: string;
    /** correction attempts before giving up (default 2) */
    retries?: number;
    /**
     * A built-in check run on a reply that already satisfies the schema, for
     * rules a JSON schema cannot say: "a vote on every finding the pool
     * listed", where the list is another node's output. Its complaints go back
     * to the agent like schema errors. `input` names the node it reads.
     */
    check?: { fn: string; input?: string };
  };

export interface WorkflowNode {
  id: string;
  /** short name for the dashboard and CLI; `description` is what reaches agents */
  label: string;
  /**
   * One line on what this node is for. It goes in the graph map every agent
   * node receives on a full turn, so write it for someone who has never seen
   * this workflow: `verify · shell` tells them nothing about what verify
   * covers, and a node that cannot tell what its neighbours already did is a
   * node that redoes their work.
   */
  description: string;
  /**
   * Legacy shorthand kept for compatibility; `normalizeWorkflow` expands it.
   * "shell" = exec shell. "agent" = exec claude on the shared "task" session.
   * "review" = exec claude, cold session, VERDICT contract.
   */
  type?: NodeType;
  /**
   * shell: the command. claude/codex/copilot: the prompt template. wait: unused.
   *
   * Variables: {{task}} · {{gates}} · {{rubric}} (pre-wrapped in its own
   * section, empty when unset) · {{<nodeId>}} that node's latest output ·
   * {{<nodeId>.<field>}} one field of a schema node's validated object.
   * Delivered events and the output contract are appended by the engine.
   * Every node's output is written to the task's refs directory; over ~4KB the
   * variable carries excerpts plus that path rather than the whole thing.
   */
  run?: string;
  exec?: NodeExec;
  /** required for exec "wait", meaningless otherwise: what it parks for */
  wait?: WaitSpec;
  /** required for exec "fork" */
  fork?: ForkSpec;
  /** required for exec "join" */
  join?: JoinSpec;
  /** required for exec "reduce" */
  reduce?: ReduceSpec;
  /**
   * Conversation this node's turns belong to. "none" starts a cold session
   * every visit — the node has no memory of its own past runs. Any other
   * string is a session key, and nodes sharing a key share one thread, so a
   * revisit continues where it left off. Ignored by shell execs.
   * Default: "none".
   */
  session?: string;
  /**
   * Template used when this node has already taken a turn in its current
   * conversation. A node joining a conversation another node opened gets
   * `run` on its first visit, however warm the thread is; a long output that
   * thread already holds renders as a pointer to its refs file. Should carry
   * only what is new ({{<nodeId>}} outputs) — the thread already holds the
   * task, which keeps the cached prompt prefix stable. Sent on every return,
   * whatever caused it — a loop edge, a revise, `af rerun` — so it must hold
   * for each. Defaults to `run`. See `af help workflow` and `af help prompt`.
   */
  followUp?: string;
  /**
   * Model for this node's turns, overriding the workflow's and the request's.
   * Named in whatever form the node's exec understands — "opus" for claude,
   * "gpt-5.6-sol" for codex, "gemini-4-neon" for copilot. Ignored by shell
   * and wait.
   */
  model?: string;
  /** reasoning budget for this node's turns; same precedence as `model` */
  effort?: Effort;
  /** absent: exit code decides ("ok" / "fail"). present: parse the output. */
  outcome?: OutcomeContract;
  /** receive delivered events at all (default true for agent execs) */
  events?: boolean;
  /**
   * Put this node's result on the event stream when it finishes (default true).
   *
   * The default is right whenever another node might care what happened here,
   * which is most of them — it is what stops a node's work going nowhere
   * because the graph's author forgot to wire a template var for it. Delivery
   * is already keyed per node, so a loop that has run four hundred laps
   * delivers the *latest* result, not four hundred of them; the cost of leaving
   * this on is one line in a downstream prompt, not the whole history.
   *
   * Turn it off for a node whose result is purely how the graph routes — a poll
   * that prints `ROUTE: idle`, a bookkeeping step nobody reads. That line is
   * noise in every downstream prompt, and suppressing it also stops the output
   * being written to the refs directory, which for a node inside a watch loop
   * is one small file per lap for as long as the task lives.
   *
   * It does not affect routing, `{{thisNode}}` template vars, or the task's own
   * run history — only whether the rest of the workflow is told.
   */
  announce?: boolean;
  /** what `events` was called when operator notes were the only thing delivered */
  notes?: boolean;
  /**
   * Event kinds this node is willing to see; omitted means all of them.
   * Narrower than `ignores` and worth reaching for when a node's whole job
   * depends on NOT knowing something.
   */
  accepts?: string[];
  /**
   * Event kinds withheld from this node. Use `accepts` instead where the
   * invariant matters: the bundled reviewer takes `["operator"]`, because a
   * denylist only holds until an agent publishes under a kind nobody thought
   * to name — and that blindness used to rest on nothing but the reviewer's
   * prompt not mentioning the scratch file the implementer wrote.
   */
  ignores?: string[];
  /**
   * Max times this node may execute per run before the task fails (default 10).
   * 0 lifts the ceiling, which is what a node inside a watch loop needs — such
   * a loop is meant to run for weeks, so a visit count is the wrong guard for
   * it and `maxCostUsd` is the right one.
   */
  maxVisits?: number;
  /** per-execution timeout in minutes (default: SpawnRequest.nodeTimeoutMin, else none) */
  timeoutMin?: number;
  /**
   * Marks the node as touching the world outside the workspace — pushing a
   * branch, opening a PR, deploying, calling an API. Rerunning at or before
   * such a node needs `force`, because nothing agentflow reverts can undo it,
   * and the node's prompt gains an idempotence clause.
   */
  effects?: "workspace" | "external";
}

export interface WorkflowEdge {
  from: string;
  /** a node id, or the reserved terminals "@succeeded" / "@failed" */
  to: string;
  /** which outcome label of `from` activates this edge (default "ok") */
  when?: string;
}

export interface WorkflowDef {
  name: string;
  /** node executed first; defaults to nodes[0] */
  start?: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  /**
   * Labels that mean the task succeeded when a node produces one and no edge
   * matches. Default ["ok", "approve"].
   */
  successLabels?: string[];
  /**
   * What this workflow's agent nodes run as when they do not say themselves,
   * keyed by exec. Sits between the node and `SpawnRequest.agents`, so a
   * workflow that only makes sense on a big model carries that itself instead
   * of relying on every dispatcher to remember.
   */
  defaults?: Partial<Record<AgentExec, AgentDefaults>>;
}

export const TERMINAL_NODES = ["@succeeded", "@failed"] as const;

/** a docker volume shared between task containers */
export interface CacheVolume {
  /** docker volume name; the same name in two tasks means a shared cache */
  name: string;
  /** absolute mount path inside the container */
  at: string;
}

export interface CacheConfig {
  /**
   * Share one nix store across every task container built from the same
   * image. Without it each container re-downloads its own /nix — tens of GB
   * per task. Defaults to whether the image is a nix one at all, read off its
   * PATH: the bundled image and anything built on it say yes, a debian image
   * has no store to share and gets no volume.
   */
  nix?: boolean;
  /** extra volumes to mount; same name across tasks = shared cache */
  volumes?: CacheVolume[];
  /** env vars pointing toolchains at those mounts (CARGO_HOME, GOCACHE, …) */
  env?: Record<string, string>;
}

/**
 * Which version control cuts a repo-backed task's workspace. Both give the
 * agent a checkout of its own beside the operator's, sharing the repository's
 * history: a jj workspace, or a git worktree on a branch made for the task.
 */
export type Vcs = "jj" | "git";

/** one `-v` of a task container, labelled with why the engine added it */
export interface ExposedMount {
  /** host path, or a docker volume name; empty for an anonymous volume */
  source: string;
  at: string;
  rw: boolean;
  kind:
    | "workspace"
    | "repo"
    | "mount"
    | "agent-config"
    | "transcripts"
    | "nix"
    | "cache"
    | "docker"
    | "dind";
}

export interface Exposure {
  image: string;
  mounts: ExposedMount[];
  /** names of the env vars set on the container */
  env: string[];
  privileged: boolean;
}

/** a host directory or file made visible inside the task container */
export interface Mount {
  /** absolute path on the host, or one starting `~/`; it has to exist */
  host: string;
  /** absolute path inside the container; `/ws`, `/repo` and `/repos` are the engine's */
  at: string;
  /**
   * Read-only unless this is set. What gets mounted is the operator's, and an
   * agent with a shell treats anything writable as somewhere to put things.
   */
  rw?: boolean;
}

/**
 * An MCP server this task's agents get beside agentflow's own. Either a
 * command the container can run, or a URL it can reach — exactly one.
 */
export interface McpServer {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** a streamable-HTTP server, as the container sees it */
  url?: string;
}

/**
 * What to keep once a task is finished with. Containers and workspaces are the
 * expensive part (gigabytes each); the record and its event log are a JSON file
 * and a JSONL. Nothing here applies while a task can still run — a parked task
 * keeps everything, because it is going to need it.
 */
export interface RetainPolicy {
  /**
   * "always" (default) is the rule a human-dispatched task wants: the container
   * and workspace outlive the run so the work can be inspected and revived.
   * "onFailure" keeps them only when there is something to debug, which is what
   * a fleet of machine-spawned tasks wants — a reviewer that posted its review
   * on a merged PR has nothing anyone will open again. "never" reaps either way.
   */
  container?: "always" | "onFailure" | "never";
  /**
   * How long the record and event log survive after the task settles, as a
   * duration ("90d"). Omitted means forever. This is the history — which PRs
   * were reviewed, what each concluded — so it should outlive the container by
   * a long way.
   */
  record?: Duration;
}

/**
 * One repository of a task that spans several. Each is cut into a checkout of
 * its own exactly as a single `repo` is — a jj workspace or a git worktree,
 * submodules and LFS included — and they sit side by side in the working
 * directory, at `<cwd>/<name>`.
 */
export interface RepoSpec {
  /**
   * What the agents call it: the directory its checkout is in, and the suffix
   * of its `$AF_BASE_<NAME>`. Letters, digits, `.` `_` `-`; defaults to the
   * last segment of `path`. Unique within the task, case aside, since two names
   * that differ only in case would be one environment variable.
   */
  name?: string;
  /** absolute path to a jj or git repo on the host, as `repo` takes it */
  path: string;
  /** as `SpawnRequest.vcs`, for this repo alone */
  vcs?: Vcs;
  /** as `SpawnRequest.base`, for this repo alone */
  base?: string;
}

export interface SpawnRequest {
  /**
   * Absolute path to a jj or git repo on the host; omit for throwaway scratch
   * tasks. The task works in a checkout of its own cut from it — see `vcs` —
   * and never in the operator's.
   */
  repo?: string;
  /**
   * Several repos instead of one, for a change that spans them — a library and
   * the services that pin it. Each gets its own checkout, vcs and base, and the
   * agents see them side by side under their names, so one task can design the
   * whole change and revise any part of it. Exclusive with `repo`, `vcs` and
   * `base`, which describe the single-repo case.
   */
  repos?: RepoSpec[];
  /**
   * Which version control cuts the workspace. Detected when omitted: a repo
   * with a `.jj` in it is jj, colocated ones included, since that is how its
   * owner works in it; anything else with a `.git` is git. Name it to get a
   * git worktree out of a colocated repo anyway — what jj cannot carry, such
   * as submodules and LFS, is the usual reason.
   */
  vcs?: Vcs;
  /**
   * The revision the workspace is cut from: a jj revset, or anything git
   * resolves to a commit (`origin/dev`, a tag, a sha). Omitted, it is where
   * the operator's checkout stands — jj's working-copy parents, git's HEAD —
   * which is right for "continue from here" and wrong for a repo whose work
   * always starts from an integration branch the operator is not sitting on.
   *
   * Resolved against the repo as it is at spawn. Nothing is fetched first, so
   * a remote-tracking ref is as fresh as the operator's last fetch; the spawn
   * echoes the commit and its age, which is where a stale one shows.
   */
  base?: string;
  /** concise human-readable title for dashboards and listings */
  title?: string;
  /**
   * Stable name for the thing this task is about — a PR, an issue, a nightly
   * job. Spawning again with a key that a task already holds joins that task
   * instead of creating a second one, which is what makes a poll loop safe to
   * run every ten minutes: each pass re-asserts what should exist and changes
   * nothing when it already does. Also an address, so an outside watcher can
   * emit into "the task for PR 42" without tracking its id.
   * `[A-Za-z0-9_.:-]+` — it appears in URLs.
   */
  key?: string;
  /**
   * Task that spawned this one. Set by the daemon, not by callers: it decides
   * what the child may emit to and whose budget bounds it.
   */
  parent?: string;
  /**
   * Ceiling on this task's own LLM spend, in USD. On breach the task parks with
   * `waitingOn: "budget"` rather than failing — a week-old watcher killed over
   * a cost cap loses more than it saves. An ancestor's ceiling bounds its whole
   * subtree, so a limit on a poller is a limit on everything it spawns.
   */
  maxCostUsd?: number;
  /**
   * Minutes of total silence from a running agent before its turn is treated as
   * wedged rather than slow (default 25; 0 disables). The check is silence on
   * the output stream, not elapsed time, so a turn that legitimately runs for
   * days is never touched — but a claude blocked on a socket the network
   * dropped produces nothing at all, and would otherwise sit there until
   * someone noticed. A confirmed wedge is probed before anything is killed.
   */
  idleMin?: number;
  /** what survives this task settling; see RetainPolicy */
  retain?: RetainPolicy;
  /** the task prompt, available to node templates as {{task}} */
  task: string;
  /** bundled workflow name or inline definition (default "implement-review") */
  workflow?: string | WorkflowDef;
  /**
   * Graphs this task's agents may spawn children with, by the name they name
   * them with. Resolution is these first, then the bundled record, and a name
   * in neither is refused.
   *
   * The `spawn` tool's `workflow` argument stays a string either way — a lookup
   * key, never a definition — because a graph carries shell nodes, and taking
   * one over that tool would make arbitrary command execution a function of
   * whatever text the agent last read. The invariant is that every WorkflowDef
   * that ever executes entered through a host-side SpawnRequest like this one,
   * written by a person.
   *
   * Every entry is validated and linted when this task is spawned, so a
   * malformed graph is a spawn that fails now rather than a fan-out that fails
   * in six hours, and a name that collides with a bundled one is refused rather
   * than quietly meaning something else inside this subtree.
   *
   * Children do not inherit it. The reviewers a survey fans out to have no
   * business fanning out themselves, and inheriting is what turns one
   * compromised agent's reach into the whole tree's; a child that needs its own
   * set gets one from the host-side request that creates it.
   *
   * This says nothing about the task's own graph — that is `workflow`, which
   * still takes a bundled name or an inline definition.
   */
  childWorkflows?: Record<string, WorkflowDef>;
  /**
   * How this repo is checked, available as {{gates}}. The bundled verifier is
   * an agent and treats it as a suggestion — it runs what actually covers the
   * diff, which may be narrower or wider. A shell node given `run: "{{gates}}"`
   * still executes it verbatim and routes on its exit code. Default: no-op.
   */
  gates?: string;
  /**
   * The standards this work is judged against, available as {{rubric}} and
   * seen by the implementer, the verifier and the reviewer alike. For what the
   * task text states but cannot enforce: what "done" means here, what a
   * reviewer on this codebase always catches. Highest fidelity is the
   * codebase's own — point at the file that already gets it right rather than
   * describing it. The variable is empty when unset, so the section vanishes.
   */
  rubric?: string;
  /**
   * Model and effort for this task's agent nodes, keyed by exec. The weakest
   * of the three levels — a node's own setting wins, then the workflow's
   * `defaults`, then this, then a built-in floor of opus 5.6 / gpt-5.6-sol at
   * effort high, and gemini-4-neon at high for copilot (`AGENT_DEFAULTS` in
   * workflows.ts).
   *
   * Keyed rather than flat because the key is what stops a model name reaching
   * an agent that has never heard of it: `{ claude: { model: "opus" } }` says
   * nothing about what the codex reviewer in the same graph runs as.
   */
  agents?: Partial<Record<AgentExec, AgentDefaults>>;
  /** what `agents.claude` was called when claude was the only exec */
  model?: string;
  /** what `agents.claude.effort` was called when claude was the only exec */
  effort?: Effort;
  /** per-node execution timeout in minutes (default: none — tasks may run for days) */
  nodeTimeoutMin?: number;
  /**
   * mount the host's agent config read-only into the container so agents
   * inherit it — ~/.claude/{CLAUDE.md,skills,agents} for claude nodes,
   * ~/.agents/skills plus ~/.codex/AGENTS.md for codex, ~/.agents/skills plus
   * ~/.copilot/copilot-instructions.md for copilot (default true)
   */
  hostAgentConfig?: boolean;
  /** inject GH_TOKEN so the agent can push branches / open PRs */
  gh?: boolean;
  /**
   * Initial metadata, for what the spawner already knows — the PR a babysit
   * task is for, the ticket a fix is against. Same bag the task's own nodes
   * write to afterwards; see `TaskRecord.meta`.
   */
  meta?: Record<string, string>;
  /**
   * give the task access to docker: "socket" mounts the host docker socket
   * (fast, zero isolation — containers the agent starts are siblings on the
   * host daemon), "dind" runs a private dockerd in a --privileged container.
   */
  docker?: "socket" | "dind";
  /** shared build caches; see CacheConfig */
  cache?: CacheConfig;
  /**
   * Docker image the task container is built from (default `agentflow:latest`).
   * For a project whose toolchain is an image rather than something an agent
   * can install mid-turn. The engine drives whatever is in there as root and
   * expects to find: `sh`; `jj` or `git` to match the repo, plus `git-lfs` if
   * the repo uses it; `node` and the agent CLIs the graph names (`claude`,
   * `codex`, `copilot`) when it has agent nodes; `gh` when the task asked for a token.
   * What is missing is reported before the first node rather than by it.
   */
  image?: string;
  /**
   * Host paths the container can see, read-only by default: a skills
   * directory, a test corpus, a sibling checkout the build reads. Not for the
   * repo the task works on — that is `repo` (or `repos`), which gets a
   * checkout of its own instead of the operator's.
   */
  mounts?: Mount[];
  /**
   * MCP servers for this task's agents, by name, beside agentflow's own `af`.
   * They are the only ones: agents run with exactly the servers listed here,
   * never the host's and never a `.mcp.json` found in the checkout, so a
   * server the work depends on has to be named. A `command` runs inside the
   * container, so it has to exist in the image or on a mount.
   */
  mcp?: Record<string, McpServer>;
  /**
   * Shell command run once in the working directory after the container is
   * created, before the first node. For warming caches (`nix develop -c true`,
   * `cargo fetch`) so agent turns don't burn tokens waiting on a cold build,
   * and for putting the code there at all when the task has no `repo` —
   * `gh repo clone … && gh pr checkout 42` is how a PR gets reviewed without a
   * jj workspace of the operator's own checkout.
   *
   * That clone works because the working directory is empty and is not the
   * mount root: the task's harness — the MCP server, the refs directory, the
   * spool — sits one level above it, out of the way of a `clone .` that would
   * otherwise refuse to write into a directory with files already in it.
   *
   * A bare string may fail without failing the task: a cold cache is a slow
   * task, not a wrong one. `required: true` inverts that, which is what setup
   * the first node depends on needs — six agents flailing in an empty directory
   * is a worse outcome than one clear failure.
   */
  setup?: string | { run: string; required?: boolean };
  /**
   * Stop after `setup`: build the container, cut the workspace, run setup, and
   * finish without running a node, succeeded if setup exited 0 and failed
   * otherwise. For trying a setup without paying for a task to find out it is
   * broken. No agent runs, so no budget or slot is consulted, and the container
   * and workspace are released afterwards unless `retain.container` says
   * otherwise. Needs `setup`.
   */
  setupOnly?: boolean;
  /** extra env vars for the container */
  env?: Record<string, string>;
}

/**
 * "waiting" is idle on purpose and can last weeks: the graph is mid-flight, the
 * checkpoint is the node it will run next, and `TaskRecord.wait` says what has
 * to happen first. It is not terminal — a waiting task has work left — and it is
 * not running, so it holds no fiber and usually no started container either.
 */
export type TaskStatus = "starting" | "running" | "waiting" | "succeeded" | "failed" | "stopped";

/** per-run LLM telemetry, parsed from the agent's own event stream */
export interface LlmStats {
  model?: string;
  /** cumulative for the run */
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
  costUsd?: number;
  turns?: number;
  apiMs?: number;
  /**
   * Subagents the node's agent started during this run, counted from its `Task`
   * tool calls. Their spend is inside `costUsd` — claude reports one total for
   * the turn — so without this a run that fanned out to four of them looks like
   * one very expensive agent, and the dominant cost driver is visible only by
   * reading the transcript. Absent when the run started none.
   */
  subagents?: number;
  /** context size after the final turn */
  contextTokens?: number;
  /** the model's window, resolved from its id; absent if the model is unknown */
  contextWindow?: number;
  /** contextTokens as a % of contextWindow; absent when the window is unknown */
  contextPct?: number;
  /** prompt-cache lifetime the provider wrote this run's cache with, when it says */
  cacheTtlMs?: number;
  /**
   * Spent compacting this run's session while it sat idle: after the run
   * ended, or while it had only background jobs left. Already included in `costUsd`; broken out so the number explains
   * itself.
   */
  idleCompactUsd?: number;
}

export type RunStatus = "running" | "cancelled" | string;

export interface NodeRun {
  node: string;
  visit: number;
  /**
   * "running" while in flight; "cancelled" if stopped (af stop, a shutdown, an
   * urgent interject); "interrupted" if the daemon died under it; "limited" if
   * the usage limit cut it off and the task parked to run it again; "blocked"
   * if it escalated; else the outcome label
   */
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  /** readable text: the agent's reply, or a rendering of `data` */
  output: string;
  /** the validated object, for schema-contract nodes */
  data?: unknown;
  /** the rendered prompt (claude) or command (shell) this run received */
  prompt?: string;
  /**
   * Last time this run produced a byte of output. Silence is the only signal
   * that separates a wedged turn from a slow one, since duration cannot: an
   * agent may legitimately work for days, but never silently.
   */
  lastOutputAt?: string;
  /**
   * Inclusive seq range of the events delivered into this run's prompt. A
   * rerun deliberately does not replay it — you rerun to get a better result,
   * and withholding what has been learned since is how a node repeats its
   * mistake — so this exists to answer "what did it know?" after the fact
   * rather than to reconstruct it.
   */
  events?: [number, number];
  /**
   * Every event seq this run was shown, which the range above can't say: the
   * ones rendered into its prompt, then any its inbox hook handed it mid-turn.
   */
  received?: number[];
  /** workspace commit id when this run started, for rerun --reset-workspace */
  commit?: string;
  /** the same, per repo name, for a task with `repos` */
  commits?: Record<string, string>;
  llm?: LlmStats;
}

/** graph position persisted at every node boundary, for resume after a stop */
export interface WorkflowCheckpoint {
  /** node about to execute (or executing when the daemon stopped) */
  node: string;
  /**
   * Present while `node` is a fork: where each branch is, keyed by the branch's
   * head node. A branch that reached its join keeps its result here, so a stop
   * and resume mid-fork reruns only the branches that had not finished.
   */
  branches?: Record<string, BranchState>;
}

/** what one branch of a fork ended on, as its join records it */
export interface BranchResult {
  /** the label on the edge the branch took into the join */
  label: string;
  /** the last node the branch ran */
  node: string;
  output?: string;
  data?: unknown;
}

/**
 * One branch of a running fork: either still under way, with its own resume
 * point and its own park, or finished.
 */
export type BranchState =
  | { cp?: WorkflowCheckpoint; wait?: WaitState; done?: undefined }
  | { done: BranchResult; cp?: undefined; wait?: undefined };

/** one agent conversation, shared by every node using the same session key */
export interface SessionState {
  /**
   * Absent until the thread exists, which only happens for codex: claude and
   * copilot are handed an id they will use, codex names its own and reports it on the stream
   * after the first turn. A turn that dies before naming one leaves this absent,
   * so the retry opens a fresh thread instead of resuming a thread that was
   * never created.
   */
  id?: string;
  /** whether the session exists in the container yet (--resume vs --session-id) */
  started: boolean;
  /**
   * Thread-cumulative token usage as of the end of the last run on this thread,
   * for codex only.
   *
   * Codex reports usage for the whole conversation on every `turn.completed`,
   * not for the turn — measured across three turns of one thread: output
   * 5 → 10 → 15, input 16477 → 32980 → 49500. A per-run figure is therefore the
   * difference from this watermark, and reading the number as it arrives would
   * bill the fourth visit of a rework loop for everything the first three did.
   * Claude reports per turn and never sets this.
   */
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /**
   * Session-cumulative spend as of the last claude invocation on this thread,
   * turns and idle compactions alike.
   *
   * Claude's `total_cost_usd` and `duration_api_ms` are running totals for the
   * session id, carried across `--resume`; its token counts and `num_turns` are
   * per invocation. Measured on one thread: 3.42 → 10.22 → 11.57 → 14.43 → 14.83
   * over five visits, the last a 30-second polish turn. A visit's spend is the
   * difference from this watermark. Absent on threads recorded before it was
   * tracked: their next visit reads as the whole thread so far, and an idle
   * compaction on one records no cost rather than that total.
   */
  spend?: { costUsd: number; apiMs: number };
  /**
   * Nodes that have already taken a turn on this thread. `followUp` means "you
   * have been here before", which is a fact about the node rather than about
   * the session: a node joining a thread some other node opened is meeting its
   * own job for the first time however warm that thread is, and owes it the
   * whole brief. Absent on records written before this was tracked; the engine
   * seeds it from the run history on the next turn.
   */
  nodes?: string[];
  /**
   * Outputs this thread already holds, as `node#visit`: what a node on it
   * replied, and what a prompt on it was handed through a template. A later
   * template naming one of them renders a pointer to its refs file instead of
   * the output again. Without this, a node joining the thread gets its full
   * `run` with every output it names, so a merge on its drafter's thread was
   * handed its own draft, its own critique, and the drafts it had just read.
   * Marked when the prompt is sent, like the event cursor: the prompt is in the
   * thread from then on, even if the turn is killed.
   */
  held?: string[];
  /**
   * What idle compaction needs to know about the thread, refreshed after every
   * run on it: which agent and settings it runs under, when its cache was last
   * written, how big it was then, and how long the provider keeps that cache.
   */
  exec?: AgentExec;
  agent?: AgentDefaults;
  lastTurnAt?: string;
  contextTokens?: number;
  cacheTtlMs?: number;
  /** node and visit of the last run on this thread, which an idle compaction bills to */
  lastRun?: { node: string; visit: number };
  /** last idle compaction; one per idle stretch, so it only counts when after lastTurnAt */
  compactedAt?: string;
}

/**
 * Superseded by TaskEventRecord; kept so records written before the event
 * stream existed still parse. `store.load` converts these into operator events
 * and clears the field.
 */
export interface OperatorNote {
  id: string;
  message: string;
  target?: string;
  createdAt: string;
  deliveredTo: string[];
}

/**
 * Everything that happens to a task is one of these, in one append-only,
 * seq-ordered stream: node boundaries, status flips, operator interjections,
 * whatever an agent publishes about its own work, and whatever an outside
 * source reports. History and delivery share a substrate because they were
 * already the same thing — the log, the `fresh()` output filter and the old
 * per-note `deliveredTo` cursor were three implementations of "what is new
 * since I last ran".
 *
 * Being in the stream does not put an event in front of an agent. Most of it
 * is machine bookkeeping that would be pure noise in a prompt, so **delivery
 * is opt-in**: an event reaches prompts only if it names an audience in `to`.
 */
export interface TaskEventRecord {
  seq: number;
  at: string;
  /**
   * What happened. "spawned" | "status" | "node" | "workflow" are the engine's
   * own bookkeeping and are never delivered; "control" and "error" are too,
   * except when they answer something a node asked for, which they address back
   * to that node; "output" and "verdict" are how it announces a finished node
   * (the latter when the node had a schema contract); "operator" is an
   * interjection; "meta" is a change to the task's metadata, delivered so the
   * rest of the graph learns what one node recorded.
   * Anything else was named by whoever published it. Nodes filter on this via
   * `accepts` / `ignores`.
   */
  kind: string;
  /**
   * The event, entire, as far as a reader is concerned — one line when `refs`
   * carries the detail, a paragraph when it does not.
   */
  message: string;
  /**
   * Who this reaches: a node id, several, or "*" for every agent node in the
   * graph. Absent means the event is history only and no prompt ever sees it.
   */
  to?: string | string[];
  /**
   * Where the detail lives, for a reader that wants more than the summary —
   * a workspace path, a URL, a `node#visit`. Nothing dereferences these; the
   * point is that a reader who cares can go look, so the summary stays a
   * summary.
   */
  refs?: string[];
  /**
   * Identifies a fact that gets restated rather than added to — CI status, PR
   * state, a gate result. Only the newest event per key is delivered, so a
   * node arriving after six rounds of a flapping check sees where it landed
   * instead of all six rounds, five of which are now lies.
   */
  key?: string;
  /**
   * Interrupt the node's current turn and deliver this now, instead of waiting
   * for the next node boundary. Ignored by shell execs.
   */
  urgent?: boolean;
  /** who published it: a node id, "operator", or an outside source's name */
  from?: string;
  /**
   * On an event addressed to "operator": the publisher cannot continue until
   * it is answered, so the task parks in front of that node when its turn ends.
   */
  block?: boolean;
  node?: string;
  visit?: number;
  status?: string;
}

export interface TaskRecord {
  id: string;
  createdAt: string;
  /** when the operator put it away: off the board, with everything it has kept */
  archivedAt?: string;
  status: TaskStatus;
  request: SpawnRequest;
  workflow: WorkflowDef;
  container?: string;
  /**
   * What cut the workspace, when repo-backed. Absent on records written before
   * git was an option, all of which are jj.
   */
  vcs?: Vcs;
  /**
   * The workspace's name in the operator's repo, when repo-backed: the jj
   * workspace, or the git branch the worktree is on.
   */
  workspace?: string;
  /**
   * The revision this task's workspace was cut from, as one readable line —
   * `request.base` resolved, or where the operator's checkout stood at spawn.
   * Recorded and echoed because the base is invisible until something built on
   * it fails: a task cut from a broken working copy looks perfectly healthy
   * right up to the first gate.
   */
  base?: string;
  /**
   * The same revision as a full commit id, when it is a single commit. Nodes
   * get it as `$AF_BASE`, which is what `git diff` needs to show a task's
   * change and what a shell gate needs to list the files it touched.
   */
  baseCommit?: string;
  /**
   * For a task with `request.repos`, what the four fields above are for a
   * single repo, per repo, in the order the request named them. The top-level
   * ones stay unset on such a task: there is no one answer for them to give.
   */
  repos?: RepoCheckout[];
  /**
   * Exit code of the prewarm command, when the task had one. Kept on the record
   * rather than left to the log, because a non-required setup that failed is a
   * task whose gates are already doomed, and one line on an event stream that
   * ends in the hundreds is a thing nobody sees until they go looking for
   * something else.
   */
  setupExit?: number;
  /**
   * What the container was actually given, recorded when it is created: the
   * request leaves out everything that is on by default (the nix store, the
   * host's agent config, the transcripts directory), and the dashboard shows
   * this rather than re-deriving it. Env values are left out; names only.
   */
  exposure?: Exposure;
  /** working directory inside the container */
  cwd?: string;
  /** claude conversations by session key, stable across revives */
  sessions: Record<string, SessionState>;
  /** legacy single-session field, migrated into sessions.task on load */
  session?: string;
  runs: NodeRun[];
  /** latest output of each node, for {{<nodeId>}} template vars */
  outputs: Record<string, string>;
  /**
   * Which visit each entry of `outputs` came from and the refs file holding it
   * whole, for outputs long enough to have one. How a thread that already holds
   * an output is pointed at it instead of sent it again (`SessionState.held`).
   * Absent on records written before this was tracked.
   */
  outputRefs?: Record<string, { visit: number; ref: string }>;
  /** latest validated object of each schema-contract node, for {{<nodeId>.field}} */
  data: Record<string, unknown>;
  /**
   * Facts attached to the task by whoever has them — an agent through its
   * `meta` tool, a shell node through the outbox, the operator through the
   * API. Flat strings, because every reader is a dashboard chip, a template
   * var (`{{meta.<key>}}`) or a person. Not `data`: that is keyed by node id
   * and owned by the engine, and a key that is also a node's name would
   * silently answer for it. `pr` and `pr.<name>` are promoted onto the board row as links.
   */
  meta: Record<string, string>;
  /**
   * Highest event seq each session thread has looked at. A thread is told a
   * thing once and it stays in its history, so a revisit only needs what
   * arrived since. Cold-session nodes keep no cursor — every visit is a new
   * thread that has been told nothing.
   */
  cursors: Record<string, number>;
  /**
   * Per session, events at or below its cursor that the thread has not been
   * shown yet because they are addressed to a node on it that has not taken a
   * turn since they arrived. The cursor alone cannot say this: it is one
   * number for the thread, and which events a turn receives is decided per
   * node, so a node that runs first would otherwise move it past what was
   * meant for the next one.
   */
  held?: Record<string, number[]>;
  /**
   * Per session, events past its cursor that a turn on it was shown mid-turn
   * by the inbox hook. They are in the thread now, so its next prompt skips
   * them; the cursor cannot say so, since what was shown mid-turn need not be
   * contiguous with what came before. Dropped once the cursor passes them.
   */
  heard?: Record<string, number[]>;
  /** bytes of the container's outbox.jsonl already ingested into the stream */
  outboxOffset?: number;
  /** pre-event-stream operator notes; migrated and cleared at load */
  notes?: OperatorNote[];
  checkpoint?: WorkflowCheckpoint;
  /** everything this task's nodes addressed to the operator; see Escalation */
  escalations?: Escalation[];
  /** set while status is "waiting": what this task is parked on */
  wait?: WaitState;
  /**
   * Consecutive timer firings per wait node, which is what its backoff grows
   * on. Kept on the record rather than in the WaitState so it survives the park
   * being torn down and rebuilt on every lap of the loop.
   */
  waitAttempts?: Record<string, number>;
  /**
   * Seqs of events published from outside while the task was running rather
   * than parked. A park offers each arrival to its wait node, but one that came
   * in mid-turn found nothing parked to offer it to — and if no node read it
   * before the graph parked, it sat unread until the park's timer came round.
   * The park offers these when it starts; a terminal task drops them.
   */
  unoffered?: number[];
  /**
   * Why the task stopped, which decides whether a restart may pick it back up
   * on its own. "daemon" is a shutdown, a crash or a host that slept, and the
   * task did not ask for it — those resume automatically. "operator" is a human
   * `af stop` and stays stopped until that human says otherwise.
   */
  stoppedBy?: "operator" | "daemon" | "error";
  /** monotonic counter behind TaskEventRecord.seq */
  seq: number;
  error?: string;
  /**
   * How the last run of the graph came to an end, from the engine: the node,
   * the label it ended on, and the edge that took it to a terminal or the lack
   * of one. `unrouted` marks a failing label the node has edges for but none
   * carrying it: the run ended there without the graph saying so, and that
   * also becomes the task's error.
   */
  ending?: { node: string; label: string; message: string; unrouted?: boolean };
}

/** one repo of a multi-repo task as it was cut; see `TaskRecord.repos` */
export interface RepoCheckout {
  name: string;
  /** the repo on the host */
  path: string;
  vcs: Vcs;
  /** the jj workspace or git branch in that repo, while it exists */
  workspace?: string;
  /** the revision it was cut from, as one readable line */
  base?: string;
  /** the same as a full commit id, when it is one; nodes get it as $AF_BASE_<NAME> */
  baseCommit?: string;
}

export interface TaskSummary {
  id: string;
  title?: string;
  task: string;
  repo?: string;
  /** host paths of a multi-repo task's repos; `repo` is unset on one */
  repos?: string[];
  status: TaskStatus;
  archivedAt?: string;
  /** stable name for what this task is about, when it has one */
  key?: string;
  /** the task that spawned this one, so a board can nest a fleet under its poller */
  parent?: string;
  /** while waiting: why, when the timer is due, and the question if a human owes an answer */
  waitingOn?: WaitReason;
  waitUntil?: string;
  ask?: string;
  /**
   * Open escalations, when there are any: how many, whether one of them is
   * holding the task, and the newest one's text. A notice that does not block
   * still needs someone to read it, so it shows here whatever the status.
   */
  attention?: { open: number; blocking: boolean; latest: string; from: string; seq: number };
  createdAt: string;
  /** latest task or node activity, used to order and age work on the board */
  updatedAt: string;
  /** node currently executing, or the most recently visited node */
  activeNode?: string;
  completedNodes: number;
  totalNodes: number;
  costUsd: number;
  contextPct?: number;
  /**
   * `meta.pr`, when set and an http(s) URL: the one piece of metadata the
   * board shows, because "which PR is this" is the question a row is scanned
   * for. The rest of the bag stays on the record — this frame is stringified
   * for every subscriber whenever any task changes.
   */
  pr?: string;
  /** every PR when there is more than one (`pr` and `pr.<name>` keys), `pr` first */
  prs?: string[];
  /**
   * What the task is still holding. Neither is released when a task ends — a
   * finished task's container is a daemon still running and its workspace is a
   * checkout still on disk — so the board says which are there to be reclaimed
   * rather than making someone open each task to find out.
   */
  container?: boolean;
  workspace?: boolean;
}

/**
 * Host-wide limits, read from `~/.config/agentflow/config.json`. These bound
 * the box rather than any one task, which is the only scope that helps once
 * tasks spawn tasks: a per-task ceiling does nothing about four hundred
 * children each staying politely under it.
 */
export interface DaemonConfig {
  /**
   * Rolling spend ceilings in USD across every task. A task that would cross
   * one parks with `waitingOn: "budget"` until the window rolls, so the work
   * resumes on its own rather than needing to be found and restarted.
   */
  budget?: { daily?: number; weekly?: number; monthly?: number };
  /**
   * Tasks allowed to execute a node at once. Others park with
   * `waitingOn: "slot"` and start as slots free up, which is what keeps a
   * fan-out over fifty PRs from starting fifty containers at once.
   */
  maxRunningTasks?: number;
  /** ceiling on live children per parent task (default 50) */
  maxChildren?: number;
}
