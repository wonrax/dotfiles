# Stalwart v1. nixpkgs' services.stalwart module only speaks the TOML config of
# 0.15, so the unit is defined here until nixpkgs PR #552103 lands.
#
# v1 keeps its settings in the data store. The only file it reads is a
# config.json naming that store; everything else is the `plan` below, which
# stalwart-provision.service applies before the server starts. Objects under
# `reconcile` match the plan exactly, so listeners, certificates and tracers
# added in the web UI are removed on the next deploy. Anything the plan doesn't
# mention is left as it is on the server.
#
# The data was moved from 0.15 with ./stalwart-migrate.nix.
{
  config,
  lib,
  user,
  pkgs,
  unstablePkgs,
  ...
}:
let
  primaryDomain = config.networking.domain;
  stalwartDomain = "mail.${primaryDomain}";
  certDir = config.security.acme.certs.${stalwartDomain}.directory;
  secretFile = config.services.onepassword-secrets.secretPaths.stalwartAdminPw;

  # 26.11 ships 1.2, which is older than what the migration tool writes for.
  package = unstablePkgs.stalwart_1;
  cli = unstablePkgs.stalwart-cli;

  # Created by the migration once the v1 database is complete. Without it v1
  # would start on an empty database and reject mail for every account.
  migratedMarker = "/var/lib/stalwart-mail/v1-migrated";

  recoveryPort = 18082;

  postgres = database: {
    "@type" = "PostgreSql";
    host = "localhost";
    port = 5432;
    inherit database;
    authUsername = "stalwart-mail";
    authSecret = {
      "@type" = "File";
      filePath = secretFile;
    };
  };

  configFile = pkgs.writeText "stalwart-config.json" (builtins.toJSON (postgres "stalwart"));

  # Accounts live in our own tables in the `stalwart-mail` database, where they
  # may have bare names. v1 only knows accounts by address, so derive it the way
  # stalwart-migrate does: an account keeps the same mailbox only if both agree.
  sql = rec {
    addressOf =
      a:
      "CASE WHEN ${a}.name LIKE '%@%' THEN ${a}.name ELSE COALESCE("
      + "(SELECT p.address FROM emails p WHERE p.name = ${a}.name AND p.type != 'list' AND split_part(p.address, '@', 1) = ${a}.name ORDER BY p.type DESC, p.address ASC LIMIT 1), "
      + "${a}.name || '@${primaryDomain}') END";
    matches =
      a:
      "${a}.active = true AND (${a}.name = $1 OR ${addressOf a} = $1 OR ${a}.name IN "
      + "(SELECT m.name FROM emails m WHERE m.address = $1 AND m.type != 'list'))";
    account = "SELECT ${addressOf "a"} AS name, a.secret, a.description, a.type FROM accounts a WHERE ${matches "a"}";
    memberOf = "SELECT ${addressOf "g"} FROM group_members gm JOIN accounts a ON a.name = gm.name JOIN accounts g ON g.name = gm.member_of WHERE ${matches "a"}";
    aliases = "SELECT e.address FROM emails e JOIN accounts a ON a.name = e.name WHERE e.type != 'list' AND e.address != ${addressOf "a"} AND ${matches "a"}";
  };

  set = values: lib.genAttrs values (_: true);

  tlsListener = {
    useTls = true;
    implicitTls = true;
    tlsIgnoreClientOrder = true;
  };

  reconcile = object: matchOn: value: {
    "@type" = "reconcile";
    inherit object matchOn value;
  };
  update = object: value: {
    "@type" = "update";
    inherit object value;
  };

  # Referenced objects must come before the ones that use them (as "#name").
  plan = [
    (reconcile "Certificate" [ "certificate" ] {
      mail = {
        certificate = {
          "@type" = "File";
          filePath = "${certDir}/fullchain.pem";
        };
        privateKey = {
          "@type" = "File";
          filePath = "${certDir}/key.pem";
        };
      };
    })
    (reconcile "NetworkListener" [ "name" ] (
      lib.mapAttrs (name: listener: { inherit name; } // listener) {
        smtp = {
          protocol = "smtp";
          bind = set [ "[::]:25" ];
          useTls = true; # STARTTLS
          implicitTls = false;
          tlsIgnoreClientOrder = true;
        };
        submissions = tlsListener // {
          protocol = "smtp";
          bind = set [ "[::]:465" ];
        };
        imaps = tlsListener // {
          protocol = "imap";
          bind = set [ "[::]:993" ];
        };
        # jmap, web interface; caddy sits in front and speaks the PROXY protocol
        https = tlsListener // {
          protocol = "http";
          bind = set [ "[::]:8081" ];
          overrideProxyTrustedNetworks = set [
            "127.0.0.0/8"
            "::1"
          ];
        };
        sieve = tlsListener // {
          protocol = "manageSieve";
          bind = set [ "[::]:4190" ];
        };
      }
    ))
    (reconcile "Directory" [ "description" ] {
      accounts = {
        "@type" = "Sql";
        description = "accounts";
        store = postgres "stalwart-mail";
        columnEmail = "name";
        columnSecret = "secret";
        columnDescription = "description";
        columnClass = "type";
        queryLogin = sql.account;
        queryRecipient = sql.account;
        queryMemberOf = sql.memberOf;
        queryEmailAliases = sql.aliases;
      };
    })
    (update "Authentication" { directoryId = "#accounts"; })
    (update "SystemSettings" {
      defaultHostname = stalwartDomain;
      defaultCertificateId = "#mail";
    })
    (update "Imap" {
      maxConcurrentConnections = 32;
      rateLimit = {
        count = 20000;
        period = 60 * 1000;
      };
    })
    # Matches the entry v1 creates by itself, which downloads from GitHub on
    # startup.
    {
      "@type" = "upsert";
      object = "Application";
      matchOn = [ "description" ];
      value.webui = {
        description = "Stalwart Web Interface";
        resourceUrl = "file://${package.webui}/webui.zip";
      };
    }
    (update "Calendar" { defaultDisplayName = "Personal Calendar"; })
    (update "AddressBook" { defaultDisplayName = "Personal Contacts"; })
    (reconcile "Tracer" [ "@type" ] {
      stdout = {
        # Do not use the built-in journal tracer, as it shows much less auxiliary
        # information for the same loglevel
        "@type" = "Stdout";
        level = "info";
        ansi = false; # no colour markers to journald
        enable = true;
      };
    })
  ];

  planFile = pkgs.writeText "stalwart-plan.ndjson" (
    lib.concatMapStringsSep "\n" builtins.toJSON plan
  );

  # The admin login works without any account in the directory, like 0.15's
  # fallback-admin did.
  serve = pkgs.writeShellScript "stalwart-serve" ''
    STALWART_RECOVERY_ADMIN="admin:$(< ${secretFile})"
    export STALWART_RECOVERY_ADMIN
    exec ${lib.getExe package} --config=${configFile}
  '';

  # Recovery mode serves only the management API, on localhost and with no mail
  # ports open, so the listeners are right from the first normal start.
  provision = pkgs.writeShellApplication {
    name = "stalwart-provision";
    runtimeInputs = [
      cli
      pkgs.curl
    ];
    text = ''
      export STALWART_RECOVERY_MODE=1
      export STALWART_RECOVERY_MODE_BIND=127.0.0.1
      export STALWART_RECOVERY_MODE_PORT=${toString recoveryPort}
      ${serve} &
      server=$!
      trap 'kill -INT "$server" 2>/dev/null; wait "$server" || true' EXIT

      export HOME=/tmp # the cli wants to write a cache
      export STALWART_URL=http://127.0.0.1:${toString recoveryPort}
      STALWART_PASSWORD="$(< ${secretFile})"
      export STALWART_USER=admin STALWART_PASSWORD

      # It downloads the web interface before it opens the port.
      until curl --silent --output /dev/null --max-time 5 "$STALWART_URL"; do
        kill -0 "$server"
        sleep 1
      done
      stalwart-cli apply --file ${planFile}
    '';
  };

  hardening = {
    User = "stalwart-mail";
    Group = "stalwart-mail";
    CacheDirectory = "stalwart-mail";
    StateDirectory = "stalwart-mail";
    DeviceAllow = [ "" ];
    LockPersonality = true;
    MemoryDenyWriteExecute = true;
    NoNewPrivileges = true;
    PrivateDevices = true;
    PrivateTmp = true;
    ProcSubset = "pid";
    ProtectClock = true;
    ProtectControlGroups = true;
    ProtectHome = true;
    ProtectHostname = true;
    ProtectKernelLogs = true;
    ProtectKernelModules = true;
    ProtectKernelTunables = true;
    ProtectProc = "invisible";
    ProtectSystem = "strict";
    RestrictAddressFamilies = [
      "AF_INET"
      "AF_INET6"
      "AF_UNIX"
    ];
    RestrictNamespaces = true;
    RestrictRealtime = true;
    RestrictSUIDSGID = true;
    SystemCallArchitectures = "native";
    SystemCallFilter = [
      "@system-service"
      "~@privileged"
    ];
    UMask = "0077";
  };
in
{
  services.onepassword-secrets.secrets = {
    stalwartAdminPw = {
      reference = "op://host-yorgos/stalwart/admin-pw";
      owner = "stalwart-mail";
      services = [ "stalwart" ];
    };
  };

  security.acme = {
    acceptTerms = true;
    defaults.email = user.email;
    certs.${stalwartDomain} = {
      group = "stalwart-mail";
      # If Caddy is on port 80, use webroot
      webroot = "/var/lib/acme/acme-challenge";
      reloadServices = [
        "stalwart"
        "caddy"
      ];
    };
  };

  users.groups.stalwart-mail = { };
  users.users.stalwart-mail = {
    isSystemUser = true;
    group = "stalwart-mail";
  };
  users.users.caddy.extraGroups = [ "stalwart-mail" ];

  networking.firewall.allowedTCPPorts = [
    25 # smtp
    465 # submission tls
    # 587 # submission starttls
    993 # imap tls
    # 143 # imap starttls
    4190 # manage sieve
  ];

  environment.systemPackages = [ cli ];

  systemd.services.stalwart-provision = {
    description = "Apply the Stalwart settings";
    # Not listed in the secret's `services`: opnix would restart this next to a
    # running server when the secret changes.
    after = [
      "network-online.target"
      "opnix-secrets.service"
      "postgresql.target"
    ];
    wants = [
      "network-online.target"
      "opnix-secrets.service"
    ];
    unitConfig.ConditionPathExists = migratedMarker;
    serviceConfig = hardening // {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = lib.getExe provision;
      TimeoutStartSec = "3min";
    };
  };

  systemd.services.stalwart = {
    description = "Stalwart Server";
    wantedBy = [ "multi-user.target" ];
    # Not `requires`: if the plan fails to apply, mail should still run on the
    # settings that are already in the database.
    wants = [
      "network-online.target"
      "stalwart-provision.service"
    ];
    after = [
      "network-online.target"
      "postgresql.target"
      "stalwart-provision.service"
    ];
    # Provisioning must not run next to a live server, so stop both together.
    restartTriggers = [ (lib.getExe provision) ];
    unitConfig.ConditionPathExists = migratedMarker;
    environment.STALWART_PUBLIC_URL = "https://${stalwartDomain}";
    serviceConfig = hardening // {
      Type = "notify";
      ExecStart = serve;
      LimitNOFILE = 65536;
      KillMode = "process";
      KillSignal = "SIGINT";
      Restart = "on-failure";
      RestartSec = 5;
      SyslogIdentifier = "stalwart-mail";
      AmbientCapabilities = [ "CAP_NET_BIND_SERVICE" ];
      CapabilityBoundingSet = [ "CAP_NET_BIND_SERVICE" ];
    };
  };
}
