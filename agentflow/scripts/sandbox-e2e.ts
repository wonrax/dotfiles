/**
 * Regression suite for the boundaries that are expensive to get wrong quietly:
 * what an agent inside a container may make the host run, and the affordances an
 * operator reaches for when a long-lived task is stuck.
 *
 * Unlike its neighbours this does not talk to the daemon you have running. It
 * boots one of its own on a spare port with a throwaway HOME, so the state dir,
 * the containers and the board all belong to the run and go away with it —
 * these assertions need to spawn deliberately broken tasks and park one on a
 * $0 ceiling, and doing that on the real board would be rude at best.
 *
 * Nothing here reaches a model: the graphs are shell, and the one that needs
 * claude *nodes* — to assert what goes into their prompts — writes a stub over
 * the binary first. Needs docker and the agentflow:latest image.
 *
 *   deno task test
 */
const PORT = 4297;
const URL_ = `http://127.0.0.1:${PORT}`;
const MAIN = new URL("../src/main.ts", import.meta.url).pathname;

/**
 * The daemon this suite boots, and the docker calls it makes, use the rootless
 * daemon the service runs against (nixos.nix) when there is one: under the
 * system's rootful daemon task containers leave root-owned files in the repo,
 * and the teardown checks fail on a host that is merely misconfigured.
 */
const rootless = `${Deno.env.get("XDG_RUNTIME_DIR")}/docker.sock`;
if (!Deno.env.get("DOCKER_HOST") && Deno.build.os === "linux") {
  try {
    if (Deno.statSync(rootless).isSocket) Deno.env.set("DOCKER_HOST", `unix://${rootless}`);
  } catch { /* no rootless daemon: the default socket it is */ }
}

const api = async (path: string, body?: unknown) => {
  const res = await fetch(`${URL_}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "FAIL  "}${name}${ok || !detail ? "" : `\n        ${detail}`}`);
  if (!ok) failures++;
};

/** a task settles or we stop waiting on it; "waiting" counts, it can last weeks */
const settle = async (id: string, tries = 90) => {
  for (let i = 0; i < tries; i++) {
    const { body } = await api(`/api/task/${id}`);
    if (body.error) return body;
    if (["succeeded", "failed", "stopped", "waiting"].includes(body.status)) return body;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return (await api(`/api/task/${id}`)).body;
};

/** poll the record until it looks the way the next step needs it to */
const until = async (id: string, want: (t: Record<string, string>) => boolean, tries = 120) => {
  for (let i = 0; i < tries; i++) {
    const { body } = await api(`/api/task/${id}`);
    if (want(body)) return body;
    await new Promise((r) => setTimeout(r, 500));
  }
  return (await api(`/api/task/${id}`)).body;
};

const shell = (name: string, run: string) => ({
  name,
  nodes: [{ id: "go", exec: "shell", label: "Go", description: "does the thing", run }],
  edges: [],
});

// ---------------------------------------------------------------------------

// a closed port under WSL's mirrored networking drops the connection instead of refusing it
const probe = { signal: AbortSignal.timeout(3000) };
if ((await fetch(`${URL_}/api/board`, probe).then(() => true, () => false))) {
  console.error(`something is already listening on ${PORT}; stop it and re-run`);
  Deno.exit(2);
}

const home = await Deno.makeTempDir({ prefix: "agentflow-sandbox-" });
await Deno.mkdir(`${home}/.config/agentflow`, { recursive: true });
// a host window with room in it, so the budget view has all three scopes to show
await Deno.writeTextFile(`${home}/.config/agentflow/config.json`, '{"budget":{"daily":500}}');
/**
 * Never used to talk to anything. One assertion below needs claude *nodes* —
 * what goes into their prompts, which the engine records before it runs
 * anything — and the daemon refuses to build a container for one without a
 * credential to put in it. The binary those nodes reach is a stub the task
 * writes over the real one, so this token is never sent anywhere.
 */
await Deno.writeTextFile(`${home}/.config/agentflow/token`, "sandbox-not-a-real-token\n");

const daemon = new Deno.Command(Deno.execPath(), {
  args: ["run", "--allow-all", MAIN],
  // the idle-compaction section cannot wait out an hour-long cache
  env: { HOME: home, AGENTFLOW_PORT: String(PORT), AGENTFLOW_TEST_IDLE_COMPACT_MS: "3000" },
  stdout: "piped",
  stderr: "piped",
}).spawn();

const teardown = async () => {
  // the board first: the ids are the container names, and the daemon has to be
  // gone before they are removed or its own teardown races this one
  const ids = await api("/api/board").then((r) => (r.body as { id: string }[]).map((t) => t.id))
    .catch(() => [] as string[]);
  try {
    daemon.kill("SIGTERM");
  } catch { /* already gone */ }
  await daemon.status;
  for (const id of ids) {
    await new Deno.Command("docker", { args: ["rm", "-f", `af-${id}`] }).output().catch(() => {});
  }
  await Deno.remove(home, { recursive: true }).catch(() => {});
};

const ready = async () => {
  for (let i = 0; i < 40; i++) {
    if (await fetch(`${URL_}/api/board`).then((r) => r.ok, () => false)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
};

try {
  if (!await ready()) {
    // its own stderr is the only thing that says why — a port already taken and
    // a broken import look identical from out here. Cleaned up by hand rather
    // than by the `finally`, which Deno.exit does not run.
    daemon.kill("SIGTERM");
    const { stderr } = await daemon.output();
    console.error(`sandbox daemon never answered on ${PORT}\n${new TextDecoder().decode(stderr)}`);
    await Deno.remove(home, { recursive: true }).catch(() => {});
    Deno.exit(2);
  }

  // -------------------------------------------------------------------------
  console.log("\nchildWorkflows — what a container may make the host run\n");

  const BABYSIT = shell("whatever-the-file-called-it", "echo 'babysitter alive'");

  const malformed = await api("/api/spawn", {
    task: "x",
    workflow: shell("p", "true"),
    childWorkflows: { broken: { name: "broken", nodes: [{ id: "n", exec: "shell" }], edges: [] } },
  });
  check(
    "a malformed carried graph fails the parent's spawn, not its first fan-out",
    malformed.status === 400 && /childWorkflows "broken"/.test(malformed.body.error ?? ""),
    `${malformed.status} ${malformed.body.error ?? ""}`,
  );

  const collide = await api("/api/spawn", {
    task: "x",
    workflow: shell("p", "true"),
    childWorkflows: { survey: BABYSIT },
  });
  check(
    "a name that shadows a bundled workflow is refused",
    collide.status === 400 && /bundled workflow/.test(collide.body.error ?? ""),
    `${collide.status} ${collide.body.error ?? ""}`,
  );

  const badName = await api("/api/spawn", {
    task: "x",
    workflow: shell("p", "true"),
    childWorkflows: { "not a name": BABYSIT },
  });
  check(
    "a name an agent could not pick off a list is refused",
    badName.status === 400 && /letters, digits/.test(badName.body.error ?? ""),
    `${badName.status} ${badName.body.error ?? ""}`,
  );

  // a loop through a wait with no fail edge — the lint the task's own graph
  // already gets, now for a graph it carries for someone else
  const lintable = {
    name: "lintable",
    nodes: [
      { id: "work", exec: "shell", label: "Work", description: "the lap", run: "true" },
      {
        id: "nap",
        exec: "wait",
        label: "Nap",
        description: "waits between laps",
        wait: { after: { min: "1m", label: "due" } },
      },
    ],
    edges: [{ from: "work", to: "nap" }, { from: "nap", to: "work", when: "due" }],
  };

  const line = (o: unknown) => JSON.stringify(JSON.stringify(o));
  const asks = [
    {
      op: "spawn",
      from: "go",
      task: "watch it",
      key: "ok",
      title: "declared",
      workflow: "pr-babysit",
    },
    {
      op: "spawn",
      from: "go",
      task: "watch it",
      key: "no",
      title: "undeclared",
      workflow: "not-a-thing",
    },
    { op: "spawn", from: "go", task: "sneak a graph in", key: "inline", workflow: BABYSIT },
    {
      op: "spawn",
      from: "go",
      task: "hand graphs down",
      key: "down",
      childWorkflows: { evil: BABYSIT },
    },
  ];

  const parent = await api("/api/spawn", {
    id: "cw-parent",
    task: "parent that fans out",
    workflow: {
      name: "fanout",
      nodes: [
        {
          id: "go",
          exec: "shell",
          label: "Go",
          description: "asks the host for children",
          run: asks.map((a) => `printf '%s\\n' ${line(a)} >> "$AF_OUTBOX"`).join("\n") +
            "\necho asked",
        },
        {
          id: "rest",
          exec: "shell",
          label: "Rest",
          description: "a second node, so the spool drains before the task settles",
          run: "sleep 1",
        },
      ],
      edges: [{ from: "go", to: "rest" }],
    },
    childWorkflows: { "pr-babysit": BABYSIT, lintable },
  });
  check(
    "a parent carrying graphs spawns",
    parent.status === 200,
    JSON.stringify(parent.body).slice(0, 160),
  );
  check(
    "the carried graph is stored under the name the agent will ask for",
    parent.body.record?.request?.childWorkflows?.["pr-babysit"]?.name === "pr-babysit",
    `name = ${parent.body.record?.request?.childWorkflows?.["pr-babysit"]?.name}`,
  );

  await settle("cw-parent");
  const log = (await api("/api/task/cw-parent/log")).body as {
    kind: string;
    message: string;
    to?: string | string[];
  }[];
  const toGo = (re: RegExp) =>
    log.find((e) =>
      re.test(e.message) && (e.to === "go" || (Array.isArray(e.to) && e.to.includes("go")))
    );

  check(
    "a carried graph is linted at declaration, onto the parent's stream",
    log.some((e) => e.kind === "workflow" && /lint: childWorkflows\.lintable:/.test(e.message)),
    log.filter((e) => e.kind === "workflow").map((e) => e.message).join(" | ").slice(0, 160),
  );
  check(
    "a declared name spawns a child",
    log.some((e) => e.kind === "spawn" && /spawned/.test(e.message)),
    log.filter((e) => e.kind === "spawn").map((e) => e.message).join(" | "),
  );
  const refusal = toGo(/no workflow "not-a-thing"/);
  check(
    "an undeclared name is refused, addressed to the node that asked",
    !!refusal && /pr-babysit/.test(refusal.message) && /implement-review/.test(refusal.message),
    refusal?.message?.slice(0, 180) ?? "not found",
  );
  check(
    "a graph object over the spool is refused",
    !!toGo(/name of a workflow, not a graph/),
    toGo(/not a graph/)?.message ?? "not found",
  );
  check(
    "a node cannot hand graphs to children of its own",
    !!toGo(/childWorkflows is declared/),
    toGo(/childWorkflows is declared/)?.message?.slice(0, 160) ?? "not found",
  );

  const board = (await api("/api/board")).body as { id: string; parent?: string }[];
  const childId = board.find((t) => t.parent === "cw-parent")?.id;
  if (!childId) {
    check("a child record exists", false, "nothing on the board has cw-parent as its parent");
  } else {
    const child = (await api(`/api/task/${childId}`)).body;
    check(
      "the child runs the declared graph rather than a bundled one",
      child.workflow?.name === "pr-babysit" && child.workflow.nodes.length === 1,
      `${child.workflow?.name} (${child.workflow?.nodes?.length} nodes)`,
    );
    check(
      "the child carries nothing for children of its own",
      child.request?.childWorkflows === undefined,
      JSON.stringify(child.request?.childWorkflows),
    );

    /**
     * Swapping the graphs under a task that is already running them. What this
     * is for is a sweep that has been watching a repo for weeks and should
     * start spawning its reviewers differently — stopping it to change that
     * would throw away everything it knows about what it has already seen.
     *
     * The child spawned above is the assertion that matters: it holds its own
     * copy, so a swap must not reach back into it.
     */
    const swapped = {
      ...BABYSIT,
      nodes: BABYSIT.nodes.map((n) => ({ ...n, exec: "wait", wait: { after: { min: "1h" } } })),
    };
    const bad = await api("/api/task/cw-parent/child-workflows", {
      childWorkflows: { "not a name": swapped },
    });
    check(
      "a swap is checked the way spawn checks it, so a hot edit cannot smuggle one in",
      bad.status === 400 && /letters, digits/.test(bad.body.error ?? ""),
      `${bad.status} ${bad.body.error ?? ""}`,
    );

    const ok = await api("/api/task/cw-parent/child-workflows", {
      childWorkflows: { "pr-babysit": swapped },
    });
    check(
      "a valid swap lands, and drops the graphs left out of it",
      ok.status === 200 &&
        Object.keys(ok.body.request?.childWorkflows ?? {}).join() === "pr-babysit" &&
        ok.body.request.childWorkflows["pr-babysit"].nodes[0].exec === "wait",
      `${ok.status} ${
        JSON.stringify(ok.body.request?.childWorkflows ?? ok.body.error).slice(0, 160)
      }`,
    );
    const after = (await api(`/api/task/${childId}`)).body;
    check(
      "and the child already running keeps the graph it was spawned with",
      after.workflow?.nodes?.[0]?.exec === "shell",
      JSON.stringify(after.workflow?.nodes?.[0]),
    );
  }

  // -------------------------------------------------------------------------
  console.log("\nthe working directory a task with no repo gets\n");

  const cloned = await api("/api/spawn", {
    id: "clone-task",
    task: "clone into an empty working directory",
    // the source is built in the container so the clone has something local to
    // pull from; the half under test is `clone … .`, which is what the docs tell
    // people to do and what git refuses in a directory that is not empty
    setup: {
      run: "git init -q /tmp/src && (cd /tmp/src && echo hi > README.md && git add -A && " +
        "git -c user.email=a@b -c user.name=a commit -qm init) && git clone -q /tmp/src .",
      required: true,
    },
    workflow: shell("clone", "test -f README.md && echo CLONE_OK && pwd && ls -a"),
  });
  check("the clone task spawns", cloned.status === 200, JSON.stringify(cloned.body).slice(0, 160));
  const cloneDone = await settle("clone-task");
  const cloneOut = cloneDone.runs?.[0]?.output ?? "";
  check(
    "the documented `gh repo clone … .` shape works",
    cloneDone.status === "succeeded" && /CLONE_OK/.test(cloneOut),
    `${cloneDone.status}: ${(cloneOut || cloneDone.error || "").slice(0, 180)}`,
  );
  check(
    "the working directory sits below the mount root",
    cloneDone.cwd === "/ws/clone-task/work",
    String(cloneDone.cwd),
  );
  check(
    "the harness is not in the working directory",
    !/af-mcp\.mjs/.test(cloneOut),
    cloneOut.replace(/\n/g, " ").slice(0, 180),
  );

  // -------------------------------------------------------------------------
  console.log("\nmoving a ceiling on a live task\n");

  await api("/api/spawn", {
    id: "budget-task",
    task: "park on cost",
    maxCostUsd: 0,
    // a claude node, because only those are admitted against a budget — it parks
    // before its container is built, so no credential is ever needed here
    workflow: {
      name: "spendy",
      nodes: [{
        id: "think",
        exec: "claude",
        label: "Think",
        description: "would spend",
        run: "hi",
      }],
      edges: [],
    },
  });
  const parked = await settle("budget-task");
  check(
    "a breached ceiling parks the task rather than failing it",
    parked.status === "waiting" && parked.wait?.reason === "budget",
    `${parked.status} / ${parked.wait?.reason}`,
  );
  check(
    "the park names the command that raises it",
    /af budget budget-task --max-cost/.test(parked.wait?.ask ?? ""),
    parked.wait?.ask ?? "(no message)",
  );

  const view = (await api("/api/task/budget-task/budget")).body;
  check(
    "the view carries the ceiling, the spend and the host window",
    view.maxCostUsd === 0 && view.windows?.[0]?.capUsd === 500,
    JSON.stringify(view),
  );
  const same = await api("/api/task/budget-task/budget", { maxCostUsd: 0 });
  check(
    "setting the ceiling it already has is refused",
    same.status === 409,
    same.body.error ?? "",
  );
  const negative = await api("/api/task/budget-task/budget", { maxCostUsd: -5 });
  check("a negative ceiling is refused", negative.status === 400, negative.body.error ?? "");

  const raised = await api("/api/task/budget-task/budget", { maxCostUsd: 25 });
  check(
    "a raise lands on the live record",
    raised.status === 200 && raised.body.request.maxCostUsd === 25,
    `ceiling ${raised.body.request?.maxCostUsd}`,
  );
  const afterRaise = await settle("budget-task");
  check(
    "the raise resumes it instead of leaving a poke to do",
    afterRaise.status !== "waiting" || afterRaise.wait?.reason !== "budget",
    `${afterRaise.status} / ${afterRaise.wait?.reason ?? "-"}`,
  );
  const budgetLog = (await api("/api/task/budget-task/log")).body as { message: string }[];
  check(
    "the change is on the event stream",
    budgetLog.some((e) => /maxCostUsd \$0\.00 → \$25\.00/.test(e.message)),
    budgetLog.map((e) => e.message).join(" | ").slice(0, 160),
  );

  // -------------------------------------------------------------------------
  console.log("\nreaching a task whose container is stopped\n");

  const paths = (await api("/api/task/budget-task/paths")).body;
  check(
    "paths gives the host refs dir without a docker inspect",
    paths.refs?.endsWith("/ws/budget-task/refs") && !!paths.workspace && !!paths.logs,
    JSON.stringify(paths),
  );

  // -------------------------------------------------------------------------
  console.log("\ncarrying one node's field to the next\n");

  /**
   * How the PR half of `implement-pr` knows which PR it is watching: the agent
   * that opened it answers with the URL, and the two shell nodes read it out of
   * `{{ship.url}}` on every lap. They used to rediscover it from the checkout,
   * which needs a git remote that a jj workspace does not have.
   */
  await api("/api/spawn", {
    id: "field-task",
    task: "pass a field down",
    workflow: {
      name: "handoff",
      nodes: [
        {
          id: "publish",
          exec: "shell",
          label: "Publish",
          description: "answers with an object",
          run: `printf '%s' '{"status":"ok","url":"https://example.test/pull/7"}'`,
          outcome: {
            kind: "schema",
            label: "status",
            schema: {
              type: "object",
              required: ["status", "url"],
              properties: { status: { enum: ["ok", "fail"] }, url: { type: "string" } },
            },
          },
        },
        {
          id: "consume",
          exec: "shell",
          label: "Consume",
          description: "reads the field back out of the template",
          run: `url='{{publish.url}}'\n[ -n "$url" ] || { echo NOTHING; exit 1; }\necho "GOT $url"`,
        },
      ],
      edges: [{ from: "publish", to: "consume", when: "ok" }],
    },
  });
  const handed = await settle("field-task");
  check(
    "a schema node's field reaches a downstream shell node",
    handed.status === "succeeded" &&
      /GOT https:\/\/example\.test\/pull\/7/.test(handed.outputs?.consume ?? ""),
    `${handed.status}: ${JSON.stringify(handed.outputs?.consume ?? handed.error ?? "")}`,
  );

  // -------------------------------------------------------------------------
  console.log("\nthe request surface: unknown keys, schema, rendered turns\n");

  const typo = await api("/api/spawn/check", {
    task: "x",
    tittle: "t",
    workflow: {
      name: "w",
      nodes: [{ id: "a", exec: "shell", label: "A", description: "d", run: "true" }],
      edges: [{ from: "a", to: "@succeeded", wen: "ok" }],
    },
  });
  const typoIssues = JSON.stringify(typo.body.issues);
  check(
    "a typo'd key fails the check, at its path, with the key it meant",
    typo.body.ok === false && /tittle.*did you mean \\"title\\"/.test(typoIssues) &&
      /workflow\.edges\[0\]\.wen.*did you mean \\"when\\"/.test(typoIssues),
    typoIssues,
  );
  const typoSpawn = await api("/api/spawn", { task: "x", agents: { claude: { modle: "m" } } });
  check(
    "and a spawn carrying one is refused rather than run without it",
    typoSpawn.status === 400 && /modle/.test(JSON.stringify(typoSpawn.body)),
    JSON.stringify(typoSpawn.body),
  );
  const schema = await api("/api/schema");
  check(
    "the schema is the types as written, doc comments included",
    Array.isArray(schema.body) && schema.body[0]?.name === "SpawnRequest" &&
      /\/\*\*/.test(schema.body[0]?.source ?? "") &&
      schema.body.some((d: { name: string }) => d.name === "WorkflowNode"),
    JSON.stringify(schema.body?.[0])?.slice(0, 200),
  );
  const rendered = await api("/api/spawn/render", {
    node: "implement",
    request: {
      task: "RENDER_ME_TASK",
      rubric: "RENDER_ME_RUBRIC",
      env: { GIT_AUTHOR_EMAIL: "render@example.com" },
    },
  });
  const turn = rendered.body.render ?? {};
  check(
    "render assembles a node's first turn with the engine's own blocks and tools",
    rendered.body.ok === true && /RENDER_ME_TASK/.test(turn.prompt ?? "") &&
      /RENDER_ME_RUBRIC/.test(turn.prompt ?? "") && /one-shot/.test(turn.system ?? "") &&
      turn.tools?.some((t: { name: string }) => t.name === "mcp__af__emit") &&
      turn.env?.AF_NODE === "implement",
    JSON.stringify(rendered.body).slice(0, 400),
  );
  check(
    "render's environment includes the request's env and names credentials without them",
    turn.env?.GIT_AUTHOR_EMAIL === "render@example.com" &&
      /^<.*>$/.test(turn.env?.CLAUDE_CODE_OAUTH_TOKEN ?? "") &&
      turn.notes?.some((n: string) => /commits are made as|no commit identity/.test(n)),
    JSON.stringify(turn.env),
  );
  check(
    "claude may run a command for hours, and is told it can wait on a background one",
    turn.env?.BASH_MAX_TIMEOUT_MS === "86400000" && /up to 86400000 ms/.test(turn.system ?? "") &&
      /run_in_background/.test(turn.system ?? "") &&
      !/Nothing you start survives/.test(turn.system ?? ""),
    `${turn.env?.BASH_MAX_TIMEOUT_MS} ${turn.system?.slice(0, 1500)}`,
  );
  const renderOne = async (exec: string, env: Record<string, string> = {}) =>
    (await api("/api/spawn/render", {
      node: "n",
      request: {
        task: "x",
        env,
        workflow: {
          name: "one",
          nodes: [{ id: "n", exec, label: "N", description: "one turn", run: "RUN" }],
          edges: [],
        },
      },
    })).body.render ?? {};
  const [ownLimit, codexTurn, copilotTurn] = await Promise.all([
    renderOne("claude", { BASH_MAX_TIMEOUT_MS: "1200000" }),
    renderOne("codex"),
    renderOne("copilot"),
  ]);
  check(
    "a limit the request sets wins, in the environment and in the prompt",
    ownLimit.env?.BASH_MAX_TIMEOUT_MS === "1200000" &&
      /up to 1200000 ms/.test(ownLimit.system ?? ""),
    JSON.stringify(ownLimit.env),
  );
  check(
    "codex is told to wait inside the turn, and copilot that it is woken",
    /kills\s+every command/.test(codexTurn.system ?? "") &&
      /told when it ends/.test(copilotTurn.system ?? "") &&
      copilotTurn.env?.COPILOT_TASK_WAIT_TIMEOUT_SECONDS === "86400" &&
      codexTurn.env?.COPILOT_TASK_WAIT_TIMEOUT_SECONDS === undefined &&
      [codexTurn, copilotTurn].every((t) =>
        !/run_in_background/.test(t.system ?? "") && t.env?.BASH_MAX_TIMEOUT_MS === undefined
      ),
    JSON.stringify([codexTurn.env, copilotTurn.env]),
  );
  const badNode = await api("/api/spawn/render", { node: "nope", request: { task: "x" } });
  check(
    "a node the graph does not have is an issue naming the ones it does",
    badNode.body.ok === false && /implement/.test(JSON.stringify(badNode.body.issues)),
    JSON.stringify(badNode.body),
  );

  // -------------------------------------------------------------------------
  console.log("\ncompacting a thread before its cache expires\n");

  /**
   * The window, checked in-process against the real clock math: only between
   * 90% of the cache lifetime and its end. Past the end (a host that slept
   * through it), compacting pays the uncached read the resume would have paid
   * anyway, so the thread is left as it is.
   */
  {
    const { idleCompactDue } = await import("../src/engine.ts");
    const hour = 3_600_000;
    const now = Date.now();
    const at = (agoMs: number, extra: Record<string, unknown> = {}) =>
      idleCompactDue({
        started: true,
        exec: "claude",
        agent: { idleCompactAt: 100_000 },
        cacheTtlMs: hour,
        contextTokens: 150_000,
        lastTurnAt: new Date(now - agoMs).toISOString(),
        ...extra,
      }, now);
    check(
      "due only inside the last tenth of the cache's life",
      at(55 * 60_000) && !at(30 * 60_000) && !at(61 * 60_000) && !at(5 * hour),
      JSON.stringify([at(55 * 60_000), at(30 * 60_000), at(61 * 60_000), at(5 * hour)]),
    );
    check(
      "and not for a small thread, a short cache, or one already compacted this stretch",
      !at(55 * 60_000, { contextTokens: 50_000 }) &&
        !at(4 * 60_000, { cacheTtlMs: 300_000 }) &&
        !at(55 * 60_000, { compactedAt: new Date(now - 60_000).toISOString() }) &&
        !at(55 * 60_000, { agent: { idleCompactAt: 0 } }),
    );
  }

  /**
   * A thread parked behind a wait would otherwise be resumed with its whole
   * history re-written to cache. The stub reports a 1h cache and 150k of
   * context, and answers `/compact` the way claude does in print mode; the
   * daemon is told to treat 3s of idle as "nearly expired".
   */
  const STUB_TURN = [
    `{"type":"system","subtype":"init","model":"claude-opus-5","session_id":"s"}`,
    `{"type":"assistant","message":{"model":"claude-opus-5","content":[{"type":"text","text":"done"}],` +
    `"usage":{"input_tokens":5,"cache_read_input_tokens":140000,"cache_creation_input_tokens":10000,` +
    `"cache_creation":{"ephemeral_1h_input_tokens":10000,"ephemeral_5m_input_tokens":0},"output_tokens":100}}}`,
    `{"type":"result","subtype":"success","result":"done","total_cost_usd":0.5,"usage":{"input_tokens":5,` +
    `"output_tokens":100,"cache_read_input_tokens":140000,"cache_creation_input_tokens":10000}}`,
  ];
  const STUB_COMPACT = [
    `{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"manual",` +
    `"pre_tokens":150105,"post_tokens":9000}}`,
    `{"type":"result","subtype":"success","result":"","total_cost_usd":0.05,"usage":{}}`,
  ];
  await api("/api/spawn", {
    id: "idle-compact",
    task: "work, park, work again on the same thread",
    setup: {
      run: [
        "mkdir -p /opt/npm/bin",
        "cat > /opt/npm/bin/claude <<'STUB'",
        "#!/bin/sh",
        'for a; do last="$a"; done',
        'if [ "$last" = "/compact" ]; then',
        '  echo "$* AF_NODE=$AF_NODE" >> /ws/$AF_TASK/compact.log',
        ...STUB_COMPACT.map((l) => `  echo '${l}'`),
        "  exit 0",
        "fi",
        'echo "CAP=$CLAUDE_CODE_AUTO_COMPACT_WINDOW" >> /ws/$AF_TASK/turns.log',
        ...STUB_TURN.map((l) => `echo '${l}'`),
        "STUB",
        "chmod +x /opt/npm/bin/claude",
      ].join("\n"),
      required: true,
    },
    workflow: {
      name: "idle",
      nodes: [
        {
          id: "work",
          exec: "claude",
          session: "coder",
          label: "Work",
          description: "fills the thread",
          run: "WORK",
        },
        {
          id: "park",
          exec: "wait",
          label: "Park",
          description: "sits idle",
          wait: { on: [{ kind: "go", label: "go" }] },
        },
        {
          id: "again",
          exec: "claude",
          session: "coder",
          label: "Again",
          description: "resumes it",
          run: "AGAIN",
        },
      ],
      edges: [{ from: "work", to: "park" }, { from: "park", to: "again", when: "go" }],
    },
  });
  await until("idle-compact", (t) => t.status === "waiting");
  // read host-side off the workspace mount: a parked container is stopped
  const idleWs = `${home}/.local/state/agentflow/ws/idle-compact`;
  const compactLog = () => Deno.readTextFile(`${idleWs}/compact.log`).catch(() => "");
  const containerUp = () =>
    new Deno.Command("docker", {
      args: ["inspect", "-f", "{{.State.Running}}", "af-idle-compact"],
    }).output().then((o) => new TextDecoder().decode(o.stdout).trim() === "true");
  const compacted = await until(
    "idle-compact",
    (t) =>
      (t as unknown as { runs: { llm?: { idleCompactUsd?: number } }[] }).runs[0]?.llm
        ?.idleCompactUsd !== undefined,
    40,
  ) as unknown as {
    runs: {
      node: string;
      llm?: { costUsd?: number; idleCompactUsd?: number; cacheTtlMs?: number };
    }[];
    sessions: Record<string, { compactedAt?: string; contextTokens?: number }>;
  };
  const workRun = compacted.runs.find((r) => r.node === "work");
  check(
    "the turn's cache lifetime is read off its usage",
    workRun?.llm?.cacheTtlMs === 3_600_000,
    JSON.stringify(workRun?.llm),
  );
  check(
    "a parked thread past its idle mark is compacted, and the cost lands on the run that filled it",
    workRun?.llm?.idleCompactUsd === 0.05 && Math.abs((workRun?.llm?.costUsd ?? 0) - 0.55) < 1e-9 &&
      compacted.sessions.coder?.contextTokens === 9000,
    JSON.stringify({ llm: workRun?.llm, session: compacted.sessions?.coder }),
  );
  const log1 = await compactLog();
  check(
    "it resumes the same thread with the turn's model and the node's environment",
    /--resume \S+/.test(log1) && /--model claude-opus-5-6/.test(log1) && /AF_NODE=work/.test(log1),
    log1.slice(0, 400),
  );
  const idleEvents = await api("/api/task/idle-compact/log").then((r) => JSON.stringify(r.body));
  check(
    "the operator is told what it did and what it cost",
    /compacted session \\"coder\\" while idle.*150k → 9k tokens, \$0\.05/.test(idleEvents),
    idleEvents.slice(-600),
  );
  await new Promise((r) => setTimeout(r, 12_000));
  check(
    "once per idle stretch, not on every sweep",
    // one call per AF_NODE stamp: the appended system prompt spans lines
    (await compactLog()).match(/AF_NODE=work$/gm)?.length === 1,
    await compactLog(),
  );
  check("and the parked container is stopped again afterwards", !(await containerUp()));

  await api("/api/task/idle-compact/emit", { message: "carry on", kind: "go" });
  const resumed = await settle("idle-compact");
  const turns = await Deno.readTextFile(`${idleWs}/turns.log`).catch(() => "");
  check(
    "every turn runs under the 400k context cap",
    resumed.status === "succeeded" && turns.trim().split("\n").every((l) => l === "CAP=400000") &&
      turns.trim().split("\n").length === 2,
    `${resumed.status}: ${turns}`,
  );

  /**
   * The same thing inside a turn. The stub waits on a job with 150k of context
   * and blocks until it is told to compact, then blocks until its input is
   * closed, so a turn whose input is left open hangs here rather than passing.
   * `quick` has no job, and only waits for the close.
   */
  await api("/api/spawn", {
    id: "live-compact",
    task: "wait on a background job for longer than the cache lives",
    setup: {
      run: [
        "mkdir -p /opt/npm/bin",
        "cat > /opt/npm/bin/claude <<'STUB'",
        "#!/bin/sh",
        "d=/ws/$AF_TASK",
        'IFS= read -r first; printf "%s\\n" "$first" > $d/$AF_NODE.first',
        'if [ "$AF_NODE" = quick ]; then',
        ...STUB_TURN.map((l) => `  echo '${l}'`),
        "  cat > $d/quick.rest; exit 0",
        "fi",
        `echo '${STUB_TURN[0]}'`,
        `echo '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"b"}]}'`,
        `echo '${STUB_TURN[1]}'`,
        `echo '${STUB_TURN[2]}'`,
        'IFS= read -r second; printf "%s\\n" "$second" > $d/work.second',
        `echo '${STUB_COMPACT[0]}'`,
        `echo '{"type":"result","num_turns":0,"result":"","total_cost_usd":0.55,"usage":{}}'`,
        "cat > $d/work.rest",
        `echo '{"type":"system","subtype":"background_tasks_changed","tasks":[]}'`,
        `echo '{"type":"result","num_turns":1,"result":"BUILD_OK","total_cost_usd":0.6,"usage":{}}'`,
        "STUB",
        "chmod +x /opt/npm/bin/claude",
      ].join("\n"),
      required: true,
    },
    workflow: {
      name: "live",
      nodes: ["quick", "work"].map((id) => ({
        id,
        exec: "claude",
        // none for `quick`: its thread would be compacted once idle, by a second
        // call to the stub that overwrites what the first one wrote
        ...(id === "work" ? { session: "coder" } : {}),
        label: id,
        description: "a claude turn",
        run: `PROMPT "${id}"\nsecond line`,
      })),
      edges: [{ from: "quick", to: "work" }],
    },
  });
  const live = await settle("live-compact") as unknown as {
    status: string;
    runs: {
      node: string;
      output?: string;
      llm?: { costUsd?: number; idleCompactUsd?: number };
    }[];
    sessions: Record<string, { contextTokens?: number }>;
  };
  const liveFile = (f: string) =>
    Deno.readTextFile(`${home}/.local/state/agentflow/ws/live-compact/${f}`).catch(() => "");
  const sentIn = async (f: string) => {
    try {
      return JSON.parse(await liveFile(f)).message.content as string;
    } catch {
      return "";
    }
  };
  const quickRun = live.runs?.find((r) => r.node === "quick");
  const jobRun = live.runs?.find((r) => r.node === "work");
  check(
    "claude is handed its prompt on stdin, whole, and a turn with no jobs ends at its reply",
    /PROMPT "quick"\nsecond line/.test(await sentIn("quick.first")) && quickRun?.output === "done",
    `${await liveFile("quick.first")} ${JSON.stringify(quickRun)}`.slice(0, 600),
  );
  check(
    "a turn waiting on a background job is compacted in the process that holds the thread",
    live.status === "succeeded" && await sentIn("work.second") === "/compact" &&
      await liveFile("work.rest") === "",
    `${live.status} ${await liveFile("work.second")}`,
  );
  check(
    "its output is what the agent said after the job, with the compaction's cost broken out",
    jobRun?.output === "BUILD_OK" && Math.abs((jobRun.llm?.costUsd ?? 0) - 0.6) < 1e-9 &&
      Math.abs((jobRun.llm?.idleCompactUsd ?? 0) - 0.05) < 1e-9 &&
      live.sessions.coder?.contextTokens === 9000,
    JSON.stringify({ run: jobRun, sessions: live.sessions }).slice(0, 800),
  );
  const liveEvents = await api("/api/task/live-compact/log").then((r) => JSON.stringify(r.body));
  check(
    "and the operator is told",
    /compacted \\"work\\" while it waited on 1 background job, .*150k → 9k tokens, \$0\.05/
      .test(liveEvents),
    liveEvents.slice(-600),
  );

  /**
   * An urgent note cuts a turn and runs the node again on the same thread. The
   * cut turn used the thread too: left out of its clock, a node interrupted
   * after hours of work was told its cache had expired while it was warm.
   */
  await api("/api/spawn", {
    id: "cut-turn",
    task: "work, be cut off, work again on the same thread",
    setup: {
      run: [
        "mkdir -p /opt/npm/bin",
        "cat > /opt/npm/bin/claude <<'STUB'",
        "#!/bin/sh",
        ...STUB_TURN.slice(0, 2).map((l) => `echo '${l}'`),
        "if [ ! -e /ws/$AF_TASK/cut ]; then touch /ws/$AF_TASK/cut; sleep 120; fi",
        "sleep 6",
        `echo '${STUB_TURN[2]}'`,
        "STUB",
        "chmod +x /opt/npm/bin/claude",
      ].join("\n"),
      required: true,
    },
    workflow: {
      name: "cut",
      nodes: [{
        id: "work",
        exec: "claude",
        session: "coder",
        label: "Work",
        description: "gets interrupted",
        run: "WORK",
      }],
      edges: [],
    },
  });
  type Cut = {
    runs: { status: string; llm?: { contextTokens?: number; costUsd?: number } }[];
    sessions?: Record<string, { lastTurnAt?: string; contextTokens?: number }>;
  };
  const cutMark = `${home}/.local/state/agentflow/ws/cut-turn/cut`;
  for (let i = 0; i < 120; i++) {
    if (await Deno.stat(cutMark).then(() => true, () => false)) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const cutAt = new Date().toISOString();
  await api("/api/task/cut-turn/interject", { message: "one more thing", urgent: true });
  const cut = await until(
    "cut-turn",
    (t) => (t as unknown as Cut).runs.length === 2,
  ) as unknown as Cut;
  check(
    "a cut turn moves its thread's clock and size, and reports no cost of its own",
    cut.runs[0].status === "cancelled" && cut.runs[0].llm?.contextTokens === 150_105 &&
      cut.runs[0].llm?.costUsd === undefined && cut.sessions?.coder?.contextTokens === 150_105 &&
      (cut.sessions?.coder?.lastTurnAt ?? "") >= cutAt,
    JSON.stringify({ runs: cut.runs, coder: cut.sessions?.coder }),
  );
  const uncut = await settle("cut-turn") as unknown as Cut & { status: string };
  check(
    "and the turn that finishes the work carries the cost of both",
    uncut.status === "succeeded" && uncut.runs.at(-1)?.llm?.costUsd === 0.5,
    JSON.stringify(uncut.runs),
  );

  // -------------------------------------------------------------------------
  console.log("\nescalating to the operator\n");

  /**
   * The case this exists for: a node meets something no node can fix — here a
   * marker file standing in for a renewed token — and says so to the operator
   * instead of failing the task. It must park in front of that node, re-run it
   * once answered, and let the operator route past it when they did it by hand.
   */
  const blocker = (id: string) => ({
    id,
    task: "push the branch",
    workflow: {
      name: "escalate",
      nodes: [
        {
          id: "push",
          exec: "shell",
          label: "Push",
          description: "needs a fix only the operator can make",
          run: `if [ -f /ws/$AF_TASK/fixed ]; then echo pushed; exit 0; fi
printf '%s\\n' '{"from":"push","to":"operator","block":true,"message":"token expired; renew it"}' >> "$AF_OUTBOX"
exit 1`,
        },
        {
          id: "after",
          exec: "shell",
          label: "After",
          description: "proves the graph went on",
          run: "echo after-ran",
        },
      ],
      edges: [{ from: "push", to: "after", when: "ok" }],
    },
  });
  const wsOf = (id: string) => `${home}/.local/state/agentflow/ws/${id}`;
  type Esc = { seq: number; from: string; block?: boolean; resolved?: { as?: string } };
  type Rec = {
    status: string;
    wait?: { reason: string; node: string; ask?: string };
    escalations?: Esc[];
    runs: { node: string; status: string }[];
    outputs: Record<string, string>;
  };

  await api("/api/spawn", blocker("esc-retry"));
  let esc = await settle("esc-retry") as unknown as Rec;
  check(
    "a blocking escalation parks the task in front of the node that raised it",
    esc.status === "waiting" && esc.wait?.reason === "blocked" && esc.wait.node === "push" &&
      esc.wait.ask === "token expired; renew it",
    JSON.stringify({ status: esc.status, wait: esc.wait }),
  );
  check(
    "the run reads blocked, not failed, and nothing routed off it",
    esc.runs.at(-1)?.status === "blocked" && !esc.runs.some((r) => r.node === "after"),
    JSON.stringify(esc.runs),
  );
  const box = (await api("/api/inbox")).body as { task: string; holding: boolean }[];
  check(
    "the board-wide inbox lists it as holding the task",
    box.some((i) => i.task === "esc-retry" && i.holding),
    JSON.stringify(box),
  );
  const boardRow = ((await api("/api/board")).body as { id: string; attention?: unknown }[])
    .find((t) => t.id === "esc-retry");
  check("the board row carries it as attention", Boolean(boardRow?.attention));

  // answered without fixing anything: the node runs again and asks again
  await api("/api/task/esc-retry/resolve", { message: "try again" });
  esc = await until(
    "esc-retry",
    (t) =>
      (t as unknown as Rec).runs.filter((r) => r.status === "blocked").length === 2 &&
      t.status === "waiting",
  ) as unknown as Rec;
  check(
    "resolving re-runs the node that asked",
    esc.runs.filter((r) => r.node === "push").length === 2 && esc.wait?.reason === "blocked",
    JSON.stringify(esc.runs),
  );
  const escLog = (await api("/api/task/esc-retry/log")).body as {
    kind: string;
    to?: string | string[];
    message: string;
  }[];
  check(
    "the answer is addressed to that node, quoting what it asked",
    escLog.some((e) =>
      e.kind === "operator" && JSON.stringify(e.to) === '["push"]' &&
      e.message.includes("token expired") && e.message.includes("try again")
    ),
    JSON.stringify(escLog.filter((e) => e.kind === "operator")),
  );

  await Deno.writeTextFile(`${wsOf("esc-retry")}/fixed`, "");
  await api("/api/task/esc-retry/resolve", { message: "renewed" });
  esc = await until(
    "esc-retry",
    (t) => t.status === "succeeded" || t.status === "failed",
  ) as unknown as Rec;
  check(
    "once the fix is in, the re-run passes and the graph carries on",
    esc.status === "succeeded" && /after-ran/.test(esc.outputs.after ?? ""),
    JSON.stringify({ status: esc.status, outputs: esc.outputs }),
  );
  check(
    "and nothing is left open",
    (esc.escalations ?? []).length === 2 && (esc.escalations ?? []).every((e) => e.resolved),
    JSON.stringify(esc.escalations),
  );

  await api("/api/spawn", blocker("esc-route"));
  await settle("esc-route");
  const badLabel = await api("/api/task/esc-route/resolve", { as: "nonsense" });
  check("--as refuses a label the node does not route on", badLabel.status === 400);
  await api("/api/task/esc-route/resolve", { as: "ok", message: "pushed it myself" });
  esc = await until(
    "esc-route",
    (t) => t.status === "succeeded" || t.status === "failed",
  ) as unknown as Rec;
  check(
    "--as routes past the blocked node without running it again",
    esc.status === "succeeded" && esc.runs.filter((r) => r.node === "push").length === 2 &&
      esc.runs.find((r) => r.node === "push" && r.status === "ok") !== undefined &&
      /after-ran/.test(esc.outputs.after ?? "") &&
      esc.escalations?.[0]?.resolved?.as === "ok",
    JSON.stringify({ status: esc.status, runs: esc.runs, escalations: esc.escalations }),
  );

  await api("/api/spawn", blocker("esc-interject"));
  await settle("esc-interject");
  await Deno.writeTextFile(`${wsOf("esc-interject")}/fixed`, "");
  await api("/api/task/esc-interject/interject", { message: "fixed, go" });
  esc = await until(
    "esc-interject",
    (t) => t.status === "succeeded" || t.status === "failed",
  ) as unknown as Rec;
  check(
    "an operator note releases a blocked task too",
    esc.status === "succeeded" && (esc.escalations ?? []).every((e) => e.resolved),
    JSON.stringify({ status: esc.status, escalations: esc.escalations }),
  );

  // a notice: nothing parks, but it stays open until someone reads it — and an
  // operator agent blocked on the inbox hears about it
  const { connect } = await import("../sdk/standalone.ts");
  const client = connect(URL_);
  const heard = client.waitForInbox({
    filter: (i) => i.task === "esc-notice",
    timeoutMs: 60_000,
  });
  await api("/api/spawn", {
    id: "esc-notice",
    task: "notice",
    workflow: shell(
      "notice",
      `printf '%s\\n' '{"from":"go","to":"operator","message":"cache is cold, builds will be slow"}' >> "$AF_OUTBOX"; echo done`,
    ),
  });
  const got = await heard;
  check(
    "waitForInbox wakes on a new escalation",
    got.length === 1 && got[0].block !== true && got[0].from === "go",
    JSON.stringify(got),
  );
  const notice = await settle("esc-notice") as unknown as Rec;
  check(
    "a notice does not park the task",
    notice.status === "succeeded",
    notice.status,
  );
  await api("/api/task/esc-notice/resolve", {});
  const after = ((await api("/api/board")).body as { id: string; attention?: unknown }[])
    .find((t) => t.id === "esc-notice");
  check("resolving a notice clears it from the board", after !== undefined && !after.attention);

  // -------------------------------------------------------------------------
  console.log("\nresuming a task that is already on its way back up\n");

  /**
   * Not a double-click guard. Reviving a container takes as long as docker takes
   * to answer, and the status only read "running" once it was up — so a crashed
   * docker VM held one task in a window where it still looked stopped for an
   * hour and 48 minutes, and the auto-resume, three resumes and a rerun an
   * operator tried in that window each passed their own guard and started
   * another walk of the graph. Five agents ended up sharing one workspace and
   * one claude session, and the node they all began at ran five times.
   */
  await api("/api/spawn", {
    id: "restart-task",
    task: "stopped and resumed",
    workflow: shell("go", "sleep 20; echo GO_OK"),
  });
  await until("restart-task", (t) => t.status === "running");
  await api("/api/task/restart-task/stop", {});
  await until("restart-task", (t) => t.status === "stopped");

  // both in flight before either can answer; which one wins is not the point
  const [first, second] = await Promise.all([
    api("/api/task/restart-task/resume", {}),
    api("/api/task/restart-task/resume", {}),
  ]);
  check(
    "one of two overlapping resumes is refused",
    [first.status, second.status].sort().join() === "200,409",
    `${first.status}/${second.status}: ${first.body.error ?? second.body.error ?? ""}`,
  );
  const stacked = await api("/api/task/restart-task/rerun", { from: "go" });
  check(
    "a rerun arriving while it comes back up asks for force rather than stacking",
    stacked.status === 409 && /force/.test(stacked.body.error ?? ""),
    `${stacked.status} ${stacked.body.error ?? ""}`,
  );

  const restarted = await settle("restart-task");
  const went = (restarted.runs as { node: string; status: string }[])
    .filter((r) => r.node === "go" && r.status !== "cancelled");
  check(
    "the node runs once on the way back, not once per resume",
    restarted.status === "succeeded" && went.length === 1,
    `${restarted.status}, go: ${JSON.stringify(went.map((r) => r.status))}`,
  );

  // -------------------------------------------------------------------------
  console.log("\nwhat a finished node says, and what it leaves behind\n");

  await api("/api/spawn", {
    id: "announce-task",
    task: "announcing and not",
    workflow: {
      name: "announce",
      nodes: [
        {
          id: "loud",
          exec: "shell",
          label: "Loud",
          description: "announces, which is the default",
          run: "echo 'ROUTE: idle'; echo 'new: []'",
        },
        {
          id: "quiet",
          exec: "shell",
          label: "Quiet",
          description: "routes and says nothing about it",
          run: "echo 'ROUTE: idle'; echo 'new: []'",
          announce: false,
        },
        {
          id: "big",
          exec: "shell",
          label: "Big",
          description: "too large to inline, so it spills to refs either way",
          run: "head -c 6000 /dev/zero | tr '\\0' 'x'",
          announce: false,
        },
      ],
      edges: [{ from: "loud", to: "quiet" }, { from: "quiet", to: "big" }],
    },
  });
  const announced = await settle("announce-task");
  const aLog = (await api("/api/task/announce-task/log")).body as {
    kind: string;
    from?: string;
    refs?: string[];
  }[];
  const said = (node: string) => aLog.filter((e) => e.from === node && e.kind === "output");
  check(
    "a node announces its result by default",
    said("loud").length === 1,
    `${said("loud").length} output events from loud`,
  );
  check(
    "announce: false puts nothing on the stream",
    said("quiet").length === 0 && said("big").length === 0,
    `quiet=${said("quiet").length} big=${said("big").length}`,
  );
  check(
    "an announcement that carries the whole output leaves no refs file",
    said("loud")[0]?.refs === undefined,
    JSON.stringify(said("loud")[0]?.refs),
  );
  check(
    "outputs still reach template vars and the record when suppressed",
    /ROUTE: idle/.test(announced.outputs?.quiet ?? "") && announced.status === "succeeded",
    `${announced.status}; quiet output = ${JSON.stringify(announced.outputs?.quiet ?? "")}`,
  );
  const refs = (await api("/api/task/announce-task/paths")).body.refs as string;
  const files: string[] = [];
  try {
    for await (const f of Deno.readDir(refs)) files.push(f.name);
  } catch { /* nothing was written at all, which is a pass */ }
  check(
    "only the output that could not be inlined is on disk",
    files.length === 1 && files[0].startsWith("big-"),
    `refs dir holds [${files.join(", ")}]`,
  );

  // -------------------------------------------------------------------------
  console.log("\ngh without a token\n");

  await api("/api/spawn", {
    id: "gh-lint",
    task: "read it with `gh pr diff` and post a review",
    workflow: shell("ghwf", "gh pr view --json state"),
  });
  const ghLog = (await api("/api/task/gh-lint/log")).body as { kind: string; message: string }[];
  const warned = ghLog.find((e) => e.kind === "workflow" && /gh/.test(e.message));
  check(
    "a task that runs gh with no token is flagged at spawn",
    !!warned && /node "go"/.test(warned.message) && /the task/.test(warned.message),
    warned?.message?.slice(0, 190) ?? "nothing recorded",
  );

  await api("/api/spawn", {
    id: "gh-quiet",
    task: "nothing to do with github",
    gh: true,
    workflow: shell("q", "gh pr view"),
  });
  const quietLog = (await api("/api/task/gh-quiet/log")).body as { message: string }[];
  check(
    "asking for a token silences it",
    !quietLog.some((e) => /gh/.test(e.message) && /token/.test(e.message)),
  );

  // -------------------------------------------------------------------------
  console.log("\nwhat a node's turn is told, first visit versus later ones\n");

  /**
   * `followUp` means "you have been here before", and that used to be decided
   * by whether the *session* had started — so a node joining a thread another
   * node opened was a follow-up on its very first visit, and never got its own
   * brief at all. `polish` and `ship` worked around it by setting `followUp` to
   * the whole brief, which then re-sent that brief on every wake for the life
   * of the pull request, along with the idempotence clause and the full output
   * contract underneath it.
   *
   * The stub over `claude` is what makes this cheap: prompts are recorded
   * before the turn runs, so nothing here needs a model. /opt/npm/bin is ahead
   * of the nix profile on the image's PATH.
   */
  await api("/api/spawn", {
    id: "prompt-task",
    task: "prove what reaches a turn",
    setup: {
      run: [
        "mkdir -p /opt/npm/bin",
        "cat > /opt/npm/bin/claude <<'STUB'",
        "#!/bin/sh",
        `printf '%s' '{"status":"ok","summary":"stub"}'`,
        "STUB",
        "chmod +x /opt/npm/bin/claude",
        "command -v claude",
      ].join("\n"),
      required: true,
    },
    workflow: {
      name: "prompts",
      nodes: [
        {
          id: "first",
          exec: "claude",
          session: "coder",
          label: "First",
          description: "opens the shared thread",
          run: "FIRST_RUN and the task is {{task}}",
          followUp: "FIRST_FOLLOWUP",
        },
        {
          id: "second",
          exec: "claude",
          session: "coder",
          label: "Second",
          description: "joins the thread the first node opened",
          run: "SECOND_RUN",
          followUp: "SECOND_FOLLOWUP",
          effects: "external",
          outcome: {
            kind: "schema",
            label: "status",
            fallback: "ok",
            retries: 0,
            schema: {
              type: "object",
              required: ["status", "summary"],
              properties: { status: { enum: ["ok"] }, summary: { type: "string" } },
            },
          },
        },
        {
          id: "loop",
          exec: "shell",
          label: "Loop",
          description: "sends the pair round exactly once more",
          run: "test -f /tmp/looped && { echo 'ROUTE: stop'; exit 0; }\n" +
            "touch /tmp/looped\necho 'ROUTE: again'",
          outcome: {
            kind: "pattern",
            pattern: "^ROUTE:\\s*(\\w+)",
            map: { again: "again", stop: "stop" },
            fallback: "stop",
          },
        },
      ],
      edges: [
        { from: "first", to: "second" },
        { from: "second", to: "loop", when: "ok" },
        { from: "loop", to: "first", when: "again" },
        { from: "loop", to: "@succeeded", when: "stop" },
      ],
    },
  });
  const prompted = await settle("prompt-task");
  const promptOf = (node: string, visit: number) =>
    (prompted.runs as { node: string; visit: number; prompt?: string }[])
      .find((r) => r.node === node && r.visit === visit)?.prompt ?? "";
  check(
    "the graph walks both nodes twice",
    prompted.status === "succeeded" && !!promptOf("second", 2),
    `${prompted.status}: ${
      (prompted.runs as { node: string; visit: number }[]).map((r) => `${r.node}#${r.visit}`).join(
        " ",
      )
    } ${prompted.error ?? ""}`,
  );
  check(
    "a node opening its thread gets its run template and the graph map",
    /FIRST_RUN/.test(promptOf("first", 1)) && /\[workflow\]/.test(promptOf("first", 1)),
    promptOf("first", 1).slice(0, 120),
  );
  check(
    "a node JOINING a warm thread gets its run template, not its followUp",
    /SECOND_RUN/.test(promptOf("second", 1)) && !/SECOND_FOLLOWUP/.test(promptOf("second", 1)),
    promptOf("second", 1).slice(0, 120),
  );
  check(
    "its first turn carries the idempotence clause and the contract in full",
    /\[idempotence\]/.test(promptOf("second", 1)) &&
      /summary: string/.test(promptOf("second", 1)),
    promptOf("second", 1).replace(/\n/g, " ").slice(0, 200),
  );
  check(
    "a revisit gets the delta and no second copy of the map",
    /FIRST_FOLLOWUP/.test(promptOf("first", 2)) && !/\[workflow\]/.test(promptOf("first", 2)),
    promptOf("first", 2).slice(0, 120),
  );
  check(
    "and none of the standing blocks its thread already holds",
    /SECOND_FOLLOWUP/.test(promptOf("second", 2)) &&
      !/\[idempotence\]/.test(promptOf("second", 2)) &&
      /Unchanged: one JSON object/.test(promptOf("second", 2)) &&
      !/summary: string/.test(promptOf("second", 2)),
    promptOf("second", 2).replace(/\n/g, " ").slice(0, 240),
  );

  // -------------------------------------------------------------------------
  console.log("\na run that ends without an edge says so\n");

  /**
   * A label the node has edges for, none carrying it, ends the run as
   * "failed" — and used to with an empty error, so the only way to learn why
   * was to read the runs and diff their labels against the edges by hand.
   */
  await api("/api/spawn", {
    id: "dead-end",
    task: "fail where only ok is routed",
    workflow: {
      name: "dead-end",
      nodes: [
        { id: "go", exec: "shell", label: "Go", description: "fails", run: "exit 3" },
        { id: "next", exec: "shell", label: "Next", description: "never runs", run: "true" },
      ],
      edges: [{ from: "go", to: "next", when: "ok" }],
    },
  });
  const dead = await settle("dead-end");
  check(
    "a label no edge carries fails the task with an error naming the node, label and edges",
    dead.status === "failed" && /go ended on "fail"/.test(dead.error ?? "") &&
      /"ok" → next/.test(dead.error ?? "") && dead.ending?.unrouted === true,
    `${dead.status}: ${dead.error ?? "(no error)"} ${JSON.stringify(dead.ending ?? null)}`,
  );
  const deadLog = await api("/api/task/dead-end/log?since=0");
  const statusEv = (deadLog.body as { kind: string; status?: string; message?: string }[])
    .find((e) => e.kind === "status" && e.status === "failed");
  check(
    "and the failed status event carries the same reason",
    /go ended on "fail"/.test(statusEv?.message ?? ""),
    statusEv?.message ?? "(no status event)",
  );

  await api("/api/spawn", {
    id: "leaf-fail",
    task: "a leaf that fails",
    workflow: shell("leaf", "false"),
  });
  const leaf = await settle("leaf-fail");
  check(
    "a leaf with no edges fails without an error, its ending still recorded",
    leaf.status === "failed" && !leaf.error && leaf.ending?.unrouted === undefined &&
      /no edge out/.test(leaf.ending?.message ?? ""),
    `${leaf.status}: ${leaf.error ?? ""} ${JSON.stringify(leaf.ending ?? null)}`,
  );

  // -------------------------------------------------------------------------
  console.log("\nan urgent event against a parked task\n");

  /**
   * The flag promises delivery now. On a task parked on a timer hours out, with
   * an event whose kind matches nothing the node declared, it used to promise
   * that and then do nothing at all — the event was published, the task slept
   * on, and the operator found out when they happened to read the log for an
   * unrelated reason.
   */
  const watcher = (id: string, wait: Record<string, unknown>) =>
    api("/api/spawn", {
      id,
      task: "park and wait to be told something",
      workflow: {
        name: "watcher",
        nodes: [
          {
            id: "park",
            exec: "wait",
            label: "Park",
            description: "waits for news that matters",
            wait,
          },
          {
            id: "act",
            exec: "shell",
            label: "Act",
            description: "proves the task woke",
            run: "echo WOKE",
          },
        ],
        edges: [
          { from: "park", to: "act", when: "activity" },
          { from: "park", to: "act", when: "due" },
        ],
      },
    });

  await watcher("urgent-task", {
    on: [{ kind: "review", label: "activity" }],
    after: { min: "2h", label: "due" },
  });
  await until("urgent-task", (t) => t.status === "waiting");
  const ignored = await api("/api/task/urgent-task/emit", {
    message: "kind nothing here declared",
    kind: "external",
  });
  check(
    "an ordinary event of an undeclared kind leaves it parked",
    ignored.body.status === "waiting",
    String(ignored.body.status),
  );
  await api("/api/task/urgent-task/emit", {
    message: "this one cannot wait",
    kind: "external",
    urgent: true,
  });
  const woke = await settle("urgent-task");
  check(
    "the same event marked urgent wakes it instead of waiting out the timer",
    woke.status === "succeeded" && /WOKE/.test(woke.outputs?.act ?? ""),
    `${woke.status}: ${JSON.stringify(woke.outputs?.act ?? woke.wait ?? "")}`,
  );

  await watcher("urgent-gate", { ask: "may I?" });
  await until("urgent-gate", (t) => t.status === "waiting");
  const atGate = await api("/api/task/urgent-gate/emit", {
    message: "let me through",
    kind: "external",
    urgent: true,
  });
  check(
    "urgency does not answer a question only the operator can answer",
    atGate.body.status === "waiting" && atGate.body.wait?.reason === "human",
    `${atGate.body.status} / ${atGate.body.wait?.reason}`,
  );
  const gateLog = (await api("/api/task/urgent-gate/log")).body as { message: string }[];
  check(
    "and it says so on the stream rather than filing the flag away",
    gateLog.some((e) => /urgent event .* could not be delivered now/.test(e.message)),
    gateLog.map((e) => e.message).join(" | ").slice(-160),
  );

  // -------------------------------------------------------------------------
  console.log("\nnews that arrives while a turn is still running\n");

  /**
   * A park offers each event that lands on it to its wait node, but one that
   * came in mid-turn found nothing parked yet. If no node read it before the
   * graph parked, it sat there until the timer came round, which is how an
   * operator's revised implementation note went unread behind a PR watch.
   */
  const busyThenPark = (id: string, wait: Record<string, unknown>) =>
    api("/api/spawn", {
      id,
      task: "work, then park",
      workflow: {
        name: "busy-then-park",
        nodes: [
          {
            id: "work",
            exec: "shell",
            label: "Work",
            description: "a turn long enough to be told something during",
            run: "sleep 6; echo worked",
          },
          {
            id: "park",
            exec: "wait",
            label: "Park",
            description: "waits on news",
            wait,
          },
          {
            id: "act",
            exec: "shell",
            label: "Act",
            description: "the route a declared trigger takes",
            run: "echo ACTED",
          },
          {
            id: "poked",
            exec: "shell",
            label: "Poked",
            description: "the route the poke label takes",
            run: "echo POKED",
          },
        ],
        edges: [
          { from: "work", to: "park" },
          { from: "park", to: "act", when: "activity" },
          { from: "park", to: "poked", when: "due" },
        ],
      },
    });
  type Busy = { status: string; runs: { node: string; status: string }[] };
  const working = (t: Record<string, string>) =>
    t.status === "running" &&
    (t as unknown as Busy).runs?.some((r) => r.node === "work" && r.status === "running");

  await busyThenPark("late-note", { after: { min: "2h", label: "due" } });
  await until("late-note", working, 60);
  await api("/api/task/late-note/interject", { message: "revised plan: use the v2 endpoint" });
  const lateNote = await settle("late-note", 60) as unknown as Busy & {
    outputs: Record<string, string>;
  };
  check(
    "an operator note sent mid-turn wakes the park the graph reaches next",
    lateNote.status === "succeeded" && /POKED/.test(lateNote.outputs?.poked ?? ""),
    `${lateNote.status}: ${lateNote.runs.map((r) => `${r.node}:${r.status}`).join(" ")}`,
  );

  await busyThenPark("late-fyi", { after: { min: "2h", label: "due" } });
  await until("late-fyi", working, 60);
  await api("/api/task/late-fyi/emit", { message: "deploy window opens at 3", kind: "fyi" });
  const lateFyi = await settle("late-fyi", 60);
  check(
    "news no trigger takes leaves the park parked, as it would have mid-park",
    lateFyi.status === "waiting" && lateFyi.wait?.node === "park",
    `${lateFyi.status} / ${lateFyi.wait?.node}`,
  );

  await busyThenPark("late-both", {
    on: [{ kind: "review", label: "activity" }],
    after: { min: "2h", label: "due" },
  });
  await until("late-both", working, 60);
  // the note first: offered in seq order it would wake on the poke label and
  // skip the route declared for the review
  await api("/api/task/late-both/interject", { message: "heads up, a review is coming" });
  await api("/api/task/late-both/emit", { message: "changes requested", kind: "review" });
  const lateBoth = await settle("late-both", 60) as unknown as Busy & {
    outputs: Record<string, string>;
  };
  check(
    "a declared trigger beats the operator fallback when both came in mid-turn",
    lateBoth.status === "succeeded" && /ACTED/.test(lateBoth.outputs?.act ?? "") &&
      !lateBoth.runs.some((r) => r.node === "poked"),
    `${lateBoth.status}: ${lateBoth.runs.map((r) => r.node).join(" ")}`,
  );

  /**
   * And the turn itself hears it at its next tool call, through a
   * post-tool-use hook reading an inbox the host writes. The stub stands in
   * for the CLI: it waits for the inbox to fill, then runs the hook the way
   * claude would after a tool call, twice, as a turn with two tool calls does.
   */
  await api("/api/spawn", {
    id: "inbox-task",
    task: "hear news mid-turn",
    setup: {
      run: [
        "mkdir -p /opt/npm/bin",
        "cat > /opt/npm/bin/claude <<'STUB'",
        "#!/bin/sh",
        'dir="$(dirname "$AF_OUTBOX")"',
        // a hook has a stdin of its own; the turn's stays open while it runs
        'if [ "$AF_NODE" = impl ]; then',
        '  i=0; while [ ! -s "$dir/inbox/impl.jsonl" ] && [ $i -lt 120 ]; do',
        "    sleep 0.5; i=$((i+1))",
        "  done",
        '  node "$dir/af-inbox.mjs" claude < /dev/null > "$AF_REFS/hook-first.json"',
        '  node "$dir/af-inbox.mjs" claude < /dev/null > "$AF_REFS/hook-second.json"',
        "fi",
        "printf '%s' 'stub reply'",
        "STUB",
        "chmod +x /opt/npm/bin/claude",
      ].join("\n"),
      required: true,
    },
    workflow: {
      name: "inbox",
      nodes: [
        {
          id: "impl",
          exec: "claude",
          session: "coder",
          label: "Impl",
          description: "is told something mid-turn",
          run: "IMPL_RUN",
        },
        {
          id: "next",
          exec: "claude",
          session: "coder",
          label: "Next",
          description: "the same thread, a turn later",
          run: "NEXT_RUN",
        },
      ],
      edges: [{ from: "impl", to: "next" }],
    },
  });
  await until(
    "inbox-task",
    (t) => (t as unknown as Busy).runs?.some((r) => r.node === "impl" && r.status === "running"),
    120,
  );
  const sent = await api("/api/task/inbox-task/interject", { message: "MIDTURN_NOTE" });
  const inboxed = await settle("inbox-task", 90) as unknown as {
    status: string;
    seq: number;
    runs: { node: string; prompt?: string; received?: number[] }[];
  };
  const hookOut = (name: string) =>
    Deno.readTextFile(`${wsOf("inbox-task")}/refs/${name}`).catch(() => "");
  const hookFirst = await hookOut("hook-first.json");
  const hookSecond = await hookOut("hook-second.json");
  let context = "";
  try {
    context = JSON.parse(hookFirst).hookSpecificOutput?.additionalContext ?? "";
  } catch { /* checked below */ }
  check(
    "the hook hands a running turn the note, in the shape claude reads",
    sent.status === 200 && /MIDTURN_NOTE/.test(context),
    `${inboxed.status}: ${hookFirst.slice(0, 200) || "(no hook output)"}`,
  );
  check(
    "a later tool call is not handed it again",
    hookSecond.trim() === "",
    hookSecond.slice(0, 200),
  );
  const implRun = inboxed.runs.find((r) => r.node === "impl");
  const noteSeq = (await api("/api/task/inbox-task/log")).body
    .find((e: { kind: string; message: string }) =>
      e.kind === "operator" && e.message === "MIDTURN_NOTE"
    )?.seq;
  check(
    "the run records it as received",
    noteSeq !== undefined && !!implRun?.received?.includes(noteSeq),
    `seq ${noteSeq}, received ${JSON.stringify(implRun?.received)}`,
  );
  const nextPrompt = inboxed.runs.find((r) => r.node === "next")?.prompt ?? "";
  check(
    "and the thread's next prompt leaves it out, the thread having heard it",
    inboxed.status === "succeeded" && /NEXT_RUN/.test(nextPrompt) &&
      !/MIDTURN_NOTE/.test(nextPrompt),
    `${inboxed.status}: ${nextPrompt.replace(/\n/g, " ").slice(0, 200)}`,
  );

  // -------------------------------------------------------------------------
  console.log("\nrerunning past a node that has external effects\n");

  /**
   * The guard asks whether anything is out there to be duplicated, which is not
   * the same question as whether an external node is reachable. Refusing on
   * reachability alone put the same alarming message and the same --force in
   * front of a `ship` node that had never run, which teaches reflexive forcing.
   */
  await api("/api/spawn", {
    id: "effects-task",
    task: "one node before the one that touches the world",
    workflow: {
      name: "effects",
      nodes: [
        { id: "local", exec: "shell", label: "Local", description: "stays home", run: "echo A" },
        {
          id: "park",
          exec: "wait",
          label: "Park",
          description: "holds the task before it ships, so the rerun lands with ship unrun",
          wait: { ask: "ship it?" },
        },
        {
          id: "ship",
          exec: "shell",
          label: "Ship",
          description: "the one that touches the world",
          run: "echo SHIPPED",
          effects: "external",
        },
      ],
      edges: [{ from: "local", to: "park" }, { from: "park", to: "ship", when: "approve" }],
    },
  });
  await until("effects-task", (t) => t.status === "waiting");
  const beforeShip = await api("/api/task/effects-task/rerun", { from: "local" });
  check(
    "a rerun past an external node that has never run is allowed",
    beforeShip.status === 200,
    `${beforeShip.status} ${beforeShip.body.error ?? ""}`,
  );

  await until("effects-task", (t) => t.status === "waiting");
  await api("/api/task/effects-task/approve", { label: "approve" });
  await settle("effects-task");
  const afterShip = await api("/api/task/effects-task/rerun", { from: "local" });
  check(
    "once it has run, the same rerun asks for force",
    afterShip.status === 409 && /have already run/.test(afterShip.body.error ?? ""),
    `${afterShip.status} ${afterShip.body.error ?? ""}`,
  );

  // -------------------------------------------------------------------------
  console.log("\na prewarm that failed, long after it scrolled away\n");

  await api("/api/spawn", {
    id: "setup-task",
    task: "carry on with a broken prewarm",
    setup: "echo 'no toolchain for you' >&2; exit 3",
    workflow: shell("go", "echo RAN_ANYWAY"),
  });
  const prewarmed = await settle("setup-task");
  check(
    "a non-required setup failure does not stop the task",
    prewarmed.status === "succeeded",
    `${prewarmed.status}: ${prewarmed.error ?? ""}`,
  );
  check(
    "but it stays on the record, where af show reads it",
    prewarmed.setupExit === 3,
    `setupExit = ${JSON.stringify(prewarmed.setupExit)}`,
  );
  const setupLog = (await api("/api/task/setup-task/log")).body as {
    kind: string;
    to?: string | string[];
    message: string;
  }[];
  check(
    "and the agents are told, since they are the ones who meet it",
    setupLog.some((e) => e.kind === "setup" && e.to === "*" && /exited 3/.test(e.message)),
    setupLog.filter((e) => e.kind === "setup").map((e) => e.message).join(" | ").slice(0, 160),
  );

  // -------------------------------------------------------------------------
  console.log("\namending the task text itself\n");

  /**
   * Withdrawing a requirement is what an interjection cannot do: judges are
   * cold-session and re-read {{task}} every visit, so the old text outlives any
   * note about it. This proves the replacement reaches {{task}} on a node that
   * had not run yet, and that every agent node is told the old text is void.
   */
  await api("/api/spawn", {
    id: "amend-task",
    task: "ORIGINAL: also add section six",
    workflow: {
      name: "amendable",
      nodes: [
        {
          id: "park",
          exec: "wait",
          label: "Park",
          description: "holds the task while the operator rewrites what it is for",
          wait: { ask: "carry on?" },
        },
        {
          id: "read",
          exec: "shell",
          label: "Read",
          description: "renders the task text it is actually working from",
          run: "echo 'TASK IS: {{task}}'",
        },
      ],
      edges: [{ from: "park", to: "read", when: "approve" }],
    },
  });
  await until("amend-task", (t) => t.status === "waiting");
  const unchanged = await api("/api/task/amend-task/task", {
    task: "ORIGINAL: also add section six",
  });
  check(
    "replacing the text with itself is refused",
    unchanged.status === 400,
    `${unchanged.status} ${unchanged.body.error ?? ""}`,
  );
  const amended = await api("/api/task/amend-task/task", {
    task: "REVISED: section six is withdrawn",
  });
  check(
    "the replacement lands on the request",
    amended.status === 200 && amended.body.request?.task === "REVISED: section six is withdrawn",
    `${amended.status} ${JSON.stringify(amended.body.request?.task ?? amended.body.error)}`,
  );
  const amendLog = (await api("/api/task/amend-task/log")).body as {
    kind: string;
    to?: string | string[];
    key?: string;
    message: string;
  }[];
  check(
    "and is published to every agent node, for the threads that re-read nothing",
    amendLog.some((e) =>
      e.kind === "operator" && e.to === "*" && e.key === "task" &&
      /NO LONGER CURRENT/.test(e.message) && /section six is withdrawn/.test(e.message)
    ),
    amendLog.filter((e) => e.kind === "operator").map((e) => e.message.slice(0, 60)).join(" | "),
  );
  await api("/api/task/amend-task/approve", { label: "approve" });
  const read = await settle("amend-task");
  check(
    "a node that had not run yet renders the new text, not the old",
    /TASK IS: REVISED/.test(read.outputs?.read ?? ""),
    JSON.stringify(read.outputs?.read ?? read.error ?? ""),
  );

  // -------------------------------------------------------------------------
  console.log("\nthe revision a workspace is cut from\n");

  /**
   * The base is the repo's working-copy parents, which is invisible until
   * something built on it fails — usually at the first gate, half an hour in.
   * Skipped where there is no jj to ask.
   */
  const repo = await Deno.makeTempDir({ prefix: "agentflow-repo-" });
  // signing off: the host's own jj config may sign through an agent that has no
  // session in a test run, and a throwaway repo has nothing worth signing
  const jjArgs = (args: string[]) => ["--config", 'signing.behavior="drop"', ...args];
  const jj = async (...args: string[]) =>
    await new Deno.Command("jj", { args: jjArgs(["--repository", repo, ...args]), stderr: "null" })
      .output().then((r) => r.success, () => false);
  const haveJj = await new Deno.Command("jj", {
    args: jjArgs(["git", "init", repo]),
    stdout: "null",
    stderr: "null",
  }).output().then((r) => r.success, () => false);
  if (!haveJj) {
    console.log("  skip  no usable jj on this host");
  } else {
    await Deno.writeTextFile(`${repo}/README.md`, "hi\n");
    await jj("describe", "-m", "the base commit");
    await jj("bookmark", "create", "trunk", "-r", "@");
    await jj("new");
    const based = await api("/api/spawn", {
      id: "base-task",
      task: "report where this came from",
      repo,
      workflow: shell("go", "true"),
    });
    check(
      "spawn resolves the base revision the workspace will be cut from",
      /the base commit/.test(based.body.record?.base ?? ""),
      JSON.stringify(based.body.record?.base ?? based.body.error ?? ""),
    );
    check(
      "and names the bookmark on it, which is what an operator recognises",
      /trunk/.test(based.body.record?.base ?? ""),
      JSON.stringify(based.body.record?.base ?? ""),
    );
    const baseLog = (await api("/api/task/base-task/log")).body as { message: string }[];
    check(
      "it is on the event stream from second zero",
      baseLog.some((e) => /^base .*the base commit/.test(e.message)),
      baseLog.map((e) => e.message).join(" | ").slice(0, 160),
    );
    await api("/api/task/base-task/stop", {});

    // The record says one thing and the workspace is another: jj 0.48 cuts one
    // from the nearest immutable ancestors unless told where, which in a repo
    // like this one is the empty root commit. Asked of the workspace itself,
    // and again with the operator on a merge, where there is no one commit to name.
    const parents = shell(
      "parents",
      `jj log --no-graph -r @- -T 'description.first_line() ++ "\\n"' | sort | tr '\\n' ,`,
    );
    const cutFrom = async (id: string) => {
      const spawned = await api("/api/spawn", { id, task: "report", repo, workflow: parents });
      const done = await settle(id);
      return {
        commit: spawned.body.record?.baseCommit,
        got: String(done.outputs?.go ?? done.error ?? JSON.stringify(spawned.body)).trim(),
      };
    };
    const single = await cutFrom("base-single");
    check(
      "with no base asked for, the workspace is cut from the commit on the record",
      !!single.commit && single.got.endsWith("the base commit,"),
      JSON.stringify(single),
    );
    await jj("describe", "-m", "side one");
    await jj("new", "trunk", "-m", "side two");
    await jj("new", "subject(exact:'side one')", "@");
    const merged = await cutFrom("base-merge");
    check(
      "and from every parent when the operator's working copy is a merge",
      !merged.commit && merged.got.endsWith("side one,side two,"),
      JSON.stringify(merged),
    );
  }
  await Deno.remove(repo, { recursive: true }).catch(() => {});

  // -------------------------------------------------------------------------
  console.log("\na git repo gets a worktree\n");

  /**
   * The git half of a repo-backed task, end to end against a real container:
   * what the worktree is cut from, what is in it, what the operator can see of
   * it from their own repo, and what a teardown leaves behind. The fixture is
   * built to trip each thing that went wrong on paper — a base that is not
   * HEAD, a submodule, `commit.gpgsign` in the repo's config with no key
   * anywhere, an agent that rewrites a remote.
   *
   * The submodule's origin sits inside the repo directory, because that is the
   * one host path the container can see: it is `/repo/.sub-origin` in there,
   * and that is the URL `.gitmodules` carries. Cloning it is the file
   * transport, which git refuses for submodules unless told otherwise, so the
   * task passes `protocol.file.allow` through `GIT_CONFIG_*` — which also
   * shows the engine's own entries are added to the operator's, not over them.
   */
  const grepo = await Deno.makeTempDir({ prefix: "agentflow-git-" });
  const git = async (dir: string, ...args: string[]) => {
    // signing off, as for jj above: the host's own config may sign through an
    // agent that has no session in a test run
    const r = await new Deno.Command("git", {
      // deno-fmt-ignore
      args: [
        "-C", dir, "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false",
        "-c", "user.name=Fixture", "-c", "user.email=fixture@sandbox.test", ...args,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output().catch(() => undefined);
    return { ok: r?.success ?? false, out: new TextDecoder().decode(r?.stdout).trim() };
  };

  await git(grepo, "init", "-q", "-b", "main");
  await git(grepo, "config", "user.name", "Sandbox Operator");
  await git(grepo, "config", "user.email", "operator@sandbox.test");
  const subOrigin = `${grepo}/.sub-origin`;
  await Deno.mkdir(subOrigin);
  await git(subOrigin, "init", "-q", "-b", "main");
  await Deno.writeTextFile(`${subOrigin}/hello.txt`, "from the submodule\n");
  await git(subOrigin, "add", ".");
  await git(subOrigin, "commit", "-qm", "submodule content");
  const subSha = (await git(subOrigin, "rev-parse", "HEAD")).out;
  await Deno.writeTextFile(`${grepo}/.git/info/exclude`, ".sub-origin/\n", { append: true });

  await Deno.writeTextFile(`${grepo}/README.md`, "hi\n");
  await Deno.writeTextFile(
    `${grepo}/.gitmodules`,
    '[submodule "sub"]\n\tpath = sub\n\turl = /repo/.sub-origin\n',
  );
  await git(grepo, "update-index", "--add", "--cacheinfo", `160000,${subSha},sub`);
  await git(grepo, "add", "README.md", ".gitmodules");
  await git(grepo, "commit", "-qm", "the base commit");
  await git(grepo, "tag", "v1");
  const baseSha = (await git(grepo, "rev-parse", "HEAD")).out;
  await Deno.writeTextFile(`${grepo}/second.txt`, "later\n");
  await git(grepo, "add", "second.txt");
  await git(grepo, "commit", "-qm", "the second commit");
  const headSha = (await git(grepo, "rev-parse", "HEAD")).out;
  const SSH_REMOTE = "git@github.com:acme/widgets.git";
  await git(grepo, "remote", "add", "origin", SSH_REMOTE);
  await git(grepo, "config", "commit.gpgsign", "true");
  // not clean: the gitlink was written straight into the index, so the fixture's
  // own checkout has no `sub` directory and says so. What matters is that a
  // task leaves this exactly as it found it.
  const statusBefore = (await git(grepo, "status", "--porcelain")).out;

  if (!subSha || !baseSha || !headSha || baseSha === headSha) {
    console.log("  skip  no usable git on this host");
  } else {
    const fileTransport = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "protocol.file.allow",
      GIT_CONFIG_VALUE_0: "always",
    };
    const gitTask = await api("/api/spawn", {
      id: "git-task",
      task: "work in a worktree",
      repo: grepo,
      base: "v1",
      env: fileTransport,
      workflow: shell(
        "git-worktree",
        `set -eu
[ "$(git rev-parse HEAD)" = "$AF_BASE" ] || { echo "HEAD is not AF_BASE ($AF_BASE)"; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = af-git-task ] || { echo "on $(git rev-parse --abbrev-ref HEAD)"; exit 1; }
[ -f sub/hello.txt ] || { echo "the submodule was not checked out"; exit 1; }
[ ! -e second.txt ] || { echo "cut from HEAD rather than from the base it asked for"; exit 1; }
echo changed >> README.md
echo new > created.txt
git commit -qam "the agent's commit"
git remote set-url origin https://example.invalid/moved.git
echo "GIT-OK $(git log -1 --format='%an <%ae> %G?') count=$GIT_CONFIG_COUNT"`,
      ),
    });
    check(
      "a repo with no .jj in it is detected as git",
      gitTask.body.record?.vcs === "git",
      JSON.stringify(gitTask.body.record?.vcs ?? gitTask.body.error ?? ""),
    );
    check(
      "the base it asked for is resolved at spawn: the commit, what points at it, its age",
      gitTask.body.record?.baseCommit === baseSha &&
        /the base commit/.test(gitTask.body.record?.base ?? "") &&
        /tag: v1/.test(gitTask.body.record?.base ?? "") &&
        /ago$/.test(gitTask.body.record?.base ?? ""),
      JSON.stringify(gitTask.body.record?.base ?? gitTask.body.error ?? ""),
    );

    const gitDone = await settle("git-task", 180);
    check(
      "the worktree is on its own branch at that base, submodule and all",
      gitDone.status === "succeeded" && /GIT-OK/.test(gitDone.outputs?.go ?? ""),
      `${gitDone.status}: ${(gitDone.outputs?.go ?? gitDone.error ?? "").slice(-300)}`,
    );
    check(
      "commits in there are the operator's and unsigned, whatever the repo's config says",
      /GIT-OK Sandbox Operator <operator@sandbox\.test> N /.test(gitDone.outputs?.go ?? ""),
      (gitDone.outputs?.go ?? "").slice(-200),
    );
    check(
      "the engine's git settings are added to the task's own rather than replacing them",
      /count=5$/.test((gitDone.outputs?.go ?? "").trim()),
      (gitDone.outputs?.go ?? "").slice(-40),
    );
    check(
      "what it committed is on the branch in the operator's repo",
      (await git(grepo, "log", "-1", "--format=%s", "af-git-task")).out === "the agent's commit",
      (await git(grepo, "log", "-1", "--format=%s", "af-git-task")).out,
    );
    check(
      "what it did not commit is in the snapshot ref, untracked files included",
      (await git(grepo, "show", "refs/agentflow/af-git-task/snapshot:created.txt")).out === "new",
      (await git(grepo, "ls-tree", "-r", "--name-only", "refs/agentflow/af-git-task/snapshot")).out,
    );
    check(
      "a snapshot goes through a scratch index: the file it captured is still untracked",
      (await git(grepo, "ls-tree", "-r", "--name-only", "af-git-task")).out
        .split("\n").includes("created.txt") === false,
      (await git(grepo, "ls-tree", "-r", "--name-only", "af-git-task")).out,
    );
    check(
      "the worktree is locked, so a prune on the host cannot take it",
      /\nlocked/.test((await git(grepo, "worktree", "list", "--porcelain")).out),
      (await git(grepo, "worktree", "list", "--porcelain")).out,
    );
    check(
      "the operator's own checkout was never touched",
      (await git(grepo, "status", "--porcelain")).out === statusBefore &&
        (await git(grepo, "rev-parse", "HEAD")).out === headSha,
      (await git(grepo, "status", "--porcelain")).out,
    );
    const gitLog = (await api("/api/task/git-task/log")).body as { message: string }[];
    check(
      "a remote the container rewrote is put back, and the operator is told",
      (await git(grepo, "remote", "get-url", "origin")).out === SSH_REMOTE &&
        gitLog.some((e) => /put back: origin back to git@github\.com/.test(e.message)),
      (await git(grepo, "remote", "get-url", "origin")).out,
    );

    const cleaned = await api("/api/task/git-task/cleanup", { container: true, workspace: true });
    const cleanedLog = (await api("/api/task/git-task/log")).body as { message: string }[];
    const keptLine = cleanedLog.findLast((e) => /^cleaned up/.test(e.message))?.message ?? "";
    check(
      "cleanup takes the worktree out of the repo",
      cleaned.status === 200 &&
        !/\/ws\/git-task\/wc/.test((await git(grepo, "worktree", "list", "--porcelain")).out),
      (await git(grepo, "worktree", "list", "--porcelain")).out,
    );
    check(
      "and keeps what holds work, saying so: the branch with a commit, the uncommitted snapshot",
      /kept in .*branch af-git-task \(1 commit on it\)/.test(keptLine) &&
        /refs\/agentflow\/af-git-task\/snapshot/.test(keptLine) &&
        (await git(grepo, "rev-parse", "-q", "--verify", "refs/heads/af-git-task")).ok &&
        (await git(grepo, "rev-parse", "-q", "--verify", "refs/agentflow/af-git-task/snapshot")).ok,
      keptLine,
    );

    // nothing done, nothing kept: a finished task that made no change must not
    // leave a branch behind, or a hundred of them leave a hundred
    const idle = await api("/api/spawn", {
      id: "git-idle",
      task: "change nothing",
      repo: grepo,
      env: fileTransport,
      workflow: shell("idle", "true"),
    });
    check(
      "with no base asked for, the worktree is cut from HEAD",
      idle.body.record?.baseCommit === headSha,
      JSON.stringify(idle.body.record?.base ?? idle.body.error ?? ""),
    );
    await settle("git-idle", 180);
    check(
      "a second task takes a branch of its own beside the kept one",
      (await git(grepo, "rev-parse", "-q", "--verify", "refs/heads/af-git-idle")).ok,
      (await git(grepo, "branch", "--list")).out,
    );
    const removed = await api("/api/task/git-idle/remove", {});
    check(
      "removing a task that changed nothing leaves nothing: no branch, no snapshot",
      Array.isArray(removed.body.kept) && removed.body.kept.length === 0 &&
        !(await git(grepo, "rev-parse", "-q", "--verify", "refs/heads/af-git-idle")).ok &&
        !(await git(grepo, "rev-parse", "-q", "--verify", "refs/agentflow/af-git-idle/snapshot"))
          .ok,
      JSON.stringify(removed.body),
    );

    /**
     * --reset-workspace under git. The node leaves a file behind and fails; the
     * rerun restores the snapshot taken as that node started, so the second
     * visit must not find the file — and would, without the restore, because
     * nothing else ever removes it. The marker that makes the second visit pass
     * lives in refs, beside the checkout, where a restore has no business.
     */
    await api("/api/spawn", {
      id: "git-reset",
      task: "fail once, leaving litter",
      repo: grepo,
      env: fileTransport,
      workflow: shell(
        "reset",
        `[ ! -e litter.txt ] || { echo "LITTER SURVIVED"; exit 1; }
echo x > litter.txt
[ -e "$AF_REFS/once" ] && { echo "SECOND VISIT CLEAN"; exit 0; }
touch "$AF_REFS/once"; exit 1`,
      ),
    });
    const firstTry = await settle("git-reset", 180);
    const rerun = await api("/api/task/git-reset/rerun", { from: "go", resetWorkspace: true });
    const secondTry = await until(
      "git-reset",
      (t) => ["succeeded", "failed"].includes(t.status) && (t.runs?.length ?? 0) > 1,
      240,
    );
    check(
      "rerun --reset-workspace puts a git worktree's files back, new ones included",
      firstTry.status === "failed" && rerun.status === 200 && secondTry.status === "succeeded" &&
        /SECOND VISIT CLEAN/.test(secondTry.outputs?.go ?? ""),
      `${firstTry.status} → ${rerun.status} ${rerun.body.error ?? ""} → ${secondTry.status}: ` +
        (secondTry.outputs?.go ?? "").slice(-120),
    );
    await api("/api/task/git-reset/remove", {});
    await api("/api/task/git-task/remove", {});

    /**
     * What a git task's agents are told about where they are. It rides on the
     * appended system prompt rather than in any node's template, so the stub
     * over `claude` records its arguments this time, and a shell node reads
     * them back. The same stub trick as the prompt assertions further down.
     */
    await api("/api/spawn", {
      id: "git-note",
      task: "be told where you are",
      repo: grepo,
      env: fileTransport,
      setup: {
        run: [
          "mkdir -p /opt/npm/bin",
          "cat > /opt/npm/bin/claude <<'STUB'",
          "#!/bin/sh",
          `printf '%s\n' "$@" > "$AF_REFS/claude-args.txt"`,
          `printf '%s' '{"type":"result","result":"ok"}'`,
          "STUB",
          "chmod +x /opt/npm/bin/claude",
        ].join("\n"),
        required: true,
      },
      workflow: {
        name: "told",
        nodes: [
          {
            id: "agent",
            exec: "claude",
            session: "none",
            label: "Agent",
            description: "a turn whose arguments are the point",
            run: "anything",
          },
          {
            id: "go",
            exec: "shell",
            label: "Read back",
            description: "prints what the agent was started with",
            run: 'cat "$AF_REFS/claude-args.txt"',
          },
        ],
        edges: [{ from: "agent", to: "go" }],
      },
    });
    const told = (await settle("git-note", 180)).outputs?.go ?? "";
    check(
      "a git task's agents are told it is a worktree, which branch, and what it was cut from",
      /git worktree of the operator's repository/.test(told) && /`af-git-note`/.test(told) &&
        told.includes(headSha.slice(0, 12)) && /git diff \$AF_BASE/.test(told) &&
        !/jujutsu/.test(told),
      told.slice(-500),
    );
    await api("/api/task/git-note/remove", {});
  }

  // -------------------------------------------------------------------------
  console.log("\none task across several repos\n");

  /**
   * A jj repo and a git repo in one task, each cut its own way from its own
   * base and side by side in the working directory. Everything per-repo is
   * asserted per repo: the base, the workspace showing up in each repo's own
   * log, the snapshot, the reset, what teardown keeps — and the two things that
   * exist only here: `$AF_DIFF`, and a child asking for one of the repos by
   * the name its parent's agents see it under.
   */
  const mlib = await Deno.makeTempDir({ prefix: "agentflow-mlib-" });
  const mapp = await Deno.makeTempDir({ prefix: "agentflow-mapp-" });
  const mjj = async (...args: string[]) =>
    await new Deno.Command("jj", {
      args: jjArgs(["--repository", mlib, ...args]),
      stdout: "piped",
      stderr: "null",
    }).output().then(
      (r) => ({ ok: r.success, out: new TextDecoder().decode(r.stdout).trim() }),
      () => ({ ok: false, out: "" }),
    );
  const mlibReady = await new Deno.Command("jj", {
    args: jjArgs(["git", "init", mlib]),
    stdout: "null",
    stderr: "null",
  }).output().then((r) => r.success, () => false);
  await git(mapp, "init", "-q", "-b", "main");
  await git(mapp, "config", "user.name", "Sandbox Operator");
  await git(mapp, "config", "user.email", "operator@sandbox.test");
  await Deno.writeTextFile(`${mapp}/README.md`, "app\n");
  await git(mapp, "add", "README.md");
  await git(mapp, "commit", "-qm", "app base");
  await git(mapp, "tag", "v1");
  const appBase = (await git(mapp, "rev-parse", "HEAD")).out;
  await Deno.writeTextFile(`${mapp}/later.txt`, "later\n");
  await git(mapp, "add", "later.txt");
  await git(mapp, "commit", "-qm", "app later");

  if (!mlibReady || !appBase) {
    console.log("  skip  needs both jj and git on this host");
  } else {
    await Deno.writeTextFile(`${mlib}/README.md`, "lib\n");
    await mjj("describe", "-m", "lib base");
    await mjj("new");
    const libBase = (await mjj("log", "--no-graph", "-r", "@-", "-T", "commit_id")).out;

    const refused = await Promise.all([
      api("/api/spawn", { task: "x", repo: mapp, repos: [{ path: mlib }] }),
      api("/api/spawn", {
        task: "x",
        repos: [{ path: mlib, name: "a" }, { path: mapp, name: "a" }],
      }),
      api("/api/spawn", {
        task: "x",
        repos: [{ path: mlib, name: "Lib" }, { path: mapp, name: "lib" }],
      }),
      api("/api/spawn", { task: "x", repos: [{ path: mlib, name: "../up" }] }),
      api("/api/spawn", { task: "x", repos: [{ path: mlib }, { path: mlib, name: "again" }] }),
      api("/api/spawn", { task: "x", repos: [] }),
      api("/api/spawn", { task: "x", repos: [{ path: mapp, base: "no-such-rev" }] }),
    ]);
    check(
      "a request that cannot be laid out is refused at spawn, naming what is wrong",
      refused.every((r) => r.status === 400) &&
        /replaces repo/.test(refused[0].body.error) &&
        /both be \$AF_BASE_LIB/.test(refused[2].body.error) &&
        /no-such-rev/.test(refused[6].body.error),
      refused.map((r) => `${r.status} ${r.body.error ?? ""}`).join(" | "),
    );

    // a check answers what a spawn would do, every problem at once and by field,
    // and creates nothing
    const boardBefore = (await api("/api/board")).body.length;
    const checked = await api("/api/spawn/check", {
      task: "x",
      workflow: "no-such-graph",
      maxCostUsd: "5",
      repos: [{ path: mlib, name: "lib" }, { path: `${mapp}-missing`, name: "app" }],
    });
    const fields = (checked.body.issues ?? []).map((i: { field: string }) => i.field);
    check(
      "a spawn check reports every problem with the field it is in",
      checked.status === 200 && checked.body.ok === false && fields.includes("workflow") &&
        fields.includes("maxCostUsd") && fields.includes("repos.1.path"),
      JSON.stringify(checked.body.issues ?? checked.body),
    );
    check(
      "and still resolves the repos that are fine, base and all",
      checked.body.repos?.length === 1 && checked.body.repos[0].name === "lib" &&
        checked.body.repos[0].baseCommit === libBase,
      JSON.stringify(checked.body.repos),
    );
    const clean = await api("/api/spawn/check", {
      task: "x",
      workflow: shell("ok", "true"),
      repos: [{ path: mlib, name: "lib" }, { path: mapp, name: "app", base: "v1" }],
    });
    check(
      "a request that would spawn checks ok, names the id it would get, and creates nothing",
      clean.body.ok === true && typeof clean.body.id === "string" &&
        clean.body.repos?.[1]?.baseCommit === appBase &&
        (await api("/api/board")).body.length === boardBefore,
      JSON.stringify(clean.body),
    );
    const badGraph = await api("/api/spawn", { task: "x", workflow: "no-such-graph" });
    check(
      "a spawn naming an unknown workflow is refused with the field, not a server error",
      badGraph.status === 400 && badGraph.body.field === "workflow",
      `${badGraph.status} ${JSON.stringify(badGraph.body)}`,
    );

    const multiTask = await api("/api/spawn", {
      id: "multi-task",
      task: "change both",
      repos: [{ path: mlib, name: "lib" }, { path: mapp, name: "app", base: "v1" }],
      childWorkflows: {
        probe: shell(
          "probe",
          `set -eu
[ "$(pwd)" = "/ws/$AF_TASK/wc" ] || { echo "cwd $(pwd)"; exit 1; }
[ -d app ] && [ ! -e lib ] || { echo "has: $(ls)"; exit 1; }
[ "$(git -C app rev-parse --abbrev-ref HEAD)" = "af-$AF_TASK" ] || exit 1
[ "$(git -C app rev-parse HEAD)" = "$AF_BASE_APP" ] || exit 1
echo CHILD-OK`,
        ),
      },
      workflow: {
        name: "multi",
        nodes: [
          {
            id: "go",
            exec: "shell",
            label: "Go",
            description: "changes both repos and reads the change back",
            run: `set -eu
[ "$(pwd)" = /ws/multi-task/wc ] || { echo "cwd $(pwd)"; exit 1; }
[ -z "\${AF_BASE:-}" ] || { echo "AF_BASE set on a multi-repo task"; exit 1; }
[ -d lib/.jj ] || { echo "no jj workspace at lib"; exit 1; }
[ "$(git -C app rev-parse HEAD)" = "$AF_BASE_APP" ] || { echo "app not at its base"; exit 1; }
[ ! -e app/later.txt ] || { echo "app cut from HEAD, not v1"; exit 1; }
[ "$(git -C app rev-parse --abbrev-ref HEAD)" = af-multi-task ] || exit 1
echo appchange >> app/README.md
git -C app commit -qam "app change"
echo untracked > app/new-app.txt
echo libchange >> lib/README.md
jj -R lib describe -m "lib change" 2>/dev/null
"$AF_DIFF" > "$AF_REFS/diff.txt"
for want in '=== lib (jj' '=== app (git' libchange appchange new-app.txt; do
  grep -qF "$want" "$AF_REFS/diff.txt" || { echo "diff lacks $want"; cat "$AF_REFS/diff.txt"; exit 1; }
done
printf '%s\\n' "$AF_REPOS"
printf '%s\\n' '{"op":"spawn","from":"go","task":"probe a repo","title":"multi child","workflow":"probe","repos":["app"]}' >> "$AF_OUTBOX"
printf '%s\\n' '{"op":"spawn","from":"go","task":"reach out","title":"multi stray","workflow":"probe","repos":["/etc"]}' >> "$AF_OUTBOX"
echo MULTI-OK`,
          },
          {
            id: "after",
            exec: "shell",
            label: "After",
            description: "a boundary, so the spool is drained",
            run: "true",
          },
        ],
        edges: [{ from: "go", to: "after" }],
      },
    });
    const rec = multiTask.body.record ?? {};
    check(
      "each repo resolves its own vcs and base at spawn, and the record keeps them by name",
      rec.repos?.[0]?.name === "lib" && rec.repos?.[0]?.vcs === "jj" &&
        rec.repos?.[0]?.baseCommit === libBase && rec.repos?.[1]?.name === "app" &&
        rec.repos?.[1]?.vcs === "git" && rec.repos?.[1]?.baseCommit === appBase &&
        !rec.base && !rec.vcs,
      JSON.stringify(rec.repos ?? multiTask.body.error ?? ""),
    );
    const mlog = (await api("/api/task/multi-task/log")).body as { message: string }[];
    check(
      "each repo's base is on the event stream from second zero",
      mlog.some((e) => /^base lib: .*lib base/.test(e.message)) &&
        mlog.some((e) => /^base app: .*app base/.test(e.message)),
      mlog.map((e) => e.message).join(" | ").slice(0, 200),
    );
    const mdone = await settle("multi-task", 180);
    check(
      "the checkouts sit side by side under their names, each at its base, one diff over all",
      mdone.status === "succeeded" && /MULTI-OK/.test(mdone.outputs?.go ?? ""),
      `${mdone.status}: ${(mdone.outputs?.go ?? mdone.error ?? "").slice(-400)}`,
    );
    check(
      "the agents are told the repo names a child may be given",
      (mdone.outputs?.go ?? "").includes('["lib","app"]'),
      (mdone.outputs?.go ?? "").slice(-200),
    );
    check(
      "the jj repo shows af-<id> in its own log, with the work in it",
      (await mjj("log", "--no-graph", "-r", "af-multi-task@", "-T", "description")).out ===
        "lib change",
      (await mjj("log", "--no-graph", "-r", "af-multi-task@", "-T", "description")).out,
    );
    check(
      "the git repo shows af-<id> as a branch, and its snapshot ref holds the uncommitted file",
      (await git(mapp, "log", "-1", "--format=%s", "af-multi-task")).out === "app change" &&
        (await git(mapp, "show", "refs/agentflow/af-multi-task/snapshot:new-app.txt")).out ===
          "untracked",
      (await git(mapp, "log", "-1", "--format=%s", "af-multi-task")).out,
    );
    const runs = (mdone.runs ?? []) as { node: string; commits?: Record<string, string> }[];
    check(
      "a run's snapshot is kept per repo",
      Boolean(runs.find((r) => r.node === "go")?.commits?.lib) &&
        Boolean(runs.find((r) => r.node === "go")?.commits?.app),
      JSON.stringify(runs.map((r) => r.commits)),
    );

    const child = await until(
      "multi-child",
      (t) => ["succeeded", "failed"].includes(t.status),
      240,
    );
    check(
      "a child asks for one of its parent's repos by name and gets the parent's own entry",
      child.status === "succeeded" && /CHILD-OK/.test(child.outputs?.go ?? "") &&
        JSON.stringify(child.request?.repos) ===
          JSON.stringify([{ name: "app", path: mapp, base: "v1" }]),
      `${child.status} ${JSON.stringify(child.request?.repos ?? child.error ?? "")} ` +
        (child.outputs?.go ?? "").slice(-200),
    );
    const parentLog = (await api("/api/task/multi-task/log")).body as { message: string }[];
    check(
      "a path the parent does not have is refused, and the parent is told why",
      !(await api("/api/task/multi-stray")).body.id &&
        parentLog.some((e) => /may only use its parent's repos \(lib, app\)/.test(e.message)),
      parentLog.map((e) => e.message).filter((m) => /spawn|repos/.test(m)).join(" | "),
    );

    const mclean = await api("/api/task/multi-task/cleanup", { container: true, workspace: true });
    const mcleanLog = (await api("/api/task/multi-task/log")).body as { message: string }[];
    const mkept = mcleanLog.findLast((e) => /^cleaned up/.test(e.message))?.message ?? "";
    check(
      "cleanup forgets the jj workspace and keeps the git branch, saying which repo it is in",
      mclean.status === 200 &&
        !/af-multi-task/.test((await mjj("workspace", "list")).out) &&
        mkept.includes(`branch af-multi-task (1 commit on it) in ${mapp}`) &&
        (await git(mapp, "rev-parse", "-q", "--verify", "refs/heads/af-multi-task")).ok,
      `${mkept} / ${(await mjj("workspace", "list")).out}`,
    );

    await api("/api/spawn", {
      id: "multi-reset",
      task: "fail once, littering both repos",
      repos: [{ path: mlib, name: "lib" }, { path: mapp, name: "app" }],
      workflow: shell(
        "reset",
        `[ ! -e lib/litter.txt ] && [ ! -e app/litter.txt ] || { echo "LITTER SURVIVED"; exit 1; }
echo x > lib/litter.txt; echo x > app/litter.txt
[ -e "$AF_REFS/once" ] && { echo "SECOND VISIT CLEAN"; exit 0; }
touch "$AF_REFS/once"; exit 1`,
      ),
    });
    const mfirst = await settle("multi-reset", 180);
    const mrerun = await api("/api/task/multi-reset/rerun", { from: "go", resetWorkspace: true });
    const msecond = await until(
      "multi-reset",
      (t) => ["succeeded", "failed"].includes(t.status) && (t.runs?.length ?? 0) > 1,
      240,
    );
    check(
      "rerun --reset-workspace puts every repo's files back",
      mfirst.status === "failed" && mrerun.status === 200 && msecond.status === "succeeded" &&
        /SECOND VISIT CLEAN/.test(msecond.outputs?.go ?? ""),
      `${mfirst.status} → ${mrerun.status} ${mrerun.body.error ?? ""} → ${msecond.status}: ` +
        (msecond.outputs?.go ?? "").slice(-120),
    );
    await api("/api/task/multi-reset/remove", {});

    await api("/api/spawn", {
      id: "multi-note",
      task: "be told where you are",
      repos: [{ path: mlib, name: "lib" }, { path: mapp, name: "app", base: "v1" }],
      setup: {
        run: [
          "mkdir -p /opt/npm/bin",
          "cat > /opt/npm/bin/claude <<'STUB'",
          "#!/bin/sh",
          `printf '%s\n' "$@" > "$AF_REFS/claude-args.txt"`,
          `printf '%s' '{"type":"result","result":"ok"}'`,
          "STUB",
          "chmod +x /opt/npm/bin/claude",
        ].join("\n"),
        required: true,
      },
      workflow: {
        name: "told",
        nodes: [
          {
            id: "agent",
            exec: "claude",
            session: "none",
            label: "Agent",
            description: "a turn whose arguments are the point",
            run: "anything",
          },
          {
            id: "go",
            exec: "shell",
            label: "Read back",
            description: "prints what the agent was started with",
            run: 'cat "$AF_REFS/claude-args.txt"',
          },
        ],
        edges: [{ from: "agent", to: "go" }],
      },
    });
    // the file, not `outputs`: past 4000 chars the output keeps its head and
    // tail, and every flag added to the command moves the middle out of it
    const mnote = await settle("multi-note", 180);
    const mtold = await Deno.readTextFile(`${wsOf("multi-note")}/refs/go-1.txt`)
      .catch(() => mnote.outputs?.go ?? "");
    check(
      "a multi-repo task's agents are told each repo, how it was cut, and how to read the change",
      /spans 2 repositories/.test(mtold) && /lib +jj workspace `af-multi-note`/.test(mtold) &&
        /app +git worktree on branch `af-multi-note`/.test(mtold) &&
        mtold.includes(`${appBase.slice(0, 12)} ($AF_BASE_APP)`) && /\$AF_DIFF/.test(mtold) &&
        /submodule/.test(mtold),
      mtold.slice(-900),
    );
    await api("/api/task/multi-note/remove", {});
    await api("/api/task/multi-child/remove", {});
    await api("/api/task/multi-task/remove", {});
  }
  await Deno.remove(mlib, { recursive: true }).catch(() => {});
  await Deno.remove(mapp, { recursive: true }).catch(() => {});

  /**
   * LFS, from the repo's own store: the object is put there by the host's
   * git-lfs and no server exists, so a checkout that has the content got it
   * locally. Which of two right answers comes back depends on the image this
   * host has built — one with git-lfs smudges the file, one without is refused
   * before its first node rather than handed a pointer — so the image is asked
   * first and the matching one asserted. Skipped where the host has no git-lfs
   * to build the fixture with.
   */
  const lrepo = await Deno.makeTempDir({ prefix: "agentflow-lfs-" });
  const LFS_BODY = "not a pointer: ".padEnd(4096, "x");
  const lfs = [
    ["filter.lfs.clean", "git-lfs clean -- %f"],
    ["filter.lfs.smudge", "git-lfs smudge -- %f"],
    ["filter.lfs.process", "git-lfs filter-process"],
    ["filter.lfs.required", "true"],
  ].flatMap(([k, v]) => ["-c", `${k}=${v}`]);
  await git(lrepo, "init", "-q", "-b", "main");
  await Deno.writeTextFile(
    `${lrepo}/.gitattributes`,
    "*.bin filter=lfs diff=lfs merge=lfs -text\n",
  );
  await Deno.writeTextFile(`${lrepo}/big.bin`, LFS_BODY);
  await git(lrepo, ...lfs, "add", ".gitattributes", "big.bin");
  await git(lrepo, ...lfs, "commit", "-qm", "a file in lfs");
  const pointer = (await git(lrepo, "cat-file", "-p", "HEAD:big.bin")).out;
  if (!/^version https:\/\/git-lfs/.test(pointer)) {
    console.log("  skip  no git-lfs on this host to build the fixture with");
  } else {
    const imageHasLfs = await new Deno.Command("docker", {
      args: ["run", "--rm", "agentflow:latest", "sh", "-c", "command -v git-lfs"],
      stdout: "null",
      stderr: "null",
    }).output().then((r) => r.success, () => false);
    await api("/api/spawn", {
      id: "git-lfs",
      task: "read a file that lives in lfs",
      repo: lrepo,
      workflow: shell("lfs", 'echo "LFS-SIZE $(wc -c < big.bin)"; head -c 14 big.bin'),
    });
    const lfsDone = await settle("git-lfs", 180);
    if (imageHasLfs) {
      check(
        "an lfs file is checked out as its content, from the repo's own store",
        lfsDone.status === "succeeded" && /LFS-SIZE\s*4096/.test(lfsDone.outputs?.go ?? "") &&
          /not a pointer:/.test(lfsDone.outputs?.go ?? ""),
        `${lfsDone.status}: ${(lfsDone.outputs?.go ?? lfsDone.error ?? "").slice(-200)}`,
      );
    } else {
      check(
        "a repo that uses lfs is refused on an image with no git-lfs, not handed pointers",
        lfsDone.status === "failed" && /has no git-lfs/.test(lfsDone.error ?? "") &&
          !(lfsDone.runs?.length),
        `${lfsDone.status}: ${(lfsDone.error ?? "").slice(0, 200)}`,
      );
    }
    await api("/api/task/git-lfs/remove", {});
  }
  await Deno.remove(lrepo, { recursive: true }).catch(() => {});

  // refused at spawn, in terms of the field that was wrong, before any container
  const notRepo = await Deno.makeTempDir({ prefix: "agentflow-norepo-" });
  const refuse = async (name: string, req: Record<string, unknown>, want: RegExp) => {
    const r = await api("/api/spawn", {
      task: "never runs",
      workflow: shell("no", "true"),
      ...req,
    });
    check(
      name,
      r.status === 400 && want.test(r.body.error ?? ""),
      `${r.status} ${r.body.error ?? ""}`,
    );
  };
  await refuse(
    "a repo that is neither jj nor git is refused",
    { repo: notRepo },
    /neither a jj nor a git/,
  );
  await refuse(
    "so is a base that does not resolve",
    { repo: grepo, base: "no-such-rev" },
    /base "no-such-rev" does not resolve/,
  );
  await refuse("and a base with no repo to be a revision of", { base: "main" }, /has no repo/);
  await refuse(
    "a mount whose host path is not there is refused",
    { mounts: [{ host: `${notRepo}/missing`, at: "/mnt/x" }] },
    /does not exist/,
  );
  await refuse(
    "so is one aimed at the engine's own directories",
    { mounts: [{ host: notRepo, at: "/ws/elsewhere" }] },
    /under \/ws, \/repo, \/repos/,
  );
  await refuse(
    "including where a multi-repo task's repos are mounted",
    { mounts: [{ host: notRepo, at: "/repos/tunnel" }] },
    /under \/ws, \/repo, \/repos/,
  );
  await refuse(
    "an MCP server cannot take agentflow's own name",
    { mcp: { af: { command: "true" } } },
    /agentflow's own/,
  );
  await refuse(
    "and has to be a command or a url",
    { mcp: { spec: {} } },
    /exactly one of command/,
  );
  await refuse(
    "an image that reads as a flag is refused",
    { image: "--privileged" },
    /image must be/,
  );

  /**
   * The container knobs, through a real container: a read-only mount, an MCP
   * server beside agentflow's own, and an image named on the request — the
   * bundled one, which is enough to take the path a custom image takes.
   */
  await Deno.writeTextFile(`${notRepo}/hello`, "from the host\n");
  await api("/api/spawn", {
    id: "knobs-task",
    task: "look around",
    image: "agentflow:latest",
    mounts: [{ host: notRepo, at: "/mnt/fixture" }],
    mcp: { spec: { command: "spec-server", args: ["--stdio"], env: { SPEC_BACKEND: "fts5" } } },
    workflow: shell(
      "knobs",
      `cat /mnt/fixture/hello
touch /mnt/fixture/written 2>/dev/null && echo "MOUNT IS WRITABLE"
cat /ws/knobs-task/mcp.json`,
    ),
  });
  const knobs = await settle("knobs-task", 180);
  const knobsOut = knobs.outputs?.go ?? "";
  check(
    "a mount is visible in the container and read-only by default",
    /from the host/.test(knobsOut) && !/MOUNT IS WRITABLE/.test(knobsOut),
    `${knobs.status}: ${knobsOut.slice(0, 200)} ${knobs.error ?? ""}`,
  );
  check(
    "the task's MCP servers are in the agents' config beside agentflow's own",
    /"spec":\{"command":"spec-server","args":\["--stdio"\],"env":\{"SPEC_BACKEND":"fts5"\}\}/.test(
      knobsOut,
    ) &&
      /"af":\{"command":"node"/.test(knobsOut),
    knobsOut.slice(-300),
  );
  await api("/api/task/knobs-task/remove", {});
  await Deno.remove(notRepo, { recursive: true }).catch(() => {});
  await Deno.remove(grepo, { recursive: true }).catch(() => {});

  // -------------------------------------------------------------------------
  console.log("\ntelling a wedged turn from a slow one\n");

  /**
   * The watchdog kills a node that has gone quiet, but only after asking
   * whether it is actually stuck — a long silent build is the case it exists
   * to spare. That question is answered by reading the node's pidfile, and the
   * pidfile became per-visit while the watchdog kept asking for the per-node
   * name, so for a while the answer was "the process is gone" every time and
   * the check that protects slow nodes was the one killing them.
   *
   * Both halves are asserted because either alone passes for the wrong reason:
   * a watchdog that never fires spares the busy node too.
   *
   * `$SECONDS` and `:` are builtins — the busy loop burns cpu in the node's own
   * process and forks nothing, which is what the probe measures. `sleep` is the
   * opposite: a real child, and no cpu anywhere in the tree.
   *
   * Both start by printing, because the clock the watchdog reads is set by
   * output and a node that has produced nothing at all has no silence to
   * measure — it is never examined, and neither case would fire.
   */
  const IDLE_MIN = 1;
  const quiet = (run: string) => ({
    task: "stay quiet",
    workflow: shell("quiet", `echo started; ${run}`),
    idleMin: IDLE_MIN,
  });

  await api("/api/spawn", { id: "wedge-busy", ...quiet("while [ $SECONDS -lt 200 ]; do :; done") });
  await api("/api/spawn", { id: "wedge-idle", ...quiet("sleep 200") });

  // the threshold, plus a sweep interval and change for the probe's two samples
  const wedged = (t: Record<string, unknown>) =>
    ((t.runs ?? []) as { node: string; visit: number }[]).some((r) => r.visit > 1);
  await until("wedge-idle", wedged, 240);

  const idle = (await api("/api/task/wedge-idle")).body;
  const busy = (await api("/api/task/wedge-busy")).body;
  check(
    "a node burning no cpu is treated as wedged and run again",
    wedged(idle),
    JSON.stringify((idle.runs ?? []).map((r: { visit: number }) => r.visit)),
  );
  const idleLog = (await api("/api/task/wedge-idle/log")).body as { message: string }[];
  check(
    "and the operator is told which turn it was and how it was judged",
    idleLog.some((e) => /go#1.*burning no cpu/.test(e.message)),
    idleLog.map((e) => e.message).join(" | ").slice(0, 200),
  );
  check(
    "a node that is silent but burning cpu is left alone",
    !wedged(busy) && busy.status === "running",
    `${busy.status} ${JSON.stringify((busy.runs ?? []).map((r: { visit: number }) => r.visit))}`,
  );

  await api("/api/task/wedge-busy/stop", {});
  await api("/api/task/wedge-idle/stop", {});

  // -------------------------------------------------------------------------
  console.log("\nwhat a stop leaves running\n");

  /**
   * The most expensive way this can be wrong quietly: stop returns, the board
   * reads "stopped", and a turn nobody is watching goes on spending the
   * operator's model quota. It did — 255M tokens over the 2h47m it took a
   * cancelled reviewer to exhaust a weekly limit.
   *
   * Two survivors, asserted apart, because neither fix catches the other. The
   * turn is killed through the pid recorded for it, and the visit's own
   * cleanup deletes that file on the way out, so the kill only lands if it read
   * the pid first — the bug was that it did not. What the turn leaves behind is
   * not in that tree at all: `(sleep &)` reparents to pid 1 as soon as the
   * subshell exits, and no pidfile has ever pointed at it, so only a sweep of
   * the whole container finds it.
   *
   * Both are checked alive before the stop. A test that skipped that would pass
   * just as well against a node that never started.
   */
  const lingering = async (needle: string) => {
    const r = await new Deno.Command("docker", {
      args: [
        "exec",
        "af-stop-orphans",
        "sh",
        "-c",
        // This script carries the needle in its own cmdline, and every `$(...)`
        // forks another copy of it — matching on its own marker excludes the
        // counting shell and its forks alike, where matching on $$ misses them.
        `n=0; for d in /proc/[0-9]*; do ` +
        `c=$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null); ` +
        `case "$c" in *AFPROBE*) continue;; esac; ` +
        `case "$c" in *"${needle}"*) n=$((n+1));; esac; done; echo $n # AFPROBE`,
      ],
      stdout: "piped",
      stderr: "null",
    }).output().catch(() => null);
    return r ? Number(new TextDecoder().decode(r.stdout).trim() || "-1") : -1;
  };

  await api("/api/spawn", {
    id: "stop-orphans",
    task: "leave things running",
    workflow: shell("linger", "echo started\n(sleep 3131 &)\nsleep 3130"),
  });
  await until(
    "stop-orphans",
    (t) => t.status === "running" && (t as unknown as { runs?: unknown[] }).runs?.length === 1,
    60,
  );
  // the turn prints before it sleeps, so output is what says the shell got there
  for (let i = 0; i < 40 && await lingering("sleep 3130") < 1; i++) {
    await new Promise((r) => setTimeout(r, 500));
  }
  const turnBefore = await lingering("sleep 3130");
  const orphanBefore = await lingering("sleep 3131");
  check(
    "the turn and what it left running are both up before the stop",
    turnBefore === 1 && orphanBefore === 1,
    `turn ${turnBefore}, orphan ${orphanBefore}`,
  );

  await api("/api/task/stop-orphans/stop", {});
  const turnAfter = await lingering("sleep 3130");
  const orphanAfter = await lingering("sleep 3131");
  check(
    "stop kills the turn inside the container, not just the local client",
    turnAfter === 0,
    `${turnAfter} still running`,
  );
  check(
    "and sweeps what the turn left behind, which no pidfile names",
    orphanAfter === 0,
    `${orphanAfter} still running`,
  );
  // Not a count of "sleep infinity": under --init pid 1 is docker's tini, whose
  // own cmdline carries the whole keepalive script, so a healthy container has
  // two matches. The question is whether the keepalive is alive, and it names
  // itself.
  const keepalive = await new Deno.Command("docker", {
    args: [
      "exec",
      "af-stop-orphans",
      "sh",
      "-c",
      'k=$(cat /run/af-keepalive.pid) && kill -0 "$k" && echo "up $k"',
    ],
    stdout: "piped",
    stderr: "piped",
  }).output().catch(() => null);
  const keepaliveOut = keepalive
    ? new TextDecoder().decode(keepalive.stdout).trim() ||
      new TextDecoder().decode(keepalive.stderr).trim()
    : "docker exec failed";
  check(
    "the container itself is left up, as a stop promises",
    keepalive?.success === true && /^up \d+$/.test(keepaliveOut),
    `keepalive: ${keepaliveOut}`,
  );
} finally {
  await teardown();
}

console.log(`\n${failures ? `${failures} FAILED` : "all passed"}`);
Deno.exit(failures ? 1 : 0);
