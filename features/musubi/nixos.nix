# The jj-musubi daemon, the declared form of `musubi daemon install`. It's what pushes operations to the
# hub on pumpkin (hub.nix), so it has to be up after a reboot, not only once some musubi command
# happens to start it. Needs ssh to reach the hub, and git for the fetches it runs for the hive.
{ lib, pkgs, ... }:
{
  systemd.user.services.musubi = {
    description = "jj-musubi daemon";
    path = with pkgs; [
      openssh
      git
    ];
    serviceConfig = {
      ExecStart = "${lib.getExe pkgs.jj-musubi} daemon";
      Restart = "on-failure";
      RestartSec = "5s";
    };
    wantedBy = [ "default.target" ];
  };
}
