# Refreshes the network part of the prompt every 30 minutes.
{
  lib,
  pkgs,
  user,
  ...
}:
let
  fetcher = pkgs.callPackage ./prompt-info-fetcher.nix { };
in
{
  systemd.user.services.fetch-starship-prompt-info = {
    description = "Fetch starship prompt info";
    path = [ pkgs.nushell ];
    serviceConfig = {
      Type = "oneshot";
      ExecStart = lib.getExe fetcher;
      Environment = [ "HOME=/home/${user.username}" ];
    };
    wantedBy = [ "default.target" ];
  };

  systemd.user.timers.fetch-starship-prompt-info = {
    description = "Fetch starship prompt info every 30 minutes";
    timerConfig = {
      OnBootSec = "1m";
      OnUnitActiveSec = "30m";
      Unit = "fetch-starship-prompt-info.service";
    };
    wantedBy = [ "timers.target" ];
  };
}
