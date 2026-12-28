{
  lib,
  pkgs,
  user,
  ...
}:
{
  users.users.${user.username}.packages = [ pkgs.tailscale-systray ];

  systemd.user.services.tailscale-systray = {
    wantedBy = [ "graphical-session.target" ];
    after = [ "graphical-session.target" ];
    path = with pkgs; [
      tailscale
      xdg-utils
      xclip
    ];
    serviceConfig = {
      ExecStart = lib.getExe pkgs.tailscale-systray;
      Restart = "on-failure";
      RestartSec = "3";
    };
  };
}
