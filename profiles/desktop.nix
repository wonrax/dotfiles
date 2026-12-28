# A personal machine with a screen: GUI apps, keyring, input method. The compositor modules (niri, dms,
# gnome) do nothing until their enable option is set, which the host does.
{
  user,
  pkgs,
  unstablePkgs,
  ...
}:
{
  imports = [
    ./personal.nix
    ../features/dms/nixos.nix
    ../features/gnome/nixos.nix
    ../features/keyboard/nixos.nix
    ../features/niri/nixos.nix
    ../features/onepassword/nixos.nix
    ../features/tailscale-systray/nixos.nix
  ];

  environment.systemPackages = [ pkgs.xclip ];

  users.users.${user.username} = {
    extraGroups = [
      "networkmanager"
      "i2c"
    ];

    packages = with pkgs; [
      google-chrome
      datagrip

      # NOTE: These packages are NixOS specific because on macOS I'd like
      # for these programs to be able to update itself, which is only
      # possible if you install them the "normal" way.
      # - entertainment
      spotify
      plex-desktop
      # - communication
      discord
      telegram-desktop

      # Vendored from nixpkgs PR #537215 until it lands; see the header of
      # pkgs/claude-desktop.nix for the quirks (keyring, FHS, no Cowork).
      (pkgs.callPackage ../pkgs/claude-desktop.nix { })

      # From unstable so the app and codex stay fresh. Electron only auto-detects
      # a keyring backend on GNOME/KDE, so under niri it silently falls back to
      # the plaintext store unless the backend is forced.
      (unstablePkgs.chatgpt.overrideAttrs (old: {
        postFixup = old.postFixup + ''
          wrapProgram "$out/bin/chatgpt" \
            --add-flags "--password-store=gnome-libsecret"
        '';
      }))

      alsa-utils # alsamixer

      ddcutil # brightness control

      nautilus # file manager

      librepods # airpods support

      unstablePkgs.ticktick
    ];
  };

  # Chromium/electron apps (claude-desktop in particular) persist login tokens
  # through libsecret, which needs an actual keyring daemon behind it — without
  # one they fall back to a plaintext store and Claude refuses to save sign-in.
  # PAM unlocks the keyring with the login password at SDDM login. 1Password is
  # unaffected: it brings its own vault and our ssh IdentityAgent is pinned to
  # its socket.
  services.gnome.gnome-keyring.enable = true;
  security.pam.services.sddm.enableGnomeKeyring = true;

  programs.steam.enable = true;

  i18n.inputMethod = {
    enable = true;
    type = "fcitx5";
    fcitx5 = {
      addons = with pkgs; [ kdePackages.fcitx5-unikey ];
      waylandFrontend = true;
    };
  };

  fonts.fontconfig.enable = true;

  home-manager.users.${user.username}.programs.ghostty.enable = true;
}
