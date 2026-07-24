// A host hold (disk, slot, budget, usage) in front of a node is an admission
// gate, not the node's park and never its result. These drive the engine
// through the sequence that failed services-by-cluster: a watch loop's wait
// node was held on disk, and resuming it routed the hold's "proceed".
import { Effect } from "effect";
import { holdInFront, type NodeRun, PROCEED, type TaskRecord, type WaitState } from "./model.ts";
import { type EngineCallbacks, runWorkflow } from "./engine.ts";

const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
  }
};

Deno.env.set("HOME", await Deno.makeTempDir({ prefix: "af-hold-test-" }));

const task = (wait: WaitState | undefined): TaskRecord =>
  ({
    id: "hold-test",
    createdAt: new Date().toISOString(),
    status: "running",
    request: { task: "t" },
    container: "unused",
    cwd: "/unused",
    runs: [],
    checkpoint: { node: "watch" },
    wait,
    workflow: {
      name: "watch-loop",
      start: "watch",
      nodes: [
        {
          id: "watch",
          label: "watch",
          description: "watch",
          exec: "wait",
          wait: {
            on: [{ kind: "operator", label: "activity" }],
            after: { min: "15m", label: "tick" },
          },
        },
        // where tick and activity lead; a wait node too, so nothing needs a container
        {
          id: "poll",
          label: "poll",
          description: "poll",
          exec: "wait",
          wait: { on: [{ kind: "operator", label: "go" }] },
        },
      ],
      edges: [
        { from: "watch", to: "poll", when: "tick" },
        { from: "watch", to: "poll", when: "activity" },
        { from: "poll", to: "watch", when: "go" },
      ],
    },
  }) as unknown as TaskRecord;

const run = async (t: TaskRecord) => {
  const nodes: NodeRun[] = [];
  const published: string[] = [];
  const cb: EngineCallbacks = {
    emitNode: (r) => nodes.push(r),
    emitLog: () => {},
    admit: () => undefined,
    onNodeStart: () => () => {},
    publish: (ev) => published.push(ev.message),
    events: () => [],
    request: () => "",
  };
  const result = await Effect.runPromise(runWorkflow(t, cb));
  return { result, nodes, published };
};

const watchPark = (extra: Partial<WaitState> = {}): WaitState => ({
  node: "watch",
  reason: "event",
  since: new Date(Date.now() - 60_000).toISOString(),
  until: new Date(Date.now() + 900_000).toISOString(),
  attempt: 3,
  ...extra,
});
const disk = (current: WaitState | undefined) =>
  holdInFront(current, {
    node: "watch",
    reason: "disk",
    since: new Date().toISOString(),
    ask: "the host is down to 19.6 GB free",
  });
const answer = (w: WaitState) => ({ ...w, resolved: PROCEED, resolvedBy: "timer" });

Deno.test("a wake the wait node had before a disk hold is routed once the hold clears", async () => {
  // 15:56 the timer woke watch on tick; the relaunch was held on disk
  const t = task(answer(disk(watchPark({ resolved: "tick", resolvedBy: "timer" }))));
  const { result, nodes } = await run(t);
  eq(nodes.map((n) => [n.node, n.status]), [["watch", "tick"]], "watch routes its own tick");
  eq(result, "waiting", "the graph went on to poll and parked there");
  eq(t.wait?.node, "poll", "parked at the node tick leads to");
});

Deno.test("a hold over an unanswered wait re-enters the wait as it stood", async () => {
  const before = watchPark();
  const t = task(answer(disk(before)));
  const { result, nodes } = await run(t);
  eq(nodes, [], "watch emitted nothing: the hold is not its result");
  eq(result, "waiting", "watch parks again");
  eq(t.wait, before, "with its own timer, attempt and since, not the hold's");
});

Deno.test("holds stack without losing the park underneath", () => {
  const own = watchPark({ resolved: "activity", resolvedBy: "operator" });
  const twice = disk(answer(disk(own)));
  eq(twice.beneath, own, "a second hold covers the same park, not the first hold");
  eq(twice.resolved, undefined, "a new hold starts unanswered");
});

Deno.test("a hold in front of a wait node never routes proceed, even on an empty slot", async () => {
  const t = task(answer(disk(undefined)));
  const { result, nodes } = await run(t);
  eq(nodes, [], "nothing emitted");
  eq(result, "waiting", "watch parked fresh");
  eq(t.wait?.node, "watch", "on watch");
  eq(t.wait?.reason, "event", "its own park, not the hold");
});

Deno.test("a label no edge routes fails the task naming the node, label and edges", async () => {
  const t = task(watchPark({ resolved: "merged", resolvedBy: "operator" }));
  const { result } = await run(t);
  eq(result, "failed", "unrouted label ends the task");
  // the engine says why on the record; tasks.ts makes that the error and the status line
  eq(t.ending?.unrouted, true, "marked as routing nowhere");
  const said = t.ending?.message ?? "";
  if (
    !said.includes(`watch ended on "merged"`) || !said.includes(`"tick" → poll`) ||
    !said.includes(`"activity" → poll`)
  ) {
    throw new Error(`ending does not name node, label and edges: ${said}`);
  }
});
