/**
 * Task operations. Each function mutates a TaskRecord in place and tells the
 * store, which broadcasts it and persists it.
 */
import { Effect, Exit, Schedule } from "effect";
import type {
  DaemonConfig,
  Escalation,
  NodeRun,
  RepoCheckout,
  RepoSpec,
  SpawnRequest,
  TaskEventRecord,
  TaskRecord,
  TaskStatus,
  Vcs,
  WorkflowDef,
  WorkflowNode,
} from "./model.ts";
import { holdInFront, isAgentExec, isHostHold, PROCEED } from "./model.ts";
import type { Admission } from "./engine.ts";
import {
  compactSession,
  containerRunning,
  hostPath,
  idleCompactDue,
  killTaskProcesses,
  mcpProblem,
  missingCredentials,
  mountProblem,
  noteCutTurn,
  probeNode,
  type RenderedTurn,
  renderTurn,
  restoreWorkspace,
  reviveContainer,
  runSetup,
  runWorkflow,
  scratchFile,
  setupTask,
  stateDir,
  stopContainer,
  type Teardown,
  teardownContainer,
  teardownTask,
  teardownWorkspace,
  WorkflowError,
} from "./engine.ts";
import {
  bundled,
  bundledWorkflow,
  checkpointNodes,
  formatDuration,
  lintWorkflow,
  normalizeNode,
  normalizeWorkflow,
  outermostFork,
  parseDuration,
  resolveWorkflow,
  TICK_LABEL,
  validateWorkflow,
} from "./workflows.ts";
import type { Base } from "./vcs.ts";
import { checkouts, detectVcs, envSuffix, repoName, repoProblem, resolveBase } from "./vcs.ts";
import * as store from "./store.ts";
import { type UnknownKey, unknownKeys } from "./reflect.ts";
import { IMAGE_LS_FORMAT, liveNixVolumes } from "./volumes.ts";

/** live workflows, keyed by task id (ephemeral — a restart clears them) */
const running = new Map<string, { abort: AbortController; done: Promise<void> }>();

/**
 * The daemon's own starts and stops of a task's container, one at a time per
 * task. There are exactly two of them and they crossed: a park hands the
 * container back while a wake — news that arrived in the same second the task
 * went to sleep — is bringing it up for the node it woke for. Whichever landed
 * last decided, and when that was the stop, the woken node failed on "container
 * is not running", which reads as a broken image rather than as two of the
 * daemon's own calls overtaking each other.
 *
 * A queue rather than a flag, because the answer is not "refuse the second one"
 * — both are wanted, in the order they were asked for.
 */
const containerOps = new Map<string, Promise<unknown>>();
const onContainer = <T>(id: string, op: () => Promise<T>): Promise<T> => {
  const next = (containerOps.get(id) ?? Promise.resolve()).then(op, op);
  containerOps.set(id, next.catch(() => {}));
  return next;
};
/**
 * Per task, the abort controller of each node running right now, for
 * interject({urgent}) and the watchdog. Per node because the branches of a fork
 * run at once.
 */
const nodeAborts = new Map<string, Map<string, AbortController>>();
/** abort one running node of a task, or all of them */
const abortNodes = (id: string, node?: string) => {
  const running = nodeAborts.get(id);
  if (!running) return;
  for (const [n, abort] of running) if (node === undefined || n === node) abort.abort();
};
/**
 * Per task, the nodes executing right now, so workflow edits can refuse to
 * delete them — and the visit each is on, because everything the engine writes
 * for a run is keyed by both and a node id alone names no file.
 */
const activeNode = new Map<string, Map<string, { node: string; visit: number }>>();
const activeRuns = (id: string) => [...(activeNode.get(id)?.values() ?? [])];
/**
 * Per task and node, when each running turn last produced a byte of output. In
 * memory because it only describes runs this process started, and mirrored onto
 * the run record so a quiet turn is still diagnosable afterwards.
 */
const lastOutput = new Map<string, Map<string, number>>();
const noteOutput = (id: string, node: string, at = Date.now()) => {
  let perNode = lastOutput.get(id);
  if (!perNode) lastOutput.set(id, perNode = new Map());
  perNode.set(node, at);
};

const TERMINAL: TaskStatus[] = ["succeeded", "failed", "stopped"];
export const isTerminal = (s: TaskStatus) => TERMINAL.includes(s);
/** has a fiber behind it right now */
export const isLive = (s: TaskStatus) => s === "running" || s === "starting";

// ---------------------------------------------------------------------------
// host-wide limits

let config: DaemonConfig = {};

export const loadConfig = async () => {
  const path = `${Deno.env.get("HOME")}/.config/agentflow/config.json`;
  try {
    config = JSON.parse(await Deno.readTextFile(path)) as DaemonConfig;
    console.log(`config: ${path}`);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) console.error(`ignoring bad ${path}:`, e);
  }
};

export const getConfig = () => config;

const WINDOW_MS = { daily: 86_400_000, weekly: 604_800_000, monthly: 2_592_000_000 };

const spentSince = (cutoff: number): number => {
  let total = 0;
  for (const t of store.records()) {
    for (const run of t.runs) {
      if (new Date(run.startedAt).getTime() < cutoff) continue;
      total += run.llm?.costUsd ?? 0;
    }
  }
  return total;
};

const spentByTask = (task: TaskRecord): number =>
  task.runs.reduce((sum, r) => sum + (r.llm?.costUsd ?? 0), 0);

/** a task's spend plus everything its subtree has spent, which is what an ancestor's cap bounds */
const spentByTree = (id: string, seen = new Set<string>()): number => {
  if (seen.has(id)) return 0;
  seen.add(id);
  const task = store.get(id);
  if (!task) return 0;
  return spentByTask(task) +
    store.childrenOf(id).reduce((sum, c) => sum + spentByTree(c.id, seen), 0);
};

/**
 * Whether a node may start. Cost first, because a breach there should park for
 * hours and a slot only until someone finishes; and a claude node only, since a
 * shell node spends nothing and stopping a poll loop over an LLM budget would
 * strand it away from the wait node it needs to reach.
 */
const admit = (task: TaskRecord, node: WorkflowNode): Admission | undefined => {
  // before the agent check: a shell node's build fills a disk as fast as anything
  if (diskLow()) {
    return {
      reason: "disk",
      message: `the host is down to ${gb(diskFree!)} GB free, under the ${gb(DISK_MIN_FREE)} GB ` +
        `floor (AGENTFLOW_MIN_FREE_GB). Parked rather than letting the next turn fill the ` +
        `disk; it picks up by itself once there is room. af volumes shows what to reclaim.`,
    };
  }
  if (!isAgentExec(normalizeNode(node).exec)) return undefined;

  for (const [window, ms] of Object.entries(WINDOW_MS) as [keyof typeof WINDOW_MS, number][]) {
    const cap = config.budget?.[window];
    // undefined rather than falsy: an operator who wrote `"daily": 0` meant
    // "spend nothing", and reading that as "no limit" is the one way this check
    // can fail dangerously
    if (cap === undefined) continue;
    const spent = spentSince(Date.now() - ms);
    if (spent < cap) continue;
    return {
      reason: "budget",
      until: new Date(Date.now() + Math.min(ms, 3_600_000)).toISOString(),
      message: `host ${window} budget reached: $${spent.toFixed(2)} of $${cap.toFixed(2)}. ` +
        `This task parked rather than failing and picks up when the window rolls; ` +
        `af poke ${task.id} --force overrides it.`,
    };
  }

  for (
    const [id, label] of [
      [task.id, "this task"],
      ...ancestors(task).map((
        a,
      ) => [a.id, `ancestor ${a.id}`] as const),
    ] as [string, string][]
  ) {
    const owner = store.get(id);
    const cap = owner?.request.maxCostUsd;
    if (cap === undefined) continue;
    const spent = spentByTree(id);
    if (spent < cap) continue;
    return {
      reason: "budget",
      // names the command that actually raises it: this park is the one an
      // operator is most likely to want undone, and a message that says "raise
      // it" without saying how sends them to teardown and respawn, which throws
      // away the session thread that was the point of a long-lived task
      message: `maxCostUsd on ${label} reached: $${spent.toFixed(2)} of $${cap.toFixed(2)}. ` +
        `af budget ${id} --max-cost <usd> raises it and resumes; leave it to stay parked.`,
    };
  }

  const cap = config.maxRunningTasks;
  if (cap && running.size >= cap && !running.has(task.id)) {
    return {
      reason: "slot",
      message: `${running.size} tasks are already running and maxRunningTasks is ${cap}`,
    };
  }
  return undefined;
};

const ancestors = (task: TaskRecord): TaskRecord[] => {
  const chain: TaskRecord[] = [];
  const seen = new Set<string>([task.id]);
  let parent = task.request.parent;
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    const rec = store.get(parent);
    if (!rec) break;
    chain.push(rec);
    parent = rec.request.parent;
  }
  return chain;
};

export class TaskError extends Error {
  /**
   * The request field the refusal is about, as a path: `task`, `repo`,
   * `repos.1.base`, `workflow`. Whatever shows the error can put it next to
   * that field instead of in a toast that names nothing.
   */
  field?: string;
  constructor(message: string, readonly status = 400, field?: string) {
    super(message);
    this.field = field;
  }
}

const need = (id: string): TaskRecord => {
  const t = store.get(id);
  if (!t) throw new TaskError(`no task "${id}"`, 404);
  return t;
};

const KEY = /^[\w.:-]+$/;

/**
 * A task id that means something to whoever reads it later. It is not only an
 * internal handle: the jj workspace is named after it, so it shows up in the
 * operator's own `jj workspace list` and as `af-<id>@` in their log, weeks after
 * anyone remembers dispatching it. Derived from the title, then the key, then
 * the task text — a random id is the last resort rather than the default.
 */
export const deriveId = (request: SpawnRequest): string => {
  const slug = (text: string) =>
    text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 28)
      .replace(/-$/, "");
  const stem = slug(request.title ?? "") || slug(request.key ?? "") ||
    slug(request.task?.split(/\s+/).slice(0, 6).join(" ") ?? "");
  if (!stem) return `t${Date.now().toString(36)}${crypto.randomUUID().slice(0, 4)}`;
  if (!store.has(stem)) return stem;
  for (let n = 2; n < 100; n++) {
    if (!store.has(`${stem}-${n}`)) return `${stem}-${n}`;
  }
  return `${stem}-${crypto.randomUUID().slice(0, 4)}`;
};

export interface SpawnResult {
  task: TaskRecord;
  /** an existing task held this key, so nothing new was created */
  joined: boolean;
}

/** an agent picks one of these off a list, so it is as narrow as a node id */
const CHILD_WORKFLOW = /^[\w-]+$/;

/**
 * The graphs a task carries for its children, checked the way its own graph is
 * and at the same moment. Both halves of that matter: a malformed graph first
 * touched at a fan-out is found hours after whoever wrote it stopped watching,
 * and a name that shadows a bundled one would make "survey" mean one thing
 * inside this subtree and another everywhere else — the agent choosing it reads
 * the bundled description either way, since that is what its tool says.
 *
 * Each graph's `name` is set to the key it was declared under. The agent asks
 * by key and `af show` on the child prints the graph's own name, so two names
 * for one graph is a thing to get wrong in two places.
 */
const checkChildWorkflows = (
  declared: Record<string, WorkflowDef>,
): { workflows: Record<string, WorkflowDef>; lints: string[] } => {
  const workflows: Record<string, WorkflowDef> = {};
  const lints: string[] = [];
  for (const [name, def] of Object.entries(declared)) {
    if (!CHILD_WORKFLOW.test(name)) {
      throw new TaskError(
        `childWorkflows name "${name}": letters, digits, dash, underscore only — an agent picks ` +
          `it off a list`,
      );
    }
    if (bundledWorkflow(name)) {
      throw new TaskError(
        `childWorkflows "${name}" is the name of a bundled workflow. Pick another: an agent is ` +
          `told what the bundled one does, and a name that means something else here is a name ` +
          `it picks for the wrong reason.`,
      );
    }
    refuseUnknownKeys(def, "WorkflowDef", `childWorkflows.${name}`);
    if (!def || typeof def !== "object" || Array.isArray(def)) {
      throw new TaskError(`childWorkflows "${name}" is not a workflow definition`);
    }
    try {
      validateWorkflow(def);
    } catch (e) {
      throw new TaskError(`childWorkflows "${name}": ${e instanceof Error ? e.message : e}`);
    }
    const graph = normalizeWorkflow({ ...def, name });
    workflows[name] = graph;
    lints.push(...lintWorkflow(graph).map((w) => `childWorkflows.${name}: ${w}`));
  }
  return { workflows, lints };
};

/**
 * `gh` used somewhere, no token asked for. It fails at the first node that
 * reaches for it, as an auth error inside a container, which reads like the
 * container is broken rather than like one missing field on the request — and
 * by then a container has been built and a turn has been paid for.
 *
 * A warning rather than a refusal: a task can perfectly well have `gh` in its
 * prose without running it, and `env: { GH_TOKEN }` is a legitimate way to
 * supply the token that this cannot see.
 */
const GH_COMMAND = /(^|[\s;&|(`$])gh\s+[a-z]/;

const lintRequest = (request: SpawnRequest, workflow: WorkflowDef): string[] => {
  if (request.gh || request.env?.GH_TOKEN) return [];
  const where = [
    ...workflow.nodes.flatMap((n) => [
      ...(GH_COMMAND.test(n.run ?? "") ? [`node "${n.id}"`] : []),
      ...(GH_COMMAND.test(n.followUp ?? "") ? [`node "${n.id}" followUp`] : []),
    ]),
    ...(GH_COMMAND.test(request.task) ? ["the task"] : []),
    ...(GH_COMMAND.test(request.rubric ?? "") ? ["the rubric"] : []),
    ...(GH_COMMAND.test(
        typeof request.setup === "string" ? request.setup : request.setup?.run ?? "",
      )
      ? ["setup"]
      : []),
  ];
  if (!where.length) return [];
  const list = where.length > 1 ? `${where.slice(0, -1).join(", ")} and ${where.at(-1)}` : where[0];
  return [
    `${list} run${where.length > 1 ? "" : "s"} \`gh\`, but this task asked for no token — set ` +
    `gh: true (af spawn --gh) or pass one in env.GH_TOKEN. Without it the first node to reach ` +
    `for it fails on auth, which reads like a broken container rather than a missing field.`,
  ];
};

/** a docker image reference: registry, path, tag or digest — and nothing that reads as a flag */
const IMAGE_REF = /^\w[\w.\-/:@]{0,254}$/;

/**
 * What a request says about its repo and its container, checked before the
 * record exists for the same reason the graph is. Every one of these is
 * otherwise a task that sits on the board for the minute it takes to build a
 * container and then fails inside it, in docker's words or git's rather than
 * in terms of the field that was wrong.
 *
 * Returns what the repo resolved to, since working that out is most of the
 * checking: which vcs cuts the workspace, and the revision it is cut from.
 */
/** one thing wrong with a request, and the field it is wrong in */
export interface SpawnIssue {
  field: string;
  message: string;
}

/**
 * Run `f`, and pin whatever it refuses on `field` unless it already says which
 * field it means. Lets checks that predate field paths, and the ones shared
 * with other callers, report where they belong without each learning about it.
 */
const at = <T>(field: string, f: () => T): T => {
  try {
    return f();
  } catch (e) {
    if (e instanceof TaskError) {
      e.field ??= field;
      throw e;
    }
    throw new TaskError(e instanceof Error ? e.message : String(e), 400, field);
  }
};

const checkVcsAndBase = (vcs: unknown, base: unknown, where = "", prefix = "") => {
  if (vcs !== undefined && vcs !== "jj" && vcs !== "git") {
    throw new TaskError(
      `${where}vcs is "jj" or "git", got ${JSON.stringify(vcs)}`,
      400,
      `${prefix}vcs`,
    );
  }
  if (base !== undefined) {
    // a leading dash is an option to the command this ends up an argument of
    if (typeof base !== "string" || !base.trim() || base.startsWith("-")) {
      throw new TaskError(
        `${where}base must name a revision, got ${JSON.stringify(base)}`,
        400,
        `${prefix}base`,
      );
    }
  }
};

/**
 * A host path as the daemon reads it: `~/` against its own home, and without
 * a trailing slash, which would otherwise make two spellings of one repo.
 */
const repoPath = (p: string) => {
  const full = hostPath(p.trim());
  return full.length > 1 ? full.replace(/\/+$/, "") : full;
};

/** which vcs cuts this repo, and what from; refused in words naming the field that was wrong */
const checkRepo = (
  path: unknown,
  asked: Vcs | undefined,
  base: string | undefined,
  where = "",
  prefix = "",
  pathField = "repo",
): { vcs: Vcs; base: Base } => {
  if (typeof path !== "string" || !path.trim()) {
    throw new TaskError(`${where}repo must be a path`, 400, pathField);
  }
  const vcs = asked ?? detectVcs(path);
  if (!vcs) {
    throw new TaskError(
      `${where}${path} is neither a jj nor a git repository — there is no .jj or .git in it. ` +
        `For a task that fetches its own code, omit repo and clone in setup.`,
      400,
      pathField,
    );
  }
  const problem = repoProblem(path, vcs);
  if (problem) throw new TaskError(`${where}${problem}`, 400, pathField);
  try {
    return { vcs, base: resolveBase(path, vcs, base) };
  } catch (e) {
    // a base that does not resolve is the base's fault; anything else about
    // reading the repo is the path's
    throw new TaskError(
      `${where}${e instanceof Error ? e.message : String(e)}`,
      400,
      base !== undefined ? `${prefix}base` : pathField,
    );
  }
};

/** what a multi-repo task's repos may be called: a directory name and an env var suffix */
const REPO_NAME = /^[A-Za-z0-9][\w.-]{0,63}$/;

/**
 * A multi-repo request, checked repo by repo the way a single one is, and the
 * names filled in where they were left to default — on the request itself, so
 * the record says what each repo is called and a child asking for one by name
 * finds it there.
 *
 * With `issues` it keeps going past a bad repo and returns the ones that
 * resolved, so a preview can show three good repos and the reason the fourth
 * is not, rather than stopping at the first.
 */
const checkRepos = (request: SpawnRequest, issues?: SpawnIssue[]): RepoCheckout[] => {
  const list = request.repos as unknown;
  if (!Array.isArray(list) || !list.length) {
    throw new TaskError("repos is a non-empty list of { path, name?, vcs?, base? }", 400, "repos");
  }
  if (list.length > 32) {
    throw new TaskError(`repos names ${list.length}; 32 is the most a task takes`, 400, "repos");
  }
  if (request.repo !== undefined || request.vcs !== undefined || request.base !== undefined) {
    throw new TaskError(
      "repos replaces repo, vcs and base: give each repo its own vcs and base inside repos",
      400,
      "repos",
    );
  }
  const names = new Map<string, string>();
  const paths = new Set<string>();
  const out: RepoCheckout[] = [];
  (list as RepoSpec[]).forEach((spec, i) => {
    const prefix = `repos.${i}.`;
    try {
      if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
        throw new TaskError(
          `each of repos is { path, name?, vcs?, base? }, got ${JSON.stringify(spec)}`,
          400,
          `repos.${i}`,
        );
      }
      if (typeof spec.path !== "string" || !spec.path.trim()) {
        throw new TaskError(`each of repos needs a path`, 400, `${prefix}path`);
      }
      // `~/` as the daemon's home has it, as a mount's host path is: `NAME=~/x`
      // on a command line reaches here unexpanded, since no shell expands a
      // tilde in the middle of a word
      const path = repoPath(spec.path);
      if (spec.name !== undefined && typeof spec.name !== "string") {
        throw new TaskError(
          `repos name must be a string, got ${JSON.stringify(spec.name)}`,
          400,
          `${prefix}name`,
        );
      }
      const name = spec.name?.trim() || repoName(path);
      const where = `repos "${name}": `;
      if (!REPO_NAME.test(name)) {
        throw new TaskError(
          `${where}a name is letters, digits, . _ - and does not start with . or - — it is the ` +
            `checkout's directory and the suffix of $AF_BASE_<NAME>`,
          400,
          `${prefix}name`,
        );
      }
      const suffix = envSuffix(name);
      const clash = names.get(suffix);
      if (clash !== undefined) {
        throw new TaskError(
          `repos "${clash}" and "${name}" would both be $AF_BASE_${suffix}; name one of them`,
          400,
          `${prefix}name`,
        );
      }
      names.set(suffix, name);
      if (paths.has(path)) {
        throw new TaskError(`${where}${path} is named twice in repos`, 400, `${prefix}path`);
      }
      paths.add(path);
      checkVcsAndBase(spec.vcs, spec.base, where, prefix);
      const { vcs, base } = checkRepo(path, spec.vcs, spec.base, where, prefix, `${prefix}path`);
      spec.name = name;
      spec.path = path;
      out.push({ name, path, vcs, base: base.line, baseCommit: base.commit });
    } catch (e) {
      if (!issues || !(e instanceof TaskError)) throw e;
      issues.push({ field: e.field ?? `repos.${i}`, message: e.message });
    }
  });
  return out;
};

/** what the container is built from and given, apart from the repos */
const checkContainer = (request: SpawnRequest) => {
  if (
    request.image !== undefined &&
    (typeof request.image !== "string" || !IMAGE_REF.test(request.image))
  ) {
    throw new TaskError(
      `image must be a docker image reference, got ${JSON.stringify(request.image)}`,
      400,
      "image",
    );
  }
  if (request.mounts !== undefined) {
    if (!Array.isArray(request.mounts)) {
      throw new TaskError("mounts is a list of { host, at, rw? }", 400, "mounts");
    }
    request.mounts.forEach((m, i) => {
      const problem = mountProblem(m);
      if (problem) throw new TaskError(problem, 400, `mounts.${i}`);
    });
  }
  if (request.mcp !== undefined) {
    if (!request.mcp || typeof request.mcp !== "object" || Array.isArray(request.mcp)) {
      throw new TaskError(
        "mcp maps server names to { command, args?, env? } or { url }",
        400,
        "mcp",
      );
    }
    for (const [name, server] of Object.entries(request.mcp)) {
      const problem = mcpProblem(name, server);
      if (problem) throw new TaskError(problem, 400, `mcp.${name}`);
    }
  }
};

const checkEnvironment = (
  request: SpawnRequest,
  issues?: SpawnIssue[],
): { vcs?: Vcs; base: Base; repos?: RepoCheckout[] } => {
  checkVcsAndBase(request.vcs, request.base);
  if (
    !request.repo && !request.repos && (request.vcs !== undefined || request.base !== undefined)
  ) {
    throw new TaskError(
      "vcs and base describe the workspace cut from `repo`, and this task has no repo",
      400,
      request.base !== undefined ? "base" : "vcs",
    );
  }
  checkContainer(request);
  if (request.repos !== undefined) return { base: {}, repos: checkRepos(request, issues) };
  if (request.repo === undefined || request.repo === "") {
    request.repo = undefined;
    return { base: {} };
  }
  if (typeof request.repo === "string") request.repo = repoPath(request.repo);
  return checkRepo(request.repo, request.vcs, request.base);
};

const EFFORTS = ["low", "medium", "high"];

/**
 * The plain fields, which used to be taken on trust: a `maxCostUsd` of "5"
 * arrived as a string from any client that built its request from a form, and
 * a ceiling compared as a string is not a ceiling.
 */
const checkScalars = (request: SpawnRequest) => {
  if (typeof request.task !== "string" || !request.task.trim()) {
    throw new TaskError("task is required and must be a non-empty string", 400, "task");
  }
  const strings = ["title", "gates", "rubric", "model"] as const;
  for (const k of strings) {
    if (request[k] !== undefined && typeof request[k] !== "string") {
      throw new TaskError(`${k} must be a string`, 400, k);
    }
  }
  if (request.effort !== undefined && !EFFORTS.includes(request.effort)) {
    throw new TaskError(`effort is one of ${EFFORTS.join(", ")}`, 400, "effort");
  }
  const numbers = [
    ["maxCostUsd", 0, "a ceiling in USD"],
    ["idleMin", 0, "minutes of silence, 0 to disable"],
    ["nodeTimeoutMin", 0, "minutes per node"],
  ] as const;
  for (const [k, min, what] of numbers) {
    const v = request[k];
    if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < min)) {
      throw new TaskError(`${k} is ${what}: a number of at least ${min}`, 400, k);
    }
  }
  for (const k of ["gh", "hostAgentConfig"] as const) {
    if (request[k] !== undefined && typeof request[k] !== "boolean") {
      throw new TaskError(`${k} is true or false`, 400, k);
    }
  }
  for (const [exec, a] of Object.entries(request.agents ?? {})) {
    for (const k of ["contextCap", "idleCompactAt"] as const) {
      const v = a?.[k];
      if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 0)) {
        throw new TaskError(`agents.${exec}.${k} is a token count`, 400, `agents.${exec}.${k}`);
      }
    }
  }
  const setup = request.setup;
  if (
    setup !== undefined && typeof setup !== "string" &&
    (typeof setup !== "object" || setup === null || typeof setup.run !== "string")
  ) {
    throw new TaskError("setup is a command, or { run, required? }", 400, "setup");
  }
};

/** what a key would do: join a live task, retry a failed one, or nothing (it is free) */
const keyHolder = (
  request: SpawnRequest,
): { task: TaskRecord; action: "join" | "retry" } | undefined => {
  if (request.key === undefined) return undefined;
  if (typeof request.key !== "string" || !KEY.test(request.key)) {
    throw new TaskError(
      `invalid key "${request.key}": letters, digits and . : _ - only, since a key addresses a ` +
        `task in a URL`,
      400,
      "key",
    );
  }
  /**
   * The point of a key: a poll loop re-asserts what should exist on every lap,
   * and joining rather than duplicating is what makes that safe. What "already
   * exists" means depends on how the last task for this subject ended, and
   * getting that wrong is how a fleet runs away — a rule that only recognised
   * live tasks gave every failed child a fresh sibling on the next lap, so two
   * subjects became six records in three laps and would have kept going.
   */
  const held = store.byKey(request.key);
  if (held && !isTerminal(held.status)) return { task: held, action: "join" };
  // a retry wants the task that is already there — its container, its
  // workspace and its checkpoint are the state a second attempt starts from
  if (held?.status === "failed") return { task: held, action: "retry" };
  if (held?.status === "stopped") {
    throw new TaskError(
      `key "${request.key}" belongs to ${held.id}, which an operator stopped. Resuming that is ` +
        `their call: af resume ${held.id}, or spawn without the key to start something new.`,
      409,
      "key",
    );
  }
  // a succeeded task is history. Its subject coming back — a PR reopened, an
  // issue filed again — is new work, and gets a task of its own.
  return undefined;
};

interface Prepared {
  id: string;
  request: SpawnRequest;
  workflow: WorkflowDef;
  children?: { workflows: Record<string, WorkflowDef>; lints: string[] };
  environment: { vcs?: Vcs; base: Base; repos?: RepoCheckout[] };
  meta?: Record<string, string | null>;
  lints: string[];
}

/**
 * A key the types do not declare is almost always a typo or a field someone
 * imagined, and a request that carries one runs without whatever it meant —
 * silently, which is the expensive way to find out. `af schema` lists the real
 * ones.
 */
const unknownKeyMessage = (u: UnknownKey) =>
  `unknown key "${u.key}"${u.suggestion ? ` (did you mean "${u.suggestion}"?)` : ""}; ` +
  `af schema lists the fields`;
const unknownKeyField = (u: UnknownKey) => u.at ? `${u.at}.${u.key}` : u.key;

/** the same, thrown, for the endpoints that take one graph rather than a whole request */
const refuseUnknownKeys = (value: unknown, type: string, at = "") => {
  const found = unknownKeys(value, type, at);
  if (found.length) {
    throw new TaskError(
      found.map((u) => `${unknownKeyField(u)}: ${unknownKeyMessage(u)}`).join("\n"),
      400,
      unknownKeyField(found[0]),
    );
  }
};

/**
 * Everything a spawn decides before anything exists, shared by `spawn` and
 * `checkSpawn` so a preview cannot drift from what the spawn it previews will
 * do. Each part is checked on its own and the problems collected, so a request
 * with three things wrong says all three at once.
 *
 * `issues` is filled rather than thrown into: the caller decides whether one
 * is fatal (a spawn) or one line of a report (a check).
 */
const prepare = (
  input: SpawnRequest & { id?: string },
  issues: SpawnIssue[],
): Partial<Prepared> & { request: SpawnRequest } => {
  const { id: given, ...request } = input;
  const out: Partial<Prepared> & { request: SpawnRequest } = { request };
  const step = <T>(field: string, f: () => T): T | undefined => {
    try {
      return at(field, f);
    } catch (e) {
      if (!(e instanceof TaskError)) throw e;
      issues.push({ field: e.field ?? field, message: e.message });
      return undefined;
    }
  };
  // child graphs are checked with the rest of checkChildWorkflows below, which a
  // hot swap of them goes through too
  for (const u of unknownKeys({ ...request, childWorkflows: undefined }, "SpawnRequest")) {
    issues.push({ field: unknownKeyField(u), message: unknownKeyMessage(u) });
  }
  step("task", () => checkScalars(request));
  step("setupOnly", () => {
    if (request.setupOnly && !request.setup) {
      throw new TaskError("setupOnly runs only the setup, and this request has none");
    }
  });
  step("parent", () => {
    if (request.parent && !store.has(request.parent)) {
      throw new TaskError(`parent "${request.parent}" is not a task on this daemon`);
    }
  });
  step("id", () => {
    const id = given ?? deriveId(request);
    if (!/^[\w-]+$/.test(id)) {
      throw new TaskError(`invalid task id "${id}": use letters, digits, dash, underscore`);
    }
    out.id = id;
  });
  out.workflow = step("workflow", () => resolveWorkflow(request.workflow));
  // before the record exists, so a bad graph is a spawn that failed rather than
  // a task sitting there with a fan-out that cannot work
  out.children = step(
    "childWorkflows",
    () => request.childWorkflows ? checkChildWorkflows(request.childWorkflows) : undefined,
  );
  if (out.children) request.childWorkflows = out.children.workflows;
  out.environment = step("repo", () => checkEnvironment(request, issues));
  // checked before the record exists, like the graph: a bad bag is a spawn
  // that failed, not a task on the board with half its metadata
  out.meta = step("meta", () => request.meta === undefined ? undefined : metaChanges(request.meta));
  out.lints = out.workflow
    ? [
      ...lintWorkflow(out.workflow),
      ...lintRequest(request, out.workflow),
      ...missingCredentials(out.workflow),
      ...(out.children?.lints ?? []),
    ]
    : [];
  return out;
};

export const spawn = (input: SpawnRequest & { id?: string }): SpawnResult => {
  if (typeof input !== "object" || input === null) {
    throw new TaskError("a spawn request is an object", 400);
  }
  const holder = keyHolder(input);
  if (holder?.action === "join") return { task: holder.task, joined: true };
  if (holder?.action === "retry") {
    const held = holder.task;
    held.error = undefined;
    held.stoppedBy = undefined;
    store.record(held.id, {
      kind: "control",
      message: `retried: something asked for key "${input.key}" again while this task was ` +
        `failed, so it resumes rather than becoming one of a growing pile of siblings`,
    });
    launch(held);
    return { task: held, joined: true };
  }
  const issues: SpawnIssue[] = [];
  const p = prepare(input, issues);
  if (issues.length) {
    const [first, ...rest] = issues;
    throw new TaskError(
      rest.length ? `${first.message} (and ${rest.length} more)` : first.message,
      400,
      first.field,
    );
  }
  const { request, workflow, environment, meta, lints } = p as Prepared;
  const id = p.id!;
  const task: TaskRecord = {
    id,
    createdAt: new Date().toISOString(),
    status: "starting",
    request,
    workflow,
    runs: [],
    outputs: {},
    data: {},
    meta: {},
    sessions: {},
    cursors: {},
    seq: 0,
  };
  task.vcs = environment.vcs;
  task.base = environment.base.line;
  task.baseCommit = environment.base.commit;
  if (environment.repos) task.repos = environment.repos;
  store.insert(task);
  store.record(id, { kind: "spawned", message: request.title ?? request.task.slice(0, 120) });
  if (task.base) store.record(id, { kind: "spawned", message: `base ${task.base}` });
  for (const r of task.repos ?? []) {
    if (r.base) store.record(id, { kind: "spawned", message: `base ${r.name}: ${r.base}` });
  }
  if (meta) applyMeta(task, meta, "operator");
  for (const warning of lints) {
    store.record(id, { kind: "workflow", message: `lint: ${warning}` });
  }
  launch(task);
  return { task, joined: false };
};

/**
 * `checkSpawn`, plus the first turn a node would be handed: the prompt, the
 * system-prompt additions, the environment and the tool list, from a record
 * built the way spawn builds it but never stored.
 */
export const renderSpawn = async (
  input: SpawnRequest & { id?: string },
  node: string,
): Promise<SpawnCheck & { render?: RenderedTurn }> => {
  const check = checkSpawn(input);
  if (!check.ok) return check;
  const issues: SpawnIssue[] = [];
  const p = prepare(structuredClone(input), issues) as Prepared;
  const task = {
    id: p.id,
    createdAt: new Date().toISOString(),
    status: "starting",
    request: p.request,
    workflow: p.workflow,
    runs: [],
    outputs: {},
    data: {},
    meta: Object.fromEntries(
      Object.entries(p.meta ?? {}).filter((e): e is [string, string] => e[1] !== null),
    ),
    sessions: {},
    cursors: {},
    seq: 0,
    vcs: p.environment.vcs,
    base: p.environment.base.line,
    baseCommit: p.environment.base.commit,
    repos: p.environment.repos,
  } as TaskRecord;
  try {
    return { ...check, render: await renderTurn(task, node) };
  } catch (e) {
    const message = e instanceof WorkflowError ? e.message : String(e);
    return { ...check, ok: false, issues: [{ field: "render", message }] };
  }
};

/** what `checkSpawn` says a request would do; see the SDK's `SpawnCheck` */
export interface SpawnCheck {
  /** nothing in `issues`: spawning this would create (or join) a task */
  ok: boolean;
  issues: SpawnIssue[];
  /** the id the task would get */
  id?: string;
  /** a key held by a task already: spawning would join or retry it instead */
  existing?: { id: string; status: string; action: "join" | "retry" };
  workflow?: { name: string; nodes: string[] };
  /**
   * Every repo that resolved, as the task would cut it — one entry for a
   * single `repo`, named after its directory. A repo that did not resolve is
   * in `issues` instead, under its field.
   */
  repos: { name: string; path: string; vcs: string; base?: string; baseCommit?: string }[];
  /** warnings the spawn would record on the task: things that will work, but probably not as meant */
  lints: string[];
}

/**
 * A spawn that stops short of creating anything: the same checks, the same
 * resolution of every repo and base, the same lints, reported rather than
 * acted on. What the dashboard's dialog shows while the request is being
 * written, and what `af spawn --check` prints.
 *
 * Works on a copy: `prepare` fills in defaults on the request it is handed,
 * and a check must not change what the caller sends next.
 */
export const checkSpawn = (input: SpawnRequest & { id?: string }): SpawnCheck => {
  const issues: SpawnIssue[] = [];
  if (typeof input !== "object" || input === null) {
    return {
      ok: false,
      issues: [{ field: "", message: "a spawn request is an object" }],
      repos: [],
      lints: [],
    };
  }
  const copy = structuredClone(input);
  let existing: SpawnCheck["existing"];
  try {
    const holder = keyHolder(copy);
    if (holder) {
      existing = { id: holder.task.id, status: holder.task.status, action: holder.action };
    }
  } catch (e) {
    if (!(e instanceof TaskError)) throw e;
    issues.push({ field: e.field ?? "key", message: e.message });
  }
  const p = prepare(copy, issues);
  const env = p.environment;
  const repos = env?.repos
    ? env.repos.map((r) => ({
      name: r.name,
      path: r.path,
      vcs: r.vcs,
      base: r.base,
      baseCommit: r.baseCommit,
    }))
    : env?.vcs && p.request.repo
    ? [{
      name: repoName(p.request.repo),
      path: p.request.repo,
      vcs: env.vcs,
      base: env.base.line,
      baseCommit: env.base.commit,
    }]
    : [];
  return {
    ok: issues.length === 0,
    issues,
    id: p.id,
    existing,
    workflow: p.workflow
      ? { name: p.workflow.name, nodes: p.workflow.nodes.map((n) => n.id) }
      : undefined,
    repos,
    lints: p.lints ?? [],
  };
};

// ---------------------------------------------------------------------------
// what a node inside a container may ask the host to do

/**
 * A container has no route to this API — it writes lines to a spool on its
 * workspace mount and the daemon reads them host-side. That is what keeps a
 * prompt-injected agent from reaching an unauthenticated daemon that can remove
 * every other task on the box, so the policy for what a line may ask for lives
 * here, and every field it names is re-derived rather than trusted.
 */
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

/**
 * The repos a child asked for, resolved against its parent's. Pointing a task
 * at an arbitrary host path is not a container's decision, so each one asked
 * for is looked up among the parent's — by the name the parent's agents see it
 * under, or by its host path — and what the child gets is the parent's own
 * entry: its path, its vcs, the base the parent asked for. Nothing from the
 * line reaches the request except which of them.
 *
 * One repo of a single-repo parent stays a single-repo child, laid out exactly
 * as such children always were. Anything asked of a multi-repo parent keeps its
 * names, so a child of one sees its repos where the parent's agents did.
 */
const childRepos = (
  parent: TaskRecord,
  line: Record<string, unknown>,
): Pick<SpawnRequest, "repo" | "vcs" | "base" | "repos"> => {
  const wanted: unknown[] = [];
  if (line.repo !== undefined && line.repo !== null) wanted.push(line.repo);
  if (line.repos !== undefined && line.repos !== null) {
    if (!Array.isArray(line.repos)) throw new TaskError("repos is a list of repo names");
    wanted.push(...line.repos);
  }
  if (!wanted.length) return {};
  const theirs = checkouts(parent);
  const offered = theirs.length ? theirs.map((c) => c.name).join(", ") : "none";
  const picked = new Set<string>();
  for (const w of wanted) {
    const asked = str(w);
    const hit = theirs.find((c) => c.name === asked || c.path === asked);
    if (!hit) {
      throw new TaskError(
        `a child may only use its parent's repos (${offered}), named as the parent has them; ` +
          `${JSON.stringify(w)} is not one of them. Omit repos for a scratch task and clone ` +
          `into it with setup.`,
      );
    }
    picked.add(hit.name);
  }
  const chosen = theirs.filter((c) => picked.has(c.name));
  if (!parent.repos?.length) {
    const c = chosen[0];
    return { repo: c.path, vcs: parent.request.vcs, base: parent.request.base };
  }
  return {
    repos: chosen.map((c) => ({
      name: c.name,
      path: c.path,
      // the parent's own spec, not the resolved vcs: what it asked for is what
      // the child asks for, so detection answers the same way twice
      ...(() => {
        const spec = parent.request.repos?.find((s) => s.name === c.name);
        return { vcs: spec?.vcs, base: spec?.base };
      })(),
    })),
  };
};

const spawnFromNode = (parent: TaskRecord, line: Record<string, unknown>): string => {
  const live = store.childrenOf(parent.id).filter((c) => !isTerminal(c.status));
  const cap = config.maxChildren ?? 50;
  if (live.length >= cap) {
    throw new TaskError(
      `${parent.id} already has ${live.length} live children and maxChildren is ${cap}`,
    );
  }
  const task = str(line.task);
  if (!task) throw new TaskError("spawn needs a task");

  /**
   * A graph is code that runs in the child's container, so what arrives from in
   * there is a name and the host decides what it means. The parent's own
   * declarations come first, then the bundled record; a name in neither is
   * refused rather than falling back to a default nobody asked for, and the
   * refusal is published to the node that asked, because spawning is
   * asynchronous and a silent drop leaves a sweep loop re-requesting the same
   * child every lap with nothing to tell it why.
   *
   * The env var the container reads this list from is not consulted: it lives
   * inside the container, which is the thing being bounded.
   */
  if (line.workflow != null && typeof line.workflow !== "string") {
    throw new TaskError("spawn takes the name of a workflow, not a graph");
  }
  if (line.childWorkflows !== undefined) {
    throw new TaskError(
      "a task cannot hand graphs to its own children from in here; childWorkflows is declared " +
        "host-side, on the request that creates a task",
    );
  }
  const declared = parent.request.childWorkflows ?? {};
  const wanted = str(line.workflow) ?? "implement-review";
  // the declared graph itself rather than its name: the child then carries its
  // own copy and stops depending on a parent record that can be edited or reaped
  const workflow = declared[wanted] ?? (bundledWorkflow(wanted) ? wanted : undefined);
  if (!workflow) {
    const known = [...Object.keys(declared), ...Object.keys(bundled)];
    // the fact that the set is fixed host-side is what stops a sweep loop
    // re-requesting the same child every lap; saying so is enough, and an
    // instruction on top of the list would be one more thing to disagree with
    throw new TaskError(
      `no workflow "${wanted}". This task may spawn children with: ${known.join(", ")} — a set ` +
        `fixed by whoever created the task, which a retry does not change.`,
    );
  }

  const where = childRepos(parent, line);

  const { task: child, joined } = spawn({
    task,
    title: str(line.title),
    key: str(line.key),
    parent: parent.id,
    workflow,
    ...where,
    gates: str(line.gates),
    rubric: str(line.rubric),
    setup: str(line.setup),
    // validated in spawn() like every operator-supplied bag; a bad value is a
    // refusal event back to the asker, not a task with half its metadata
    meta: typeof line.meta === "object" && line.meta !== null && !Array.isArray(line.meta)
      ? line.meta as Record<string, string>
      : undefined,
    // inherited rather than offered: a child running on a different model than
    // the task tree it belongs to is a surprise, and the container has no
    // business choosing either. `childWorkflows` is pointedly not in here — the
    // reviewers a survey fans out to have no business fanning out themselves,
    // and passing the set down is what turns one compromised agent's reach into
    // the whole tree's
    model: parent.request.model,
    effort: parent.request.effort,
    gh: parent.request.gh,
    hostAgentConfig: parent.request.hostAgentConfig,
    cache: parent.request.cache,
    // The container a child runs in is the tree's, for the same reason its
    // model is: host paths and an image are not a container's to choose, and a
    // child that cannot see what its parent was given — the toolchain, the
    // corpus, the spec server the work is judged against — is a different job
    // from the one it was handed. How the repo is cut goes with the repo.
    image: parent.request.image,
    mounts: parent.request.mounts,
    mcp: parent.request.mcp,
    maxCostUsd: typeof line.maxCostUsd === "number" ? line.maxCostUsd : undefined,
    idleMin: parent.request.idleMin,
    // machine-spawned work is the case the default retain policy is wrong for:
    // nobody opens the workspace of a reviewer that approved and closed
    retain: { container: "onFailure", record: "90d", ...(line.retain as object ?? {}) },
  });
  store.record(parent.id, {
    kind: "spawn",
    from: str(line.from) ?? "agent",
    message: `${joined ? "joined" : "spawned"} ${child.id}` +
      (child.request.key ? ` (${child.request.key})` : ""),
    refs: [child.id],
  });
  return joined
    ? `${child.id} already exists for that key and is ${child.status}; nothing new was created`
    : `spawned ${child.id}`;
};

/**
 * Cross-task publishing, scoped to the family: a task may talk to itself, to the
 * task that spawned it, and to the ones it spawned. That covers a poller telling
 * one of its watchers that CI went red, and stops one compromised container from
 * addressing every task on the host.
 */
const emitFromNode = (from: TaskRecord, line: Record<string, unknown>): string => {
  const target = str(line.task);
  if (!target || target === from.id) throw new TaskError("no other task named");
  const to = store.resolve(target);
  if (!to) throw new TaskError(`no task or key "${target}"`);
  const related = to.id === from.request.parent || to.request.parent === from.id;
  if (!related) {
    throw new TaskError(
      `${to.id} is neither this task's parent nor one of its children, so it cannot be reached ` +
        `from here`,
    );
  }
  emit(to.id, {
    message: str(line.message) ?? "",
    kind: str(line.kind) ?? "handoff",
    from: `${from.id}/${str(line.from) ?? "agent"}`,
    to: Array.isArray(line.to) ? line.to.filter((x): x is string => typeof x === "string") : "*",
    refs: Array.isArray(line.refs)
      ? line.refs.filter((x): x is string => typeof x === "string")
      : undefined,
    key: str(line.key),
  });
  return `delivered to ${to.id}${
    to.status === "waiting" ? ", which was parked and is now awake" : ""
  }`;
};

// ---------------------------------------------------------------------------
// metadata: facts attached to the task by whoever has them

const META_KEY = /^[A-Za-z][\w.-]{0,63}$/;
const META_VALUE_MAX = 2000;
const META_KEYS_MAX = 64;

/**
 * What a `set` may contain, checked the same whether it came from the
 * operator or a container: a string writes, null or an empty string removes.
 * `pr` and `pr.<name>` are held to being URLs because the board renders them — a value
 * that is not would be a dead link in the one place the key exists to be
 * clicked.
 */
const metaChanges = (input: unknown): Record<string, string | null> => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new TaskError("meta wants an object of key → string, with null to remove a key");
  }
  const out: Record<string, string | null> = {};
  for (const [key, raw] of Object.entries(input)) {
    if (!META_KEY.test(key)) {
      throw new TaskError(
        `meta key "${key}" — a key starts with a letter and is letters, digits, . _ - only`,
      );
    }
    if (raw === null || raw === "") {
      out[key] = null;
      continue;
    }
    if (typeof raw !== "string") {
      throw new TaskError(`meta.${key} must be a string (or null to remove it)`);
    }
    const value = raw.trim();
    if (value.length > META_VALUE_MAX) {
      throw new TaskError(
        `meta.${key} is ${value.length} chars and the limit is ${META_VALUE_MAX}; put the ` +
          `detail in a file under the artifacts directory and point at it`,
      );
    }
    if (store.isPrKey(key) && !store.isHttpUrl(value)) {
      throw new TaskError(`meta.${key} must be an http(s) URL — the board shows it as a link`);
    }
    out[key] = value;
  }
  return out;
};

/**
 * Write the bag and say so on the stream, one event per key that actually
 * changed: a loop re-asserting the same value every lap records nothing, and
 * `key` collapses a value that keeps moving to where it ended up. Delivered
 * to every agent node, because metadata is shared state and the stream is
 * how the rest of the graph learns it moved.
 */
const applyMeta = (
  task: TaskRecord,
  changes: Record<string, string | null>,
  from: string,
): TaskRecord => {
  task.meta ??= {};
  const adding = Object.entries(changes).filter(([k, v]) => v !== null && !(k in task.meta)).length;
  if (Object.keys(task.meta).length + adding > META_KEYS_MAX) {
    throw new TaskError(
      `${task.id} would hold more than ${META_KEYS_MAX} meta keys; remove some first`,
    );
  }
  let touched = false;
  for (const [key, value] of Object.entries(changes)) {
    if ((task.meta[key] ?? null) === value) continue;
    touched = true;
    if (value === null) delete task.meta[key];
    else task.meta[key] = value;
    store.record(task.id, {
      kind: "meta",
      from,
      to: "*",
      key: `meta:${key}`,
      message: value === null ? `${key} removed` : `${key} = ${value}`,
    });
  }
  if (touched) store.changed(task.id, { immediate: true });
  return task;
};

const metaFromNode = (task: TaskRecord, line: Record<string, unknown>): string => {
  const changes = metaChanges(line.set);
  const before = { ...task.meta };
  applyMeta(task, changes, str(line.from) ?? "agent");
  const moved = Object.keys(changes).filter((k) => (before[k] ?? null) !== (task.meta[k] ?? null));
  return moved.length
    ? `meta set: ${moved.join(", ")}`
    : "meta unchanged; those values were already set";
};

export const meta = (id: string): Record<string, string> => need(id).meta ?? {};

/** the operator's write: `set` is key → string, null removes */
export const setMeta = (id: string, input: { set?: unknown }): TaskRecord =>
  applyMeta(need(id), metaChanges("set" in input ? input.set : input), "operator");

export interface EmitInput {
  /** the event itself; one or two sentences when `refs` carries the detail */
  message: string;
  /** what sort of event this is; nodes filter on it (default "external") */
  kind?: string;
  /** who is publishing — a source name, so a reader knows who is talking */
  from?: string;
  /** node ids this reaches, or "*" for every agent node (default "*") */
  to?: string | string[];
  /** pointers to the detail: paths, URLs, ids. Nothing dereferences them. */
  refs?: string[];
  /** same key = same restated fact; only the newest per key is delivered */
  key?: string;
  /** interrupt the node's current turn and deliver now, not at the next boundary */
  urgent?: boolean;
}

/**
 * Publish an event from outside the workflow: the operator, CI, a webhook, a
 * watcher on a PR. The agents inside the task publish the same events through
 * the same stream via their `emit` tool, and nothing downstream can tell the
 * difference — which is the point, since a node should care what it has been
 * told, not who was holding the pen.
 *
 * `urgent` only means anything from out here. The engine runs one node at a
 * time, so an agent's urgent event could interrupt nothing but itself.
 */
export const emit = (id: string, input: EmitInput): TaskRecord => {
  const task = need(id);
  if (!input.message?.trim()) throw new TaskError("an event needs a message");
  const to = input.to ?? "*";
  for (const target of Array.isArray(to) ? to : [to]) {
    if (target !== "*" && !task.workflow.nodes.some((n) => n.id === target)) {
      throw new TaskError(
        `no node "${target}" in this task's workflow; use "*" to reach every agent node`,
      );
    }
  }
  const kind = input.kind ?? "external";
  const ev = store.record(id, {
    kind,
    from: input.from,
    to,
    refs: input.refs?.length ? input.refs : undefined,
    key: input.key,
    urgent: input.urgent || undefined,
    message: input.message,
  });
  // Nothing is parked to offer it to yet. If no node reads it before the graph
  // parks, the park offers it then (see `parked`).
  if (ev && isLive(task.status)) (task.unoffered ??= []).push(ev.seq);
  store.changed(id, { immediate: true });
  if (input.urgent && isLive(task.status)) {
    // addressed to one node: interrupt that one; to everyone: every running node
    const targets = Array.isArray(to) ? to : [to];
    const running = activeRuns(id).map((a) => a.node);
    const named = running.filter((n) => targets.includes(n));
    if (named.length) { for (const n of named) abortNodes(id, n); }
    else abortNodes(id);
  }
  // A parked task is the case this whole mechanism exists for: news arriving
  // from outside is what a watch node is waiting for, and the same call that
  // records it is what starts the graph moving again.
  if (ev && task.status === "waiting") offerEvents(task, [ev]);
  return task;
};

/**
 * The operator's own channel, which is `emit` with the operator's name on it.
 * `urgent` interrupts the node's current turn instead of waiting for the next
 * boundary. On a finished task it revives the workflow from its checkpoint.
 */
export const interject = (
  id: string,
  input: { message: string; target?: string; urgent?: boolean },
): TaskRecord => {
  if (!input.message?.trim()) throw new TaskError("interject needs a message");
  const task = emit(id, {
    message: input.message,
    kind: "operator",
    from: "operator",
    to: input.target ?? "*",
    urgent: input.urgent,
  });
  if (isTerminal(task.status)) {
    if (!task.container) {
      throw new TaskError("task was removed; its container is gone, spawn a new task", 409);
    }
    task.error = undefined;
    task.stoppedBy = undefined;
    launch(task);
  }
  return task;
};

// ---------------------------------------------------------------------------
// escalations: what nodes address to the operator

const addressesOperator = (ev: TaskEventRecord) =>
  ev.to === "operator" || (Array.isArray(ev.to) && ev.to.includes("operator"));

/** file an event a node addressed to the operator as an open escalation */
const noteEscalation = (task: TaskRecord, ev: TaskEventRecord) => {
  if (!addressesOperator(ev) || !ev.from) return;
  task.escalations ??= [];
  task.escalations.push({
    seq: ev.seq,
    at: ev.at,
    from: ev.from,
    message: ev.message,
    refs: ev.refs,
    block: ev.block || undefined,
  });
  store.changed(task.id, { immediate: true });
};

const openEscalations = (task: TaskRecord) => (task.escalations ?? []).filter((e) => !e.resolved);

/** mark open escalations answered; returns the ones it closed */
const closeEscalations = (
  task: TaskRecord,
  by: string,
  opts: { from?: string; blocking?: boolean; seq?: number; note?: string; as?: string } = {},
) => {
  const closed = openEscalations(task).filter((e) =>
    (opts.seq === undefined || e.seq === opts.seq) &&
    (opts.from === undefined || e.from === opts.from) &&
    (opts.blocking === undefined || Boolean(e.block) === opts.blocking)
  );
  const at = new Date().toISOString();
  for (const e of closed) {
    e.resolved = {
      at,
      by,
      note: opts.note,
      as: opts.as && opts.as !== PROCEED ? opts.as : undefined,
    };
  }
  if (closed.length) store.changed(task.id, { immediate: true });
  return closed;
};

/** one open escalation, with enough of its task to act on it from a board-wide list */
export interface InboxItem extends Escalation {
  task: string;
  title?: string;
  status: TaskStatus;
  /** the task is parked on this one; resolving it is what lets the task go on */
  holding: boolean;
}

/** every open escalation on the board, oldest first */
export const inbox = (): InboxItem[] =>
  store.records().flatMap((t) =>
    openEscalations(t).map((e) => ({
      ...e,
      task: t.id,
      title: t.request.title,
      status: t.status,
      holding: t.status === "waiting" && t.wait?.reason === "blocked" && t.wait.node === e.from &&
        Boolean(e.block),
    }))
  ).sort((a, b) => a.at.localeCompare(b.at));

export interface ResolveInput {
  /**
   * What was done, or what the node should do now. Delivered to the node that
   * raised it, so its re-run reads the answer rather than hitting the same wall.
   */
  message?: string;
  /**
   * Route the blocked node on this label instead of running it again — for when
   * the operator did its job by hand. Only meaningful while the task is parked
   * on the escalation; must be one of that node's outgoing edge labels.
   */
  as?: string;
  /** answer one escalation by seq; default is every open one */
  seq?: number;
}

/**
 * Answer what a task's nodes asked the operator. A blocked task resumes: the
 * node that asked runs again with the answer in front of it, or with `as`, is
 * routed past without running. A notice that blocked nothing is simply marked
 * read.
 */
export const resolve = (id: string, input: ResolveInput = {}): TaskRecord => {
  const task = need(id);
  const open = openEscalations(task).filter((e) => input.seq === undefined || e.seq === input.seq);
  const holding = task.status === "waiting" && task.wait?.reason === "blocked"
    ? task.wait
    : undefined;
  if (!open.length && !holding) {
    throw new TaskError(
      input.seq === undefined
        ? `${id} has nothing open for the operator`
        : `${id} has no open escalation with seq ${input.seq}`,
      409,
    );
  }
  if (input.as !== undefined) {
    if (!holding) {
      throw new TaskError(
        `${id} is not parked on an escalation, so there is no node to route with --as`,
        409,
      );
    }
    const offered = outcomeLabels(task);
    const success = task.workflow.successLabels ?? ["ok", "approve"];
    if (!offered.includes(input.as) && !success.includes(input.as)) {
      throw new TaskError(
        `"${input.as}" is not a label node "${holding.node}" routes on: ` +
          [...new Set([...offered, ...success])].join(", "),
        400,
      );
    }
  }
  const note = input.message?.trim() || undefined;
  if (note) {
    // to the nodes that asked, before the wake, so the re-run reads it on its
    // first turn; quoted, since a cold session has no memory of having asked
    const askers = [...new Set(open.map((e) => e.from).concat(holding ? [holding.node] : []))]
      .filter((n) => task.workflow.nodes.some((w) => w.id === n));
    const asked = open.at(-1)?.message ?? holding?.ask;
    store.record(id, {
      kind: "operator",
      from: "operator",
      to: askers.length ? askers : "*",
      message: asked
        ? `re your escalation ("${asked.replace(/\s+/g, " ").slice(0, 300)}"): ${note}`
        : note,
    });
  }
  closeEscalations(task, "operator", { seq: input.seq, note, as: input.as });
  if (holding && (input.seq === undefined || open.some((e) => e.block))) {
    return wake(task, input.as ?? PROCEED, "operator");
  }
  store.changed(id, { immediate: true });
  return task;
};

// ---------------------------------------------------------------------------
// waiting: parking, waking, and the operator's override

/**
 * The wait node's own view of what it is parked on, or undefined if it is not a
 * wait node. A host hold in front of a wait node is not the wait node's park:
 * read as one, its timer counted as the node's quiet firings and events woke it
 * on the node's labels, only for the next admission to hold it again and drop
 * the wake.
 */
const waitSpecOf = (task: TaskRecord) => {
  if (isHostHold(task.wait)) return undefined;
  const node = task.workflow.nodes.find((n) => n.id === task.wait?.node);
  return node && normalizeNode(node).exec === "wait" ? node.wait ?? {} : undefined;
};

/**
 * Hand a parked task its answer and let the graph run again. The label is what
 * the wait node's edges route on; for a task parked by a budget or a slot there
 * is no label to give, and resolving simply means running the node it was held
 * in front of.
 */
const wake = (task: TaskRecord, label: string, by: string) => {
  if (!task.wait) return task;
  /**
   * A label of its own on a host hold — af approve on a gate, af poke --label
   * on a wait node, while the disk or the budget holds it — is an answer to
   * the park beneath, which had none yet. The engine peels the hold and keeps
   * only what is beneath, so it is put there, or it would be dropped with the
   * hold and the node parked again on the question it was just answered.
   */
  const beneath = task.wait.beneath;
  if (
    isHostHold(task.wait) && beneath && beneath.resolved === undefined && label !== PROCEED
  ) {
    if (beneath.reason === "blocked") {
      closeEscalations(task, by, { from: beneath.node, blocking: true, as: label });
    }
    beneath.resolved = label;
    beneath.resolvedBy = by;
    beneath.settleUntil = undefined;
    beneath.pending = undefined;
  }
  // whatever woke it answered what was holding it
  if (task.wait.reason === "blocked") {
    closeEscalations(task, by, { from: task.wait.node, blocking: true, as: label });
  }
  task.wait.resolved = label;
  task.wait.resolvedBy = by;
  task.wait.settleUntil = undefined;
  task.wait.pending = undefined;
  store.record(task.id, {
    kind: "control",
    node: task.wait.node,
    message: `woke on ${by} → ${label}`,
  });
  task.error = undefined;
  task.stoppedBy = undefined;
  launch(task);
  return task;
};

/**
 * The label a wake gets when the event that caused it named none of its own —
 * whatever the node nominated for a poke, else its timer's, else its first
 * trigger's, else the conventions. Shared with `poke`, because "stop waiting,
 * go now" has to mean the same thing whether an operator said it or an urgent
 * event did.
 */
const nudgeLabel = (spec: ReturnType<typeof waitSpecOf>): string =>
  spec?.poke ?? spec?.after?.label ?? (spec?.on?.length ? spec.on[0].label : undefined) ??
    (spec ? TICK_LABEL : PROCEED);

/**
 * Events have landed on a parked task: one as it arrives, or a batch the park
 * collected from a turn that was still running when they came in (see
 * `parked`). A batch is one decision, not one per event, because the first
 * wake would win and seq order is not priority: an operator note that came in
 * a second before a CI result would wake a watch loop on its poke label and
 * skip the route its author declared for CI.
 *
 * Waking is not immediate when the node asked to settle: the first match
 * starts a hold, every further match pushes it out, and the sweep wakes it once
 * the hold expires. Eight review comments left in one sitting are one thing
 * that happened.
 *
 * `urgent` means "deliver now, not at the next boundary", and on a parked task
 * the next boundary can be hours away — a watch node's timer, a settle hold, or
 * nothing at all if the event matches no trigger. So urgent wakes it, on
 * whatever label a poke would have used. Where it cannot — a question only a
 * human can answer, a ceiling only the operator can raise — it says so on the
 * stream rather than being quietly filed away, which is what it used to be.
 */
const offerEvents = (task: TaskRecord, events: TaskEventRecord[]) => {
  const wait = task.wait;
  if (!wait || task.status !== "waiting" || !events.length) return;
  // a restated fact is offered at its latest value: CI that went red and then
  // green during the turn should not wake the park on red
  const latest = new Map<string, number>();
  for (const ev of events) if (ev.key !== undefined) latest.set(ev.key, ev.seq);
  const batch = events.filter((ev) => ev.key === undefined || latest.get(ev.key) === ev.seq);
  const urgent = batch.find((ev) => ev.urgent);
  const operator = batch.find((ev) => ev.kind === "operator");
  const spec = waitSpecOf(task);
  const undeliverable = (why: string) => {
    if (!urgent) return;
    store.record(task.id, {
      kind: "control",
      node: wait.node,
      message: `an urgent event arrived but could not be delivered now: ${why}`,
    });
    store.changed(task.id, { immediate: true });
  };

  /**
   * An escalation is a node asking the operator for something, and an operator
   * note is the operator answering — whether or not they reached for resolve.
   * Only a note written after the question can be an answer to it, which
   * matters for a batch: a note from earlier in the turn is what the node had
   * already been told when it escalated.
   */
  if (!spec && wait.reason === "blocked") {
    const asked = Math.max(
      0,
      ...(task.escalations ?? [])
        .filter((e) => e.from === wait.node && e.block && !e.resolved)
        .map((e) => e.seq),
    );
    if (batch.some((ev) => ev.kind === "operator" && ev.seq > asked)) {
      wake(task, PROCEED, "operator");
      return;
    }
  }

  // A park that is not a wait node — budget, slot — has nothing to route on and
  // nothing an event should shortcut. Waking it would spend past the very
  // ceiling that parked it, which is not urgency's to decide.
  if (!spec) {
    // A host hold is not the last word on these, as a park is: the graph is
    // still headed into whatever park it covers, so they wait for the next
    // park's offer (see `parked`) instead of being spent on one that cannot
    // take them.
    if (isHostHold(wait)) {
      const queued = new Set(task.unoffered ?? []);
      for (const ev of events) queued.add(ev.seq);
      task.unoffered = [...queued].sort((a, b) => a - b);
      store.changed(task.id, { immediate: true });
    }
    return undeliverable(
      `this task is parked on ${wait.reason}, and only ${
        wait.reason === "budget"
          ? `af budget ${task.id} --max-cost, or af poke --force`
          : wait.reason === "blocked"
          ? `the operator clears that: af resolve ${task.id} "<what you fixed>"`
          : wait.reason === "usage"
          ? `the usage window resetting, or af poke ${task.id}`
          : wait.reason === "disk"
          ? "freeing disk on the host"
          : "a slot"
      } clears that`,
    );
  }

  const matches = batch.flatMap((ev) => {
    const trigger = (spec.on ?? []).find((t) => t.kind === ev.kind);
    return trigger ? [{ ev, trigger }] : [];
  });

  /**
   * A gate is the one park no event may resolve on its own: the answer has to
   * be the one the operator actually gave (see `approve`), and no amount of
   * urgency makes one up. A gate that also declared triggers still routes on
   * those.
   */
  if (spec.ask && !matches.length) {
    return undeliverable(
      `it is waiting on you to answer: ${spec.ask} — af approve ${task.id} --label <...>`,
    );
  }

  /**
   * The operator talking to a parked task always wakes it, and so does
   * anything urgent. A graph that declares what an operator note means routes
   * on that, and it matters which: waking a watch loop on its timer label sends
   * it to poll the world, find nothing changed, and park again — with the
   * instruction still unread. So a declared trigger wins, including one a
   * settle hold is already sitting on, and the poke label is the fallback that
   * exists only so a graph that never thought about it still stirs.
   *
   * Anything else that matches no trigger waits for whatever the node was
   * actually parked on, and reaches the next node that runs.
   */
  if (!matches.length) {
    const now = operator ?? urgent;
    if (now) wake(task, wait.pending ?? nudgeLabel(spec), now.kind);
    return;
  }

  // urgent skips the settle hold for the same reason it skips the timer: the
  // hold exists to batch a burst of ordinary news, and this is not that
  if (!spec.settle || urgent) {
    const first = matches[0];
    wake(task, first.trigger.label, first.ev.kind);
    return;
  }
  // a hold routes on the last match, as it would had these arrived one by one
  wait.pending = matches.at(-1)!.trigger.label;
  wait.settleUntil = new Date(Date.now() + parseDuration(spec.settle)).toISOString();
  store.changed(task.id, { immediate: true });
};

/**
 * "Stop waiting, go now." The label depends on what the task is parked on,
 * because guessing wrong is worse than refusing: a timer wants its own tick, an
 * event wait wants whatever its author nominated, and a question put to a human
 * has no answer that can be inferred from impatience.
 */
export const poke = (id: string, opts: { label?: string; force?: boolean } = {}): TaskRecord => {
  const task = need(id);
  if (task.status !== "waiting" || !task.wait) {
    throw new TaskError(`${id} is ${task.status}, not waiting on anything`, 409);
  }
  const wait = task.wait;
  if (wait.reason === "human") {
    throw new TaskError(
      `${id} is waiting on you to answer: ${wait.ask ?? "(no question recorded)"}\n` +
        `A poke cannot guess which answer you meant — use af approve ${id} ` +
        `--label <${outcomeLabels(task).join("|")}>`,
      409,
    );
  }
  if (wait.reason === "budget" && !opts.force) {
    throw new TaskError(
      `${id} is parked on a budget you set: ${wait.ask ?? ""}\n` +
        `Pass --force to spend past it; the override is recorded on the task.`,
      409,
    );
  }
  const label = opts.label ?? nudgeLabel(waitSpecOf(task));
  if (wait.reason === "budget" && opts.force) {
    store.record(id, {
      kind: "control",
      message: `operator overrode the ${wait.reason} park`,
    });
  }
  return wake(task, label, "operator");
};

/**
 * Everything that could park this task on cost, and what each has spent. The
 * ceiling alone does not answer the only question an operator has at a budget
 * park — what to raise it to — and the three scopes fail differently enough
 * that "which one stopped me" is a real question too.
 */
export interface BudgetView {
  id: string;
  /** this task's own ceiling, if it has one */
  maxCostUsd?: number;
  /** what this task's own runs have cost */
  spentUsd: number;
  /** this task plus everything it spawned, which is what its own ceiling bounds */
  spentTreeUsd: number;
  /** ancestors carrying a ceiling, nearest first — any of them can park this task */
  ancestors: { id: string; maxCostUsd: number; spentTreeUsd: number }[];
  /** host-wide rolling windows from config.json */
  windows: { window: string; capUsd: number; spentUsd: number }[];
}

/**
 * Where this task's files are on the host. The container stops two minutes into
 * a park, so `docker exec` fails exactly when someone most wants to read what a
 * watcher has been keeping — and finding the path meant a `docker inspect` for
 * the mount source.
 */
export interface TaskPaths {
  id: string;
  /** the mount root: harness, refs, spool */
  workspace: string;
  /** where agents are told to put anything written for another agent to read */
  refs: string;
  /**
   * What agents left for the operator to look at. On the mount while the
   * workspace exists, under logs once it has been torn down — the one
   * directory of a task's that teardown keeps.
   */
  artifacts: string;
  /** node transcripts, one file per node/visit */
  logs: string;
  /** working directory inside the container, which is not the mount root */
  cwd?: string;
}

/**
 * Where the artifacts are right now: written on the workspace mount, moved
 * under logs when the workspace goes, so the answer is whichever exists — and
 * the mount while it does, since that is where a running node is still adding.
 */
export const artifactsDir = (task: TaskRecord): string => {
  const onMount = `${stateDir()}/ws/${task.id}/artifacts`;
  try {
    if (Deno.statSync(onMount).isDirectory) return onMount;
  } catch {
    // torn down, or never set up
  }
  return `${stateDir()}/logs/${task.id}/artifacts`;
};

export const paths = (id: string): TaskPaths => {
  const task = need(id);
  const ws = `${stateDir()}/ws/${task.id}`;
  return {
    id: task.id,
    workspace: ws,
    refs: `${ws}/refs`,
    artifacts: artifactsDir(task),
    logs: `${stateDir()}/logs/${task.id}`,
    cwd: task.cwd,
  };
};

export interface ArtifactEntry {
  /** relative to the artifacts directory; what the serve route takes */
  path: string;
  size: number;
  modifiedAt?: string;
}

export interface ArtifactListing {
  /** host path of the directory the entries are relative to */
  dir: string;
  files: ArtifactEntry[];
  /** more files exist than were listed */
  truncated: boolean;
}

const ARTIFACTS_MAX = 500;
const ARTIFACTS_DEPTH = 8;

/**
 * Every regular file under the artifacts directory. Symlinks are skipped
 * rather than followed: the directory is written from inside a container, and
 * a link out of it is the one way a listing could name a file the serve route
 * must then refuse. Dotfiles are skipped because nothing an agent leaves for a
 * person is hidden on purpose.
 */
export const artifacts = async (id: string): Promise<ArtifactListing> => {
  const dir = artifactsDir(need(id));
  const files: ArtifactEntry[] = [];
  let truncated = false;
  const walk = async (rel: string, depth: number) => {
    if (depth > ARTIFACTS_DEPTH) return;
    const entries: Deno.DirEntry[] = [];
    try {
      for await (const entry of Deno.readDir(rel ? `${dir}/${rel}` : dir)) entries.push(entry);
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory) {
        await walk(path, depth + 1);
        continue;
      }
      if (!entry.isFile) continue;
      if (files.length >= ARTIFACTS_MAX) {
        truncated = true;
        return;
      }
      const stat = await Deno.stat(`${dir}/${path}`).catch(() => undefined);
      files.push({ path, size: stat?.size ?? 0, modifiedAt: stat?.mtime?.toISOString() });
    }
  };
  await walk("", 0);
  return { dir, files, truncated };
};

export const budget = (id: string): BudgetView => {
  const task = need(id);
  return {
    id: task.id,
    maxCostUsd: task.request.maxCostUsd,
    spentUsd: spentByTask(task),
    spentTreeUsd: spentByTree(task.id),
    ancestors: ancestors(task).flatMap((a) =>
      a.request.maxCostUsd === undefined
        ? []
        : [{ id: a.id, maxCostUsd: a.request.maxCostUsd, spentTreeUsd: spentByTree(a.id) }]
    ),
    windows: (Object.entries(WINDOW_MS) as [keyof typeof WINDOW_MS, number][]).flatMap(
      ([window, ms]) => {
        const cap = config.budget?.[window];
        return cap === undefined
          ? []
          : [{ window, capUsd: cap, spentUsd: spentSince(Date.now() - ms) }];
      },
    ),
  };
};

/**
 * Move a live task's ceiling. `admit` re-reads `request.maxCostUsd` from the
 * store before every node, so the only thing missing was a way to write it —
 * and without one, the only path past a budget park was teardown and respawn,
 * which discards the session thread that is the whole value of a task that has
 * been watching something for a week.
 *
 * A raise resumes the task itself rather than leaving a poke to do. The reverse
 * does not: lowering a ceiling, or putting one on a task that had none, is not
 * an instruction to start running. Whether the raise is actually enough is left
 * to `admit` on the next node — an ancestor's ceiling or a host window can hold
 * it back, and re-parking with that named tells the operator what really has it.
 */
export const setBudget = (
  id: string,
  input: { maxCostUsd?: number | null },
): TaskRecord => {
  const task = need(id);
  const next = input.maxCostUsd === null ? undefined : input.maxCostUsd;
  if (next !== undefined && (typeof next !== "number" || !Number.isFinite(next) || next < 0)) {
    throw new TaskError("maxCostUsd must be a non-negative number, or null to remove the ceiling");
  }
  const prev = task.request.maxCostUsd;
  if (prev === next) throw new TaskError(`${id} already has that ceiling; nothing changed`, 409);
  task.request.maxCostUsd = next;

  const spent = spentByTree(task.id);
  const describe = (v?: number) => v === undefined ? "none" : `$${v.toFixed(2)}`;
  store.record(id, {
    kind: "control",
    from: "operator",
    message: `maxCostUsd ${describe(prev)} → ${describe(next)} (subtree has spent ` +
      `$${spent.toFixed(2)})`,
  });

  const unblocks = next === undefined ? prev !== undefined : prev !== undefined && next > prev;
  if (task.status === "waiting" && task.wait?.reason === "budget" && unblocks) {
    return wake(task, PROCEED, "operator");
  }
  store.changed(id, { immediate: true });
  return task;
};

/** every label a parked gate could be answered with, read off its outgoing edges */
const outcomeLabels = (task: TaskRecord): string[] => {
  const node = task.wait?.node;
  const labels = task.workflow.edges.filter((e) => e.from === node).map((e) => e.when ?? "ok");
  return [...new Set(labels)];
};

/**
 * Answer a gate. The available answers are the wait node's outgoing edge
 * labels, so a graph that offers approve/revise/decline needs nothing added
 * here and nothing added to the dashboard either.
 */
export const approve = (
  id: string,
  input: { label: string; message?: string },
): TaskRecord => {
  const task = need(id);
  if (task.status !== "waiting" || !task.wait) {
    throw new TaskError(`${id} is ${task.status}, not waiting for an answer`, 409);
  }
  const offered = outcomeLabels(task);
  if (offered.length && !offered.includes(input.label)) {
    throw new TaskError(
      `"${input.label}" is not one of the answers node "${task.wait.node}" routes on: ` +
        offered.join(", "),
      400,
    );
  }
  if (input.message?.trim()) {
    // recorded before the wake so the node it lands in front of sees it on its
    // first turn rather than its second
    store.record(id, {
      kind: "operator",
      from: "operator",
      to: "*",
      message: input.message,
    });
  }
  return wake(task, input.label, "operator");
};

/** interrupt the running workflow; container + workspace are kept for inspection */
export const stop = async (id: string): Promise<TaskRecord> => {
  const task = need(id);
  const live = running.get(id);
  if (!live) {
    // A parked task has no fiber to interrupt, but it does have a wake pending,
    // and leaving that armed means a "stopped" task starts itself an hour later.
    if (task.status === "waiting") {
      store.record(id, {
        kind: "control",
        node: task.wait?.node,
        message: `stop requested while parked (${task.wait?.reason}); the wait is cancelled`,
      });
      task.wait = undefined;
      task.stoppedBy = "operator";
      setStatus(task, "stopped");
    }
    return task;
  }
  store.record(id, { kind: "control", message: "stop requested" });
  task.stoppedBy = "operator";
  live.abort.abort();
  await live.done;
  /**
   * The node's own cancel already killed the turn it knew about. This is for
   * the one it did not: anything an agent left running is invisible to the
   * engine, outlives the fiber that started it, and — for an agent — goes on
   * spending the operator's model quota with nobody reading the result.
   */
  if (task.container) await killTaskProcesses(task.container);
  return task;
};

/** continue a stopped task from its checkpoint */
export const resume = (id: string): TaskRecord => {
  const task = need(id);
  if (task.status === "waiting") return poke(id);
  if (!isTerminal(task.status)) {
    throw new TaskError(
      `task is already ${task.status}` +
        (task.status === "starting"
          ? " — its container is still coming up, which can take a while after the docker VM " +
            "has been down. Nothing is lost by waiting; af stop first if it never gets there."
          : ""),
      409,
    );
  }
  if (!task.container) {
    throw new TaskError("task has no container (cleaned up); spawn a new task", 409);
  }
  if (!task.checkpoint) {
    throw new TaskError(
      "task finished its graph, so there is nothing to resume — use rerun --from <node>",
      409,
    );
  }
  task.error = undefined;
  task.stoppedBy = undefined;
  // a park cancelled by a stop must not be re-entered with its old deadline
  task.wait = undefined;
  // and whatever the node was blocked on is taken as dealt with: it runs again
  closeEscalations(task, "resume", { blocking: true });
  store.record(id, { kind: "control", node: task.checkpoint.node, message: "resumed" });
  launch(task);
  return task;
};

/**
 * Pick up everything a restart interrupted. Only tasks the daemon itself
 * stopped: an `af stop` is a decision, and a startup that overrode it would
 * make stopping a task impossible across a reboot.
 *
 * Started a few at a time, because a host waking from sleep is the common case
 * and twelve simultaneous `docker start`s plus twelve agent turns is a worse
 * first minute than a staggered one.
 */
export const autoResume = async (concurrency = 2) => {
  const orphans = store.records().filter((t) =>
    t.status === "stopped" && t.stoppedBy === "daemon" && t.container && t.checkpoint
  );
  const parked = store.records().filter((t) => t.status === "waiting" && t.wait);
  if (parked.length) {
    console.log(`${parked.length} task(s) parked; the sweep re-arms their timers`);
  }
  if (!orphans.length) return;
  console.log(`auto-resuming ${orphans.length} task(s) interrupted by a restart`);
  for (let i = 0; i < orphans.length; i += concurrency) {
    const batch = orphans.slice(i, i + concurrency);
    for (const task of batch) {
      store.record(task.id, {
        kind: "control",
        node: task.checkpoint?.node,
        message: "auto-resumed after daemon restart",
      });
      task.error = undefined;
      task.stoppedBy = undefined;
      launch(task, { autoResumed: true });
    }
    await Promise.race([
      Promise.all(batch.map((t) => running.get(t.id)?.done ?? Promise.resolve())),
      new Promise((r) => setTimeout(r, 4000)),
    ]);
  }
};

export interface RerunOptions {
  /** node to restart at; defaults to the last node that did not succeed */
  from?: string;
  /**
   * "keep" continues the agent's existing conversation (default). "fresh"
   * mints a new session for the node's session key, so it re-reads the full
   * prompt with no memory of its previous attempts — as do any other nodes
   * sharing that key.
   */
  session?: "keep" | "fresh";
  /**
   * Restore the workspace's tracked files to their state when that node last
   * started. Reverts files in this workspace ONLY: bookmarks, pushed
   * branches, PRs, containers the agent started, and anything else outside
   * the workspace stay exactly as they are.
   */
  resetWorkspace?: boolean;
  /** stop a running task first, and proceed past nodes marked effects: external */
  force?: boolean;
  /**
   * An operator note recorded before the node starts, so it reaches that node on
   * the turn this rerun triggers rather than the one after. Rerouting somewhere
   * and saying why are the same act — done as two calls, the note either lands a
   * turn late or races the launch, and the node redoes exactly what it did
   * before while the reason sits unread on the stream.
   */
  message?: string;
}

export const rerun = async (id: string, opts: RerunOptions = {}): Promise<TaskRecord> => {
  const task = need(id);
  if (isLive(task.status)) {
    if (!opts.force) {
      throw new TaskError(
        `${id} is running "${
          activeRuns(id).map((a) => a.node).join('", "') || "a node"
        }" right now. Passing force ` +
          `stops it first — the turn is killed inside the container and recorded as cancelled, ` +
          `then the graph restarts from the node you named.`,
        409,
      );
    }
    await stop(id);
  }
  /**
   * A parked task has no running node, so rerunning from anywhere is safe and
   * does not need force — but the park has to go, or the graph would arrive back
   * at that wait node holding a deadline that expired while it was away.
   */
  if (task.wait) {
    store.record(id, {
      kind: "control",
      node: task.wait.node,
      message: `wait at "${task.wait.node}" cancelled by a rerun`,
    });
    task.wait = undefined;
    closeEscalations(task, "rerun", { blocking: true });
  }
  if (!task.container) {
    throw new TaskError("task has no container (cleaned up); spawn a new task", 409);
  }

  const from = opts.from ?? lastUnsuccessfulNode(task);
  if (!from) throw new TaskError("nothing to rerun; pass a node id via from", 400);
  const node = task.workflow.nodes.find((n) => n.id === from);
  if (!node) throw new TaskError(`no node "${from}" in this task's workflow`, 400);

  /**
   * Re-running an external-effects node can duplicate a push, a PR, a deploy —
   * nothing here can undo those, so make the operator say it out loud. But only
   * for the ones that have actually run: a graph where `ship` is merely
   * downstream of `implement` has nothing outside the workspace to duplicate
   * until `ship` has been there, and refusing anyway put the same alarming
   * message and the same `--force` in front of the safe case and the dangerous
   * one. What that teaches is reflexive forcing, which is the opposite of what
   * the guard is for.
   *
   * A run that started counts, finished or not: a node killed mid-turn may
   * already have pushed.
   */
  if (!opts.force) {
    const external = reachableExternalNodes(task.workflow, from)
      .filter((id) => task.runs.some((r) => r.node === id));
    if (external.length) {
      throw new TaskError(
        `node(s) ${external.join(", ")} are marked effects: "external", have already run, and ` +
          `can run again from "${from}". Re-running them may duplicate whatever they created ` +
          `outside the workspace (branches, PRs, deploys) — nothing agentflow does reverts that. ` +
          `Pass force to proceed.`,
        409,
      );
    }
  }

  if (opts.resetWorkspace) {
    const snapshot = [...task.runs].reverse().find((r) =>
      r.node === from && (r.commit || Object.keys(r.commits ?? {}).length)
    );
    if (!snapshot) {
      throw new TaskError(
        `no workspace snapshot recorded for node "${from}" (it may predate snapshots, or the ` +
          `task has no repo)`,
        409,
      );
    }
    const restored = await Effect.runPromise(restoreWorkspace(task, snapshot)).catch((e) => {
      throw new TaskError(String(e?.message ?? e), 409);
    });
    // a repo the snapshot did not reach is left as it is, and says so: a rerun
    // that put back two repos of three is not one that reset the workspace
    const missed = task.repos?.length
      ? checkouts(task).filter((c) => !snapshot.commits?.[c.name]).map((c) => c.name)
      : [];
    store.record(id, {
      kind: "control",
      node: from,
      message: `workspace files restored to ${restored.join(", ")}${
        missed.length ? `; no snapshot of ${missed.join(", ")}, left as it was` : ""
      } (files only — pushes, PRs and other external effects are untouched)`,
    });
  }

  if (opts.session === "fresh") {
    // normalized: a legacy `type: "agent"` node is on "coder" without saying so
    const key = normalizeNode(node).session ?? "none";
    if (key !== "none" && task.sessions[key]) {
      delete task.sessions[key];
      // what the old thread was shown is not what the new one knows
      delete task.cursors[key];
      if (task.held) delete task.held[key];
      if (task.heard) delete task.heard[key];
      store.record(id, { kind: "control", node: from, message: `session "${key}" reset` });
    }
  }

  task.error = undefined;
  task.stoppedBy = undefined;
  // a node inside a fork's branch cannot run on its own: its siblings and its
  // join have to run with it, so the rerun restarts the outermost fork around it
  const restartAt = outermostFork(task.workflow, from) ?? from;
  task.checkpoint = { node: restartAt };
  if (restartAt !== from) {
    store.record(id, {
      kind: "control",
      node: restartAt,
      message: `"${from}" runs inside fork "${restartAt}", so the rerun restarts that fork`,
    });
  }
  // before the control event and before the launch, so the node's very first
  // prompt carries it
  if (opts.message?.trim()) {
    store.record(id, {
      kind: "operator",
      from: "operator",
      to: "*",
      message: opts.message,
    });
  }
  store.record(id, { kind: "control", node: from, message: `rerun from "${from}"` });
  launch(task);
  return task;
};

/** the node of the most recent run that did not produce a success label */
const lastUnsuccessfulNode = (task: TaskRecord): string | undefined => {
  const success = task.workflow.successLabels ?? ["ok", "approve"];
  const bad = [...task.runs].reverse().find((r) => !success.includes(r.status));
  return bad?.node ?? task.checkpoint?.node ?? task.runs.at(-1)?.node;
};

/**
 * Nodes marked effects: "external" reachable from `start` by following edges.
 * Reachability alone is not the question a rerun asks — see `rerun`, which
 * narrows this to the ones that have something out there already.
 */
const reachableExternalNodes = (wf: WorkflowDef, start: string): string[] => {
  const seen = new Set<string>([start]);
  const queue = [start];
  const found: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    const node = wf.nodes.find((n) => n.id === id);
    if (node?.effects === "external") found.push(id);
    for (const e of wf.edges) {
      if (e.from === id && !seen.has(e.to) && !e.to.startsWith("@")) {
        seen.add(e.to);
        queue.push(e.to);
      }
    }
  }
  return found;
};

/**
 * Replace the task text — what `{{task}}` renders and every judge is measuring
 * against.
 *
 * An interjection could not do this, and the gap was not cosmetic. An addition
 * composes with the original text; a removal contradicts it, and the original
 * text kept winning: cold-session nodes re-read `{{task}}` on every visit, so a
 * verifier and a reviewer went on reporting a withdrawn requirement as missing
 * round after round while the implementer had been told twice to take it out.
 * Caught between the two, an implementer will eventually decide its workspace
 * is being corrupted and defend the withdrawn code — which is exactly what one
 * did, with a script that restored it before every commit.
 *
 * The amendment is also published, because replacing the text is only half of
 * it: a warm thread was told the old task once and will never re-read anything,
 * so it has to hear that what it was told is void. Keyed, so a second amendment
 * supersedes the first rather than delivering a history of the requirements.
 */
export const setTask = (
  id: string,
  text: string,
  opts: { interrupt?: boolean } = {},
): TaskRecord => {
  const task = need(id);
  if (typeof text !== "string" || !text.trim()) {
    throw new TaskError("the replacement task text must be a non-empty string", 400);
  }
  if (task.request.task.trim() === text.trim()) {
    throw new TaskError("that is the text this task already has", 400);
  }
  task.request.task = text;
  return emit(id, {
    kind: "operator",
    from: "operator",
    key: "task",
    urgent: opts.interrupt,
    message: `THE TASK TEXT YOU WERE GIVEN IS NO LONGER CURRENT. What follows replaces it whole
— it is not an addition. Anything the old text asked for and this one does not is
withdrawn, so work already done for it comes back out, and any verdict published
before now was measured against text that no longer holds.

${text}`,
  });
};

/**
 * Replace the task's workflow. Validated before it lands, so a bad edit is
 * rejected whole rather than half-applied. A running node keeps the prompt it
 * was already handed; the new graph takes effect at the next node boundary —
 * pass interrupt to kill the current node so it re-runs under the new
 * definition immediately.
 */
export const setWorkflow = (
  id: string,
  def: WorkflowDef,
  opts: { interrupt?: boolean } = {},
): TaskRecord => {
  const task = need(id);
  const live = running.has(id);
  refuseUnknownKeys(def, "WorkflowDef", "workflow");
  try {
    validateWorkflow(def, {
      runningNodes: live ? activeRuns(id).map((a) => a.node) : undefined,
      checkpointNodes: checkpointNodes(task.checkpoint),
    });
  } catch (e) {
    throw new TaskError(e instanceof Error ? e.message : String(e), 400);
  }
  task.workflow = normalizeWorkflow(def);
  store.record(id, {
    kind: "workflow",
    message: `workflow replaced (${def.nodes.length} nodes, ${def.edges?.length ?? 0} edges)`,
  });
  store.changed(id, { immediate: true });
  if (opts.interrupt && live) abortNodes(id);
  return task;
};

/**
 * Replace the graphs this task hands its children, checked exactly as spawn
 * checks them so a hot swap cannot put something in that spawn would have
 * refused.
 *
 * Only children spawned after this see it. The ones already running hold their
 * own copy of the graph they were created with, which is the right shape for
 * what this is for — moving a fleet's reviewers onto a different agent without
 * disturbing the reviews already in flight — but it does mean a swap is not
 * retroactive, and the event says so where an operator will read it.
 */
export const setChildWorkflows = (
  id: string,
  declared: Record<string, WorkflowDef>,
): TaskRecord => {
  const task = need(id);
  let checked;
  try {
    checked = checkChildWorkflows(declared);
  } catch (e) {
    throw e instanceof TaskError ? e : new TaskError(String(e), 400);
  }
  task.request.childWorkflows = checked.workflows;
  const names = Object.keys(checked.workflows);
  store.record(id, {
    kind: "workflow",
    message: `child workflows replaced (${names.length ? names.join(", ") : "none"}) — ` +
      `children spawned from here on get these; the ones already running keep the graph ` +
      `they were created with`,
  });
  for (const lint of checked.lints) {
    store.record(id, { kind: "workflow", message: `lint: ${lint}` });
  }
  store.changed(id, { immediate: true });
  return task;
};

/**
 * What a workspace teardown left in the operator's repo on purpose, as the tail
 * of a sentence. Only git has anything to say: a branch with commits on it and
 * a snapshot of uncommitted work are the task's output, and the operator should
 * hear where it went from the same message that says the checkout is gone.
 */
const keptNote = (task: TaskRecord, kept: string[]): string =>
  !kept.length
    ? ""
    : task.repos?.length
    ? `; kept ${kept.join(", ")}`
    : `; kept in ${task.request.repo}: ${kept.join(", ")}`;

/**
 * keptNote plus where the artifacts went — a path that changed under anything
 * pointing at the old one — and, when they could not be moved, that the
 * workspace directory was left so they were not deleted with it.
 */
const teardownNote = (task: TaskRecord, t: Teardown): string =>
  keptNote(task, t.kept) +
  (t.artifacts ? `; artifacts moved to ${t.artifacts}` : "") +
  (t.workspaceLeft ? `; ${t.workspaceLeft}` : "");

/**
 * Granular cleanup, keeping the task record and history. container: docker rm
 * (disables revive). workspace: take it out of the repo — jj workspace forget,
 * or the git worktree, keeping whatever holds work — move its artifacts under
 * logs, and delete its directory. Refused while the task is running. The
 * record comes back with what the teardown did attached as `cleanup`.
 */
export const cleanup = async (
  id: string,
  opts: { container?: boolean; workspace?: boolean },
): Promise<TaskRecord & { cleanup: Teardown }> => {
  const task = need(id);
  if (!isTerminal(task.status)) {
    throw new TaskError("task is running; stop it before cleaning up", 409);
  }
  if (opts.container) await Effect.runPromise(teardownContainer(task));
  const t: Teardown = opts.workspace
    ? await Effect.runPromise(teardownWorkspace(task))
    : { kept: [] };
  store.record(id, {
    kind: "control",
    message: `cleaned up ${
      [opts.container && "container", opts.workspace && "workspace"].filter(Boolean).join(" + ")
    }${teardownNote(task, t)}`,
  });
  store.changed(id, { immediate: true });
  return { ...task, cleanup: t };
};

/**
 * stop + tear down container, workspace, and workspace dir, then forget the
 * task. Returns what the teardown left — in the repo on purpose, the artifacts
 * under logs, a workspace dir it could not empty — because the record that
 * would otherwise carry that message is the thing being deleted.
 */
export const remove = async (id: string): Promise<Teardown> => {
  const task = need(id);
  await stop(id).catch(() => {});
  const t = await Effect.runPromise(teardownTask(task));
  await store.drop(id);
  return t;
};

// ---------------------------------------------------------------------------

/**
 * Put a finished task away, or bring it back. It takes the finished tasks it
 * spawned along, which would otherwise surface on the board as orphans. Only
 * where it is listed changes: container, workspace and history stay.
 */
export const archive = (id: string, archived: boolean): TaskRecord => {
  const task = need(id);
  const family = [task];
  for (const t of family) family.push(...store.childrenOf(t.id).filter((c) => !family.includes(c)));
  if (archived) {
    const live = family.find((t) => !isTerminal(t.status));
    if (live) {
      throw new TaskError(
        live === task
          ? `task is ${live.status}; stop it before archiving`
          : `it spawned ${live.id}, which is ${live.status}; stop that before archiving`,
        409,
      );
    }
  }
  const at = new Date().toISOString();
  for (const t of family) {
    if (archived) t.archivedAt ??= at;
    else delete t.archivedAt;
    store.changed(t.id, { immediate: true });
  }
  return task;
};

/** run (or re-run) a task's workflow; an existing container is revived rather than rebuilt */
const launch = (task: TaskRecord, opts: { autoResumed?: boolean } = {}) => {
  const id = task.id;
  /** set when an auto-resume could not bring the container back; see below */
  let reviveFailed: string | undefined;
  /**
   * The only place a fiber is created, so the only place that can refuse a
   * second one — and it has to ask `running` rather than the status, because
   * the status is what every caller's own guard reads and it is not accurate
   * yet. `setStatus` below closes that gap going forward; this stays as the
   * backstop for the paths that reach here without a guard of their own.
   *
   * It is not theoretical. A crashed docker VM left `reviveContainer` blocked
   * on a socket for an hour and 48 minutes, during which the task still read
   * "stopped" — so an auto-resume, three resumes and a rerun all passed their
   * checks and stacked five fibers on one container, one workspace and one
   * claude session, each walking the graph on its own.
   *
   * Recorded rather than thrown: the sweep wakes parked tasks from a timer with
   * no try around it, and a task that is merely already awake must not take the
   * timer down with it.
   */
  if (running.has(id)) {
    store.record(id, {
      kind: "control",
      node: task.checkpoint?.node,
      message: `already ${task.status}, so this start was dropped rather than run alongside the ` +
        `one in flight (af stop ${id} first if that one is stuck)`,
    });
    return;
  }
  const abort = new AbortController();
  /**
   * Before the fiber, not inside it. Setting it where the container comes up
   * left the whole revive looking like a task that had stopped — which is what
   * an operator answers by pressing resume again.
   */
  setStatus(task, "starting");

  const emitNode = (run: NodeRun) => {
    const i = task.runs.findIndex((r) => r.node === run.node && r.visit === run.visit);
    if (i >= 0) task.runs[i] = run;
    else task.runs.push(run);
    let active = activeNode.get(id);
    if (!active) activeNode.set(id, active = new Map());
    if (run.status === "running") active.set(run.node, { node: run.node, visit: run.visit });
    else {
      if (active.get(run.node)?.visit === run.visit) active.delete(run.node);
      store.record(id, {
        kind: "node",
        node: run.node,
        visit: run.visit,
        status: run.status,
        message: `${run.node}#${run.visit} ${run.status}`,
      });
    }
    store.emit(id, "node", run);
    // Node boundaries carry the checkpoint the operator would resume from, and
    // a start carries what the turn was sent: which events its thread was
    // shown, which outputs it now holds. A crash that lost the start write
    // left a record with no trace of the visit that was running.
    store.changed(id, { immediate: true });
  };
  const emitLog = (node: string, chunk: string) => {
    noteOutput(id, node);
    const run = [...task.runs].reverse().find((r) => r.status === "running" && r.node === node);
    // mutated in place rather than re-emitted: this fires per chunk, and the
    // debounced write picks it up
    if (run) run.lastOutputAt = new Date().toISOString();
    store.emit(id, "log", { node, chunk });
  };
  const onNodeStart = (node: string, nodeAbort: AbortController) => {
    let perNode = nodeAborts.get(id);
    if (!perNode) nodeAborts.set(id, perNode = new Map());
    perNode.set(node, nodeAbort);
    noteOutput(id, node);
    return () => {
      if (nodeAborts.get(id)?.get(node) === nodeAbort) nodeAborts.get(id)!.delete(node);
    };
  };
  const publish = (event: Parameters<typeof store.record>[1]) => {
    const ev = store.record(id, event);
    if (ev) noteEscalation(task, ev);
  };
  const events = (since: number) => store.events(id, since);
  const request = (op: string, line: Record<string, unknown>): string => {
    if (op === "spawn") return spawnFromNode(task, line);
    if (op === "emit") return emitFromNode(task, line);
    if (op === "meta") return metaFromNode(task, line);
    throw new TaskError(
      `"${op}" is not something a node can ask for; this container can spawn tasks, emit ` +
        `events and set metadata`,
    );
  };

  const program = Effect.gen(function* () {
    /**
     * Admission before setup, not only before each node. The per-node check
     * inside the graph cannot help here: building a container and a workspace is
     * the expensive part, so a fan-out over fifty PRs would create fifty of them
     * and then park all fifty — which is the opposite of what a slot limit is
     * for. Nothing is created until the task is allowed to run.
     */
    const first = task.workflow.nodes.find((n) =>
      n.id === (task.checkpoint?.node ?? task.workflow.start ?? task.workflow.nodes[0]?.id)
    );
    // a setup-only run starts no agent, so there is nothing for a budget to bound
    const denied = !task.request.setupOnly && first && admit(task, first);
    // a store gc must not run under a container that is about to build in it
    if (!denied && reclaiming) yield* Effect.promise(() => reclaiming!.catch(() => {}));
    if (denied) {
      // over whatever the graph was parked on, not instead of it: a wait node
      // woken on its timer while the disk was low must still route that tick
      task.wait = holdInFront(task.wait, {
        node: first!.id,
        reason: denied.reason,
        since: new Date().toISOString(),
        until: denied.until,
        ask: denied.message,
      });
      return "waiting" as const;
    }
    if (!task.container) {
      yield* setupTask(task);
      const code = yield* runSetup(task, (chunk) => emitLog("setup", chunk));
      if (code !== undefined) {
        task.setupExit = code;
        store.record(id, {
          kind: "control",
          message: `setup exited ${code}` +
            (code === 0 ? "" : " (task continues; see af log <id> setup 0)"),
        });
        /**
         * A failed prewarm also goes to the agents. They are the ones who meet
         * it — as a missing toolchain, an empty cache, a build that has to
         * happen from scratch — and an agent that knows the prewarm failed
         * stops improvising workarounds for a machine it thinks is broken.
         */
        if (code !== 0) {
          store.record(id, {
            kind: "setup",
            from: "agentflow",
            to: "*",
            key: "setup",
            message: `this task's setup command exited ${code}. Whatever it was meant to ` +
              `prepare may not be there, so a missing toolchain or a cold cache is that, ` +
              `rather than a container that needs working around.`,
          });
        }
      }
    } else {
      // queued, so a park still handing this container back finishes first and
      // the start lands after it rather than under it
      /**
       * An auto-resume runs right after a crash, often before the host has
       * finished coming back: docker still starting, a disk not yet cleared.
       * It tries a few times, then stops the task rather than failing it — the
       * work is intact, and a failed task reads as something to start over.
       */
      yield* Effect.tryPromise({
        try: () => onContainer(id, () => Effect.runPromise(reviveContainer(task))),
        catch: (e) => new WorkflowError({ message: String((e as Error)?.message ?? e) }),
      }).pipe(
        opts.autoResumed
          ? Effect.retry(Schedule.intersect(Schedule.recurs(3), Schedule.exponential("20 seconds")))
          : (e) => e,
        Effect.tapError((e) =>
          Effect.sync(() => {
            if (opts.autoResumed) reviveFailed = e.message;
          })
        ),
      );
    }
    if (task.request.setupOnly) {
      store.record(id, {
        kind: "control",
        message: "setupOnly: stopping before the first node",
      });
      return task.setupExit === 0 ? "succeeded" as const : "failed" as const;
    }
    setStatus(task, "running");
    return yield* runWorkflow(task, {
      emitNode,
      emitLog,
      onNodeStart,
      publish,
      events,
      request,
      admit: (node) => admit(task, node),
    });
  });

  const done = Effect.runPromiseExit(program, { signal: abort.signal }).then(async (exit) => {
    running.delete(id);
    nodeAborts.delete(id);
    lastOutput.delete(id);
    if (Exit.isSuccess(exit) && exit.value === "waiting") {
      await parked(task);
      return;
    }
    // nothing parks again to offer them to; a revive starts from what arrives next
    task.unoffered = undefined;
    finalizeInterruptedRun(task);
    if (Exit.isSuccess(exit)) {
      const ending = task.ending;
      if (ending?.unrouted) {
        task.error = ending.message;
        store.record(id, { kind: "error", node: ending.node, message: ending.message });
      }
      setStatus(task, exit.value, ending?.message);
      await reap(task);
    } else if (Exit.isInterrupted(exit)) {
      task.stoppedBy ??= "daemon";
      setStatus(task, "stopped");
    } else if (reviveFailed !== undefined) {
      task.error = `auto-resume could not bring the container back after a restart, so the ` +
        `task is stopped, not failed; af resume ${id} once the host is healthy.\n${reviveFailed}`;
      store.record(id, { kind: "error", message: task.error.slice(0, 2000) });
      task.stoppedBy = "error";
      setStatus(task, "stopped");
    } else {
      task.error = String(Exit.isFailure(exit) ? exit.cause : exit);
      store.record(id, { kind: "error", message: task.error.slice(0, 500) });
      task.stoppedBy = "error";
      setStatus(task, "failed");
      await reap(task);
    }
  });

  running.set(id, { abort, done });
};

/** how long a park has to be before releasing the container is worth the restart */
const PARK_STOP_AFTER_MS = 120_000;

/**
 * Settle a task into its park: announce it, and give back the container if the
 * wait is long enough to be worth a `docker start` later. A waiting task is the
 * normal resting state of anything that watches something, so it should cost
 * about what a stopped task costs.
 */
const parked = async (task: TaskRecord) => {
  const wait = task.wait;
  if (!wait) return;
  const due = wait.until ? new Date(wait.until).getTime() - Date.now() : Infinity;
  store.record(task.id, {
    kind: "status",
    status: "waiting",
    node: wait.node,
    message: wait.reason === "human"
      ? `waiting on you: ${wait.ask ?? "an answer"}`
      : wait.reason === "blocked"
      ? `${wait.node} is blocked and asked the operator: ${wait.ask ?? "(no message)"}`
      : wait.reason === "budget" || wait.reason === "slot" || wait.reason === "usage" ||
          wait.reason === "disk"
      ? `parked before ${wait.node}: ${wait.ask ?? wait.reason}`
      : `parked at ${wait.node}` +
        (wait.until ? `, next due ${new Date(wait.until).toLocaleString()}` : "") +
        (wait.reason === "event" ? " or when something arrives" : ""),
  });
  setStatus(task, "waiting");
  const missed = unread(task);
  if (missed.length) {
    offerEvents(task, missed);
    // woken: the run it launched needs the container this would have stopped
    if (running.has(task.id)) return;
  }
  if (due > PARK_STOP_AFTER_MS && task.container) {
    await onContainer(task.id, async () => {
      /**
       * The park became observable at the line above, so news can arrive while
       * this is still queued — and an event that was already on its way when
       * the poll parked the task lands in exactly that window. A task with a
       * fiber again needs the container it is about to run in, so the stop is
       * dropped rather than deferred: it will be offered again at the next
       * park, which is where it belongs.
       */
      if (running.has(task.id)) return;
      await Effect.runPromise(stopContainer(task)).catch(() => {});
    });
  }
};

/**
 * The events published from outside during the run that just parked which no
 * node has been shown, and so which nothing has acted on. One a node did read
 * is spoken for: CI that went red, was handed to the implementer and fixed,
 * should not also wake the watch loop. Takes them off the record either way,
 * since this park is the one offer they get.
 */
const unread = (task: TaskRecord): TaskEventRecord[] => {
  const seqs = new Set(task.unoffered ?? []);
  task.unoffered = undefined;
  if (!seqs.size) return [];
  const read = new Set(task.runs.flatMap((r) => r.received ?? []));
  return store.events(task.id, Math.min(...seqs) - 1)
    .filter((ev) => seqs.has(ev.seq) && !read.has(ev.seq));
};

/**
 * Give back what a finished task will not need again, per its `retain` policy.
 * The default keeps everything, because a human who dispatched a task usually
 * wants the diff afterwards — but a fleet of machine-spawned tasks is the
 * opposite case, and a container per reviewed PR is how a disk fills.
 */
const reap = async (task: TaskRecord) => {
  const policy = task.request.retain?.container ?? (task.request.setupOnly ? "never" : "always");
  const keep = policy === "always" || (policy === "onFailure" && task.status !== "succeeded");
  if (keep || !task.container) return;
  await Effect.runPromise(teardownContainer(task)).catch(() => {});
  const t = await Effect.runPromise(teardownWorkspace(task)).catch((): Teardown => ({ kept: [] }));
  store.record(task.id, {
    kind: "control",
    message: `container and workspace released (retain.container: "${policy}"); the record and ` +
      `its event log stay${teardownNote(task, t)}`,
  });
  store.changed(task.id, { immediate: true });
};

/**
 * A workflow aborted between node boundaries leaves its in-flight run marked
 * "running" forever, which reads as a live node that no longer exists.
 */
const finalizeInterruptedRun = (task: TaskRecord) => {
  const active = activeRuns(task.id);
  activeNode.delete(task.id);
  for (const a of active) {
    const run = task.runs.find((r) =>
      r.node === a.node && r.visit === a.visit && r.status === "running"
    );
    if (!run) continue;
    noteCutTurn(task, run);
    run.status = "cancelled";
    run.finishedAt = new Date().toISOString();
    store.emit(task.id, "node", run);
    store.record(task.id, {
      kind: "node",
      node: run.node,
      visit: run.visit,
      status: "cancelled",
      message: `${run.node}#${run.visit} cancelled`,
    });
    // the same blind spot a crash leaves (see `closeInterrupted` in store.ts):
    // the turn died wherever it was, and the next one should know that
    const node = task.workflow.nodes.find((n) => n.id === run.node);
    if (node && isAgentExec(normalizeNode(node).exec)) {
      store.record(task.id, {
        kind: "control",
        from: "agentflow",
        to: run.node,
        message: `Your last turn here (${run.node} visit ${run.visit}) was stopped before it ` +
          `finished, possibly in the middle of a tool call, so whatever it was changing may be ` +
          `half done. Check the workspace's VCS status before going on, then continue where ` +
          `you left off.`,
      });
    }
  }
};

const setStatus = (task: TaskRecord, status: TaskStatus, why?: string) => {
  if (task.status === status) return;
  task.status = status;
  // back at work, so back on the board
  if (!isTerminal(status)) delete task.archivedAt;
  // a failure that knows why says so where people look first
  why ??= status === "failed" && task.error ? task.error.split("\n")[0].slice(0, 300) : undefined;
  store.record(task.id, {
    kind: "status",
    status,
    message: why ? `task ${status}: ${why}` : `task ${status}`,
  });
  store.changed(task.id, { immediate: true });
};

// ---------------------------------------------------------------------------
// the sweep: due timers, settled bursts, wedged turns, and a host that slept

const SWEEP_MS = 5000;
const DEFAULT_IDLE_MIN = 25;
/** a tick this late means the process was not running: the host suspended */
const SLEEP_SKEW_MS = SWEEP_MS * 4;

let sweepTimer: ReturnType<typeof setInterval> | undefined;
let lastTick = Date.now();
/** tasks already probed for this stretch of silence, so one wedge is diagnosed once */
const probing = new Set<string>();

const dueTimers = () => {
  const now = Date.now();
  for (const task of store.records()) {
    if (task.status !== "waiting" || !task.wait) continue;
    const wait = task.wait;
    if (wait.settleUntil && new Date(wait.settleUntil).getTime() <= now) {
      wake(task, wait.pending ?? TICK_LABEL, "activity");
      continue;
    }
    if (!wait.until || new Date(wait.until).getTime() > now) continue;
    if (wait.reason === "human") continue; // a deadline does not answer a question
    const spec = waitSpecOf(task);
    if (spec) {
      // a firing that found nothing is what the backoff grows on
      task.waitAttempts ??= {};
      task.waitAttempts[wait.node] = (task.waitAttempts[wait.node] ?? 0) + 1;
      wake(task, spec.after?.label ?? TICK_LABEL, "timer");
    } else {
      // a budget or slot park: the window rolled, so simply try the node again
      wake(task, PROCEED, "timer");
    }
  }
};

/**
 * A running turn that has produced nothing for a long time is either working
 * hard inside one tool call or wedged on a socket that will never answer.
 * Duration cannot tell those apart — an agent may legitimately work for days —
 * so this asks the process itself, and only kills what is provably doing
 * nothing. A killed node re-runs, which for a persistent session means it
 * re-enters its own conversation and carries on.
 */
const checkWedged = async (task: TaskRecord) => {
  const idleMin = task.request.idleMin ?? DEFAULT_IDLE_MIN;
  if (!idleMin || !task.container || probing.has(task.id)) return;
  // per node: a fork's branches each get judged on their own silence, so a
  // chatty sibling cannot hide a wedged one
  const quiet = activeRuns(task.id).filter((a) => {
    const since = lastOutput.get(task.id)?.get(a.node);
    return since !== undefined && Date.now() - since >= idleMin * 60_000;
  });
  if (!quiet.length) return;

  probing.add(task.id);
  try {
    for (const { node, visit } of quiet) await probeOne(task, node, visit, idleMin);
  } finally {
    probing.delete(task.id);
  }
};

const probeOne = async (task: TaskRecord, node: string, visit: number, idleMin: number) => {
  {
    const state = await Effect.runPromise(
      probeNode(task.container!, `/ws/${task.id}/${scratchFile("pid", node, visit)}`),
    );
    if (state === "busy" || state === "unknown") {
      // still working, or docker could not tell us — either way, not ours to
      // interrupt. Reset the clock so the next check is another full interval.
      noteOutput(task.id, node);
      return;
    }
    store.record(task.id, {
      kind: "control",
      node,
      visit,
      message: `node "${node}#${visit}" produced nothing for ${idleMin}m and its process is ` +
        `${state === "gone" ? "gone" : "burning no cpu"}; treating the turn as wedged and ` +
        `running it again. A host that slept or a connection that dropped mid-request is the ` +
        `usual cause.`,
    });
    store.changed(task.id, { immediate: true });
    abortNodes(task.id, node);
  }
};

/**
 * The host was suspended: every in-flight HTTP request died without anyone
 * being told, and the sockets under them may never produce an error. Rather
 * than wait out an idle threshold that assumes the clock ran, look now.
 */
const hostWoke = async (asleepMs: number) => {
  const live = store.records().filter((t) => isLive(t.status));
  console.log(
    `host was suspended for ~${
      Math.round(asleepMs / 1000)
    }s; probing ${live.length} running task(s)`,
  );
  for (const task of live) {
    store.record(task.id, {
      kind: "control",
      message: `the host slept for ~${Math.round(asleepMs / 60_000)}m; checking whether this ` +
        `turn survived it`,
    });
    // the silence happened while nothing could have been produced, so judge it
    // from now rather than from before the sleep
    for (const a of activeRuns(task.id)) noteOutput(task.id, a.node, Date.now() - 60_000);
    await checkWedged(task);
  }
};

/**
 * Compact threads that have sat idle for most of their prompt cache's life, so
 * the turn that eventually resumes them re-writes a summary instead of the whole
 * history. Waiting tasks are the usual case, and also a thread a running task
 * has moved on from while some other node holds the container for an hour.
 */
const idleCompactions = () => {
  const now = Date.now();
  for (const task of store.records()) {
    if (task.status !== "running" && task.status !== "waiting") continue;
    if (!task.container || !task.sessions) continue;
    const cap = task.request.maxCostUsd;
    if (cap !== undefined && spentByTask(task) >= cap) continue;
    const busy = new Set(
      activeRuns(task.id).map((a) => {
        const def = task.workflow.nodes.find((n) => n.id === a.node);
        return def ? normalizeNode(def).session : undefined;
      }),
    );
    for (const [key, session] of Object.entries(task.sessions)) {
      if (busy.has(key) || compactQueued.has(`${task.id}/${key}`)) continue;
      if (idleCompactDue(session, now)) void compactIdle(task, key);
    }
  }
};

/** queued or running, so the 5s sweep does not line up a second while the first waits on the container */
const compactQueued = new Set<string>();

const compactIdle = (task: TaskRecord, key: string) => {
  const tag = `${task.id}/${key}`;
  compactQueued.add(tag);
  // on the container queue: a wake that arrives meanwhile revives the container
  // through the same queue, so its first turn starts after this has finished
  return onContainer(task.id, async () => {
    const session = task.sessions[key];
    if (!session || !idleCompactDue(session)) return;
    if (task.status !== "running" && task.status !== "waiting") return;
    const wasUp = await Effect.runPromise(containerRunning(task));
    if (!wasUp) {
      if (task.status !== "waiting") return;
      await Effect.runPromise(reviveContainer(task));
    }
    const before = session.contextTokens;
    const res = await compactSession(task, key);
    if (!res) {
      // lapsed while the container came up: leave it as the park left it
      if (!wasUp && task.status === "waiting" && !running.has(task.id)) {
        await Effect.runPromise(stopContainer(task)).catch(() => {});
      }
      return;
    }
    const last = session.lastRun;
    const run = last && task.runs.find((r) => r.node === last.node && r.visit === last.visit);
    if (run && res.costUsd) {
      run.llm ??= {};
      run.llm.costUsd = (run.llm.costUsd ?? 0) + res.costUsd;
      run.llm.idleCompactUsd = (run.llm.idleCompactUsd ?? 0) + res.costUsd;
      store.emit(task.id, "node", run);
    }
    const k = (n?: number) => n === undefined ? "?" : `${Math.round(n / 1000)}k`;
    store.record(task.id, {
      kind: "control",
      node: last?.node,
      message: res.error
        ? `idle compaction of session "${key}" failed (${res.error}); it resumes uncompacted`
        : `compacted session "${key}" while idle, before its ` +
          `${formatDuration(session.cacheTtlMs ?? 0)} prompt cache expired: ` +
          `${k(res.before ?? before)} → ${k(res.after)} tokens` +
          (res.costUsd ? `, $${res.costUsd.toFixed(2)}` : ""),
    });
    store.changed(task.id, { immediate: true });
    // put a parked container back the way the park left it
    if (!wasUp && task.status === "waiting" && !running.has(task.id)) {
      await Effect.runPromise(stopContainer(task)).catch(() => {});
    }
  }).catch((e) => {
    store.record(task.id, {
      kind: "control",
      message: `idle compaction of session "${key}" failed: ${e instanceof Error ? e.message : e}`,
    });
  }).finally(() => compactQueued.delete(tag));
};

/** records past their retain.record age; the container is long gone by then */
const expiredRecords = () => {
  const now = Date.now();
  return store.records().filter((t) => {
    const ttl = t.request.retain?.record;
    if (!ttl || !isTerminal(t.status)) return false;
    const settled = t.runs.at(-1)?.finishedAt ?? t.createdAt;
    try {
      return now - new Date(settled).getTime() > parseDuration(ttl);
    } catch {
      return false;
    }
  });
};

let sweeps = 0;

export const startSweep = () => {
  sweepTimer ??= setInterval(() => {
    const now = Date.now();
    const skew = now - lastTick - SWEEP_MS;
    lastTick = now;
    if (skew > SLEEP_SKEW_MS) void hostWoke(skew);

    dueTimers();
    idleCompactions();
    if (sweeps % DISK_CHECK_EVERY === 0) {
      void checkDisk().catch((e) => console.error("disk check:", e));
    }
    for (const task of store.records()) {
      if (isLive(task.status)) void checkWedged(task);
    }
    // record expiry is housekeeping, not something to do twelve times a minute
    if (++sweeps % 120 === 0) {
      for (const task of expiredRecords()) {
        console.log(
          `dropping expired record ${task.id} (retain.record ${task.request.retain?.record})`,
        );
        void remove(task.id).catch(() => {});
      }
    }
  }, SWEEP_MS);
};

// ---------------------------------------------------------------------------
// disk

/**
 * Nothing watched free disk, and on the night it ran out WSL crashed twice and
 * took two implement turns with it. The sweep now reads it once a minute and,
 * below the floor, parks tasks at their next node (`admit`), reclaims what is
 * safe to reclaim, and at a quarter of the floor stops what is running: a
 * stopped task resumes, a host that died does not.
 */
const GiB = 1024 ** 3;
const DISK_MIN_FREE = Number(Deno.env.get("AGENTFLOW_MIN_FREE_GB") ?? 20) * GiB;
const DISK_CRITICAL = DISK_MIN_FREE / 4;
/** parked tasks wake a little above the floor, so one turn's growth does not re-park them */
const DISK_WAKE = DISK_MIN_FREE * 1.1;
/**
 * Test hook: a file holding the free space to report, in GB, read in place of
 * df on every sweep rather than once a minute. Lets an e2e push the daemon
 * under the floor and back without filling a disk. Reclaiming is skipped under
 * it: the nix volumes are shared with the daemon you actually run, and a test
 * pretending to be short of space has no business collecting them.
 */
const DISK_TEST_FILE = Deno.env.get("AGENTFLOW_TEST_FREE_GB_FILE");
/** sweeps between checks: once a minute, every sweep under the test hook */
const DISK_CHECK_EVERY = DISK_TEST_FILE ? 1 : 12;
/** an idle store is collected this often even with room to spare */
const NIX_GC_EVERY_MS = 24 * 3_600_000;
/** how often to look for leftovers, and for a due store nothing is using right now */
const RECLAIM_EVERY_MS = 10 * 60_000;

let diskFree: number | undefined;
let dockerRoot: string | undefined;
const booted = Date.now();
/** by volume: a store that is busy all day must not lose its turn to an idle one */
const lastNixGc = new Map<string, number>();
let lastReclaim = booted;
/** a reclaim in flight; container starts wait on it */
let reclaiming: Promise<void> | undefined;

const gb = (bytes: number) => (bytes / GiB).toFixed(1);
const diskLow = () => diskFree !== undefined && diskFree < DISK_MIN_FREE;

const hostCmd = async (cmd: string, args: string[]) => {
  try {
    const r = await new Deno.Command(cmd, { args, stdout: "piped", stderr: "piped" }).output();
    return { ok: r.success, out: new TextDecoder().decode(r.stdout).trim() };
  } catch {
    return { ok: false, out: "" };
  }
};

/** free bytes on the filesystem holding `path`, from `df -Pk` */
const freeBytes = async (path: string): Promise<number | undefined> => {
  const r = await hostCmd("df", ["-Pk", path]);
  const avail = Number(r.out.split("\n").at(-1)?.split(/\s+/)[3]);
  return r.ok && Number.isFinite(avail) ? avail * 1024 : undefined;
};

/**
 * Both filesystems that fill: the state dir, where workspaces and logs live,
 * and docker's root, where container layers and the nix volumes do. On one
 * disk they are the same number; on two, the tighter one is the one that kills.
 */
const measureFree = async (): Promise<number[]> => {
  if (DISK_TEST_FILE) {
    const gbs = Number((await Deno.readTextFile(DISK_TEST_FILE).catch(() => "")).trim());
    return Number.isFinite(gbs) && gbs > 0 ? [gbs * GiB] : [];
  }
  dockerRoot ??= (await hostCmd("docker", ["info", "-f", "{{.DockerRootDir}}"])).out || undefined;
  return (await Promise.all(
    [stateDir(), dockerRoot].filter((p): p is string => !!p)
      .map(freeBytes),
  )).filter((n): n is number => n !== undefined);
};

const checkDisk = async () => {
  const frees = await measureFree();
  if (!frees.length) return;
  const was = diskLow();
  diskFree = Math.min(...frees);

  if (diskLow() && !was) {
    console.error(`disk: ${gb(diskFree)} GB free, under ${gb(DISK_MIN_FREE)} GB; parking tasks`);
  }
  if (!DISK_TEST_FILE && (diskLow() || Date.now() - lastReclaim > RECLAIM_EVERY_MS)) {
    void reclaim(diskLow());
  }

  if (diskFree < DISK_CRITICAL) {
    for (const [id, live] of running) {
      const task = store.get(id);
      if (!task || task.stoppedBy) continue;
      task.stoppedBy = "error";
      task.error = `stopped because the host is down to ${gb(diskFree)} GB free. Free disk ` +
        `(af volumes), then af resume ${id}; the checkpoint is intact.`;
      store.record(id, { kind: "error", message: task.error });
      live.abort.abort();
    }
  }

  if (diskFree >= DISK_WAKE) {
    for (const task of store.records()) {
      if (task.status === "waiting" && task.wait?.reason === "disk") wake(task, PROCEED, "timer");
    }
  }
};

/**
 * What can go without asking: nix volumes left by an image build that lost its
 * tag and that no container mounts, and a gc of each live store that no
 * running container mounts — nix keeps in-flight builds alive with pid files
 * that mean nothing across containers, so a gc beside a running build can
 * delete from under it. Container starts wait on this (`launch`).
 */
const reclaim = (low: boolean) =>
  reclaiming ??= (async () => {
    lastReclaim = Date.now();
    const images = await hostCmd("docker", [
      "image",
      "ls",
      "--no-trunc",
      "--format",
      IMAGE_LS_FORMAT,
    ]);
    const live = liveNixVolumes(images.out);
    // no images is a docker that is not answering, not a host full of leftovers
    if (!images.ok || !live.size) return;
    const vols = (await hostCmd("docker", [
      "volume",
      "ls",
      "--filter",
      "name=agentflow-nix-",
      "--format",
      "{{.Name}}",
    ])).out.split("\n").filter(Boolean);
    for (const v of vols) {
      const image = live.get(v);
      if (!image) {
        const users = await hostCmd("docker", ["ps", "-aq", "--filter", `volume=${v}`]);
        if (users.ok && !users.out && (await hostCmd("docker", ["volume", "rm", v])).ok) {
          console.log(`disk: removed stale nix volume ${v}`);
        }
        continue;
      }
      if (!low && Date.now() - (lastNixGc.get(v) ?? booted) <= NIX_GC_EVERY_MS) continue;
      const busy = await hostCmd("docker", ["ps", "-q", "--filter", `volume=${v}`]);
      if (!busy.ok || busy.out) continue;
      lastNixGc.set(v, Date.now());
      console.log(`disk: nix store gc in ${v} (${image})${low ? ", disk low" : ""}`);
      const gc = await hostCmd("docker", [
        "run",
        "--rm",
        "-v",
        `${v}:/nix`,
        image,
        "nix",
        "store",
        "gc",
      ]);
      if (!gc.ok) console.error(`disk: nix store gc in ${v} failed`);
    }
  })().finally(() => reclaiming = undefined);

/**
 * Shutdown sweep: stop every live workflow so its checkpoint is the last word,
 * and kill the in-container agent turn — a later revive resumes the same claude
 * session and must not contend with an orphaned process still writing to it.
 */
export const stopAllForShutdown = async () => {
  for (const [id, live] of running) {
    const task = store.get(id);
    live.abort.abort();
    await live.done.catch(() => {});
    if (task?.container) await killTaskProcesses(task.container);
    console.log(`stopped ${id} (resume after restart)`);
  }
};
