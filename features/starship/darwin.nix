# The daemon behind the prompt's session tracking and media info, and the network refresh that
# nixos.nix does with a timer.
{
  lib,
  pkgs,
  user,
  ...
}:
let
  logPath = "/tmp/starship-prompt.log";
  daemon = import ./daemon.nix { inherit pkgs; };
  fetcher = pkgs.callPackage ./prompt-info-fetcher.nix { };

  common = {
    RunAtLoad = true;
    StandardOutPath = logPath;
    StandardErrorPath = logPath;
  };
in
{
  dotfiles.rotateLogs.${logPath} = 1000;

  launchd.user.agents.starship-daemon.serviceConfig = common // {
    ProgramArguments = [ "${daemon}/bin/starship-daemon" ];
    KeepAlive = true;
    EnvironmentVariables.NSUnbufferedIO = "YES"; # write logs right away
  };

  launchd.user.agents.fetch-starship-prompt-info.serviceConfig = common // {
    ProgramArguments = [ (lib.getExe fetcher) ];
    StartInterval = 30 * 60;
    EnvironmentVariables = {
      HOME = "/Users/${user.username}"; # for gh's config
      PATH = "/etc/profiles/per-user/${user.username}/bin:/run/current-system/sw/bin:/nix/var/nix/profiles/default/bin:/usr/bin:/bin";
      NSUnbufferedIO = "YES";
    };
  };
}
