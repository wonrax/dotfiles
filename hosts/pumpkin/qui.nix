# qui, a web UI for qBittorrent, at http://pumpkin:7476 on the tailnet only.
{
  config,
  pkgs,
  user,
  ...
}:
let
  port = 7476;
  stateDir = "/var/lib/qui";
  secretEnv = "${stateDir}/secret.env";
  home = "/home/${user.username}";
in
{
  systemd.tmpfiles.rules = [ "d ${stateDir}/data 0755 root root -" ];

  # The secret signs sessions and encrypts the qBittorrent passwords that qui stores. With a new one,
  # those passwords have to be entered again in the UI.
  systemd.services.qui-secret = {
    description = "Session secret for qui";
    path = [ pkgs.openssl ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      UMask = "0077";
    };
    script = ''
      [ -s ${secretEnv} ] && exit 0
      mkdir -p ${stateDir}
      echo "QUI__SESSION_SECRET=$(openssl rand -hex 32)" > ${secretEnv}.new
      mv ${secretEnv}.new ${secretEnv}
    '';
  };

  virtualisation.oci-containers.containers.qui = {
    image = "ghcr.io/autobrr/qui:latest";
    environment = {
      QUI__DATA_DIR = "/qui/data";
      QUI__HOST = "0.0.0.0";
      QUI__PORT = toString port;
    };
    environmentFiles = [ secretEnv ];
    ports = [ "${config.dotfiles.tailnet.ip}:${toString port}:${toString port}" ];
    volumes = [
      "${stateDir}/data:/qui/data"
      # "Several qui features require access to the same filesystem paths
      # that qBittorrent uses"
      # https://getqui.com/docs/getting-started/docker#local-filesystem-access
      "${home}/hdd01:${home}/hdd01"
      "${home}/hdd02:${home}/hdd02"
    ];
    labels."io.containers.autoupdate" = "registry";
  };

  dotfiles.tailnet.boundServices = [ "podman-qui" ];
  systemd.services.podman-qui = {
    after = [ "qui-secret.service" ];
    requires = [ "qui-secret.service" ];
  };
}
