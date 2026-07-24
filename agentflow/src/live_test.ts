import { parseSession } from "../web/src/components/transcript/parse.ts";
import { differ, statsLine } from "./live.ts";
import { fullOutput, headFor, readLogWindow, slimLine } from "./logview.ts";

const eq = (actual: unknown, expected: unknown, what: string) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};
const j = JSON.stringify;
const say = (text: string) =>
  j({ type: "assistant", message: { id: text, content: [{ type: "text", text }] } });
const withLog = async (content: string, fn: (path: string) => Promise<void>) => {
  const path = await Deno.makeTempFile();
  try {
    await Deno.writeTextFile(path, content);
    await fn(path);
  } finally {
    await Deno.remove(path);
  }
};

Deno.test("windows read backwards join up into the whole log", async () => {
  // multi-byte text, and lines far longer than a read step
  const lines = Array.from(
    { length: 900 },
    (_, i) => say(`${i} é🙂 ${"x".repeat(i % 300 === 7 ? 1_400_000 : 900)}`),
  );
  await withLog(lines.join("\n") + "\n", async (path) => {
    let window = await readLogWindow(path);
    eq(window.end, window.size, "the first window ends at the end of the file");
    let text = window.text, reads = 1;
    while (window.start > 0) {
      const earlier = await readLogWindow(path, { before: window.start });
      eq(earlier.end, window.start, "it ends where the next one starts");
      text = earlier.text + text;
      window = earlier;
      reads++;
    }
    eq(text === lines.join("\n") + "\n", true, "nothing lost, repeated or split");
    eq(reads > 2, true, "and it took several");
  });
});

Deno.test("a line still being written waits for the next read, or for the end", async () => {
  await withLog(`${say("a")}\n${say("b")}`, async (path) => {
    const first = await readLogWindow(path);
    eq(first.text, `${say("a")}\n`, "whole lines only");
    eq((await readLogWindow(path, { from: first.end })).text, "", "still not whole");
    eq(
      (await readLogWindow(path, { from: first.end, final: true })).text,
      `${say("b")}\n`,
      "the visit ended without a newline",
    );
    await Deno.writeTextFile(path, `\n${say("c")}\n`, { append: true });
    const more = await readLogWindow(path, { from: first.end });
    eq([more.text, more.end], [`${say("b")}\n${say("c")}\n`, more.size], "then it is read");
    await Deno.writeTextFile(path, `${say("new")}\n`);
    eq(
      (await readLogWindow(path, { from: more.end })).start,
      0,
      "a shorter file is read from its end again",
    );
  });
  await withLog("", async (path) => {
    eq(await readLogWindow(path), { start: 0, end: 0, size: 0, text: "" }, "empty");
  });
  await withLog("half a line", async (path) => {
    eq((await readLogWindow(path)).end, 0, "nothing whole yet");
  });
});

Deno.test("images, repeats and long outputs are left out, and the output can be had whole", () => {
  const long = "y".repeat(9000);
  const line = j({
    type: "user",
    message: {
      content: [{
        type: "tool_result",
        tool_use_id: "toolu_1",
        content: [{ type: "image", source: { data: "AAAA" } }, { type: "text", text: long }],
      }],
    },
    tool_use_result: { stdout: long },
  });
  const slim = JSON.parse(slimLine(line)!);
  eq(slim.tool_use_result, undefined, "the second copy");
  const [part] = slim.message.content;
  eq(part.content[0], { type: "image" }, "the image's bytes");
  eq([part.content[1].text.length, part.af_cut], [6000, 9000], "cut, with its real length");
  eq(fullOutput(line, "toolu_1"), `[image]\n${long}`, "whole");
  eq(slimLine(j({ type: "system", subtype: "thinking_tokens" })), undefined, "noise");
  eq(slimLine("plain shell output"), "plain shell output", "not json");
  const codex = j({
    type: "item.completed",
    item: { id: "i1", type: "command_execution", aggregated_output: long },
  });
  eq(JSON.parse(slimLine(codex)!).item.af_cut, 9000, "codex");
  eq(fullOutput(codex, "i1"), long, "codex whole");
});

Deno.test("a window brings the earlier calls it needs, and only those", () => {
  const call = (id: string) =>
    `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"${id}","name":"Bash"}]}}`;
  const task = (subtype: string, task_id: string, tool_use_id: string, status?: string) =>
    `{"type":"system","subtype":"${subtype}","task_id":"${task_id}","tool_use_id":"${tool_use_id}"${
      status ? `,"status":"${status}"` : ""
    }}`;
  const before = [
    call("toolu_done"),
    call("toolu_live"),
    task("task_started", "t1", "toolu_live"),
    call("toolu_over"),
    task("task_started", "t2", "toolu_over"),
    task("task_notification", "t2", "toolu_over", "completed"),
    call("toolu_open"),
  ].join("\n");
  const head = headFor(before, `{"type":"user","tool_use_id":"toolu_open"}`) ?? "";
  const has = ["toolu_done", "toolu_live", "toolu_over", "toolu_open"].map((id) =>
    head.includes(id)
  );
  eq(has, [false, true, false, true], "the running task, and the call answered in the window");
});

Deno.test("only what changed is sent", () => {
  const diff = differ();
  eq(diff([["a", 1], ["b", { x: 1 }]]).set.length, 2, "everything first");
  eq(diff([["a", 1], ["b", { x: 2 }]]), { set: [["b", { x: 2 }]], gone: [] }, "the one change");
  eq(diff([["a", 1], ["b", undefined]]), { set: [], gone: ["b"] }, "removed");
});

Deno.test("a subagent's usage is not the thread's", () => {
  const usage = { output_tokens: 1 };
  eq(statsLine(j({ type: "assistant", message: { usage } })) !== undefined, true, "its own");
  eq(
    statsLine(j({ type: "assistant", parent_tool_use_id: "x", message: { usage } })),
    undefined,
    "a subagent's",
  );
});

Deno.test("a command the turn waits for is not listed as in the background", () => {
  const call = (id: string, input: unknown) =>
    j({
      type: "assistant",
      timestamp: "2026-01-01T00:00:00Z",
      message: { id: `m${id}`, content: [{ type: "tool_use", id, name: "Bash", input }] },
    });
  const started = (task_id: string, tool_use_id: string, is_backgrounded?: boolean) =>
    j({
      type: "system",
      subtype: "task_started",
      task_id,
      tool_use_id,
      is_backgrounded,
      task_type: "local_bash",
    });
  const lines = [
    call("toolu_a", { command: "a" }),
    started("ta", "toolu_a", false),
    call("toolu_b", { command: "b", run_in_background: true }),
    started("tb", "toolu_b", true),
    call("toolu_c", { command: "c" }),
    started("tc", "toolu_c", false),
    j({
      type: "system",
      subtype: "task_updated",
      task_id: "tc",
      patch: { is_backgrounded: true },
    }),
    // a log from before claude said which
    call("toolu_d", { command: "d" }),
    started("td", "toolu_d"),
    j({ type: "system", subtype: "task_updated", task_id: "tc", patch: { status: "running" } }),
  ];
  const listed = (p: ReturnType<typeof parseSession>) =>
    p.tasks.filter((t) => t.background).map((t) => t.id);
  const whole = parseSession(lines.join("\n"));
  eq(listed(whole), ["tb", "tc"], "asked for, or moved there");
  eq(whole.tasks[0].calls[0].startedAt, Date.parse("2026-01-01T00:00:00Z"), "when it began");
  const head = headFor(lines.join("\n"), "{}");
  eq(listed(parseSession("", head)), ["tb", "tc"], "also when it began before the window");
});
