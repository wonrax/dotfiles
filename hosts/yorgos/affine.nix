# AFFiNE, notes and whiteboards, at https://a.wrx.sh.
let
  stateDir = "/var/lib/affine";
  server = {
    environment = {
      REDIS_SERVER_HOST = "affine-redis";
      AFFINE_INDEXER_ENABLED = "false";
      AFFINE_SERVER_EXTERNAL_URL = "https://a.wrx.sh";
    };
    volumes = [
      "${stateDir}/storage:/root/.affine/storage"
      "${stateDir}/config:/root/.affine/config"
    ];
  };
in
{
  systemd.tmpfiles.rules = [
    "d ${stateDir}/storage 0755 root root -"
    "d ${stateDir}/config 0755 root root -"
  ];

  dotfiles.containerApps.affine = {
    image = "ghcr.io/toeverything/affine:stable";
    secret = "op://host-yorgos/affine/envfile"; # DATABASE_URL
    network = "affine";
    postgres.enable = true;

    containers = {
      affine = server // {
        port = {
          host = 3010;
          container = 3010;
        };
      };

      affine-migration = server // {
        kind = "migration";
        cmd = [
          "sh"
          "-c"
          "node ./scripts/self-host-predeploy.js"
        ];
      };

      affine-redis = {
        kind = "backing";
        image = "docker.io/redis:latest";
        extraOptions = [
          "--health-cmd=redis-cli --raw incr ping"
          "--health-interval=10s"
          "--health-timeout=5s"
          "--health-retries=5"
        ];
      };
    };
  };
}
