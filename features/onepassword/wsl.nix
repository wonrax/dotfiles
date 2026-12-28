# 1Password runs on the Windows side, so NixOS-WSL reaches it through Windows:
#   - SSH agent: wsl2-ssh-agent relays the Windows `openssh-ssh-agent` named pipe (served by 1Password
#     once "Use the SSH agent" is turned on in Settings -> Developer) to the socket that home.nix uses
#     on Linux.
#   - Commit signing: op-ssh-sign-wsl.exe, 1Password's signing helper for WSL. The Microsoft Store build
#     of 1Password installs it as an app execution alias.
{
  lib,
  pkgs,
  user,
  ...
}:
{
  options.dotfiles.onepassword.windowsUser = lib.mkOption {
    type = lib.types.str;
    description = "The Windows account that 1Password is installed for.";
  };

  config.home-manager.users.${user.username} =
    { config, osConfig, ... }:
    {
      dotfiles.onepassword.signer = "/mnt/c/Users/${osConfig.dotfiles.onepassword.windowsUser}/AppData/Local/Microsoft/WindowsApps/op-ssh-sign-wsl.exe";

      systemd.user.services."1password-ssh-agent-bridge" = {
        Unit.Description = "Relay the Windows 1Password SSH agent into WSL";
        Service = {
          ExecStartPre = "${pkgs.coreutils}/bin/rm -f %h/.1password/agent.sock";
          ExecStart = lib.concatStringsSep " " [
            (lib.getExe pkgs.wsl2-ssh-agent)
            "-foreground"
            "-socket %h/.1password/agent.sock"
            "-powershell-path /mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0/powershell.exe"
          ];
          Restart = "on-failure";
          RestartSec = 3;
        };
        Install.WantedBy = [ "default.target" ];
      };
      home.file.".1password/.keep".text = "";

      home.sessionVariables.SSH_AUTH_SOCK = config.dotfiles.onepassword.agentSocket;
    };
}
