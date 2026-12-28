{
  config,
  lib,
  user,
  pkgs,
  inputs,
  utils,
  ...
}:

let
  inherit (lib)
    mkOption
    types
    ;
  cfg = config.server;
  declaredImages = lib.unique (
    lib.mapAttrsToList (_: container: container.image) config.virtualisation.oci-containers.containers
  );
in
{
  imports = [
    inputs.home-manager.nixosModules.home-manager
    ../features/tailnet/nixos.nix
  ];

  options.server = {
    swapSize = mkOption {
      type = types.ints.unsigned;
      default = 2 * 1024;
      example = "2048";
      description = ''
        Size of the swap file in MiB. This is used to create a swap file
        at /swapfile. If set to 0, no swap file will be created.
      '';
    };

    opnix.enable = mkOption {
      type = types.bool;
      default = false;
      description = ''
        Enable the 1Password Secrets integration via opnix. This allows you to
        use 1Password Secrets in your NixOS configuration.
      '';
    };

    vector = {
      enable = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Enable the Vector log and metrics collector service.
        '';
      };
      environmentFiles = mkOption {
        type = types.listOf types.path;
        default = [ ];
        description = ''
          List of environment files to load for the Vector service. This can be
          used to provide secrets or configuration options via environment
          variables.
        '';
      };
    };
  };

  config = {
    assertions = [
      {
        assertion = !cfg.vector.enable || cfg.vector.environmentFiles != [ ];
        message = lib.concatStrings [
          "Set services.vector.environmentFiles when services.vector.enable = true. "
          "A license key is required."
        ];
      }
    ];

    nix.settings = {
      experimental-features = [
        "nix-command"
        "flakes"
      ];

      # Needed for remote build and deployment
      trusted-users = [
        "@wheel" # Trust all users in the wheel group, aka sudoers
      ];
    };

    boot.loader.grub.configurationLimit = 8;

    time.timeZone = "Asia/Ho_Chi_Minh";

    swapDevices = [
      {
        device = "/swapfile";
        size = cfg.swapSize;
      }
    ];

    environment.systemPackages =
      with pkgs;
      map lib.lowPrio [
        curl
        git
        neovim
        tmux
      ];

    services.onepassword-secrets = {
      enable = cfg.opnix.enable;
      tokenFile = "/etc/opnix-token";
      systemdIntegration = {
        enable = true;
        changeDetection = {
          enable = true; # Only update when content actually changes
          hashFile = "/var/lib/opnix/secret-hashes";
        };
      };
    };

    services.tailscale = {
      enable = true;
      authKeyFile = "/etc/tailscale/authkey";
      extraSetFlags = [
        "--ssh"
        "--advertise-exit-node"
      ];
    };

    # Allow tailscale to figure out direct connections on hard networks
    # https://tailscale.com/kb/1082/firewall-ports#my-devices-are-using-a-relay-what-can-i-do-to-help-them-connect-peer-to-peer
    networking.firewall.allowedUDPPorts = [ 41641 ];

    # Keys only. Tailscale SSH (above) doesn't go through sshd.
    services.openssh = {
      enable = true;
      settings = {
        PasswordAuthentication = false;
        KbdInteractiveAuthentication = false;
      };
    };

    security.sudo.extraRules = [
      {
        users = [ user.username ];
        commands = [
          {
            command = "ALL";
            options = [ "NOPASSWD" ];
          }
        ];
      }
    ];

    users.groups.${user.username} = { };
    users.users.${user.username} = {
      isNormalUser = true;
      group = user.username;
      openssh.authorizedKeys.keys = [
        user.ssh-pub-key
      ];
      extraGroups = [
        "wheel"
        "docker"
        "podman"
      ];
      shell = pkgs.nushell;
    };

    # By count, not age: 30 days of frequent deploys was 36 generations on
    # yorgos, holding 8 GB.
    programs.nh = {
      enable = true;
      clean = {
        enable = true;
        dates = "weekly";
        extraArgs = "--keep 10";
      };
    };

    virtualisation.podman = {
      autoPrune.enable = true;
      dockerCompat = true;
    };

    # autoPrune only removes dangling images, and unused tagged ones piled up
    # (5.5 GB on yorgos). Its --all flag would also delete the images of oneshot
    # containers, which look unused between runs, so the next boot would have to
    # pull them again before anything depending on them could start.
    systemd.services.podman-prune = lib.mkIf config.virtualisation.podman.enable {
      serviceConfig.ExecStartPost = utils.escapeSystemdExecArgs (
        [
          (lib.getExe config.virtualisation.podman.package)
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
    };

    # Journal grew to 4 GB on yorgos; Vector already ships logs off-box.
    services.journald.settings.Journal.SystemMaxUse = "500M";

    systemd.services.podman-auto-update = {
      enable = config.virtualisation.podman.enable;
      wantedBy = [ "multi-user.target" ];
    };

    systemd.timers.podman-auto-update = {
      enable = config.virtualisation.podman.enable;
      description = "Periodic Podman container auto-update";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = "hourly";
        Persistent = true;
      };
    };

    systemd.services.vector = {
      enable = cfg.vector.enable;
      description = "Vector event and log aggregator";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ];
      requires = [ "network-online.target" ];
      serviceConfig =
        let
          vectorSettings = {
            sources = {
              journald.type = "journald";
              vector_metrics.type = "internal_metrics";
              host_metrics = {
                type = "host_metrics";
                collectors = [
                  "cpu"
                  "disk"
                  "filesystem"
                  "load"
                  "host"
                  "memory"
                  "network"
                  "tcp"
                ];
              };
            };

            transforms = {
              journald_parsed = {
                type = "remap";
                inputs = [ "journald" ];
                source = ''
                  structured, err =
                    parse_syslog(.message) ??
                    parse_common_log(.message) ??
                    parse_key_value(.message)
                  if err != null {
                    . = merge(., structured)
                  }
                '';
              };
              journald_sampled = {
                type = "sample";
                inputs = [ "journald_parsed" ];
                exclude = {
                  type = "vrl";
                  source = ''._SYSTEMD_UNIT != "vector.service"'';
                };
                # technically group_by is noop since we only include
                # vector.service but this is future-proofing in case we want to
                # include more units later
                group_by = "{{ _SYSTEMD_UNIT }}";
                ratio = 0.1; # 1% sample
              };
            };

            sinks = {
              newrelic_metrics = {
                type = "new_relic";
                inputs = [
                  "vector_metrics"
                  "host_metrics"
                ];
                account_id = "4240358";
                api = "metrics";
                license_key = "$NRIA_LICENSE_KEY";
                region = "eu";
              };
              newrelic_logs = {
                type = "new_relic";
                inputs = [ "journald_sampled" ];
                account_id = "4240358";
                api = "logs";
                license_key = "$NRIA_LICENSE_KEY";
                region = "eu";
              };
            };
          };
          format = pkgs.formats.toml { };
          conf = format.generate "vector.toml" vectorSettings;
        in
        {
          ExecStart = "${lib.getExe pkgs.vector} --config ${conf}  --graceful-shutdown-limit-secs 30";
          DynamicUser = true;
          Restart = "always";
          StateDirectory = "vector";
          ExecReload = "${pkgs.coreutils}/bin/kill -HUP $MAINPID";
          AmbientCapabilities = "CAP_NET_BIND_SERVICE";
          # This group is required for accessing journald.
          SupplementaryGroups = "systemd-journal";
          EnvironmentFile = cfg.vector.environmentFiles;
        };
      unitConfig = {
        StartLimitIntervalSec = 10;
        StartLimitBurst = 5;
      };
    };

    home-manager.useUserPackages = true;
    home-manager.extraSpecialArgs = {
      inherit user;
    };
    home-manager.users.${user.username} = {
      imports = [
        ../home/nushell.nix
      ];
      nix.gc = {
        automatic = true;
        dates = "weekly";
        options = "--delete-older-than 30d";
      };
    };
  };
}
