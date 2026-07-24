import { Effect } from "effect";
import { exec, replyOf, summarize } from "./engine.ts";
import type { WorkflowNode } from "./model.ts";

const eq = (actual: unknown, expected: unknown, what: string) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e?.slice(0, 200)}, got ${a?.slice(0, 200)}`);
};
const line = (o: unknown) => JSON.stringify(o);
const node = (exec: WorkflowNode["exec"]) => ({ id: "n", exec }) as WorkflowNode;

Deno.test("replyOf reads each agent's reply event and nothing else", () => {
  eq(replyOf(line({ type: "result", result: "hi" })), "hi", "claude result");
  eq(replyOf(line({ result: "hi", type: "result" })), "hi", "claude result, type not first");
  eq(replyOf(line({ type: "result", error: "boom" })), "boom", "claude error");
  eq(replyOf(line({ type: "result", sessionId: "s", exitCode: 0 })), undefined, "copilot result");
  eq(replyOf(line({ type: "assistant.message", data: { content: "plan" } })), "plan", "copilot");
  eq(
    replyOf(line({ type: "assistant.message", data: { content: "", toolRequests: [{}] } })),
    undefined,
    "copilot tool-only message",
  );
  eq(
    replyOf(line({ type: "assistant.reasoning", data: { content: "x" } })),
    undefined,
    "reasoning",
  );
  eq(replyOf('"result"}'), undefined, "a line cut short");
});

// The measured failure: copilot's closing message was 88 KB on one line, the
// tail cap is 64 KB, and the node's output became the stream's raw tail.
Deno.test("a reply line bigger than the output cap survives whole", async () => {
  const plan = "step\n".repeat(20_000); // ~100 KB of content
  const stream = [
    line({ type: "assistant.message", data: { content: "", toolRequests: [{ name: "view" }] } }),
    line({
      type: "assistant.message",
      data: { content: plan, reasoningOpaque: "x".repeat(13_000) },
    }),
    line({ type: "assistant.reasoning", data: { content: "**Completing Review**" } }),
    line({ type: "session.usage_checkpoint", data: { totalNanoAiu: 1 } }),
    line({ type: "result", sessionId: "s", exitCode: 0 }),
  ].join("\n") + "\n";
  const dir = await Deno.makeTempDir();
  const file = `${dir}/stream.jsonl`;
  await Deno.writeTextFile(file, stream);
  try {
    const r = await Effect.runPromise(exec(["cat", file]));
    if (r.output.length >= stream.length) throw new Error("the stream never outgrew the cap");
    eq(summarize(node("copilot"), r), plan, "copilot summary");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("no reply is undefined, not the raw stream", () => {
  const output = line({ type: "assistant.reasoning", data: { content: "thinking" } });
  eq(summarize(node("copilot"), { output }), undefined, "copilot");
  eq(summarize(node("claude"), { output }), undefined, "claude");
  eq(summarize(node("codex"), { output }, "from file"), "from file", "codex file");
  eq(summarize(node("shell"), { output }), output, "shell keeps its output");
});

// A merge on its drafter's thread was handed its own draft, its own critique
// and the drafts it had just read, all again.
Deno.test("a thread is pointed at long outputs it holds, and sent the rest", async () => {
  const { pointHeld } = await import("./engine.ts");
  const vars = { task: "t", draft_opus: "OPUS…", draft_gpt: "GPT…", crit_gpt: "CRIT…", short: "s" };
  const task = {
    outputRefs: {
      draft_opus: { visit: 2, ref: "/ws/x/refs/draft_opus-2.txt" },
      draft_gpt: { visit: 2, ref: "/ws/x/refs/draft_gpt-2.txt" },
      crit_gpt: { visit: 1, ref: "/ws/x/refs/crit_gpt-1.txt" },
    },
  };
  // wrote draft_opus#2, was handed draft_gpt#2, and only an older crit_gpt
  const session = { held: ["draft_opus#2", "draft_gpt#2", "crit_gpt#0"] };
  const roots = new Set(["task", "draft_opus", "draft_gpt", "crit_gpt", "short"]);
  const r = pointHeld(vars, roots, task, session, (id) => id === "draft_opus");
  eq(
    r.vars.draft_opus,
    "[draft_opus's output is your own reply earlier in this conversation; in full at /ws/x/refs/draft_opus-2.txt]",
    "own output",
  );
  eq(
    r.vars.draft_gpt,
    "[draft_gpt's output was given to you earlier in this conversation; in full at /ws/x/refs/draft_gpt-2.txt]",
    "handed output",
  );
  eq(r.vars.crit_gpt, "CRIT…", "a newer visit goes out whole");
  eq(r.vars.short, "s", "a short output goes out whole");
  eq(r.vars.task, "t", "not an output");
  eq(r.sent, ["crit_gpt"], "what the thread holds after this turn");
});

Deno.test("ledgerLine keeps events whole, blanks long strings, drops deltas", async () => {
  const { ledgerLine } = await import("./engine.ts");
  const short = line({ type: "assistant.turn_start", data: { turnId: "1" } });
  eq(ledgerLine(short), short, "a short event as it is");
  eq(
    ledgerLine(line({ type: "assistant.message_delta", data: { deltaContent: "x" } })),
    undefined,
    "delta",
  );
  eq(ledgerLine("not json"), undefined, "not an event");
  const big = line({
    type: "result",
    total_cost_usd: 13.01,
    result: "p".repeat(90_000),
    sessionId: "s",
  });
  eq(JSON.parse(ledgerLine(big)!), {
    type: "result",
    total_cost_usd: 13.01,
    result: "",
    sessionId: "s",
  }, "long");
});

// The measured failure: draft_opus's result event carried a 58 KB plan, the
// tail cap cut it, and the turn recorded no cost; the thread's next visit was
// then charged for both.
Deno.test("a claude turn's cost survives a reply bigger than the output cap", async () => {
  const { extractClaudeLlm } = await import("./engine.ts");
  const plan = "step\n".repeat(20_000);
  const stream = [
    line({ type: "system", subtype: "init", model: "claude-opus-5-5", session_id: "s" }),
    line({
      type: "assistant",
      message: {
        model: "claude-opus-5-5",
        content: [{ type: "text", text: plan }],
        usage: { input_tokens: 5, output_tokens: 24_096, cache_read_input_tokens: 290_000 },
      },
    }),
    line({
      type: "result",
      result: plan,
      total_cost_usd: 13.01,
      duration_api_ms: 1_000,
      num_turns: 66,
      usage: { input_tokens: 413, output_tokens: 160_222 },
    }),
  ].join("\n") + "\n";
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${dir}/s.jsonl`, stream);
  try {
    const r = await Effect.runPromise(exec(["cat", `${dir}/s.jsonl`]));
    eq(extractClaudeLlm(r.output)?.costUsd, undefined, "the tail alone loses it");
    const stats = extractClaudeLlm(r.ledger);
    eq(
      [stats?.costUsd, stats?.turns, stats?.outputTokens],
      [13.01, 66, 160_222],
      "from the ledger",
    );
    eq(stats?.contextTokens, 5 + 24_096 + 290_000, "context from the last assistant usage");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
