{ user, ... }:
{
  imports = [
    ../../profiles/desktop.nix
    ./audio.nix
    ./boot.nix
    ./hardware-configuration.nix
    ./login.nix
    ./nvidia.nix
  ];

  networking.hostName = "peggy";
  networking.networkmanager.enable = true;

  programs.niri.enable = true;
  dotfiles.dank-material-shell.enable = true;

  # For controlling external monitor brightness
  hardware.i2c.enable = true;
  services.printing.enable = true;

  i18n.defaultLocale = "en_US.UTF-8";

  i18n.extraLocaleSettings = {
    LC_ADDRESS = "en_GB.UTF-8";
    LC_IDENTIFICATION = "en_GB.UTF-8";
    LC_MEASUREMENT = "en_GB.UTF-8";
    LC_MONETARY = "en_US.UTF-8";
    LC_NAME = "vi_VN";
    LC_NUMERIC = "en_GB.UTF-8";
    LC_PAPER = "en_GB.UTF-8";
    LC_TELEPHONE = "vi_VN";
    LC_TIME = "en_GB.UTF-8";
  };

  # zellij (run inside ghostty) ignores SIGTERM, so on reboot/shutdown its app
  # scope sits for the full 90s stop timeout before systemd SIGKILLs it, which
  # blocks user@1000 from stopping and stalls shutdown ~90s. Cap the user-unit
  # stop timeout so a stuck session app is killed quickly instead.
  systemd.user.settings.Manager.DefaultTimeoutStopSec = "10s";

  swapDevices = [
    {
      device = "/swapfile";
      size = 16 * 1024; # 16GB
    }
  ];

  # To build the aarch64 system and SD card image of pumpkin
  boot.binfmt.emulatedSystems = [ "aarch64-linux" ];

  # The release this machine was installed with. Don't change it: it decides the locations and formats
  # of existing data.
  system.stateVersion = "24.11";
  home-manager.users.${user.username}.home.stateVersion = "24.11";
}
