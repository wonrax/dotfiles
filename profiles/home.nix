# Home Manager config of every personal machine: macOS, the NixOS desktop and NixOS-WSL. The servers
# only get nushell (server.nix).
{
  config,
  lib,
  pkgs,
  user,
  ...
}:
let
  inherit (pkgs.stdenv.hostPlatform) isDarwin isLinux;
in
{
  imports = [
    ../features/agents/home.nix
    ../features/autolith/home.nix
    ../features/git/home.nix
    ../features/home-manager/checkout.nix
    ../features/jujutsu/home.nix
    ../features/neovim/home.nix
    ../features/nushell/home.nix
    ../features/onepassword/home.nix
    ../features/starship/home.nix
    ../features/terminal/home.nix
  ];

  home.username = user.username;
  home.homeDirectory = if isDarwin then "/Users/${user.username}" else "/home/${user.username}";

  # Let home Manager install and manage itself.
  programs.home-manager.enable = true;

  # nushell completes through fish, which doesn't find this one by itself
  xdg.configFile."fish/completions/nix.fish".source =
    "${pkgs.nix}/share/fish/vendor_completions.d/nix.fish";

  xdg.configFile.rex = config.lib.dotfiles.link ".config/rex";

  # Packages that should be installed to the user profile.
  home.packages =
    with pkgs;
    [
      nix
      nix-output-monitor

      # .::= Productivity =::.
      neovim
      tmux
      gh
      bash
      # nushell is using fish for completions
      fish
      nh
      difftastic
      # unstablePkgs.opencode
      # unstablePkgs.codex

      htop
      btop
      tokei

      ripgrep
      bat
      eza
      fzf
      delta
      jq
      diffui
      # jj live sync through the hub on pumpkin (hosts/pumpkin/musubi.nix)
      jj-musubi

      # .::= Devel =::.

      # pkg-config libraries (will be automatically included in pkg-config path)
      pkg-config
      openssl

      # Downgraded from nodejs_23 because for some reason I had to build from
      # source which requires a lot of time and memory (my machine froze every
      # time and had to add swap in order for it to build).
      nodejs_22
      rustup
      go
      deno
      uv
      nixfmt
      kdlfmt
      gnumake
      (pkgs.python312.withPackages (ppkgs: [
        # wanted by tmux window name
        ppkgs.libtmux
      ]))
      gnupg

      # .::= Fonts =::.
      cascadia-code
    ]
    ++ lib.optionals isLinux [
      # Leave clang on MacOS alone, apparently crates like aws-lc-sys need
      # MacOS clang to build properly
      gcc
    ];
}
