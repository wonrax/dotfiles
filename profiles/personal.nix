# Every personal NixOS machine, with or without a screen: Nix itself, the user account, CLI tools,
# Tailscale and Home Manager. What needs a display or real hardware goes in desktop.nix.
{ pkgs, user, ... }:
{
  imports = [
    ../features/musubi/nixos.nix
    ../features/nix-ld/nixos.nix
    ../features/starship/nixos.nix
  ];

  home-manager.users.${user.username}.imports = [ ./home.nix ];

  services.tailscale.enable = true;
  # https://github.com/tailscale/tailscale/issues/4432#issuecomment-1112819111
  networking.firewall.checkReversePath = "loose";

  nix.settings = {
    experimental-features = [
      "nix-command"
      "flakes"
    ];
    trusted-users = [ user.username ];
  };
  nix.optimise.automatic = true;

  time.timeZone = "Asia/Ho_Chi_Minh";

  environment.systemPackages = with pkgs; [
    vim
    git
    curl
    wget
    unzip
    tmux
  ];

  virtualisation.docker.enable = true;

  users.users.${user.username} = {
    isNormalUser = true;
    description = user.fullname;
    extraGroups = [
      "wheel"
      "docker"
    ];
    packages = [ pkgs.lazydocker ];
  };

  # NixOS does not follow the XDG Base Directory Specification by default.
  # Tracking issue: https://github.com/NixOS/nixpkgs/issues/224525
  environment.variables = {
    XDG_CACHE_HOME = "$HOME/.cache";
    XDG_CONFIG_HOME = "$HOME/.config";
    XDG_DATA_HOME = "$HOME/.local/share";
    XDG_STATE_HOME = "$HOME/.local/state";
  };

  programs.nh = {
    enable = true;
    flake = "/home/${user.username}/.dotfiles";
    # Deletes old generations and stale result and direnv links, then collects garbage
    clean = {
      enable = true;
      dates = "weekly";
      extraArgs = "--keep 5 --keep-since 30d";
    };
  };
}
