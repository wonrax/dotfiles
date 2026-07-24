import type { WorkflowDef, WorkflowNode } from "./model.ts";
import { bundled, checkpointNodes, outermostFork, validateWorkflow } from "./workflows.ts";
import { CHECKS, CLASSIFIERS, type JoinData, vote } from "./reduce.ts";

const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
  }
};

const shell = (id: string): WorkflowNode => ({
  id,
  label: id,
  description: id,
  exec: "shell",
  run: "true",
});
const fork = (id: string, join: string): WorkflowNode => ({
  id,
  label: id,
  description: id,
  exec: "fork",
  fork: { join },
});
const join = (id: string, f: string): WorkflowNode => ({
  id,
  label: id,
  description: id,
  exec: "join",
  join: { fork: f },
});

const base = (): WorkflowDef => ({
  name: "t",
  nodes: [shell("a"), fork("f", "j"), shell("b1"), shell("b2"), join("j", "f"), shell("z")],
  edges: [
    { from: "a", to: "f" },
    { from: "f", to: "b1" },
    { from: "f", to: "b2" },
    { from: "b1", to: "j" },
    { from: "b2", to: "j" },
    { from: "j", to: "z" },
  ],
});

const rejects = (wf: WorkflowDef, fragment: string) => {
  try {
    validateWorkflow(wf);
  } catch (e) {
    const m = (e as Error).message;
    if (!m.includes(fragment)) throw new Error(`wrong refusal: ${m}\nwanted: ${fragment}`);
    return;
  }
  throw new Error(`accepted a graph that should fail with "${fragment}"`);
};

Deno.test("every bundled graph is valid", () => {
  for (const wf of Object.values(bundled)) validateWorkflow(wf);
});

Deno.test("a well-formed fork passes, nested forks too", () => {
  validateWorkflow(base());
  const wf = base();
  // b2 becomes an inner fork with its own two branches
  wf.nodes.push(fork("g", "k"), shell("c1"), shell("c2"), join("k", "g"));
  wf.edges = wf.edges.filter((e) => e.from !== "b2");
  wf.edges.push(
    { from: "b2", to: "g" },
    { from: "g", to: "c1" },
    { from: "g", to: "c2" },
    { from: "c1", to: "k" },
    { from: "c2", to: "k" },
    { from: "k", to: "j" },
  );
  validateWorkflow(wf);
  eq(outermostFork(wf, "c1"), "f", "outermost of a nested node");
  eq(outermostFork(wf, "k"), "f", "outermost of a nested join");
  eq(outermostFork(wf, "j"), "f", "a join belongs to its fork");
  eq(outermostFork(wf, "z"), undefined, "outside every fork");
});

Deno.test("loops inside a branch are fine", () => {
  const wf = base();
  wf.edges.push({ from: "b1", to: "b1", when: "fail" });
  validateWorkflow(wf);
});

Deno.test("structural refusals", () => {
  let wf = base();
  wf.edges.push({ from: "b1", to: "b2", when: "fail" });
  rejects(wf, "reachable from two branches");

  wf = base();
  wf.edges.push({ from: "b1", to: "z", when: "fail" });
  rejects(wf, "enters a branch"); // z now hangs off a branch, and the join reaches it too

  wf = base();
  wf.edges.push({ from: "a", to: "b1", when: "fail" });
  rejects(wf, "enters a branch");

  wf = base();
  wf.edges.push({ from: "b1", to: "@failed", when: "fail" });
  rejects(wf, "ends the task");

  wf = base();
  wf.edges.push({ from: "a", to: "j", when: "fail" });
  rejects(wf, "not in a branch of its fork");

  wf = base();
  wf.edges.push({ from: "b1", to: "f", when: "fail" });
  rejects(wf, "leads back to the fork");

  wf = base();
  wf.edges = wf.edges.filter((e) => e.to !== "b2" && e.from !== "b2");
  wf.nodes = wf.nodes.filter((n) => n.id !== "b2");
  rejects(wf, "at least two branches");

  wf = base();
  wf.edges = wf.edges.map((e) => e.from === "f" && e.to === "b1" ? { ...e, when: "x" } : e);
  rejects(wf, "cannot have a `when`");

  wf = base();
  (wf.nodes.find((n) => n.id === "j")!.join as { fork: string }).fork = "nope";
  rejects(wf, "must name");

  wf = base();
  wf.nodes = wf.nodes.map((n) =>
    n.id === "b1" || n.id === "b2"
      ? { ...n, exec: "claude" as const, session: "same", run: "x" }
      : n
  );
  rejects(wf, "both use session");

  wf = base();
  wf.nodes.find((n) => n.id === "f")!.fork!.workspace = "isolated";
  rejects(wf, "not implemented");
});

Deno.test("checkpoint nodes reach into unfinished branches only", () => {
  eq(
    checkpointNodes({
      node: "f",
      branches: {
        b1: { done: { label: "ok", node: "b1" } },
        b2: { cp: { node: "b2" } },
      },
    }),
    ["f", "b2"],
    "nodes",
  );
});

// --- the tally

const wf = bundled["implement-review"];
const verdict = (blocking: string[], remarks: string[] = []) => ({
  label: blocking.length ? "request_changes" : "approve",
  node: "x",
  data: {
    verdict: blocking.length ? "request_changes" : "approve",
    summary: "s",
    blocking,
    remarks,
  },
});
const pool = (claude: string[], codex: string[], gemini: string[] | null): JoinData => ({
  label: "contested",
  order: ["r1_claude", "r1_codex", "r1_gemini"],
  branches: {
    r1_claude: verdict(claude),
    r1_codex: verdict(codex),
    ...(gemini ? { r1_gemini: verdict(gemini) } : {}),
  },
});
type V = { id: string; vote: string; of?: string; reason?: string };
const ballot = (votes: V[], withdraw: string[] = []) => ({
  label: "ok",
  node: "x",
  data: {
    status: "ok",
    summary: "s",
    votes: votes.map((v) => ({ reason: "r", ...v })),
    withdraw,
  },
});
const tally = (
  claude: V[] | null,
  codex: V[] | null,
  gemini: V[] | null,
  wd: string[] = [],
): JoinData => ({
  label: "ok",
  order: ["r2_claude", "r2_codex", "r2_gemini"],
  branches: {
    ...(claude ? { r2_claude: ballot(claude, wd) } : {}),
    ...(codex ? { r2_codex: ballot(codex) } : {}),
    ...(gemini ? { r2_gemini: ballot(gemini) } : {}),
  },
});
const run = (p: JoinData, t?: JoinData) =>
  vote(wf, [{ id: "pool", data: p }, { id: "tally", data: t }]);

Deno.test("vote: unanimous approval needs no tally", () => {
  const r = run(pool([], [], []));
  eq(r.label, "approve", "label");
  eq(r.data.blocking, [], "blocking");
});

Deno.test("vote: a majority upholds, a minority demotes to a remark", () => {
  // F1 by claude, F2 by codex
  const r = run(
    pool(["race"], ["rename"], []),
    tally(
      [{ id: "F1", vote: "uphold" }, { id: "F2", vote: "reject" }],
      [{ id: "F1", vote: "uphold" }, { id: "F2", vote: "uphold" }],
      [{ id: "F1", vote: "uphold" }, { id: "F2", vote: "reject" }],
    ),
  );
  eq(r.label, "request_changes", "label");
  eq((r.data.blocking as string[]).length, 1, "one blocks");
  if (!(r.data.blocking as string[])[0].startsWith("[F1] race (upheld 3/3")) {
    throw new Error(String(r.data.blocking));
  }
  if (!(r.data.remarks as string[])[0].includes("upheld by 1/3")) {
    throw new Error(String(r.data.remarks));
  }
});

Deno.test("vote: a withdrawn finding loses its author's vote", () => {
  const r = run(
    pool(["race"], [], []),
    tally([{ id: "F1", vote: "uphold" }], [{ id: "F1", vote: "uphold" }], [{
      id: "F1",
      vote: "reject",
    }], ["F1"]),
  );
  // author withdrew; codex upholds, gemini rejects: 1/3
  eq(r.label, "approve", "label");
});

Deno.test("vote: a missing voter abstains, so a finding needs a majority of the whole panel", () => {
  const r = run(
    pool(["race"], [], []),
    tally([{ id: "F1", vote: "uphold" }], null, [{ id: "F1", vote: "reject" }]),
  );
  eq(r.label, "approve", "1/3 does not block");
});

Deno.test("vote: a majority duplicate merges and carries its supporters", () => {
  const r = run(
    pool(["race in eviction"], ["eviction race"], []),
    tally(
      [{ id: "F1", vote: "uphold" }, { id: "F2", vote: "duplicate", of: "F1" }],
      [{ id: "F1", vote: "uphold" }, { id: "F2", vote: "uphold" }],
      [{ id: "F1", vote: "reject" }, { id: "F2", vote: "duplicate", of: "F1" }],
    ),
  );
  const blocking = r.data.blocking as string[];
  eq(blocking.length, 1, "merged into one");
  if (!blocking[0].includes("also raised as F2")) throw new Error(blocking[0]);
});

Deno.test("vote: no usable cross-exam lets every finding stand", () => {
  const r = run(pool(["race"], [], []), undefined);
  eq(r.label, "request_changes", "label");
});

Deno.test("vote: a panel of one fails", () => {
  const p = pool(["race"], [], null);
  p.branches.r1_codex = { label: "fail", node: "r1_codex" };
  eq(run(p).label, "fail", "label");
});

Deno.test("ballot check wants one vote per finding", () => {
  const input = { findingIds: ["F1", "F2"] };
  eq(
    CHECKS.ballot({ votes: [{ id: "F1", vote: "uphold" }, { id: "F2", vote: "reject" }] }, input),
    [],
    "ok",
  );
  const errs = CHECKS.ballot({
    votes: [{ id: "F1", vote: "uphold" }, { id: "F1", vote: "reject" }, {
      id: "F9",
      vote: "uphold",
    }],
  }, input);
  if (errs.length !== 3) throw new Error(errs.join("\n"));
});

Deno.test("pool: a reviewer sees its own findings by position, the others' in full", () => {
  const r = CLASSIFIERS.delphi(pool(["race", "leak"], ["rename"], []), wf);
  const shown = (r.extra as { findings: Record<string, string[]> }).findings;
  eq(shown.r1_claude, [
    "F1 (yours): your blocking item 1",
    "F2 (yours): your blocking item 2",
    "F3 (reviewer B): rename",
  ], "claude's view");
  eq(shown.r1_codex[2], "F3 (yours): your blocking item 1", "codex's own");
  eq(shown.r1_gemini[0], "F1 (reviewer A): race", "gemini sees all in full");
});

Deno.test("vote: the upheld ids travel without their text", () => {
  const r = run(
    pool(["race"], ["rename"], []),
    tally(
      [{ id: "F1", vote: "uphold" }, { id: "F2", vote: "reject" }],
      [{ id: "F1", vote: "uphold" }, { id: "F2", vote: "uphold" }],
      [{ id: "F1", vote: "uphold" }, { id: "F2", vote: "reject" }],
    ),
  );
  eq(r.data.upheld, "F1", "upheld");
});
