import { Effect } from "effect";
import { teardownWorkspace } from "./engine.ts";
import type { TaskRecord } from "./model.ts";

/**
 * teardownWorkspace reads stateDir() from $HOME, so each case gets its own. No
 * repo on the request means no checkouts: only the artifacts move and the
 * ws/<id> removal run, which is what these cases are about.
 */
const withState = async (fn: (state: string) => Promise<void>) => {
  const home = await Deno.makeTempDir();
  const old = Deno.env.get("HOME");
  Deno.env.set("HOME", home);
  try {
    await fn(`${home}/.local/state/agentflow`);
  } finally {
    if (old !== undefined) Deno.env.set("HOME", old);
    await Deno.remove(home, { recursive: true });
  }
};

const task = (id: string) => ({ id, request: {} }) as unknown as TaskRecord;

const exists = (p: string) => Deno.stat(p).then(() => true, () => false);

Deno.test("teardown moves artifacts under logs and says where", () =>
  withState(async (state) => {
    await Deno.mkdir(`${state}/ws/t1/artifacts/sub`, { recursive: true });
    await Deno.writeTextFile(`${state}/ws/t1/artifacts/sub/shot.txt`, "proof");
    const t = await Effect.runPromise(teardownWorkspace(task("t1")));
    if (t.artifacts !== `${state}/logs/t1/artifacts`) throw new Error(`artifacts: ${t.artifacts}`);
    if (t.workspaceLeft) throw new Error(`unexpected workspaceLeft: ${t.workspaceLeft}`);
    if (await Deno.readTextFile(`${t.artifacts}/sub/shot.txt`) !== "proof") throw new Error("lost");
    if (await exists(`${state}/ws/t1`)) throw new Error("ws/t1 should be gone");
  }));

Deno.test("teardown merges into artifacts an earlier teardown left", () =>
  withState(async (state) => {
    await Deno.mkdir(`${state}/ws/t2/artifacts`, { recursive: true });
    await Deno.writeTextFile(`${state}/ws/t2/artifacts/new.txt`, "new");
    await Deno.mkdir(`${state}/logs/t2/artifacts`, { recursive: true });
    await Deno.writeTextFile(`${state}/logs/t2/artifacts/old.txt`, "old");
    const t = await Effect.runPromise(teardownWorkspace(task("t2")));
    if (t.workspaceLeft) throw new Error(`unexpected workspaceLeft: ${t.workspaceLeft}`);
    for (const f of ["old.txt", "new.txt"]) {
      if (!(await exists(`${state}/logs/t2/artifacts/${f}`))) throw new Error(`${f} missing`);
    }
  }));

Deno.test("teardown keeps the workspace when its artifacts cannot be moved", () =>
  withState(async (state) => {
    await Deno.mkdir(`${state}/ws/t3/artifacts`, { recursive: true });
    await Deno.writeTextFile(`${state}/ws/t3/artifacts/shot.txt`, "proof");
    // a file where the destination directory should be: rename and mkdir both fail
    await Deno.mkdir(`${state}/logs/t3`, { recursive: true });
    await Deno.writeTextFile(`${state}/logs/t3/artifacts`, "in the way");
    const t = await Effect.runPromise(teardownWorkspace(task("t3")));
    if (!t.workspaceLeft) throw new Error("expected workspaceLeft");
    if (t.artifacts) throw new Error(`artifacts should be unset, got ${t.artifacts}`);
    if (await Deno.readTextFile(`${state}/ws/t3/artifacts/shot.txt`) !== "proof") {
      throw new Error("artifact deleted");
    }
  }));

Deno.test("teardown with no artifacts reports none and removes the workspace", () =>
  withState(async (state) => {
    await Deno.mkdir(`${state}/ws/t4/artifacts`, { recursive: true });
    const t = await Effect.runPromise(teardownWorkspace(task("t4")));
    if (t.artifacts || t.workspaceLeft) throw new Error(JSON.stringify(t));
    if (await exists(`${state}/ws/t4`)) throw new Error("ws/t4 should be gone");
  }));
