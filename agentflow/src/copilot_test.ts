import { copilotTurn, extractCopilotLlm, readCopilotUsage } from "./engine.ts";
import type { TaskRecord } from "./model.ts";

const eq = (actual: unknown, expected: unknown, what: string) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};

// shapes as copilot 1.0.61 writes them, trimmed to the fields read
const line = (o: unknown) => JSON.stringify(o);
const stream = (session: string) =>
  [
    line({ type: "assistant.turn_start", data: { turnId: "0" } }),
    line({
      type: "assistant.message",
      data: {
        model: "claude-haiku-4.5",
        content: "",
        outputTokens: 238,
        toolRequests: [{ name: "create" }],
      },
    }),
    line({ type: "assistant.turn_start", data: { turnId: "1" } }),
    line({
      type: "assistant.message",
      data: { model: "claude-haiku-4.5", content: "done", outputTokens: 4 },
    }),
    line({ type: "result", sessionId: session, exitCode: 0, usage: { premiumRequests: 0.33 } }),
  ].join("\n");

const shutdown = (at: string, output: number, nanoAiu: number) =>
  line({
    type: "session.shutdown",
    timestamp: at,
    data: {
      currentModel: "claude-haiku-4.5",
      totalNanoAiu: nanoAiu,
      totalApiDurationMs: 4189,
      currentTokens: 15847,
      tokenDetails: {
        input: { tokenCount: 16 },
        cache_read: { tokenCount: 18552 },
        cache_write: { tokenCount: 18866 },
        output: { tokenCount: output },
      },
    },
  });

Deno.test("a copilot run is billed only the invocations it made", async () => {
  const home = await Deno.makeTempDir();
  const prev = Deno.env.get("HOME");
  Deno.env.set("HOME", home);
  try {
    const task = { id: "t1" } as TaskRecord;
    const sid = "11111111-2222-4333-8444-555555555555";
    const dir = `${home}/.local/state/agentflow/ws/t1/copilot/session-state/${sid}`;
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/events.jsonl`,
      [
        // an earlier visit on the same thread, which this run must not pay for
        shutdown("2026-12-03T04:00:00.000Z", 999, 9_000_000_000),
        shutdown("2026-12-03T04:02:19.707Z", 242, 2_666_370_000),
      ].join("\n"),
    );
    const raw = stream(sid);
    const usage = await readCopilotUsage(task, raw, undefined, "2026-12-03T04:02:11.000Z");
    eq(usage.length, 1, "shutdowns since the run started");
    const llm = extractCopilotLlm(raw, usage)!;
    eq(
      [llm.model, llm.turns, llm.inputTokens, llm.outputTokens, llm.cacheRead, llm.cacheWrite],
      ["claude-haiku-4.5", 2, 16, 242, 18552, 18866],
      "tokens",
    );
    // 2.67 AI credits at a cent each
    eq(llm.costUsd?.toFixed(5), "0.02666", "cost");
    eq([llm.apiMs, llm.contextTokens, llm.contextPct], [4189, 15847, undefined], "context");
  } finally {
    if (prev) Deno.env.set("HOME", prev);
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("a copilot run killed before it wrote its record still counts its output", () => {
  const llm = extractCopilotLlm(stream("x"), [])!;
  eq([llm.outputTokens, llm.costUsd, llm.turns], [242, undefined, 2], "stream-only");
});

Deno.test("a copilot turn takes only the effort and threshold its model can", () => {
  const haiku = { promptLimit: 136_000 };
  const neon = { promptLimit: 200_000, efforts: ["low", "medium", "high", "xhigh"] };
  const agent = { model: "x", effort: "high" as const, contextCap: 400_000 };
  eq(copilotTurn(agent, haiku).agent.effort, undefined, "no effort on a model without one");
  eq(copilotTurn(agent, undefined).agent.effort, undefined, "no effort without the listing");
  eq(copilotTurn(agent, neon).agent.effort, "high", "effort kept");
  // a cap above the limit leaves copilot's own 80%
  eq(copilotTurn(agent, neon).env, {}, "cap above the limit");
  eq(
    copilotTurn({ ...agent, contextCap: 100_000 }, neon).env,
    { COPILOT_BACKGROUND_COMPACTION_THRESHOLD: "0.450" },
    "cap as a fraction",
  );
  eq(copilotTurn({ ...agent, contextCap: 100_000 }, undefined).env, {}, "no limit known");
});
