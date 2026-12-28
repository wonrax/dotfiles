# wrx.sh. The website repository deploys it: its workflow pulls the images, then restarts
# podman-compose-wrx-sh-root.target.
{
  systemd.tmpfiles.rules = [
    "d /etc/wrx-sh/www/wrx.sh 0775 root root -"
    "d /etc/wrx-sh/www/files.wrx.sh 0775 root root -"
  ];

  dotfiles.containerApps.wrx-sh = {
    image = "ghcr.io/wonrax/wrx-sh-api:latest";
    autoUpdate = false;
    # Also has what db-backup.nix and wrx-sh-jobs.nix need
    secret = "op://host-yorgos/wrx-sh/envfile";
    network = "wrx-sh_default";
    postgres.enable = true;

    containers = {
      schema-migrator = {
        kind = "migration";
        image = "ghcr.io/wonrax/wrx-sh-migrator:latest";
      };

      wrx-sh-api = {
        port = {
          host = 3000;
          container = 3000;
        };
        workdir = "/";
        environment = {
          HOME = "/"; # hf-hub needs one
          # The Discord bot's sandboxes, set up in discord-sandbox.nix
          DISCORD_SANDBOX_SOCKET = "/run/wrx-sandbox/podman.sock";
        };
        volumes = [ "/run/wrx-sandbox:/run/wrx-sandbox" ];
        extraOptions = [
          "--memory=2gb"
          "--memory-reservation=500m"
        ];
      };

      # Copies the static site to where Caddy serves it from
      wrx-sh-www = {
        kind = "job";
        image = "ghcr.io/wonrax/wrx-sh-www:latest";
        volumes = [ "/etc/wrx-sh/www/wrx.sh:/.mount" ];
      };
    };
  };
}
