// The daemon's records as the dashboard reads them; mirrors src/model.ts.

export type TaskStatus = "starting" | "running" | "waiting" | "succeeded" | "failed" | "stopped";
export type WaitReason =
  | "event"
  | "timer"
  | "human"
  | "budget"
  | "slot"
  | "blocked"
  | "usage"
  | "disk";
export type NodeExec = "shell" | "claude" | "codex" | "copilot" | "wait" | "fork" | "join" | "reduce";

export interface ForkSpec { join: string; workspace?: "shared" | "isolated" }
export interface JoinSpec {
  fork: string;
  wait?: "all" | "any" | { quorum: number };
  accept?: string[];
  classify?: string;
}
export interface ReduceSpec { fn: string; inputs: string[]; options?: Record<string, unknown> }

export interface WaitTrigger { kind: string; label: string }
export interface WaitSpec {
  on?: WaitTrigger[];
  after?: { min: string; max?: string; factor?: number; label?: string };
  settle?: string;
  ask?: string;
  poke?: string;
}
export type OutcomeContract =
  | { kind: "pattern"; pattern: string; map: Record<string, string>; fallback?: string }
  | {
    kind: "schema";
    // deno-lint-ignore no-explicit-any
    schema: any;
    label: string;
    map?: Record<string, string>;
    fallback?: string;
  };

export interface WorkflowNode {
  id: string;
  label?: string;
  description?: string;
  type?: "agent" | "shell" | "review";
  run?: string;
  exec?: NodeExec;
  wait?: WaitSpec;
  fork?: ForkSpec;
  join?: JoinSpec;
  reduce?: ReduceSpec;
  session?: string;
  followUp?: string;
  model?: string;
  effort?: string;
  outcome?: OutcomeContract;
  accepts?: string[];
  ignores?: string[];
  /** false: the node takes no events at all (notes is the older name) */
  events?: boolean;
  notes?: boolean;
  maxVisits?: number;
  effects?: "workspace" | "external";
}
export interface WorkflowEdge { from: string; to: string; when?: string }
export interface WorkflowDef {
  name: string;
  description?: string;
  start?: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

export interface LlmStats {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
  costUsd?: number;
  turns?: number;
  subagents?: number;
  contextTokens?: number;
  contextWindow?: number;
  contextPct?: number;
  apiMs?: number;
  idleCompactUsd?: number;
}

export interface NodeRun {
  node: string;
  visit: number;
  /** every event seq rendered into this run's prompt */
  received?: number[];
  /** inclusive seq range of the same, all that runs from before `received` recorded */
  events?: [number, number];
  status: string;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  output: string;
  prompt?: string;
  lastOutputAt?: string;
  llm?: LlmStats;
  /** the validated object, for schema-contract, join and reduce nodes */
  data?: unknown;
}

/** what one branch of a fork ended on */
export interface BranchResult { label: string; node: string; output?: string; data?: unknown }
export interface WorkflowCheckpoint {
  node: string;
  branches?: Record<string, { cp?: WorkflowCheckpoint; wait?: WaitState; done?: BranchResult }>;
}

/** one finding in a Delphi tally, as the vote reducer records it */
export interface TallyRow {
  id: string;
  text: string;
  by: string;
  member: string;
  votes: Record<string, { vote: string; reason: string }>;
  upheld: number;
  panel: number;
  outcome: "blocks" | "remark" | "merged";
  mergedInto?: string;
}

export interface Escalation {
  seq: number;
  at: string;
  from: string;
  message: string;
  refs?: string[];
  block?: boolean;
  resolved?: { at: string; by: string };
}

export interface WaitState {
  node: string;
  reason: WaitReason;
  since: string;
  until?: string;
  ask?: string;
}

export interface RepoCheckout {
  name: string;
  path: string;
  vcs: string;
  workspace?: string;
  base?: string;
  baseCommit?: string;
}

export interface ExposedMount {
  source: string;
  at: string;
  rw: boolean;
  kind: "workspace" | "repo" | "mount" | "agent-config" | "transcripts" | "nix" | "cache" | "docker" | "dind";
}
export interface Exposure {
  image: string;
  mounts: ExposedMount[];
  env: string[];
  privileged: boolean;
}

export interface TaskRecord {
  id: string;
  createdAt: string;
  archivedAt?: string;
  status: TaskStatus;
  // deno-lint-ignore no-explicit-any
  request: Record<string, any> & { task: string; title?: string };
  workflow: WorkflowDef;
  container?: string;
  vcs?: string;
  workspace?: string;
  base?: string;
  baseCommit?: string;
  repos?: RepoCheckout[];
  setupExit?: number;
  exposure?: Exposure;
  cwd?: string;
  sessions: Record<string, unknown>;
  runs: NodeRun[];
  meta: Record<string, string>;
  checkpoint?: WorkflowCheckpoint;
  escalations?: Escalation[];
  wait?: WaitState;
  stoppedBy?: string;
  seq: number;
  error?: string;
}

export interface TaskEvent {
  seq: number;
  at: string;
  kind: string;
  message: string;
  to?: string | string[];
  refs?: string[];
  key?: string;
  urgent?: boolean;
  from?: string;
  node?: string;
  visit?: number;
}

export interface TaskSummary {
  id: string;
  title?: string;
  task: string;
  repo?: string;
  repos?: string[];
  status: TaskStatus;
  /** put away by the operator: listed apart, with everything it has kept */
  archivedAt?: string;
  key?: string;
  parent?: string;
  waitingOn?: WaitReason;
  waitUntil?: string;
  ask?: string;
  attention?: { open: number; blocking: boolean; latest: string; from: string };
  createdAt: string;
  updatedAt: string;
  activeNode?: string;
  completedNodes: number;
  totalNodes: number;
  costUsd: number;
  pr?: string;
  /** every PR, when the task recorded more than one */
  prs?: string[];
  container?: boolean;
  workspace?: boolean;
}

export interface ArtifactFile {
  path: string;
  size: number;
  modifiedAt?: string;
}
/** what is in a task's artifacts directory */
export interface ArtifactListing {
  files: ArtifactFile[];
  truncated?: boolean;
}
