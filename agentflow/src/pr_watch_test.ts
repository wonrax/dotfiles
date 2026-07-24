// The shell half of watching a pull request, run for real against a stubbed
// `gh`. What it guards: a review that lands while the agent is mid-turn has to
// wake it again, and the agent's own pushes and replies must not.
import { BASELINE_PR, POLL_PR } from "./workflows.ts";

const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
  }
};

const URL_ = "https://github.com/o/r/pull/1";
const review = (id: string, login: string, body = "") => ({
  id,
  author: { login },
  state: "COMMENTED",
  body,
});
const commit = (oid: string, login: string) => ({ oid, authors: [{ login }] });

const pullRequest = async () => {
  const dir = await Deno.makeTempDir({ prefix: "af-pr-watch-" });
  await Deno.writeTextFile(
    `${dir}/gh`,
    `#!/bin/sh\nif [ "$1" = api ]; then echo agent; else cat "${dir}/pr.json"; fi\n`,
    { mode: 0o755 },
  );
  const pr = {
    state: "OPEN",
    mergeStateStatus: "CLEAN",
    statusCheckRollup: [] as unknown[],
    reviews: [] as unknown[],
    comments: [] as unknown[],
    commits: [commit("c1", "agent")],
  };
  const sh = async (script: string) => {
    await Deno.writeTextFile(`${dir}/pr.json`, JSON.stringify(pr));
    const out = await new Deno.Command("bash", {
      args: ["-c", script.replaceAll("{{ship.url}}", URL_)],
      env: { AF_REFS: dir, AF_OUTBOX: `${dir}/outbox`, PATH: `${dir}:${Deno.env.get("PATH")}` },
    }).output();
    const text = new TextDecoder().decode(out.stdout);
    if (!out.success) throw new Error(text + new TextDecoder().decode(out.stderr));
    return text.match(/^ROUTE: (\w+)/m)?.[1];
  };
  return {
    pr,
    poll: () => sh(POLL_PR),
    baseline: () => sh(BASELINE_PR),
    news: () => Deno.readTextFile(`${dir}/pr-new.facts`),
  };
};

Deno.test("a review that lands during the turn wakes the agent again, once", async () => {
  const t = await pullRequest();
  await t.baseline();
  eq(await t.poll(), "idle", "opening the PR is not news");

  t.pr.reviews.push(review("r1", "copilot", "one finding"));
  eq(await t.poll(), "changed", "a review is news");
  // the turn: the agent replies and pushes, and a second review arrives
  t.pr.reviews.push(review("r2", "agent"), review("r3", "copilot", "ten findings"));
  t.pr.commits.push(commit("c2", "agent"));
  await t.baseline();

  eq(await t.poll(), "changed", "the mid-turn review is still news");
  const news = (await t.news()).trim().split("\n");
  eq(news.length, 1, "and the only news");
  eq(news[0].includes('"r3"'), true, "it is the unread one");
  await t.baseline();
  eq(await t.poll(), "idle", "shown to the agent, so dealt with");
});

Deno.test("two inline-only reviews in a row are two pieces of news", async () => {
  const t = await pullRequest();
  await t.baseline();
  t.pr.reviews.push(review("r1", "alice"));
  eq(await t.poll(), "changed", "the first");
  await t.baseline();
  t.pr.reviews.push(review("r2", "alice"));
  eq(await t.poll(), "changed", "the second, whose body is just as empty");
});

Deno.test("a review that beats the first baseline is news", async () => {
  const t = await pullRequest();
  t.pr.reviews.push(review("r1", "copilot"));
  await t.baseline();
  eq(await t.poll(), "changed", "nobody was shown it");
});

Deno.test("a check that fails during the turn is news", async () => {
  const t = await pullRequest();
  await t.baseline();
  await t.poll();
  t.pr.statusCheckRollup.push({ name: "ci", conclusion: "FAILURE", detailsUrl: "u" });
  await t.baseline();
  eq(await t.poll(), "changed", "failed check");
});
