import { extractClaudeLlm, idleCompactDue, noteCutTurn } from "./engine.ts";
import type { NodeRun, TaskRecord } from "./model.ts";

const eq = (actual: unknown, expected: unknown, what: string) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

const taskWith = (lastTurnAt: string) =>
  ({
    workflow: { name: "w", nodes: [{ id: "work", exec: "claude", session: "coder" }], edges: [] },
    sessions: {
      coder: {
        started: true,
        exec: "claude",
        agent: { idleCompactAt: 100_000 },
        cacheTtlMs: 3_600_000,
        contextTokens: 150_000,
        lastTurnAt,
      },
    },
  }) as unknown as TaskRecord;

Deno.test("a stopped turn moves its thread's clock to its last output", () => {
  const task = taskWith(ago(130));
  noteCutTurn(task, { node: "work", visit: 2, lastOutputAt: ago(56) } as unknown as NodeRun);
  eq(idleCompactDue(task.sessions.coder), true, "due 56 minutes after the last output");
});

Deno.test("a turn that printed nothing leaves the clock alone", () => {
  const at = ago(130);
  const task = taskWith(at);
  noteCutTurn(task, { node: "work", visit: 2 } as unknown as NodeRun);
  eq(task.sessions.coder.lastTurnAt, at, "clock");
});

Deno.test("a turn killed before its result reports its context and no totals", () => {
  const llm = extractClaudeLlm(
    JSON.stringify({
      type: "assistant",
      message: {
        model: "claude-opus-5-6",
        usage: {
          input_tokens: 5,
          cache_read_input_tokens: 140_000,
          cache_creation_input_tokens: 10_000,
          cache_creation: { ephemeral_1h_input_tokens: 10_000 },
          output_tokens: 100,
        },
      },
    }),
    { costUsd: 3, apiMs: 10 },
  )!;
  eq(
    [llm.contextTokens, llm.cacheTtlMs, llm.costUsd, llm.inputTokens, llm.turns],
    [150_105, 3_600_000, undefined, undefined, undefined],
    "llm",
  );
});
