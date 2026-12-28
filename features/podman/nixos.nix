# Podman on the servers: hourly image updates and a weekly cleanup.
{
  config,
  lib,
  utils,
  ...
}:
let
  cfg = config.virtualisation.podman;
  declaredImages = lib.unique (
    lib.mapAttrsToList (_: container: container.image) config.virtualisation.oci-containers.containers
  );
in
{
  virtualisation.oci-containers.backend = "podman";

  virtualisation.podman = {
    enable = true;
    autoPrune.enable = true;
    dockerCompat = true;
  };

  # autoPrune only removes dangling images, and unused tagged ones piled up (5.5 GB on yorgos). Its
  # --all flag would also delete the images of oneshot containers, which look unused between runs, so
  # they'd have to be pulled again before anything that depends on them could start.
  systemd.services.podman-prune.serviceConfig.ExecStartPost = utils.escapeSystemdExecArgs (
    [
      (lib.getExe cfg.package)
      "image"
      "prune"
      "--force"
      "--all"
    ]
    ++ lib.concatMap (image: [
      "--filter"
      "reference!=${image}"
    ]) declaredImages
  );

  systemd.services.podman-auto-update = {
    enable = true;
    wantedBy = [ "multi-user.target" ];
  };
  systemd.timers.podman-auto-update = {
    description = "Periodic Podman container auto-update";
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "hourly";
      Persistent = true;
    };
  };

  # Containers look each other up by name through the host
  networking.firewall.interfaces.${
    if config.networking.nftables.enable then "podman*" else "podman+"
  }.allowedUDPPorts =
    [ 53 ];
}
