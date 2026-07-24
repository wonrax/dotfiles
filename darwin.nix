{
  config,
  lib,
  pkgs,
  home-manager,
  user,
  unstablePkgs,
  inputs,
  ...
}:
let
  starship-daemon = import ./home/starship/daemon.nix { inherit pkgs; };

  fetch-starship-prompt-info = pkgs.writeShellScriptBin "fetch-starship-prompt-info" ''
    ${pkgs.nushell}/bin/nu ${./home/starship/fetch-starship-prompt-info.nu}
  '';

  boring-notch = pkgs.stdenv.mkDerivation rec {
    pname = "boringNotch";
    version = "2.7.3";

    src = pkgs.fetchurl {
      url = "https://github.com/TheBoredTeam/boring.notch/releases/download/v${version}/boringNotch.dmg";
      sha256 = "sha256-I3hjglSNM8WbMJ21WOUTqS4/lbY9YRVE3N310ZbkZpg=";
    };

    # No build inputs needed - we use macOS native hdiutil
    dontBuild = true;
    dontFixup = true;

    unpackPhase = ''
      # Mount the DMG
      mkdir -p mount
      # FIXME: impure alert!
      # build from source instead since it's open source?
      /usr/bin/hdiutil attach -nobrowse -readonly $src -mountpoint ./mount

      # Copy contents
      mkdir -p contents
      cp -r ./mount/* ./contents/ || true

      # Unmount
      /usr/bin/hdiutil detach ./mount
    '';

    sourceRoot = "contents";

    installPhase = ''
      mkdir -p $out/Applications
      cp -r *.app $out/Applications/ || cp -r boringNotch.app $out/Applications/
    '';

    meta = with pkgs.lib; {
      description = "Boring Notch - a notch replacement app for macOS";
      homepage = "https://github.com/TheBoredTeam/boring.notch";
      platforms = platforms.darwin;
    };
  };

  # Shared log file for starship prompt daemons
  starshipLogPath = "/tmp/starship-prompt.log";

  musubiLogPath = "/tmp/musubi.log";

  rotateLog = pkgs.writeScript "rotate-logs.nu" ''
    #!${pkgs.nushell}/bin/nu

    let logs = '${builtins.toJSON config.dotfiles.rotateLogs}' | from json

    $logs | transpose path lines | each {|row|
      if ($row.path | path exists) {
        ${pkgs.coreutils}/bin/tail -n $row.lines $row.path | save -f $"($row.path).tmp"
        mv $"($row.path).tmp" $row.path
      }
    }
  '';

in
{
  nix.enable = false; # determinate nix
  nixpkgs.config.allowUnfree = true;
  nix.settings.experimental-features = [
    "nix-command"
    "flakes"
  ];
  # disabled because this requires nix.enabled + determinate nix already has periodic GC
  # nix.gc = {
  #   automatic = true;
  #   interval = {
  #     Weekday = 0;
  #     Hour = 5;
  #     Minute = 0;
  #   };
  #   options = "--delete-older-than 30d";
  # };

  # Define this so that home-manager won't complain about null home path
  users.users.${user.username}.home = "/Users/${user.username}";

  imports = [
    home-manager.darwinModules.home-manager
    ./home/hermes-mac
    ./agentflow/darwin.nix
    {
      # Log files the daily rotate-logs agent trims, and the lines each keeps.
      # Modules beside the services that write them add their own (agentflow).
      options.dotfiles.rotateLogs = lib.mkOption {
        type = lib.types.attrsOf lib.types.int;
        default = { };
      };
    }
  ];
  dotfiles.rotateLogs = {
    "${starshipLogPath}" = 1000;
    "${musubiLogPath}" = 5000;
  };
  home-manager.useUserPackages = true;
  home-manager.useGlobalPkgs = true;
  home-manager.extraSpecialArgs = {
    inherit user unstablePkgs inputs;
  };
  home-manager.users.${user.username} = {
    imports = [ ./home/common.nix ];

    # NOTE: ssh agent must be enabled and configured manually in
    # 1password on macos for now
    programs.git.settings.gpg.ssh.program =
      "${pkgs._1password-gui}/Applications/1Password.app/Contents/MacOS/op-ssh-sign";
    programs.jujutsu.settings.signing.backends.ssh.program =
      "${pkgs._1password-gui}/Applications/1Password.app/Contents/MacOS/op-ssh-sign";
  };

  environment.systemPackages = (
    with pkgs;
    [
      google-chrome
      boring-notch
      raycast
      monitorcontrol
      orbstack
      jetbrains.datagrip
      obsidian
      _1password-gui
    ]
  );

  # Starship prompt daemon (session tracking & media info)
  launchd.user.agents.starship-daemon = {
    serviceConfig = {
      ProgramArguments = [ "${starship-daemon}/bin/starship-daemon" ];
      KeepAlive = true;
      RunAtLoad = true;
      StandardOutPath = starshipLogPath;
      StandardErrorPath = starshipLogPath;
      EnvironmentVariables = {
        # Ensure logs are written immediately
        NSUnbufferedIO = "YES";
      };
    };
  };

  # Fetch starship prompt info (PR reviews, weather, etc.) every 5 minutes
  launchd.user.agents.fetch-starship-prompt-info = {
    serviceConfig = {
      ProgramArguments = [ "${fetch-starship-prompt-info}/bin/fetch-starship-prompt-info" ];
      StartInterval = 1800; # 30 minutes
      RunAtLoad = true;
      StandardOutPath = starshipLogPath;
      StandardErrorPath = starshipLogPath;
      EnvironmentVariables = {
        # Ensure gh CLI can find its config
        HOME = "/Users/${user.username}";
        PATH = "/etc/profiles/per-user/${user.username}/bin:/run/current-system/sw/bin:/nix/var/nix/profiles/default/bin:/usr/bin:/bin";
        # ensure logs are written immediately without having to fflush in code
        NSUnbufferedIO = "YES";
      };
    };
  };

  # jj-musubi daemon, the declared form of `musubi daemon install`: keeps
  # joined repos syncing through the hub on pumpkin from login on. Needs the
  # user's ssh to reach the hub and git for fetches.
  launchd.user.agents.musubi = {
    serviceConfig = {
      ProgramArguments = [
        "${pkgs.lib.getExe pkgs.jj-musubi}"
        "daemon"
      ];
      KeepAlive = true;
      RunAtLoad = true;
      ThrottleInterval = 10;
      StandardOutPath = musubiLogPath;
      StandardErrorPath = musubiLogPath;
      EnvironmentVariables = {
        HOME = "/Users/${user.username}";
        PATH = "/etc/profiles/per-user/${user.username}/bin:/run/current-system/sw/bin:/nix/var/nix/profiles/default/bin:/usr/bin:/bin";
      };
    };
  };

  # Rotate log files daily at midnight
  launchd.user.agents.rotate-logs = {
    serviceConfig = {
      ProgramArguments = [ "${rotateLog}" ];
      StartCalendarInterval = [
        {
          Hour = 0;
          Minute = 0;
        }
      ];
    };
  };

  # Add ability to used TouchID for sudo authentication
  security.pam.services.sudo_local.touchIdAuth = true;
  system = {
    primaryUser = user.username;
    defaults = {
      NSGlobalDomain.KeyRepeat = 2;
      dock = {
        autohide = true;
        showhidden = false;
        show-recents = false;
        magnification = true;
        largesize = 64;
      };
      finder = {
        AppleShowAllExtensions = true; # show all file extensions
        FXEnableExtensionChangeWarning = false; # disable warning when changing file extension
        ShowPathbar = true;
        ShowStatusBar = true;
        QuitMenuItem = true; # enable quit menu item
      };
      CustomUserPreferences = {
        "com.superlogical.rex" = {
          "Workspace.terminalStartupCommand" = "${pkgs.nushell}/bin/nu";
        };
        "com.apple.symbolichotkeys" = {
          # Change the "Select next source in Input menu" shortcut to
          # Option+Space and disable "Select previous source in Input menu"
          # shortcut
          "AppleSymbolicHotKeys" = {
            "60" = {
              enabled = 0;
              value = {
                parameters = [
                  32
                  49
                  262144
                ];
                type = "standard";
              };
            };
            "61" = {
              enabled = 1;
              value = {
                parameters = [
                  32
                  49
                  524288
                ];
                type = "standard";
              };
            };
          };
        };
      };
    };

    keyboard = {
      enableKeyMapping = true;
      remapCapsLockToEscape = true;
    };
  };
}
