{ pkgs, ... }:
{
  imports = [ ../../features/voice-mic/nixos.nix ];

  security.rtkit.enable = true;
  services.pipewire = {
    enable = true;
    alsa.enable = true;
    alsa.support32Bit = true;
    pulse.enable = true;
  };

  hardware.bluetooth = {
    enable = true;
    settings.General.ControllerMode = "bredr";
  };

  # Disable alsamixer's auto-mute mode so that it does not mute the speakers
  # when headphones are plugged in. Cards can be reordered on startup, so we
  # disable auto-mute on cards 0-2 unconditionally.
  systemd.services.disable-alsamixer-auto-mute = {
    wantedBy = [ "multi-user.target" ];
    path = [ pkgs.alsa-utils ];
    script = ''
      for card in 0 1 2; do
        amixer -c "$card" sset "Auto-Mute Mode" Disabled || true
      done
    '';
  };
}
