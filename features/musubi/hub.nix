# jj-musubi hub: relays jj op logs between my machines' daemons so unpushed
# work (and forge-less prototype repos) follow me around. Lives here because
# pumpkin is the box that's always on.
#
# The hub itself only listens on a unix socket. Other machines reach it by
# ssh'ing in as me and running `musubi hub connect`, through a restricted
# hub_key that `musubi create/join --hub pumpkin` appends to
# ~/.ssh/authorized_keys on first contact. That's why musubi has to be on the
# system PATH for non-interactive ssh, not only in a service.
#
# Equivalent of `musubi hub install --at-boot`, declared instead of written
# into /etc by the tool. It runs as me because `hub connect` finds the hub
# through ~/.local/state/musubi/hub.path, which the hub writes on start.
#
# The hub dir is a sync relay, not a backup: it can be rebuilt from surviving
# repo copies, but hives with no forge remote only live on the machines.
{
  pkgs,
  lib,
  user,
  ...
}:
let
  home = "/home/${user.username}";
  # 0.47 defaults to ~/musubi-hub; upstream is moving the default here. Never
  # move it once hives exist.
  hubDir = "${home}/.local/share/musubi/hub";
  # Not `--dir`: a hub started with it doesn't register as this user's default
  # (~/.local/state/musubi/hub.path), and `musubi hub connect`, the only thing
  # other machines' keys may run, finds the hub through that file alone. So
  # pin the dir the other documented way: `musubi hub` serves the working
  # directory when it already holds a hub, i.e. a hub.toml. Seed one on a
  # fresh box, or it would fall back to ~/musubi-hub.
  seedHubDir = pkgs.writeShellScript "musubi-hub-seed" ''
    install -d -m 755 ${hubDir}
    [ -e ${hubDir}/hub.toml ] || printf 'advertise = "pumpkin"\n' >${hubDir}/hub.toml
  '';
in
{
  environment.systemPackages = [ pkgs.jj-musubi ];

  systemd.services.musubi-hub = {
    description = "jj-musubi hub";
    wantedBy = [ "multi-user.target" ];
    after = [ "local-fs.target" ];
    serviceConfig = {
      User = user.username;
      ExecStartPre = seedHubDir;
      # "-": the dir may not exist yet when ExecStartPre (which creates it)
      # runs; it does by the time ExecStart does.
      WorkingDirectory = "-${hubDir}";
      ExecStart = "${lib.getExe pkgs.jj-musubi} hub --advertise pumpkin";
      Restart = "on-failure";
      RestartSec = "5s";
    };
  };
}
