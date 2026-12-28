{
  description = "wonrax's nix* configuration";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
    nixpkgs-unstable.url = "github:NixOS/nixpkgs/nixos-unstable";

    # Pinned to neovim 0.11.6 — 0.12 has breaking changes the plugin ecosystem
    # hasn't caught up with yet.
    nixpkgs-neovim.url = "github:NixOS/nixpkgs/832efc09b4caf6b4569fbf9dc01bec3082a00611";

    home-manager = {
      url = "github:nix-community/home-manager/release-26.11";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    darwin = {
      url = "github:nix-darwin/nix-darwin/nix-darwin-26.11";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    xremap-flake = {
      url = "github:xremap/nix-flake";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    minegrub-theme = {
      url = "github:Lxtharia/minegrub-theme";
      inputs.nixpkgs.follows = "nixpkgs-unstable";
    };
    minegrub-world-sel-theme = {
      url = "github:Lxtharia/minegrub-world-sel-theme";
      inputs.nixpkgs.follows = "nixpkgs-unstable";
    };

    opnix = {
      url = "github:brizzbuzz/opnix";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    deploy-rs = {
      url = "github:serokell/deploy-rs";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    disko = {
      url = "github:nix-community/disko";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    dms = {
      url = "github:duxlabs-dev/dux-shell/stable";
      inputs.nixpkgs.follows = "nixpkgs-unstable";
    };

    dms-plugin-registry = {
      url = "github:duxlabs-dev/dux-plugin-registry";
      inputs.nixpkgs.follows = "nixpkgs-unstable";
    };

    qylock = {
      url = "github:Darkkal44/qylock";
      inputs.nixpkgs.follows = "nixpkgs-unstable";
    };

    niri = {
      url = "github:sodiboo/niri-flake";
      inputs.nixpkgs.follows = "nixpkgs-unstable";
      inputs.nixpkgs-stable.follows = "nixpkgs";
    };

    # Standalone daemon that focuses the source window when a notification is
    # clicked (DMS/quickshell never tells niri to focus the app). Not a flake;
    # packaged in features/niri/nixos.nix.
    niri-notify-focus = {
      url = "github:Oaklight/niri-notify-focus/v0.2.4";
      flake = false;
    };

    nixos-hardware = {
      url = "github:NixOS/nixos-hardware/master";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    nixos-wsl = {
      url = "github:nix-community/NixOS-WSL/release-26.11";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    # Intentionally not following our nixpkgs: hermes seals its Python venv
    # with uv2nix against its own pinned nixpkgs.
    # Pinned to a release tag so `nix flake update` can't bump it — upstream
    # moves fast and config/module drift needs review on every upgrade
    # (hosts/yorgos/hermes/default.nix documents what we depend on).
    hermes-agent.url = "github:NousResearch/hermes-agent/v1.0.4";

    # Autolith pins nixpkgs to match its SBCL and Lisp dependencies.
    autolith.url = "github:lambda-symbolics/autolith";

    rex = {
      url = "https://pkgs.superlogical.com/rex/nix/snapshot.tar.gz";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    diffui = {
      url = "github:wonrax/diffui";
      inputs.nixpkgs.follows = "nixpkgs-unstable";
    };
  };

  outputs =
    { self, nixpkgs, ... }@inputs:
    let
      inherit (import ./lib { inherit inputs; }) mkHost;
      deploy = import ./lib/deploy.nix { inherit inputs; };
      hosts = import ./hosts { inherit mkHost; };

      systems = [
        "x86_64-linux"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      linuxPkgs = nixpkgs.legacyPackages.x86_64-linux;
    in
    {
      inherit (hosts) darwinConfigurations;
      nixosConfigurations = hosts.nixosConfigurations // {
        # Only the base, for checking it. Not named after the host, so that `nh os switch` in here
        # can't replace the full system with it.
        wsl = self.lib.mkWsl [ ];
      };

      # The work laptop is built from its own repository, ~/work/opswat-wsl, which adds its modules to
      # hosts/wsl through this.
      lib.mkWsl =
        modules:
        mkHost {
          system = "x86_64-linux";
          modules = [ ./hosts/wsl ] ++ modules;
        };

      packages.x86_64-linux = {
        # Built with qemu, which needs boot.binfmt.emulatedSystems = [ "aarch64-linux" ] on the machine
        # that builds it. pkgsCross would rebuild all the dependencies from source.
        pumpkin-image = hosts.pumpkinImage;

        # One-off, see hosts/yorgos/stalwart-migrate.nix.
        stalwart-to-v1 =
          inputs.nixpkgs-unstable.legacyPackages.x86_64-linux.callPackage ./hosts/yorgos/stalwart-migrate.nix
            {
              secretFile =
                self.nixosConfigurations.yorgos.config.services.onepassword-secrets.secretPaths.stalwartAdminPw;
            };
      };

      checks.x86_64-linux = {
        container-apps = linuxPkgs.callPackage ./features/container-apps/vm-test.nix {
          inherit (inputs) opnix;
        };
      };

      deploy.nodes = deploy.mkNodes {
        from = systems;
        hosts = {
          pumpkin.nixos = self.nixosConfigurations.pumpkin;
          yorgos = {
            nixos = self.nixosConfigurations.yorgos;
            sshUser = "root";
          };
        };
      };
      apps = forAllSystems (pkgs: {
        deploy-pumpkin = deploy.mkApp pkgs "pumpkin";
        deploy-yorgos = deploy.mkApp pkgs "yorgos";
      });
      formatter = forAllSystems (pkgs: pkgs.nixfmt-tree);
    };
}
