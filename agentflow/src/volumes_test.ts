import { liveNixVolumes, nixVolumeName } from "./volumes.ts";

const eq = (actual: unknown, expected: unknown, what: string) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};

const id = (c: string) => `sha256:${c.repeat(64)}`;

Deno.test("a task's own image keeps its nix volume, next to the default one", () => {
  const live = liveNixVolumes(
    [`agentflow-varlog:latest ${id("b")}`, `agentflow:latest ${id("d")}`].join("\n"),
  );
  eq([...live], [
    ["agentflow-nix-bbbbbbbbbbbb", "agentflow-varlog:latest"],
    ["agentflow-nix-dddddddddddd", "agentflow:latest"],
  ], "live");
});

Deno.test("an image build that lost its tag leaves its volume behind", () => {
  const live = liveNixVolumes(
    [`agentflow:latest ${id("a")}`, `<none>:<none> ${id("c")}`, `rocky:<none> ${id("e")}`, ""]
      .join("\n"),
  );
  eq([...live.keys()], [nixVolumeName(id("a"))], "live");
});
