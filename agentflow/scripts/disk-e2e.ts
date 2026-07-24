/**
 * The disk floor, end to end: what a task does when the host drops under
 * AGENTFLOW_MIN_FREE_GB and comes back.
 *
 * The incident this exists for: a task parked at a wait node was woken by an
 * event, the relaunch that wake started was refused on disk, and the disk park
 * replaced the woken one. When room came back it woke on "proceed", the wait
 * node routed on that, no edge carried it, and the task died.
 *
 * Boots its own daemon on a spare port with a throwaway HOME, like
 * sandbox-e2e, and fakes free space through AGENTFLOW_TEST_FREE_GB_FILE rather
 * than filling a disk. Needs docker and the agentflow:latest image; nothing
 * reaches a model.
 *
 *   deno run --allow-all scripts/disk-e2e.ts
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
/** the daemon checks every 5s sweep under the hook; this is a few of them */
const SEES_IT = 60;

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

/** the daemon's sweep is 5s and reads the hook's file on every one */
const sweeps = (n: number) => new Promise((r) => setTimeout(r, n * 5000 + 1000));

const done = (t: Task) => ["succeeded", "failed", "stopped"].includes(t.status);
const brief = (t: Task) =>
  `${t.status} wait=${JSON.stringify(t.wait ?? null)} error=${t.error ?? ""}`;

const node = (id: string, extra: Record<string, unknown>) => ({
  id,
  label: id,
  description: id,
  ...extra,
});

// ---------------------------------------------------------------------------

// a closed port under WSL's mirrored networking drops the connection instead of refusing it
const probe = { signal: AbortSignal.timeout(3000) };
if ((await fetch(`${URL_}/api/board`, probe).then(() => true, () => false))) {
  console.error(`something is already listening on ${PORT}; stop it and re-run`);
  Deno.exit(2);
}

const home = await Deno.makeTempDir({ prefix: "agentflow-disk-" });
const freeFile = `${home}/free-gb`;
const setFree = (gb: number) => Deno.writeTextFile(freeFile, String(gb));
await setFree(100);

const daemon = new Deno.Command(Deno.execPath(), {
  args: ["run", "--allow-all", MAIN],
  env: {
    HOME: home,
    AGENTFLOW_PORT: String(PORT),
    AGENTFLOW_MIN_FREE_GB: "20",
    AGENTFLOW_TEST_FREE_GB_FILE: freeFile,
  },
  stdout: "piped",
  stderr: "piped",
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

try {
  if (!await ready()) {
    daemon.kill("SIGTERM");
    const { stderr } = await daemon.output();
    console.error(`disk daemon never answered on ${PORT}\n${new TextDecoder().decode(stderr)}`);
    await Deno.remove(home, { recursive: true }).catch(() => {});
    Deno.exit(2);
  }

  console.log("\na wait node woken while the disk is short\n");

  // parks at `watch` with room to spare; a ci event is its only way on
  await api("/api/spawn", {
    id: "watcher",
    task: "wait for ci, then finish",
    workflow: {
      name: "watcher",
      nodes: [
        node("watch", { exec: "wait", wait: { on: [{ kind: "ci", label: "ci" }] } }),
        node("finish", { exec: "shell", run: "echo FINISHED" }),
      ],
      edges: [{ from: "watch", to: "finish", when: "ci" }],
    },
  });
  const parked = await until("watcher", (t) => t.status === "waiting" || done(t));
  check(
    "it parks at the wait node on its event",
    parked.status === "waiting" && parked.wait?.node === "watch" &&
      parked.wait?.reason === "event",
    brief(parked),
  );

  await setFree(15);
  // nothing reports the number the daemon last read, so give it two sweeps
  await sweeps(2);
  // a shell start node is refused before any container is built
  await api("/api/spawn", {
    id: "probe",
    task: "a node that should wait for room",
    workflow: {
      name: "probe",
      nodes: [node("go", { exec: "shell", run: "echo RAN" })],
      edges: [],
    },
  });
  const probe = await until(
    "probe",
    (t) => t.wait?.reason === "disk" || done(t),
    SEES_IT,
  );
  check(
    "under the floor, a new task parks on disk before its first node",
    probe.status === "waiting" && probe.wait?.reason === "disk" && probe.wait?.node === "go",
    brief(probe),
  );

  // a graph that starts at a wait node, refused before it ever got to park there
  await api("/api/spawn", {
    id: "napper",
    task: "start by waiting",
    workflow: {
      name: "napper",
      nodes: [
        node("nap", { exec: "wait", wait: { on: [{ kind: "go", label: "go" }] } }),
        node("after", { exec: "shell", run: "echo AFTER" }),
      ],
      edges: [{ from: "nap", to: "after", when: "go" }],
    },
  });
  const napping = await until("napper", (t) => t.wait?.reason === "disk" || done(t));
  check(
    "a start-node wait spawned under the floor parks on disk",
    napping.status === "waiting" && napping.wait?.reason === "disk" &&
      napping.wait?.node === "nap",
    brief(napping),
  );

  // the same graph again, but its event comes while the hold is on: nothing can
  // take it then, and it must not be spent on the hold and lost
  await api("/api/spawn", {
    id: "dozer",
    task: "start by waiting, told during the hold",
    workflow: {
      name: "dozer",
      nodes: [
        node("doze", { exec: "wait", wait: { on: [{ kind: "go", label: "go" }] } }),
        node("woke", { exec: "shell", run: "echo WOKE" }),
      ],
      edges: [{ from: "doze", to: "woke", when: "go" }],
    },
  });
  await until("dozer", (t) => t.wait?.reason === "disk" || done(t));
  await api("/api/task/dozer/emit", { kind: "go", message: "go, while held" });
  const dozing = await until("dozer", () => true, 1);
  check(
    "an event during the hold leaves it held, and queued for the next park",
    dozing.status === "waiting" && dozing.wait?.reason === "disk" &&
      (dozing.unoffered ?? []).length > 0,
    `${brief(dozing)} unoffered=${JSON.stringify(dozing.unoffered ?? null)}`,
  );

  // the incident: the event wakes the wait node, its relaunch is refused
  await api("/api/task/watcher/emit", { kind: "ci", message: "checks passed" });
  const refused = await until("watcher", (t) => t.wait?.reason === "disk" || done(t));
  check(
    "the ci event wakes it, and the relaunch parks on disk",
    refused.status === "waiting" && refused.wait?.reason === "disk",
    brief(refused),
  );
  check(
    "the disk park holds the woken wait, label and all",
    refused.wait?.beneath?.node === "watch" && refused.wait?.beneath?.resolved === "ci",
    JSON.stringify(refused.wait?.beneath ?? null),
  );

  const again = await api("/api/task/watcher/emit", { kind: "ci", message: "checks passed again" });
  const still = await until("watcher", () => true, 1);
  check(
    "a second ci event does not resolve the disk park as though it were the wait node",
    again.status < 300 && still.status === "waiting" && still.wait?.reason === "disk",
    `${again.status} ${JSON.stringify(again.body).slice(0, 200)} / ${brief(still)}`,
  );

  console.log("\nroom again\n");
  await setFree(100);
  await sweeps(2);

  const finished = await until("watcher", done, SEES_IT * 2);
  const watchRun = (finished.runs ?? []).find((r: Task) => r.node === "watch");
  check(
    "the watcher finishes instead of dying on proceed",
    finished.status === "succeeded" && /FINISHED/.test(finished.outputs?.finish ?? ""),
    brief(finished),
  );
  check(
    "and the wait node routed on what actually woke it",
    watchRun?.status === "ci",
    JSON.stringify(watchRun ?? null),
  );

  const ran = await until("probe", done, SEES_IT * 2);
  check(
    "the parked shell task runs once there is room",
    ran.status === "succeeded" && /RAN/.test(ran.outputs?.go ?? ""),
    brief(ran),
  );

  const napped = await until(
    "napper",
    (t) => (t.status === "waiting" && t.wait?.reason === "event") || done(t),
    SEES_IT * 2,
  );
  check(
    "the start-node wait goes back to waiting on its own event, not routing on proceed",
    napped.status === "waiting" && napped.wait?.node === "nap" && napped.wait?.reason === "event",
    brief(napped),
  );
  const dozed = await until("dozer", done, SEES_IT * 2);
  check(
    "the event that came during the hold wakes the wait node once there is room",
    dozed.status === "succeeded" && /WOKE/.test(dozed.outputs?.woke ?? ""),
    brief(dozed),
  );

  await api("/api/task/napper/emit", { kind: "go", message: "go" });
  const after = await until("napper", done);
  check(
    "and its event still takes it on",
    after.status === "succeeded" && /AFTER/.test(after.outputs?.after ?? ""),
    brief(after),
  );
} finally {
  await teardown();
}

console.log(`\n${failures ? `${failures} FAILED` : "all passed"}`);
Deno.exit(failures ? 1 : 0);
