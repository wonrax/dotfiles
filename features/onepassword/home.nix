# SSH keys and commit signing through 1Password's agent. The system modules beside this one set how
# each platform reaches 1Password.
{ config, lib, ... }:
let
  cfg = config.dotfiles.onepassword;
in
{
  options.dotfiles.onepassword = {
    agentSocket = lib.mkOption {
      type = lib.types.str;
      default = "${config.home.homeDirectory}/.1password/agent.sock";
      description = "The SSH agent's socket. 1Password has to have its SSH agent turned on.";
    };
    signer = lib.mkOption {
      type = lib.types.str;
      description = "Path of op-ssh-sign, which signs commits.";
    };
  };

  config = {
    programs.git.settings.gpg.ssh.program = cfg.signer;
    programs.jujutsu.settings.signing.backends.ssh.program = cfg.signer;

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
        IdentityAgent = ''"${cfg.agentSocket}"'';
      };
    };
  };
}
