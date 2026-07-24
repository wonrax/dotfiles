/**
 * The model APIs codex and copilot talk to, scripted: agents-e2e runs the real
 * CLIs against this inside a task container. Serves OpenAI's Responses API and
 * its chat completions, one step of the script per model request.
 *
 * Usage: node fake-models.mjs <directory> <port>
 * Reads script.json from the directory: a list of { text } | { call, args } |
 * { status, headers, body }, each with an optional `tokens`. Every request body
 * is kept as req-<n>.json beside it, which is also how a restart after the
 * container was stopped finds its place.
 */
import http from "node:http";
import fs from "node:fs";

const [, , dir, port] = process.argv;
const script = JSON.parse(fs.readFileSync(`${dir}/script.json`));
let n = fs.readdirSync(dir).filter((f) => /^req-\d+\.json$/.test(f)).length;

const responses = (res, step, body) => {
  const id = `resp_${n}`;
  // the CLI picks the session id of a running command, so a script cannot
  const session = Number(body.match(/session ID (\d+)/)?.[1] ?? 0);
  const event = (type, data) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const item = step.text !== undefined
    ? { type: "message", role: "assistant", content: [{ type: "output_text", text: step.text }] }
    : {
      type: "function_call",
      call_id: `c${n}`,
      name: step.call,
      arguments: JSON.stringify(step.args).replace(/"SESSION"/, session),
    };
  const input = step.tokens ?? 20_000;
  res.writeHead(200, { "content-type": "text/event-stream" });
  event("response.created", { response: { id } });
  event("response.output_item.done", { output_index: 0, item: { id: `i${n}`, ...item } });
  event("response.completed", {
    response: {
      id,
      usage: {
        input_tokens: input,
        input_tokens_details: { cached_tokens: input - 100 },
        output_tokens: 50,
        output_tokens_details: { reasoning_tokens: 10 },
        total_tokens: input + 50,
      },
    },
  });
  res.end();
};

const completions = (res, step, body) => {
  const base = { id: `x${n}`, created: 1, model: "fake" };
  const message = {
    role: "assistant",
    content: step.text ?? null,
    ...(step.call
      ? {
        tool_calls: [{
          index: 0,
          id: `c${n}`,
          type: "function",
          function: { name: step.call, arguments: JSON.stringify(step.args) },
        }],
      }
      : {}),
  };
  const finish_reason = step.call ? "tool_calls" : "stop";
  const input = step.tokens ?? 20_000;
  const usage = { prompt_tokens: input, completion_tokens: 20, total_tokens: input + 20 };
  if (!JSON.parse(body).stream) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({
      ...base,
      object: "chat.completion",
      choices: [{ index: 0, message, finish_reason }],
      usage,
    }));
  }
  const chunk = (data) =>
    res.write(
      `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...data })}\n\n`,
    );
  res.writeHead(200, { "content-type": "text/event-stream" });
  chunk({ choices: [{ index: 0, delta: message, finish_reason: null }] });
  chunk({ choices: [{ index: 0, delta: {}, finish_reason }], usage });
  res.end("data: [DONE]\n\n");
};

http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => body += d).on("end", () => {
    const serve = req.url.includes("/responses")
      ? responses
      : req.url.includes("completions")
      ? completions
      : undefined;
    if (!serve) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"data":[],"models":[]}');
    }
    fs.writeFileSync(`${dir}/req-${n}.json`, body);
    const step = script[Math.min(n++, script.length - 1)];
    if (!step.status) return serve(res, step, body);
    res.writeHead(step.status, { "content-type": "application/json", ...step.headers });
    res.end(JSON.stringify(step.body));
  });
}).listen(Number(port), "127.0.0.1");
