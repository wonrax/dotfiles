{
  config,
  pkgs,
  lib,
  ...
}:
let
  cfg = config.services.pumpkin-moltis;
  telegramOwnerId = "653083546";
  yorgosProxy = "http://100.77.117.63:18888";
  localProxyPort = 18889;
  localProxy = "http://127.0.0.1:${toString localProxyPort}";
  moltisPort = 9119;
  watchBridgePort = 8788;
  stateDir = "/var/lib/moltis";
  configDir = "${stateDir}/config";
  dataDir = "${stateDir}/data";
  workspaceDir = "${stateDir}/workspace";
  noProxy = "127.0.0.1,localhost,100.64.0.0/10,pumpkin,yorgos";

  moneyloverMcp = import ../../../home/hermes/moneylover-mcp.nix { inherit pkgs; };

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

  dreamerBin = pkgs.writeShellApplication {
    name = "moltis-dreamer";
    runtimeInputs = [ pkgs.python3 ];
    text = ''
      export MOLTIS_DATA_DIR="${dataDir}"
      export MOLTIS_WORKSPACE_DIR="${workspaceDir}"
      export DREAMER_ROOT="${workspaceDir}/dreamer"
      export DREAMER_PROFILE_CAP="12000"
      exec python3 ${./dreamer.py} "$@"
    '';
  };

  sessionMaintenanceBin = pkgs.writeShellApplication {
    name = "moltis-session-maintenance";
    runtimeInputs = [ pkgs.python3 ];
    text = ''
      export MOLTIS_DATA_DIR="${dataDir}"
      export MOLTIS_CONFIG_DIR="${configDir}"
      export SESSION_MAINT_STATE_FILE="${stateDir}/session-maintenance/state.json"
      export MOLTIS_RPC_URL="http://127.0.0.1:${toString moltisPort}/api/rpc"
      export MOLTIS_API_KEY_PATH="${stateDir}/watch-bridge/moltis-api.key"
      export IDLE_COMPACT_AFTER_SECS="3600"
      export IDLE_COMPACT_MIN_TOKENS="100000"
      exec python3 ${./session-maintenance.py} "$@"
    '';
  };

  # Bridges whisper.cpp CLI to Moltis's WhisperCliStt expectations:
  # 1) transcodes Telegram OGG/Opus (or any audio) to 16 kHz mono PCM WAV via ffmpeg
  # 2) runs whisper-cli -oj writing JSON to a temp file (whisper-cli doesn't print JSON to stdout)
  # 3) normalizes the JSON onto stdout matching Moltis's WhisperCliResponse schema
  whisperCliWrapper = pkgs.writeShellApplication {
    name = "whisper-cli-moltis";
    runtimeInputs = with pkgs; [
      whisper-cpp
      ffmpeg-headless
      python3
      coreutils
    ];
    text = ''
      set -euo pipefail
      model=""
      input=""
      lang="auto"
      while [ "$#" -gt 0 ]; do
        case "$1" in
          -m) model="$2"; shift 2 ;;
          -f) input="$2"; shift 2 ;;
          -l) lang="$2"; shift 2 ;;
          -oj|--no-prints) shift ;;
          *) shift ;;
        esac
      done
      if [ -z "$model" ] || [ -z "$input" ]; then
        echo "whisper-cli-moltis: missing -m or -f" >&2
        exit 2
      fi
      tmpdir="$(mktemp -d)"
      trap 'rm -rf "$tmpdir"' EXIT
      cd "$tmpdir"
      wav="$tmpdir/audio.wav"
      out_prefix="$tmpdir/out"
      ffmpeg -nostdin -loglevel error -y -i "$input" -ar 16000 -ac 1 -c:a pcm_s16le "$wav"
      whisper-cli -m "$model" -f "$wav" -l "$lang" -oj -of "$out_prefix" --no-prints >/dev/null 2>&1
      python3 - "''${out_prefix}.json" <<'PY'
      import json, sys
      raw = json.loads(open(sys.argv[1], encoding="utf-8").read())
      out = {
          "result": {"language": (raw.get("result") or {}).get("language")},
          "transcription": [
              {"text": str(seg.get("text", ""))}
              for seg in (raw.get("transcription") or [])
              if isinstance(seg, dict)
          ],
      }
      print(json.dumps(out, ensure_ascii=False))
      PY
    '';
  };

  gitConfigFile = pkgs.writeText "moltis-gitconfig" ''
    [user]
    	name = robot-wrx-sh[bot]
    	email = 265717431+robot-wrx-sh[bot]@users.noreply.github.com
  '';

  jjConfigFile = pkgs.writeText "moltis-jj-config.toml" ''
    #:schema https://docs.jj-vcs.dev/latest/config-schema.json

    [user]
    name = "robot-wrx-sh[bot]"
    email = "265717431+robot-wrx-sh[bot]@users.noreply.github.com"
  '';

  moltisConfig = (pkgs.formats.toml { }).generate "moltis.toml" {
    # Local tinyproxy forwards only api.telegram.org via yorgos; everything else goes direct.
    upstream_proxy = localProxy;

    server = {
      bind = "0.0.0.0";
      port = moltisPort;
      open_browser = "never";
      external_url = "http://pumpkin:${toString moltisPort}";
    };

    tls = {
      enabled = false;
    };

    auth = {
      disabled = false;
      # Keep password/passkey auth without requiring manual vault unlock after reboot.
      vault_enabled = false;
    };

    graphql = {
      enabled = true;
    };

    identity = {
      name = "Moltis";
    };

    user = {
      name = "Wonrax";
      timezone = "Asia/Ho_Chi_Minh";
    };

    models = {
      "gemini-4-neon".context_window = 262144;
      "gemini-4-argon".context_window = 262144;
      "google/gemini-4-argon".context_window = 262144;
      "openai/gpt-6.2-sol".context_window = 262144;
      "gpt-6.2-sol".context_window = 262144;
      "claude-opus-4.6".context_window = 262144;
      "claude-opus-4.7".context_window = 262144;
      "claude-opus-4.8".context_window = 262144;
    };

    providers = {
      offered = [
        "github-copilot"
        "openrouter"
        "openai-codex"
        "opencode-zen"
      ];
      github-copilot = {
        enabled = true;
        models = [ "gemini-4-neon" ];
        # Keep Telegram /model inline keyboard under Telegram's 100-button limit.
        fetch_models = false;
      };
      openrouter = {
        enabled = true;
        api_key = "\${OPENROUTER_API_KEY}";
        fetch_models = false;
        models = [
          "openai/gpt-6.2-sol"
          "deepseek/deepseek-v4.1-flash-1214"
          "deepseek/deepseek-v4-pro"
          "google/gemini-4-neon"
          "google/gemini-4-argon"
          "anthropic/claude-opus-4.8"
        ];
      };
      openai-codex = {
        enabled = true;
        fetch_models = false;
      };
      opencode-zen = {
        enabled = true;
        api_key = "\${OPENCODE_GO_API_KEY}";
        fetch_models = false;
        models = [
          "gemini-4-argon"
          "gemini-4-neon"
          "deepseek-v4.1-flash"
          "deepseek-v4-pro"
          "gpt-6.2-sol"
        ];
      };
    };

    failover = {
      enabled = true;
      fallback_models = [
        "openrouter::openai/gpt-6.2-sol"
        "opencode-zen::gemini-4-argon"
      ];
    };

    chat = {
      reasoning_default = "medium";
      message_queue_mode = "followup";
      prompt_memory_mode = "frozen-at-session-start";
      workspace_file_max_chars = 32000;
      priority_models = [
        "gemini-4-neon"
        "openai/gpt-6.2-sol"
      ];
      compaction = {
        mode = "structured";
        threshold_percent = 0.75;
        protect_tail_min = 10;
        # With 256k capped context windows, 0.15 keeps ~29.5k tokens (and >=10 msgs) verbatim.
        tail_budget_ratio = 0.15;
        show_settings_hint = false;
      };
    };

    memory = {
      style = "hybrid";
      agent_write_mode = "hybrid";
      # Keep USER.md frontmatter stable; resident user profile lives in AGENTS.md
      # and is maintained by the 03:30 dreamer.
      user_profile_write_mode = "explicit-only";
      backend = "builtin";
      # Disable RAG, vector embeddings, and automatic pre-turn chunk injection.
      disable_rag = true;
      llm_reranking = false;
      session_export = "off";
      # The 03:30 dreamer cron handles daily consolidation; disable per-5-turn extraction.
      auto_extract_interval = 0;
      enable_prefetch = false;
      enable_session_summary = false;
    };

    heartbeat = {
      enabled = false;
    };

    voice = {
      tts = {
        enabled = false;
      };
      stt = {
        enabled = true;
        provider = "whisper-cli";
        providers = [ "whisper-cli" ];
        whisper_cli = {
          enabled = true;
          binary_path = "${whisperCliWrapper}/bin/whisper-cli-moltis";
          model_path = "${dataDir}/models/ggml-base-q5_1.bin";
        };
      };
    };

    tools = {
      agent_timeout_secs = 600;
      agent_max_iterations = 35;
      max_tool_result_bytes = 20000;

      exec = {
        default_timeout_secs = 60;
        max_output_bytes = 20000;
        approval_mode = "never";
        security_level = "permissive";
        host = "local";
        sandbox = {
          # Run commands directly on host and avoid probing podman on every web request.
          mode = "off";
          backend = "restricted-host";
        };
      };

      fs = {
        workspace_root = workspaceDir;
        require_approval = false;
      };

      web = {
        fetch = {
          enabled = true;
          max_chars = 16000;
        };
        firecrawl = {
          enabled = true;
          api_key = "\${FIRECRAWL_API_KEY}";
          web_fetch_fallback = true;
        };
      };

      browser = {
        enabled = true;
        headless = true;
        chrome_path = "${pkgs.chromium}/bin/chromium";
        max_instances = 1;
      };
    };

    skills = {
      enabled = true;
      search_paths = [
        "${../../../.config/agents/skills}"
        "${pkgs.jj-musubi}/share/jj-musubi/skills"
      ];
      enable_self_improvement = true;
      disabled_bundled_categories = [
        "apple"
        "audio"
        "autonomous-ai-agents"
        "creative"
        "data-science"
        "devops"
        "dogfood"
        "email"
        "gaming"
        "github"
        "media"
        "messaging"
        "mlops"
        "note-taking"
        "productivity"
        "research"
        "smart-home"
        "social-media"
        "software-development"
      ];
    };

    mcp = {
      request_timeout_secs = 30;
      servers = {
        ticktick = {
          transport = "streamable-http";
          url = "https://mcp.ticktick.com";
          enabled = true;
          headers = {
            Authorization = "Bearer \${TICKTICK_MCP_TOKEN}";
          };
        };
        moneylover = {
          transport = "stdio";
          command = "${moneyloverMcp}/bin/moneylover-mcp";
          args = [ ];
          enabled = true;
          env = {
            EMAIL = "\${MONEYLOVER_EMAIL}";
            PASSWORD = "\${MONEYLOVER_PASSWORD}";
            MONEYLOVER_MCP_DISABLE_ENV_FILE = "1";
          };
        };
      };
    };

    channels = {
      offered = [ "telegram" ];
      telegram.pumpkin = {
        token = "\${TELEGRAM_BOT_TOKEN}";
        dm_policy = "allowlist";
        allowlist = [ telegramOwnerId ];
        operators = [ telegramOwnerId ];
        group_policy = "allowlist";
        group_allowlist = [ ];
        mention_mode = "always";
        # Allowlist-gated private bot: opt in to MCP & trusted tools on Telegram.
        untrusted_audience = "trusted";
        untrusted_tools = "policy";
        stream_mode = "edit_in_place";
        stream_notify_on_complete = true;
        otp_self_approval = false;
        # Do not pin `model` here: channel-level model overrides /model switches on every turn.
        # New sessions inherit the top model from chat.priority_models (gemini-4-neon).
      };
    };
  };

  extraPackages =
    (with pkgs; [
      gh
      git
      jujutsu
      nodejs
      python3
      chromium
      ripgrep
      fd
      jq
      curl
      sqlite
      bash
      coreutils
    ])
    ++ [
      config.nix.package
      pkgs.moltis
      ghApp
      dreamerBin
    ];

  moneyloverSyncAlert = pkgs.writeShellApplication {
    name = "moneylover-sync-alert";
    runtimeInputs = with pkgs; [
      systemd
      python3
    ];
    text = ''
      set -euo pipefail
      snippet="$(journalctl -u moneylover-sync.service -n 15 --no-pager -o cat || true)"
      python3 - "$snippet" <<'PY'
      import json, os, sys, urllib.request

      token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
      if not token:
          sys.exit(0)
      snippet = sys.argv[1].strip()[-3200:]
      text = f"moneylover-sync failed on pumpkin:\n\n{snippet}"
      payload = json.dumps({
          "chat_id": "${telegramOwnerId}",
          "text": text,
      }).encode("utf-8")
      opener = urllib.request.build_opener(
          urllib.request.ProxyHandler({"https": "${yorgosProxy}", "http": "${yorgosProxy}"})
      )
      req = urllib.request.Request(
          f"https://api.telegram.org/bot{token}/sendMessage",
          data=payload,
          headers={"Content-Type": "application/json"},
          method="POST",
      )
      with opener.open(req, timeout=15) as resp:
          resp.read()
      PY
    '';
  };
in
{
  options.services.pumpkin-moltis.enable = lib.mkEnableOption "Moltis AI agent gateway on Pumpkin";

  config = lib.mkIf cfg.enable {
    users.groups.moltis = { };
    users.users.moltis = {
      isSystemUser = true;
      group = "moltis";
      home = stateDir;
      createHome = true;
      shell = pkgs.bash;
    };

    environment.systemPackages = [
      pkgs.moltis
      ghApp
      dreamerBin
      sessionMaintenanceBin
    ];

    systemd.tmpfiles.rules = [
      "d ${stateDir} 0750 moltis moltis -"
      "d ${configDir} 0700 moltis moltis -"
      "d ${dataDir} 0750 moltis moltis -"
      "d ${dataDir}/memory 0700 moltis moltis -"
      "d ${dataDir}/models 0750 moltis moltis -"
      "d ${dataDir}/skills 0750 moltis moltis -"
      "d ${workspaceDir} 0750 moltis moltis -"
      "d ${workspaceDir}/dreamer 0700 moltis moltis -"
      "d ${workspaceDir}/watch-bridge 0700 moltis moltis -"
      "d ${stateDir}/watch-bridge 0700 moltis moltis -"
      "d ${stateDir}/session-maintenance 0700 moltis moltis -"
      "d ${stateDir}/secrets 0700 moltis moltis -"
      "d ${stateDir}/secrets/github-app 0700 moltis moltis -"
      "d ${stateDir}/.local 0750 moltis moltis -"
      "d ${stateDir}/.local/bin 0750 moltis moltis -"
      "d ${stateDir}/.config 0750 moltis moltis -"
      "d ${stateDir}/.config/jj 0750 moltis moltis -"
    ];

    systemd.services.moltis = {
      description = "Moltis personal AI gateway";
      wantedBy = [ "multi-user.target" ];
      after = [
        "network-online.target"
        "tailscaled.service"
        "opnix-secrets.service"
        "tinyproxy.service"
      ];
      wants = [
        "network-online.target"
        "opnix-secrets.service"
        "tinyproxy.service"
      ];
      restartTriggers = [
        moltisConfig
        ghApp
        dreamerBin
      ];
      path = extraPackages;
      environment = {
        HOME = stateDir;
        MOLTIS_CONFIG_DIR = configDir;
        MOLTIS_DATA_DIR = dataDir;
        MOLTIS_SHARE_DIR = "${pkgs.moltis}/share/moltis";
        MOLTIS_NO_TLS = "true";
        MOLTIS_SECRETS_DIR = "${stateDir}/secrets";
        GH_APP_KEY_PATH = config.services.onepassword-secrets.secretPaths.githubAppPrivateKey;
        # Teloxide bundles reqwest 0.11 and ignores moltis.toml upstream_proxy;
        # pointing HTTPS_PROXY at the local splitting tinyproxy routes only
        # api.telegram.org via yorgos while everything else connects directly.
        HTTP_PROXY = localProxy;
        HTTPS_PROXY = localProxy;
        http_proxy = localProxy;
        https_proxy = localProxy;
        NO_PROXY = noProxy;
        no_proxy = noProxy;
      };
      preStart = ''
        install -m 0600 ${moltisConfig} ${configDir}/moltis.toml
        install -m 0644 ${gitConfigFile} ${stateDir}/.gitconfig
        install -m 0644 ${jjConfigFile} ${stateDir}/.config/jj/config.toml
        ln -sfn ${dreamerBin}/bin/moltis-dreamer ${workspaceDir}/dreamer/run.sh

        # Expose Nix-managed skills directly inside data/skills so gateway and CLI discover them.
        for skill_dir in ${../../../.config/agents/skills}/* ${pkgs.jj-musubi}/share/jj-musubi/skills/*; do
          [ -f "$skill_dir/SKILL.md" ] || continue
          ln -sfn "$skill_dir" "${dataDir}/skills/$(basename "$skill_dir")"
        done

        # Keep GitHub Copilot OAuth token in sync with opnix COPILOT_GITHUB_TOKEN
        # without clobbering other stored OAuth providers (e.g. openai-codex).
        if [ -n "''${COPILOT_GITHUB_TOKEN:-}" ]; then
          ${pkgs.python3}/bin/python3 - <<'PY'
        import json, os, pathlib

        path = pathlib.Path("${configDir}/oauth_tokens.json")
        data = json.loads(path.read_text()) if path.exists() else {}
        tok = os.environ["COPILOT_GITHUB_TOKEN"].strip()
        if data.get("github-copilot", {}).get("access_token") != tok:
            data["github-copilot"] = {"access_token": tok, "expires_at": None}
            tmp = path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(data, indent=2) + "\n")
            tmp.chmod(0o600)
            tmp.replace(path)
        PY
        fi

        # Wait briefly for Telegram egress via local tinyproxy so initial GetMe doesn't fail on boot.
        for _ in $(seq 1 10); do
          ${pkgs.curl}/bin/curl -sS --max-time 3 --proxy ${localProxy} -o /dev/null https://api.telegram.org && break
          sleep 1
        done

        ${pkgs.moltis}/bin/moltis config check --config-dir ${configDir} --data-dir ${dataDir}
      '';
      serviceConfig = {
        User = "moltis";
        Group = "moltis";
        WorkingDirectory = workspaceDir;
        EnvironmentFile = [
          "-${config.services.onepassword-secrets.secretPaths.hermesAgentEnv}"
        ];
        ExecStart = "${pkgs.moltis}/bin/moltis gateway --config-dir ${configDir} --data-dir ${dataDir} --share-dir ${pkgs.moltis}/share/moltis --bind 0.0.0.0 --port ${toString moltisPort} --no-tls --no-open-browser";
        Restart = "on-failure";
        RestartSec = 5;
        # Prepend ~/.local/bin so copied tools like diffui-serve stay reachable.
        Environment = [
          "PATH=${stateDir}/.local/bin:${lib.makeBinPath extraPackages}:/run/current-system/sw/bin"
        ];
      };
    };

    systemd.services.moltis-watch-bridge = {
      description = "Tailscale HTTP bridge for Apple Shortcuts -> Moltis";
      wantedBy = [ "multi-user.target" ];
      after = [
        "network-online.target"
        "tailscaled.service"
        "opnix-secrets.service"
        "moltis.service"
      ];
      wants = [
        "network-online.target"
        "opnix-secrets.service"
        "moltis.service"
      ];
      environment = {
        HOME = stateDir;
        MOLTIS_DATA_DIR = dataDir;
        WATCH_BRIDGE_HOST = "0.0.0.0";
        WATCH_BRIDGE_PORT = toString watchBridgePort;
        WATCH_BRIDGE_WORKSPACE = workspaceDir;
        WATCH_BRIDGE_MOLTIS_RPC_URL = "http://127.0.0.1:${toString moltisPort}/api/rpc";
        WATCH_BRIDGE_MOLTIS_API_KEY_PATH = "${stateDir}/watch-bridge/moltis-api.key";
        WATCH_BRIDGE_TG_CHAT_ID = telegramOwnerId;
        WATCH_BRIDGE_TG_THREAD_ID = "";
        WATCH_BRIDGE_TG_ACCOUNT_ID = "pumpkin";
        WATCH_BRIDGE_TG_PROXY_URL = yorgosProxy;
      };
      preStart = ''
        key_file="${stateDir}/watch-bridge/moltis-api.key"
        if [ ! -s "$key_file" ]; then
          # Wait briefly for moltis.db to exist, then mint a dedicated bridge API key.
          for _ in $(seq 1 15); do
            [ -f "${dataDir}/moltis.db" ] && break
            sleep 1
          done
          raw="$(${pkgs.moltis}/bin/moltis auth create-api-key \
            --config-dir ${configDir} \
            --data-dir ${dataDir} \
            --label watch-bridge \
            --scopes operator.read,operator.write 2>&1 || true)"
          key="$(printf '%s\n' "$raw" | ${pkgs.gnugrep}/bin/grep -oE 'mk_[A-Za-z0-9_-]+' | head -n1 || true)"
          if [ -n "$key" ]; then
            umask 077
            printf '%s\n' "$key" > "$key_file"
          fi
        fi
      '';
      serviceConfig = {
        User = "moltis";
        Group = "moltis";
        WorkingDirectory = workspaceDir;
        EnvironmentFile = [
          "-${config.services.onepassword-secrets.secretPaths.hermesAgentEnv}"
        ];
        ExecStart = "${pkgs.python3}/bin/python3 ${./watch-bridge.py}";
        Restart = "on-failure";
        RestartSec = 5;
      };
    };

    systemd.services.moneylover-sync = {
      description = "Hourly deterministic read-only Money Lover finance sync";
      after = [
        "network-online.target"
        "opnix-secrets.service"
      ];
      wants = [
        "network-online.target"
        "opnix-secrets.service"
      ];
      onFailure = [ "moneylover-sync-alert.service" ];
      path = [
        config.nix.package
        pkgs.git
        pkgs.nodejs
        pkgs.python3
        pkgs.bash
        pkgs.coreutils
      ];
      environment = {
        HOME = stateDir;
        MOLTIS_CONFIG_DIR = configDir;
      };
      serviceConfig = {
        Type = "oneshot";
        User = "moltis";
        Group = "moltis";
        WorkingDirectory = "${workspaceDir}/code/finance";
        EnvironmentFile = [
          "-${config.services.onepassword-secrets.secretPaths.hermesAgentEnv}"
        ];
        ExecStart = "${config.nix.package}/bin/nix develop -c python3 ${workspaceDir}/code/finance/sync_moneylover.py";
      };
    };

    # Local loopback-only splitting proxy so ONLY api.telegram.org egresses via
    # yorgos while LLM providers, MCP servers, and web tools connect directly.
    services.tinyproxy = {
      enable = true;
      settings = {
        Listen = "127.0.0.1";
        Port = localProxyPort;
        Allow = [ "127.0.0.1" ];
        ConnectPort = 443;
        Timeout = 180;
        DisableViaHeader = "Yes";
        Upstream = [
          ''http 100.77.117.63:18888 "api.telegram.org"''
          ''none "."''
        ];
      };
    };

    systemd.timers.moneylover-sync = {
      description = "Run Money Lover finance sync every hour";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "5min";
        OnUnitActiveSec = "1h";
        Persistent = true;
      };
    };

    systemd.services.moltis-idle-compact = {
      description = "Compact Moltis Telegram sessions idle >= 1h with >= 100k tokens";
      after = [
        "moltis.service"
        "moltis-watch-bridge.service"
      ];
      wants = [ "moltis.service" ];
      serviceConfig = {
        Type = "oneshot";
        User = "moltis";
        Group = "moltis";
        ExecStart = "${lib.getExe sessionMaintenanceBin} idle-compact";
      };
    };

    systemd.timers.moltis-idle-compact = {
      description = "Check Moltis sessions for idle compaction every 10 minutes";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "10min";
        OnUnitActiveSec = "10min";
      };
    };

    systemd.services.moltis-daily-reset = {
      description = "Rotate active Moltis Telegram sessions daily at 04:00 (preserving history)";
      after = [
        "moltis.service"
        "moltis-watch-bridge.service"
      ];
      wants = [ "moltis.service" ];
      serviceConfig = {
        Type = "oneshot";
        User = "moltis";
        Group = "moltis";
        ExecStart = "${lib.getExe sessionMaintenanceBin} daily-reset";
      };
    };

    systemd.timers.moltis-daily-reset = {
      description = "Daily 04:00 Asia/Ho_Chi_Minh Telegram session rotation";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = "*-*-* 04:00:00 Asia/Ho_Chi_Minh";
        Persistent = false;
      };
    };

    systemd.services.moneylover-sync-alert = {
      description = "Send Telegram alert when moneylover-sync fails";
      serviceConfig = {
        Type = "oneshot";
        User = "moltis";
        Group = "moltis";
        SupplementaryGroups = [ "systemd-journal" ];
        EnvironmentFile = [
          "-${config.services.onepassword-secrets.secretPaths.hermesAgentEnv}"
        ];
        ExecStart = lib.getExe moneyloverSyncAlert;
      };
    };

    networking.firewall.interfaces.tailscale0.allowedTCPPorts = [
      moltisPort
      watchBridgePort
    ];
  };
}
