import { usageRefusal } from "./engine.ts";

const eq = (actual: unknown, expected: unknown, what: string) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};
const line = (o: unknown) => JSON.stringify(o);
const limit = (status: string, resetsAt: number) =>
  line({
    type: "rate_limit_event",
    rate_limit_info: { status, resetsAt, rateLimitType: "five_hour" },
  });

// shapes as the overnight mdfg-222-upgrade run recorded them
Deno.test("a 429 result parks until the reported reset plus grace", () => {
  const now = Date.parse("2026-12-08T10:00:00Z");
  const reset = Date.parse("2026-12-08T12:40:00Z") / 1000;
  const ledger = [
    limit("allowed", reset),
    limit("rejected", reset),
    line({
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 429,
      result: "You've hit your 5-hour limit · resets 12:40pm (UTC)",
    }),
  ].join("\n");
  eq(
    usageRefusal(ledger, now),
    {
      until: "2026-12-08T12:42:00.000Z",
      message: "You've hit your 5-hour limit · resets 12:40pm (UTC)",
    },
    "refusal",
  );
});

Deno.test("a turn that finished is not a refusal, even after a subagent was refused", () => {
  const ledger = [
    limit("rejected", 1796733600),
    line({ type: "result", is_error: false, result: "done" }),
  ].join("\n");
  eq(usageRefusal(ledger), undefined, "finished turn");
  eq(
    usageRefusal(line({ type: "result", is_error: true, api_error_status: 500 })),
    undefined,
    "500",
  );
});

Deno.test("a refusal with no reset time waits the fallback, never less than a minute", () => {
  const now = Date.parse("2026-12-08T10:00:00Z");
  const r = usageRefusal(line({ type: "result", is_error: true, api_error_status: 429 }), now);
  eq(r?.until, "2026-12-08T10:30:00.000Z", "fallback");
  // a reset already in the past still waits a minute rather than looping
  const past = [
    limit("rejected", now / 1000 - 3600),
    line({ type: "result", is_error: true, api_error_status: 429 }),
  ]
    .join("\n");
  eq(usageRefusal(past, now)?.until, "2026-12-08T10:01:00.000Z", "past reset");
});
