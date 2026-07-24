# The Macs, on nix-darwin.
{
  lib,
  pkgs,
  user,
  ...
}:
{
  imports = [
    ../agentflow/darwin.nix
    ../features/log-rotation/darwin.nix
    ../features/musubi/darwin.nix
    ../features/onepassword/darwin.nix
    ../features/starship/darwin.nix
  ];

  # Determinate Nix manages itself: its settings, updates and garbage collection
  nix.enable = false;

  # Garbage collection can't free what old generations still use, and nothing else deletes those.
  # nix-darwin has programs.nh.clean for this, but it requires nix.enable.
  launchd.daemons.nh-clean = {
    path = [
      "/nix/var/nix/profiles/default/bin" # Determinate's nix
      "/usr/bin"
      "/bin"
    ];
    command = "${lib.getExe pkgs.nh} clean all --keep 5 --keep-since 30d";
    serviceConfig.StartCalendarInterval = [
      {
        Weekday = 7;
        Hour = 12;
        Minute = 0;
      }
    ];
  };

  # Define this so that home-manager won't complain about null home path
  users.users.${user.username}.home = "/Users/${user.username}";
  home-manager.users.${user.username}.imports = [ ./home.nix ];

  environment.systemPackages = with pkgs; [
    google-chrome
    (callPackage ../pkgs/boring-notch.nix { })
    raycast
    monitorcontrol
    orbstack
    datagrip
    obsidian
  ];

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
