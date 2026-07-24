/**
 * End-to-end probe for copilot nodes. Needs a copilot token on the daemon —
 * see `af help model` — and an image with the copilot CLI (AF_IMAGE to name
 * one other than agentflow:latest). AGENTFLOW_URL picks the daemon.
 *
 * Two nodes on one session for the reason the codex probe has two: resuming
 * the thread is the part a single turn cannot exercise. The usage check is the
 * other half, since copilot's tokens and cost come from a file it writes on
 * exit rather than from its stream, and a wrong path there reads as zero.
 */
import { connect } from "../sdk/mod.ts";

const af = connect(Deno.env.get("AGENTFLOW_URL"));
const image = Deno.env.get("AF_IMAGE");
// a small cap makes the second turn compact, which is the only way to see the
// cap reach copilot at all
const cap = Number(Deno.env.get("AF_COPILOT_CAP") ?? 0);
const { id, record } = await af.run({
  task: "Write a file called copilot.txt whose only contents are the word 'pong'.",
  ...(image ? { image } : {}),
  ...(cap ? { agents: { copilot: { contextCap: cap } } } : {}),
  workflow: {
    name: "copilot-smoke",
    nodes: [
      {
        id: "write",
        exec: "copilot",
        session: "coder",
        label: "Write",
        description: "creates the file the second node is asked about",
        run: "{{task}}",
      },
      {
        id: "recall",
        exec: "copilot",
        session: "coder",
        label: "Recall",
        description: "answers from the thread, so a lost thread shows up as a wrong answer",
        run: "What filename did you just create? Reply with the bare filename and nothing else.",
      },
    ],
    edges: [{ from: "write", to: "recall" }],
  },
});

const runs = Object.fromEntries(record.runs.map((r) => [r.node, r]));
const recall = runs.recall;
const problems = [
  record.status !== "succeeded" && `task ${record.status}`,
  !recall && "recall never ran",
  recall && !recall.output.includes("copilot.txt") &&
  `recall answered ${JSON.stringify(recall.output.slice(0, 80))}, so the thread was not resumed`,
  !runs.write?.llm?.turns && "no telemetry parsed from the event stream",
  !runs.write?.llm?.costUsd && "no cost read from copilot's session record",
  !recall?.llm?.inputTokens && "no input tokens read for the resumed turn",
].filter(Boolean);

console.log("id:", id, "| status:", record.status);
console.log("thread:", record.sessions?.coder?.id ?? "(never captured)");
for (const node of ["write", "recall"]) {
  console.log(`${node}:`, JSON.stringify(runs[node]?.llm ?? null));
  console.log(`  output: ${JSON.stringify(runs[node]?.output?.slice(0, 120))}`);
}
for (const p of problems) console.log("FAIL:", p);
Deno.exit(problems.length ? 1 : 0);
