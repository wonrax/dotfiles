# Tailscale runs on the Windows side, so this distro has no tailscaled of its
# own to identify callers through (what the login server on pumpkin relies on).
# Instead the Rex server joins the tailnet itself as an embedded tsnet node,
# which needs no TUN device or routes and so doesn't fight the Windows client.
#
# First start is interactive: the login URL shows up in `journalctl -u rex`.
# The node identity then lives in /var/lib/rex/tsnet/opswat-wsl.
{
  inputs,
  pkgs,
  user,
  ...
}:
{
  imports = [ inputs.rex.nixosModules.default ];

  services.rex = {
    enable = true;
    user = user.username;
    group = "users";
    tailscale = {
      enable = true;
      hostname = "opswat-wsl";
    };
  };

  # The Windows Rex app on this laptop connects here instead of the tailnet.
  # With mirrored networking Windows and WSL share one IP, so Windows
  # Tailscale never gets a direct path to the tsnet node and every call
  # relays through DERP (~56ms a call, against ~1ms here). Windows ssh.exe
  # was tried too and stalls ~32ms a call in its own I/O.
  #
  # Rex could listen on this port itself, but it can't tell who calls over
  # plain TCP, and it keeps no focus history for anonymous callers, which the
  # previous-tab toggle in .config/rex/init.lua needs. Through this proxy they
  # reach the Unix socket as the user it belongs to.
  #
  # Callers get full access. Every process running as the Windows user can
  # already run `wsl -u root`, so this adds nothing for them. What it does open
  # up: other Windows accounts and low-privilege services, and other Linux
  # users here, none of which are meant to get in. Web pages are refused by
  # Rex's WebSocket origin check, including DNS rebinding. Loopback keeps it
  # off the LAN even with mirrored networking.
  systemd.sockets.rex-loopback = {
    wantedBy = [ "sockets.target" ];
    listenStreams = [ "127.0.0.1:39271" ];
  };
  systemd.services.rex-loopback = {
    description = "Loopback access to the Rex server";
    after = [ "rex.service" ];
    serviceConfig = {
      ExecStart = "${pkgs.systemd}/lib/systemd/systemd-socket-proxyd /run/rex/server.sock";
      User = user.username;
      Group = "users";
    };
  };
}
