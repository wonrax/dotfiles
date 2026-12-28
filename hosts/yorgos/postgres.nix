{ pkgs, ... }:
let
  port = 5432;
in
{
  services.postgresql = {
    enable = true;
    package = pkgs.postgresql_18;
    extensions = ps: [ ps.pgvector ];

    # Listening everywhere is fine: the firewall and the rules below decide who gets in. Binding to
    # the Podman bridges instead would fail whenever Postgres starts before they exist.
    enableTCPIP = true;
    settings = { inherit port; };

    # Replaces the module's rules. Passwords never cross the internet in the clear: loopback and the
    # Podman bridges stay on this machine, and Tailscale encrypts the rest.
    authentication = pkgs.lib.mkOverride 10 ''
      # TYPE  DATABASE  USER  ADDRESS              METHOD
      local   all       all                        peer
      host    all       all   127.0.0.1/32         scram-sha-256
      host    all       all   ::1/128              scram-sha-256
      # Podman: the default network and the ones created beside it
      host    all       all   10.88.0.0/15         scram-sha-256
      # Tailscale, for database clients on my other machines
      host    all       all   100.64.0.0/10        scram-sha-256
      host    all       all   fd7a:115c:a1e0::/48  scram-sha-256
    '';
  };

  networking.firewall.interfaces = {
    "podman+".allowedTCPPorts = [ port ];
    tailscale0.allowedTCPPorts = [ port ];
  };
}
