# The headless servers, pumpkin and yorgos.
{
  config,
  inputs,
  lib,
  pkgs,
  user,
  ...
}:
let
  cfg = config.dotfiles.server;
in
{
  imports = [
    ../features/container-apps/nixos.nix
    ../features/opnix/nixos.nix
    ../features/podman/nixos.nix
    ../features/tailnet/nixos.nix
    ../features/vector/nixos.nix
  ];

  options.dotfiles.server.swapSize = lib.mkOption {
    type = lib.types.ints.positive;
    default = 2 * 1024;
    description = "Size of /swapfile in MiB.";
  };

  config = {
    nix = {
      settings = {
        experimental-features = [
          "nix-command"
          "flakes"
        ];
        # Needed for remote builds and deployment
        trusted-users = [ "@wheel" ];
      };
      # Hard-links identical files in the store
      optimise.automatic = true;
      # Makes `nix run nixpkgs#...` use the revision that's already here
      registry.nixpkgs.flake = inputs.nixpkgs;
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

    # Journal grew to 4 GB on yorgos; Vector already ships logs off-box.
    services.journald.settings.Journal.SystemMaxUse = "500M";

    environment.systemPackages = map lib.lowPrio (
      with pkgs;
      [
        curl
        git
        neovim
        tmux
      ]
    );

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
      openssh.authorizedKeys.keys = [ user.ssh-pub-key ];
      extraGroups = [
        "wheel"
        "podman"
      ];
      shell = pkgs.nushell;
    };

    home-manager.users.${user.username} = {
      imports = [ ../features/nushell/home.nix ];
      nix.gc = {
        automatic = true;
        dates = "weekly";
        options = "--delete-older-than 30d";
      };
    };
  };
}
