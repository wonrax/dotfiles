{ config, ... }:
{
  hardware.graphics.enable = true;
  # The driver for both Xorg and Wayland
  services.xserver.videoDrivers = [ "nvidia" ];

  hardware.nvidia = {
    # Saves all of the GPU's memory to /tmp on suspend. Without it the GPU loses it across S3 and the
    # display fails to come back on resume (Xid 13 and a failed modeset), which takes a hard reboot. It
    # once caused flickering when the refresh rate went from 60 to 75 Hz; if that returns, look at the
    # VRR and refresh rate settings.
    powerManagement.enable = true;

    # The proprietary kernel module
    open = false;

    package = config.boot.kernelPackages.nvidiaPackages.stable;
  };
}
