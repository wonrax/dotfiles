# wrx.sh. The website repository deploys it: its workflow pulls the images, then restarts
# podman-compose-wrx-sh-root.target.
let
  envFile = "/etc/wrx-sh/.env";
in
{
  systemd.tmpfiles.rules = [
    "d /etc/wrx-sh/www/wrx.sh 0775 root root -"
    "d /etc/wrx-sh/www/files.wrx.sh 0775 root root -"
  ];

  dotfiles.containerApps.wrx-sh = {
    image = "ghcr.io/wonrax/wrx-sh-api:latest";
    autoUpdate = false;
    network = "wrx-sh_default";
    postgres.enable = true;

    containers = {
      schema-migrator = {
        kind = "migration";
        image = "ghcr.io/wonrax/wrx-sh-migrator:latest";
        environmentFiles = [ envFile ];
      };

      wrx-sh-api = {
        port = {
          host = 3000;
          container = 3000;
        };
        workdir = "/";
        environmentFiles = [ envFile ];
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
