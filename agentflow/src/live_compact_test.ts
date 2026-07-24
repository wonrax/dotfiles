import { claudeInput, type CompactResult, extractClaudeLlm } from "./engine.ts";

const eq = (actual: unknown, expected: unknown, what: string) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};

const HOUR = 3_600_000;
const usage = (tokens: number) => ({
  input_tokens: 0,
  cache_read_input_tokens: tokens,
  cache_creation_input_tokens: 0,
  cache_creation: { ephemeral_1h_input_tokens: 1 },
  output_tokens: 0,
});
const said = (tokens: number, extra = {}) => ({
  type: "assistant",
  message: { model: "claude-opus-5-6", usage: usage(tokens), content: [] },
  ...extra,
});
const result = (text: string, cost: number, extra = {}) => ({
  type: "result",
  result: text,
  num_turns: 2,
  total_cost_usd: cost,
  ...extra,
});
const jobs = (n: number) => ({
  type: "system",
  subtype: "background_tasks_changed",
  tasks: Array.from({ length: n }, () => ({})),
});
const init = { type: "system", subtype: "init" };
const boundary = {
  type: "system",
  subtype: "compact_boundary",
  compact_metadata: { trigger: "manual", pre_tokens: 150_000, post_tokens: 9_000 },
};
const compacted = { type: "result", result: "", num_turns: 0, total_cost_usd: 1.25 };

/** a turn driven by hand on a fake clock; `after` moves it and lets the timer fire */
const turn = (idleCompactAt: number | undefined = 100_000) => {
  const realNow = Date.now, realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
  let now = realNow(), tick: (() => void) | undefined, ledger = "";
  Date.now = () => now;
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...a: [] | [string | number]) {
      super(a.length ? a[0]! : now);
    }
    static override now = () => now;
  } as DateConstructor;
  globalThis.setInterval = ((f: () => void) => (tick = f, 1)) as unknown as typeof setInterval;
  globalThis.clearInterval = (() => (tick = undefined)) as typeof clearInterval;
  const sent: string[] = [], done: (CompactResult & { jobs: number })[] = [];
  let closed = false;
  const input = claudeInput("DO IT", { idleCompactAt }, (r) => done.push(r));
  input.open({
    send: (t) => sent.push(JSON.parse(t).message.content),
    close: () => closed = true,
  });
  return {
    sent,
    done,
    closed: () => closed,
    waiting: () => tick !== undefined,
    ledger: () => ledger,
    see: (...evs: unknown[]) =>
      evs.map((ev) => {
        const line = JSON.stringify(ev);
        ledger += line + "\n";
        return input.line(line, ledger);
      }).at(-1),
    after: (ms: number) => {
      now += ms;
      tick?.();
    },
    [Symbol.dispose]: () => {
      input.ended();
      globalThis.Date = RealDate;
      Date.now = realNow;
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    },
  };
};

Deno.test("a turn with no jobs gets its prompt and its input is closed at the reply", () => {
  using t = turn();
  eq(t.sent, ["DO IT"], "sent");
  eq(t.see(said(150_000)), true, "a message");
  eq(t.closed(), false, "open while it works");
  eq(t.see(result("done", 1)), true, "the reply counts");
  eq([t.closed(), t.waiting()], [true, false], "closed, no timer");
});

Deno.test("a large thread waiting on a job is compacted once, before its cache expires", () => {
  using t = turn();
  eq(t.see(jobs(1), said(150_000), result("STARTED", 1)), true, "the early reply counts");
  t.after(0.89 * HOUR);
  eq([t.sent.length, t.closed()], [1, false], "not yet");
  t.after(0.02 * HOUR);
  eq(t.sent, ["DO IT", "/compact"], "sent");
  eq(t.see(init, boundary, compacted), false, "the compaction's empty result is no reply");
  eq(t.done, [{ jobs: 1, before: 150_000, after: 9_000, costUsd: 0.25 }], "reported");
  eq(t.closed(), true, "closed after it");
  const llm = extractClaudeLlm(t.ledger())!;
  eq([llm.contextTokens, llm.idleCompactUsd, llm.costUsd], [9_000, 0.25, 1.25], "stats");
  eq(t.see(jobs(0), init, said(12_000), result("BUILD_OK", 1.5)), true, "the job's reply counts");
  eq(extractClaudeLlm(t.ledger())!.contextTokens, 12_000, "context after the job");
});

Deno.test("input is not held for a thread that would never be compacted", () => {
  for (
    const [what, tokens, at] of [["small", 90_000, 100_000], ["switched off", 150_000, 0]] as const
  ) {
    using t = turn(at);
    t.see(jobs(1), said(tokens), result("STARTED", 1));
    eq([t.closed(), t.waiting()], [true, false], what);
  }
});

Deno.test("a job that ends first closes the input, or the next reply does", () => {
  using t = turn();
  t.see(jobs(1), said(150_000), result("STARTED", 1), jobs(0));
  eq([t.closed(), t.waiting()], [true, false], "the only job ended");
  using u = turn();
  u.see(jobs(2), said(150_000), result("STARTED", 1), jobs(1), init);
  eq([u.closed(), u.waiting()], [false, false], "working on the first job's result");
  u.see(said(151_000), result("one down", 1.1));
  eq([u.closed(), u.waiting()], [false, true], "waiting on the second");
});

Deno.test("a subagent's messages do not look like the thread working", () => {
  using t = turn();
  t.see(jobs(1), said(150_000), result("STARTED", 1), said(5_000, { parent_tool_use_id: "x" }));
  t.after(0.95 * HOUR);
  eq(t.sent.at(-1), "/compact", "still compacted");
});

Deno.test("a host that slept past the cache closes the input instead of compacting", () => {
  using t = turn();
  t.see(jobs(1), said(150_000), result("STARTED", 1));
  t.after(3 * HOUR);
  eq([t.sent.length, t.closed()], [1, true], "closed");
});

Deno.test("a reply that overtakes the compaction still counts", () => {
  using t = turn();
  t.see(jobs(1), said(150_000), result("STARTED", 1));
  t.after(0.95 * HOUR);
  eq(t.see(jobs(0), init, said(151_000), result("BUILD_OK", 1.1)), true, "the job's reply");
  eq(t.closed(), true, "closed");
  eq(t.see(boundary, { ...compacted, total_cost_usd: 1.3 }), false, "the compaction's result");
  eq(t.done.length, 1, "reported");
});

Deno.test("a compaction that fails is reported and does not replace the reply", () => {
  using t = turn();
  t.see(jobs(1), said(150_000), result("STARTED", 1));
  t.after(0.95 * HOUR);
  eq(t.see({ ...compacted, is_error: true, result: "no luck" }), false, "not a reply");
  eq([t.done[0].error, t.closed()], ["no luck", true], "reported and closed");
});
