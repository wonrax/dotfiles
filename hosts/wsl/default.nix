# NixOS-WSL host (work laptop, Windows user `hai.ha`). Built by ~/work/opswat-wsl,
# which adds the work-only modules (flake.nix, lib.mkWsl).
#
# Builds on the headless ../../profiles/personal.nix only; the GUI apps, desktop session
# and hardware bits in ../../profiles/desktop.nix stay with peggy. Windows Terminal is
# the terminal.
{
  inputs,
  pkgs,
  user,
  ...
}:
let
  # Work GitHub account. Repos under ~/work commit, sign and push as it;
  # everything else stays on the personal identity from flake.nix.
  work = {
    name = "Hai Ha";
    email = "hai.ha@opswat.com";
    # 1password "opswat-ssh-key"
    ssh-pub-key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFwcwqCJewutubPA1brWqVNVLqlu1PWoEAauA7bJhq6S";
    sshHost = "github-work";
  };
in
{
  imports = [
    inputs.nixos-wsl.nixosModules.default
    ../../profiles/personal.nix
    ../../features/onepassword/wsl.nix
    ./rex.nix
    ../../agentflow/nixos.nix
  ];

  wsl = {
    enable = true;
    defaultUser = user.username;
    # Keep Windows tools (code, explorer.exe, clip.exe, ...) on PATH.
    interop.includePath = true;
  };

  networking.hostName = "opswat-wsl";
  dotfiles.onepassword.windowsUser = "hai.ha";

  # Deploys to pumpkin build its aarch64 closure here.
  boot.binfmt.emulatedSystems = [ "aarch64-linux" ];

  users.users.${user.username}.shell = pkgs.nushell;
  environment.shells = [ pkgs.nushell ];

  # This distro joins the tailnet as its own node, so other devices can reach
  # it with `ssh wonrax@opswat-wsl` through Tailscale SSH. First login is
  # interactive: `sudo tailscale up` (the --ssh flag below is applied by
  # tailscaled-set.service on every boot).
  services.tailscale.extraSetFlags = [ "--ssh" ];

  home-manager.users.${user.username} =
    { config, ... }:
    {
      # GitHub picks the account from whichever key authenticates first, and
      # the 1Password agent offers every key it holds. Pinning a public key
      # with IdentitiesOnly makes the agent sign with that key alone.
      home.file.".ssh/github-personal.pub".text = user.ssh-pub-key;
      home.file.".ssh/github-work.pub".text = work.ssh-pub-key;
      # The office network sometimes drops an SSH session without closing it,
      # and a fetch then hangs forever. Fail the connect after 15 s, and an
      # open session after 30 s without a reply from the server.
      programs.ssh.settings = {
        "github.com" = {
          IdentityFile = "~/.ssh/github-personal.pub";
          IdentitiesOnly = "yes";
          ConnectTimeout = 15;
          ServerAliveInterval = 10;
          ServerAliveCountMax = 3;
        };
        ${work.sshHost} = {
          HostName = "github.com";
          User = "git";
          IdentityFile = "~/.ssh/github-work.pub";
          IdentitiesOnly = "yes";
          ConnectTimeout = 15;
          ServerAliveInterval = 10;
          ServerAliveCountMax = 3;
        };
      };

      # Clone work repos into ~/work with `git@github-work:<org>/<repo>`.
      # Inside ~/work, github.com remotes are rewritten to the work alias too.
      programs.git.includes = [
        {
          condition = "gitdir:~/work/";
          contents = {
            user.name = work.name;
            user.email = work.email;
            user.signingKey = work.ssh-pub-key;
            url."git@${work.sshHost}:".insteadOf = "git@github.com:";
          };
        }
      ];
      programs.jujutsu.settings."--scope" = [
        {
          "--when".repositories = [ "${config.home.homeDirectory}/work" ];
          user.name = work.name;
          user.email = work.email;
          signing.key = work.ssh-pub-key;
        }
      ];

      home.stateVersion = "26.05";
    };

  system.stateVersion = "26.05";
}
