/** what codex and copilot say about a turn, in shapes recorded from 0.179.0 and 1.0.125 */
import {
  codexCacheTtl,
  parseCodexRollout,
  planReset,
  readCopilotUsage,
  usageRefusal,
} from "./engine.ts";
import type { TaskRecord } from "./model.ts";

const eq = (actual: unknown, expected: unknown, what: string) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};
const lines = (...o: unknown[]) => o.map((x) => JSON.stringify(x)).join("\n");

const NOW = Date.parse("2026-12-31T06:13:00Z");
const CODEX_LIMIT = "You’ve hit your usage limit. Upgrade to Pro " +
  "(https://chatgpt.com/explore/pro) or try again at 6:53 AM.";
const codexFailed = (message: string) =>
  lines(
    { type: "turn.started" },
    { type: "error", message },
    { type: "turn.failed", error: { message } },
  );

Deno.test("codex's usage limit parks until the reset its rollout names", () => {
  const reset = Date.parse("2026-12-31T06:53:00Z");
  eq(
    usageRefusal(codexFailed(CODEX_LIMIT), NOW, reset),
    { until: "2026-12-31T06:55:00.000Z", message: CODEX_LIMIT },
    "refusal",
  );
  eq(!!usageRefusal(codexFailed(CODEX_LIMIT), NOW), true, "and still parks with no reset known");
});

Deno.test("codex failing for another reason, or recovering, is not a refusal", () => {
  eq(usageRefusal(codexFailed("stream disconnected"), NOW), undefined, "other failure");
  eq(
    usageRefusal(
      codexFailed(CODEX_LIMIT) + "\n" + lines({ type: "turn.completed", usage: {} }),
      NOW,
    ),
    undefined,
    "a later turn finished",
  );
  // an agent that read about a limit has not hit one
  eq(
    usageRefusal(
      lines(
        { type: "item.completed", item: { type: "agent_message", text: CODEX_LIMIT } },
        { type: "turn.completed", usage: {} },
      ),
      NOW,
    ),
    undefined,
    "quoted in a reply",
  );
});

const copilotError = (errorType: string, extra = {}) => ({
  type: "session.error",
  data: { errorType, message: "You have exceeded your monthly quota", statusCode: 402 },
  ...extra,
});
const copilotResult = (exitCode: number) => ({ type: "result", sessionId: "s", exitCode });

Deno.test("copilot's quota and rate limits park, its other errors do not", () => {
  const reset = Date.parse("2027-01-01T00:00:00Z");
  for (const kind of ["quota", "rate_limit"]) {
    eq(
      usageRefusal(lines(copilotError(kind), copilotResult(1)), NOW, reset),
      { until: "2027-01-01T00:02:00.000Z", message: "You have exceeded your monthly quota" },
      kind,
    );
  }
  eq(usageRefusal(lines(copilotError("query"), copilotResult(1)), NOW), undefined, "query");
  eq(usageRefusal(lines(copilotError("quota"), copilotResult(0)), NOW), undefined, "recovered");
  eq(
    usageRefusal(lines(copilotError("quota", { agentId: "a" }), copilotResult(1)), NOW),
    undefined,
    "a subagent's",
  );
});

Deno.test("a plan's monthly reset counts only when nothing is left", () => {
  const user = (premium: Record<string, unknown>) => ({
    quota_reset_date_utc: "2027-01-01T00:00:00.000Z",
    quota_snapshots: { premium_interactions: premium },
  });
  const reset = Date.parse("2027-01-01T00:00:00Z");
  eq(planReset(user({ remaining: 0 })), reset, "out");
  eq(planReset(user({ remaining: 12 })), undefined, "some left");
  eq(planReset(user({ remaining: 0, unlimited: true })), undefined, "unlimited");
  eq(planReset(user({ remaining: 0, overage_permitted: true })), undefined, "overage");
  eq(planReset(undefined), undefined, "no answer");
});

Deno.test("codex's record gives the last request's context, not the thread's total", () => {
  const count = (last: number, total: number, primary: unknown = null) => ({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { total_tokens: last },
        total_token_usage: { total_tokens: total },
        model_context_window: 258_400,
      },
      rate_limits: { primary, secondary: null },
    },
  });
  eq(
    parseCodexRollout(
      lines(
        { type: "token_usage_record", payload: { model: "gpt-5.6-sol" } },
        count(90_000, 90_000, { used_percent: 100, resets_at: 5 }),
        count(9_000, 99_000, { used_percent: 40, resets_at: 9 }),
      ) + '\n{"type":"event_msg","payload":{"type":"token_count","in',
    ),
    { model: "gpt-5.6-sol", contextTokens: 9_000, contextWindow: 258_400 },
    "an old exhausted window is forgotten, and a half-written line skipped",
  );
  eq(
    parseCodexRollout(lines({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: null,
        rate_limits: {
          primary: { used_percent: 100, resets_at: 50 },
          secondary: { used_percent: 100, resets_at: 90 },
        },
      },
    })),
    { resetsAt: 90_000 },
    "both windows out: the later one",
  );
});

Deno.test("codex's cache life is only assumed where openai documents it", () => {
  const half = 30 * 60_000;
  for (const m of ["gpt-5.6-sol", "gpt-6-luna", "gpt-6.3-astra"]) eq(codexCacheTtl(m), half, m);
  for (const m of ["gpt-5.5", "gpt-5", "gpt-5-codex", "o4", undefined]) {
    eq(codexCacheTtl(m), undefined, String(m));
  }
});

Deno.test("copilot's running totals bill a resumed turn for itself alone", async () => {
  const home = await Deno.makeTempDir();
  const prev = Deno.env.get("HOME");
  Deno.env.set("HOME", home);
  try {
    const sid = "11111111-2222-4333-8444-555555555555";
    const dir = `${home}/.local/state/agentflow/ws/t1/copilot/session-state/${sid}`;
    await Deno.mkdir(dir, { recursive: true });
    const total = (at: string, input: number, output: number, nano: number) => ({
      type: "session.shutdown",
      timestamp: at,
      data: {
        accountingSnapshot: {},
        totalNanoAiu: nano,
        currentTokens: 500,
        modelMetrics: {
          m: { usage: { inputTokens: input, cacheReadTokens: input - 100, outputTokens: output } },
        },
      },
    });
    await Deno.writeTextFile(
      `${dir}/events.jsonl`,
      lines(
        total("2026-12-31T01:00:00Z", 1000, 20, 7e9),
        total("2026-12-31T02:00:00Z", 3000, 50, 9e9),
      ),
    );
    const used = await readCopilotUsage(
      { id: "t1" } as TaskRecord,
      "",
      sid,
      "2026-12-31T01:30:00Z",
    );
    eq(
      used.map((u) => [u.input, u.cacheRead, u.output, u.nanoAiu]),
      [[0, 2000, 30, 2e9]],
      "the second turn's step",
    );
  } finally {
    if (prev) Deno.env.set("HOME", prev);
    await Deno.remove(home, { recursive: true });
  }
});
