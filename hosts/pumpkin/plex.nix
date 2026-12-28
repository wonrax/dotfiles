{
  user,
  ...
}:
{
  systemd.tmpfiles.rules = [
    "d /var/lib/plex/config 0755 root root -"
  ];

  virtualisation.oci-containers.containers = {
    plex = {
      image = "docker.io/linuxserver/plex:latest";
      autoStart = true;
      environment = {
        PUID = "0"; # to let Plex manage library files (as root)
        PGID = "0";
      };
      # Open to the local network, for TVs and phones
      ports = [
        "0.0.0.0:9000:32400"
        # "0.0.0.0:1900:1900/udp" # This port is often already in use by other services
        "0.0.0.0:5353:5353/udp"
        "0.0.0.0:8324:8324"
        "0.0.0.0:32410:32410/udp"
        "0.0.0.0:32412:32412/udp"
        "0.0.0.0:32413:32413/udp"
        "0.0.0.0:32414:32414/udp"
        "0.0.0.0:32469:32469"
      ];
      volumes = [
        "/var/lib/plex/config:/config"
        "/home/${user.username}/hdd01:/media"
        "/home/${user.username}/hdd02:/media2"
      ];
      labels = {
        "io.containers.autoupdate" = "registry";
      };
    };
  };
}
