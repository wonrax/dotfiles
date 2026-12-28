{
  inputs,
  pkgs,
  user,
  ...
}:
{
  imports = [
    # better hardware support for the Raspberry Pi 4 than generic aarch64
    inputs.nixos-hardware.nixosModules.raspberry-pi-4

    ../../profiles/server.nix
    ../../features/musubi/hub.nix

    ./article-extractor.nix
    ./plex.nix
    ./qbittorrent.nix
    ./qui.nix
    ./rex.nix
    ./vector.nix
    ./wifi.nix
  ];

  networking.hostName = "pumpkin";
  dotfiles.tailnet.ip = "100.92.183.69";
  dotfiles.server.swapSize = 4 * 1024;

  fileSystems."/home/${user.username}/hdd01" = {
    device = "/dev/disk/by-uuid/ffbfae01-03f6-4d45-a29a-63ab1e25f76a";
    fsType = "ext4";
    options = [
      "nofail"
      "x-systemd.mount-timeout=30"
    ];
  };
  fileSystems."/home/${user.username}/hdd02" = {
    device = "/dev/disk/by-uuid/951fb1dc-6f5d-4af6-a6ec-042addb70405";
    fsType = "ext4";
    options = [
      "nofail"
      # shorter timeout because this drive uses external USB enclosure with its
      # own power source, should be always available when the system is on
      "x-systemd.mount-timeout=10"
    ];
  };

  # nixos-hardware's raspberry-pi-4 module defaults boot.kernelPackages to a
  # vendor kernel it compiles in-tree (nixos-hardware c8f766fd, 2026-01-18),
  # which no binary cache serves — so every rebuild recompiles the kernel from
  # scratch (~24h under QEMU on peggy). This headless box needs nothing the
  # vendor kernel provides (no GPU/camera/hw-transcode; the usb-storage quirks,
  # brcmfmac recovery and bcm2835_wdt watchdog below all work on mainline), so
  # pin the mainline aarch64 kernel, which Hydra builds and caches. The module
  # sets kernelPackages with mkDefault, so this plain assignment overrides it.
  boot.kernelPackages = pkgs.linuxPackages;

  boot.kernelParams = [
    # disable UAS for the two drives above. this causes minor performance
    # degradation but at least they hopefully won't randomly disconnect anymore
    # this also fixes services starting up before the drives are mounted, thus
    # causing missing files / directories (e.g. Plex library, qBittorrent)
    # https://github.com/raspberrypi/linux/issues/3070#issuecomment-786726238
    "usb-storage.quirks=0080:a001:u,152d:0562:u"
  ];

  # Reboot on a full kernel hang. bcm2835_wdt caps at ~16 s, so 14 s is the
  # usable ceiling; wifi-watchdog (wifi.nix) covers the softer "alive but wifi
  # wedged" case the hardware watchdog cannot detect.
  systemd.settings.Manager.RuntimeWatchdogSec = "14s";

  system.stateVersion = "25.05";
  home-manager.users.${user.username}.home.stateVersion = "25.05";
}
