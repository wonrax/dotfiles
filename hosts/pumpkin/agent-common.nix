{
  inputs,
  config,
  pkgs,
  lib,
  ...
}:
let
  agentServices =
    lib.optionals config.services.pumpkin-hermes.enable [
      "hermes-agent"
      "hermes-backend"
      "hermes-watch-bridge"
    ]
    ++ lib.optionals config.services.pumpkin-moltis.enable [
      "moltis"
      "moltis-watch-bridge"
      "moneylover-sync"
    ];
  deployUsers =
    lib.optional config.services.pumpkin-hermes.enable "hermes"
    ++ lib.optional config.services.pumpkin-moltis.enable "moltis";
in
{
  # Shared 1Password envfile used by Pumpkin's AI agent stack (Hermes or Moltis)
  # and the hourly Money Lover sync timer.
  services.onepassword-secrets.secrets.hermesAgentEnv = {
    reference = "op://host-pumpkin/hermes-agent/envfile";
    services = agentServices;
  };

  services.onepassword-secrets.secrets.githubAppPrivateKey =
    lib.mkIf config.services.pumpkin-moltis.enable
      {
        reference = "op://host-pumpkin/github-app/private-key";
        owner = "moltis";
        group = "moltis";
        mode = "0600";
        services = [ "moltis" ];
      };

  # Pin the flake registry's `nixpkgs` to the system's nixpkgs so ephemeral
  # `nix run nixpkgs#...` invocations resolve to the already-cached rev.
  nix.registry.nixpkgs.flake = inputs.nixpkgs;

  # Allow the active agent user to trigger a NixOS switch strictly from GitHub's
  # `main` branch without sudo or root access: nothing deploys until merged.
  systemd.services.pumpkin-deploy = {
    description = "Deploy Pumpkin NixOS configuration from github:wonrax/dotfiles#pumpkin";
    wants = [ "network-online.target" ];
    after = [ "network-online.target" ];
    restartIfChanged = false;
    stopIfChanged = false;
    path = [
      config.nix.package
      pkgs.git
      pkgs.openssh
    ];
    serviceConfig = {
      Type = "oneshot";
      StateDirectory = "pumpkin-deploy";
      StateDirectoryMode = "0755";
    };
    script = ''
      set -euo pipefail
      log="/var/lib/pumpkin-deploy/last.log"
      {
        echo "=== pumpkin-deploy started $(date -Is) ==="
        ${config.system.build.nixos-rebuild}/bin/nixos-rebuild switch \
          --flake github:wonrax/dotfiles#pumpkin \
          --refresh
        echo "=== pumpkin-deploy finished $(date -Is) ==="
      } 2>&1 | tee "$log"
    '';
  };

  security.polkit.extraConfig = lib.mkIf (deployUsers != [ ]) ''
    polkit.addRule(function(action, subject) {
      var allowed = ${builtins.toJSON deployUsers};
      if (
        action.id == "org.freedesktop.systemd1.manage-units" &&
        action.lookup("unit") == "pumpkin-deploy.service" &&
        action.lookup("verb") == "start" &&
        allowed.indexOf(subject.user) !== -1
      ) {
        return polkit.Result.YES;
      }
    });
  '';
}
