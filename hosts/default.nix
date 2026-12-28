# Every machine. The work laptop adds its own modules to `wsl`, see lib.mkWsl in flake.nix.
{ mkHost }:
{
  nixosConfigurations = {
    # Desktop
    peggy = mkHost {
      system = "x86_64-linux";
      modules = [ ./peggy ];
    };
    # Raspberry Pi 4 at home: media, and the musubi hub
    pumpkin = mkHost {
      system = "aarch64-linux";
      modules = [
        ./pumpkin
        ./pumpkin/hardware-configuration.nix
      ];
    };
    # Hetzner server: wrx.sh, mail and the web apps
    yorgos = mkHost {
      system = "x86_64-linux";
      modules = [ ./yorgos ];
    };
  };

  darwinConfigurations = {
    chauffeur = mkHost {
      system = "aarch64-darwin";
      modules = [ ./chauffeur.nix ];
    };
    wonraxs-macbook-air = mkHost {
      system = "aarch64-darwin";
      modules = [ ./wonraxs-macbook-air.nix ];
    };
    wonraxs-work-macbook = mkHost {
      system = "aarch64-darwin";
      user = {
        username = "haiha";
        email = "hai.ha@eastagile.com";
      };
      modules = [ ./wonraxs-work-macbook.nix ];
    };
  };

  # SD card image for pumpkin. It leaves out hardware-configuration.nix, whose file systems conflict
  # with the image's. pi-secrets.nix is ignored by git, so this only evaluates as `path:.`, which also
  # copies other ignored files into the store. That's acceptable for something this rare.
  pumpkinImage =
    (mkHost {
      system = "aarch64-linux";
      modules = [
        (
          { modulesPath, ... }:
          {
            imports = [ (modulesPath + "/installer/sd-card/sd-image-aarch64.nix") ];
            sdImage.compressImage = false;
          }
        )
        ./pumpkin
        ../pi-secrets.nix
      ];
    }).config.system.build.sdImage;
}
