{
  inputs,
  config,
  user,
  pkgs,
  unstablePkgs,
  lib,
  ...
}:
let
  telegramGroupId = "-1003508166716";
  dashboardUrl = "http://yorgos:9119";
  watchBridgePort = 8788;
  envFile = config.services.onepassword-secrets.secretPaths.hermesAgentEnv;
  dashboardAuthFile = "/var/lib/hermes-dashboard/auth.env";
  stateDir = config.services.hermes-agent.stateDir;
  gitConfigFile = pkgs.writeText "hermes-gitconfig" ''
    [user]
    	name = robot-wrx-sh[bot]
    	email = 265717431+robot-wrx-sh[bot]@users.noreply.github.com
  '';
  jjConfigFile = pkgs.writeText "hermes-jj-config.toml" ''
    #:schema https://docs.jj-vcs.dev/latest/config-schema.json

    [user]
    name = "robot-wrx-sh[bot]"
    email = "265717431+robot-wrx-sh[bot]@users.noreply.github.com"

    [musubi]
    auto-snapshot = true
  '';
  common = import ../../../home/hermes/common.nix {
    inherit
      inputs
      pkgs
      unstablePkgs
      lib
      ;
  };
  inherit (common) sessionResetPolicyPlugin claudeSubscriptionPlugin githubCopilotPlugin;
  # `gh-app`: gh/git as the robot-wrx-sh[bot] GitHub App (the
  # agent-bot-identity-github-app skill). Caches its installation token under
  # $HOME/secrets/github-app.
  ghApp = pkgs.writeShellApplication {
    name = "gh-app";
    runtimeInputs = with pkgs; [
      gh
      git
      python3
      coreutils
    ];
    text = ''
      export GH_APP_KEY_PATH="''${GH_APP_KEY_PATH:-${config.services.onepassword-secrets.secretPaths.githubAppPrivateKey}}"
      ${builtins.readFile ../../../home/hermes/gh-app.sh}
    '';
  };

in
{
  imports = [ inputs.hermes-agent.nixosModules.default ];

  config = {
    # Root-only is enough: systemd reads EnvironmentFile as root, and the
    # module copies it into $HERMES_HOME/.env at activation.
    services.onepassword-secrets.secrets.hermesAgentEnv = {
      reference = "op://host-yorgos/hermes-agent/envfile";
      services = [
        "hermes-agent"
        "hermes-watch-bridge"
      ];
    };
    services.onepassword-secrets.secrets.githubAppPrivateKey = {
      reference = "op://host-yorgos/github-app/private-key";
      owner = "hermes";
      group = "hermes";
      mode = "0600";
      services = [ "hermes-agent" ];
    };

    # The hermes module copies environmentFiles into $HERMES_HOME/.env at
    # activation time, which runs before opnix provisions secrets. Feed the
    # secret to the process directly so
    # a stale .env can never leave it tokenless. ("-" prefix: don't fail if
    # the file is missing.)
    systemd.services.hermes-agent = {
      # The module writes config.yaml and .env from an activation script, so
      # config changes leave the unit untouched and the running gateway keeps
      # the old values. Hash them into the unit instead. (mcpServers lands in
      # settings.mcp_servers; SOUL.md and documents are read fresh per session;
      # envfile rotations need a restart.)
      restartTriggers = [
        sessionResetPolicyPlugin
        claudeSubscriptionPlugin
        githubCopilotPlugin
        gitConfigFile
        jjConfigFile
        (builtins.toJSON config.services.hermes-agent.settings)
        (builtins.toJSON config.services.hermes-agent.environment)
      ];
      preStart = lib.mkAfter ''
        install -d -m 0750 ${stateDir}/.config ${stateDir}/.config/jj
        install -m 0644 ${gitConfigFile} ${stateDir}/.gitconfig
        install -m 0644 ${jjConfigFile} ${stateDir}/.config/jj/config.toml
        ln -sfn ${githubCopilotPlugin} ${stateDir}/.hermes/plugins/github-copilot
      '';
      serviceConfig.EnvironmentFile = [
        "-${envFile}"
        "/var/lib/hermes/mac-node.env"
        dashboardAuthFile
      ];
      after = [
        "hermes-dashboard-auth.service"
        "opnix-secrets.service"
      ];
      wants = [ "opnix-secrets.service" ];
      requires = [ "hermes-dashboard-auth.service" ];
    };

    systemd.services.hermes-dashboard-auth = {
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        StateDirectory = "hermes-dashboard";
        StateDirectoryMode = "0700";
        UMask = "0077";
      };
      script = ''
        if [ ! -s ${dashboardAuthFile} ]; then
          password=$(${pkgs.openssl}/bin/openssl rand -hex 24)
          secret=$(${pkgs.openssl}/bin/openssl rand -hex 32)
          printf 'HERMES_DASHBOARD_BASIC_AUTH_USERNAME=${user.username}\nHERMES_DASHBOARD_BASIC_AUTH_PASSWORD=%s\nHERMES_DASHBOARD_BASIC_AUTH_SECRET=%s\n' \
            "$password" "$secret" > ${dashboardAuthFile}.tmp
          mv ${dashboardAuthFile}.tmp ${dashboardAuthFile}
        fi
      '';
    };

    systemd.services.hermes-watch-bridge = {
      description = "Tailscale HTTP bridge for Apple Shortcuts -> Hermes";
      wantedBy = [ "multi-user.target" ];
      after = [
        "network-online.target"
        "tailscaled.service"
        "opnix-secrets.service"
      ];
      wants = [
        "network-online.target"
        "opnix-secrets.service"
      ];
      environment = {
        HOME = "/var/lib/hermes";
        HERMES_HOME = "/var/lib/hermes/.hermes";
        WATCH_BRIDGE_HOST = "0.0.0.0";
        WATCH_BRIDGE_PORT = toString watchBridgePort;
        WATCH_BRIDGE_TG_CHAT_ID = telegramGroupId;
        WATCH_BRIDGE_SESSION_KEY = "agent:main:telegram:group:${telegramGroupId}:1";
        WATCH_BRIDGE_HERMES_BIN = "${common.package}/bin/hermes";
      };
      path = [
        pkgs.python3
        common.package
        config.nix.package
        pkgs.chromium
      ]
      ++ common.extraPackages;
      serviceConfig = {
        User = "hermes";
        Group = "hermes";
        WorkingDirectory = "/var/lib/hermes/workspace";
        EnvironmentFile = [
          "-${envFile}"
          "/var/lib/hermes/mac-node.env"
        ];
        ExecStart = "${pkgs.python3}/bin/python3 ${./watch-bridge.py}";
        Restart = "on-failure";
        RestartSec = 5;
      };
    };

    systemd.services.hermes-musubi = {
      description = "jj-musubi daemon for Hermes";
      wantedBy = [ "multi-user.target" ];
      after = [
        "network-online.target"
        "tailscaled.service"
        "linger-users.service"
      ];
      wants = [
        "network-online.target"
        "linger-users.service"
      ];
      environment = {
        HOME = "/var/lib/hermes";
      };
      path = with pkgs; [
        openssh
        git
      ];
      serviceConfig = {
        User = "hermes";
        Group = "hermes";
        WorkingDirectory = "/var/lib/hermes/workspace";
        Restart = "on-failure";
        RestartSec = 5;
      };
      script = ''
        export XDG_RUNTIME_DIR="/run/user/$(id -u)"
        exec ${lib.getExe pkgs.jj-musubi} daemon
      '';
    };

    # Pin the flake registry's `nixpkgs` to the system's nixpkgs so ephemeral
    # `nix run nixpkgs#...` invocations resolve to the already-cached rev.
    nix.registry.nixpkgs.flake = inputs.nixpkgs;

    # Allow hermes to trigger a NixOS switch strictly from GitHub's `main`
    # branch without sudo or root access: nothing deploys until merged.
    systemd.services.yorgos-deploy = {
      description = "Deploy Yorgos NixOS configuration from github:wonrax/dotfiles#yorgos";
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
        StateDirectory = "yorgos-deploy";
        StateDirectoryMode = "0755";
      };
      script = ''
        set -euo pipefail
        log="/var/lib/yorgos-deploy/last.log"
        {
          echo "=== yorgos-deploy started $(date -Is) ==="
          ${config.system.build.nixos-rebuild}/bin/nixos-rebuild switch \
            --flake github:wonrax/dotfiles#yorgos \
            --refresh
          echo "=== yorgos-deploy finished $(date -Is) ==="
        } 2>&1 | tee "$log"
      '';
    };

    security.polkit.enable = true;
    security.polkit.extraConfig = ''
      polkit.addRule(function(action, subject) {
        if (
          action.id == "org.freedesktop.systemd1.manage-units" &&
          action.lookup("unit") == "yorgos-deploy.service" &&
          action.lookup("verb") == "start" &&
          subject.user == "hermes"
        ) {
          return polkit.Result.YES;
        }
      });
    '';

    networking.firewall.interfaces.tailscale0.allowedTCPPorts = [
      9119
      watchBridgePort
      # finance-lab/server.py in the agent workspace, launched on demand.
      8765
    ];

    services.hermes-agent = {
      enable = true;
      addToSystemPackages = true;
      package = common.package;
      extraPlugins = common.extraPlugins;

      # The standalone dashboard backend is deprecated; the gateway serves the
      # Webapp itself (settings.webapp below).
      backend.mode = "none";

      environmentFiles = [
        envFile
        "/var/lib/hermes/mac-node.env"
      ];

      # Home channel = where cron results and cross-platform messages land.
      # /sethome persists these same vars into $HERMES_HOME/.env, but nix
      # regenerates that file on every deploy — declare them here instead.
      # Points at the "Life" forum topic; drop THREAD_ID and use "653083546"
      # for DMs instead.
      environment = {
        TELEGRAM_HOME_CHANNEL = telegramGroupId;
        TELEGRAM_HOME_CHANNEL_THREAD_ID = "1";
        TELEGRAM_HOME_CHANNEL_NAME = "Life";
      };

      extraPackages = common.extraPackages ++ [
        config.nix.package
        pkgs.chromium
        ghApp
      ];
      mcpServers = common.mcpServers;

      workingDirectory = "/var/lib/hermes/workspace";
      documents = {
        "dreamer/python-with-source.sh" = ../../../home/hermes/python-with-source.sh;
        "dreamer/run.sh" = ../../../home/hermes/dreamer-run.sh;
        "dreamer/test_memory_schema_compat.py" = ../../../home/hermes/test_memory_schema_compat.py;
      };

      settings = lib.recursiveUpdate common.settings {
        dashboard.public_url = dashboardUrl;
        # The gateway's own Webapp, replacing the deprecated dashboard backend.
        # Wildcard rather than the Tailscale IP so a gateway that starts before
        # tailscaled still binds; the firewall only opens 9119 on tailscale0,
        # and any non-loopback bind requires the HERMES_DASHBOARD_BASIC_AUTH_*
        # sign-in that hermes-agent already loads from dashboardAuthFile.
        webapp = {
          enabled = true;
          host = "0.0.0.0";
          port = 9119;
        };
        # NixOS can't run Hermes's dynamically-linked pm Chromium (exit 127 under
        # stub-ld); point browser_exec at NixOS's pkgs.chromium instead.
        browser.executable_path = "${pkgs.chromium}/bin/chromium";
        # Hermes's media delivery denylist blocks /var/lib, which collides with
        # this NixOS service's home/workspace under /var/lib/hermes and silently
        # drops MEDIA: attachments. Allowlist workspace + scratch explicitly.
        gateway.media_delivery_allow_dirs = [
          "/var/lib/hermes/workspace"
          "/var/lib/hermes/.hermes/cache/scratch"
        ];
        # Shared agent skills, copied into the store: the hermes system user
        # can't see the home-manager ~/.agents link.
        skills.external_dirs = [
          "${../../../.config/agents/skills}"
          "${pkgs.jj-musubi}/share/jj-musubi/skills"
        ];
        # Deliver cron output as-is, without the "Cronjob Response: <name>
        # (job_id: ...)" header and "To stop or manage this job" footer.
        cron.wrap_response = false;
        mcp_servers.chauffeur = null;
        # hermes-mac on chauffeur is disabled, so drop the A2A peer (the module
        # deep-merges config.yaml, hence the explicit null).
        a2a_agents.chauffeur = null;

        telegram = {
          # Yorgos reaches api.telegram.org directly; clear the proxy that the
          # Pumpkin deployment needed (config.yaml is deep-merged). Empty, not
          # null: v1.0.4 bridges the key with str(), so null becomes
          # "http://none" and every Telegram request fails DNS.
          proxy_url = "";
          # The module deep-merges config.yaml, so a removed key lingers on
          # disk; clear the old per-group model override explicitly.
          channel_overrides = null;
          # The Mac bot that owned topic 3 is gone: answer in every topic, each
          # with its own session. null clears the old list from config.yaml.
          allowed_topics = null;
          # Keys are Telegram forum topic IDs.
          channel_prompts = {
            "1" = ''
              This is the "Life" topic. You are the always-on assistant and
              coordinator: planning, reminders, research, accountability,
              and day-to-day life admin belong here. Local terminal commands
              run on yorgos (the user's Hetzner server), not on Pumpkin.
            '';

          };
        };
      };
    };
  };
}
