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
    ../features/container-apps/nixos.nix
    ../features/tailnet/nixos.nix
    ../features/vector/nixos.nix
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
  };

  config = {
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

    # Hard-links identical files in the store
    nix.optimise.automatic = true;

    boot.loader.grub.configurationLimit = 8;

    time.timeZone = "Asia/Ho_Chi_Minh";

    swapDevices = [
      {
        device = "/swapfile";
        size = cfg.swapSize;
      }
    ];

    # Compressed swap in memory. It comes before the swap file, which is so slow that a service paged
    # out to pumpkin's eMMC once took over 10 seconds to answer. Swapping to memory is cheap, so do it
    # early (the default of 60 assumes a disk) and one page at a time.
    zramSwap = {
      enable = true;
      algorithm = "zstd";
      memoryPercent = 50;
    };
    boot.kernel.sysctl = {
      "vm.swappiness" = 150;
      "vm.page-cluster" = 0;
    };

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
