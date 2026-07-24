# Home Manager configuration shared across every machine and platform (macOS,
# NixOS desktop, NixOS-WSL). NixOS-only HM bits live next to the NixOS module
# that needs them under ../nixos.
{
  config,
  pkgs,
  lib,
  user,
  unstablePkgs,
  inputs,
  ...
}:
let
  dotfilesDir = "${config.home.homeDirectory}/.dotfiles";
  agentSource = "${dotfilesDir}/.config/agents";
  mkAgentLink = path: {
    source = config.lib.file.mkOutOfStoreSymlink "${agentSource}/${path}";
    recursive = true;
    executable = false;
  };
  agentsMd = mkAgentLink "AGENTS.md";
  # Skills are linked one by one rather than as a whole dir, so packaged skills
  # (from the store) can sit beside our own (live links into the repo). Claude
  # needs this anyway: it syncs cloud skills into ~/.claude/skills/synced, so
  # that dir has to stay real and outside the repo. A new skill dir in the repo
  # shows up after the next switch.
  ownSkills = lib.attrNames (
    lib.filterAttrs (name: type: type == "directory") (builtins.readDir ../.config/agents/skills)
  );
  packagedSkills = {
    # Pinned to the same release as the binary, see pkgs/jj-musubi.nix.
    jj-musubi = "${pkgs.jj-musubi}/share/jj-musubi/skills/jj-musubi";
  };
  mkSkillLinks =
    root: extra:
    lib.listToAttrs (
      map (name: lib.nameValuePair "${root}/${name}" (mkAgentLink "skills/${name}")) ownSkills
    )
    // lib.mapAttrs' (name: src: lib.nameValuePair "${root}/${name}" { source = src; }) packagedSkills
    // lib.mapAttrs' (
      name: path:
      lib.nameValuePair "${root}/${name}" {
        source = config.lib.file.mkOutOfStoreSymlink path;
        recursive = true;
      }
    ) extra;
  onePassPath =
    if pkgs.stdenv.isDarwin then
      "${config.home.homeDirectory}/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"
    else
      "${config.home.homeDirectory}/.1password/agent.sock";
in
{
  home.username = user.username;
  home.homeDirectory =
    if pkgs.stdenv.isDarwin then "/Users/${user.username}" else "/home/${user.username}";

  # libsqlite3 path for nvim's smart-open (sqlite.lua via LuaJIT FFI). Wired up
  # in .config/nvim/lua/plugins/smart-open.lua via vim.g.sqlite_clib_path.
  home.sessionVariables.LIBSQLITE = "${pkgs.sqlite.out}/lib/libsqlite3${
    if pkgs.stdenv.isDarwin then ".dylib" else ".so"
  }";

  programs.ssh = {
    enable = true;
    enableDefaultConfig = false;
    settings."*" = {
      ForwardAgent = false;
      AddKeysToAgent = "no";
      Compression = false;
      ServerAliveInterval = 0;
      ServerAliveCountMax = 3;
      HashKnownHosts = false;
      UserKnownHostsFile = "~/.ssh/known_hosts";
      ControlMaster = "no";
      ControlPath = "~/.ssh/master-%r@%n:%p";
      ControlPersist = "no";
      IdentityAgent = "\"${onePassPath}\"";
    };
  };

  imports = [
    ./autolith.nix
    ./git.nix
    ./jujutsu.nix
    ./nushell.nix
    ./starship
    ./zoxide.nix
    (
      { config, ... }:
      let
        extra = config.dotfiles.extraSkills;
      in
      {
        # Skills that belong to something only some hosts run (agentflow) live
        # beside that thing and are registered by its module, so a host without
        # it never sees the skill.
        options.dotfiles.extraSkills = lib.mkOption {
          type = lib.types.attrsOf lib.types.str;
          default = { };
          description = "Skill name -> absolute path of a skill dir, linked live like .config/agents/skills.";
        };
        config = {
          home.file =
            mkSkillLinks ".claude/skills" extra
            // mkSkillLinks ".agents/skills" extra
            // mkSkillLinks ".dsh/skills" extra
            // mkSkillLinks ".gemini/config/skills" extra;
          xdg.configFile = mkSkillLinks "opencode/skills" extra;
        };
      }
    )
  ];

  xdg.configFile.nvim = {
    source = config.lib.file.mkOutOfStoreSymlink "${dotfilesDir}/.config/nvim";
    recursive = true;
    executable = false;
  };

  home.file.".tmux.conf" = {
    source = config.lib.file.mkOutOfStoreSymlink "${dotfilesDir}/.config/tmux/tmux.conf";
    recursive = true;
    executable = false;
  };

  home.file.".config/tmux/plugins/tpm" = {
    source = pkgs.fetchFromGitHub {
      owner = "tmux-plugins";
      repo = "tpm";
      rev = "v3.1.0";
      sha256 = "sha256-CeI9Wq6tHqV68woE11lIY4cLoNY8XWyXyMHTDmFKJKI=";
    };
  };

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

  xdg.configFile."ghostty/cursor_blaze_no_trail.glsl".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfilesDir}/.config/ghostty/cursor_blaze_no_trail.glsl";

  xdg.configFile."fish/completions/nix.fish".source = "${inputs.nix}/misc/fish/completion.fish";

  # Shared agent instructions + skills, fanned out to every tool's config dir.
  # Source lives in .config/agents/ (was .config/opencode/).
  # Skills are fanned out the same way by the mkSkillLinks module in imports.
  xdg.configFile."opencode/AGENTS.md" = agentsMd;
  home.file.".agents/AGENTS.md" = agentsMd;
  # dsh reads instructions from $DSH_HOME/AGENTS.md then the shared agents root,
  # and skills from $DSH_HOME/skills then the shared agents root.
  home.file.".dsh/AGENTS.md" = agentsMd;
  home.file.".codex/AGENTS.md" = agentsMd;
  home.file.".claude/CLAUDE.md" = agentsMd;
  home.file.".gemini/GEMINI.md" = agentsMd;

  # These skills dirs used to be single links into the repo. Home Manager
  # doesn't clean such a link up when the new generation turns the path into a
  # directory: it keeps it and writes the new per-skill links *through* it,
  # into .config/agents/skills. Drop the old links first. Only links into a
  # home-manager-files generation are touched. Safe to delete once every
  # machine has switched past this.
  home.activation.unlinkOldSkillDirs =
    lib.hm.dag.entryBetween [ "linkGeneration" ] [ "writeBoundary" ]
      ''
        for dir in .claude/skills .agents/skills .dsh/skills .config/opencode/skills; do
          path="$HOME/$dir"
          if [ -L "$path" ] && [[ "$(readlink "$path")" == /nix/store/*-home-manager-files/* ]]; then
            run rm $VERBOSE_ARG "$path"
          fi
        done
      '';

  home.activation.assertDotfilesLocation =
    lib.hm.dag.entryBefore
      [
        "installPackages"
        "linkGeneration"
      ]
      ''
        if [ ! -f "${dotfilesDir}/flake.nix" ]; then
          echo "Please clone the dotfiles repository to ~/.dotfiles"
          exit 1
        fi
      '';

  # Config above is shared; the package is only installed on graphical NixOS
  # (nixos/desktop). On macOS ghostty is installed outside nix.
  programs.ghostty.enable = lib.mkDefault false;

  programs.atuin = {
    enable = true;
    enableNushellIntegration = true;
  };

  programs.zellij = {
    enable = true;
  };

  xdg.configFile.zellij = {
    source = config.lib.file.mkOutOfStoreSymlink "${dotfilesDir}/.config/zellij";
    recursive = true;
    executable = false;
  };

  xdg.configFile.rex = {
    source = config.lib.file.mkOutOfStoreSymlink "${dotfilesDir}/.config/rex";
    recursive = true;
    executable = false;
  };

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
    ++ lib.optionals stdenv.isLinux [
      # Leave clang on MacOS alone, apparently crates like aws-lc-sys need
      # MacOS clang to build properly
      gcc
    ];

  # Let home Manager install and manage itself.
  programs.home-manager.enable = true;
}
