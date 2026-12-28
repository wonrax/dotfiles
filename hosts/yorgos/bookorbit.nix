# BookOrbit, an ebook library with Kobo, KOReader and OPDS sync, at https://books.wrx.sh. Upstream's
# compose file brings its own pgvector container; this uses the host's PostgreSQL instead and copies
# the file's hardening flags.
{
  config,
  lib,
  user,
  ...
}:
let
  root = "/var/lib/bookorbit";
  psql = lib.getExe' config.services.postgresql.package "psql";
in
{
  dotfiles.containerApps.bookorbit = {
    image = "ghcr.io/bookorbit/bookorbit:latest";
    # POSTGRES_PASSWORD=<of the bookorbit role>
    # JWT_SECRET=<openssl rand -hex 32>
    # SETUP_BOOTSTRAP_TOKEN=<openssl rand -hex 16; the first-run setup page asks for it once>
    # Optional: EMAIL_ENCRYPTION_KEY, AI_ENCRYPTION_KEY, BOOK_REQUEST_ENCRYPTION_KEY
    secret = "op://host-yorgos/bookorbit/envfile";
    postgres = {
      enable = true;
      database = "bookorbit";
    };

    containers.bookorbit = {
      port = {
        host = 3030;
        container = 3000;
      };
      environment = {
        NODE_ENV = "production";
        PORT = "3000";
        APP_URL = "https://books.wrx.sh";
        TZ = config.time.timeZone;
        # wonrax's uid and gid on yorgos. Both are allocated by NixOS rather than set in this repo.
        PUID = "1000";
        PGID = "993";
        POSTGRES_HOST = "host.containers.internal";
        POSTGRES_PORT = "5432";
        POSTGRES_USER = "bookorbit";
        POSTGRES_DB = "bookorbit";
        LIBRARY_BROWSE_ROOT = "/books";
        NODE_MAX_OLD_SPACE_SIZE = "auto";
      };
      volumes = [
        "${root}/books:/books"
        "${root}/data:/data"
      ];
      extraOptions = [
        "--init"
        "--read-only"
        "--tmpfs=/tmp"
        "--cap-drop=ALL"
        "--cap-add=CHOWN,DAC_OVERRIDE,FOWNER,SETGID,SETUID"
        "--security-opt=no-new-privileges"
        "--memory=1g"
      ];
    };
  };

  # Owned by the main user so books can be dropped in over scp/rsync. The
  # container starts as root, fixes /data ownership and drops to PUID:PGID.
  systemd.tmpfiles.rules = [
    "d ${root} 0755 ${user.username} ${user.username} -"
    "d ${root}/books 0755 ${user.username} ${user.username} -"
    "d ${root}/data 0755 ${user.username} ${user.username} -"
  ];

  # `vector` isn't a trusted extension, so the app's role can't create it.
  systemd.services.bookorbit-db-init = {
    after = [ "postgresql.target" ];
    requires = [ "postgresql.target" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      User = "postgres";
    };
    script = ''
      ${psql} -v ON_ERROR_STOP=1 -d bookorbit <<'SQL'
      CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
      CREATE EXTENSION IF NOT EXISTS pg_trgm;
      CREATE EXTENSION IF NOT EXISTS unaccent;
      CREATE EXTENSION IF NOT EXISTS vector;
      SQL
    '';
  };
  systemd.services.podman-bookorbit = {
    after = [ "bookorbit-db-init.service" ];
    requires = [ "bookorbit-db-init.service" ];
  };
}
