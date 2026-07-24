# agentflow on a NixOS host: the daemon as a systemd user service and `af` on
# PATH, the Linux counterpart of the launchd agent in darwin.nix.
#
# Task containers run as root and write into the operator's repo (a jj
# workspace or git worktree registered in its store) and into
# ~/.local/state/agentflow. OrbStack maps container root to the host user, so
# on macOS those files come out owned by you. A rootful Linux daemon would
# leave them owned by root, and the next host-side `jj`, `git` or `af rm`
# trips over them. So agentflow gets a rootless docker of its own, where
# container root *is* this user. The system's rootful daemon stays as it is for
# everything else; only the service and `af` are pointed at the rootless one.
#
# The rootless daemon has its own image store, so build the image against it:
#   DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock docker build -t agentflow:latest ~/.dotfiles/agentflow/image
{
  lib,
  pkgs,
  user,
  ...
}:
let
  agentflow = import ./package.nix { inherit pkgs; };
  dockerHost = "unix://%t/docker.sock";

  af = pkgs.writeShellScriptBin "af" ''
    export DOCKER_HOST="''${AGENTFLOW_DOCKER_HOST:-unix://$XDG_RUNTIME_DIR/docker.sock}"
    exec ${lib.getExe agentflow.af} "$@"
  '';
in
{
  virtualisation.docker.rootless = {
    enable = true;
    # leave interactive `docker` on the system daemon
    setSocketVariable = false;
  };

  # user services, rootless dockerd included, run from boot rather than from
  # the first login
  users.users.${user.username}.linger = true;

  environment.systemPackages = [ af ];

  home-manager.users.${user.username} = {
    imports = [ ./home.nix ];
    systemd.user.services.agentflow = {
      Unit = {
        Description = "agentflow orchestrator";
        # the rootless daemon from virtualisation.docker.rootless
        Wants = [ "docker.service" ];
        After = [ "docker.service" ];
      };
      Service = {
        ExecStart = "${agentflow.daemon}/bin/agentflow-daemon";
        Restart = "always";
        # a crash loop here is usually the port held by a hand-started daemon
        RestartSec = 10;
        # stopping checkpoints every running task and kills the agent turns in
        # their containers; cut short, those orphans contend with a revive
        TimeoutStopSec = 60;
        KillMode = "mixed";
        Environment = [
          "DOCKER_HOST=${dockerHost}"
          # docker, jj, git and gh, all the user's own
          "PATH=/etc/profiles/per-user/${user.username}/bin:/run/current-system/sw/bin:/run/wrappers/bin"
          # npm dependencies resolve here rather than into the read-only store
          "DENO_DIR=%h/.cache/deno"
        ];
      };
      Install.WantedBy = [ "default.target" ];
    };
  };
}
