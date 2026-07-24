/**
 * Codex and copilot as task agents, end to end: the real CLIs from the task
 * image, driven by a daemon of its own, with only the model API faked
 * (fake-models.mjs). What it covers is the CLIs' own behaviour, which a stub
 * would only repeat back: prompts on stdin, commands that outlast a call, the
 * usage records, compaction of an idle thread, and a usage limit.
 *
 * Neither provider is reached and no credential is needed. Run it after moving
 * either CLI to a new version. Needs docker and the agentflow:latest image.
 *
 *   deno run --allow-all scripts/agents-e2e.ts
 */
const PORT = 4296;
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

// deno-lint-ignore no-explicit-any
type Task = any;

/** poll the record until it looks the way the next step needs it to; 500ms a try */
const until = async (id: string, want: (t: Task) => boolean, tries = 120): Promise<Task> => {
  for (let i = 0; i < tries; i++) {
    const { body } = await api(`/api/task/${id}`);
    if (want(body)) return body;
    await new Promise((r) => setTimeout(r, 500));
  }
  return (await api(`/api/task/${id}`)).body;
};

const done = (t: Task) => ["succeeded", "failed", "stopped"].includes(t.status);
const brief = (t: Task) =>
  `${t.status} wait=${JSON.stringify(t.wait ?? null)} error=${t.error ?? ""}`;

// ---------------------------------------------------------------------------

// a closed port under WSL's mirrored networking drops the connection instead of refusing it
const probe = { signal: AbortSignal.timeout(3000) };
if ((await fetch(`${URL_}/api/board`, probe).then(() => true, () => false))) {
  console.error(`something is already listening on ${PORT}; stop it and re-run`);
  Deno.exit(2);
}

const home = await Deno.makeTempDir({ prefix: "agentflow-agents-" });
await Deno.mkdir(`${home}/.config/agentflow`, { recursive: true });
await Deno.writeTextFile(
  `${home}/.config/agentflow/codex-auth.json`,
  JSON.stringify({ OPENAI_API_KEY: "fake" }),
);
await Deno.writeTextFile(`${home}/.config/agentflow/copilot-token`, "fake");

const daemon = new Deno.Command(Deno.execPath(), {
  args: ["run", "--allow-all", MAIN],
  env: {
    HOME: home,
    AGENTFLOW_PORT: String(PORT),
    AGENTFLOW_TEST_IDLE_COMPACT_MS: "3000",
    // over the file, so that a token in the operator's shell is never used
    COPILOT_GITHUB_TOKEN: "fake",
  },
  stdout: "null",
  stderr: "null",
}).spawn();

const teardown = async () => {
  const ids = await api("/api/board").then((r) => (r.body as { id: string }[]).map((t) => t.id))
    .catch(() => [] as string[]);
  try {
    daemon.kill("SIGTERM");
  } catch { /* already gone */ }
  await daemon.status;
  for (const id of ids) {
    await new Deno.Command("docker", { args: ["rm", "-f", "-v", `af-${id}`] }).output()
      .catch(() => {});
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

const FAKE = await Deno.readTextFile(new URL("./fake-models.mjs", import.meta.url));

/**
 * Puts the fake in the container, and a wrapper ahead of each CLI on PATH that
 * starts it when it is not up (a parked container is stopped, and takes it
 * along) and points the real CLI at it.
 */
const setup = (id: string, script: unknown[]) => ({
  required: true,
  run: `
mkdir -p /opt/npm/bin /ws/${id}/fake
cat > /ws/${id}/fake/script.json <<'EOF_SCRIPT'
${JSON.stringify(script)}
EOF_SCRIPT
cat > /opt/fake-models.mjs <<'EOF_FAKE'
${FAKE}
EOF_FAKE
cat > /opt/fake-up <<'EOF_UP'
up() { node -e 'fetch("http://127.0.0.1:7100/up").then(() => process.exit(0), () => process.exit(1))'; }
up && exit 0
nohup node /opt/fake-models.mjs /ws/${id}/fake 7100 </dev/null >/dev/null 2>&1 &
for _ in $(seq 50); do up && exit 0; sleep 0.2; done
echo 'the fake model API never came up' >&2; exit 1
EOF_UP
cat > /opt/npm/bin/codex <<'EOF_CODEX'
#!/bin/sh
sh /opt/fake-up || exit 1
export FAKE_KEY=x
exec /root/.nix-profile/bin/codex -c model_provider=fake \\
  -c 'model_providers.fake={name="fake",base_url="http://127.0.0.1:7100/v1",wire_api="responses",env_key="FAKE_KEY"}' "$@"
EOF_CODEX
cat > /opt/npm/bin/copilot <<'EOF_COPILOT'
#!/bin/sh
sh /opt/fake-up || exit 1
export COPILOT_OFFLINE=true COPILOT_PROVIDER_API_KEY=x COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:7100/v1
/root/.nix-profile/bin/copilot "$@"
code=$?
# copilot reports a cache lifetime only for GitHub's own models
echo '{"type":"session.usage_checkpoint","data":{"modelCacheState":[{"modelId":"x","cacheTtlSeconds":1800}]}}'
exit $code
EOF_COPILOT
chmod +x /opt/npm/bin/codex /opt/npm/bin/copilot
`,
});

/** a prompt past what linux takes as one argument, with an end to look for */
const LONG = "word ".repeat(40_000) + "END_OF_PROMPT";

const thread = (exec: string, script: unknown[]) => ({
  id: `${exec}-thread`,
  task: "work, park, work again on the same thread",
  agents: { [exec]: { idleCompactAt: 20_000 } },
  setup: setup(`${exec}-thread`, script),
  workflow: {
    name: exec,
    nodes: [
      {
        id: "work",
        exec,
        session: "coder",
        label: "Work",
        description: "fills the thread",
        run: LONG,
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
        exec,
        session: "coder",
        label: "Again",
        description: "resumes it",
        run: "AGAIN",
      },
    ],
    edges: [{ from: "work", to: "park" }, { from: "park", to: "again", when: "go" }],
  },
});

const ws = (id: string) => `${home}/.local/state/agentflow/ws/${id}`;
const request = (id: string, n: number) =>
  Deno.readTextFile(`${ws(id)}/fake/req-${n}.json`).catch(() => "");

/** spawn it, let it park and be compacted, wake it, and return each stage */
const follow = async (exec: string, script: unknown[]) => {
  const id = `${exec}-thread`;
  const spawned = await api("/api/spawn", thread(exec, script));
  if (spawned.status !== 200) throw new Error(JSON.stringify(spawned.body));
  const parked = await until(id, (t) => t.status === "waiting" || done(t), 180);
  const compacted = await until(
    id,
    (t) => t.sessions?.coder?.compactedAt || done(t),
    60,
  );
  await api(`/api/task/${id}/emit`, { kind: "go", message: "go" });
  const finished = await until(id, done, 120);
  return { id, parked, compacted, finished };
};
// deno-lint-ignore no-explicit-any
const runOf = (t: Task, node: string): any => t.runs?.findLast((r: any) => r.node === node);

try {
  if (!await ready()) {
    console.error(`agents daemon never answered on ${PORT}`);
    await teardown();
    Deno.exit(2);
  }

  /** an hour out, to the second, as codex's rate-limit headers have it */
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  const [codex, copilot, limited] = await Promise.all([
    follow("codex", [
      {
        call: "exec_command",
        args: { cmd: "sleep 8; echo BUILD_OK; touch built", yield_time_ms: 1000 },
      },
      {
        call: "write_stdin",
        args: { session_id: "SESSION", chars: "", yield_time_ms: 600_000 },
      },
      { text: "CODEX_DONE", tokens: 90_000 },
      { text: "SUMMARY", tokens: 90_100 },
      { text: "CODEX_AGAIN", tokens: 9_000 },
    ]),
    follow("copilot", [
      {
        call: "bash",
        args: {
          command: "sleep 8; echo BUILD_OK; touch built",
          description: "build",
          mode: "async",
          shellId: "b",
        },
      },
      { text: "COPILOT_WAITING", tokens: 50_000 },
      { text: "COPILOT_DONE", tokens: 50_100 },
      { text: "<summary>SHORT</summary>", tokens: 50_200 },
      { text: "COPILOT_AGAIN", tokens: 9_000 },
    ]),
    (async () => {
      await api("/api/spawn", {
        id: "codex-limit",
        task: "run into the usage limit",
        setup: setup("codex-limit", [
          {
            status: 429,
            headers: {
              "x-codex-primary-used-percent": "100",
              "x-codex-primary-window-minutes": "300",
              "x-codex-primary-reset-at": String(resetsAt),
            },
            body: { error: { type: "usage_limit_reached", message: "x", resets_at: resetsAt } },
          },
        ]),
        workflow: {
          name: "limit",
          nodes: [{ id: "n", exec: "codex", label: "N", description: "one turn", run: "RUN" }],
          edges: [],
        },
      });
      return until("codex-limit", (t) => t.status === "waiting" || done(t), 180);
    })(),
  ]);

  for (
    const [name, r, reply] of [["codex", codex, "CODEX"], ["copilot", copilot, "COPILOT"]] as const
  ) {
    console.log(`\n${name}\n`);
    const work = runOf(r.compacted, "work");
    if (r.finished.status !== "succeeded") {
      const log = `${home}/.local/state/agentflow/logs/${r.id}/work-1.log`;
      console.log((await Deno.readTextFile(log).catch(String)).slice(-2000));
    }
    const first = await request(r.id, 0);
    check(
      "a prompt past the size of an argument reaches the model whole",
      first.includes("END_OF_PROMPT"),
      `${brief(r.parked)} first request is ${first.length} bytes`,
    );
    const results = (await request(r.id, 2)) + (await request(r.id, 1));
    check(
      "a command that outlasts its call is waited for, and the reply after it is the output",
      results.includes("BUILD_OK") && work?.output?.trim() === `${reply}_DONE`,
      `output=${work?.output} ${brief(r.parked)}`,
    );
    check(
      "the run says how full the thread is and how long its cache lasts",
      work?.llm?.contextTokens > 20_000 && work.llm.cacheTtlMs === 1_800_000,
      JSON.stringify(work?.llm),
    );
    const session = r.compacted.sessions?.coder;
    check(
      "parked, the thread is compacted before its cache expires",
      session?.compactedAt && session.contextTokens < work?.llm?.contextTokens / 2,
      JSON.stringify(session),
    );
    const again = runOf(r.finished, "again");
    const last = await request(r.id, 4);
    check(
      "and the next turn carries on from the summary, without the old prompt",
      r.finished.status === "succeeded" && again?.output?.trim() === `${reply}_AGAIN` &&
        last.includes("AGAIN") && /SUMMARY|SHORT/.test(last) && last.length < first.length,
      `${brief(r.finished)} output=${again?.output} last request is ${last.length} bytes`,
    );
    check(
      "whose tokens are its own, not the thread's running total",
      again?.llm?.inputTokens + (again?.llm?.cacheRead ?? 0) < 20_000,
      JSON.stringify(again?.llm),
    );
  }

  console.log("\nusage limit\n");
  const until_ = Date.parse(limited.wait?.until ?? "") / 1000;
  check(
    "codex's refusal parks the node until the window its record names",
    limited.wait?.reason === "usage" && until_ >= resetsAt && until_ < resetsAt + 300,
    brief(limited),
  );
} finally {
  await teardown();
}

console.log(`\n${failures ? `${failures} FAILED` : "all passed"}`);
Deno.exit(failures ? 1 : 0);
