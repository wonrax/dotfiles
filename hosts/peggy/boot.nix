# GRUB, for dual boot with Windows, and the boot splash.
{ inputs, ... }:
{
  imports = [
    inputs.minegrub-theme.nixosModules.default
    inputs.minegrub-world-sel-theme.nixosModules.default
  ];

  boot.loader.efi.canTouchEfiVariables = true;
  boot.loader.grub = {
    enable = true;
    configurationLimit = 16;
    device = "nodev";
    efiSupport = true;
    useOSProber = true;
    default = "saved";
    timeoutStyle = "hidden";
    gfxmodeEfi = "2560x1440";
    # Only one of these two can be enabled
    minegrub-theme = {
      enable = false;
      splash = "Fully reproducible btw!";
      background = "background_options/1.8  - [Classic Minecraft].png";
    };
    minegrub-world-sel = {
      enable = true;
      customIcons = [ ];
    };
  };

  boot.plymouth.enable = true;
  # Enable "Silent boot"
  boot.consoleLogLevel = 3;
  boot.kernelParams = [
    "quiet"
    "splash"
    "boot.shell_on_fail"
    "udev.log_priority=3"
    "rd.systemd.show_status=auto"
  ];

  # Early KMS for nvidia so Plymouth renders on the nvidia DRM device from the
  # first frame. Without this, the boot splash only ever reaches the EFI/simpledrm
  # framebuffer (which the monitor doesn't scan out before nvidia loads), so the
  # boot splash is invisible while the shutdown splash works (nvidia already up).
  boot.initrd.kernelModules = [
    "nvidia"
    "nvidia_modeset"
    "nvidia_uvm"
    "nvidia_drm"
  ];

  # Fixes time drift on dual-boot systems.
  time.hardwareClockInLocalTime = true;
}
