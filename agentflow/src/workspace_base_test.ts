import { codexAfMcp } from "./engine.ts";
import { jjWorkspaceRev, resolveBase } from "./vcs.ts";

const eq = (actual: unknown, expected: unknown, what: string) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};

Deno.test("a jj workspace is always told where to start", () => {
  eq(jjWorkspaceRev({ baseCommit: "abc" }), "abc", "nothing asked for: the recorded commit");
  eq(jjWorkspaceRev({ asked: "main", baseCommit: "abc" }), "abc", "asked for, resolved");
  eq(jjWorkspaceRev({ asked: "x | y" }), "x | y", "asked for, several commits");
  eq(jjWorkspaceRev({}), "@-", "the operator is on a merge");
});

const haveJj = await new Deno.Command("jj", { args: ["--version"], stdout: "null" }).output()
  .then((r) => r.success, () => false);

Deno.test({
  name: "a jj workspace has the operator's parents, one or several",
  ignore: !haveJj,
  fn: async () => {
    const dir = await Deno.makeTempDir();
    const repo = `${dir}/repo`;
    const jj = async (...args: string[]) => {
      const r = await new Deno.Command("jj", {
        args: ["--config", 'signing.behavior="drop"', ...args],
      }).output();
      if (!r.success) throw new Error(new TextDecoder().decode(r.stderr));
      return new TextDecoder().decode(r.stdout).trim();
    };
    const at = (...args: string[]) => jj("--repository", repo, ...args);
    const parents = (ws: string) =>
      at("log", "--no-graph", "-r", `${ws}@-`, "-T", 'commit_id ++ "\\n"');
    try {
      await jj("git", "init", repo);
      await at("describe", "-m", "base");
      await at("new", "-m", "one");
      const single = resolveBase(repo, "jj");
      eq(typeof single.commit, "string", "one parent resolves to a commit");
      await at(
        "workspace",
        "add",
        "--name",
        "w1",
        "-r",
        jjWorkspaceRev({
          baseCommit: single.commit,
        }),
        `${dir}/w1`,
      );
      eq(await parents("w1"), single.commit, "one parent");

      const one = await at("log", "--no-graph", "-r", "@", "-T", "commit_id");
      await at("new", single.commit!, "-m", "two");
      await at("new", one, "@");
      const merge = resolveBase(repo, "jj");
      eq(merge.commit, undefined, "a merge has no one commit");
      await at(
        "workspace",
        "add",
        "--name",
        "w2",
        "-r",
        jjWorkspaceRev({
          baseCommit: merge.commit,
        }),
        `${dir}/w2`,
      );
      const got = await parents("w2");
      eq(got.split("\n").length, 2, "both parents");
      eq(got, await parents("default"), "the operator's parents");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("codex passes the af server every variable it reads", async () => {
  const src = await Deno.readTextFile(new URL("../image/af-mcp.mjs", import.meta.url));
  const reads = [...new Set([...src.matchAll(/process\.env\.(\w+)/g)].map((m) => m[1]))].sort();
  const listed = codexAfMcp("t1").match(/^env_vars = (\[.*\])$/m)?.[1] ?? "[]";
  eq((JSON.parse(listed) as string[]).sort(), reads, "env_vars");
});
