type Address = Pick<Deno.NetworkInterfaceInfo, "name" | "family" | "address">;

/**
 * This host's IPv4 addresses on the operator's tailnet. An interface counts
 * when it also has an address in Tailscale's own IPv6 range: its name differs
 * by system (`tailscale0`, `utun4`, `eth1` for Windows' client under WSL), and
 * its IPv4 range, 100.64.0.0/10, is shared with carrier NAT.
 */
export const tailnetAddresses = (interfaces: Address[]): string[] => {
  const names = new Set(
    interfaces.filter((i) => i.address.startsWith("fd7a:115c:a1e0:")).map((i) => i.name),
  );
  return interfaces
    .filter((i) => i.family === "IPv4" && names.has(i.name))
    .map((i) => i.address);
};

/** how often to look for a tailnet that was not up yet */
const LOOK_MS = 10_000;

/**
 * Serve on loopback and the tailnet, and nowhere else: the API has no login,
 * and it runs agents on this machine. A port already taken on loopback throws,
 * which is how a second daemon finds out. The tailnet can come up after the
 * daemon or change its address, so it is looked for again; a listener whose
 * address went away is left, and works again when the address returns.
 */
export const serveLocally = (
  port: number,
  handler: Deno.ServeHandler,
  interfaces: () => Address[] = Deno.networkInterfaces,
  lookMs = LOOK_MS,
) => {
  const serve = (hostname: string) =>
    Deno.serve({ port, hostname, onListen: () => {}, automaticCompression: true }, handler);
  const servers = new Map([["127.0.0.1", serve("127.0.0.1")]]);
  const failed = new Set<string>();
  const look = () => {
    let found: string[] = [];
    try {
      found = tailnetAddresses(interfaces());
    } catch (e) {
      console.error("could not list network interfaces:", e);
    }
    for (const address of found) {
      if (servers.has(address)) continue;
      try {
        servers.set(address, serve(address));
        console.log(`also listening on the tailnet: http://${address}:${port}`);
      } catch (e) {
        // said once; an address still being set up binds on a later look
        if (!failed.has(address)) console.error(`cannot listen on ${address}:${port}:`, e);
        failed.add(address);
      }
    }
  };
  look();
  const timer = setInterval(look, lookMs);
  return {
    addresses: () => [...servers.keys()],
    close: async () => {
      clearInterval(timer);
      await Promise.all([...servers.values()].map((s) => s.shutdown()));
    },
  };
};
