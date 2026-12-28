# Terminal emulator, multiplexers, and shell history and navigation.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  inherit (config.lib.dotfiles) link;
in
{
  # The config is shared, but the package is only installed on the NixOS desktop. On macOS ghostty is
  # installed outside of Nix.
  programs.ghostty.enable = lib.mkDefault false;
  xdg.configFile."ghostty/config".text = ''
    command = ${pkgs.nushell}/bin/nu

    # ghostty isn't in the terminfo database yet
    term = xterm-256color

    theme = light:Rose Pine Dawn,dark:Nightfox

    window-padding-x = 8
    window-padding-y = 4,8
    confirm-close-surface = false

    font-family = "Cascadia Code NF"
    font-feature = -calt
    font-thicken = true
    font-thicken-strength = 0
    adjust-box-thickness = 50%
    adjust-cell-height = 2
    macos-option-as-alt = true

    cursor-invert-fg-bg = false

    config-file = ?config.local

    custom-shader = ./cursor_blaze_no_trail.glsl
  '';

  xdg.configFile."ghostty/cursor_blaze_no_trail.glsl" =
    link ".config/ghostty/cursor_blaze_no_trail.glsl";

  programs.zellij.enable = true;
  xdg.configFile.zellij = link ".config/zellij";

  home.file.".tmux.conf" = link ".config/tmux/tmux.conf";
  home.file.".config/tmux/plugins/tpm" = {
    source = pkgs.fetchFromGitHub {
      owner = "tmux-plugins";
      repo = "tpm";
      rev = "v3.1.0";
      sha256 = "sha256-CeI9Wq6tHqV68woE11lIY4cLoNY8XWyXyMHTDmFKJKI=";
    };
  };

  programs.atuin = {
    enable = true;
    enableNushellIntegration = true;
  };
  programs.zoxide = {
    enable = true;
    enableNushellIntegration = true;
  };
}
