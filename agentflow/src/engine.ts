import { Data, Effect, Either, Fiber, Queue, Schedule } from "effect";
import type {
  ExposedMount,
  Exposure,
  LlmStats,
  McpServer,
  Mount,
  NodeRun,
  OutcomeContract,
  TaskEventRecord,
  TaskRecord,
  WorkflowCheckpoint,
  WorkflowDef,
  WorkflowNode,
} from "./model.ts";
import type {
  AgentDefaults,
  AgentExec,
  BranchResult,
  BranchState,
  SessionState,
  WaitState,
} from "./model.ts";
import { holdInFront, isAgentExec, isHostHold, PROCEED, selectEvents } from "./model.ts";
import {
  backoffMs,
  describeWorkflow,
  forkScopes,
  formatDuration,
  normalizeNode,
  resolveAgent,
  threadOf,
} from "./workflows.ts";
import { extractJson, renderData, resolvePath, toTypeScript, validate } from "./schema.ts";
import { CHECKS, CLASSIFIERS, type JoinData, REDUCERS } from "./reduce.ts";
import {
  forgetGitWorktree,
  freeBranch,
  GIT_ADD_WORKTREE,
  GIT_LFS_CHECK,
  GIT_PREPARE,
  GIT_RESTORE,
  GIT_SNAPSHOT,
  GIT_SUBMODULES,
  gitConfigEnv,
  hostIdentity,
  JJ_SUBMODULES,
  jjWorkspaceRev,
  listRemotes,
  setRemote,
  snapshotRef,
  workspaceNote,
} from "./vcs.ts";
import type { Checkout } from "./vcs.ts";
import { checkouts, diffScript, isMultiRepo } from "./vcs.ts";
import { nixVolumeName } from "./volumes.ts";

export class ExecError extends Data.TaggedError("ExecError")<{
  cmd: string[];
  message: string;
}> {}

export class WorkflowError extends Data.TaggedError("WorkflowError")<{
  message: string;
}> {}

const OUTPUT_CAP = 64 * 1024;
const IMAGE = "agentflow:latest";

/**
 * The socket of the daemon this engine drives, which is the one a "socket"
 * task gets handed. Not always /var/run/docker.sock: on Linux the service runs
 * against a rootless daemon (see nixos.nix) so container root is the operator's
 * uid on the host, and that daemon lives at $XDG_RUNTIME_DIR/docker.sock.
 */
const dockerSocket = () => {
  const host = Deno.env.get("DOCKER_HOST");
  return host?.startsWith("unix://") ? host.slice("unix://".length) : "/var/run/docker.sock";
};

/** the image a task's container is built from: its own, or the bundled one */
const imageOf = (task: TaskRecord) => task.request.image ?? IMAGE;

/**
 * How much of the START of a stream to keep, beside the capped tail. Both
 * agents announce their thread id in the first line or two and never again, so
 * a tail is exactly the wrong half to look in: measured, a codex review turn
 * streamed 433 KB against a 64 KB cap, `thread.started` was six times the cap
 * from the end, and `extractSessionId` came back undefined on every visit. That
 * failure is silent by construction — the node runs fine, it simply opens a
 * cold thread each time, so a reviewer meant to remember a PR across weeks was
 * re-reading it from nothing on every wake.
 */
const HEAD_CAP = 16 * 1024;

interface ExecResult {
  code: number;
  /** the last OUTPUT_CAP bytes */
  output: string;
  /** the first HEAD_CAP bytes, for what is only ever said up front */
  head: string;
  /** the agent's final reply, read off whole stdout lines; see `replyOf` */
  reply?: string;
  /** every stdout event whole but with its long strings blanked; see `ledgerLine` */
  ledger: string;
}

/** how much ledger to keep; trimmed from the front, on a line boundary */
const LEDGER_CAP = 1024 * 1024;

/**
 * A stdout line as the ledger keeps it: what the usage, cost and session-id
 * parsers read, instead of the capped tail.
 *
 * Those parsers used to read the tail, and lost what they needed the same way
 * the reply was lost: claude states cost only on its closing `result` event,
 * which carries the whole reply, so a reply over the cap took the cost with it.
 * A planning turn recorded no cost at all, its $13 landed on the thread's next
 * visit, and a thread whose last turn did that was never charged against the
 * budget.
 *
 * Kept whole when short, which is nearly every event. A long one is parsed and
 * its long strings emptied, which leaves every number and id the parsers read.
 * Streaming deltas are dropped: they are most of a copilot stream and no parser
 * reads them.
 */
export const ledgerLine = (line: string): string | undefined => {
  if (!line.startsWith("{")) return undefined;
  if (/^\{"type":"[\w.]*_delta"/.test(line)) return undefined;
  if (line.length <= 4096) return line;
  try {
    return JSON.stringify(
      JSON.parse(line),
      (_k, v) => typeof v === "string" && v.length > 512 ? "" : v,
    );
  } catch {
    return undefined;
  }
};

/**
 * The text an agent's stream says it replied with, if this line is where it
 * says so. Undefined for every other line, including a copilot message that
 * only requested tools.
 *
 * Read off whole lines as the stream goes, never off the capped tail, because
 * the line carrying the reply is the one most likely to outgrow the cap: a
 * planning turn's closing copilot message measured 88 KB on one line (73 KB of
 * plan, 13 KB of opaque reasoning) against a 64 KB tail, lost its opening `{`,
 * failed to parse, and the node's output became the raw tail of the stream —
 * reasoning, usage checkpoints and all — handed to every node downstream.
 *
 * Parsed rather than prefix-matched: claude's stream-json does not guarantee key
 * order, and it has moved `type` off the front of the result event once, which
 * made a prefix match hand back the whole transcript as the reply. The
 * substring test only spares the parse on lines that cannot be a reply.
 */
export const replyOf = (line: string): string | undefined => {
  if (!line.startsWith("{")) return undefined;
  if (
    !line.includes('"result"') && !line.includes('"assistant.message"') &&
    !line.includes('"agent_message"')
  ) return undefined;
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    return undefined;
  }
  // claude: the closing result event, or its error when the turn failed
  if (ev?.type === "result") {
    const text = ev.result ?? ev.error;
    return typeof text === "string" ? text : undefined;
  }
  // copilot: the last message that said something
  // and was not a subagent, whose messages stream here too under its id
  if (ev?.type === "assistant.message" && !ev.agentId) {
    const text = ev.data?.content;
    return typeof text === "string" && text.trim() ? text : undefined;
  }
  // codex: a fallback only; its reply is read from the file it was told to write
  if (ev?.type === "item.completed" && ev.item?.type === "agent_message") {
    const text = ev.item.text;
    return typeof text === "string" ? text : undefined;
  }
  return undefined;
};

/**
 * A command's stdin, for a turn that is spoken to while it runs. Without one
 * stdin is /dev/null.
 */
export interface TurnInput {
  /** called once the process is up */
  open: (io: { send: (text: string) => void; close: () => void }) => void;
  /** sees every whole stdout line; false when it is not the agent's reply, however it reads */
  line: (line: string, ledger: string) => boolean;
  /** the process is gone */
  ended: () => void;
}

/**
 * The prompt on stdin, closed behind it: what codex and copilot take. Not an
 * argument, because linux caps one at 128 KB and a prompt that carries a few
 * nodes' outputs passes that, which failed the turn before it began.
 */
const promptInput = (prompt: string): TurnInput => ({
  open: (io) => {
    io.send(prompt);
    io.close();
  },
  line: () => true,
  ended: () => {},
});

/** Spawn a host command, stream combined stdout+stderr, keep a capped head and tail. */
function spawnCapture(
  cmd: string[],
  onChunk: ((s: string) => void) | undefined,
  signal: AbortSignal,
  extraSignal?: AbortSignal,
  input?: TurnInput,
): Promise<ExecResult> {
  if (extraSignal) signal = AbortSignal.any([signal, extraSignal]);
  const child = new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    stdout: "piped",
    stderr: "piped",
    stdin: input ? "piped" : "null",
  }).spawn();
  if (input) {
    const writer = child.stdin.getWriter();
    const enc = new TextEncoder();
    // a process that exited without reading its input is judged by its exit
    // code and its output, not by the broken pipe
    input.open({
      send: (text) => void writer.write(enc.encode(text)).catch(() => {}),
      close: () => void writer.close().catch(() => {}),
    });
  }

  const onAbort = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already exited
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });

  let output = "";
  let head = "";
  let reply: string | undefined;
  let ledger = "";
  // stdout's unfinished last line, uncapped: the reply has to be seen whole
  let partial = "";
  const scan = (text: string, final = false) => {
    const lines = (partial + text).split("\n");
    partial = final ? "" : lines.pop() ?? "";
    for (const line of lines) {
      const kept = ledgerLine(line);
      if (kept !== undefined) ledger += kept + "\n";
      if (input && !input.line(line, ledger)) continue;
      reply = replyOf(line) ?? reply;
    }
    if (ledger.length > LEDGER_CAP) {
      const cut = ledger.indexOf("\n", ledger.length - LEDGER_CAP);
      ledger = ledger.slice(cut + 1);
    }
  };
  const pump = async (stream: ReadableStream<Uint8Array>, lines: boolean) => {
    // one decoder per stream, streaming: a character split across two chunks,
    // or across stdout and stderr, otherwise decodes as replacement garbage
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true });
      if (head.length < HEAD_CAP) head = (head + text).slice(0, HEAD_CAP);
      output = (output + text).slice(-OUTPUT_CAP);
      if (lines) scan(text);
      onChunk?.(text);
    }
    if (lines) scan(decoder.decode(), true);
  };

  return Promise.all([pump(child.stdout, true), pump(child.stderr, false), child.status])
    .then(([, , status]) => ({ code: status.code, output, head, reply, ledger }))
    .finally(() => {
      signal.removeEventListener("abort", onAbort);
      input?.ended();
    });
}

/** `docker exec` flags that take a value, so the container name can be found after them */
const EXEC_VALUE_FLAGS = new Set(["-w", "--workdir", "-e", "--env", "-u", "--user", "--env-file"]);

/**
 * Run a `docker exec` command under umask 022.
 *
 * docker exec does not hand the exec'd process the container's umask: it
 * arrives with 0000 while pid 1 has 0022, on the rootful and the rootless
 * daemon alike. Everything an
 * exec creates was therefore world-writable, the jj checkout and every file an
 * agent's turn wrote alike, on the host too through the bind mount, and
 * software that refuses a world-writable parent failed in the workspace and
 * nowhere else. There is no exec flag for it, so the command is wrapped.
 */
const withUmask = (cmd: string[]): string[] => {
  if (cmd[0] !== "docker" || cmd[1] !== "exec") return cmd;
  let i = 2;
  while (i < cmd.length && cmd[i].startsWith("-")) {
    i += EXEC_VALUE_FLAGS.has(cmd[i]) ? 2 : 1;
  }
  // cmd[i] is the container; what follows is the command it runs
  if (i + 1 >= cmd.length) return cmd;
  return [...cmd.slice(0, i + 1), "sh", "-c", 'umask 022; exec "$@"', "sh", ...cmd.slice(i + 1)];
};

export const exec = (
  cmd: string[],
  onChunk?: (s: string) => void,
  extraSignal?: AbortSignal,
  input?: TurnInput,
): Effect.Effect<ExecResult, ExecError> =>
  Effect.tryPromise({
    try: (signal) => spawnCapture(withUmask(cmd), onChunk, signal, extraSignal, input),
    catch: (e) => new ExecError({ cmd, message: e instanceof Error ? e.message : String(e) }),
  });

/** exec that fails the effect on nonzero exit — for setup steps, not workflow nodes */
const execOk = (cmd: string[]): Effect.Effect<ExecResult, ExecError> =>
  exec(cmd).pipe(
    Effect.filterOrFail(
      (r) => r.code === 0,
      (r) => new ExecError({ cmd, message: `exit ${r.code}: ${r.output.slice(-2000)}` }),
    ),
  );

/**
 * Docker's control plane — inspect, start, stop, version — answers in
 * milliseconds or not at all, so anything slower is a broken host rather than a
 * busy one. Worth bounding because of how it fails: a VM that crashed rather
 * than exited leaves the CLI blocked on its socket with no error and no exit,
 * which is not a slow answer but no answer ever. That is also why the retry
 * ladder in `reviveContainer` never engaged on the one host this happened to —
 * it retries failures, and nothing was failing.
 */
const dockerCtl = (cmd: string[]): Effect.Effect<ExecResult, ExecError> =>
  exec(cmd).pipe(
    Effect.timeoutFail({
      duration: "30 seconds",
      onTimeout: () =>
        new ExecError({ cmd, message: "docker did not answer within 30s (is the VM up?)" }),
    }),
  );

const dockerExec = (
  container: string,
  cwd: string,
  cmd: string[],
  onChunk?: (s: string) => void,
  extraSignal?: AbortSignal,
  env: Record<string, string> = {},
  input?: TurnInput,
) =>
  exec(
    [
      "docker",
      "exec",
      ...(input ? ["-i"] : []),
      "-w",
      cwd,
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      container,
      ...cmd,
    ],
    onChunk,
    extraSignal,
    input,
  );

// ---------------------------------------------------------------------------
// Task container lifecycle

export const stateDir = () => `${Deno.env.get("HOME")}/.local/state/agentflow`;

const credentialToken = Effect.gen(function* () {
  const envToken = Deno.env.get("CLAUDE_CODE_OAUTH_TOKEN");
  if (envToken) return envToken;
  const path = `${Deno.env.get("HOME")}/.config/agentflow/token`;
  const fromFile = yield* Effect.tryPromise({
    try: () => Deno.readTextFile(path),
    catch: () =>
      new WorkflowError({
        message:
          `no claude credential: set CLAUDE_CODE_OAUTH_TOKEN on the daemon or write the token to ${path}`,
      }),
  });
  return fromFile.trim();
});

/** where agentflow keeps the token its copilot nodes authenticate with */
const COPILOT_TOKEN = `${Deno.env.get("HOME")}/.config/agentflow/copilot-token`;

/**
 * Copilot takes a token in the environment and never rewrites it, so unlike
 * codex one copy serves every task. Deliberately not a fallback to the host's
 * `gh auth token`: that token carries the operator's full repo scope, and a
 * task that did not ask for `gh` should not be able to push anywhere just
 * because one of its nodes runs on copilot. A fine-grained token with only the
 * "Copilot Requests" permission is the intended credential; the gh token works
 * too, for an operator who accepts that, by writing it to the file.
 */
const copilotToken = Effect.gen(function* () {
  const envToken = Deno.env.get("COPILOT_GITHUB_TOKEN");
  if (envToken) return envToken;
  const fromFile = yield* Effect.tryPromise({
    try: () => Deno.readTextFile(COPILOT_TOKEN),
    catch: () =>
      new WorkflowError({
        message: `no copilot credential: set COPILOT_GITHUB_TOKEN on the daemon or write a token ` +
          `to ${COPILOT_TOKEN}. A fine-grained personal access token with the "Copilot ` +
          `Requests" permission is enough; \`gh auth token > ${COPILOT_TOKEN}\` also works ` +
          `but hands every copilot node your full gh scope.`,
      }),
  });
  return fromFile.trim();
});

/** what Copilot's model listing says about one model, as far as the engine uses it */
export interface CopilotModel {
  /** the prompt size copilot compacts against; below the model's own window */
  promptLimit?: number;
  /** effort names the model takes; absent for a model that takes none */
  efforts?: string[];
}

/** the operator's plan and what is left of it, from the API copilot itself asks */
const copilotUser = (token: string, signal: AbortSignal) =>
  fetch("https://api.github.com/copilot_internal/user", {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  }).then((r) => r.ok ? r.json() : undefined);

/**
 * Epoch ms when a plan with nothing left gets its credits back, or nothing
 * when it still has some: a short rate limit has nothing to do with the month.
 * Asked for at the refusal, since what is left changes by the turn.
 */
// deno-lint-ignore no-explicit-any
export const planReset = (user: any): number | undefined => {
  const left = user?.quota_snapshots?.premium_interactions;
  if (!left || left.unlimited || left.overage_permitted || left.remaining > 0) return undefined;
  return Date.parse(user.quota_reset_date_utc ?? "") || undefined;
};
const copilotReset = copilotToken.pipe(
  Effect.flatMap((token) =>
    Effect.promise(() =>
      copilotUser(token, AbortSignal.timeout(10_000)).then(planReset).catch(() => undefined)
    )
  ),
  Effect.orElseSucceed(() => undefined),
);

/** listings by token, kept an hour: the plan's models change rarely and a turn should not wait on it */
const copilotListings = new Map<
  string,
  { at: number; models: Promise<Map<string, CopilotModel>> }
>();

/**
 * The plan's model listing, from the API copilot itself reads it from. Not a
 * documented API, which is why every failure is an empty map rather than an
 * error: what it feeds — the compaction threshold, the effort check, the
 * context percentage — is each skipped when it is missing, and none of them is
 * worth failing a turn over.
 */
const copilotListing = (token: string): Promise<Map<string, CopilotModel>> => {
  const hit = copilotListings.get(token);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.models;
  const models = (async () => {
    const auth = { Authorization: `Bearer ${token}` };
    const signal = AbortSignal.timeout(10_000);
    const user = await copilotUser(token, signal);
    const api = user?.endpoints?.api ?? "https://api.githubcopilot.com";
    const list = await fetch(`${api}/models`, {
      headers: { ...auth, "Copilot-Integration-Id": "copilot-developer-cli" },
      signal,
    }).then((r) => r.ok ? r.json() : undefined);
    const out = new Map<string, CopilotModel>();
    for (const m of list?.data ?? []) {
      if (typeof m?.id !== "string") continue;
      const effort = m.capabilities?.supports?.reasoning_effort;
      out.set(m.id, {
        promptLimit: m.capabilities?.limits?.max_prompt_tokens,
        efforts: Array.isArray(effort) ? effort : undefined,
      });
    }
    return out;
  })().catch(() => new Map<string, CopilotModel>());
  // a failed listing is retried on the next turn rather than held for an hour
  models.then((m) => m.size || copilotListings.delete(token));
  copilotListings.set(token, { at: Date.now(), models });
  return models;
};

const copilotModel = (model: string | undefined) =>
  copilotToken.pipe(
    Effect.flatMap((token) => Effect.promise(() => copilotListing(token))),
    Effect.map((models) => (model ? models.get(model) : undefined)),
    Effect.orElseSucceed(() => undefined),
  );

/**
 * What a copilot node's turns actually run with, once the plan's listing is
 * known.
 *
 * Effort is dropped for a model that takes none, or none of that name:
 * copilot refuses to start the turn otherwise, and the effort floor would make
 * every node moved to such a model fail on a setting nobody gave it. When the
 * listing could not be had, effort is dropped too, for the same reason.
 *
 * The context cap becomes COPILOT_BACKGROUND_COMPACTION_THRESHOLD, which is a
 * fraction of the model's prompt limit rather than a token count — measured:
 * 0.1 compacted a 30k context against haiku's 136k limit, and the same turns
 * without it never compacted. 90% of the cap, like codex's trigger, and only
 * when that is below copilot's own 80%, which it otherwise keeps.
 */
export const copilotTurn = (
  agent: AgentDefaults,
  info: CopilotModel | undefined,
): { agent: AgentDefaults; env: Record<string, string> } => {
  const effort = agent.effort && info?.efforts?.includes(agent.effort) ? agent.effort : undefined;
  const limit = info?.promptLimit;
  const fraction = limit && agent.contextCap ? (agent.contextCap * 0.9) / limit : undefined;
  return {
    agent: { ...agent, effort },
    env: fraction !== undefined && fraction < 0.8
      ? { COPILOT_BACKGROUND_COMPACTION_THRESHOLD: fraction.toFixed(3) }
      : {},
  };
};

/** where agentflow keeps its own codex login, seeded by the operator */
const CODEX_AUTH = `${Deno.env.get("HOME")}/.config/agentflow/codex-auth.json`;

/**
 * Codex authenticates from a file, not an environment variable, and it rewrites
 * that file whenever it refreshes the token mid-session. Openai's own guidance
 * is one auth.json per serialized stream — this daemon fans six reviewers onto
 * one graph, so every task gets its own copy and nothing shares a writer.
 *
 * Deliberately not `~/.codex/auth.json`: the copies refresh independently of
 * whatever seeded them, and pointing them at the operator's own login means a
 * rotated refresh token can log the operator out of their own terminal. Seed it
 * with a login that exists for this:
 *
 *   CODEX_HOME=~/.config/agentflow/codex-home codex login
 *   cp ~/.config/agentflow/codex-home/auth.json ~/.config/agentflow/codex-auth.json
 */
const codexAuth = Effect.tryPromise({
  try: () => Deno.readTextFile(CODEX_AUTH),
  catch: () =>
    new WorkflowError({
      message: `no codex credential at ${CODEX_AUTH}. Sign in with a CODEX_HOME of its own ` +
        `and copy the auth.json there:\n` +
        `  CODEX_HOME=~/.config/agentflow/codex-home codex login\n` +
        `  cp ~/.config/agentflow/codex-home/auth.json ${CODEX_AUTH}`,
    }),
});

/**
 * Agent nodes in `wf` whose exec has no credential on this host. Checked when a
 * task is spawned, because the review panel puts three providers into the
 * default graph and a missing one otherwise surfaces only when its node runs,
 * minutes in, as a panel that is one reviewer short.
 */
export const missingCredentials = (wf: WorkflowDef): string[] => {
  const has = (path: string) => {
    try {
      return Deno.statSync(path).isFile;
    } catch {
      return false;
    }
  };
  const execs = new Set(wf.nodes.map((n) => normalizeNode(n).exec));
  const out: string[] = [];
  if (execs.has("codex") && !has(CODEX_AUTH)) {
    out.push(
      `codex nodes will fail: there is no codex credential at ${CODEX_AUTH} (see af help model)`,
    );
  }
  if (execs.has("copilot") && !Deno.env.get("COPILOT_GITHUB_TOKEN") && !has(COPILOT_TOKEN)) {
    out.push(
      `copilot nodes will fail: there is no COPILOT_GITHUB_TOKEN and no token at ${COPILOT_TOKEN}`,
    );
  }
  if (out.length && wf.nodes.some((n) => normalizeNode(n).exec === "fork")) {
    out.push(
      `a review panel needs at least two reviewers that answer; the -solo variant of a bundled ` +
        `graph runs one codex reviewer instead`,
    );
  }
  return out;
};

/**
 * The shared nix store is keyed by image id on purpose. Docker only populates
 * a named volume from the image on first mount, so a volume created by an
 * older image would shadow the new image's /nix and leave the container's own
 * profile symlinks pointing at store paths that no longer exist. Keyed per
 * image for the same reason now that a task can name its own: two images are
 * two stores.
 *
 * `nix` is whether the image has a store to share, read off the PATH in its
 * config. An image built on nix reaches into /nix from there and one built on
 * debian does not, and the answer survives `FROM agentflow:latest` without
 * anyone having to remember a label. A volume mounted over a /nix that was
 * never there is an empty directory and one more volume to clean up; a nix
 * image without the volume is tens of GB per task, so this is the default that
 * `cache.nix` overrides rather than a thing the operator has to get right.
 */
const nixVolume = (image: string) =>
  Effect.gen(function* () {
    const r = yield* exec([
      "docker",
      "image",
      "inspect",
      image,
      "-f",
      "{{.Id}} {{json .Config.Env}}",
    ]);
    if (r.code !== 0) return undefined;
    const [id, ...env] = r.output.trim().split(" ");
    if (!id) return undefined;
    let nix = false;
    try {
      const vars = JSON.parse(env.join(" ")) as string[] | null;
      nix = (vars ?? []).some((v) => v.startsWith("PATH=") && v.includes("/nix/"));
    } catch {
      // an image with no env block is not a nix one
    }
    return { name: nixVolumeName(id), nix };
  });

/**
 * That first-mount copy is neither atomic nor safe against a second container
 * naming the same volume: the second mounts it while the first is still filling
 * it. For /nix that hands a container a PATH into a half-empty store, and it
 * dies before its first command with `exec: "sleep": executable file not found`
 * — the volume name is derived from the image id, so rebuilding the image
 * points the whole fleet at a cold volume at once. Six reviewers fanned out
 * onto one; five died, and the survivor was just the one that got there first.
 *
 * So whoever wants a volume that does not exist yet fills it alone and the rest
 * wait on that. In-process is enough: every container agentflow starts is
 * created here, and docker itself is safe once the volume has content.
 */
const seeding = new Map<string, Promise<void>>();

const seedVolume = (vol: string, image: string) =>
  Effect.promise(() => {
    const started = seeding.get(vol) ?? (async () => {
      const quiet = { stdout: "null", stderr: "null" } as const;
      const exists = await new Deno.Command("docker", {
        args: ["volume", "inspect", vol],
        ...quiet,
      }).output();
      if (exists.success) return;
      // mounting is what triggers the copy, and docker finishes it before the
      // container's own process runs — so any command will do, and `true` is
      // the cheapest one that proves the store arrived
      await new Deno.Command("docker", {
        args: ["run", "--rm", "-v", `${vol}:/nix`, image, "true"],
        ...quiet,
      }).output();
    })().catch(() => {
      // a seed that fails is not this task's error to report — let the real
      // `docker run` below fail with the message that actually says why, and
      // let the next task try the seed again rather than inherit this result
      seeding.delete(vol);
    });
    seeding.set(vol, started);
    return started;
  });

const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/** where the inner dockerd writes, so a failed start can say why */
const DOCKERD_LOG = "/var/log/dockerd.log";

/**
 * Start the private daemon inside a dind container and wait until it answers.
 *
 * Built to survive the crash it is usually recovering from. A host that died
 * under the container leaves dockerd's and containerd's pid files and sockets
 * in the container's writable layer, and dockerd refuses to start over a pid
 * file naming a process that is gone. Its output used to go nowhere and every
 * failure read "dockerd failed to start", which on the night it mattered was a
 * full disk nobody could see; the error now carries the log's tail and `df`.
 */
const startDockerd = (name: string) =>
  Effect.gen(function* () {
    const sh = (script: string) => exec(["docker", "exec", name, "sh", "-c", script]);
    const ready = sh("docker info >/dev/null 2>&1").pipe(Effect.map((r) => r.code === 0));
    if (yield* ready) return;
    yield* sh(
      "pkill -x dockerd 2>/dev/null; pkill -x containerd 2>/dev/null; sleep 1; " +
        "rm -f /var/run/docker.pid /var/run/docker.sock " +
        "/var/run/docker/containerd/containerd.pid /var/run/docker/containerd/containerd.sock " +
        "/run/containerd/containerd.sock",
    );
    yield* execOk([
      "docker",
      "exec",
      "-d",
      name,
      "sh",
      "-c",
      `exec dockerd >${DOCKERD_LOG} 2>&1`,
    ]);
    yield* ready.pipe(
      Effect.filterOrFail(
        (up) => up,
        () => new ExecError({ cmd: ["docker", "info"], message: "dockerd not ready" }),
      ),
      Effect.retry(Schedule.intersect(Schedule.recurs(30), Schedule.spaced("1 second"))),
      Effect.catchAll(() =>
        sh(`tail -n 40 ${DOCKERD_LOG} 2>&1; echo; df -h / /var/lib/docker 2>&1`).pipe(
          Effect.catchAll(() => Effect.succeed({ output: "(could not read the log)" })),
          Effect.flatMap((r) =>
            new WorkflowError({
              message: `dockerd failed to start inside ${name}. Last of its log, then disk:\n` +
                r.output.trim().slice(-6000),
            })
          ),
        )
      ),
    );
  });

/**
 * Put the operator's remotes back if a container moved them.
 *
 * A jj workspace shares the repo store it was added from and a git worktree
 * shares its config file, so either way a remote edited from inside the
 * container is the operator's remote — and on this host that config is SSH and
 * is the only credential their own fetch has. The `url.insteadOf` written at
 * container setup removes the *reason* to edit one; this removes an edit's
 * ability to survive, which is the half that does not depend on an agent
 * choosing well.
 *
 * Re-asserted after every node rather than at teardown: a watch loop lives for
 * weeks, and the operator's next fetch comes long before it ends.
 *
 * Runs host-side on purpose — the stored URL is what is read here, where
 * nothing rewrites it; inside a container the same listing reports the
 * rewritten one.
 */
const guardRepoRemotes = (task: TaskRecord) =>
  Effect.gen(function* () {
    const undone: { repo: string; undone: string[] }[] = [];
    for (const c of checkouts(task)) {
      const one = yield* guardRemotes(task, c);
      if (one.length) undone.push({ repo: c.path, undone: one });
    }
    return undone;
  });

const guardRemotes = (task: TaskRecord, c: Checkout) =>
  Effect.gen(function* () {
    const { path: repo, vcs } = c;
    const saved = yield* Effect.promise(() =>
      Deno.readTextFile(`${stateDir()}/ws/${task.id}/${c.remotesFile}`).catch(() => "")
    );
    const now = yield* Effect.promise(() => listRemotes(repo, vcs));
    if (!saved || now === undefined || now.trim() === saved.trim()) return [];

    // One "<name> <url>" per line, under either vcs. A line without a space is
    // not that, and guessing at one would restore a remote to nonsense —
    // skipping it leaves that remote alone, which is the safe direction.
    const parse = (s: string) =>
      new Map(
        s.split("\n").map((l) => l.trim()).filter((l) => l.includes(" ")).map((l) => {
          const cut = l.indexOf(" ");
          return [l.slice(0, cut), l.slice(cut + 1).trim()] as const;
        }),
      );
    const want = parse(saved);
    const have = parse(now);
    const undone: string[] = [];
    for (const [name, url] of want) {
      if (have.get(name) === url) continue;
      yield* Effect.promise(() =>
        setRemote(repo, vcs, have.has(name) ? "set-url" : "add", name, url)
      );
      undone.push(`${name} back to ${url}`);
    }
    for (const name of have.keys()) {
      if (want.has(name)) continue;
      yield* Effect.promise(() => setRemote(repo, vcs, "remove", name));
      undone.push(`removed ${name}`);
    }
    return undone;
  });

/**
 * `~/x` as the daemon's home has it. Request files are written by hand and
 * carried between machines, and an absolute path into one person's home is
 * the part of them that does not travel.
 */
export const hostPath = (p: string) =>
  p === "~" || p.startsWith("~/") ? `${Deno.env.get("HOME")}${p.slice(1)}` : p;

/** where the engine keeps its own things inside a container; a mount over either hides them */
const ENGINE_PATHS = ["/ws", "/repo", "/repos"];

/** why a mount cannot be made, in words for the spawn that asked for it; nothing when it can */
export const mountProblem = (m: Mount): string | undefined => {
  if (!m || typeof m !== "object" || typeof m.host !== "string" || typeof m.at !== "string") {
    return `a mount is { host, at, rw? } with both paths as strings, got ${JSON.stringify(m)}`;
  }
  const host = hostPath(m.host);
  if (!host.startsWith("/")) return `mount host "${m.host}" must be absolute, or start with ~/`;
  if (!m.at.startsWith("/") || m.at === "/" || m.at.split("/").includes("..")) {
    return `mount target "${m.at}" must be an absolute path inside the container, below /`;
  }
  // `-v` splits on colons, so one in a path is silently a different mount
  if (host.includes(":") || m.at.includes(":")) {
    return `mount ${m.host} → ${m.at}: docker cannot take a colon in either path`;
  }
  const at = m.at.replace(/\/+$/, "");
  if (ENGINE_PATHS.some((p) => at === p || at.startsWith(`${p}/`))) {
    return `mount target "${m.at}" is under ${ENGINE_PATHS.join(", ")}, which hold the task's ` +
      `own workspace and the repos it was cut from`;
  }
  if (m.rw !== undefined && typeof m.rw !== "boolean") return `mount ${m.at}: rw is a boolean`;
  try {
    Deno.statSync(host);
  } catch {
    return `mount host "${m.host}" does not exist on this machine`;
  }
  return undefined;
};

/**
 * What a task needs to find in its image, given what it is going to do there.
 * Only asked of an image the operator named: the bundled one is built with all
 * of it, and a container missing a tool otherwise says so at the first node to
 * reach for it — `sh: exec: codex: not found`, forty minutes and one
 * implementer turn into the graph.
 */
const requiredTools = (task: TaskRecord, nodes: WorkflowNode[]): string[] => {
  const agents = nodes.flatMap((n) => isAgentExec(n.exec) ? [n.exec as string] : []);
  return [
    ...new Set([
      ...checkouts(task).map((c) => c.vcs),
      // the `af` MCP server every agent turn is started with
      ...(agents.length ? ["node"] : []),
      ...agents,
      ...(task.request.gh ? ["gh"] : []),
    ]),
  ];
};

/**
 * Created from inside the container so the workspace's pointer file holds
 * container paths.
 */
const addJjWorkspace = (task: TaskRecord, container: string, c: Checkout) =>
  Effect.gen(function* () {
    const wsName = `af-${task.id}`;
    // deno-fmt-ignore
    yield* execOk([
      "docker", "exec", container,
      "jj", "-R", c.mount, "workspace", "add", "--name", wsName, "-r", jjWorkspaceRev(c), c.dir,
    ]);
    c.workspace = wsName;

    // jj leaves submodules as empty directories, and `git submodule update`
    // does nothing useful in a jj workspace; JJ_SUBMODULES fills them instead
    const subs = yield* dockerExec(container, c.dir, ["sh", "-c", JJ_SUBMODULES, "sh", c.mount]);
    if (subs.code !== 0) {
      return yield* new WorkflowError({
        message: `the jj workspace of ${c.path} is cut, but its submodules could not be filled, ` +
          `and a tree missing them fails its first build on a file that is not there. A ` +
          `private one needs gh: true for the token. One this work can do without is git's to ` +
          `skip: \`git config submodule.<name>.update none\` in ${c.path}.\n` +
          subs.output.trim().slice(-1500),
      });
    }
  });

/**
 * A worktree on a branch of its own, from inside the container for the same
 * reason the jj workspace is: both halves of the link between a worktree and
 * its repository are absolute paths, and the ones that resolve in here are the
 * ones the agent's git will follow. The host therefore never runs git *in* the
 * worktree; it reads the branch and the snapshot ref from the repository.
 *
 * Recorded on the task before the attempt, so a worktree that was half made —
 * a checkout that died on an LFS object, say — is still one teardown knows to
 * look for.
 */
const addGitWorktree = (task: TaskRecord, container: string, c: Checkout) =>
  Effect.gen(function* () {
    const repo = c.path;
    const wc = c.dir;
    const branch = yield* Effect.promise(() => freeBranch(repo, `af-${task.id}`));
    c.workspace = branch;
    const fail = (what: string, r: { output: string }, hint = "") =>
      new WorkflowError({
        message: `${what}${hint ? ` ${hint}` : ""}\n${r.output.trim().slice(-1500)}`,
      });

    /**
     * Two ways to find out, one answer. A repo that git-lfs has been used in
     * carries its post-checkout hook, which fails the `worktree add` by name
     * when the binary is missing; one that only has the attributes checks out
     * without a word. Either way the files are already on disk as pointers.
     */
    const noLfs = new WorkflowError({
      message: `${repo} keeps files in git-lfs and the image (${imageOf(task)}) has no ` +
        `git-lfs, so every one of them was checked out as a pointer of about 130 bytes ` +
        `instead of its content. That fails later and as something else — a database that ` +
        `is "not a database", a fixture that will not parse — so it stops here. Add git-lfs ` +
        `to the image; the bundled one carries it from image/Dockerfile as it is now, so an ` +
        `older build wants rebuilding.`,
    });

    // deno-fmt-ignore
    const added = yield* exec([
      "docker", "exec", container, "sh", "-c", GIT_ADD_WORKTREE,
      "sh", branch, wc, c.baseCommit ?? "HEAD", c.mount,
    ]);
    if (added.code !== 0) {
      if (/'git-lfs' was not found/.test(added.output)) return yield* noLfs;
      return yield* fail(
        `could not cut a git worktree of ${repo} for this task.`,
        added,
        /smudge filter lfs failed/i.test(added.output)
          ? `The checkout stopped on a git-lfs object that is not in the repository's local ` +
            `store. \`git lfs fetch --all\` in ${repo} puts them there; with gh: true the ` +
            `container can also fetch them itself.`
          : "",
      );
    }

    const lfs = yield* dockerExec(container, wc, ["sh", "-c", GIT_LFS_CHECK]);
    if (lfs.output.includes("LFS_WITHOUT_FILTER")) return yield* noLfs;

    const subs = yield* dockerExec(container, wc, ["sh", "-c", GIT_SUBMODULES]);
    if (subs.code !== 0) {
      return yield* fail(
        `the worktree is cut, but its submodules could not be checked out, and a tree missing ` +
          `them fails its first build on a file that is not there.`,
        subs,
        `A private one needs gh: true for the token. One this work can do without is git's to ` +
          `skip: \`git config submodule.<name>.update none\` in ${repo}.`,
      );
    }
  });

/**
 * The container-wide env a request asks for, before any credential is added:
 * its cache env, its own env over that, and the git settings a git checkout
 * needs. Shared with `renderTurn`, so the preview lists what `docker run` gets.
 */
const requestEnv = (task: TaskRecord): Record<string, string> => {
  const env: Record<string, string> = { ...task.request.cache?.env, ...task.request.env };
  if (checkouts(task).some((c) => c.vcs === "git")) Object.assign(env, gitConfigEnv(env));
  return env;
};

/** Create workspace dir + container (+ a checkout of the repo when there is one). Mutates `task`
 * in place so partially-created resources are still recorded for teardown on failure. */
export const setupTask = (task: TaskRecord) =>
  Effect.gen(function* () {
    const ws = `${stateDir()}/ws/${task.id}`;
    yield* Effect.promise(() => Deno.mkdir(ws, { recursive: true }));

    const nodes = task.workflow.nodes.map(normalizeNode);
    const needsClaude = nodes.some((n) => n.exec === "claude");
    const needsCodex = nodes.some((n) => n.exec === "codex");
    const needsCopilot = nodes.some((n) => n.exec === "copilot");
    const image = imageOf(task);
    const repos = checkouts(task);
    const gitRepo = repos.find((c) => c.vcs === "git");
    const jjRepo = repos.find((c) => c.vcs === "jj");
    const env = requestEnv(task);
    if (needsClaude) {
      env.CLAUDE_CODE_OAUTH_TOKEN = yield* credentialToken;
      // claude refuses --dangerously-skip-permissions as root unless it knows
      // it's inside a dedicated sandbox, which these containers are
      env.IS_SANDBOX = "1";
    }
    /**
     * Three things a private home buys: the credential copy has somewhere of
     * its own to be refreshed into, codex reads no config the operator did not
     * put there — the equivalent of claude's --strict-mcp-config, which has no
     * flag on this side — and `exec resume` can find the thread at all. Resume
     * reads the rollout files codex writes under this directory, not just the
     * id, and fails with "no rollout found" against a home that has none. On
     * the workspace mount it outlives the container, so a revived task resumes
     * the conversation rather than starting one that has never heard of it.
     *
     * Filled by installHarness, like the emit tool.
     */
    if (needsCodex) env.CODEX_HOME = `/ws/${task.id}/codex`;
    /**
     * Copilot gets a private home for the same reasons as codex: it reads no
     * config the operator did not put there, and `--session-id` finds the
     * thread only where the session state was written. Its token is not set
     * here: see `copilotCmd`.
     */
    if (needsCopilot) env.COPILOT_HOME = `/ws/${task.id}/copilot`;
    if (task.request.gh) {
      const gh = yield* execOk(["gh", "auth", "token"]);
      env.GH_TOKEN = gh.output.trim();
    }

    const name = `af-${task.id}`;
    const args = ["docker", "run", "-d", "--name", name, "--label", "agentflow=1"];
    for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
    const exposure: Exposure = {
      image,
      mounts: [],
      env: Object.keys(env).sort(),
      privileged: false,
    };
    const mount = (source: string, at: string, rw: boolean, kind: ExposedMount["kind"]) => {
      args.push("-v", source ? `${source}:${at}${rw ? "" : ":ro"}` : at);
      exposure.mounts.push({ source, at, rw, kind });
    };
    if (task.request.hostAgentConfig !== false) {
      // agents inherit the host's global instructions/skills; ro so a
      // prompt-injected agent can't rewrite them
      const home = Deno.env.get("HOME");
      const mounts = yield* Effect.promise(async () => [
        ...needsClaude && await pathExists(`${home}/.claude/CLAUDE.md`)
          ? [[`${home}/.claude/CLAUDE.md`, "/root/.claude/CLAUDE.md"]]
          : [],
        ...needsClaude ? await entryMounts(`${home}/.claude/skills`, "/root/.claude/skills") : [],
        ...needsClaude ? await entryMounts(`${home}/.claude/agents`, "/root/.claude/agents") : [],
        // Codex looks for skills under ~/.agents rather than its own home, so
        // this is a mount and not part of the seeded CODEX_HOME. On this host
        // both paths lead to the same skills (home/desktop.nix), which is why
        // the house-style prompt can name `human-writing` to either agent.
        // Copilot reads the same directory.
        ...needsCodex || needsCopilot
          ? await entryMounts(`${home}/.agents/skills`, "/root/.agents/skills")
          : [],
      ]);
      for (const [src, dst] of mounts) mount(src, dst, false, "agent-config");
    }
    if (needsClaude) {
      /**
       * Claude's session transcripts, on a host directory rather than in the
       * container's writable layer: there they vanish with the container, and
       * nothing on the host can count them. ccusage reads every config dir
       * named in CLAUDE_CONFIG_DIR, so naming this one beside ~/.claude folds
       * agentflow's usage into the operator's own report. One tree for all
       * tasks, not one per workspace, because the report is daily and `af rm`
       * takes the workspace with it; session files are named by uuid, so tasks
       * sharing the tree cannot collide. The operator's own ~/.claude/projects
       * stays out of reach — it is their history, not the agents'.
       */
      const transcripts = `${stateDir()}/claude/projects`;
      yield* Effect.promise(() => Deno.mkdir(transcripts, { recursive: true }));
      mount(transcripts, "/root/.claude/projects", true, "transcripts");
    }
    mount(ws, `/ws/${task.id}`, true, "workspace");
    for (const c of repos) mount(c.path, c.mount, true, "repo");
    // checked at spawn too, but a record outlives the machine state it was
    // checked against: a directory deleted since is a `docker run` that makes
    // an empty one in its place, root-owned, and mounts that
    for (const m of task.request.mounts ?? []) {
      const problem = mountProblem(m);
      if (problem) return yield* new WorkflowError({ message: problem });
      mount(hostPath(m.host), m.at, !!m.rw, "mount");
    }

    const cache = task.request.cache;
    if (cache?.nix !== false) {
      const vol = yield* nixVolume(image);
      if (vol && (cache?.nix ?? vol.nix)) {
        yield* seedVolume(vol.name, image);
        mount(vol.name, "/nix", true, "nix");
      }
    }
    for (const v of cache?.volumes ?? []) {
      if (!VOLUME_NAME.test(v.name)) {
        return yield* new WorkflowError({ message: `invalid cache volume name "${v.name}"` });
      }
      if (!v.at?.startsWith("/")) {
        return yield* new WorkflowError({
          message: `cache volume "${v.name}" needs an absolute mount path, got "${v.at}"`,
        });
      }
      mount(v.name, v.at, true, "cache");
    }

    if (task.request.docker === "socket") {
      mount(dockerSocket(), "/var/run/docker.sock", true, "docker");
    } else if (task.request.docker === "dind") {
      // anonymous volume: the inner dockerd's overlayfs cannot nest on the
      // container's own overlay filesystem
      args.push("--privileged");
      exposure.privileged = true;
      mount("", "/var/lib/docker", true, "dind");
    }
    // --init: docker's tini as pid 1 reaps what a turn orphans, which a bare
    // `sleep infinity` never does, so a test waiting for a pid to vanish found
    // it <defunct> forever. The sleep that keeps the container alive is then
    // not pid 1, so it names itself for `killTaskProcesses` to spare. Best
    // effort: an image without /run still gets a container that stays up.
    args.push(
      "--init",
      image,
      "sh",
      "-c",
      `{ mkdir -p /run && echo $$ > ${KEEPALIVE_PID}; } 2>/dev/null; exec sleep infinity`,
    );
    // recorded before the run, not after: `docker run -d` creates the container
    // and only then fails to start its process, so a failure here still leaves
    // one holding the name. Unrecorded, teardown skips it and the name is taken
    // for good — every later attempt at this task id dies on a name conflict
    // rather than on whatever actually went wrong.
    task.container = name;
    task.exposure = exposure;
    yield* execOk(args);

    if (task.request.image) {
      const tools = requiredTools(task, nodes);
      // deno-fmt-ignore
      const probe = yield* exec([
        "docker", "exec", name, "sh", "-c",
        'for t in "$@"; do command -v "$t" >/dev/null 2>&1 || printf "%s " "$t"; done',
        "sh", ...tools,
      ]);
      const missing = probe.output.trim();
      if (probe.code !== 0 || missing) {
        return yield* new WorkflowError({
          message: probe.code !== 0
            ? `image ${image} has no usable \`sh\`, which is how the engine runs everything in ` +
              `a task container: ${probe.output.slice(-300)}`
            : `image ${image} has no ${missing.split(/\s+/).join(", ")} on root's PATH, and ` +
              `this task needs ${tools.join(", ")} — what its repo, its graph and its request ` +
              `add up to. Nothing has run yet. See "Task images" in the README for what an ` +
              `image has to carry.`,
        });
      }
      // what the bundled image bakes in: no AI attribution on commits made here
      if (needsClaude) {
        // deno-fmt-ignore
        yield* exec([
          "docker", "exec", name, "sh", "-c",
          "mkdir -p /root/.claude && [ -e /root/.claude/settings.json ] || " +
          "printf '{\"includeCoAuthoredBy\": false}\\n' > /root/.claude/settings.json",
        ]).pipe(Effect.ignore);
      }
    }

    // commits inside the container default to the host operator's identity; a
    // task with no repo gets the jj one, as every task did before git was an
    // option. Both are global config in here, so a task spanning a jj repo and
    // a git one sets both, each from the first repo of its kind.
    if (gitRepo) {
      const who = yield* Effect.promise(() => hostIdentity(gitRepo.path, "git"));
      // not best-effort: without `safe.directory` the very next git command
      // refuses the repo, and that error names ownership rather than this
      // deno-fmt-ignore
      yield* execOk([
        "docker", "exec", name, "sh", "-c", GIT_PREPARE, "sh", who?.name ?? "", who?.email ?? "",
      ]);
    }
    const who = jjRepo || !gitRepo
      ? yield* Effect.promise(() => hostIdentity(jjRepo?.path ?? "", "jj"))
      : undefined;
    if (who) {
      // deno-fmt-ignore
      yield* exec([
        "docker", "exec", name, "sh", "-c",
        'mkdir -p /root/.config/jj && printf \'[user]\\nname = "%s"\\nemail = "%s"\\n\' "$1" "$2" > /root/.config/jj/config.toml',
        "sh", who.name, who.email,
      ]).pipe(Effect.ignore);
    }

    /**
     * The token is HTTPS-only and the container holds no SSH key, so an
     * SSH-form remote dies on host-key verification the first time an agent
     * pushes. An agent that hits that fixes it the obvious way — `jj git remote
     * set-url origin https://…`, or a second remote beside it — and when the
     * workspace was cut from the operator's own repo that rewrite lands in
     * *their* remote config, because a jj workspace shares the repo store it
     * was added from. Both have happened, and both broke the operator's own
     * `jj git fetch`, which has only an SSH credential to offer.
     *
     * Rewriting the URL per container instead leaves the repo alone: jj shells
     * out to git, git resolves through this, and the stored remote still reads
     * git@github.com. Not best-effort — a container that silently lacks it is
     * one where the next agent to push re-opens the same hole.
     */
    if (env.GH_TOKEN) {
      // deno-fmt-ignore
      yield* execOk([
        "docker", "exec", name, "sh", "-c",
        'git config --global --unset-all url."https://github.com/".insteadOf 2>/dev/null; ' +
        'git config --global --add url."https://github.com/".insteadOf "git@github.com:" && ' +
        'git config --global --add url."https://github.com/".insteadOf "ssh://git@github.com/" && ' +
        'gh auth setup-git',
      ]);
    }

    if (task.request.docker === "dind") yield* startDockerd(name);

    if (repos.length) {
      // A single repo's checkout is the working directory; several sit side by
      // side inside it, each at its name. Set before any is cut, so a checkout
      // that was half made is still one teardown knows where to look for.
      task.cwd = `/ws/${task.id}/wc`;
      if (isMultiRepo(task)) {
        yield* Effect.promise(() => Deno.mkdir(`${ws}/wc`, { recursive: true }));
      }
    }
    for (const c of repos) {
      // The remotes as the operator has them, before a container has had any
      // chance at them; guardRepoRemotes re-asserts this after every node. On
      // the workspace mount rather than the task record so it outlives a daemon
      // restart, and so it is readable when the operator wants to know what it
      // is holding them to.
      const remotes = yield* Effect.promise(() => listRemotes(c.path, c.vcs));
      if (remotes !== undefined) {
        yield* Effect.promise(() =>
          Deno.writeTextFile(`${ws}/${c.remotesFile}`, remotes).catch(() => {})
        );
      }
      if (c.vcs === "git") yield* addGitWorktree(task, name, c);
      else yield* addJjWorkspace(task, name, c);
    }

    for (const c of repos.filter((c) => c.vcs === "jj")) {
      // A `nix develop` in a plain directory copies the whole tree into the
      // store — .venv, node_modules and all — and copies it again after every
      // edit, because the tree hash moved. Nix filters a directory only when
      // there is a git index to filter against, and a jj workspace has none;
      // measured here, an index took a 101M workspace from a 101M snapshot per
      // run to an 8K one that moves only when source does. Nothing ever
      // commits to or pushes this repo: it exists so nix can tell source from
      // build output. `.jj` is excluded because its working-copy state
      // rewrites on every jj command, which would move the snapshot for free.
      // The reverse direction is safe without doing anything: jj never
      // snapshots `.git`, since colocated repos put one next to `.jj` in the
      // working copy — so none of this reaches a commit. On any failure the
      // .git goes away again — no index is merely slow, a half-built one hides
      // files from the build.
      // deno-fmt-ignore
      yield* dockerExec(name, c.dir, [
        "sh", "-c",
        "git init -q && printf '.jj/\\n' > .git/info/exclude && git add -A || rm -rf .git",
      ]).pipe(Effect.ignore);
    }
    if (!repos.length) {
      /**
       * Its own directory, one below the mount, for the same reason the
       * repo-backed case gets `wc`: the mount root holds this task's harness —
       * af-mcp.mjs, mcp.json, refs, artifacts, the pidfiles — and a working
       * directory that is not empty is one `git clone .` and `gh repo clone .`
       * both refuse.
       * That is the documented way a task with no repo gets its code, so the
       * documented path was the one that failed.
       *
       * Only new tasks move. `cwd` is persisted on the record and revive reads
       * it from there, so containers built before this keep the layout they
       * were built with.
       */
      yield* Effect.promise(() => Deno.mkdir(`${ws}/work`, { recursive: true }));
      task.cwd = `/ws/${task.id}/work`;
    }
  });

/**
 * Warm caches before the first node so agent turns don't pay for a cold
 * toolchain. Failures are surfaced in the log but never fail the task — a
 * broken prewarm is a slow task, not a wrong one.
 */
export const runSetup = (
  task: TaskRecord,
  onChunk: (s: string) => void,
): Effect.Effect<number | undefined, WorkflowError> =>
  Effect.gen(function* () {
    const setup = task.request.setup;
    const cmd = typeof setup === "string" ? setup : setup?.run;
    const required = typeof setup === "object" && setup?.required === true;
    if (!cmd) return undefined;
    const logDir = `${stateDir()}/logs/${task.id}`;
    yield* Effect.promise(() => Deno.mkdir(logDir, { recursive: true }));
    let captured = `[agentflow] setup: ${cmd}\n`;
    onChunk(captured);
    const tee = (chunk: string) => {
      captured += chunk;
      onChunk(chunk);
    };
    const r = yield* dockerExec(task.container!, task.cwd!, ["sh", "-c", cmd], tee).pipe(
      Effect.catchAll(() => Effect.succeed({ code: -1, output: "" })),
    );
    if (r.code !== 0) {
      const note = required
        ? `[agentflow] setup exited ${r.code} and was marked required; stopping here\n`
        : `[agentflow] setup exited ${r.code}; continuing anyway\n`;
      captured += note;
      onChunk(note);
    }
    // kept on disk like a node transcript, so a failed prewarm is diagnosable
    // long after the live stream is gone
    yield* Effect.promise(() =>
      Deno.writeTextFile(`${logDir}/setup-0.log`, captured).catch(() => {})
    );
    if (r.code !== 0 && required) {
      return yield* new WorkflowError({
        message: `required setup failed (exit ${r.code}): ${cmd}\n` +
          `Nothing ran after it — a node that depends on setup having worked fails in ways that ` +
          `look like its own bug. Full output: af log ${task.id} setup 0\n` +
          r.output.slice(-1000),
      });
    }
    return r.code;
  });

/**
 * A container that outlived a host reboot, a docker restart, or a manual
 * `docker stop` is still recorded on the task, but every `docker exec` against
 * it fails instantly — which reads as a workflow that failed in milliseconds
 * rather than as a container that needs starting. Bring it back before the
 * graph runs. dind's daemon is a foreground process the stop killed too, so it
 * gets started again; the workspace is a bind mount and survives on its own.
 */
export const reviveContainer = (task: TaskRecord) =>
  Effect.gen(function* () {
    const name = task.container;
    if (!name) return;
    let state = yield* dockerCtl(["docker", "inspect", "-f", "{{.State.Running}}", name]);
    if (state.code !== 0) {
      /**
       * A failed inspect has two very different causes and they used to share
       * one message: the container really is gone, or docker itself is not
       * answering yet. The second happens routinely — the host wakes from sleep
       * and the daemon comes back before the docker VM does — and reading it as
       * the first tells the operator to delete a workspace that is perfectly
       * intact. So ask docker whether it is there at all, and wait for it.
       */
      yield* dockerCtl(["docker", "version", "-f", "{{.Server.Version}}"]).pipe(
        Effect.filterOrFail(
          (r) => r.code === 0,
          () => new ExecError({ cmd: ["docker", "version"], message: "docker not answering" }),
        ),
        Effect.retry(Schedule.intersect(Schedule.recurs(30), Schedule.spaced("2 seconds"))),
        Effect.catchAll(() =>
          new WorkflowError({
            message: `docker is not answering on this host, so ${name} cannot be started. ` +
              `Nothing is lost — the container and its workspace are intact and this task ` +
              `resumes once docker is up (\`af resume ${task.id}\`).`,
          })
        ),
      );
      // docker is up, so a still-missing container was genuinely removed
      state = yield* dockerCtl(["docker", "inspect", "-f", "{{.State.Running}}", name]);
      if (state.code !== 0) {
        return yield* new WorkflowError({
          message: `container ${name} is gone (removed outside agentflow), so this task has ` +
            `nowhere to run. Its workspace is still at ${stateDir()}/ws/${task.id}; salvage ` +
            `anything you need, then \`af cleanup ${task.id} --both\` and spawn a new task.`,
        });
      }
    }
    if (state.output.trim() === "true") return;
    yield* dockerCtl(["docker", "start", name]).pipe(
      Effect.filterOrFail(
        (r) => r.code === 0,
        (r) =>
          new ExecError({
            cmd: ["docker", "start", name],
            message: `exit ${r.code}: ${r.output.slice(-2000)}`,
          }),
      ),
    );
    if (task.request.docker === "dind") yield* startDockerd(name);
  });

/** whether the task's container is up right now; false when docker cannot say */
export const containerRunning = (task: TaskRecord) =>
  task.container
    ? dockerCtl(["docker", "inspect", "-f", "{{.State.Running}}", task.container]).pipe(
      Effect.map((r) => r.code === 0 && r.output.trim() === "true"),
      Effect.catchAll(() => Effect.succeed(false)),
    )
    : Effect.succeed(false);

/**
 * Stop the container without removing it, for a task that is parking. A wait
 * measured in hours should not hold a container's memory the whole time, and
 * `reviveContainer` already treats a stopped container as something to start —
 * so the park costs nothing and the wake costs a `docker start`.
 */
export const stopContainer = (task: TaskRecord) =>
  Effect.gen(function* () {
    if (!task.container) return;
    /**
     * No grace period: the container's own process is `sleep infinity`, which
     * ignores SIGTERM, so any timeout here is spent in full and then it is
     * killed anyway. Nothing at a park needs the time — the node that was
     * running has already finished or been killed, and a wait node runs nothing.
     */
    yield* dockerCtl(["docker", "stop", "-t", "0", task.container]).pipe(Effect.ignore);
  });

/**
 * Whether a node's process is doing anything, for a turn that has gone quiet.
 * Samples the process tree's CPU time twice: a claude blocked on a socket the
 * network dropped is alive and burning nothing, while a 40-minute build is
 * alive and burning plenty — and from the outside those look identical until
 * you look at the clock they are spending.
 */
export const probeNode = (
  container: string,
  pidfile: string,
): Effect.Effect<"busy" | "idle" | "gone" | "unknown", never> =>
  Effect.gen(function* () {
    /**
     * Only this node's own process tree. Summing the whole container's CPU was
     * wrong in the direction that matters: anything else ticking in there — and
     * something always is — masks a wedged agent as busy, so the check that
     * exists to notice a stuck turn would never fire.
     *
     * Fields are taken after the last `)` because a process whose name contains
     * a space shifts every positional field after comm, and utime/stime read
     * from the wrong offset is a number that means nothing.
     */
    const script = `
p=$(cat "$1" 2>/dev/null); [ -n "$p" ] || { echo GONE; exit 0; }
[ -d "/proc/$p" ] || { echo GONE; exit 0; }

tree=$p; queue=$p; depth=0
while [ -n "$queue" ] && [ $depth -lt 12 ]; do
  depth=$((depth+1)); next=
  for d in /proc/[0-9]*; do
    [ -r "$d/status" ] || continue
    ppid=
    while read -r k v _; do case $k in PPid:) ppid=$v; break;; esac; done < "$d/status"
    for q in $queue; do
      if [ "$ppid" = "$q" ]; then
        pid=\${d#/proc/}; tree="$tree $pid"; next="$next $pid"
      fi
    done
  done
  queue=$next
done

sample() {
  total=0
  for pid in $tree; do
    [ -r "/proc/$pid/stat" ] || continue
    line=$(cat "/proc/$pid/stat" 2>/dev/null) || continue
    set -- \${line##*) }
    [ $# -ge 13 ] || continue
    # braces are load-bearing: \$12 is "\$1" followed by a literal 2, so the sum
    # was arithmetic on a pid with a digit stuck to it and every probe read idle
    total=$((total + \${12} + \${13}))
  done
  echo $total
}
a=$(sample); sleep 3; b=$(sample)
[ "$a" = "$b" ] && echo IDLE || echo BUSY`;
    const r = yield* exec(["docker", "exec", container, "sh", "-c", script, "sh", pidfile]).pipe(
      Effect.catchAll(() => Effect.succeed({ code: -1, output: "" })),
    );
    if (r.code !== 0) return "unknown";
    const out = r.output.trim();
    return out.endsWith("GONE")
      ? "gone"
      : out.endsWith("IDLE")
      ? "idle"
      : out.endsWith("BUSY")
      ? "busy"
      : "unknown";
  });

/** Best-effort container removal; clears task.container (disables revive). */
export const teardownContainer = (task: TaskRecord) =>
  Effect.gen(function* () {
    if (!task.container) return;
    // -v also removes anonymous volumes (the dind /var/lib/docker one), but
    // never named ones: shared caches outlive the tasks that filled them
    yield* exec(["docker", "rm", "-f", "-v", task.container]).pipe(Effect.ignore);
    task.container = undefined;
  });

/**
 * Move one file, falling back to copy-then-unlink when rename cannot do it —
 * EXDEV when logs and ws sit on different mounts. Throws when neither works:
 * the caller is about to delete the source, so a swallowed failure here is a
 * deleted artifact.
 */
const moveFile = async (src: string, dst: string, symlink: boolean) => {
  try {
    await Deno.rename(src, dst);
    return;
  } catch {
    // fall through to copying
  }
  if (symlink) {
    await Deno.remove(dst).catch(() => {});
    await Deno.symlink(await Deno.readLink(src), dst);
  } else {
    await Deno.copyFile(src, dst);
  }
  await Deno.remove(src);
};

const moveInto = async (from: string, to: string) => {
  await Deno.mkdir(to, { recursive: true });
  for await (const entry of Deno.readDir(from)) {
    const src = `${from}/${entry.name}`;
    const dst = `${to}/${entry.name}`;
    if (entry.isDirectory) await moveInto(src, dst);
    else await moveFile(src, dst, entry.isSymlink);
  }
};

/**
 * Artifacts outlive the workspace. They are written on the mount because that
 * is the only place a container can write to, but what an agent left for the
 * operator to look at is wanted most after the checkout it came from has been
 * reclaimed — so before the mount goes they move under logs, the one directory
 * of a task's that no teardown touches. Usually one rename; the file-by-file
 * fallback is for a directory an earlier teardown already left there, where a
 * clash would otherwise cost this run's files, and for a cross-device move.
 * Returns where they went, undefined when there were none; throws when they
 * could not all be moved, and then the workspace directory must stay.
 */
const keepArtifacts = async (id: string): Promise<string | undefined> => {
  const from = `${stateDir()}/ws/${id}/artifacts`;
  const to = `${stateDir()}/logs/${id}/artifacts`;
  let any = false;
  try {
    for await (const _ of Deno.readDir(from)) {
      any = true;
      break;
    }
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw e;
  }
  if (!any) return undefined;
  await Deno.mkdir(`${stateDir()}/logs/${id}`, { recursive: true });
  try {
    await Deno.rename(from, to);
  } catch {
    await moveInto(from, to);
  }
  return to;
};

/** What a workspace teardown did with the things that outlive it. */
export interface Teardown {
  /** left in the operator's repo on purpose: a git branch, a snapshot ref */
  kept: string[];
  /** where the artifacts were moved, when there were any */
  artifacts?: string;
  /**
   * Set when the workspace directory was left on disk — its artifacts could
   * not be moved out of it, or it could not be deleted: why, and where it is.
   */
  workspaceLeft?: string;
}

/**
 * Best-effort: take the workspace out of the operator's repo, host-side, then
 * remove its directory — unless its artifacts could not be moved out first, in
 * which case the directory stays and `workspaceLeft` says so. `kept` is what
 * was deliberately left behind in the repo, in words for the operator — a git
 * branch with commits on it, a snapshot of work that was never committed. jj
 * has nothing to report: forgetting a workspace leaves its commits where they
 * were.
 */
export const teardownWorkspace = (task: TaskRecord): Effect.Effect<Teardown> =>
  Effect.gen(function* () {
    const kept: string[] = [];
    const multi = isMultiRepo(task);
    for (const c of checkouts(task)) {
      const workspace = c.workspace;
      if (!workspace) continue;
      if (c.vcs === "git") {
        const left = yield* Effect.promise(() =>
          forgetGitWorktree(c.path, workspace, c.dir, c.baseCommit).catch(() => [] as string[])
        );
        // a single repo's are said "in <repo>" by whoever reports them
        kept.push(...multi ? left.map((k) => `${k} in ${c.path}`) : left);
      } else {
        yield* exec(["jj", "-R", c.path, "workspace", "forget", workspace]).pipe(Effect.ignore);
      }
      c.workspace = undefined;
    }
    const ws = `${stateDir()}/ws/${task.id}`;
    const moved = yield* Effect.promise(() =>
      keepArtifacts(task.id).then(
        (artifacts) => ({ artifacts, error: undefined }),
        (e: unknown) => ({
          artifacts: undefined,
          error: e instanceof Error ? e.message : String(e),
        }),
      )
    );
    task.cwd = undefined;
    if (moved.error !== undefined) {
      return {
        kept,
        workspaceLeft: `artifacts could not be moved to ${stateDir()}/logs/${task.id}/artifacts ` +
          `(${moved.error}); left ${ws} in place so they are not lost`,
      };
    }
    const left = yield* Effect.promise(() => removeWorkspaceDir(task, ws));
    return { kept, artifacts: moved.artifacts, ...left ? { workspaceLeft: left } : {} };
  });

/**
 * Delete a task's workspace directory, including what the operator cannot.
 * Under rootless docker container root is the operator, but any other uid a
 * process inside switched to — a build tool's user, a cargo target written by
 * one — lands on the host as a subordinate id, and the operator has no write
 * on the directories those own. Inside a container, root does: it holds
 * CAP_DAC_OVERRIDE over everything the namespace maps. So the host-side remove
 * goes first, being the common case and needing no daemon, and what it could
 * not take goes from a throwaway container of the task's own image, which is
 * the one image certain to be here. The parent is mounted, not the directory,
 * so the directory itself goes too. Returns why it is still there, if it is.
 */
const removeWorkspaceDir = async (task: TaskRecord, ws: string): Promise<string | undefined> => {
  const first = await Deno.remove(ws, { recursive: true }).then(
    () => undefined,
    (e: unknown) => e,
  );
  if (first === undefined || first instanceof Deno.errors.NotFound) return undefined;
  const parent = ws.slice(0, ws.lastIndexOf("/"));
  const name = ws.slice(ws.lastIndexOf("/") + 1);
  const r = await new Deno.Command("docker", {
    args: [
      "run",
      "--rm",
      "--pull",
      "never",
      "--network",
      "none",
      "--user",
      "0:0",
      "--entrypoint",
      "rm",
      "-v",
      `${parent}:/af-ws`,
      imageOf(task),
      "-rf",
      `/af-ws/${name}`,
    ],
    stdout: "null",
    stderr: "piped",
  }).output().catch((e: unknown) => ({
    success: false,
    stderr: new TextEncoder().encode(String(e)),
  }));
  if (!await pathExists(ws)) return undefined;
  const why = first instanceof Error ? first.message : String(first);
  const err = r.success ? "" : `; removing it from a container failed too: ` +
    new TextDecoder().decode(r.stderr).trim().slice(-500);
  return `could not remove ${ws} (${why}${err}); it holds files a container wrote under ` +
    `another uid — delete it from a container, e.g. docker run --rm --user 0 --entrypoint rm ` +
    `-v ${parent}:/w ${imageOf(task)} -rf /w/${name}`;
};

/** Full teardown; never fails. */
export const teardownTask = (task: TaskRecord) =>
  Effect.gen(function* () {
    yield* teardownContainer(task);
    return yield* teardownWorkspace(task);
  });

// ---------------------------------------------------------------------------
// Workspace snapshots

/**
 * Commit id of the workspace as it stands right now, for rerun
 * --reset-workspace — and, either way, what puts the agent's work where the
 * operator can read it from their own repo. Under jj that is a side effect of
 * asking: any jj command snapshots the working copy into the shared store.
 * Git has no such commit, so this writes one; see `GIT_SNAPSHOT`.
 */
const snapshotOne = (task: TaskRecord, c: Checkout): Effect.Effect<string | undefined, never> =>
  Effect.gen(function* () {
    if (!task.container || !task.cwd) return undefined;
    const git = c.vcs === "git";
    if (git && !c.workspace) return undefined;
    // deno-fmt-ignore
    const r = yield* dockerExec(task.container, c.dir, git
      ? ["sh", "-c", GIT_SNAPSHOT, "sh", snapshotRef(c.workspace!)]
      : ["jj", "log", "--no-graph", "-r", "@", "-T", "commit_id"],
    ).pipe(Effect.catchAll(() => Effect.succeed({ code: -1, output: "" })));
    // the last line: stderr shares the stream, and git is free with warnings
    const id = r.output.trim().split("\n").at(-1)?.trim() ?? "";
    return r.code === 0 && /^[0-9a-f]{8,}$/.test(id) ? id : undefined;
  });

/** where a run's snapshot is kept: `commit` for a single repo, `commits` per name for several */
export type Snapshot = Pick<NodeRun, "commit" | "commits">;

/**
 * The snapshot of every repo the task has, shaped the way a run records it.
 * A repo that could not be read is left out rather than failing the lot: a
 * rerun restores what it has and says which ones it had.
 */
export const snapshotCommit = (task: TaskRecord): Effect.Effect<Snapshot, never> =>
  Effect.gen(function* () {
    const list = checkouts(task);
    if (!isMultiRepo(task)) {
      const commit = list.length ? yield* snapshotOne(task, list[0]) : undefined;
      return commit ? { commit } : {};
    }
    const commits: Record<string, string> = {};
    for (const c of list) {
      const id = yield* snapshotOne(task, c);
      if (id) commits[c.name] = id;
    }
    return Object.keys(commits).length ? { commits } : {};
  });

/**
 * Restore the workspace's files from an earlier snapshot. This reverts tracked
 * file contents in this workspace only — it does not move bookmarks or
 * branches, touch other workspaces, rewrite history, or undo anything the
 * agent did outside the workspace (pushes, PRs, network calls). Callers must
 * say so out loud.
 */
export const restoreWorkspace = (task: TaskRecord, snapshot: Snapshot) =>
  Effect.gen(function* () {
    if (!task.container || !task.cwd) {
      return yield* new WorkflowError({ message: "task has no container to restore in" });
    }
    const list = checkouts(task);
    const targets: [Checkout, string][] = isMultiRepo(task)
      ? list.flatMap((c) => snapshot.commits?.[c.name] ? [[c, snapshot.commits[c.name]]] : [])
      : list.length && snapshot.commit
      ? [[list[0], snapshot.commit]]
      : [];
    const restored: string[] = [];
    for (const [c, commit] of targets) {
      const r = yield* dockerExec(
        task.container,
        c.dir,
        c.vcs === "git"
          ? ["sh", "-c", GIT_RESTORE, "sh", commit]
          : ["jj", "restore", "--from", commit],
      );
      if (r.code !== 0) {
        const where = isMultiRepo(task) ? ` ${c.name}` : "";
        return yield* new WorkflowError({
          message: `restoring the workspace${where} to ${commit} failed (the snapshot may have ` +
            `been garbage collected)${
              restored.length ? `, after ${restored.join(", ")} had already been restored` : ""
            }: ${r.output.slice(-500)}`,
        });
      }
      restored.push(
        isMultiRepo(task) ? `${c.name} to ${commit.slice(0, 12)}` : commit.slice(0, 12),
      );
    }
    return restored;
  });

// ---------------------------------------------------------------------------
// Workflow graph runner

/**
 * Why a node may not start yet, from a caller that knows about money and slots
 * and a graph that does not. Returning a reason parks the task in front of the
 * node rather than failing it: the work is fine, the moment is wrong.
 */
export interface Admission {
  reason: "budget" | "slot" | "disk";
  /** when to try again; absent means only an external change will free it */
  until?: string;
  /** what the operator should read on the board */
  message: string;
}

export interface EngineCallbacks {
  emitNode: (run: NodeRun) => void;
  emitLog: (node: string, chunk: string) => void;
  /** consulted before every node; a reason parks the task instead of running it */
  admit: (node: WorkflowNode) => Admission | undefined;
  /**
   * Expose a running node's abort controller for interject({urgent}) and the
   * watchdog. Branches of a fork run at once, so this is per node; the returned
   * function withdraws it when the turn ends.
   */
  onNodeStart: (node: string, abort: AbortController) => () => void;
  /**
   * Put an event on the task's stream. Reaches the store through the caller
   * rather than directly: the store imports `stateDir` from here, and an
   * import back the other way would close the cycle.
   */
  publish: (event: Omit<TaskEventRecord, "seq" | "at">) => void;
  /** the task's event stream after `since`; which of it a turn is shown is decided here */
  events: (since: number) => TaskEventRecord[];
  /**
   * A spool line that asked for something other than publishing here: spawning
   * a task, reaching another one. The engine does not know what is allowed —
   * that policy belongs to whoever owns the board — so it hands the line over
   * and reports back whatever comes of it.
   */
  request: (op: string, line: Record<string, unknown>) => string;
}

/**
 * `{{node}}` injects a node's readable output; `{{node.field}}` reaches into
 * the validated object of a schema-contract node, so a prompt can ask for the
 * blocking problems without also dragging in the whole review. `{{meta.key}}`
 * reads the task's metadata the same way, and `{{#meta.pr}}…{{/meta.pr}}`
 * keeps a section only once someone has recorded a value.
 */
const template = (
  text: string,
  vars: Record<string, string>,
  data: Record<string, unknown>,
) => {
  const lookup = (key: string): string => {
    if (!key.includes(".")) return vars[key] ?? "";
    const [head, ...path] = key.split(".");
    const resolved = resolvePath(data[head], path);
    return resolved === undefined ? "" : renderData(resolved);
  };
  // `{{#key}}…{{/key}}` keeps its body only when the key has something to say.
  // A node that has not run yet resolves to nothing, and without this its
  // heading still arrives, so the first rework loop asks the implementer to
  // read a review section that is blank. An empty list is not the same case —
  // it renders "(none)", which is an answer, and stays.
  return text
    .replaceAll(
      /\{\{#([\w.]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g,
      (_, key: string, body: string) => lookup(key).trim() ? body : "",
    )
    .replaceAll(/\{\{([\w.]+)\}\}/g, (_, key: string) => lookup(key));
};

/**
 * The output contract the agent is held to, appended to its prompt. Generated
 * from the same schema the validator uses — a hand-written format instruction
 * in the prompt template drifts from the checker, which is how the previous
 * last-line convention went wrong.
 */
const contractBlock = (contract: OutcomeContract, brief = false): string => {
  if (contract.kind !== "schema") return "";
  // A revisit has the type in its own history, and every reply it has already
  // made in this thread is an example of satisfying it. Restating it in full
  // was the largest fixed cost of a watch loop's turn after the brief itself.
  if (brief) {
    return `

[output contract] Unchanged: one JSON object of the same type, every field,
nothing outside it.`;
  }
  return `

[output contract]
Your final message is read as data, not prose: one JSON object matching this
TypeScript type. Anything outside the object is discarded, so the reasoning
belongs in the fields.

${toTypeScript(contract.schema)}

If it does not parse or does not match, you will be asked for it again, and
that correction replaces this whole reply — so send every field, not only the
ones that were wrong.`;
};

const IDEMPOTENCE_CLAUSE = `

[idempotence] This node runs more than once — rework loops revisit it and the
operator can rerun it — and it touches state outside the workspace, which
nothing here can revert. Assume an earlier run may already have created what
you are about to create, and look before you create it.`;

/**
 * Context window for the model a run actually used, since the percentage was
 * being computed against a hardcoded 200k and read over 100% for every model
 * with a bigger window. 1M is the window on opus/sonnet from 4.6 onward and on
 * the whole 5 series; 200k covers haiku, the 4.0–4.5 opus/sonnet models, and
 * the 3.x line.
 *
 * An unrecognised model returns undefined, and the percentage is then omitted
 * rather than guessed — a number that is quietly wrong is worse than no number
 * on a figure the operator uses to decide whether a task is about to run out
 * of room.
 */
export const contextWindow = (model?: string): number | undefined => {
  if (!model) return undefined;
  // bedrock/vertex prefixes, and the [1m] suffix claude appends when a model
  // is running under the long-context beta
  const id = model.replace(/^(?:us|eu|apac)\.|^anthropic\./, "");
  if (/\[1m\]$/.test(id)) return 1_000_000;
  if (/^claude-haiku/.test(id) || /^claude-3/.test(id)) return 200_000;
  if (/^claude-(?:opus|sonnet)-4-[0-5]\b/.test(id)) return 200_000;
  if (/^claude-(?:opus|sonnet|fable|mythos)-/.test(id)) return 1_000_000;
  return undefined;
};

/**
 * What claude calls the tool that starts a subagent. "Agent" is the current
 * name and "Task" the older one; both are matched exactly, because the tools
 * actually sitting next to it in these transcripts are TaskCreate, TaskUpdate,
 * TaskOutput and TaskStop — a prefix or substring test counts a todo list as a
 * fan-out, which is precisely backwards for a number meant to explain cost.
 */
const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);

/**
 * Agent nodes emit stream-json (one event per line). The node's public output
 * is the final `result` event's text; the raw stream is kept on disk for the
 * dashboard's full-transcript mode.
 */
type CodexUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };

const ZERO_USAGE: CodexUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * Codex's `turn.completed` carries the usage of the whole THREAD, not of the
 * turn — measured across three turns of one conversation: output 5 → 10 → 15,
 * input 16477 → 32980 → 49500. So every figure here is a difference rather than
 * a sum, and summing the events (the obvious reading, and the one the claude
 * side does) would bill a run for every run before it on the same thread.
 *
 * `baseline` is where that thread stood when this run started. It is zero for a
 * cold-session node, which opens a thread per visit, and the previous run's
 * total for a node on a persistent session. Retries inside one run resume the
 * same thread, so within a transcript the last event is the total and the
 * earlier ones are its history.
 *
 * No cost at all: codex runs on a subscription, so there is no per-token price.
 * `costUsd` stays absent rather than zero — the dashboard sums it across a task,
 * and a zero reads as a task that spent nothing rather than one whose spend is
 * not money.
 */
const extractCodexLlm = (
  raw: string,
  model?: string,
  baseline: CodexUsage = ZERO_USAGE,
): (LlmStats & { cumulative: CodexUsage }) | undefined => {
  const seen: CodexUsage[] = [];
  let subagents = 0;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line);
      if (
        ev.type === "item.completed" && ev.item?.type === "collab_tool_call" &&
        ev.item.tool === "spawn_agent"
      ) subagents++;
      if (ev.type !== "turn.completed") continue;
      const u = ev.usage ?? {};
      seen.push({
        input: u.input_tokens ?? 0,
        output: u.output_tokens ?? 0,
        cacheRead: u.cached_input_tokens ?? 0,
        cacheWrite: u.cache_write_input_tokens ?? 0,
      });
    } catch {
      // truncated line at the start of the capped tail
    }
  }
  const last = seen.at(-1);
  if (!last) return undefined;

  /**
   * The final turn's own tokens, differenced out of the running totals because
   * no event states them: turn 3 above sent 49500 - 32980 = 16520, not the
   * 49500 it reported.
   *
   * Read as an upper bound on context, not context. One `codex exec` turn is
   * several model round-trips when the agent uses tools, and each re-sends the
   * conversation — so a turn that edited files reports their sum, well above
   * the conversation's actual size (measured: 46742 for a turn whose context
   * was nearer 16k). The last round-trip's own input is the true figure and the
   * stream does not carry it. Harmless in the dashboard, which shows no
   * percentage for codex because `contextWindow` knows no gpt models, and would
   * stop being harmless the day it did.
   */
  const prev = seen.at(-2) ?? baseline;
  const ctx = last.input - prev.input + (last.output - prev.output);
  const window = contextWindow(model);
  return {
    model,
    inputTokens: last.input - baseline.input,
    outputTokens: last.output - baseline.output,
    cacheRead: last.cacheRead - baseline.cacheRead,
    cacheWrite: last.cacheWrite - baseline.cacheWrite,
    turns: seen.length,
    subagents: subagents || undefined,
    contextTokens: ctx > 0 ? ctx : undefined,
    contextWindow: window,
    contextPct: ctx > 0 && window ? Math.round((ctx / window) * 100) : undefined,
    cumulative: last,
  };
};

/** what an agent wrote about a turn outside its stream, read once the turn is over */
interface TurnRecords {
  copilot?: { shutdowns: CopilotShutdown[]; window?: number };
  codex?: CodexRecord;
}

/**
 * Per-run telemetry, and the new watermark to carry on the session —
 * see `extractCodexLlm` and `SessionState.spend` for why one cannot be had
 * without the other.
 */
const extractLlm = (
  node: WorkflowNode,
  raw: string,
  model: string | undefined,
  session: SessionState | undefined,
  { copilot, codex }: TurnRecords,
): LlmStats | undefined => {
  if (node.exec === "copilot") {
    return extractCopilotLlm(raw, copilot?.shutdowns ?? [], copilot?.window);
  }
  if (node.exec !== "codex") {
    const stats = extractClaudeLlm(raw, session?.spend);
    if (!stats) return undefined;
    const { cumulative, ...llm } = stats;
    if (session && cumulative) session.spend = cumulative;
    return llm;
  }
  const stats = extractCodexLlm(raw, model, session?.usage);
  // a turn cut short has no totals, but its record still says how far it got
  if (!stats && codex?.contextTokens === undefined) return undefined;
  const { cumulative, ...llm } = stats ?? { cumulative: undefined, model };
  if (session && cumulative) session.usage = cumulative;
  const { contextTokens, contextWindow: window } = codex ?? {};
  return {
    ...llm,
    model: codex?.model ?? llm.model,
    cacheTtlMs: codexCacheTtl(codex?.model ?? llm.model),
    ...(contextTokens === undefined ? {} : {
      contextTokens,
      contextWindow: window,
      contextPct: window ? Math.round((contextTokens / window) * 100) : undefined,
    }),
  };
};

/**
 * The usage record copilot writes to its session state when an invocation
 * ends. Its stdout stream carries output tokens and nothing else, so this file
 * is the only place input, cache and cost are said at all.
 */
export interface CopilotShutdown {
  at: string;
  model?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** billed AI credits, in billionths; one credit is a cent */
  nanoAiu: number;
  apiMs: number;
  /** the conversation's size when the invocation ended */
  contextTokens?: number;
}

/**
 * Copilot makes its session state 0700 as the container's root, so a daemon
 * running as anyone else is refused it on the host side of the mount, and
 * asks the container instead. Empty when that fails too: a run without usage
 * is better than a run that failed over its bookkeeping.
 */
const readInContainer = async (
  task: TaskRecord,
  path: string,
  /** `path` is a directory, and this the name of the file somewhere under it */
  name?: string,
): Promise<string> => {
  if (!task.container) return "";
  try {
    const out = await new Deno.Command("docker", {
      args: [
        "exec",
        task.container,
        ...(name ? ["find", path, "-name", name, "-exec", "cat", "{}", "+"] : ["cat", path]),
      ],
      stdout: "piped",
      stderr: "null",
    }).output();
    return out.success ? new TextDecoder().decode(out.stdout) : "";
  } catch {
    return "";
  }
};

/**
 * How long codex's prompt cache lasts, which it never says. OpenAI keeps a
 * prompt for at least 30 minutes from GPT-5.6 on, and gives no such floor for
 * older models, so those are never compacted for idling. The floor is for API
 * keys; what a ChatGPT login gets is not documented, and a cache that lives
 * longer than this only makes the compaction earlier than it had to be.
 */
export const codexCacheTtl = (model?: string): number | undefined => {
  const [, major, minor] = model?.match(/^gpt-(\d+)(?:\.(\d+))?/) ?? [];
  return +major > 5 || (+major === 5 && +(minor ?? 0) >= 6) ? 30 * 60_000 : undefined;
};

/** what codex's own record of a thread says that its `--json` stream does not */
export interface CodexRecord {
  /** the model that answered, which a server may pick over the one asked for */
  model?: string;
  /** the conversation's size after the last request */
  contextTokens?: number;
  /** codex's own figure, already less the room it keeps for the reply */
  contextWindow?: number;
  /** epoch ms; when the exhausted usage windows are all open again */
  resetsAt?: number;
}

/**
 * Read a thread's rollout file off the workspace mount after a turn. The
 * stream carries running totals only, so context had to be guessed from them;
 * the rollout has each request's own usage, the window codex compacts
 * against, and the account's usage windows with their reset times.
 */
export const readCodexRecord = async (
  task: TaskRecord,
  threadId: string | undefined,
): Promise<CodexRecord> => {
  if (!threadId || !/^[\w-]+$/.test(threadId)) return {};
  const find = async (dir: string): Promise<string | undefined> => {
    // newest first: codex files rollouts by date, and a thread keeps its file
    const entries = [];
    for await (const e of Deno.readDir(dir)) entries.push(e);
    for (const e of entries.sort((a, b) => b.name.localeCompare(a.name))) {
      const path = `${dir}/${e.name}`;
      const hit = e.isDirectory
        ? await find(path)
        : e.name.endsWith(`-${threadId}.jsonl`)
        ? path
        : undefined;
      if (hit) return hit;
    }
  };
  const text = await find(`${stateDir()}/ws/${task.id}/codex/sessions`)
    .then((path) => path ? Deno.readTextFile(path) : "")
    .catch(() => readInContainer(task, `/ws/${task.id}/codex/sessions`, `*-${threadId}.jsonl`));
  return parseCodexRollout(text);
};

export const parseCodexRollout = (text: string): CodexRecord => {
  const out: CodexRecord = {};
  for (const line of text.split("\n")) {
    if (!line.includes('"token_count"') && !line.includes('"token_usage_record"')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === "token_usage_record") out.model = ev.payload?.model ?? out.model;
      if (ev.type !== "event_msg" || ev.payload?.type !== "token_count") continue;
      const { info, rate_limits: limits } = ev.payload;
      out.contextTokens = info?.last_token_usage?.total_tokens ?? out.contextTokens;
      out.contextWindow = info?.model_context_window ?? out.contextWindow;
      const spent = [limits?.primary, limits?.secondary]
        .filter((w) => w?.used_percent >= 100 && w.resets_at)
        .map((w) => w.resets_at * 1000);
      out.resetsAt = spent.length ? Math.max(...spent) : undefined;
    } catch {
      // a line still being written
    }
  }
  return out;
};

// deno-lint-ignore no-explicit-any
const copilotShutdown = (ev: any): CopilotShutdown => {
  const d = ev.data ?? {};
  // by kind when it says so, else by model, where input includes both caches
  const t = d.tokenDetails;
  const models = Object.values(d.modelMetrics ?? {}) as { usage?: Record<string, number> }[];
  const sum = (k: string) => models.reduce((n, m) => n + (m?.usage?.[k] ?? 0), 0);
  const cacheRead = t ? t.cache_read?.tokenCount ?? 0 : sum("cacheReadTokens");
  const cacheWrite = t ? t.cache_write?.tokenCount ?? 0 : sum("cacheWriteTokens");
  return {
    at: ev.timestamp,
    model: d.currentModel,
    input: t ? t.input?.tokenCount ?? 0 : Math.max(sum("inputTokens") - cacheRead - cacheWrite, 0),
    output: t ? t.output?.tokenCount ?? 0 : sum("outputTokens"),
    cacheRead,
    cacheWrite,
    nanoAiu: d.totalNanoAiu ?? 0,
    apiMs: d.totalApiDurationMs ?? 0,
    contextTokens: d.currentTokens,
  };
};

/** the use between two running totals; one that went down started counting afresh */
const stepFrom = (last: CopilotShutdown, now: CopilotShutdown): CopilotShutdown => {
  const step = (k: "input" | "output" | "cacheRead" | "cacheWrite" | "nanoAiu" | "apiMs") =>
    now[k] >= last[k] ? now[k] - last[k] : now[k];
  return {
    ...now,
    input: step("input"),
    output: step("output"),
    cacheRead: step("cacheRead"),
    cacheWrite: step("cacheWrite"),
    nanoAiu: step("nanoAiu"),
    apiMs: step("apiMs"),
  };
};

/**
 * What each invocation of this run used, from the `session.shutdown` records
 * copilot wrote, read off the workspace mount after the run ends.
 *
 * A record used to cover its own invocation (1.0.61: a resumed turn reported 51
 * output tokens after a first turn's 242). By 1.0.125 it is the session's
 * running total, and summing those billed every resumed turn for all the ones
 * before it. The newer ones carry `accountingSnapshot`, and count for the step
 * from the record before, whichever run wrote that.
 *
 * The session ids come from the stream's `result` events rather than only the
 * node's session: a node without a persistent session gets a fresh id per
 * invocation, and a correction on one may land on yet another.
 */
export const readCopilotUsage = async (
  task: TaskRecord,
  raw: string,
  sessionId: string | undefined,
  since: string,
): Promise<CopilotShutdown[]> => {
  const ids = new Set(sessionId ? [sessionId] : []);
  for (const line of raw.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === "result" && typeof ev.sessionId === "string") ids.add(ev.sessionId);
    } catch {
      // truncated line at the edge of the capped tail
    }
  }
  const out: CopilotShutdown[] = [];
  for (const id of ids) {
    if (!/^[\w-]+$/.test(id)) continue;
    const rel = `copilot/session-state/${id}/events.jsonl`;
    const text = await Deno.readTextFile(`${stateDir()}/ws/${task.id}/${rel}`)
      .catch(() => readInContainer(task, `/ws/${task.id}/${rel}`));
    let last: CopilotShutdown | undefined;
    for (const line of text.split("\n")) {
      if (!line.includes('"session.shutdown"')) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.type !== "session.shutdown") continue;
        const record = copilotShutdown(ev);
        const used = ev.data?.accountingSnapshot && last ? stepFrom(last, record) : record;
        last = record;
        if (ev.timestamp >= since) out.push(used);
      } catch {
        // a line still being written
      }
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
};

/**
 * Cost is real money here, unlike codex: copilot bills AI credits at a cent
 * each, priced per token, and the shutdown record states how many. So a
 * copilot node counts toward the budget cap like a claude one.
 *
 * The window is the prompt limit from the plan's model listing, not the
 * model's own: copilot caps the prompt below it (136k for a 200k haiku) and
 * compacts against the cap, so that is the room a thread actually has.
 * `contextWindow` would answer with the model's, the quietly wrong number it
 * exists to avoid, so without the listing there is no percentage.
 *
 * The cache lifetime is what copilot reports per model as the turn goes, and
 * feeds the cold-resume note the way claude's does.
 */
export const extractCopilotLlm = (
  raw: string,
  shutdowns: CopilotShutdown[],
  window?: number,
): LlmStats | undefined => {
  let model: string | undefined, turns = 0, outputFromStream = 0, subagents = 0;
  let cacheTtlMs: number | undefined;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === "assistant.turn_start" && !ev.agentId) turns++;
      else if (ev.type === "assistant.message") {
        if (!ev.agentId) model = ev.data?.model ?? model;
        outputFromStream += ev.data?.outputTokens ?? 0;
        for (const t of ev.data?.toolRequests ?? []) if (t?.name === "task") subagents++;
      } else if (ev.type === "session.usage_checkpoint") {
        const ttl = ev.data?.modelCacheState?.find((c: { modelId?: string }) =>
          c?.modelId === model
        )?.cacheTtlSeconds ?? ev.data?.modelCacheState?.[0]?.cacheTtlSeconds;
        if (typeof ttl === "number") cacheTtlMs = ttl * 1000;
      }
    } catch {
      // truncated line at the start of the capped tail
    }
  }
  if (!shutdowns.length && !turns) return undefined;
  const sum = (f: (s: CopilotShutdown) => number) => shutdowns.reduce((a, s) => a + f(s), 0);
  const last = shutdowns.at(-1);
  return {
    model: model ?? last?.model,
    inputTokens: sum((s) => s.input),
    // a run killed before copilot could write its record still says this much
    outputTokens: shutdowns.length ? sum((s) => s.output) : outputFromStream,
    cacheRead: sum((s) => s.cacheRead),
    cacheWrite: sum((s) => s.cacheWrite),
    costUsd: shutdowns.length ? sum((s) => s.nanoAiu) / 1e11 : undefined,
    apiMs: shutdowns.length ? sum((s) => s.apiMs) : undefined,
    turns,
    subagents: subagents || undefined,
    contextTokens: last?.contextTokens,
    contextWindow: window,
    contextPct: last?.contextTokens && window
      ? Math.round((last.contextTokens / window) * 100)
      : undefined,
    cacheTtlMs,
  };
};

/**
 * A run can span several claude invocations (contract corrections), each ending
 * in a `result` event. Tokens and turns are per invocation, so those are summed;
 * cost and API time are the session's running totals (see `SessionState.spend`),
 * so the last event is the run's figure and `baseline` is subtracted from it.
 * A total below the baseline means the CLI started counting afresh, and is
 * taken as it stands.
 */
export const extractClaudeLlm = (
  raw: string,
  baseline?: { costUsd: number; apiMs: number },
): (LlmStats & { cumulative?: { costUsd: number; apiMs: number } }) | undefined => {
  // deno-lint-ignore no-explicit-any
  let model: string | undefined, lastUsage: any;
  // what a compaction left, until the next message says what the thread holds now
  let compactedTo: number | undefined;
  let asked = false, idleCompactUsd: number | undefined;
  let sawResult = false;
  let cumulative: { costUsd: number; apiMs: number } | undefined;
  let subagents = 0;
  let cacheTtlMs: number | undefined;
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 };
  for (const line of raw.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === "system" && ev.subtype === "init") model ??= ev.model;
      else if (ev.type === "system" && ev.subtype === "compact_boundary") {
        compactedTo = ev.compact_metadata?.post_tokens;
        asked = ev.compact_metadata?.trigger === "manual";
      } else if (ev.type === "assistant") {
        // a subagent's messages stream here too, carrying the call that spawned
        // them; their usage is that subagent's context, not this thread's, and
        // letting the last of them stand would drive ctx% and idle compaction
        if (ev.message?.usage && !ev.parent_tool_use_id) {
          lastUsage = ev.message.usage;
          compactedTo = undefined;
          model ??= ev.message.model;
          // which lifetime the cache was written with: one hour on a claude
          // subscription, five minutes on an API key, and nothing else says so
          const cc = ev.message.usage.cache_creation;
          if (cc?.ephemeral_1h_input_tokens > 0) cacheTtlMs = 3_600_000;
          else if (cc?.ephemeral_5m_input_tokens > 0) cacheTtlMs ??= 300_000;
        }
        // Subagents are the one thing a turn can spend heavily on that leaves no
        // trace anywhere an operator looks: their cost lands in this turn's
        // total, their existence only in the transcript. Counting the calls here
        // is what lets `af show` say four agents ran inside that number instead
        // of presenting it as one agent's turn.
        for (const c of ev.message?.content ?? []) {
          if (c?.type === "tool_use" && SUBAGENT_TOOLS.has(c.name)) subagents++;
        }
      } else if (ev.type === "result") {
        sawResult = true;
        const u = ev.usage ?? {};
        total.input += u.input_tokens ?? 0;
        total.output += u.output_tokens ?? 0;
        total.cacheRead += u.cache_read_input_tokens ?? 0;
        total.cacheWrite += u.cache_creation_input_tokens ?? 0;
        total.turns += ev.num_turns ?? 0;
        // the engine's own `/compact` (see `claudeInput`), whose cost is the
        // step from the result before it
        if (asked && !ev.num_turns && cumulative) {
          idleCompactUsd = (idleCompactUsd ?? 0) +
            Math.max((ev.total_cost_usd ?? 0) - cumulative.costUsd, 0);
        }
        asked = false;
        cumulative = {
          costUsd: Math.max(ev.total_cost_usd ?? 0, cumulative?.costUsd ?? 0),
          apiMs: Math.max(ev.duration_api_ms ?? 0, cumulative?.apiMs ?? 0),
        };
      }
    } catch {
      // truncated line at the start of the capped tail
    }
  }
  if (!model && !sawResult) return undefined;
  const ctx = compactedTo ??
    (lastUsage
      ? (lastUsage.input_tokens ?? 0) + (lastUsage.cache_read_input_tokens ?? 0) +
        (lastUsage.cache_creation_input_tokens ?? 0) + (lastUsage.output_tokens ?? 0)
      : undefined);
  const window = contextWindow(model);
  const since = (now: number, base = 0) => now >= base ? now - base : now;
  return {
    model,
    // a turn killed before its `result` has no totals, which is not the same as zero
    ...(sawResult
      ? {
        inputTokens: total.input,
        outputTokens: total.output,
        cacheRead: total.cacheRead,
        cacheWrite: total.cacheWrite,
        turns: total.turns,
      }
      : {}),
    costUsd: cumulative && since(cumulative.costUsd, baseline?.costUsd),
    apiMs: cumulative && since(cumulative.apiMs, baseline?.apiMs),
    subagents: subagents || undefined,
    contextTokens: ctx,
    contextWindow: window,
    contextPct: ctx && window ? Math.round((ctx / window) * 100) : undefined,
    cacheTtlMs,
    ...(idleCompactUsd === undefined ? {} : { idleCompactUsd }),
    cumulative,
  };
};

/** how long past the reported reset to wait, so the turn does not land on its edge */
const USAGE_GRACE_MS = 2 * 60_000;
/** the events a refusal is read off: claude's, codex's, copilot's */
const REFUSAL_EVENTS = /"(result|rate_limit_event|turn\.failed|turn\.completed|session\.error)"/;
/** codex has no code for it on the stream, only the message it shows */
const CODEX_REFUSED = /usage limit|quota exceeded|status:? 429/i;
/** when a refusal names no reset time */
const USAGE_FALLBACK_MS = 30 * 60_000;

/**
 * When the account's usage limit refused this turn, and when it lifts.
 *
 * A refused turn is not a failed one: the work is fine, the moment is wrong,
 * which is what a budget park already means. Treated as a failure it ended the
 * graph and `af resume` refused, so every overnight limit was a manual restart.
 *
 * Claude says so twice: the closing `result` is an error with HTTP 429, and the
 * `rate_limit_event`s before it carry the window's reset as epoch seconds. Only
 * the result decides, because a turn that finished keeps its result even when a
 * subagent was the one refused.
 *
 * Codex fails the turn with a message whose reset time is local and has no
 * date, and copilot sends an error with none at all, so theirs is passed in:
 * from the rollout's usage windows, and from the plan's monthly reset.
 */
export const usageRefusal = (
  ledger: string,
  now = Date.now(),
  /** epoch ms; the reset the agent states somewhere other than its stream */
  reset?: number,
): { until: string; message: string } | undefined => {
  let refused: string | undefined, resetsAt = reset && reset / 1000;
  for (const line of ledger.split("\n")) {
    if (!REFUSAL_EVENTS.test(line)) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === "turn.failed") {
        const message = String(ev.error?.message ?? "");
        refused = CODEX_REFUSED.test(message) ? message : undefined;
        continue;
      }
      if (ev.type === "turn.completed") refused = undefined;
      if (ev.type === "session.error" && !ev.agentId) {
        const { errorType, message } = ev.data ?? {};
        refused = errorType === "quota" || errorType === "rate_limit"
          ? message || "usage limit reached"
          : undefined;
        continue;
      }
      // copilot's result says only whether the run failed, which its error did
      if (ev.type === "result" && typeof ev.exitCode === "number") {
        if (ev.exitCode === 0) refused = undefined;
        continue;
      }
      if (ev.type === "rate_limit_event" && ev.rate_limit_info?.status === "rejected") {
        resetsAt = ev.rate_limit_info.resetsAt ?? resetsAt;
      } else if (ev.type === "result") {
        refused = ev.is_error && ev.api_error_status === 429
          ? (typeof ev.result === "string" && ev.result) || "usage limit reached"
          : undefined;
      }
    } catch {
      // a line cut at the ledger's front
    }
  }
  if (refused === undefined) return undefined;
  const at = resetsAt ? resetsAt * 1000 + USAGE_GRACE_MS : now + USAGE_FALLBACK_MS;
  return { until: new Date(Math.max(at, now + 60_000)).toISOString(), message: refused };
};

/**
 * The node's public output: what the agent actually said, with the event stream
 * around it stripped. Everything routes on this — outcome contracts, template
 * variables, what the next node is told — so getting it wrong does not look
 * like a parsing bug, it looks like every downstream node losing its mind.
 *
 * Codex is read from the file it was told to write rather than from its stream,
 * and the asymmetry is deliberate: claude has no equivalent flag, and a stream
 * has to be parsed with care (see `replyOf`). A file whose path we chose
 * cannot reorder its keys or outgrow a cap.
 */
export const summarize = (
  node: WorkflowNode,
  r: Pick<ExecResult, "output" | "reply">,
  lastMessage?: string,
): string | undefined => {
  if (node.exec === "shell") return r.output;
  // the stream is still codex's fallback: a turn killed before it wrote the
  // file has its reply nowhere else
  if (node.exec === "codex" && lastMessage?.trim()) return lastMessage;
  // Undefined rather than the raw stream when there is no reply. Passing the
  // stream off as the reply is the failure this exists to prevent, and it does
  // not fail: the next node reads a transcript as if it were a plan.
  return r.reply;
};

/** what a node's output says when its agent never replied */
const noReply = (node: WorkflowNode, task: TaskRecord, visit: number) =>
  `[agentflow] ${node.exec} ended without a final reply on its stream, so this node has ` +
  `no output. Its transcript: af log ${task.id} ${node.id} ${visit} --index`;

/**
 * Apply a pattern contract to a node's text output.
 *
 * `miss` carries why nothing matched, because the caller routes on the fallback
 * either way and a fallback that happens to be right on the quiet path hides a
 * contract that has never matched at all. A sweep printing its diagnostics
 * after its `ROUTE:` line read as "idle" for 1286 laps — correct every time
 * until the one lap that found work, which it also called idle.
 */
const patternLabel = (
  c: Extract<OutcomeContract, { kind: "pattern" }>,
  text: string,
): { label?: string; miss?: string } => {
  const lines = text.trim().split("\n").map((l) => l.trim()).filter(Boolean);
  const haystack = c.lastLineOnly === false ? lines : [lines.at(-1) ?? ""];
  const re = new RegExp(c.pattern, "i");
  let unmapped: string | undefined;
  for (const line of haystack) {
    const cap = line.match(re)?.[1];
    if (cap === undefined) continue;
    const label = c.map[cap] ?? c.map[cap.toUpperCase()] ?? c.map[cap.toLowerCase()];
    if (label) return { label };
    unmapped ??= cap;
  }
  if (unmapped !== undefined) {
    return { miss: `captured "${unmapped}", which the contract's map does not name` };
  }
  // the authoring mistake this exists for: the line is there, just not the one
  // a last-line contract looks at
  if (haystack.length === 1 && lines.some((l) => re.test(l))) {
    return {
      miss: `the last line (${JSON.stringify(lines.at(-1))}) does not match, ` +
        `but an earlier line does — a pattern contract reads only the last line ` +
        `unless it sets lastLineOnly: false`,
    };
  }
  return { miss: `no line matched ${c.pattern}` };
};

interface SchemaResult {
  data?: unknown;
  label?: string;
  errors: string[];
}

/** parse + validate a reply against a schema contract, keeping the reasons */
const checkSchema = (
  c: Extract<OutcomeContract, { kind: "schema" }>,
  text: string,
): SchemaResult => {
  const { value, error } = extractJson(text);
  if (error) return { errors: [error] };
  const errors = validate(c.schema, value);
  if (errors.length) return { errors };

  const raw = resolvePath(value, c.label.split("."));
  if (typeof raw !== "string") {
    return { errors: [`${c.label}: must be a string naming the outcome, got ${typeof raw}`] };
  }
  const label = c.map?.[raw] ?? raw;
  return { data: value, label, errors: [] };
};

/**
 * The thread this run's turns landed on, so a corrective retry continues it
 * rather than asking a stranger to fix a reply it never made.
 *
 * For codex this is also how the thread is learned at all: it names its own,
 * and a node whose session key outlives the run has nothing else to store.
 */
const extractSessionId = (node: WorkflowNode, raw: string): string | undefined => {
  for (const line of raw.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line);
      if (node.exec === "codex") {
        // `thread_id` is what codex 0.146 emits; `id` is what the published jq
        // one-liner reads, and covering both costs a line. Getting this wrong
        // does not fail — every codex node just silently opens a cold thread on
        // every visit, and a rework loop stops being a conversation.
        if (ev.type === "thread.started") return ev.thread_id ?? ev.id;
      } else if (node.exec === "copilot") {
        // said only at the end, on the result event
        if (ev.type === "result" && ev.sessionId) return ev.sessionId;
      } else if (ev.type === "system" && ev.subtype === "init" && ev.session_id) {
        return ev.session_id;
      }
    } catch {
      // truncated line
    }
  }
  return undefined;
};

// deno-fmt-ignore
const CLAUDE_BASE = [
  "claude", "-p", "--dangerously-skip-permissions",
  "--output-format", "stream-json", "--verbose",
];

/**
 * Appended to the system prompt of every claude turn the engine starts, rather
 * than to the prompt templates. A node's template is about that node's job, and
 * something that applies to all of them drifts the moment one is edited.
 *
 * It names the skill instead of restating it, and that is load-bearing rather
 * than tidy. Skills reach an agent as a listing of names with one-line
 * descriptions, and when there are enough of them the descriptions are dropped
 * — measured in these containers, `human-writing` arrived as a bare name with
 * no description in every sample taken, so nothing ever told the agent what it
 * was for and it was loaded exactly once across forty tasks. An instruction to
 * use it by name survives a listing that has lost its description.
 */
const HOUSE_STYLE = `Some of what you write here leaves this system and is read by people who were
never in it: a commit message, a pull request title or body, a review comment,
anything posted to an issue or a PR. That writing is judged as writing, by
readers who never saw the task, the diff, or this conversation. Load the
\`human-writing\` skill before you write any of it.`;

/**
 * The longest a claude command may ask to run. Claude's own maximum is ten
 * minutes, background commands included, so longer builds were killed near
 * their end and started over. A day is not a budget for a build, only an end
 * for a command that hangs. Outliving the prompt cache costs one uncached
 * read, which is cheaper than any build. A task's own env can set another.
 */
const claudeBashMaxMs = (task: TaskRecord) => requestEnv(task).BASH_MAX_TIMEOUT_MS ?? "86400000";

/**
 * The longest codex's agent may block on a command that is still running; five
 * minutes unless told, and every return costs a request that re-reads the
 * thread. Under the prompt cache's life, so that the request after it is cheap.
 */
const CODEX_WAIT_MS = 1_500_000;

/**
 * How long copilot stays up for commands still running when its agent stops,
 * after which it kills them. Ten minutes unless told; a day for the same
 * reason as claude's.
 */
const copilotWaitSeconds = (task: TaskRecord) =>
  requestEnv(task).COPILOT_TASK_WAIT_TIMEOUT_SECONDS ?? "86400";

/**
 * Rides on every agent turn for the same reason as TOOLING below: it describes
 * the harness, which is there whether or not the host's agent config was
 * mounted.
 *
 * It states the mechanism rather than a rule because the rule failed, in both
 * directions. A codex reviewer built its own persistence out of a goal; goals
 * live in CODEX_HOME, so every later `exec resume` woke the goal engine, which
 * re-fired the turn 17ms after the model had said "no action taken" — 938 laps
 * of `gh pr view` in under three hours, the operator's weekly quota and credit
 * balance both gone. Then a claude node, carrying an earlier version of this
 * text, put its test suite on a Monitor and replied "ok — rerunning in the
 * background". The suite died at teardown, review approved work whose
 * verification never ran, and the kill left a half-installed venv.
 *
 * Claude's half has changed since: `claude -p` now stays up for what its own
 * tools started, and hands the model another message when it ends. Measured in
 * the task image on 2.1.354 for a background Bash command, a Monitor and a
 * background subagent; a `nohup … &` is still left behind. The engine keeps
 * the last reply, so the message after the job is the node's output.
 *
 * Copilot 1.0.125 does the same for attached shells. Codex 0.179 does not: `codex
 * exec` kills what is running when the model stops, so its agent has to wait
 * inside the turn, which it can do for as long as it likes.
 */
const scheduling = (task: TaskRecord, exec: AgentExec) =>
  `You are one turn of a workflow the engine drives, and the turn is a one-shot
process: ${JOBS[exec](task)} Waiting on the
world is the graph's job: end your turn and say what you are waiting for.`;

const claudeJobs = (task: TaskRecord) =>
  `your last message is the node's entire result. A build or test suite
may take as long as it takes, and a turn of an hour or more is normal, but a
command is killed at its \`timeout\`, which is minutes unless you pass one: give
long commands one well past what they need, up to ${claudeBashMaxMs(task)} ms.
Run them in the foreground, or with \`run_in_background\` when there is other
work to do meanwhile; the process stays up until they end, and you get the
outcome. A message you send before then is not the result, and the one after it
replaces it, so write that one in full, from what the job reported. Only jobs
your own tools track are waited for: one detached in the shell (\`nohup\`,
\`setsid\`, a trailing \`&\`) is orphaned when the turn ends, and nobody reads its outcome.`;

const copilotJobs = () =>
  `your last message is the node's entire result. A build or test suite
may take as long as it takes, and a turn of an hour or more is normal. No
command is killed for being slow: one that outlasts its \`initial_wait\` carries
on in the background, as does one started with \`mode: "async"\`, and you are
told when it ends. With nothing else to do meanwhile, end your turn; the
process stays up until the command finishes and hands you the outcome. A
message you send before then is not the result, and the one after it replaces
it, so write that one in full, from what the command reported. Only commands
attached to you are waited for: one started with \`detach\`, \`nohup\` or a
trailing \`&\` is left behind, and nobody reads its outcome.`;

const codexJobs = () =>
  `your final message is the node's entire result, and sending it kills
every command and subagent still running. Nothing brings you back afterwards,
whatever a goal or a background terminal promises. So before you reply, wait for what you
started. No command is killed for being slow: a call returns while a long one
is still running, and you wait on it again until it exits, for up to
${CODEX_WAIT_MS} ms a call (\`yield_time_ms\`, on every call around the wait too). Wait in long calls rather than many short
ones, since each one costs a request. A 40-minute build is a normal turn, and
so is one of several hours. A job detached in the shell (\`nohup\`, \`setsid\`, a
trailing \`&\`) is one you cannot wait on.`;

const JOBS: Record<AgentExec, (task: TaskRecord) => string> = {
  claude: claudeJobs,
  codex: codexJobs,
  copilot: copilotJobs,
};

/**
 * Rides on every agent turn, mounted host config or not: it describes the
 * container, not the host's skills, so a task that opted out of that mount
 * still needs it.
 *
 * The image carries a deliberately small profile, and an agent that reaches for
 * a tool and does not find it reads that as a broken container rather than as
 * one command of work — measured here while fixing a node script, which was
 * written around missing `sed` and `awk` that `nix shell` would have supplied
 * outright. Naming the flake-ref form is the load-bearing part: it is not
 * guessable from `nix --help`, and without it the fallback is `apt-get`, which
 * this image has never had.
 *
 * The artifacts paragraph is the other thing about this container an agent
 * cannot infer: who is on the far side of its work, and that they will not be
 * reading the transcript. Without it a verifier reports "confirmed working" in
 * a reply nobody sees, and the screenshot that would have settled it lands in
 * the checkout — where it is the diff under review — or in /tmp, which the
 * teardown takes. The path is literal rather than only an env var because
 * the agent writes it into refs and messages as well as into commands.
 *
 * The nix half is a claim about the bundled image, so it goes only with that
 * image. What an operator's own image carries is theirs to say, in the task or
 * the rubric; telling an agent in a debian container to reach for `nix shell`
 * is the opposite of the help this was written to be.
 */
const tooling = (task: TaskRecord) =>
  (task.request.image
    ? ""
    : `This container is a nix image with the flakes CLI and a network, so a tool that is
not on PATH is one command away rather than a dead end: \`nix shell nixpkgs#<pkg>
-c <cmd>\` to use it once, \`nix profile add nixpkgs#<pkg>\` to keep it for the rest
of the task. The profile is small on purpose.

`) +
  `The operator reviews this work from a dashboard, not from your transcript. What
would let them see it done rather than take your word for it — a screenshot of
the feature working, the output of the run that proves it, the log of the one
that failed — goes in /ws/${task.id}/artifacts (also $AF_ARTIFACTS). That
directory is listed on the task's page, images shown inline, and is kept after
the workspace and everything else on this mount are gone.`;

/**
 * The environment every agent turn on a thread runs with. Shared with idle
 * compaction on purpose: the emit tool's descriptions are built from these, and
 * a compaction whose tools differ by one line misses the very cache it exists
 * to read.
 *
 * The emit tool is a child of claude, so it inherits these: where to
 * spool, and which node it is publishing as. Shell nodes get them too —
 * the spool is a JSONL file and every field is re-derived host-side, so a
 * `>> $AF_OUTBOX` from a shell node is the same publish an agent makes,
 * and a poll node that noticed something is exactly the case for it.
 */
const turnEnv = (
  task: TaskRecord,
  node: Pick<WorkflowNode, "id" | "exec">,
  agent: AgentDefaults,
): Record<string, string> => {
  const childWorkflows = Object.keys(task.request.childWorkflows ?? {});
  return {
    AF_OUTBOX: `/ws/${task.id}/outbox.jsonl`,
    AF_NODE: node.id,
    // the nodes this one shares a conversation with, so the emit tool can say
    // that a note to one of them is a note to itself
    ...(threadOf(task.workflow, node.id).length > 1
      ? { AF_THREAD: JSON.stringify(threadOf(task.workflow, node.id)) }
      : {}),
    AF_REFS: `/ws/${task.id}/refs`,
    AF_ARTIFACTS: `/ws/${task.id}/artifacts`,
    AF_TASK: task.id,
    // what the workspace was cut from: `git diff $AF_BASE` is the task's
    // change, and a shell gate that wants the files it touched has no
    // other way to ask
    // — per repo as $AF_BASE_<NAME> when there are several, plus the script
    // that prints all of their changes at once
    ...Object.fromEntries(
      checkouts(task).flatMap((c) => c.baseCommit ? [[c.baseVar, c.baseCommit]] : []),
    ),
    ...(isMultiRepo(task) ? { AF_DIFF: `/ws/${task.id}/af-diff` } : {}),
    // named in the emit tool's own description, so an agent is told which
    // other task it may reach rather than finding out by being refused
    ...(task.request.parent ? { AF_PARENT: task.request.parent } : {}),
    // Same reason: the spawn tool offers these alongside the bundled names
    // rather than leaving an agent to guess one. Names only, and the host
    // re-checks every one against this task's own declarations when the
    // spool is drained — this is here to be read, not believed.
    ...(childWorkflows.length ? { AF_CHILD_WORKFLOWS: JSON.stringify(childWorkflows) } : {}),
    // and the repos a child may be given, by the names this task's agents
    // see them under; the host resolves each one against this task again
    ...(checkouts(task).length
      ? { AF_REPOS: JSON.stringify(checkouts(task).map((c) => c.name)) }
      : {}),
    // codex takes effort as a config override on the command line; claude
    // reads it from here, and it is per node rather than per container so a
    // graph can think hard about its review and not about its formatting
    ...(node.exec === "claude" && agent.effort ? { CLAUDE_CODE_EFFORT_LEVEL: agent.effort } : {}),
    ...(node.exec === "claude" ? claudeCompactEnv(agent) : {}),
    ...(node.exec === "claude" ? { BASH_MAX_TIMEOUT_MS: claudeBashMaxMs(task) } : {}),
    ...(node.exec === "copilot"
      ? { COPILOT_TASK_WAIT_TIMEOUT_SECONDS: copilotWaitSeconds(task) }
      : {}),
  };
};

// ---------------------------------------------------------------------------
// Compaction. Generic over providers: each says what it can do, and anything
// it cannot is skipped rather than approximated.

/** claude reads its cap from the environment; it compacts at the cap minus its own buffer */
const claudeCompactEnv = (agent: AgentDefaults): Record<string, string> =>
  agent.contextCap ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(agent.contextCap) } : {};

/** how one provider compacts an idle thread, and how to read what came of it */
interface CompactCall {
  cmd: string[];
  input?: TurnInput;
  env?: Record<string, string>;
  /** updates the session's watermarks too: the compaction is one more run on the thread */
  read: (r: ExecResult) => Promise<CompactResult>;
}

/** the last event of a type in a stream, or undefined when it has none */
// deno-lint-ignore no-explicit-any
const lastEvent = (raw: string, match: (ev: any) => boolean): any => {
  for (const line of raw.split("\n").reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line);
      if (match(ev)) return ev;
    } catch {
      // cut at the ledger's front
    }
  }
};

/**
 * Compacting a thread without a person at a prompt. Every provider keeps the
 * flags, model and instructions of its turns, because the request has to match
 * their prefix to read their cache.
 */
const compactCall = async (
  task: TaskRecord,
  session: SessionState,
): Promise<CompactCall | undefined> => {
  const { id, exec: provider, agent = {} } = session;
  if (!id || !session.started) return undefined;
  if (provider === "claude") {
    return {
      cmd: claudeCmd(task, agent, "--resume", id, "/compact"),
      read: (r) => {
        const meta = lastEvent(r.ledger, (ev) => ev.subtype === "compact_boundary")
          ?.compact_metadata;
        // the compaction is one more invocation on the thread, so its total is
        // the thread's too, and its own cost is the step from the last turn's.
        // A thread recorded before the watermark existed has no step to measure,
        // and its running total is not this compaction's cost.
        const known = session.spend !== undefined;
        const stats = extractClaudeLlm(r.ledger, session.spend);
        if (stats?.cumulative) session.spend = stats.cumulative;
        return Promise.resolve({
          before: meta?.pre_tokens,
          after: meta?.post_tokens,
          costUsd: known ? stats?.costUsd : undefined,
          ...(meta ? {} : { error: "no compact boundary in the output" }),
        });
      },
    };
  }
  if (provider === "copilot") {
    const since = new Date().toISOString();
    const turn = copilotTurn(agent, await Effect.runPromise(copilotModel(agent.model)));
    return {
      cmd: copilotCmd(task, turn.agent, { resume: id, lastMessage: "" }),
      input: promptInput("/compact"),
      env: turn.env,
      read: async (r) => {
        const done = lastEvent(r.ledger, (ev) => ev.type === "session.compaction_complete")?.data;
        // read from the thread's own records, so there is no watermark to move
        const spent = await readCopilotUsage(task, r.ledger, id, since);
        const nanoAiu = Math.max(
          spent.reduce((sum, s) => sum + s.nanoAiu, 0),
          done?.compactionTokensUsed?.copilotUsage?.totalNanoAiu ?? 0,
        );
        return {
          before: done?.preCompactionTokens,
          after: done?.postCompactionTokens,
          costUsd: nanoAiu ? nanoAiu / 1e11 : undefined,
          ...(done?.success ? {} : { error: String(done?.error ?? "copilot did not compact") }),
        };
      },
    };
  }
  if (provider === "codex") {
    return {
      cmd: [
        "node",
        `/ws/${task.id}/af-codex-compact.mjs`,
        id,
        JSON.stringify({
          model: agent.model,
          approvalPolicy: "never",
          sandbox: "danger-full-access",
          ...(agent.effort ? { config: { model_reasoning_effort: agent.effort } } : {}),
        }),
      ],
      read: (r) => {
        const out = lastEvent(r.ledger, (ev) => "after" in ev || "error" in ev);
        // its tokens are in the thread's running total, which the next turn is
        // measured from
        const t = out?.total;
        if (t) {
          session.usage = {
            input: t.inputTokens ?? 0,
            output: t.outputTokens ?? 0,
            cacheRead: t.cachedInputTokens ?? 0,
            cacheWrite: t.cacheWriteInputTokens ?? 0,
          };
        }
        return Promise.resolve({
          before: out?.before,
          after: out?.after,
          ...(out && !out.error ? {} : { error: String(out?.error ?? "codex did not answer") }),
        });
      },
    };
  }
};

/**
 * Bring the thread's bookkeeping up to date after a run on it, and hand the
 * run's stats back unchanged for the caller to record.
 */
const noteTurn = (
  session: SessionState | undefined,
  node: WorkflowNode,
  visit: number,
  agent: AgentDefaults,
  llm: LlmStats | undefined,
): LlmStats | undefined => {
  if (!session || !isAgentExec(node.exec)) return llm;
  session.exec = node.exec;
  session.agent = agent;
  session.lastRun = { node: node.id, visit };
  session.lastTurnAt = new Date().toISOString();
  if (llm?.contextTokens !== undefined) session.contextTokens = llm.contextTokens;
  if (llm?.cacheTtlMs !== undefined) session.cacheTtlMs = llm.cacheTtlMs;
  return llm;
};

/**
 * A turn that was stopped or lost with the daemon never reaches `noteTurn`, but
 * the thread was in use until its last output, and its cache lives from there.
 */
export const noteCutTurn = (task: TaskRecord, run: NodeRun) => {
  const def = task.workflow.nodes.find((n) => n.id === run.node);
  const session = def && task.sessions?.[normalizeNode(def).session ?? ""];
  if (!session?.lastTurnAt || !run.lastOutputAt) return;
  if (run.lastOutputAt > session.lastTurnAt) session.lastTurnAt = run.lastOutputAt;
};

/**
 * How far into the cache lifetime an idle thread is compacted. Late enough
 * that a thread about to be used anyway usually is, early enough that the
 * compaction itself still reads warm cache.
 */
const IDLE_COMPACT_AT = 0.9;
/**
 * Below this lifetime idle compaction is off: with a five-minute cache, an
 * ordinary hop to another node outlasts it, and compacting a thread on every
 * rework loop costs more in lost detail than the re-write would in money.
 */
const IDLE_COMPACT_MIN_TTL_MS = 30 * 60_000;

/** whether a thread would ever be due an idle compaction, however long it sat */
const worthCompacting = (
  { agent, cacheTtlMs, contextTokens }: Pick<
    SessionState,
    "agent" | "cacheTtlMs" | "contextTokens"
  >,
): boolean => {
  const min = agent?.idleCompactAt ?? 0;
  return !!min && !!contextTokens && contextTokens >= min &&
    !!cacheTtlMs && cacheTtlMs >= IDLE_COMPACT_MIN_TTL_MS;
};

/** whether a thread is due an idle compaction now; the caller still checks it is not in use */
export const idleCompactDue = (session: SessionState, now = Date.now()): boolean => {
  const { lastTurnAt, cacheTtlMs } = session;
  if (!lastTurnAt || !cacheTtlMs || !worthCompacting(session)) return false;
  const last = new Date(lastTurnAt).getTime();
  if (session.compactedAt && new Date(session.compactedAt).getTime() >= last) return false;
  const idle = now - last;
  // past expiry the compaction pays the same uncached read the resume would
  return idle >= (IDLE_COMPACT_TEST_MS || cacheTtlMs * IDLE_COMPACT_AT) && idle < cacheTtlMs;
};
/** the sandbox suite's way to skip the 54-minute wait; unset everywhere else */
const IDLE_COMPACT_TEST_MS = Number(Deno.env.get("AGENTFLOW_TEST_IDLE_COMPACT_MS") ?? 0);

/**
 * Resuming a thread whose cache has expired re-writes its whole history at the
 * cache-write rate, and nothing about the turn shows it except the bill. Said
 * once, where the operator reads the task.
 */
const coldResume = (session: SessionState): string | undefined => {
  const { lastTurnAt, cacheTtlMs, contextTokens } = session;
  if (!session.started || !lastTurnAt || !cacheTtlMs || !contextTokens) return undefined;
  const idle = Date.now() - new Date(lastTurnAt).getTime();
  if (idle < cacheTtlMs || contextTokens < 20_000) return undefined;
  return `resuming a thread that sat idle ${formatDuration(idle)}, past its ` +
    `${formatDuration(cacheTtlMs)} prompt cache: its ~${Math.round(contextTokens / 1000)}k ` +
    `tokens of history are written to cache again on this turn`;
};

/**
 * A claude turn's input: the prompt, and `/compact` when the turn has nothing
 * left but background jobs and its prompt cache is about to expire.
 *
 * `claude -p` stays up for the jobs its tools started. A thread cannot be
 * compacted from outside while that process holds it, which is how a thread
 * idle between turns is done, so the request goes in on the stdin the process
 * is already reading. The job is untouched, and its result arrives in the
 * compacted thread.
 *
 * Input stays open only while such a compaction is possible, and is closed at
 * the first moment it is not. Measured on 2.1.354: closing is always safe,
 * since claude still waits for its jobs and answers whatever it had queued.
 * Leaving it open is not, because then the process never exits. For the same
 * reason a turn is compacted this way at most once.
 */
export const claudeInput = (
  prompt: string,
  agent: AgentDefaults,
  onCompacted: (res: CompactResult & { jobs: number }) => void,
  tickMs = IDLE_COMPACT_TEST_MS ? 500 : 5000,
): TurnInput => {
  const message = (content: string) =>
    JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
  let io: Parameters<TurnInput["open"]>[0] | undefined;
  let jobs = 0;
  /** the thread as its last reply left it, while only jobs are running */
  let idle: SessionState | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** `/compact` was sent and its result has not come back */
  let asked = false;
  let costUsd: number | undefined;
  // deno-lint-ignore no-explicit-any
  let meta: any;

  const busy = () => {
    idle = undefined;
    clearInterval(timer);
  };
  const close = () => {
    busy();
    io?.close();
    io = undefined;
  };
  const tick = () => {
    if (!idle) return;
    if (idleCompactDue(idle)) {
      busy();
      asked = true;
      io?.send(message("/compact"));
    } else if (Date.now() - new Date(idle.lastTurnAt!).getTime() >= idle.cacheTtlMs!) {
      // a host that slept through the window: compacting now pays the uncached
      // read it was meant to save
      close();
    }
  };

  return {
    open: (opened) => {
      io = opened;
      io.send(message(prompt));
    },
    ended: () => {
      busy();
      io = undefined;
    },
    line: (line, ledger) => {
      if (!/"(result|assistant|system)"/.test(line)) return true;
      // deno-lint-ignore no-explicit-any
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        return true;
      }
      if (ev?.type === "assistant" && !ev.parent_tool_use_id) busy();
      if (ev?.type === "system") {
        if (ev.subtype === "init") busy();
        else if (ev.subtype === "compact_boundary") meta = ev.compact_metadata;
        else if (ev.subtype === "background_tasks_changed") {
          jobs = ev.tasks?.length ?? 0;
          if (!jobs && idle) close();
        }
      }
      if (ev?.type !== "result") return true;

      const spent = ev.total_cost_usd;
      // Only `/compact` answers without a turn. Its empty result is not the
      // agent's reply, and taken as one it would blank the node's output.
      if (asked && !ev.num_turns) {
        asked = false;
        onCompacted({
          jobs,
          before: meta?.pre_tokens,
          after: meta?.post_tokens,
          costUsd: spent !== undefined && costUsd !== undefined ? spent - costUsd : undefined,
          ...(ev.is_error || !meta
            ? { error: String(ev.result || ev.error || "no compact boundary in the output") }
            : {}),
        });
        close();
        return false;
      }
      costUsd = spent;
      meta = undefined;
      const llm = jobs && io && !asked ? extractClaudeLlm(ledger) : undefined;
      const thread: SessionState = {
        started: true,
        agent,
        contextTokens: llm?.contextTokens,
        cacheTtlMs: llm?.cacheTtlMs,
        lastTurnAt: new Date().toISOString(),
      };
      if (!worthCompacting(thread)) {
        close();
        return true;
      }
      busy();
      idle = thread;
      timer = setInterval(tick, tickMs);
      return true;
    },
  };
};

/** compactions in flight, by task and session key; a turn on that thread waits for its own */
const compacting = new Map<string, Promise<unknown>>();
const compactKey = (task: TaskRecord, key: string) => `${task.id}\0${key}`;

/** what one idle compaction did, for the caller to record */
export interface CompactResult {
  before?: number;
  after?: number;
  costUsd?: number;
  error?: string;
}

/**
 * Compact one idle thread in its task's container, which must be running. The
 * caller decides whether it is due and makes sure no turn is using it; this
 * only registers itself so a turn that starts meanwhile waits rather than
 * writing to the same transcript.
 */
export const compactSession = (
  task: TaskRecord,
  key: string,
): Promise<CompactResult> | undefined => {
  const session = task.sessions?.[key];
  const { container, cwd } = task;
  if (!session?.lastRun || !session.exec || !container || !cwd) return undefined;
  if (compacting.has(compactKey(task, key))) return undefined;
  // checked again here, at the last moment: starting a parked container or a
  // host that slept since the sweep looked can carry the thread past its cache,
  // and a compaction then would pay the full uncached read for nothing — the
  // next turn resumes the thread as it is instead
  if (!idleCompactDue(session) || !session.id || !session.started) return undefined;
  const env = turnEnv(task, { id: session.lastRun.node, exec: session.exec }, session.agent ?? {});
  const run = Effect.runPromise<CompactResult, never>(
    Effect.gen(function* () {
      const call = yield* Effect.tryPromise(() => compactCall(task, session));
      if (!call) return { error: `${session.exec} has no way to compact` };
      const r = yield* dockerExec(container, cwd, call.cmd, undefined, undefined, {
        ...env,
        ...call.env,
      }, call.input);
      const res = yield* Effect.tryPromise(() => call.read(r));
      return r.code === 0 || res.error === undefined
        ? res
        : { error: `exit ${r.code}: ${res.error}: ${r.output.slice(-500)}` };
    }).pipe(Effect.catchAll((e) => Effect.succeed<CompactResult>({ error: String(e) }))),
  ).then((res) => {
    session.compactedAt = new Date().toISOString();
    if (res.after !== undefined) session.contextTokens = res.after;
    return res;
  }).finally(() => compacting.delete(compactKey(task, key)));
  compacting.set(compactKey(task, key), run);
  return run;
};

/** record that `node` has taken a turn on this thread, which now exists */
const joinThread = (session: SessionState, node: string) => {
  session.started = true;
  session.nodes ??= [];
  if (!session.nodes.includes(node)) session.nodes.push(node);
};

/** record that this thread holds `node`'s output from `visit`, which supersedes any older one */
const hold = (session: SessionState, node: string, visit: number) => {
  session.held = (session.held ?? []).filter((k) => !k.startsWith(`${node}#`));
  session.held.push(`${node}#${visit}`);
};

/**
 * Set a node's output for templates, and remember where it lives whole when it
 * was too long to inject: only those can be pointed at instead of re-sent. A
 * short output costs less to send again than a pointer costs to follow.
 */
const keepOutput = (
  task: TaskRecord,
  id: string,
  visit: number,
  text: string,
  recorded: { inline: string; ref?: string },
) => {
  task.outputs[id] = recorded.inline;
  if (recorded.ref && text.length > INJECT_LIMIT) {
    (task.outputRefs ??= {})[id] = { visit, ref: recorded.ref };
  } else if (task.outputRefs) delete task.outputRefs[id];
};

/**
 * A template's variables for a turn on a persistent thread, with every long
 * output the thread already holds swapped for a pointer to its refs file.
 * `sent` is the long outputs that go out whole this turn, which the thread
 * holds once the prompt is sent.
 *
 * The pointer names the file rather than only saying "earlier in this
 * conversation", because the thread may have compacted since and kept only a
 * summary of it.
 */
export const pointHeld = (
  vars: Record<string, string>,
  roots: Set<string>,
  task: Pick<TaskRecord, "outputRefs">,
  session: Pick<SessionState, "held">,
  /** whether a node on this thread wrote that output */
  own: (id: string) => boolean,
): { vars: Record<string, string>; sent: string[] } => {
  const out = { ...vars };
  const sent: string[] = [];
  for (const id of roots) {
    const meta = task.outputRefs?.[id];
    if (!meta || !(id in vars)) continue;
    if (!session.held?.includes(`${id}#${meta.visit}`)) {
      sent.push(id);
      continue;
    }
    out[id] = own(id)
      ? `[${id}'s output is your own reply earlier in this conversation; in full at ${meta.ref}]`
      : `[${id}'s output was given to you earlier in this conversation; in full at ${meta.ref}]`;
  }
  return { vars: out, sent };
};

/** the first name of every {{...}} reference in a template: `review` for {{#review.remarks}} */
export const templateRoots = (tpl: string): Set<string> =>
  new Set([...tpl.matchAll(/\{\{\s*[#^/]?\s*([\w-]+)/g)].map((m) => m[1]));

/**
 * The events a turn on a shared thread is shown, advancing what that thread
 * has seen.
 *
 * What a thread has seen is per session; what a turn should be shown is per
 * node. One cursor cannot hold both: if Polish runs before Ship it would move
 * the session's cursor past an event addressed only to Ship, and Ship would
 * never get it. So the cursor marks what the thread has looked at, and `held`
 * keeps what it looked at on behalf of another node on it that has not run
 * since. What the thread was shown mid-turn (`heard`) is skipped, being in it
 * already. Announcements by nodes that have spoken on this thread are skipped:
 * the thread wrote them. That is `spoke`, not every node on the key, because a
 * thread reset by a fresh rerun never heard what the old one said.
 */
export const takeSessionEvents = (
  task: TaskRecord,
  key: string,
  node: WorkflowNode,
  nodes: WorkflowNode[],
  spoke: string[],
  stream: (since: number) => TaskEventRecord[],
): TaskEventRecord[] => {
  task.held ??= {};
  const members = nodes.filter((n) => isAgentExec(n.exec) && n.session === key);
  const speakers = new Set([node.id, ...spoke]);
  const cursor = task.cursors[key] ?? 0;
  const held = new Set(task.held[key] ?? []);
  // shown mid-turn by the inbox hook: in the thread already, past the cursor
  const heard = new Set(task.heard?.[key] ?? []);
  const from = Math.min(cursor, ...[...held].map((seq) => seq - 1));
  const candidates = stream(from).filter((ev) =>
    (ev.seq > cursor || held.has(ev.seq)) && !heard.has(ev.seq)
  );
  const shown = selectEvents(candidates, node, speakers);
  const got = new Set(shown.map((ev) => ev.seq));
  const later = new Set(
    members.filter((n) => n.id !== node.id)
      .flatMap((n) => selectEvents(candidates, n, speakers))
      .map((ev) => ev.seq)
      .filter((seq) => !got.has(seq)),
  );
  if (later.size) task.held[key] = [...later].sort((a, b) => a - b);
  else delete task.held[key];
  const top = candidates.at(-1)?.seq;
  if (top !== undefined && top > cursor) task.cursors[key] = top;
  if (task.heard?.[key]) {
    const past = task.cursors[key] ?? 0;
    const still = task.heard[key].filter((seq) => seq > past);
    if (still.length) task.heard[key] = still;
    else delete task.heard[key];
  }
  return shown;
};

/**
 * Which node a shared conversation is now, said when it changes hands.
 *
 * The map names one node as "you", the one the conversation opened under, and
 * is not shown again. A later turn under another node is just that node's
 * prompt, which reads as a message to someone else unless it says otherwise.
 */
const roleLine = (wf: WorkflowDef, nodeId: string, session: SessionState | undefined) => {
  if (!session?.started || threadOf(wf, nodeId).length < 2) return "";
  const last = session.lastRun?.node;
  if (last === nodeId) return "";
  return `[you are now "${nodeId}"] This conversation continues as the ${nodeId} node of the ` +
    `workflow map${last ? `; your last turn here was as ${last}` : ""}. What follows is ` +
    `${nodeId}'s brief.\n\n`;
};

/**
 * A turn's prompt from its parts. Shared with `renderTurn`, so the preview an
 * author reads is built by the code that builds the real one.
 */
const assemblePrompt = (
  task: TaskRecord,
  node: WorkflowNode,
  tpl: string,
  vars: Record<string, string>,
  data: Record<string, unknown>,
  eventBlock: string,
  delta: boolean,
  newThread = !delta,
  role = "",
): string => {
  // Only on a full turn, like the map below: this is a standing fact about
  // the node, and a thread that has been told it once still has it. A node
  // whose session is cold is told every visit, because that thread has not.
  const effectsClause = isAgentExec(node.exec) && node.effects === "external" && !delta
    ? IDEMPOTENCE_CLAUSE
    : "";
  // Only on a thread's first turn: a thread that has it already carries the
  // map whichever node it was shown under, and a graph the operator edited
  // mid-task takes effect at the next new thread rather than contradicting
  // what this one was already told.
  const graphBlock = isAgentExec(node.exec) && newThread && task.workflow.nodes.length > 1
    ? describeWorkflow(task.workflow, node.id)
    : "";
  return role + template(tpl, vars, data) + graphBlock + eventBlock + effectsClause +
    // agents only, like every other block appended here: a shell node's
    // rendered string is the command, so an instruction block on the end of
    // it is executed rather than read. Shell nodes still get their contract
    // validated — they just cannot be told about it.
    (isAgentExec(node.exec) && node.outcome ? contractBlock(node.outcome, delta) : "");
};

/** the variables every prompt template can name, before any node has run */
const baseVars = (task: TaskRecord): Record<string, string> => ({
  task: task.request.task,
  gates: task.request.gates ?? "",
  // wrapped here rather than in the templates so a task with no rubric
  // renders no empty heading — an unused section is prompt noise every
  // node pays for
  rubric: task.request.rubric
    ? `\n[rubric — the standards this work is held to]\n${task.request.rubric}\n`
    : "",
});

/** a tool as the agent is shown it */
export interface ToolListing {
  name: string;
  description: string;
}

/**
 * The emit server's tools as an agent would list them, by running it with the
 * turn's environment and asking. Its descriptions are built from that
 * environment, so a copy of them kept anywhere else would be wrong for some task.
 */
const listTools = async (env: Record<string, string>): Promise<ToolListing[]> => {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--quiet",
      "--allow-env",
      "--allow-read",
      "--allow-write",
      new URL("../image/af-mcp.mjs", import.meta.url).pathname,
    ],
    env,
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const w = child.stdin.getWriter();
  const frames = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ];
  await w.write(new TextEncoder().encode(frames.map((f) => JSON.stringify(f)).join("\n") + "\n"));
  await w.close();
  const { stdout } = await child.output();
  for (const line of new TextDecoder().decode(stdout).split("\n")) {
    try {
      const msg = JSON.parse(line);
      if (msg.id === 2) {
        return (msg.result?.tools ?? []).map((t: ToolListing) => ({
          name: `mcp__af__${t.name}`,
          description: t.description,
        }));
      }
    } catch {
      // not a frame
    }
  }
  return [];
};

/** what a node's first turn would be handed; see `renderTurn` */
export interface RenderedTurn {
  node: string;
  exec: string;
  model?: string;
  /**
   * appended to the agent's system prompt (claude), or its global instructions
   * file: AGENTS.md (codex), copilot-instructions.md (copilot)
   */
  system?: string;
  /** the user turn, or for a shell node the command */
  prompt: string;
  env: Record<string, string>;
  tools: ToolListing[];
  /** what the preview cannot show, and why */
  notes: string[];
}

/**
 * A node's first turn on a task that has not run yet, assembled by the same
 * code the engine runs it with. Outputs of other nodes are empty and there are
 * no events, because before the spawn there are none.
 */
export const renderTurn = async (task: TaskRecord, nodeId: string): Promise<RenderedTurn> => {
  const def = task.workflow.nodes.find((n) => n.id === nodeId);
  if (!def) {
    throw new WorkflowError({
      message: `no node "${nodeId}" in ${task.workflow.name}; it has ` +
        task.workflow.nodes.map((n) => n.id).join(", "),
    });
  }
  const node = normalizeNode(def);
  const agentic = isAgentExec(node.exec);
  const agent = agentic ? resolveAgent(node, task.workflow, task.request) : {};
  const prompt = assemblePrompt(
    task,
    node,
    node.run ?? "",
    baseVars(task),
    { meta: task.meta ?? {} },
    "",
    false,
  );
  const env = turnEnv(task, node, agent);
  // what the container itself was started with, under what each turn adds;
  // credentials are named rather than fetched
  const nodes = task.workflow.nodes.map(normalizeNode);
  const container: Record<string, string> = {
    ...requestEnv(task),
    ...nodes.some((n) => n.exec === "claude")
      ? { CLAUDE_CODE_OAUTH_TOKEN: "<the host's claude credential>", IS_SANDBOX: "1" }
      : {},
    ...nodes.some((n) => n.exec === "codex") ? { CODEX_HOME: `/ws/${task.id}/codex` } : {},
    ...nodes.some((n) => n.exec === "copilot")
      ? {
        COPILOT_HOME: `/ws/${task.id}/copilot`,
        COPILOT_GITHUB_TOKEN:
          `<the host's copilot token, read per turn from /ws/${task.id}/copilot/token>`,
      }
      : {},
    ...task.request.gh ? { GH_TOKEN: "<the host's gh auth token>" } : {},
  };
  const repos = checkouts(task);
  const identityRepo = repos.find((c) => c.vcs === "git") ?? repos.find((c) => c.vcs === "jj");
  const who = await hostIdentity(identityRepo?.path ?? "", identityRepo?.vcs ?? "jj");
  const notes: string[] = [
    who
      ? `commits are made as ${who.name} <${who.email}>, read from the host's ` +
        `${identityRepo?.vcs ?? "jj"} config${identityRepo ? ` in ${identityRepo.path}` : ""}; ` +
        `env overrides it: GIT_AUTHOR_*/GIT_COMMITTER_* for git, JJ_USER/JJ_EMAIL for jj`
      : "no commit identity found in the host's config; commits will be unattributed",
    "{{node}} references to other nodes' output render empty here: none have run yet",
    "events addressed to this node arrive as an [events] block after the graph map; a fresh " +
    "task has none",
  ];
  if (node.followUp !== undefined) {
    notes.push(
      "a revisit on the same thread gets followUp instead of run, without the graph " +
        "map, idempotence clause or full contract",
    );
  }
  if (node.exec === "claude") {
    notes.push(
      "this is appended to Claude Code's own system prompt and tool set" +
        (task.request.hostAgentConfig !== false
          ? ", and the host's ~/.claude (CLAUDE.md, skills, settings) is mounted in"
          : ""),
    );
  }
  const extra = Object.keys(task.request.mcp ?? {});
  if (agentic && extra.length) {
    notes.push(
      `tools from mcp servers ${extra.join(", ")} are not listed: only the server ` +
        `itself knows them, once it runs in the container`,
    );
  }
  return {
    node: node.id,
    exec: node.exec ?? "claude",
    model: agent.model,
    system: node.exec === "claude"
      ? claudeAppend(task)
      : node.exec === "codex"
      ? await codexInstructions(task)
      : node.exec === "copilot"
      ? await copilotInstructions(task)
      : undefined,
    prompt,
    env: { ...container, ...env },
    tools: agentic ? await listTools(env) : [],
    notes: agentic ? notes : [],
  };
};

/**
 * One invocation of an agent, bar its prompt, which goes in on stdin. The
 * agents disagree only on who names the thread. Claude is handed an id before
 * its first turn, so a node's whole history is addressable before any of it
 * exists. Codex names its own and reports it on the stream, so `resume` is
 * empty on a codex node's first turn and the engine reads the id back after it.
 */
interface Turn {
  /** thread to continue; absent starts a fresh one */
  resume?: string;
  /** claude and copilot: the id to open a fresh thread under */
  open?: string;
  /** file codex writes its final message to; see `summarize` */
  lastMessage: string;
}

const pathExists = (path: string) => Deno.stat(path).then(() => true, () => false);

/**
 * One read-only mount per entry of a host config directory, each at its fully
 * resolved path. Mounting the directory itself is not enough: docker resolves
 * a mount's source but not the links inside it, and a home-manager skills
 * directory is all links (into /nix/store, and from there often out again to a
 * checkout), which inside the container point at nothing. An entry whose link
 * is dangling on the host too is skipped rather than failing the start.
 */
async function entryMounts(dir: string, dst: string): Promise<[string, string][]> {
  const out: [string, string][] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      const real = await Deno.realPath(`${dir}/${entry.name}`).catch(() => null);
      if (real) out.push([real, `${dst}/${entry.name}`]);
    }
  } catch {
    // no such directory: nothing to inherit
  }
  return out.sort((a, b) => a[1].localeCompare(b[1]));
}

/**
 * `--strict-mcp-config` so the server list is exactly this one: the host's
 * ~/.claude is mounted into these containers, and a task's agents publishing
 * through whatever the operator happens to have configured locally is a
 * surprise nobody asked for.
 *
 * The house style rides along only when that mount happened — it points at a
 * skill, and a task that opted out of the host's agent config has no skills to
 * point at. The scheduling and tooling notes ride along either way, describing
 * the harness and the container rather than the host. Codex gets all three
 * through its AGENTS.md instead: it has no flag for appending to the system
 * prompt, and its global instructions file is the channel with the same reach.
 */
/** the command each CLI's post-tool-use hook runs; see image/af-inbox.mjs */
const inboxHook = (task: TaskRecord, format: AgentExec) =>
  `node /ws/${task.id}/af-inbox.mjs ${format}`;

/**
 * Passed with --settings rather than written into ~/.claude/settings.json,
 * which may be the operator's own, mounted from the host.
 */
const claudeHooks = (task: TaskRecord) => ({
  hooks: {
    PostToolUse: [{
      hooks: [{ type: "command", command: inboxHook(task, "claude"), timeout: 10 }],
    }],
  },
});

const claudeCmd = (task: TaskRecord, agent: AgentDefaults, ...args: string[]) => [
  ...CLAUDE_BASE,
  "--mcp-config",
  `/ws/${task.id}/mcp.json`,
  "--strict-mcp-config",
  "--settings",
  `/ws/${task.id}/claude-settings.json`,
  "--append-system-prompt",
  claudeAppend(task),
  ...(agent.model ? ["--model", agent.model] : []),
  ...args,
];

/** what every claude turn gets appended to its system prompt */
const claudeAppend = (task: TaskRecord) =>
  [
    ...(task.request.hostAgentConfig !== false ? [HOUSE_STYLE] : []),
    scheduling(task, "claude"),
    tooling(task),
    ...(workspaceNote(task) ? [workspaceNote(task)!] : []),
  ].join("\n\n");

/**
 * The same three notes for codex, which reads them from AGENTS.md in its
 * CODEX_HOME — after the operator's own, when the task uses the host's agent
 * config.
 */
const codexInstructions = (task: TaskRecord) =>
  globalInstructions(task, "codex", ".codex/AGENTS.md");

/** the same for copilot, from copilot-instructions.md in its COPILOT_HOME */
const copilotInstructions = (task: TaskRecord) =>
  globalInstructions(task, "copilot", ".copilot/copilot-instructions.md");

const globalInstructions = async (task: TaskRecord, exec: AgentExec, hostFile: string) => {
  const hosted = task.request.hostAgentConfig !== false
    ? `${await Deno.readTextFile(`${Deno.env.get("HOME")}/${hostFile}`)
      .catch(() => "")}\n\n${HOUSE_STYLE}\n`
    : "";
  const workspace = workspaceNote(task);
  return `${hosted}\n${scheduling(task, exec)}\n\n${tooling(task)}\n${
    workspace ? `\n${workspace}\n` : ""
  }`;
};

/**
 * `--dangerously-bypass-approvals-and-sandbox` because the container already is
 * the sandbox: codex's own would deny the agent the workspace it was given, and
 * there is no approver on the other end of a prompt to unblock it.
 *
 * `--skip-git-repo-check` because the `.git` in a task workspace exists only so
 * nix can tell source from build output, and setup deletes it again on any
 * failure — codex refusing to start without one would turn a slow build into a
 * failed task.
 */
const codexCmd = (agent: AgentDefaults, turn: Turn) => [
  "codex",
  "exec",
  ...(turn.resume ? ["resume", turn.resume] : []),
  "--json",
  "--output-last-message",
  turn.lastMessage,
  "--dangerously-bypass-approvals-and-sandbox",
  // the inbox hook is agentflow's own, written by the daemon into a CODEX_HOME
  // that exists for this task; there is nobody here to review and trust it
  "--dangerously-bypass-hook-trust",
  "--skip-git-repo-check",
  ...(agent.model ? ["-m", agent.model] : []),
  ...(agent.effort ? ["-c", `model_reasoning_effort="${agent.effort}"`] : []),
  // codex takes a trigger rather than a window; 90% of the cap is about where
  // claude's own buffer puts it
  ...(agent.contextCap
    ? ["-c", `model_auto_compact_token_limit=${Math.floor(agent.contextCap * 0.9)}`]
    : []),
  "-c",
  `background_terminal_max_timeout=${CODEX_WAIT_MS}`,
  // the prompt is on stdin: see `promptInput`
  "-",
];

/**
 * `--allow-all` for the reason codex bypasses its sandbox: the container is the
 * sandbox, and nobody is there to approve a prompt. `--no-ask-user` because a
 * question asked mid-turn has nobody to answer it either; the `escalate` tool
 * is how an agent reaches the operator here.
 *
 * `--disable-builtin-mcps` is the equivalent of claude's --strict-mcp-config:
 * copilot otherwise starts GitHub's MCP server with whatever token it was given,
 * which is a way to touch GitHub that the task never asked for with `gh`.
 *
 * One flag opens and resumes a thread alike, so the id is always ours, as it is
 * for claude. A node with no session gets a fresh one per invocation.
 */
const copilotCmd = (task: TaskRecord, agent: AgentDefaults, turn: Turn) => [
  // The token is read from a file at the start of each invocation rather than
  // set on the container. An env var on `docker run` is fixed for the life of
  // the container, so a token that expired or was rotated would keep failing
  // in every parked or revived task until it was recreated; the file is
  // rewritten on every start, resume and wake (installHarness), so reseeding
  // ~/.config/agentflow/copilot-token reaches them all. It also stays out of
  // `docker inspect`, and out of the host's process list, where a `-e` on
  // `docker exec` would put it.
  "sh",
  "-c",
  'COPILOT_GITHUB_TOKEN="$(cat "$0")" exec copilot "$@"',
  `/ws/${task.id}/copilot/token`,
  // no -p: without a terminal, the prompt is read from stdin (`promptInput`)
  "--output-format",
  "json",
  "--allow-all",
  "--no-ask-user",
  "--disable-builtin-mcps",
  "--no-auto-update",
  "--additional-mcp-config",
  `@/ws/${task.id}/copilot-mcp.json`,
  "--session-id",
  turn.resume ?? turn.open ?? crypto.randomUUID(),
  ...(agent.model ? ["--model", agent.model] : []),
  ...(agent.effort ? ["--effort", agent.effort] : []),
];

/** the command for one turn of whichever agent this node runs */
const agentCmd = (
  task: TaskRecord,
  node: WorkflowNode,
  agent: AgentDefaults,
  turn: Turn,
): string[] => {
  if (node.exec === "codex") return codexCmd(agent, turn);
  if (node.exec === "copilot") return copilotCmd(task, agent, turn);
  const thread = turn.resume
    ? ["--resume", turn.resume]
    : turn.open
    ? ["--session-id", turn.open]
    : [];
  // the prompt goes in on stdin, which stays open: see `claudeInput`
  return claudeCmd(task, agent, ...thread, "--input-format", "stream-json");
};

/**
 * Put the container-side half of the task there: the emit tool, and the private
 * CODEX_HOME a codex node runs out of. It goes on the workspace mount rather
 * than in the image so it tracks the daemon that speaks to it, and rewriting
 * it on every run means a daemon upgrade reaches containers built by the old
 * one — and a reseeded codex credential reaches a revived task. The spool the
 * emit tool writes to is read straight off the host side of the same mount, so
 * the container needs no network, no port and no credential to publish — which
 * is the point, given the daemon's own API is unauthenticated and can stop and
 * remove every other task on the box.
 */
/** an MCP server's name reaches a TOML table header and a tool-name prefix, so it is kept to what both take bare */
const MCP_NAME = /^[A-Za-z][\w-]{0,63}$/;

/** why a requested MCP server cannot be set up, in words for the spawn that asked; nothing when it can */
export const mcpProblem = (name: string, s: McpServer): string | undefined => {
  if (!MCP_NAME.test(name)) {
    return `mcp server name "${name}": a letter, then letters, digits, dash or underscore`;
  }
  if (name === "af") return `mcp server name "af" is agentflow's own`;
  if (!s || typeof s !== "object" || Array.isArray(s)) return `mcp.${name} is not an object`;
  const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
  if ((s.command === undefined) === (s.url === undefined)) {
    return `mcp.${name} takes exactly one of command (run in the container) or url (reached from it)`;
  }
  if (s.command !== undefined && (typeof s.command !== "string" || !s.command.trim())) {
    return `mcp.${name}.command must be a non-empty string`;
  }
  if (s.url !== undefined && (typeof s.url !== "string" || !/^https?:\/\//.test(s.url))) {
    return `mcp.${name}.url must be an http(s) URL`;
  }
  if (s.args !== undefined && !strings(s.args)) return `mcp.${name}.args must be strings`;
  if (
    s.env !== undefined &&
    (typeof s.env !== "object" || s.env === null || !strings(Object.values(s.env)))
  ) {
    return `mcp.${name}.env must map names to strings`;
  }
  if (s.url !== undefined && (s.args !== undefined || s.env !== undefined)) {
    return `mcp.${name} is a url, which takes no args or env`;
  }
  return undefined;
};

const claudeMcp = (s: McpServer) =>
  s.url !== undefined
    ? { type: "http", url: s.url }
    : { command: s.command, args: s.args ?? [], env: s.env ?? {} };

/** copilot's mcp config wants the transport named and the tools it may call listed */
const copilotMcp = (s: McpServer) =>
  s.url !== undefined
    ? { type: "http", url: s.url, tools: ["*"] }
    : { type: "local", command: s.command, args: s.args ?? [], env: s.env ?? {}, tools: ["*"] };

// JSON's string escapes are a subset of TOML's basic-string ones, bar DEL,
// which JSON leaves raw and TOML refuses
const DEL = String.fromCharCode(127);
const toml = (s: string) => JSON.stringify(s).replaceAll(DEL, "\\" + "u007F");

const codexMcp = (name: string, s: McpServer): string => {
  if (s.url !== undefined) return `[mcp_servers.${name}]\nurl = ${toml(s.url)}\n`;
  const env = Object.entries(s.env ?? {});
  return `[mcp_servers.${name}]\ncommand = ${toml(s.command!)}\n` +
    (s.args?.length ? `args = [${s.args.map(toml).join(", ")}]\n` : "") +
    (env.length
      ? `\n[mcp_servers.${name}.env]\n${
        env.map(([k, v]) => `${toml(k)} = ${toml(v)}`).join("\n")
      }\n`
      : "");
};

/**
 * What af-mcp.mjs reads from its environment. Claude and copilot hand an MCP
 * server their own environment; codex starts one with a handful of variables
 * and only the others its config names, and without AF_OUTBOX every tool the
 * server has answers that nothing was sent. Names rather than values, because
 * the values are per turn (`turnEnv`) and this config is per task.
 */
const AF_MCP_ENV = [
  "AF_OUTBOX",
  "AF_NODE",
  "AF_REFS",
  "AF_TASK",
  "AF_PARENT",
  "AF_THREAD",
  "AF_CHILD_WORKFLOWS",
  "AF_REPOS",
];

/** agentflow's own server, as codex's config.toml has it */
export const codexAfMcp = (taskId: string): string =>
  codexMcp("af", { command: "node", args: [`/ws/${taskId}/af-mcp.mjs`] }) +
  `env_vars = [${AF_MCP_ENV.map(toml).join(", ")}]\n`;

const installHarness = (task: TaskRecord) =>
  Effect.gen(function* () {
    const ws = `${stateDir()}/ws/${task.id}`;
    const execs = new Set(task.workflow.nodes.map((n) => normalizeNode(n).exec));
    const needsCodex = execs.has("codex");
    const copilotAuth = execs.has("copilot") ? yield* copilotToken : undefined;
    // read before the writes so a missing credential fails the task with the
    // message that says how to fix it, rather than as a codex exit code
    const auth = needsCodex ? yield* codexAuth : undefined;
    yield* Effect.tryPromise({
      try: async () => {
        // created here rather than left to the first agent that wants it: a
        // directory that may or may not exist is one an agent works around by
        // picking somewhere else, which is the scattering this is meant to stop
        await Deno.mkdir(`${ws}/refs`, { recursive: true });
        await Deno.mkdir(`${ws}/artifacts`, { recursive: true });
        // rewritten every run like the rest, so it follows the checkouts the
        // task has now rather than the ones it had when the container was made
        if (isMultiRepo(task)) {
          await Deno.writeTextFile(`${ws}/af-diff`, diffScript(task), { mode: 0o755 });
          await Deno.chmod(`${ws}/af-diff`, 0o755);
        }
        const src = await Deno.readTextFile(new URL("../image/af-mcp.mjs", import.meta.url));
        await Deno.writeTextFile(`${ws}/af-mcp.mjs`, src);
        // The mid-turn delivery hook, and how each CLI is told to run it after
        // every tool call. Each config is written whether or not its exec is in
        // the graph today: a workflow edit can add one mid-task.
        const inbox = await Deno.readTextFile(new URL("../image/af-inbox.mjs", import.meta.url));
        await Deno.writeTextFile(`${ws}/af-inbox.mjs`, inbox);
        await Deno.mkdir(`${ws}/inbox`, { recursive: true });
        await Deno.writeTextFile(`${ws}/claude-settings.json`, JSON.stringify(claudeHooks(task)));
        // The task's own servers beside agentflow's, which is last so that it is
        // the one that survives a name nobody should have been able to pick.
        const extra = Object.entries(task.request.mcp ?? {});
        await Deno.writeTextFile(
          `${ws}/mcp.json`,
          JSON.stringify({
            mcpServers: {
              ...Object.fromEntries(extra.map(([name, s]) => [name, claudeMcp(s)])),
              af: { command: "node", args: [`/ws/${task.id}/af-mcp.mjs`] },
            },
          }),
        );
        if (execs.has("copilot")) {
          await Deno.writeTextFile(
            `${ws}/copilot-mcp.json`,
            JSON.stringify({
              mcpServers: {
                ...Object.fromEntries(extra.map(([name, s]) => [name, copilotMcp(s)])),
                af: copilotMcp({ command: "node", args: [`/ws/${task.id}/af-mcp.mjs`] }),
              },
            }),
          );
          const home = `${ws}/copilot`;
          await Deno.mkdir(home, { recursive: true });
          // Copilot tells its agent to add a Co-authored-by trailer to every
          // commit unless this says not to; the commits are the operator's
          await Deno.writeTextFile(
            `${home}/settings.json`,
            JSON.stringify({ includeCoAuthoredBy: false, autoUpdate: false }, null, 2),
          );
          await Deno.writeTextFile(
            `${home}/copilot-instructions.md`,
            await copilotInstructions(task),
          );
          await Deno.mkdir(`${home}/hooks`, { recursive: true });
          await Deno.writeTextFile(
            `${home}/hooks/af-inbox.json`,
            JSON.stringify({
              version: 1,
              hooks: {
                postToolUse: [{
                  type: "command",
                  bash: inboxHook(task, "copilot"),
                  timeoutSec: 10,
                }],
              },
            }),
          );
          // 600 for the reason codex's auth.json is: the container side is root
          await Deno.writeTextFile(`${home}/token`, copilotAuth ?? "", { mode: 0o600 });
          await Deno.chmod(`${home}/token`, 0o600);
        }
        if (auth === undefined) return;

        const home = `${ws}/codex`;
        await Deno.mkdir(home, { recursive: true });
        // 600 because this is the operator's ChatGPT session sitting on a bind
        // mount, and the container side of it belongs to an agent running as root
        await Deno.writeTextFile(`${home}/auth.json`, auth, { mode: 0o600 });
        await Deno.writeTextFile(
          `${ws}/af-codex-compact.mjs`,
          await Deno.readTextFile(new URL("../image/af-codex-compact.mjs", import.meta.url)),
        );
        await Deno.writeTextFile(
          `${home}/config.toml`,
          codexAfMcp(task.id) +
            extra.map(([name, s]) => `\n${codexMcp(name, s)}`).join("") +
            `\n[[hooks.PostToolUse]]\n[[hooks.PostToolUse.hooks]]\ntype = "command"\n` +
            `command = ${toml(inboxHook(task, "codex"))}\ntimeout = 10\n`,
        );
        // Codex reads its global instructions from CODEX_HOME, so this is a copy
        // rather than the read-only mount its skills get — and it is where both
        // appended prompts have to go, codex having no --append-system-prompt.
        // The tooling note is unconditional for the same reason it is on the
        // claude side: it describes this container, which exists either way.
        await Deno.writeTextFile(`${home}/AGENTS.md`, await codexInstructions(task));
      },
      catch: (e) => new WorkflowError({ message: `could not install the task harness: ${e}` }),
    });
  });

/**
 * Agents publish by appending to a spool on the workspace mount; this folds
 * whatever is there into the task's event stream. Only whole lines are taken —
 * a trailing partial write belongs to an append still in flight and is picked
 * up by the next drain.
 *
 * Every field is re-derived rather than trusted: the spool is a plain file in
 * a container the agent controls, so `seq`, `at` and `urgent` are the engine's
 * to assign, and the message is capped here as well as in the tool, since a
 * direct write bypasses the tool's own check.
 */
const EVENT_MESSAGE_MAX = 16000;

/**
 * What a drain found that the engine has to act on rather than just record: a
 * node that escalated to the operator and said it cannot go on. The message is
 * the newest such escalation's, which is what the park shows.
 */
interface Drained {
  blocked?: string;
}

/**
 * Per task, blocking escalations drained but not yet claimed, keyed by the node
 * that wrote them ("*" when the line did not say). Branches of a fork run at
 * once and any of them may be the one that drains the outbox, so a block is
 * handed to the node that asked for it rather than to whoever read the line.
 */
const unclaimedBlocks = new Map<string, Map<string, string>>();

/** take the newest blocking escalation `node` wrote since it last looked */
const claimBlock = (taskId: string, node: string): string | undefined => {
  const pending = unclaimedBlocks.get(taskId);
  if (!pending) return undefined;
  const own = pending.get(node) ?? pending.get("*");
  pending.delete(pending.has(node) ? node : "*");
  if (!pending.size) unclaimedBlocks.delete(taskId);
  return own;
};

/**
 * One drain at a time per task. A drain reads from the saved offset and moves it
 * past what it read, so two branches draining together would publish the same
 * lines twice.
 */
const outboxLocks = new Map<string, Effect.Semaphore>();
const outboxLock = (taskId: string): Effect.Semaphore => {
  let lock = outboxLocks.get(taskId);
  if (!lock) outboxLocks.set(taskId, lock = Effect.unsafeMakeSemaphore(1));
  return lock;
};

const drainOutbox = (
  task: TaskRecord,
  publish: EngineCallbacks["publish"],
  request: EngineCallbacks["request"],
): Effect.Effect<Drained> =>
  outboxLock(task.id).withPermits(1)(drainOutboxUnlocked(task, publish, request));

const drainOutboxUnlocked = (
  task: TaskRecord,
  publish: EngineCallbacks["publish"],
  request: EngineCallbacks["request"],
): Effect.Effect<Drained> =>
  Effect.promise(async () => {
    const found: Drained = {};
    const path = `${stateDir()}/ws/${task.id}/outbox.jsonl`;
    const text = await Deno.readTextFile(path).catch(() => undefined);
    if (text === undefined) return found;
    const offset = task.outboxOffset ?? 0;
    const end = text.slice(offset).lastIndexOf("\n");
    if (end < 0) return found;
    const chunk = text.slice(offset, offset + end);
    task.outboxOffset = offset + end + 1;

    const strings = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : undefined;
    for (const line of chunk.split("\n")) {
      if (!line.trim()) continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      /**
       * A line can ask for something rather than say something. The reply goes
       * back as an event addressed to the node that asked, which is the only
       * channel there is — the tool that wrote the line was answered the moment
       * it wrote it, long before anything here ran.
       */
      const op = typeof ev.op === "string" && ev.op !== "emit" ? ev.op : undefined;
      const elsewhere = typeof ev.task === "string" && ev.task && ev.task !== task.id;
      if (op || elsewhere) {
        const asker = typeof ev.from === "string" && ev.from ? ev.from : "*";
        /**
         * Keyed by the spawn key so deliverable collapses the acks: a sweep
         * re-asserting its whole set every lap gets one "already exists" per
         * child per lap, and without a key each of those survives into every
         * later cold visit of the asker. The latest ack per child is the whole
         * truth, and a refusal a later lap resolved collapses away under it.
         * Keyless spawns each name a distinct child, so their acks stay.
         */
        const ackKey = op === "spawn" && typeof ev.key === "string" && ev.key
          ? `spawn:${ev.key}`
          : undefined;
        try {
          const result = request(op ?? "emit", ev);
          publish({ kind: "control", from: "agentflow", to: asker, message: result, key: ackKey });
        } catch (e) {
          publish({
            kind: "error",
            from: "agentflow",
            to: asker,
            key: ackKey,
            message: `${op ?? "emit"} was refused: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
        continue;
      }
      const message = typeof ev.message === "string" ? ev.message.trim() : "";
      if (!message) continue;
      const to = typeof ev.to === "string" ? ev.to : strings(ev.to);
      /**
       * "operator" is not a node: it is whoever is running this task, a person
       * or an agent watching the board. Only a line addressed there can block,
       * since blocking means "nothing in this graph can fix this".
       */
      const toOperator = to === "operator" || (Array.isArray(to) && to.includes("operator"));
      const block = toOperator && ev.block === true;
      const capped = message.length > EVENT_MESSAGE_MAX
        ? `${
          message.slice(0, EVENT_MESSAGE_MAX)
        }\n[… truncated by agentflow at ${EVENT_MESSAGE_MAX} chars …]`
        : message;
      publish({
        kind: typeof ev.kind === "string" && ev.kind
          ? ev.kind
          : toOperator
          ? "escalation"
          : "handoff",
        from: typeof ev.from === "string" ? ev.from : undefined,
        to: to === undefined || (Array.isArray(to) && !to.length) ? "*" : to,
        message: capped,
        refs: strings(ev.refs),
        key: typeof ev.key === "string" && ev.key ? ev.key : undefined,
        block: block || undefined,
      });
      if (block) {
        found.blocked = capped;
        const writer = typeof ev.from === "string" && ev.from ? ev.from : "*";
        let pending = unclaimedBlocks.get(task.id);
        if (!pending) unclaimedBlocks.set(task.id, pending = new Map());
        pending.set(writer, capped);
      }
    }
    return found;
  });

/**
 * How a delivered event reaches a prompt. `refs` are printed, never fetched:
 * a reader that cares follows them, and one that does not pays for a path
 * instead of a file.
 */
const renderEvent = (ev: TaskEventRecord): string => {
  const head = `- ${ev.from ?? "system"} · ${ev.kind}: ${ev.message}`;
  return ev.refs?.length ? `${head}\n  refs: ${ev.refs.join("  ")}` : head;
};

/**
 * Delivery mid-turn. A prompt carries what had been published when it was
 * built; anything after that used to wait for the turn to end, and `urgent`,
 * which kills the turn and pays for it again, was the only way to say it
 * sooner. Instead each running agent node gets an inbox on the workspace mount,
 * and a post-tool-use hook in the container (image/af-inbox.mjs) hands its
 * contents to the agent after its next tool call.
 *
 * The hook's offset file is the acknowledgement. Only what it moved past was
 * shown; whatever is left when the turn ends reaches the node's next prompt,
 * which is why the inbox never advances a session cursor itself.
 *
 * In memory, keyed by task and node: it describes turns this process started,
 * and a turn the daemon did not see end has no hook output to account for that
 * the next prompt will not cover again.
 */
interface OpenInbox {
  node: WorkflowNode;
  /** whose announcements this node's thread already holds; see selectEvents */
  speakers: ReadonlySet<string>;
  /** the newest seq the prompt was built from; the inbox carries only what is newer */
  floor: number;
}
const inboxes = new Map<string, Map<string, OpenInbox>>();

const inboxBase = (taskId: string, node: string) => `${stateDir()}/ws/${taskId}/inbox/${node}`;

const clearInbox = (base: string) => {
  for (const f of [".jsonl", ".offset"]) {
    try {
      Deno.removeSync(base + f);
    } catch { /* not there */ }
  }
  try {
    Deno.removeSync(`${base}.lock`, { recursive: true });
  } catch { /* not there */ }
};

const deliverTo = (taskId: string, id: string, box: OpenInbox, ev: TaskEventRecord) => {
  if (ev.seq <= box.floor || !selectEvents([ev], box.node, box.speakers).length) return;
  try {
    Deno.writeTextFileSync(
      `${inboxBase(taskId, id)}.jsonl`,
      JSON.stringify({ seq: ev.seq, text: renderEvent(ev) }) + "\n",
      { append: true, create: true },
    );
  } catch {
    // the next prompt carries it instead
  }
};

/** offer a just-published event to every agent turn of this task still running */
export const feedInbox = (task: TaskRecord, ev: TaskEventRecord) => {
  // urgent is delivered by cutting the turn and starting it again with the
  // event in the prompt; a hook that showed it to the turn being cut would
  // mark it heard, and the restart would leave it out
  if (ev.urgent) return;
  for (const [id, box] of inboxes.get(task.id) ?? []) deliverTo(task.id, id, box, ev);
};

/**
 * Start taking events for a turn whose prompt was built from everything up to
 * `floor`. Anything published between that and now is put in at once, so
 * nothing falls in the gap between building the prompt and opening this.
 */
const openInbox = (
  task: TaskRecord,
  node: WorkflowNode,
  speakers: ReadonlySet<string>,
  floor: number,
  events: (since: number) => TaskEventRecord[],
) => {
  const base = inboxBase(task.id, node.id);
  try {
    Deno.mkdirSync(`${stateDir()}/ws/${task.id}/inbox`, { recursive: true });
  } catch {
    return; // no inbox: the next prompt is the only delivery, as before
  }
  clearInbox(base);
  const box: OpenInbox = { node, speakers, floor };
  let open = inboxes.get(task.id);
  if (!open) inboxes.set(task.id, open = new Map());
  open.set(node.id, box);
  for (const ev of events(floor)) deliverTo(task.id, node.id, box, ev);
};

/** the seqs the hook has shown this turn so far, read without closing anything */
const peekInbox = (task: TaskRecord, node: string): number[] =>
  inboxes.get(task.id)?.has(node) ? shownBy(inboxBase(task.id, node)) : [];

const shownBy = (base: string): number[] => {
  const shown: number[] = [];
  try {
    const offset = Number.parseInt(Deno.readTextFileSync(`${base}.offset`), 10) || 0;
    const data = Deno.readFileSync(`${base}.jsonl`).subarray(0, offset);
    for (const line of new TextDecoder().decode(data).split("\n")) {
      if (!line) continue;
      const seq = JSON.parse(line).seq;
      if (typeof seq === "number") shown.push(seq);
    }
  } catch {
    // never fired, or nothing to show
  }
  return shown;
};

/** stop taking events for this turn, and return the seqs its hook showed it */
const closeInbox = (task: TaskRecord, node: string): number[] => {
  const open = inboxes.get(task.id);
  if (!open?.delete(node)) return [];
  if (!open.size) inboxes.delete(task.id);
  const base = inboxBase(task.id, node);
  const shown = shownBy(base);
  clearInbox(base);
  return shown;
};

/**
 * Record the node process's pid inside the container so a cancel can kill the
 * real process. Killing the local `docker exec` client does not signal the
 * remote process — it keeps running, detached, and a later resume would then
 * contend with it on the same claude session.
 */
const withPidfile = (pidfile: string, cmd: string[]) => [
  "sh",
  "-c",
  'echo $$ > "$1"; shift; exec "$@"',
  "sh",
  pidfile,
  ...cmd,
];

/**
 * Kill a pid and everything below it. Walks /proc rather than calling pkill/ps:
 * the task image has neither, and killing only the pid leaves the agent's own
 * subprocesses orphaned and still running.
 *
 * Takes the pid, not the pidfile it was recorded in. Reading the file here is
 * what let a stopped turn keep running: the pidfile lives on the workspace bind
 * mount and the visit's own cleanup unlinks it, so `cat` inside the container
 * raced a `Deno.remove` on the host that had a full `docker exec` startup of a
 * head start. It lost every time, the script read an empty pid and exited 0
 * reporting nothing, and the agent went on billing — measured once at 255M
 * tokens over the 2h47m before the operator's quota ran out.
 */
const KILL_TREE = `
p=$1; [ -n "$p" ] || exit 0
targets=$p; queue=$p; depth=0
while [ -n "$queue" ] && [ $depth -lt 12 ]; do
  depth=$((depth+1)); next=
  for d in /proc/[0-9]*; do
    [ -r "$d/status" ] || continue
    ppid=
    while read -r k v _; do case $k in PPid:) ppid=$v; break;; esac; done < "$d/status"
    for q in $queue; do
      if [ "$ppid" = "$q" ]; then
        pid=\${d#/proc/}; targets="$targets $pid"; next="$next $pid"
      fi
    done
  done
  queue=$next
done
kill $targets 2>/dev/null
sleep 2
kill -9 $targets 2>/dev/null
exit 0`;

const killNodeProcess = (container: string, pid: string): Promise<void> =>
  new Deno.Command("docker", {
    args: ["exec", container, "sh", "-c", KILL_TREE, "sh", pid],
    stdout: "null",
    stderr: "null",
  }).output().then(() => {}).catch(() => {});

/**
 * The pid of a node's turn, read from the host side of the workspace mount.
 * Synchronous on purpose: the callers run as finalizers, and the one that
 * deletes this file is the next finalizer along.
 */
const turnPid = (taskId: string, node: string, visit: number): string => {
  try {
    return Deno.readTextFileSync(`${stateDir()}/ws/${taskId}/${scratchFile("pid", node, visit)}`)
      .trim();
  } catch {
    // the turn never got as far as recording one, or its cleanup already ran
    return "";
  }
};

/** kill this node's turn inside the container; resolves once it is gone */
const killTurn = (container: string, taskId: string, node: string, visit: number) => {
  const pid = turnPid(taskId, node, visit);
  return pid ? killNodeProcess(container, pid) : Promise.resolve();
};

/**
 * Per-visit scratch files on the workspace mount, named here because both sides
 * of that mount build the paths and they drifted once already: the pidfile went
 * from per-node to per-visit and the wedge watchdog kept probing the old name,
 * so the check that exists to tell a stuck turn from a slow one read `cat` on a
 * path that never existed and answered "gone" every time — killing healthy nodes
 * that were merely quiet inside a long build. Callers add their own prefix,
 * `/ws/<id>` from inside the container and `<stateDir>/ws/<id>` from the host.
 */
export const scratchFile = (kind: "pid" | "reply", node: string, visit: number) =>
  `.${kind}-${node}-${visit}`;

/**
 * Kill whatever this task left running in its container, for the paths that
 * cannot name it: a stop, a teardown, a daemon shutdown.
 *
 * Deliberately not the pidfiles. They are per-visit and the visit deletes its
 * own on the way out, so a sweep that reads them finds nothing precisely when
 * it matters — the process that outlives its turn is the one no file points at
 * any more. Everything in a task container belongs to the task, so the sweep is
 * everything but pid 1 (docker's init, or on containers started before --init
 * the `sleep infinity` itself), the sleep that keeps the container up, which
 * names itself in KEEPALIVE_PID, and this shell, which would otherwise kill
 * itself before the SIGKILL pass.
 */
/** pid of the process that keeps a task container up, on containers started with --init */
const KEEPALIVE_PID = "/run/af-keepalive.pid";

export const killTaskProcesses = async (container: string) => {
  await new Deno.Command("docker", {
    args: [
      "exec",
      container,
      "sh",
      "-c",
      `self=$$
keep=$(cat ${KEEPALIVE_PID} 2>/dev/null)
targets=
for d in /proc/[0-9]*; do
  pid=\${d#/proc/}
  [ "$pid" = 1 ] && continue
  [ "$pid" = "$self" ] && continue
  [ "$pid" = "$keep" ] && continue
  targets="$targets $pid"
done
kill $targets 2>/dev/null
sleep 2
kill -9 $targets 2>/dev/null
exit 0`,
    ],
    stdout: "null",
    stderr: "null",
  }).output().catch(() => {});
};

// Outputs beyond this size are not injected into prompts verbatim — that
// bloats the context and the bill. The template var then carries excerpts
// plus a pointer at the file.
const INJECT_LIMIT = 4000;

/**
 * A node's output goes to the refs directory when something will actually reach
 * for it: it is too big to inline in a prompt, or it is being announced and the
 * announcement cannot carry the whole thing.
 *
 * It used to be written unconditionally, on the reasoning that an event's shape
 * is a brief message pointing at where the detail lives, so a ref that existed
 * only above 4KB would be a ref that usually wasn't there. That holds for an
 * output the message truncates. It does not hold for `ROUTE: idle` — the
 * message already contains every byte, and a poll node inside a watch loop was
 * leaving a 20-byte file behind on every lap, for as long as the task lived.
 */
const recordOutput = (
  task: TaskRecord,
  nodeId: string,
  visit: number,
  text: string,
  /** what the stream will say about this output, or undefined if nothing will */
  announcement: string | undefined,
): Effect.Effect<{ inline: string; ref?: string }, never> =>
  Effect.gen(function* () {
    // compared flattened, because that is the shape the message quotes it in.
    // The exact text with its newlines is still on the record and still what
    // {{thisNode}} injects; what is being decided here is only whether a reader
    // of the event has anywhere left to go.
    const spoken = announcement?.includes(text.trim().replace(/\s+/g, " ")) ?? true;
    if (text.length <= INJECT_LIMIT && spoken) return { inline: text };
    const hostDir = `${stateDir()}/ws/${task.id}/refs`;
    const file = `${nodeId}-${visit}.txt`;
    const path = `/ws/${task.id}/refs/${file}`;
    const written = yield* Effect.promise(() =>
      Deno.mkdir(hostDir, { recursive: true })
        .then(() => Deno.writeTextFile(`${hostDir}/${file}`, text))
        .then(() => true, () => false)
    );
    const ref = written ? path : undefined;
    if (text.length <= INJECT_LIMIT) return { inline: text, ref };
    if (!ref) return { inline: text.slice(0, INJECT_LIMIT), ref };
    return {
      inline: `${text.slice(0, 1500)}
[… output truncated: ${text.length} chars total. Full output saved to ${path} — inspect it with rg/sed/tail as needed …]
${text.slice(-1500)}`,
      ref,
    };
  });

/**
 * What a node's completion says on the stream. Brief on purpose: the label and
 * a sentence or two, with the whole output one ref away. A schema node already
 * writes the sentence — its `summary` field exists to be the first thing the
 * next agent reads — so use it; anything else gets the head of its output.
 */
const briefOutput = (outcome: string, data: unknown, text: string): string => {
  const said = (data as Record<string, unknown> | undefined)?.summary;
  if (typeof said === "string" && said.trim()) return `${outcome} — ${said.trim()}`;
  const head = text.trim().replace(/\s+/g, " ").slice(0, 400);
  return head ? `${outcome} — ${head}${text.trim().length > 400 ? "…" : ""}` : outcome;
};

/**
 * Where a wait node parks, and for how long. The deadline is absolute so a host
 * that slept through it wakes up already due, and the attempt counter lives on
 * the task so the backoff survives the park being rebuilt every lap.
 */
const planPark = (task: TaskRecord, node: WorkflowNode): WaitState => {
  const spec = node.wait ?? {};
  const now = Date.now();
  task.waitAttempts ??= {};
  const arrivedWith = task.runs.at(-1)?.status;
  if (arrivedWith && spec.after?.resetOn?.includes(arrivedWith)) task.waitAttempts[node.id] = 0;
  const attempt = task.waitAttempts[node.id] ?? 0;
  return {
    node: node.id,
    reason: spec.ask ? "human" : spec.on?.length ? "event" : "timer",
    since: new Date(now).toISOString(),
    until: spec.after ? new Date(now + backoffMs(spec.after, attempt)).toISOString() : undefined,
    attempt,
    ask: spec.ask,
  };
};

/** how a resolved wait reads on the board and in the next agent's events */
const describeWake = (wait: WaitState, label: string): string => {
  const waited = formatDuration(Date.now() - new Date(wait.since).getTime());
  const by = wait.resolvedBy ?? "unknown";
  return `${label} — woke on ${by} after ${waited} parked${
    wait.reason === "human" ? "" : ` (${wait.reason})`
  }`;
};

/**
 * Where one scope of the graph keeps its resume point and its park. The graph
 * as a whole uses the task's own fields; each branch of a fork gets a slot
 * backed by its entry in the fork's checkpoint, so concurrent branches never
 * write over each other's position or park.
 */
interface Slot {
  cp(): WorkflowCheckpoint | undefined;
  setCp(cp: WorkflowCheckpoint | undefined): void;
  wait(): WaitState | undefined;
  setWait(wait: WaitState | undefined): void;
  /**
   * Set inside a shared-workspace fork: the snapshot taken when the fork
   * started. Every branch run records it and nothing snapshots per node, because
   * concurrent jj or git snapshots of one checkout race each other, and the
   * tree is not supposed to change until the join anyway.
   */
  shared?: Snapshot;
}

const taskSlot = (task: TaskRecord): Slot => ({
  cp: () => task.checkpoint,
  setCp: (cp) => {
    task.checkpoint = cp;
  },
  wait: () => task.wait,
  setWait: (wait) => {
    task.wait = wait;
  },
});

/** what every scope of one run of the workflow shares */
interface RunCtx {
  task: TaskRecord;
  cb: EngineCallbacks;
  container: string;
  cwd: string;
  /** per node, visits across every run of the task, so history is never overwritten */
  visits: Map<string, number>;
  /** per node, visits in this run only, which is what maxVisits budgets */
  runCounts: Map<string, number>;
}

/** what running one node came to */
type Step =
  | { kind: "route"; from: string; label: string }
  /** the operator cancelled the turn: run the same node again */
  | { kind: "again" }
  | { kind: "waiting" };

/** how a scope of the graph ended */
type ScopeEnd =
  | { kind: "end"; result: "succeeded" | "failed" }
  /** a branch took an edge into its join, or ran out of edges */
  | { kind: "exit"; from: string; label: string }
  | { kind: "waiting" };

type EngineError = ExecError | WorkflowError;

export const runWorkflow = (
  task: TaskRecord,
  cb: EngineCallbacks,
): Effect.Effect<"succeeded" | "failed" | "waiting", EngineError> =>
  Effect.gen(function* () {
    yield* installHarness(task);
    const visits = new Map<string, number>();
    // continue visit numbering across revives so history is never overwritten
    for (const r of task.runs) {
      visits.set(r.node, Math.max(visits.get(r.node) ?? 0, r.visit));
    }
    task.outputs ??= {};
    task.data ??= {};
    task.ending = undefined;
    task.sessions ??= {};
    task.cursors ??= {};
    // records written before sessions were keyed carried a single task session
    if (task.session && !task.sessions.coder) {
      task.sessions.coder = { id: task.session, started: true };
    }
    const ctx: RunCtx = {
      task,
      cb,
      container: task.container!,
      cwd: task.cwd!,
      visits,
      // maxVisits budgets this run only; a revive gets a fresh allowance
      runCounts: new Map(),
    };

    const start = task.checkpoint?.node ?? task.workflow.start ?? task.workflow.nodes[0]?.id;
    if (!start) {
      task.checkpoint = undefined;
      return "failed";
    }
    const end = yield* runGraph(ctx, taskSlot(task), undefined, start);
    if (end.kind === "waiting") return "waiting";
    // only a branch has a join to exit into; validation keeps one out of the top level
    if (end.kind === "exit") return "failed";
    return end.result;
  });

/**
 * Walk the graph from `startId` until it ends, parks, or, inside a fork's
 * branch, takes an edge into `exit` (the branch's join). A branch that runs out
 * of edges, or takes one to a terminal, also exits: the join is the only way
 * out of a branch, so whatever label it stopped on is its result.
 */
const runGraph = (
  ctx: RunCtx,
  slot: Slot,
  exit: string | undefined,
  startId: string,
): Effect.Effect<ScopeEnd, EngineError> =>
  Effect.gen(function* () {
    let currentId = startId;
    while (true) {
      // re-read every iteration: the workflow can be edited mid-run, and a
      // rerun can move the checkpoint while we were between nodes
      const wf = ctx.task.workflow;
      const raw = wf.nodes.find((n) => n.id === currentId);
      if (!raw) return yield* new WorkflowError({ message: `unknown node "${currentId}"` });
      const node = normalizeNode(raw);

      /**
       * A host hold in front of this node is spent once the graph reaches the
       * node: getting here means it was admitted. Peel it off, so the node (or
       * the fork, whose branches keep their own parks) sees only its own park,
       * as it stood when the host stepped in. What a hold was answered with is
       * never a node's result.
       */
      const hold = slot.wait();
      if (isHostHold(hold) && hold.node === node.id) {
        const own = hold.beneath;
        slot.setWait(own && (own.node === node.id || node.exec === "fork") ? own : undefined);
      }

      const step: Step = node.exec === "fork"
        ? yield* runFork(ctx, slot, node)
        : yield* stepNode(ctx, slot, node);
      if (step.kind === "waiting") return { kind: "waiting" };
      if (step.kind === "again") continue;

      const edge = wf.edges.find((e) => e.from === step.from && (e.when ?? "ok") === step.label);
      if (exit !== undefined && (!edge || edge.to === exit || edge.to.startsWith("@"))) {
        return { kind: "exit", from: step.from, label: step.label };
      }
      if (!edge || edge.to.startsWith("@")) {
        slot.setCp(undefined);
        const at = `${step.from} ended on "${step.label}"`;
        if (edge) {
          const result = edge.to === "@succeeded" ? "succeeded" : "failed";
          ctx.task.ending = { node: step.from, label: step.label, message: `${at} → ${edge.to}` };
          return { kind: "end", result };
        }
        const success = wf.successLabels ?? ["ok", "approve"];
        const result = success.includes(step.label) ? "succeeded" : "failed";
        const out = wf.edges.filter((e) => e.from === step.from);
        // A node with edges, none of them carrying the label it produced, ended
        // the run without the graph saying so — sometimes on purpose (only "ok"
        // routed), sometimes a label nothing expected. Either way it is said,
        // because saying nothing is how a task dies with an empty error and
        // has to be reconstructed from its runs.
        const unrouted = out.length > 0 && result === "failed";
        ctx.task.ending = {
          node: step.from,
          label: step.label,
          unrouted: unrouted || undefined,
          message: unrouted
            ? `${at}, and no edge from ${step.from} carries that label (it routes ` +
              `${out.map((e) => `"${e.when ?? "ok"}" → ${e.to}`).join(", ")}); with no ` +
              `success label (${success.join(", ")}) to fall back on, the task failed`
            : `${at}, which has no edge out; ${
              result === "succeeded"
                ? "a success label"
                : `not a success label (${success.join(", ")})`
            }`,
        };
        return { kind: "end", result };
      }
      currentId = edge.to;
    }
  });

/** run one node and say where that leaves the graph; routing is the caller's */
const stepNode = (
  ctx: RunCtx,
  slot: Slot,
  node: WorkflowNode,
): Effect.Effect<Step, EngineError> =>
  Effect.gen(function* () {
    const { task, cb, container, cwd, visits, runCounts } = ctx;
    const wf = task.workflow;
    const route = (label: string): Step => ({ kind: "route", from: node.id, label });

    if (node.exec === "reduce") return yield* runReduce(ctx, slot, node);
    if (node.exec === "join") {
      return yield* new WorkflowError({
        message:
          `join "${node.id}" was reached without its fork; a join only runs when its fork's branches arrive`,
      });
    }
    const visit = (visits.get(node.id) ?? 0) + 1;
    const ceiling = node.maxVisits ?? 10;
    const runCount = (runCounts.get(node.id) ?? 0) + 1;
    if (ceiling !== 0 && runCount > ceiling) {
      return yield* new WorkflowError({
        message: `node "${node.id}" exceeded maxVisits (${ceiling})`,
      });
    }

    // checkpoint before executing: a stop mid-node resumes at this node
    slot.setCp({ node: node.id });

    /**
     * A wait node runs no process. Its two states are parked — persist what it
     * is waiting for and hand the fiber back, which is what lets a task idle
     * for weeks at no cost — and resolved, where whatever woke it becomes the
     * outcome label and the graph routes on it like any other.
     */
    if (node.exec === "wait") {
      const held = slot.wait();
      const parked = held?.node === node.id ? held : undefined;
      if (!parked?.resolved) {
        slot.setWait(parked ?? planPark(task, node));
        return { kind: "waiting" } as const;
      }
      const label = parked.resolved;
      slot.setWait(undefined);
      visits.set(node.id, visit);
      runCounts.set(node.id, runCount);
      const output = describeWake(parked, label);
      task.outputs[node.id] = output;
      cb.emitNode({
        node: node.id,
        visit,
        status: label,
        startedAt: parked.since,
        finishedAt: new Date().toISOString(),
        output,
      });
      cb.publish({
        kind: "wake",
        from: node.id,
        to: "*",
        key: `output:${node.id}`,
        message: output,
      });
      return route(label);
    }

    /**
     * A park in front of this node has been answered. Usually the answer is
     * "run it" and the park is simply spent. An escalation the operator
     * answered with a label is different: they did the node's job by hand,
     * so its edges are followed on that label and the node does not run.
     */
    const pending = slot.wait();
    if (pending?.node === node.id && pending.resolved !== undefined) {
      const answered = pending;
      slot.setWait(undefined);
      if (
        answered.reason === "blocked" && answered.resolved !== undefined &&
        answered.resolved !== PROCEED
      ) {
        const label = answered.resolved;
        visits.set(node.id, visit);
        runCounts.set(node.id, runCount);
        const output = `${label} — set by the operator; ${node.id} did not run this visit`;
        task.outputs[node.id] = output;
        cb.emitNode({
          node: node.id,
          visit,
          status: label,
          startedAt: answered.since,
          finishedAt: new Date().toISOString(),
          output,
        });
        cb.publish({
          kind: "output",
          from: node.id,
          to: "*",
          key: `output:${node.id}`,
          message: output,
        });
        return route(label);
      }
    }

    /**
     * Money and slots are the caller's to know about. A refusal here is not a
     * failure — the node has not run — so the task parks in front of it and
     * comes back when the window rolls or a slot frees.
     */
    const denied = cb.admit(node);
    if (denied) {
      slot.setWait(holdInFront(slot.wait(), {
        node: node.id,
        reason: denied.reason,
        since: new Date().toISOString(),
        until: denied.until,
        ask: denied.message,
      }));
      return { kind: "waiting" } as const;
    }

    visits.set(node.id, visit);
    runCounts.set(node.id, runCount);

    const snapshot = slot.shared ?? (yield* snapshotCommit(task));
    const run: NodeRun = {
      node: node.id,
      visit,
      status: "running",
      startedAt: new Date().toISOString(),
      output: "",
      ...snapshot,
    };

    const nodeAbort = new AbortController();
    const releaseAbort = cb.onNodeStart(node.id, nodeAbort);

    const sessionKey = node.session ?? "none";
    const persistent = isAgentExec(node.exec) && sessionKey !== "none";
    const agent = resolveAgent(node, wf, task.request);
    let session = persistent ? task.sessions[sessionKey] : undefined;
    if (persistent && !session) {
      session = task.sessions[sessionKey] = {
        // claude is told the id; codex reports the one it chose, so its thread
        // has no id here until the first turn has run
        id: node.exec === "codex" ? undefined : crypto.randomUUID(),
        started: false,
        nodes: [],
        spend: { costUsd: 0, apiMs: 0 },
      };
    }
    // records written before the thread tracked who had spoken on it: the
    // nodes sharing this key that already have runs behind them are the ones
    if (session && !session.nodes) {
      session.nodes = [...new Set(task.runs.map((r) => r.node))].filter((id) => {
        const other = wf.nodes.find((n) => n.id === id);
        return other && normalizeNode(other).session === sessionKey;
      });
    }

    /**
     * A revisit gets only the delta; the thread already has the task. What
     * counts as a revisit is per node and not per session, because the two
     * came apart the moment a node joined a thread another node had opened:
     * `polish` and `ship` were follow-ups on their very first visit, so both
     * had to set `followUp` to the entire brief just to have it delivered
     * once — which then re-sent that brief on every later visit, for the life
     * of the pull request.
     *
     * `run` is optional only because wait nodes have nothing to run, and
     * those returned above.
     */
    const returning = Boolean(session?.started) && (session?.nodes?.includes(node.id) ?? false);
    const delta = returning && node.followUp !== undefined;
    const tpl = (delta ? node.followUp : node.run) ?? "";

    /**
     * On a delta turn, another node's output is worth sending only if it
     * landed since this node last ran — everything older is already in the
     * thread, and re-sending it hides which half of the prompt is new. A
     * loop back from a failed gate would otherwise hand the implementer the
     * review it already acted on. The current run is not in `task.runs` yet,
     * so this index is the previous visit.
     *
     * Only on delta turns: a full `run` template is the whole scaffold, and
     * a cold-session node re-reading it has no thread to have seen anything
     * in, so every reference it names has to arrive.
     */
    const lastRunOf = (id: string) => task.runs.findLastIndex((r) => r.node === id);
    const fresh = <T>(source: Record<string, T>): Record<string, T> => {
      if (!delta) return source;
      const since = lastRunOf(node.id);
      return Object.fromEntries(
        Object.entries(source).filter(([id]) => lastRunOf(id) > since),
      ) as Record<string, T>;
    };

    const templated = templateRoots(tpl);
    const pointed = session
      ? pointHeld(
        { ...baseVars(task), ...fresh(task.outputs) },
        templated,
        task,
        session,
        (id) => {
          const other = wf.nodes.find((n) => n.id === id);
          return other !== undefined && normalizeNode(other).session === sessionKey;
        },
      )
      : { vars: { ...baseVars(task), ...fresh(task.outputs) }, sent: [] };
    const vars = pointed.vars;

    // whatever the last node published lands on the stream before this one's
    // prompt is built, which is the whole handoff: an agent emits mid-turn
    // and the next node reads it here
    yield* drainOutbox(task, cb.publish, cb.request);

    /**
     * Events addressed to this node. A persistent thread was told everything
     * up to its cursor and still has it, so it gets only what arrived since;
     * a cold session has been told nothing, so it gets the lot, every visit.
     *
     * The cursor advances at send time, not on success: the block is in the
     * session transcript the moment the turn starts, so an interrupted turn
     * must not be handed the same events again as though they were new.
     */
    let eventBlock = "";
    let delivered: TaskEventRecord[] = [];
    // everything the selection below can see; the inbox takes what comes after
    const floor = task.seq;
    const listening = isAgentExec(node.exec) && (node.events ?? node.notes) !== false;
    if (listening) {
      delivered = persistent
        ? takeSessionEvents(
          task,
          sessionKey,
          node,
          wf.nodes.map(normalizeNode),
          session?.nodes ?? [],
          cb.events,
        )
        : selectEvents(cb.events(0), node);
      /**
       * An announcement of a node whose output this prompt already renders
       * through its template says the same thing twice: Polish names
       * {{review.remarks}} and would otherwise also get the review's verdict
       * as an event. The template is the author asking for that output in
       * that place, so it wins; the event still counts as delivered.
       */
      const shown = delivered.filter((ev) =>
        !(ev.from && ev.key === `output:${ev.from}` && templated.has(ev.from) &&
          (ev.from in vars || ev.from in fresh(task.data)))
      );
      if (shown.length) {
        eventBlock = "\n\n[events] published by the rest of this task, oldest first. Nothing " +
          `behind a\nref has been fetched for you; what this task's agents write for each ` +
          `other is\nunder /ws/${task.id}/refs.\n` + shown.map(renderEvent).join("\n");
      }
      delivered = shown;
    }

    // Only on a full turn, like the map below: this is a standing fact about
    // the node, and a thread that has been told it once still has it. A node
    // whose session is cold is told every visit, because that thread has not.
    // meta is not a node's output, so it is never "fresh": a follow-up that
    // asks for {{meta.pr}} wants the value, whenever it was recorded
    const rendered = assemblePrompt(
      task,
      node,
      tpl,
      vars,
      { ...fresh(task.data), meta: task.meta ?? {} },
      eventBlock,
      delta,
      // the map is a fact about the graph, not the node: a thread that was
      // shown it under Implement still has it when Ship joins
      !session?.started,
      roleLine(task.workflow, node.id, session),
    );
    run.prompt = rendered.slice(0, 16 * 1024);
    // in the thread from here on, whether or not the turn finishes
    if (session) { for (const id of pointed.sent) hold(session, id, task.outputRefs![id].visit); }
    if (delivered.length) {
      run.events = [delivered[0].seq, delivered.at(-1)!.seq];
      run.received = delivered.map((ev) => ev.seq);
    }
    cb.emitNode({ ...run });
    if (listening) {
      openInbox(
        task,
        node,
        persistent ? new Set([node.id, ...(session?.nodes ?? [])]) : new Set([node.id]),
        floor,
        cb.events,
      );
    }

    // Nix reads modified tracked files straight from the worktree, so only
    // paths the previous node created need staging for this node's gates to
    // see them — but a file nix cannot see fails the build with no visible
    // cause, and after the first pass this is a stat walk costing a few
    // milliseconds. Only under jj, where that index is a prop the engine put
    // there: a git worktree's index is the agent's own staging area, and
    // what goes into it is the agent's call.
    // Not inside a shared fork: the fork staged once for all of its branches,
    // and concurrent `git add` in one checkout fight over the index lock.
    for (const c of slot.shared ? [] : checkouts(task).filter((c) => c.vcs === "jj")) {
      yield* dockerExec(container, c.dir, ["git", "add", "-A"]).pipe(Effect.ignore);
    }

    /**
     * Per visit, not per node. Cancelling a node kills its process tree
     * through a fire-and-forget `docker exec` that reads this file and, two
     * seconds later, sends SIGKILL — while the engine has already looped round
     * and started the node again. Sharing one path per node meant that second
     * signal read the *new* run's pid and killed it, so every urgent interject
     * cancelled the turn it was meant to interrupt and then failed its
     * replacement. A stale kill now finds a pid that is already gone.
     */
    const pidfile = `/ws/${task.id}/${scratchFile("pid", node.id, visit)}`;
    /**
     * Per visit, like the pidfile, and for a milder version of the same
     * reason: a retried visit reading the previous one's file would take a
     * reply that was already rejected as this one's answer.
     */
    const lastMessage = `/ws/${task.id}/${scratchFile("reply", node.id, visit)}`;
    if (session) {
      // an idle compaction already writing to this thread finishes first
      const pending = compacting.get(compactKey(task, sessionKey));
      if (pending) yield* Effect.promise(() => pending.catch(() => {}));
      // History only, no `to`: it is a note about the bill, for the operator.
      // Addressed to every agent, it reached them a visit late, because this
      // turn's events were already taken, and told them nothing they could act on.
      const cold = coldResume(session);
      if (cold) cb.publish({ kind: "control", from: "agentflow", node: node.id, message: cold });
    }
    const copilotInfo = node.exec === "copilot" ? yield* copilotModel(agent.model) : undefined;
    const copilot = node.exec === "copilot" ? copilotTurn(agent, copilotInfo) : undefined;
    const turnAgent = copilot?.agent ?? agent;
    const baseCmd = node.exec === "shell"
      ? ["sh", "-c", rendered]
      : agentCmd(task, node, turnAgent, {
        // a thread that exists is continued; one that does not is opened
        // under the id claude was given, or left for codex to name
        ...(session?.started ? { resume: session.id } : { open: session?.id }),
        lastMessage,
      });
    // both at send time rather than on success, for the same reason the event
    // cursor advances there: the turn is in the session transcript the moment
    // it starts, so an interrupted node must not be handed the whole brief
    // again as though the thread had never heard it
    //
    // A codex thread with no id has not been created yet, so nothing can be
    // resumed: it stays unstarted until the turn names it below, and a turn
    // that dies first leaves the next visit opening a thread with the whole
    // brief instead of sending a follow-up into a thread that never existed.
    if (session?.id !== undefined) joinThread(session, node.id);

    const nodeEnv = { ...turnEnv(task, node, agent), ...copilot?.env };

    // the in-container process must die with the cancel, not just the client
    nodeAbort.signal.addEventListener(
      "abort",
      () => void killTurn(container, task.id, node.id, visit),
      { once: true },
    );

    // full transcript on disk for the dashboard's "everything" mode
    const logDir = `${stateDir()}/logs/${task.id}`;
    yield* Effect.promise(() => Deno.mkdir(logDir, { recursive: true }));
    const logFile = yield* Effect.promise(() =>
      Deno.open(`${logDir}/${node.id}-${visit}.log`, {
        create: true,
        write: true,
        truncate: true,
      })
    );
    const logEnc = new TextEncoder();
    /**
     * What the hook showed mid-turn, put on the run as it happens rather than
     * when the turn ends: a note handed over after a tool call read as never
     * delivered for as long as the turn went on, which for a long turn is
     * hours. Checked at most every few seconds, on output, since a hook only
     * fires after a tool call and a tool call always produces some.
     */
    let peekedAt = 0;
    const notePeeked = () => {
      if (Date.now() - peekedAt < 3000) return;
      peekedAt = Date.now();
      const have = new Set(run.received ?? []);
      const fresh = peekInbox(task, node.id).filter((seq) => !have.has(seq));
      if (!fresh.length) return;
      run.received = [...run.received ?? [], ...fresh];
      cb.emitNode({ ...run });
    };
    const onChunk = (chunk: string) => {
      notePeeked();
      // emitLog is also how the watchdog learns this run is still talking; a
      // turn producing nothing at all for half an hour is the only visible
      // difference between wedged and slow
      cb.emitLog(node.id, chunk);
      try {
        logFile.writeSync(logEnc.encode(chunk));
      } catch {
        // transcript file is best-effort
      }
    };

    // no timeout unless one was asked for — tasks may legitimately run for
    // days; interject/stop are the operator's levers for stuck runs
    const timeoutMin = node.timeoutMin ?? task.request.nodeTimeoutMin;
    const runOnce = (args: string[], prompt: string) => {
      const input = node.exec === "claude"
        ? claudeInput(prompt, agent, (res) => {
          const k = (n?: number) => n === undefined ? "?" : `${Math.round(n / 1000)}k`;
          const jobs = `${res.jobs} background job${res.jobs === 1 ? "" : "s"}`;
          cb.publish({
            kind: "control",
            from: "agentflow",
            node: node.id,
            message: res.error
              ? `compacting "${node.id}" while it waited on ${jobs} failed (${res.error}); ` +
                `it carries on uncompacted`
              : `compacted "${node.id}" while it waited on ${jobs}, before its prompt cache ` +
                `expired: ${k(res.before)} → ${k(res.after)} tokens` +
                (res.costUsd ? `, $${res.costUsd.toFixed(2)}` : ""),
          });
        })
        : isAgentExec(node.exec)
        ? promptInput(prompt)
        : undefined;
      const exec_ = dockerExec(
        container,
        cwd,
        withPidfile(pidfile, args),
        onChunk,
        nodeAbort.signal,
        nodeEnv,
        input,
      );
      return timeoutMin
        ? exec_.pipe(
          Effect.timeoutFail({
            duration: `${timeoutMin} minutes`,
            onTimeout: () =>
              new WorkflowError({ message: `node "${node.id}" timed out after ${timeoutMin}m` }),
          }),
        )
        : exec_;
    };

    /**
     * A reply that misses its schema is malformed, not failed: the same
     * session is told exactly what was wrong and asked for the object
     * again. Each correction REPLACES the previous reply rather than being
     * appended to it — that is only sound because the contract makes the
     * object self-contained. The old last-line convention appended, so
     * correcting a bad verdict line returned a bare verdict and silently
     * dropped the review it belonged to.
     */
    const contract = node.outcome;
    /**
     * Read once per turn and immediately: the path is per visit, so what is
     * there belongs to the turn that just ended, and a correction overwrites
     * it. Absent when the turn was killed before it could write.
     */
    const takeLastMessage = () =>
      Effect.promise(() =>
        Deno.readTextFile(`${stateDir()}/ws/${task.id}/${scratchFile("reply", node.id, visit)}`)
          .catch(() => undefined)
      );
    /**
     * Set as soon as a drain finds this turn escalated and blocked. Drained
     * inside the turn as well as after it so a schema node that stopped to ask
     * for help is not then asked twice more for the JSON it was never going to
     * have.
     */
    let blocked: string | undefined;
    /**
     * The turn's reply, or a notice saying there was none. The notice goes on
     * the live stream too, since a node whose output is a notice can still
     * route on a fallback and look like it simply decided something.
     */
    const replyOrNotice = (r: ExecResult, lastMessage: string | undefined) => {
      const reply = summarize(node, r, lastMessage);
      if (reply !== undefined) return reply;
      const notice = noReply(node, task, visit);
      onChunk(`\n${notice}\n`);
      return notice;
    };
    const drainTurn = Effect.gen(function* () {
      yield* drainOutbox(task, cb.publish, cb.request);
      const mine = claimBlock(task.id, node.id);
      if (mine !== undefined) blocked = mine;
    });
    const nodeExec = Effect.gen(function* () {
      let r = yield* runOnce(baseCmd, rendered);
      // Copilot checks its token before anything else, so a rejected one ends
      // the turn at once with a message that suggests logging in, which
      // nobody can do here. Say what to do instead, where the operator reads.
      if (
        node.exec === "copilot" && r.code !== 0 &&
        /could not be validated|authenticat|401|Bad credentials/i.test(r.output.slice(0, 4000))
      ) {
        onChunk(
          `\n[agentflow] copilot rejected its GitHub token: it may have expired or been ` +
            `revoked. Write a new one to ${COPILOT_TOKEN} (or COPILOT_GITHUB_TOKEN on the ` +
            `daemon) and resume the task; every start, resume and wake rereads it.\n`,
        );
      }
      yield* drainTurn;
      // what the usage parsers read: every invocation's events, corrections included
      let ledger = r.ledger;
      let summary = replyOrNotice(r, yield* takeLastMessage());
      // The thread codex opened for itself, learned only now. Recorded before
      // any early return, so a node that failed its gate still resumes the
      // conversation it had rather than starting one that has never heard of
      // the work it is being asked to fix.
      // r.head, not r.output: the announcement is the first line of the
      // stream and the tail is capped, so a turn longer than the cap had
      // already thrown it away by the time this ran.
      if (session && node.exec === "codex") {
        session.id ??= extractSessionId(node, r.head);
        if (session.id !== undefined) joinThread(session, node.id);
      }
      if (!contract || contract.kind !== "schema" || r.code !== 0) {
        return { code: r.code, ledger, summary, data: undefined, label: undefined };
      }

      // only an agent can be asked to try again; a shell node's output is
      // whatever the command printed, so it gets one shot and the fallback
      const retries = isAgentExec(node.exec) ? contract.retries ?? 2 : 0;
      // the schema first, then whatever rule it cannot express
      const checked = (c: ReturnType<typeof checkSchema>): ReturnType<typeof checkSchema> => {
        if (c.errors.length || !contract.check) return c;
        const fn = CHECKS[contract.check.fn];
        const extra = fn
          ? fn(c.data, contract.check.input ? task.data[contract.check.input] : undefined)
          : [`unknown check "${contract.check.fn}"`];
        return extra.length ? { ...c, errors: extra } : c;
      };
      let check = checked(checkSchema(contract, summary));
      for (
        let attempt = 1;
        check.errors.length && attempt <= retries && !nodeAbort.signal.aborted && r.code === 0 &&
        blocked === undefined && usageRefusal(r.ledger) === undefined;
        attempt++
      ) {
        onChunk(
          `\n[agentflow] node "${node.id}" reply did not satisfy its output contract:\n` +
            check.errors.map((e) => `  - ${e}`).join("\n") +
            `\n[agentflow] requesting correction (${attempt}/${retries})\n`,
        );
        // The id the session already knows beats re-deriving it, and beats it
        // for claude too, which was handed its id rather than announcing one.
        // Falling back to the head rather than the tail for the same reason as
        // above: a node with no persistent session only ever said it up front.
        // Copilot says its id only at the end, which is in the tail.
        const sid = session?.id ?? extractSessionId(node, r.head) ??
          extractSessionId(node, r.ledger);
        const correction = `Your previous reply did not satisfy the output contract:
${check.errors.map((e) => `  - ${e}`).join("\n")}

Reply again with the COMPLETE JSON object. This correction replaces your
entire previous reply, so send every field — not only the ones that were
wrong. Output the object and nothing else.`;
        // No thread flag on the fallback, deliberately: without an id there is
        // no conversation to correct, so the turn is the whole prompt again
        // with the complaint on the end rather than a bare demand for JSON.
        const prompt = sid ? correction : rendered + "\n\n" + correction;
        const retry = yield* runOnce(
          agentCmd(
            task,
            node,
            turnAgent,
            sid ? { resume: sid, lastMessage } : { lastMessage },
          ),
          prompt,
        );
        r = retry;
        yield* drainTurn;
        ledger = (ledger + retry.ledger).slice(-LEDGER_CAP);
        summary = replyOrNotice(retry, yield* takeLastMessage());
        check = checked(checkSchema(contract, summary));
      }
      return { code: r.code, ledger, summary, data: check.data, label: check.label };
    });

    const res = yield* nodeExec.pipe(
      // a stop or a timeout interrupts the fiber, which kills the local
      // `docker exec` client but leaves the process inside the container
      // running — it must die too, or a resume contends with it. Awaited, so
      // the pidfile cleanup below cannot outrun it and a task that reads
      // "stopped" has actually stopped.
      Effect.onInterrupt(() => Effect.promise(() => killTurn(container, task.id, node.id, visit))),
      Effect.ensuring(Effect.sync(() => {
        releaseAbort();
        // what the hook showed this turn is in the thread, whatever became of it
        const heard = closeInbox(task, node.id);
        if (heard.length) {
          run.received = [...new Set([...run.received ?? [], ...heard])];
          if (persistent) {
            task.heard ??= {};
            task.heard[sessionKey] = [...task.heard[sessionKey] ?? [], ...heard];
          }
        }
        try {
          logFile.close();
        } catch {
          // already closed
        }
        // one file per visit would otherwise accumulate for the life of a
        // watch loop; the workspace is a bind mount, so the host can drop it
        const ws = `${stateDir()}/ws/${task.id}`;
        Deno.remove(`${ws}/${scratchFile("pid", node.id, visit)}`).catch(() => {});
        Deno.remove(`${ws}/${scratchFile("reply", node.id, visit)}`).catch(() => {});
      })),
    );

    // again after the turn, so what this node published is on the stream
    // before anything routes off its result — including for the last node of
    // a graph, which has no next iteration to drain it
    yield* drainTurn;

    // a validated object reads far better than its json, both in the
    // dashboard and when injected into the next node's prompt
    const summary = res.data !== undefined ? renderData(res.data) : res.summary;
    const records: TurnRecords = {
      copilot: node.exec === "copilot"
        ? {
          shutdowns: yield* Effect.promise(() =>
            readCopilotUsage(task, res.ledger, session?.id, run.startedAt)
          ),
          window: copilotInfo?.promptLimit,
        }
        : undefined,
      codex: node.exec === "codex"
        ? yield* Effect.promise(() =>
          readCodexRecord(task, session?.id ?? extractSessionId(node, res.ledger))
        )
        : undefined,
    };

    // operator interrupted this node: re-run it (undelivered notes and the
    // cold-session note block reach the re-run's prompt)
    if (nodeAbort.signal.aborted) {
      const llm = isAgentExec(node.exec)
        ? extractLlm(
          node,
          res.ledger,
          agent.model,
          session,
          records,
        )
        : undefined;
      // The thread did take this turn. Left at the turn before, its clock has
      // the re-run report a cache that expired hours ago. A turn cut before
      // the model answered used no cache, so it moves nothing.
      if (llm?.contextTokens !== undefined) noteTurn(session, node, visit, agent, llm);
      cb.emitNode({
        ...run,
        status: "cancelled",
        finishedAt: new Date().toISOString(),
        exitCode: res.code,
        output: summary,
        llm,
      });
      return { kind: "again" } as const;
    }

    /**
     * The account's usage limit cut the turn off. Parked in front of this same
     * node until the window resets, then it runs again on the same thread,
     * told why its last turn stopped short. Nothing routes on a refusal.
     */
    let refusal = isAgentExec(node.exec)
      ? usageRefusal(res.ledger, Date.now(), records.codex?.resetsAt)
      : undefined;
    if (refusal && node.exec === "copilot") {
      refusal = usageRefusal(res.ledger, Date.now(), yield* copilotReset);
    }
    if (refusal) {
      cb.emitNode({
        ...run,
        status: "limited",
        finishedAt: new Date().toISOString(),
        exitCode: res.code,
        output: refusal.message,
        llm: noteTurn(
          session,
          node,
          visit,
          agent,
          extractLlm(
            node,
            res.ledger,
            agent.model,
            session,
            records,
          ),
        ),
      });
      cb.publish({
        kind: "control",
        from: "agentflow",
        to: node.id,
        message: `Your last turn here was cut off by the account's usage limit ` +
          `(${refusal.message}), possibly in the middle of a tool call. Check the ` +
          `workspace's VCS status before going on, then continue where you left off.`,
      });
      slot.setWait(holdInFront(slot.wait(), {
        node: node.id,
        reason: "usage",
        since: new Date().toISOString(),
        until: refusal.until,
        ask: `usage limit: ${refusal.message}; runs again after ` +
          // a monthly quota can be weeks out, where a time alone reads as today
          refusal.until.slice(
            Date.parse(refusal.until) - Date.now() < 86_400_000 ? 11 : 0,
            16,
          ).replace("T", " ") + " UTC",
      }));
      return { kind: "waiting" } as const;
    }

    /**
     * The node said it cannot go on. Whatever it replied is a description of
     * being stuck, not a result, so nothing routes on it and nothing announces
     * it: the task parks in front of this same node, which runs again — the
     * same thread, if it has one — once the operator answers.
     */
    if (blocked !== undefined) {
      cb.emitNode({
        ...run,
        status: "blocked",
        finishedAt: new Date().toISOString(),
        exitCode: res.code,
        output: summary,
        llm: node.exec === "shell" ? undefined : noteTurn(
          session,
          node,
          visit,
          agent,
          extractLlm(
            node,
            res.ledger,
            agent.model,
            session,
            records,
          ),
        ),
      });
      slot.setWait({
        node: node.id,
        reason: "blocked",
        since: new Date().toISOString(),
        ask: blocked,
      });
      return { kind: "waiting" } as const;
    }

    const pattern = res.code === 0 && contract?.kind === "pattern"
      ? patternLabel(contract, summary)
      : undefined;
    const outcome = res.code !== 0
      ? "fail"
      : !contract
      ? "ok"
      : contract.kind === "schema"
      ? res.label ?? contract.fallback ?? "fail"
      : pattern?.label ?? contract.fallback ?? "fail";
    // routing on a fallback is a guess, and a silent one is indistinguishable
    // from the contract working — say it where the operator reads the node
    if (pattern?.miss) {
      onChunk(
        `\n[agentflow] node "${node.id}" outcome contract did not match: ${pattern.miss}\n` +
          `[agentflow] routing on the fallback label "${outcome}"\n`,
      );
    }
    /**
     * Every node announces what it produced, unless its author said not to.
     * Wiring a template var was the only way a node learned what another had
     * done, so anything the graph's author didn't think to connect went
     * nowhere — the coordination problem the stream exists to fix, left in
     * place for the outputs that matter most.
     *
     * The message stays short and the output rides behind the ref, which is
     * what makes broadcasting-by-default affordable at all. Keyed per node,
     * so an agent arriving in round five reads where review landed rather
     * than all five rounds of it — and a watch loop on its four hundredth lap
     * delivers one line, not four hundred. Template vars keep their job: news
     * is pushed, but a node acting on one specific field still pulls it —
     * {{review.blocking}} is a work order, not an announcement.
     *
     * `announce: false` is for a node whose result is only how the graph
     * routes. Nothing downstream reads `ROUTE: idle`, so the line it costs in
     * every later prompt buys nothing — and with no announcement there is
     * nothing for a ref to be the detail of, so the output stops being
     * written to the refs directory too.
     */
    const announcement = node.announce === false
      ? undefined
      : briefOutput(outcome, res.data, summary);
    // Only nodes that ran something reach here — a wait node never does, so a
    // watch loop ticking for weeks does not pay for this on every lap.
    for (const { repo, undone } of yield* guardRepoRemotes(task)) {
      cb.publish({
        kind: "control",
        from: "agentflow",
        to: "*",
        message: `a container edited ${repo}'s git remotes, which its workspace ` +
          `shares with the operator's repo; put back: ${undone.join("; ")}`,
        urgent: true,
      });
    }
    const recorded = yield* recordOutput(task, node.id, visit, summary, announcement);
    keepOutput(task, node.id, visit, summary, recorded);
    // the thread wrote it, so it holds it
    if (session) hold(session, node.id, visit);
    if (res.data !== undefined) task.data[node.id] = res.data;
    if (announcement !== undefined) {
      cb.publish({
        kind: contract?.kind === "schema" ? "verdict" : "output",
        from: node.id,
        to: "*",
        key: `output:${node.id}`,
        message: announcement,
        refs: recorded.ref ? [recorded.ref] : undefined,
      });
    }

    cb.emitNode({
      ...run,
      status: outcome,
      finishedAt: new Date().toISOString(),
      exitCode: res.code,
      output: summary,
      data: res.data,
      llm: node.exec === "shell" ? undefined : noteTurn(
        session,
        node,
        visit,
        agent,
        extractLlm(
          node,
          res.ledger,
          agent.model,
          session,
          records,
        ),
      ),
    });

    // so the host sees the agent's files immediately, from the operator's own
    // repo: jj snapshots the working copy on any command, git has to be asked.
    // Not inside a shared fork, where the tree must not change and concurrent
    // snapshots of one checkout would race; the join checks it once instead.
    for (const c of slot.shared ? [] : checkouts(task)) {
      if (c.vcs === "git") yield* snapshotOne(task, c);
      else yield* dockerExec(container, c.dir, ["jj", "st"]).pipe(Effect.ignore);
    }

    return route(outcome);
  });

/**
 * A reduce node: deterministic, instant, and no process. Inputs marked optional
 * ("tally?") count only when they ran after the newest required input, because
 * otherwise they are left over from an earlier round: the Delphi vote skips its
 * cross-exam when the blind round is unanimous, and must not then count the
 * previous round's ballots.
 */
const runReduce = (ctx: RunCtx, slot: Slot, node: WorkflowNode): Effect.Effect<Step, EngineError> =>
  Effect.gen(function* () {
    const { task, cb, visits, runCounts } = ctx;
    const wf = task.workflow;
    const visit = (visits.get(node.id) ?? 0) + 1;
    const ceiling = node.maxVisits ?? 10;
    const runCount = (runCounts.get(node.id) ?? 0) + 1;
    if (ceiling !== 0 && runCount > ceiling) {
      return yield* new WorkflowError({
        message: `node "${node.id}" exceeded maxVisits (${ceiling})`,
      });
    }
    slot.setCp({ node: node.id });
    visits.set(node.id, visit);
    runCounts.set(node.id, runCount);
    const startedAt = new Date().toISOString();

    const spec = node.reduce!;
    const reducer = REDUCERS[spec.fn];
    if (!reducer) return yield* new WorkflowError({ message: `unknown reducer "${spec.fn}"` });
    const lastRun = (id: string) =>
      task.runs.findLastIndex((r) =>
        r.node === id && r.status !== "running" && r.status !== "cancelled"
      );
    const required = spec.inputs.filter((i) => !i.endsWith("?"));
    const newest = Math.max(-1, ...required.map(lastRun));
    const inputs = spec.inputs.map((raw) => {
      const id = raw.replace(/\?$/, "");
      const stale = raw.endsWith("?") && lastRun(id) <= newest;
      return { id, data: stale ? undefined : task.data[id] };
    });
    const res = reducer(wf, inputs, spec.options);
    const summary = renderData(res.data);
    const announcement = node.announce === false
      ? undefined
      : briefOutput(res.label, res.data, summary);
    const recorded = yield* recordOutput(task, node.id, visit, summary, announcement);
    keepOutput(task, node.id, visit, summary, recorded);
    task.data[node.id] = res.data;
    if (announcement !== undefined) {
      cb.publish({
        kind: "verdict",
        from: node.id,
        to: "*",
        key: `output:${node.id}`,
        message: announcement,
        refs: recorded.ref ? [recorded.ref] : undefined,
      });
    }
    cb.emitNode({
      node: node.id,
      visit,
      status: res.label,
      startedAt,
      finishedAt: new Date().toISOString(),
      output: summary,
      data: res.data,
    });
    return { kind: "route", from: node.id, label: res.label } as const;
  });

/**
 * Whether a park can be retried by simply trying again, rather than waiting on
 * someone. Admission parks re-check themselves on the way in; a usage park
 * would only be refused again before its window resets.
 */
const retryable = (w: WaitState) =>
  w.reason === "budget" || w.reason === "slot" || w.reason === "disk" ||
  (w.reason === "usage" && w.until !== undefined && Date.parse(w.until) <= Date.now());

/**
 * Run a fork: every branch at once, each as its own walk of the graph that ends
 * when it takes an edge into the join, then the join. Branches are child fibers
 * of this one, so stopping the task stops all of them, and a join that has
 * already decided (an "any" or a quorum) interrupts the ones still going.
 *
 * Each branch keeps its resume point and its park in the fork's checkpoint, and
 * one that finished keeps its result there, so a stop and resume mid-fork
 * reruns only what had not finished.
 *
 * A branch that parks does not stop its siblings. The fork parks once nothing
 * is running and something is parked, surfacing the earliest park as the
 * task's; answering it resumes the fork, and any other parked branch surfaces
 * in turn.
 */
const runFork = (ctx: RunCtx, slot: Slot, fork: WorkflowNode): Effect.Effect<Step, EngineError> =>
  Effect.gen(function* () {
    const { task, cb, visits, runCounts } = ctx;
    const wf = task.workflow;
    const scope = forkScopes(wf).get(fork.id);
    const joinRaw = scope && wf.nodes.find((n) => n.id === scope.join);
    if (!scope || !joinRaw) {
      return yield* new WorkflowError({ message: `fork "${fork.id}" has no join to close it` });
    }
    const join = normalizeNode(joinRaw);
    const heads = scope.branches.map((b) => b.head);

    const saved = slot.cp();
    const resuming = saved?.node === fork.id && saved.branches !== undefined;
    let branches: Record<string, BranchState>;
    let snapshot: Snapshot;
    if (resuming) {
      branches = saved.branches!;
      for (const h of heads) branches[h] ??= {};
      const last = [...task.runs].reverse().find((r) => r.node === fork.id);
      snapshot = slot.shared ?? { commit: last?.commit, commits: last?.commits };
    } else {
      const visit = (visits.get(fork.id) ?? 0) + 1;
      const ceiling = fork.maxVisits ?? 10;
      const runCount = (runCounts.get(fork.id) ?? 0) + 1;
      if (ceiling !== 0 && runCount > ceiling) {
        return yield* new WorkflowError({
          message: `node "${fork.id}" exceeded maxVisits (${ceiling})`,
        });
      }
      visits.set(fork.id, visit);
      runCounts.set(fork.id, runCount);
      branches = Object.fromEntries(heads.map((h) => [h, {}]));
      if (slot.shared) snapshot = slot.shared;
      else {
        snapshot = yield* snapshotCommit(task);
        // staged once here for every branch: see the same step in stepNode
        for (const c of checkouts(task).filter((c) => c.vcs === "jj")) {
          yield* dockerExec(ctx.container, c.dir, ["git", "add", "-A"]).pipe(Effect.ignore);
        }
      }
      const now = new Date().toISOString();
      cb.emitNode({
        node: fork.id,
        visit,
        status: "ok",
        startedAt: now,
        finishedAt: now,
        output: `started ${heads.length} branches at once: ${heads.join(", ")}`,
        ...snapshot,
      });
    }
    slot.setCp({ node: fork.id, branches });

    // the park this fork surfaced last time, now answered, goes back to its branch
    const surfaced = slot.wait();
    if (surfaced) {
      for (const h of heads) {
        const b = branches[h];
        if (b.wait && b.wait.node === surfaced.node && b.wait.since === surfaced.since) {
          branches[h] = { cp: b.cp, wait: surfaced };
          slot.setWait(undefined);
        }
      }
      // An answered usage park speaks for the account, not one branch: a poke
      // after a banked reset means every branch the limit stopped can go, not
      // only the one that happened to surface. Two reviewers refused together
      // otherwise took a poke each.
      if (surfaced.reason === "usage" && surfaced.resolved !== undefined) {
        for (const h of heads) {
          const b = branches[h];
          if (b.wait?.reason === "usage" && b.wait.resolved === undefined) {
            branches[h] = {
              cp: b.cp,
              wait: { ...b.wait, resolved: surfaced.resolved, resolvedBy: surfaced.resolvedBy },
            };
          }
        }
      }
    }

    const branchSlot = (head: string): Slot => ({
      cp: () => branches[head].cp,
      setCp: (cp) => {
        const b = branches[head];
        if (!b.done) branches[head] = { cp, wait: b.wait };
      },
      wait: () => branches[head].wait,
      setWait: (wait) => {
        const b = branches[head];
        if (!b.done) branches[head] = { cp: b.cp, wait };
      },
      shared: snapshot,
    });

    const runBranch = (head: string): Effect.Effect<ScopeEnd, EngineError> =>
      Effect.gen(function* () {
        const s = branchSlot(head);
        const held = s.wait();
        // still parked on someone: it stays parked rather than running the node again
        if (held && held.resolved === undefined && !retryable(held)) {
          const node = wf.nodes.find((n) => n.id === held.node);
          if (node && normalizeNode(node).exec !== "wait") return { kind: "waiting" } as const;
        }
        const end = yield* runGraph(ctx, s, scope.join, s.cp()?.node ?? head);
        if (end.kind === "exit") {
          branches[head] = {
            done: {
              label: end.label,
              node: end.from,
              output: task.outputs[end.from],
              data: task.data[end.from],
            },
          };
        }
        return end;
      });

    const spec = join.join ?? { fork: fork.id };
    const policy = spec.wait ?? "all";
    const accept = spec.accept ?? wf.successLabels ?? ["ok", "approve"];
    const accepted = () =>
      heads.filter((h) => {
        const d = branches[h].done;
        return d !== undefined && accept.includes(d.label);
      }).length;
    const unfinished = () => heads.filter((h) => !branches[h].done).length;
    const need = policy === "all" ? heads.length : policy === "any" ? 1 : policy.quorum;
    const decided = () =>
      policy === "all"
        ? unfinished() === 0
        : accepted() >= need || accepted() + unfinished() < need;

    if (!decided()) {
      const results = yield* Queue.unbounded<[string, Either.Either<ScopeEnd, EngineError>]>();
      const fibers = new Map<string, Fiber.RuntimeFiber<void>>();
      for (const h of heads.filter((h) => !branches[h].done)) {
        const fiber = yield* Effect.fork(
          Effect.either(runBranch(h)).pipe(Effect.flatMap((r) => Queue.offer(results, [h, r]))),
        );
        fibers.set(h, fiber as Fiber.RuntimeFiber<void>);
      }
      let failure: EngineError | undefined;
      for (let left = fibers.size; left > 0; left--) {
        const [h, r] = yield* Queue.take(results);
        fibers.delete(h);
        if (Either.isLeft(r)) {
          failure = r.left;
          break;
        }
        if (decided()) break;
      }
      if (fibers.size) {
        // decided early, or a branch failed: the rest stop where they are
        yield* Fiber.interruptAll(fibers.values());
        const cut = new Set<string>();
        for (const h of fibers.keys()) {
          for (const id of scope.branches.find((b) => b.head === h)!.nodes) cut.add(id);
          branches[h] = { done: { label: "cancelled", node: h } };
        }
        for (const run of task.runs.filter((r) => r.status === "running" && cut.has(r.node))) {
          cb.emitNode({ ...run, status: "cancelled", finishedAt: new Date().toISOString() });
        }
      }
      if (failure) return yield* Effect.fail(failure);
    }

    if (!decided()) {
      const parked = heads
        .map((h) => branches[h].wait)
        .filter((w): w is WaitState => w !== undefined)
        .sort((a, b) => a.since.localeCompare(b.since));
      if (!parked.length) {
        return yield* new WorkflowError({
          message: `fork "${fork.id}" stopped with branches neither finished nor parked`,
        });
      }
      slot.setWait(parked[0]);
      return { kind: "waiting" } as const;
    }

    // --- the join
    const visit = (visits.get(join.id) ?? 0) + 1;
    const ceiling = join.maxVisits ?? 10;
    const runCount = (runCounts.get(join.id) ?? 0) + 1;
    if (ceiling !== 0 && runCount > ceiling) {
      return yield* new WorkflowError({
        message: `node "${join.id}" exceeded maxVisits (${ceiling})`,
      });
    }
    visits.set(join.id, visit);
    runCounts.set(join.id, runCount);
    const startedAt = new Date().toISOString();

    const results: Record<string, BranchResult> = {};
    for (const h of heads) {
      const d = branches[h].done;
      if (d) results[h] = d;
    }
    // "all" asks only that the branches finish: any label a branch routes into
    // the join is a result (a panel where every reviewer requests changes is a
    // verdict, not a failure), so it fails only when none of them got anywhere.
    // "any" and a quorum count the accepted labels, which is what they are for.
    const finished = heads.filter((h) => {
      const d = branches[h].done;
      return d !== undefined && d.label !== "fail" && d.label !== "cancelled";
    }).length;
    let label = (policy === "all" ? finished > 0 : accepted() >= need) ? "ok" : "fail";
    const data: JoinData = { label, branches: results, order: heads };
    const notes: string[] = [];
    // only the outermost shared fork took the snapshot, so only it checks it
    if (!slot.shared && (fork.fork?.workspace ?? "shared") === "shared") {
      const after = yield* snapshotCommit(task);
      const same = (snapshot.commit ?? null) === (after.commit ?? null) &&
        JSON.stringify(snapshot.commits ?? {}) === JSON.stringify(after.commits ?? {});
      if (!same && (snapshot.commit || snapshot.commits)) {
        label = "fail";
        notes.push(
          `the workspace changed while the branches of "${fork.id}" were running (${
            heads.join(", ")
          }), ` +
            `but a shared fork is read-only: its branches run at once in one checkout, and an edit ` +
            `from one of them lands under the others mid-turn`,
        );
      }
    }
    if (label !== "fail" && spec.classify) {
      const classify = CLASSIFIERS[spec.classify];
      if (!classify) {
        return yield* new WorkflowError({ message: `unknown classifier "${spec.classify}"` });
      }
      const c = classify(data, wf);
      label = c.label;
      Object.assign(data, c.extra ?? {});
    }
    data.label = label;

    const text = [
      ...notes,
      ...heads.map((h) => {
        const d = results[h];
        if (!d) return `- ${h}: did not finish`;
        const said = (d.data as Record<string, unknown> | undefined)?.summary;
        const gist = (typeof said === "string" ? said : d.output ?? "").trim().replace(/\s+/g, " ");
        return `- ${h}${d.node !== h ? ` (${d.node})` : ""}: ${d.label}${
          gist ? ` — ${gist.slice(0, 300)}` : ""
        }`;
      }),
    ].join("\n");
    for (const note of notes) {
      cb.publish({ kind: "control", from: "agentflow", to: "*", node: join.id, message: note });
    }
    const announcement = join.announce === false ? undefined : briefOutput(label, undefined, text);
    const recorded = yield* recordOutput(task, join.id, visit, text, announcement);
    keepOutput(task, join.id, visit, text, recorded);
    task.data[join.id] = data;
    if (announcement !== undefined) {
      cb.publish({
        kind: "output",
        from: join.id,
        to: "*",
        key: `output:${join.id}`,
        message: announcement,
        refs: recorded.ref ? [recorded.ref] : undefined,
      });
    }
    cb.emitNode({
      node: join.id,
      visit,
      status: label,
      startedAt,
      finishedAt: new Date().toISOString(),
      output: text,
      data,
    });
    return { kind: "route", from: join.id, label } as const;
  });
