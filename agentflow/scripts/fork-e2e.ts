/**
 * Fork/join, end to end: real containers running shell branches at the same
 * time. Boots its own daemon on a spare port with a throwaway HOME, like
 * sandbox-e2e, so nothing here touches the board you have running. No model is
 * reached. Needs docker and the agentflow:latest image.
 *
 *   deno run --allow-all scripts/fork-e2e.ts
 */
const PORT = 4298;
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

const until = async (id: string, want: (t: Task) => boolean, tries = 180): Promise<Task> => {
  for (let i = 0; i < tries; i++) {
    const { body } = await api(`/api/task/${id}`);
    if (want(body)) return body;
    await new Promise((r) => setTimeout(r, 500));
  }
  return (await api(`/api/task/${id}`)).body;
};
const settled = (t: Task) => ["succeeded", "failed", "stopped", "waiting"].includes(t.status);
const runsOf = (t: Task, node: string) => (t.runs ?? []).filter((r: Task) => r.node === node);
const last = (t: Task, node: string) => runsOf(t, node).at(-1);

const sh = (id: string, run: string) => ({ id, exec: "shell", label: id, description: id, run });
const fork = (id: string, join: string) => ({
  id,
  exec: "fork",
  label: id,
  description: id,
  fork: { join },
});
const join = (id: string, f: string, extra: Record<string, unknown> = {}) => ({
  id,
  exec: "join",
  label: id,
  description: id,
  join: { fork: f, ...extra },
});

// a closed port under WSL's mirrored networking drops the connection instead of refusing it
const probe = { signal: AbortSignal.timeout(3000) };
if ((await fetch(`${URL_}/api/board`, probe).then(() => true, () => false))) {
  console.error(`something is already listening on ${PORT}; stop it and re-run`);
  Deno.exit(2);
}
const home = await Deno.makeTempDir({ prefix: "agentflow-fork-" });
await Deno.mkdir(`${home}/.config/agentflow`, { recursive: true });
const daemon = new Deno.Command(Deno.execPath(), {
  args: ["run", "--allow-all", MAIN],
  env: { HOME: home, AGENTFLOW_PORT: String(PORT) },
  stdout: "piped",
  stderr: "piped",
}).spawn();

const teardown = async () => {
  const ids = await api("/api/board").then((r) => (r.body as { id: string }[]).map((t) => t.id))
    .catch(() => [] as string[]);
  try {
    daemon.kill("SIGTERM");
  } catch { /* gone */ }
  await daemon.status;
  for (const id of ids) {
    await new Deno.Command("docker", { args: ["rm", "-f", `af-${id}`] }).output().catch(() => {});
  }
  await Deno.remove(home, { recursive: true }).catch(() => {});
};

try {
  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    up = await fetch(`${URL_}/api/board`).then((r) => r.ok, () => false);
    if (!up) await new Promise((r) => setTimeout(r, 500));
  }
  if (!up) throw new Error("daemon never answered");

  // -------------------------------------------------------------------------
  console.log("\nbranches run at the same time, and the join waits for all of them\n");
  {
    const { body } = await api("/api/spawn", {
      id: "par",
      task: "x",
      workflow: {
        name: "par",
        nodes: [
          fork("f", "j"),
          sh("a", "sleep 5; echo a done"),
          sh("b", "sleep 5; echo b done"),
          sh("c", "sleep 5; exit 1"),
          join("j", "f"),
          sh("after", "echo after"),
        ],
        edges: [
          { from: "f", to: "a" },
          { from: "f", to: "b" },
          { from: "f", to: "c" },
          { from: "a", to: "j" },
          { from: "b", to: "j" },
          { from: "c", to: "j", when: "fail" },
          { from: "j", to: "after" },
        ],
      },
    });
    check("spawned", !body.error, body.error);
    await until("par", (t) => runsOf(t, "a").length > 0);
    const t1 = Date.now();
    const t = await until("par", settled);
    check("the task succeeded", t.status === "succeeded", `${t.status} ${t.error ?? ""}`);
    const [a, b, c] = ["a", "b", "c"].map((n) => last(t, n));
    const overlap = a && b && c &&
      Date.parse(a.startedAt) < Date.parse(b.finishedAt) &&
      Date.parse(b.startedAt) < Date.parse(a.finishedAt) &&
      Date.parse(c.startedAt) < Date.parse(a.finishedAt);
    check("the three branches overlapped in time", Boolean(overlap), JSON.stringify([a, b, c]));
    const ran = Date.now() - t1;
    check("together they took about one branch's time, not three", ran < 13_000, `${ran}ms`);
    const j = last(t, "j");
    check(
      "the join recorded every branch's label",
      j?.status === "ok" &&
        j.data?.branches?.a?.label === "ok" && j.data?.branches?.c?.label === "fail",
      JSON.stringify(j),
    );
    check("and the graph went on from the join", last(t, "after")?.status === "ok");
    check(
      "the fork recorded one instant run",
      runsOf(t, "f").length === 1 && last(t, "f").status === "ok",
    );
  }

  // -------------------------------------------------------------------------
  console.log("\nan `all` join takes any label a branch routes in on, not only success\n");
  {
    await api("/api/spawn", {
      id: "labels",
      task: "x",
      workflow: {
        name: "labels",
        nodes: [
          fork("f", "j"),
          {
            ...sh("p", "echo 'ROUTE: nope'"),
            outcome: { kind: "pattern", pattern: "ROUTE: (\\w+)", map: { nope: "nope" } },
          },
          {
            ...sh("q", "echo 'ROUTE: nope'"),
            outcome: { kind: "pattern", pattern: "ROUTE: (\\w+)", map: { nope: "nope" } },
          },
          join("j", "f"),
        ],
        edges: [
          { from: "f", to: "p" },
          { from: "f", to: "q" },
          { from: "p", to: "j", when: "nope" },
          { from: "q", to: "j", when: "nope" },
        ],
      },
    });
    const t = await until("labels", settled);
    check(
      "the join is ok when every branch ended on a non-success label",
      last(t, "j")?.status === "ok",
      JSON.stringify(last(t, "j")),
    );
  }

  // -------------------------------------------------------------------------
  console.log("\nan `any` join takes the first winner and cancels the rest\n");
  {
    await api("/api/spawn", {
      id: "any",
      task: "x",
      workflow: {
        name: "any",
        nodes: [
          fork("f", "j"),
          sh("fast", "sleep 1; echo fast"),
          sh("slow", "sleep 60; echo slow"),
          join("j", "f", { wait: "any" }),
        ],
        edges: [
          { from: "f", to: "fast" },
          { from: "f", to: "slow" },
          { from: "fast", to: "j" },
          { from: "slow", to: "j" },
        ],
      },
    });
    const t = await until("any", settled, 120);
    check(
      "the task succeeded without waiting for the slow branch",
      t.status === "succeeded",
      t.status,
    );
    check(
      "the slow branch's turn is recorded as cancelled",
      last(t, "slow")?.status === "cancelled",
      JSON.stringify(last(t, "slow")),
    );
    check("the join names the winner", last(t, "j")?.data?.branches?.fast?.label === "ok");
  }

  // -------------------------------------------------------------------------
  console.log("\na quorum that can no longer be met fails early\n");
  {
    await api("/api/spawn", {
      id: "quorum",
      task: "x",
      workflow: {
        name: "quorum",
        nodes: [
          fork("f", "j"),
          sh("x1", "exit 1"),
          sh("x2", "sleep 1; exit 1"),
          sh("x3", "sleep 60"),
          join("j", "f", { wait: { quorum: 2 } }),
          sh("lost", "echo lost"),
        ],
        edges: [
          { from: "f", to: "x1" },
          { from: "f", to: "x2" },
          { from: "f", to: "x3" },
          { from: "x1", to: "j", when: "fail" },
          { from: "x2", to: "j", when: "fail" },
          { from: "x3", to: "j" },
          { from: "j", to: "lost", when: "fail" },
        ],
      },
    });
    const t = await until("quorum", settled, 120);
    check(
      "the join failed once two of three had failed",
      last(t, "j")?.status === "fail",
      JSON.stringify(last(t, "j")),
    );
    check("and routed on it", last(t, "lost")?.status === "ok");
    check("the third branch was cancelled", last(t, "x3")?.status === "cancelled");
  }

  // -------------------------------------------------------------------------
  console.log("\nstopping mid-fork and resuming reruns only what had not finished\n");
  {
    await api("/api/spawn", {
      id: "resume",
      task: "x",
      workflow: {
        name: "resume",
        nodes: [
          fork("f", "j"),
          sh("quick", "echo ran >> /tmp/quick.count; echo quick"),
          sh("long", "sleep 6; echo long"),
          join("j", "f"),
        ],
        edges: [
          { from: "f", to: "quick" },
          { from: "f", to: "long" },
          { from: "quick", to: "j" },
          { from: "long", to: "j" },
        ],
      },
    });
    await until(
      "resume",
      (t) => last(t, "quick")?.status === "ok" && last(t, "long")?.status === "running",
    );
    await api("/api/task/resume/stop", {});
    const stopped = await until("resume", (t) => t.status === "stopped");
    check("stopped", stopped.status === "stopped", stopped.status);
    check(
      "the checkpoint holds the finished branch's result",
      stopped.checkpoint?.node === "f" && stopped.checkpoint?.branches?.quick?.done?.label === "ok",
      JSON.stringify(stopped.checkpoint),
    );
    await api("/api/task/resume/resume", {});
    const t = await until("resume", (t) => settled(t) && t.status !== "stopped");
    check("the resumed task succeeded", t.status === "succeeded", `${t.status} ${t.error ?? ""}`);
    check(
      "the finished branch did not run again",
      runsOf(t, "quick").length === 1,
      `${runsOf(t, "quick").length} runs`,
    );
    check(
      "the interrupted one did",
      runsOf(t, "long").length === 2 && last(t, "long").status === "ok",
    );
  }

  // -------------------------------------------------------------------------
  console.log("\na park inside one branch does not stop its sibling\n");
  {
    await api("/api/spawn", {
      id: "park",
      task: "x",
      workflow: {
        name: "park",
        nodes: [
          fork("f", "j"),
          { id: "gate", exec: "wait", label: "Gate", description: "asks", wait: { ask: "go?" } },
          sh("other", "sleep 2; echo other"),
          join("j", "f"),
        ],
        edges: [
          { from: "f", to: "gate" },
          { from: "f", to: "other" },
          { from: "gate", to: "j", when: "yes" },
          { from: "other", to: "j" },
        ],
      },
    });
    const parked = await until("park", (t) => t.status === "waiting");
    check("the task parks on the gate", parked.wait?.node === "gate", JSON.stringify(parked.wait));
    check("after the sibling finished", last(parked, "other")?.status === "ok");
    const answered = await api("/api/task/park/approve", { label: "yes" });
    check("the gate takes an answer", !answered.body.error, answered.body.error);
    const t = await until("park", (t) => t.status !== "waiting" && settled(t));
    check("the task finishes", t.status === "succeeded", `${t.status} ${t.error ?? ""}`);
    check("the sibling ran once", runsOf(t, "other").length === 1);
    check("the join saw the gate's answer", last(t, "j")?.data?.branches?.gate?.label === "yes");
  }

  // -------------------------------------------------------------------------
  console.log("\nnested forks and loops inside a branch\n");
  {
    await api("/api/spawn", {
      id: "nest",
      task: "x",
      workflow: {
        name: "nest",
        nodes: [
          fork("f", "j"),
          sh("retry", "test -f /tmp/once || { touch /tmp/once; exit 1; }; echo second try"),
          fork("g", "k"),
          sh("c1", "sleep 1; echo c1"),
          sh("c2", "sleep 1; echo c2"),
          join("k", "g"),
          join("j", "f"),
        ],
        edges: [
          { from: "f", to: "retry" },
          { from: "f", to: "g" },
          { from: "retry", to: "retry", when: "fail" },
          { from: "retry", to: "j" },
          { from: "g", to: "c1" },
          { from: "g", to: "c2" },
          { from: "c1", to: "k" },
          { from: "c2", to: "k" },
          { from: "k", to: "j" },
        ],
      },
    });
    const t = await until("nest", settled);
    check("the task succeeded", t.status === "succeeded", `${t.status} ${t.error ?? ""}`);
    check("the loop inside a branch ran twice", runsOf(t, "retry").length === 2);
    check(
      "the inner join closed before the outer one",
      last(t, "k")?.status === "ok" &&
        last(t, "j")?.data?.branches?.g?.node === "k",
      JSON.stringify(last(t, "j")?.data),
    );

    const rerun = await api("/api/task/nest/rerun", { from: "c1" });
    check("a rerun from inside a branch is accepted", !rerun.body.error, rerun.body.error);
    const again = await until("nest", (t) => runsOf(t, "f").length === 2 && settled(t));
    check(
      "and restarts the outermost fork around it",
      runsOf(again, "f").length === 2 &&
        runsOf(again, "c2").length === 2,
      `${runsOf(again, "f").length} fork runs`,
    );
  }

  // -------------------------------------------------------------------------
  console.log("\na shared fork is read-only\n");
  {
    const repo = await Deno.makeTempDir({ prefix: "agentflow-fork-repo-" });
    const git = (...args: string[]) =>
      new Deno.Command("git", {
        args: ["-c", "commit.gpgsign=false", ...args],
        cwd: repo,
        env: {
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      }).output();
    await git("init", "-q", "-b", "main");
    await Deno.writeTextFile(`${repo}/README.md`, "hi\n");
    await git("add", "README.md");
    await git("commit", "-qm", "base");
    const spawned = await api("/api/spawn", {
      id: "ro",
      task: "x",
      repo,
      workflow: {
        name: "ro",
        nodes: [
          fork("f", "j"),
          sh("reader", "cat README.md"),
          sh("writer", "echo oops > stray.txt"),
          join("j", "f"),
          sh("caught", "echo caught"),
        ],
        edges: [
          { from: "f", to: "reader" },
          { from: "f", to: "writer" },
          { from: "reader", to: "j" },
          { from: "writer", to: "j" },
          { from: "j", to: "caught", when: "fail" },
        ],
      },
    });
    check("spawned on a git repo", !spawned.body.error, spawned.body.error);
    const t = await until("ro", settled);
    check(
      "the join fails when a branch changed the tree",
      last(t, "j")?.status === "fail" &&
        /read-only/.test(last(t, "j")?.output ?? ""),
      JSON.stringify(last(t, "j")),
    );
    check("and the graph routes on that", last(t, "caught")?.status === "ok");
    await api("/api/task/ro/remove", {});
    await Deno.remove(repo, { recursive: true }).catch(() => {});
  }

  // -------------------------------------------------------------------------
  console.log("\nthe bundled Delphi review, with every agent replaced by a shell stub\n");
  {
    const { bundled } = await import("../src/workflows.ts");
    const wf = structuredClone(bundled["implement-review"]);
    // the stubs' json has no single quotes, so it survives being quoted for sh
    const json = (o: unknown) => `printf '%s\\n' '${JSON.stringify(o)}'`;
    const round = `r=$(cat /tmp/round)`;
    const byRound = (first: unknown, later: unknown) =>
      `${round}; if [ "$r" = 1 ]; then ${json(first)}; else ${json(later)}; fi`;
    const approve = { verdict: "approve", summary: "fine", blocking: [], remarks: [] };
    const stubs: Record<string, string> = {
      implement: `n=$(cat /tmp/round 2>/dev/null || echo 0); echo $((n+1)) > /tmp/round; ` +
        json({ status: "ok", summary: "did the work" }),
      verify: json({ verdict: "approve", summary: "passes", blocking: [], checks: ["true: ok"] }),
      r1_claude: byRound(
        {
          verdict: "request_changes",
          summary: "racy",
          blocking: ["race in cache eviction"],
          remarks: [],
        },
        approve,
      ),
      r1_codex: byRound(approve, approve),
      r1_gemini: byRound(
        {
          verdict: "request_changes",
          summary: "naming",
          blocking: ["rename get to fetch"],
          remarks: ["typo"],
        },
        approve,
      ),
      // each voter also records the findings its prompt was rendered with
      r2_claude: `echo '{{pool.findings.r1_claude}} me={{pool.letters.r1_claude}}' > /tmp/seen; ` +
        json({
          status: "ok",
          summary: "s",
          votes: [{ id: "F1", vote: "uphold", reason: "mine" }, {
            id: "F2",
            vote: "reject",
            reason: "taste",
          }],
        }),
      r2_codex: json({
        status: "ok",
        summary: "s",
        votes: [{ id: "F1", vote: "uphold", reason: "reproduced" }, {
          id: "F2",
          vote: "reject",
          reason: "taste",
        }],
      }),
      r2_gemini: json({
        status: "ok",
        summary: "s",
        votes: [{ id: "F1", vote: "uphold", reason: "agreed" }, {
          id: "F2",
          vote: "uphold",
          reason: "mine",
        }],
      }),
      polish: "echo '{{review.remarks}}' > /tmp/remarks; echo polished",
    };
    for (const n of wf.nodes) {
      if (stubs[n.id] === undefined) continue;
      n.exec = "shell";
      n.run = stubs[n.id];
      n.followUp = undefined;
      n.model = undefined;
      n.effort = undefined;
    }
    const spawned = await api("/api/spawn", { id: "delphi", task: "x", workflow: wf });
    check("the stubbed panel graph spawns", !spawned.body.error, spawned.body.error);
    const t = await until("delphi", settled, 240);
    check(
      "the task succeeded",
      t.status === "succeeded",
      `${t.status} ${t.error ?? ""} ` +
        (t.runs ?? []).map((r: Task) => `${r.node}#${r.visit}:${r.status}`).join(" "),
    );
    const reviews = runsOf(t, "review");
    check("the tally ran once per round", reviews.length === 2, `${reviews.length}`);
    const first = reviews[0]?.data;
    check(
      "round one: the upheld finding blocks",
      reviews[0]?.status === "request_changes" &&
        first?.blocking?.length === 1 &&
        /race in cache eviction \(upheld 3\/3/.test(first.blocking[0]),
      JSON.stringify(first?.blocking),
    );
    check(
      "and the outvoted one became a remark",
      (first?.remarks ?? []).some((r: string) => /rename get to fetch.*upheld by 1\/3/.test(r)),
      JSON.stringify(first?.remarks),
    );
    check(
      "round two was unanimous, so the cross-exam ran only once",
      reviews[1]?.status === "approve" && runsOf(t, "cross").length === 1 &&
        runsOf(t, "r2_codex").length === 1,
      `${runsOf(t, "cross").length} cross-exams`,
    );
    check("the implementer went round twice", runsOf(t, "implement").length === 2);
    check("polish ran after approval", last(t, "polish")?.status === "ok");
    // a shell node's rendered command is its prompt, so this is what the template produced
    const text = `${last(t, "r2_claude")?.prompt ?? ""}\n${last(t, "polish")?.prompt ?? ""}`;
    check(
      "the cross-exam prompt numbered the findings, the others' in full and its own by position",
      /F1 \(yours\): your blocking item 1/.test(text) &&
        /F2 \(reviewer C\): rename get to fetch/.test(text) && /me=A/.test(text),
      text,
    );
    check("polish got the tally's remarks", /rename get to fetch/.test(text), text);
  }
} catch (e) {
  console.error(e);
  failures++;
} finally {
  await teardown();
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
Deno.exit(failures ? 1 : 0);
