import { takeSessionEvents, templateRoots } from "./engine.ts";
import type { TaskEventRecord, TaskRecord, WorkflowNode } from "./model.ts";

const eq = (actual: unknown, expected: unknown, what: string) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};

const nodes = ([
  { id: "implement", exec: "claude", session: "coder", run: "" },
  { id: "review", exec: "codex", session: "reviewer", run: "" },
  { id: "polish", exec: "claude", session: "coder", run: "" },
  { id: "ship", exec: "claude", session: "coder", run: "" },
] as Partial<WorkflowNode>[]) as WorkflowNode[];
const node = (id: string) => nodes.find((n) => n.id === id)!;

const setup = () => {
  const log: TaskEventRecord[] = [];
  const task = { cursors: {}, held: {} } as unknown as TaskRecord;
  const emit = (ev: Omit<TaskEventRecord, "seq" | "at">) =>
    log.push({ ...ev, seq: log.length + 1, at: "" });
  const stream = (since: number) => log.filter((ev) => ev.seq > since);
  const take = (id: string, spoke: string[]) =>
    takeSessionEvents(task, "coder", node(id), nodes, spoke, stream).map((ev) => ev.seq);
  return { task, emit, take };
};

Deno.test("an event for a later node on the thread is held, not skipped", () => {
  const { emit, take } = setup();
  emit({ kind: "note", message: "for ship", to: "ship" });
  emit({ kind: "note", message: "for polish", to: "polish" });
  eq(take("polish", ["implement"]), [2], "polish");
  eq(take("ship", ["implement", "polish"]), [1], "ship");
  eq(take("ship", ["implement", "polish"]), [], "ship again");
});

Deno.test("a broadcast reaches the thread once", () => {
  const { emit, take } = setup();
  emit({ kind: "verdict", from: "review", message: "approve", to: "*", key: "output:review" });
  eq(take("polish", ["implement"]), [1], "polish");
  eq(take("ship", ["implement", "polish"]), [], "ship");
});

Deno.test("a thread is not handed its own announcements", () => {
  const { emit, take } = setup();
  emit({ kind: "output", from: "implement", message: "did it", to: "*", key: "output:implement" });
  emit({ kind: "output", from: "polish", message: "polished", to: "*", key: "output:polish" });
  eq(take("ship", ["implement", "polish"]), [], "ship");
});

Deno.test("a fresh thread still hears what the old one said", () => {
  const { emit, take } = setup();
  emit({ kind: "output", from: "implement", message: "did it", to: "*", key: "output:implement" });
  eq(take("polish", []), [1], "polish on a new thread");
});

Deno.test("a held fact restated later collapses to its latest value", () => {
  const { emit, take } = setup();
  emit({ kind: "ci", message: "red", to: "ship", key: "ci" });
  eq(take("polish", ["implement"]), [], "polish");
  emit({ kind: "ci", message: "green", to: "ship", key: "ci" });
  eq(take("ship", ["implement", "polish"]), [2], "ship");
});

Deno.test("template roots", () => {
  eq(
    [...templateRoots(
      "{{#review.remarks}}x{{review.remarks}}{{/review.remarks}} {{ verify }} {{meta.pr}}",
    )],
    ["review", "verify", "meta"],
    "roots",
  );
});

Deno.test("the map tells a shared thread which other nodes are itself", async () => {
  const { bundled, describeWorkflow, threadOf } = await import("./workflows.ts");
  const wf = bundled["implement-pr"];
  eq(threadOf(wf, "polish"), ["implement", "polish", "ship"], "thread");
  eq(threadOf(wf, "review"), ["review"], "cold");
  const map = describeWorkflow(wf, "implement");
  const row = (id: string) => map.split("\n").find((l) => l.startsWith(`- \`${id}\``)) ?? "";
  if (!row("implement").includes("**you**")) throw new Error(`implement not you:\n${map}`);
  if (!row("ship").includes("also you") || !row("polish").includes("also you")) {
    throw new Error(`mates not marked:\n${map}`);
  }
  if (row("review").includes("you")) throw new Error("review is not on the thread");
});
