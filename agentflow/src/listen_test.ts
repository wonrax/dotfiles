import { serveLocally, tailnetAddresses } from "./listen.ts";

const eq = (actual: unknown, expected: unknown, what: string) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};
const v4 = (name: string, address: string) => ({ name, family: "IPv4" as const, address });
const v6 = (name: string, address: string) => ({ name, family: "IPv6" as const, address });

Deno.test("only interfaces with a tailscale address count as the tailnet", () => {
  eq(
    tailnetAddresses([
      v4("lo", "127.0.0.1"),
      v4("eth2", "10.40.60.137"),
      v6("eth2", "fe80::1"),
      v4("wwan0", "100.70.1.2"), // carrier NAT
      v4("ve-lab", "10.231.0.1"),
      v4("tailscale0", "100.113.64.91"),
      v6("tailscale0", "fd7a:115c:a1e0::6b2b:405c"),
    ]),
    ["100.113.64.91"],
    "addresses",
  );
});

Deno.test("a tailnet that comes up late is served, and other addresses never are", async () => {
  // any loopback address can stand in for an interface's on linux, not on macos
  if (Deno.build.os !== "linux") return;
  const probe = Deno.listen({ port: 0, hostname: "127.0.0.1" });
  const { port } = probe.addr;
  probe.close();
  let up = false;
  const server = serveLocally(
    port,
    () => new Response("hi"),
    () => up ? [v4("ts", "127.0.0.2"), v6("ts", "fd7a:115c:a1e0::1")] : [],
    20,
  );
  const answers = (host: string) =>
    fetch(`http://${host}:${port}`, { signal: AbortSignal.timeout(1000) })
      .then((r) => r.text(), () => "refused");
  try {
    eq([await answers("127.0.0.1"), await answers("127.0.0.2")], ["hi", "refused"], "before");
    up = true;
    await new Promise((r) => setTimeout(r, 100));
    eq([await answers("127.0.0.2"), await answers("127.0.0.3")], ["hi", "refused"], "after");
    let second = "";
    try {
      serveLocally(port, () => new Response(""), () => []);
    } catch (e) {
      second = (e as Error).name;
    }
    eq(second, "AddrInUse", "a second daemon");
  } finally {
    await server.close();
  }
});
