# The jj-musubi daemon, see nixos.nix.
{
  lib,
  pkgs,
  user,
  ...
}:
let
  logPath = "/tmp/musubi.log";
in
{
  dotfiles.rotateLogs.${logPath} = 5000;

  launchd.user.agents.musubi.serviceConfig = {
    ProgramArguments = [
      (lib.getExe pkgs.jj-musubi)
      "daemon"
    ];
    KeepAlive = true;
    RunAtLoad = true;
    ThrottleInterval = 10;
    StandardOutPath = logPath;
    StandardErrorPath = logPath;
    EnvironmentVariables = {
      HOME = "/Users/${user.username}";
      PATH = "/etc/profiles/per-user/${user.username}/bin:/run/current-system/sw/bin:/nix/var/nix/profiles/default/bin:/usr/bin:/bin";
    };
  };
}
