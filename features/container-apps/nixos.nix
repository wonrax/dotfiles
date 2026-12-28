# Web apps that run as Podman containers behind Caddy.
#
#   dotfiles.containerApps.shop = {
#     image = "ghcr.io/me/shop:latest";
#     secret = "op://my-vault/shop/envfile";
#     postgres.enable = true;
#     containers = {
#       shop-migrate = {
#         kind = "migration";
#         cmd = [ "migrate" ];
#       };
#       shop-web.port = {
#         host = 3000;
#         container = 3000;
#       };
#     };
#   };
#
# Each container is a unit called podman-<container>. All the units of an app are restarted with
#   systemctl restart podman-compose-<app>-root.target
{
  config,
  lib,
  ...
}:
let
  inherit (lib) mkOption types;

  apps = config.dotfiles.containerApps;

  containerType = types.submodule {
    # Anything else is an option of virtualisation.oci-containers.containers.<name>.
    freeformType = types.attrsOf types.anything;

    options = {
      kind = mkOption {
        type = types.enum [
          "service"
          "backing"
          "migration"
          "job"
        ];
        default = "service";
        description = ''
          - service: keeps running, and is updated when its image is.
          - backing: a service that the app itself needs, such as Redis. It starts before the
            migrations.
          - migration: runs to completion before every start of the app's services. That includes the
            restart after an image update, so new code never meets an old schema. The services don't
            start if it fails.
          - job: runs to completion once, at boot and when the app is restarted.
        '';
      };

      port = mkOption {
        type = types.nullOr (
          types.submodule {
            options = {
              host = mkOption {
                type = types.port;
                description = "Port on this machine, on loopback only.";
              };
              container = mkOption {
                type = types.port;
                description = "Port that the container listens on.";
              };
            };
          }
        );
        default = null;
      };
    };
  };

  appType = types.submodule {
    options = {
      image = mkOption {
        type = types.str;
        description = "Image of the containers that don't set their own.";
      };
      autoUpdate = mkOption {
        type = types.bool;
        default = true;
        description = "Whether to follow the image's tag, checked by podman-auto-update.";
      };
      secret = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "op://my-vault/shop/envfile";
        description = "1Password reference to an environment file for the services and migrations.";
      };
      network = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = "Podman network to create for the app, on which containers reach each other by name.";
      };
      postgres = {
        enable = lib.mkEnableOption "waiting for this machine's PostgreSQL, at host.containers.internal";
        database = mkOption {
          type = types.nullOr types.str;
          default = null;
          description = ''
            Database to create, and the role that owns it. The role has no password. Set the one from
            the app's secret by hand, since Nix would put it in the world-readable store:
            `sudo -u postgres psql -c "ALTER ROLE <name> PASSWORD '<password>'"`
          '';
        };
      };
      containers = mkOption {
        type = types.attrsOf containerType;
        description = "The app's containers, by their full name.";
      };
    };
  };

  secretName = lib.toCamelCase;
  rootTarget = app: "podman-compose-${app}-root";
  networkUnit = network: "podman-network-${network}";

  namesOf = kind: app: lib.attrNames (lib.filterAttrs (_: c: c.kind == kind) app.containers);

  isLongRunning =
    container:
    lib.elem container.kind [
      "service"
      "backing"
    ];

  getsSecret =
    container:
    lib.elem container.kind [
      "service"
      "migration"
    ];

  mkContainer =
    appName: app: _: container:
    lib.mkMerge [
      {
        image = lib.mkDefault app.image;
        log-driver = lib.mkDefault "journald";
        networks = lib.optional (app.network != null) app.network;
        ports = lib.optional (
          container.port != null
        ) "127.0.0.1:${toString container.port.host}:${toString container.port.container}";
        environmentFiles = lib.optional (
          app.secret != null && getsSecret container
        ) config.services.onepassword-secrets.secretPaths.${secretName appName};
        dependsOn =
          lib.optionals (container.kind != "backing") (namesOf "backing" app)
          ++ lib.optionals (container.kind == "service") (namesOf "migration" app);
        labels = lib.mkIf app.autoUpdate { "io.containers.autoupdate" = "registry"; };
      }
      (removeAttrs container [
        "kind"
        "port"
      ])
    ];

  mkUnit =
    appName: app: name: container:
    let
      needs =
        lib.optional (app.network != null) "${networkUnit app.network}.service"
        ++ lib.optional (app.postgres.enable && container.kind != "backing") "postgresql.target";
    in
    lib.nameValuePair "podman-${name}" {
      after = needs;
      requires = needs;
      partOf = [ "${rootTarget appName}.target" ];
      wantedBy = [ "${rootTarget appName}.target" ];
      serviceConfig =
        if isLongRunning container then
          { Restart = lib.mkForce "always"; }
        else
          {
            Type = lib.mkForce "oneshot";
            Restart = lib.mkForce "no";
            # A unit that remains active isn't started again by the ones that require it, which is
            # what makes a migration run every time.
            RemainAfterExit = container.kind == "job";
          };
    };

  mkNetwork =
    network:
    lib.nameValuePair (networkUnit network) {
      description = "Podman network ${network}";
      path = [ config.virtualisation.podman.package ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
      };
      script = "podman network create --ignore ${lib.escapeShellArg network}";
    };

  # Merges one attribute set per app into one
  forApps = f: lib.mkMerge (lib.mapAttrsToList f apps);
in
{
  options.dotfiles.containerApps = mkOption {
    type = types.attrsOf appType;
    default = { };
    description = "Web apps that run as Podman containers.";
  };

  config = {
    # Podman's port forwarding bypasses the NixOS firewall, so a port published without an address is
    # open to everyone. Where that's intended it has to be spelled out as 0.0.0.0.
    assertions = lib.mapAttrsToList (name: container: {
      assertion = lib.all (lib.hasInfix ".") container.ports;
      message = "Container ${name}: write ports as address:host:container, since they bypass the firewall.";
    }) config.virtualisation.oci-containers.containers;

    virtualisation.oci-containers.containers = forApps (
      appName: app: lib.mapAttrs (mkContainer appName app) app.containers
    );

    systemd.services = forApps (
      appName: app:
      lib.mapAttrs' (mkUnit appName app) app.containers
      // lib.listToAttrs (lib.optional (app.network != null) (mkNetwork app.network))
    );

    systemd.targets = lib.mapAttrs' (
      appName: _:
      lib.nameValuePair (rootTarget appName) {
        description = "Containers of ${appName}";
        wantedBy = [ "multi-user.target" ];
      }
    ) apps;

    services.onepassword-secrets.secrets = forApps (
      appName: app:
      lib.optionalAttrs (app.secret != null) {
        ${secretName appName} = {
          reference = app.secret;
          # Only the services: restarting one runs the migrations too
          services = lib.mapAttrs' (
            name: container: lib.nameValuePair "podman-${name}" { restart = container.kind == "service"; }
          ) (lib.filterAttrs (_: getsSecret) app.containers);
        };
      }
    );

    services.postgresql = forApps (
      _: app:
      lib.optionalAttrs (app.postgres.database != null) {
        ensureDatabases = [ app.postgres.database ];
        ensureUsers = [
          {
            name = app.postgres.database;
            ensureDBOwnership = true;
          }
        ];
      }
    );
  };
}
