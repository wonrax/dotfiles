import { extractClaudeLlm } from "./engine.ts";

const eq = (actual: unknown, expected: unknown, what: string) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};

const result = (cost: number, api: number, turns: number, output: number) =>
  JSON.stringify({
    type: "result",
    total_cost_usd: cost,
    duration_api_ms: api,
    num_turns: turns,
    usage: { output_tokens: output },
  });

Deno.test("a resumed visit is billed the step from the thread's last total", () => {
  const first = extractClaudeLlm(result(3.42, 500, 35, 100), { costUsd: 0, apiMs: 0 })!;
  eq(
    [first.costUsd, first.apiMs, first.cumulative],
    [3.42, 500, { costUsd: 3.42, apiMs: 500 }],
    "1",
  );
  const second = extractClaudeLlm(result(10.22, 1200, 97, 50), first.cumulative)!;
  eq([second.costUsd?.toFixed(2), second.apiMs, second.turns], ["6.80", 700, 97], "2");
});

Deno.test("a correction inside one run is not counted twice", () => {
  const raw = [result(3.42, 500, 35, 100), result(3.42, 500, 2, 10)].join("\n");
  const llm = extractClaudeLlm(raw, { costUsd: 0, apiMs: 0 })!;
  eq([llm.costUsd, llm.turns, llm.outputTokens], [3.42, 37, 110], "run");
});

Deno.test("a total below the watermark is a fresh count", () => {
  const llm = extractClaudeLlm(result(0.5, 10, 1, 1), { costUsd: 14.83, apiMs: 9000 })!;
  eq([llm.costUsd, llm.apiMs], [0.5, 10], "fresh");
});
