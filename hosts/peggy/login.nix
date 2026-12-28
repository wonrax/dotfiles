# The SDDM login screen and the lock screen, both with a qylock theme.
{ inputs, ... }:
{
  imports = [ inputs.qylock.nixosModules.default ];

  services.xserver.enable = true;

  # SDDM drives the niri session login, themed with qylock's clockwork/orbital
  # theme. Replaces the old DankMaterialShell greetd greeter. The qylock module
  # only installs the theme + sets services.displayManager.sddm.theme, so we
  # still enable sddm ourselves.
  #
  # The greeter runs on X11 (wayland.enable left off) on purpose: under the SDDM
  # wayland greeter (weston --shell=kiosk) the mouse cursor never renders on this
  # nvidia box — weston can't drive the DRM hardware cursor plane and doesn't
  # fall back to a software cursor. No XCURSOR env / GreeterEnvironment /
  # [Theme]CursorTheme combination fixes it. The X11 greeter renders the cursor
  # reliably (via [Theme]CursorTheme) and still launches the niri *wayland*
  # session — the greeter's display server is independent of the sessions it
  # offers.
  services.displayManager.sddm = {
    enable = true;
    settings = {
      Theme = {
        CursorTheme = "Bibata-Modern-Classic";
        CursorSize = 24;
      };
      # [Theme]CursorTheme alone shows the default X cursor: libXcursor's
      # compiled-in search path (~/.icons, the libxcursor store path, ...) does
      # not include /run/current-system/sw/share/icons, the only place Bibata is
      # installed (environment.systemPackages, features/niri/nixos.nix), so the greeter
      # can't resolve the theme. GreeterEnvironment is the channel that reaches
      # the greeter process; XCURSOR_PATH is the actual missing ingredient.
      General.GreeterEnvironment = "XCURSOR_THEME=Bibata-Modern-Classic,XCURSOR_SIZE=24,XCURSOR_PATH=/run/current-system/sw/share/icons";
    };
  };

  programs.qylock = {
    enable = true;
    # clockwork has no top-level theme; its variants live in subdirs
    # (clockwork/orbital, clockwork/tape), so the theme name must be the nested
    # path or SDDM finds no Main.qml and the greeter breaks. Swap "orbital" for
    # "tape" for the other variant.
    theme = "clockwork/orbital";
    themeOptions.clockwork.orbital = {
      themeMode = "dark";
      enableWindup = true;
    };
    # Provides the `qylock-lock` quickshell lockscreen, bound to Super+Alt+L in
    # features/dms/nixos.nix. Shares the same theme as the greeter.
    quickshell.enable = true;
  };
}
