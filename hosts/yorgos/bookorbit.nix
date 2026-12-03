{
  lib,
  config,
  user,
  ...
}:
# BookOrbit — self-hosted ebook library with Kobo/KOReader/OPDS sync
# (bookorbit.app, ghcr.io/bookorbit/bookorbit). Upstream ships a compose file
# with a bundled pgvector container; we point it at the host PostgreSQL 18
# instead (postgres.nix already loads pgvector) and mirror the compose file's
# hardening flags. Fronted by Caddy at books.wrx.sh.
let
  envFilePath = config.services.onepassword-secrets.secretPaths.bookorbit;
  root = "/var/lib/bookorbit";
  port = 3030;
in
{
  # The opnix item must contain:
  #   POSTGRES_PASSWORD=<same password as the bookorbit role, see below>
  #   JWT_SECRET=<openssl rand -hex 32>
  #   SETUP_BOOTSTRAP_TOKEN=<openssl rand -hex 16; asked for once on the
  #                          first-run admin setup page>
  # Optional: EMAIL_ENCRYPTION_KEY, AI_ENCRYPTION_KEY, BOOK_REQUEST_ENCRYPTION_KEY.
  services.onepassword-secrets.secrets.bookorbit = {
    reference = "op://host-yorgos/bookorbit/envfile";
    owner = user.username;
    services = [ "podman-bookorbit" ];
  };

  # NixOS creates the role without a password; set it once by hand to match
  # POSTGRES_PASSWORD (nix can't without leaking it into the store):
  #   sudo -u postgres psql -c "ALTER ROLE bookorbit PASSWORD '<pass>'"
  services.postgresql = {
    ensureDatabases = [ "bookorbit" ];
    ensureUsers = [
      {
        name = "bookorbit";
        ensureDBOwnership = true;
      }
    ];
  };

  # BookOrbit needs these extensions. `vector` is not a trusted extension, so
  # the app role can't create it; do it as the superuser once the DB exists.
  systemd.services.bookorbit-db-init = {
    after = [
      "postgresql.service"
      "postgresql-setup.service"
    ];
    requires = [ "postgresql.service" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      User = "postgres";
    };
    script = ''
      ${lib.getExe' config.services.postgresql.package "psql"} -v ON_ERROR_STOP=1 -d bookorbit <<'SQL'
      CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
      CREATE EXTENSION IF NOT EXISTS pg_trgm;
      CREATE EXTENSION IF NOT EXISTS unaccent;
      CREATE EXTENSION IF NOT EXISTS vector;
      SQL
    '';
  };

  # Owned by the main user so books can be dropped in over scp/rsync. The
  # container starts as root, fixes /data ownership and drops to PUID:PGID.
  systemd.tmpfiles.rules = [
    "d ${root} 0755 ${user.username} ${user.username} -"
    "d ${root}/books 0755 ${user.username} ${user.username} -"
    "d ${root}/data 0755 ${user.username} ${user.username} -"
  ];

  virtualisation.oci-containers.containers.bookorbit = {
    image = "ghcr.io/bookorbit/bookorbit:latest";
    ports = [ "127.0.0.1:${toString port}:3000" ];
    environment = {
      NODE_ENV = "production";
      PORT = "3000";
      APP_URL = "https://books.wrx.sh";
      TZ = config.time.timeZone;
      # wonrax's uid/gid on yorgos; both are auto-allocated (not set in nix).
      PUID = "1000";
      PGID = "993";
      POSTGRES_HOST = "host.containers.internal";
      POSTGRES_PORT = "5432";
      POSTGRES_USER = "bookorbit";
      POSTGRES_DB = "bookorbit";
      LIBRARY_BROWSE_ROOT = "/books";
      NODE_MAX_OLD_SPACE_SIZE = "auto";
    };
    environmentFiles = [ envFilePath ];
    volumes = [
      "${root}/books:/books"
      "${root}/data:/data"
    ];
    log-driver = "journald";
    extraOptions = [
      "--add-host=host.containers.internal:host-gateway"
      "--init"
      "--read-only"
      "--tmpfs=/tmp"
      "--cap-drop=ALL"
      "--cap-add=CHOWN,DAC_OVERRIDE,FOWNER,SETGID,SETUID"
      "--security-opt=no-new-privileges"
      "--memory=1g"
    ];
    labels."io.containers.autoupdate" = "registry";
  };

  systemd.services."podman-bookorbit" = {
    serviceConfig.Restart = lib.mkOverride 90 "always";
    after = [ "bookorbit-db-init.service" ];
    requires = [ "bookorbit-db-init.service" ];
  };
}
