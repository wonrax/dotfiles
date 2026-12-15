{
  inputs,
  pkgs,
  unstablePkgs,
  lib,
}:
let
  sessionResetPolicyPlugin = pkgs.fetchFromGitHub {
    owner = "fastfinge";
    repo = "hermes-session-reset-policy";
    name = "hermes-session-reset-policy";
    rev = "91a92d380675de2ab1030184c58a425183097259";
    hash = "sha256-zvtlRhal9CZA2ro8JYKWdld+ZpoAJsUHVoKkjYw1LNo=";
  };
  # Model provider that runs turns on the Claude subscription through the
  # `claude` CLI (in extraPackages). The plugin lives in a subdirectory of the
  # monorepo, and extraPlugins wants plugin.yaml at the package root.
  claudeSubscriptionPlugin =
    let
      src = pkgs.fetchFromGitHub {
        owner = "NousResearch";
        repo = "hermes-official-plugins";
        rev = "a42a3b2208a9ea3ab20e9a48b9878ed18a51f9d2"; # directsdk 0.5.5
        hash = "sha256-Ucxb2vBuHJaYNPhECFtB0U/ioE34E3qocgNnpD1/Zl4=";
      };
    in
    pkgs.runCommand "claude-subscription-directsdk" { } ''
      cp -R ${src}/claude-subscription-directsdk $out
    '';
  # Copilot left core in v0.23 and ships as a labs plugin: providers `copilot`
  # (Copilot API, `hermes auth add copilot` device login) and `copilot-acp`.
  # Not in extraPlugins: core's left-core migration only counts
  # $HERMES_HOME/plugins/github-copilot as installed and otherwise tries to
  # fetch it from GitHub, so hosts link it under that exact name.
  githubCopilotPlugin =
    let
      src = pkgs.fetchFromGitHub {
        owner = "NousResearch";
        repo = "hermes-labs-plugins";
        rev = "2a204a70f100aca836fac8aa4f628e2705fa5d94"; # github-copilot 1.0.2
        hash = "sha256-vKo+ZviPHyCB3pZB76UjBdqyQg2iplX7f1MxkE9od6k=";
      };
    in
    pkgs.runCommand "github-copilot" { } ''
      cp -R ${src}/github-copilot $out
    '';
  # Hermes only supports a skills *denylist* (skills.disabled), so emulate a
  # whitelist: enumerate the bundled and optional catalogs at eval time and
  # disable every skill except these, which are the agent's own consolidated
  # skills in $HERMES_HOME/skills plus the ones this repo ships through
  # skills.external_dirs. New upstream skills are therefore disabled by
  # default; skills the agent creates later stay enabled. Declared skill
  # names can differ from folder names.
  keptSkills = [
    "agent-bot-identity-github-app"
    "kobo-koreader"
    "memory-dreamer"
    "personal-finance-analysis"
    "ticktick-workspace"
    "context-engineering"
    "human-writing"
    "jj-musubi"
    "page-design"
  ];
  # Agent-created skills in $HERMES_HOME/skills that the Moltis-era
  # consolidation folded into keptSkills, and copies of skills dropped from
  # older catalogs. Listed by name because they live in mutable state.
  # (`hermes-agent` stays: Hermes treats it as essential and ignores a disable.)
  retiredAgentSkills = [
    "airtable"
    "apple-shortcuts-hermes-bridge"
    "ascii-art"
    "audiocraft-audio-generation"
    "blogwatcher"
    "box"
    "comfyui"
    "design-md"
    "docx"
    "email-inbox-triage"
    "evaluating-llms-harness"
    "excalidraw"
    "gear-buying-research"
    "gif-search"
    "github-auth"
    "github-issues"
    "github-pr-workflow"
    "github-repo-management"
    "google-workspace"
    "health-symptom-research"
    "heartmula"
    "hermes-agent-skill-authoring"
    "hermes-cron-authoring"
    "hermes-cron-troubleshooting"
    "hermes-gateway-troubleshooting"
    "huggingface-hub"
    "inspecting-hermes-desktop-dom"
    "interactive-learning-labs"
    "jupyter-live-kernel"
    "llama-cpp"
    "llm-wiki"
    "local-event-discovery"
    "manim-video"
    "mcp-integration-health"
    "meeting-action-items"
    "node-inspect-debugger"
    "notion"
    "openhue"
    "p5js"
    "personal-reflection-conversations"
    "petdex"
    "polymarket"
    "powerpoint"
    "pretext"
    "python-debugpy"
    "research-paper-writing"
    "segment-anything-model"
    "serving-llms-vllm"
    "simplify-code"
    "sketch"
    "software-behavior-research"
    "songsee"
    "teams-meeting-pipeline"
    "weekly-review-planning"
    "weights-and-biases"
    "xlsx"
    "yuanbao"
  ];
  # Retained from Pumpkin's .bundled_manifest after upstream catalog removals.
  legacyBundledSkills = [
    "merge-reconciler"
    "touchdesigner-mcp"
    "github-code-review"
    "github-issue-to-pr"
    "nano-pdf"
    "ocr-and-documents"
    "session-librarian"
    "plan"
    "github/codebase-inspection"
    "research/blocked-page-recovery"
    "web/blocked-page-recovery"
    "software-development/codebase-inspection"
    "autonomous-ai-agents/computer-use"
    "software-development/dogfood"
  ];
  hermesPkgs = inputs.hermes-agent.inputs.nixpkgs.legacyPackages.${pkgs.stdenv.hostPlatform.system};
  pmPackages = lib.filterAttrs (_: lib.isDerivation) (
    hermesPkgs.callPackage "${inputs.hermes-agent}/nix/pm-packages.nix" { }
  );
  hermesBasePackage =
    (hermesPkgs.callPackage "${inputs.hermes-agent}/nix/hermes-agent.nix" {
      # NousResearch/hermes-agent#150967 (open): pnpm's macOS clone probe
      # leaves an empty v11/links in the store, so the pnpm-deps hash only
      # matches on Linux. Drop once that lands in a tag.
      callPackage = lib.callPackageWith (
        hermesPkgs
        // {
          fetchPnpmDeps =
            args:
            hermesPkgs.fetchPnpmDeps (
              args
              // {
                preFixup = (args.preFixup or "") + ''
                  rmdir "$storePath/v11/links" 2>/dev/null || true
                '';
              }
            );
        }
      );
      inherit (inputs.hermes-agent.inputs) uv2nix pyproject-nix pyproject-build-systems;
      inherit pmPackages;
      rev = inputs.hermes-agent.rev or null;
      version = "1.0.4";
      lastModified = inputs.hermes-agent.lastModified or null;
    }).override
      {
        # Deliberately slimmer than upstream packages.default (the "full"
        # variant with every integration): only the groups actually used.
        extraDependencyGroups = [
          "firecrawl"
          "messaging"
          "voice"
        ]
        ++ lib.optional pkgs.stdenv.isDarwin "computer-use";
      };

  # Import the Nix package from the ordinary input, then patch Python at build
  # time; importing a patched derivation would require Linux builds during
  # evaluation on macOS. Hermes puts its source root first during bootstrap,
  # so retain the complete Python source and bind the wrappers to that root.
  hermesPatched =
    hermesPkgs.runCommand "hermes-patched-src"
      {
        nativeBuildInputs = [ hermesPkgs.patch ];
      }
      ''
        cp -R ${hermesBasePackage.hermesNpmLib.pythonSrc} src
        chmod -R u+w src
        cd src
        # Idle compaction (PR #135759) is upstream since v1.0; its floor of
        # threshold_tokens × target_ratio lands near 40K (see compression below).
        # Upstream tells the agent to keep memory small and drop anything
        # stale within a week, which produced a pointer-only USER.md.
        patch -p1 < ${./memory-profile-prompts.patch}
        patch -p1 < ${./memory-matched-entry-schema.patch}
        # Finite turns (`chat -q`) resumed onto a messaging session (Telegram)
        # still stream via the platform StreamConsumer; don't skip already_sent
        # suppression there or the gateway delivers the final reply twice.
        patch -p1 < ${./finite-messaging-stream-dedup.patch}
        # v1.0.4 snapshots provider plugins with copytree + rename; Nix-store
        # sources are read-only, so the rename fails with EACCES and the
        # github-copilot provider never loads.
        patch -p1 < ${./plugin-snapshot-writable.patch}
        mkdir -p $out/${hermesBasePackage.python.sitePackages}
        cp -R . $out/${hermesBasePackage.python.sitePackages}
      '';

  hermesPackage =
    (hermesBasePackage.override {
      extraPythonPackages = [ hermesPatched ];
    }).overrideAttrs
      (old: {
        postFixup = (old.postFixup or "") + ''
          for executable in "$out"/bin/*; do
            wrapProgram "$executable" --set HERMES_PYTHON_SRC_ROOT \
              ${hermesPatched}/${hermesBasePackage.python.sitePackages} \
              --prefix PYTHONPATH : ${hermesPatched}/${hermesBasePackage.python.sitePackages}
          done
        '';
      });

  bundledSkills =
    let
      skillNames =
        prefix: dir: name:
        let
          text = lib.replaceStrings [ "\r\n" ] [ "\n" ] (builtins.readFile "${dir}/${name}/SKILL.md");
          frontmatter = lib.splitString "\n" (
            builtins.head (lib.splitString "\n---" (lib.removePrefix "---\n" text))
          );
          nameLine = lib.findFirst (line: lib.hasPrefix "name:" line) "name: ${name}" frontmatter;
          declaredName = lib.strings.trim (lib.removePrefix "name:" nameLine);
          unquotedName = lib.removeSuffix "'" (
            lib.removePrefix "'" (lib.removeSuffix "\"" (lib.removePrefix "\"" declaredName))
          );
        in
        [
          name
          unquotedName
        ]
        ++ lib.optional (!(lib.elem unquotedName keptSkills)) "${prefix}${name}";
      listSkills =
        prefix: dir:
        lib.flatten (
          lib.mapAttrsToList (
            name: type:
            if type != "directory" then
              [ ]
            else if builtins.pathExists "${dir}/${name}/SKILL.md" then
              skillNames prefix dir name
            else
              listSkills "${prefix}${name}/" "${dir}/${name}"
          ) (builtins.readDir dir)
        );
    in
    lib.unique (
      listSkills "" "${inputs.hermes-agent}/skills"
      ++ listSkills "" "${inputs.hermes-agent}/optional-skills"
      ++ legacyBundledSkills
      ++ retiredAgentSkills
    );
in
rec {
  package = hermesPackage;
  extraPackages = with pkgs; [
    gh
    jujutsu
    jj-musubi
    nodejs
    nix
    unstablePkgs.claude-code
  ];
  extraPlugins = [
    sessionResetPolicyPlugin
    claudeSubscriptionPlugin
  ];
  inherit sessionResetPolicyPlugin claudeSubscriptionPlugin githubCopilotPlugin;
  mcpServers = {
    ticktick = {
      url = "https://mcp.ticktick.com";
      headers.Authorization = "Bearer \${TICKTICK_MCP_TOKEN}";
    };

    moneylover = {
      # Build pinned dependencies and the auth-recovery patch at deploy time.
      command = "${import ./moneylover-mcp.nix { inherit pkgs; }}/bin/moneylover-mcp";
      args = [ ];
      env = {
        EMAIL = "\${MONEYLOVER_EMAIL}";
        PASSWORD = "\${MONEYLOVER_PASSWORD}";
        MONEYLOVER_MCP_DISABLE_ENV_FILE = "1";
      };
    };

  };
  settings = {
    telegram = {
      dm_policy = "allowlist";
      allow_from = [ "653083546" ];
      group_policy = "allowlist";
      group_allow_from = [ "653083546" ];
      group_allowed_chats = [ "-1003508166716" ];
      require_mention = false;
    };
    plugins.enabled = [
      "hermes-session-reset-policy"
      "a2a-platform"
    ];
    platform_toolsets = {
      cli = [
        "hermes-cli"
        "a2a"
      ]
      ++ builtins.attrNames mcpServers;
      telegram = [
        "hermes-telegram"
        "a2a"
      ]
      ++ builtins.attrNames mcpServers;
      a2a = [
        "hermes-cli"
        "a2a"
      ]
      ++ builtins.attrNames mcpServers;
    };
    # The module deep-merges config.yaml, so explicitly clear removed MCPs
    # and any OAuth mode left behind from an earlier TickTick configuration.
    mcp_servers.affine = null;
    mcp_servers.ticktick.auth = null;

    # Copilot subscription through the github-copilot plugin. It authenticates
    # from the `hermes auth add copilot` login in auth.json or a
    # COPILOT_GITHUB_TOKEN in the environment. The claude-subscription-directsdk
    # (CLAUDE_CODE_OAUTH_TOKEN) and openai-codex providers stay usable via
    # /model.
    model = {
      provider = "copilot";
      default = "gemini-4-hydrogen";
    };

    # Hermes has no chat-only effort knob. The per-model override keeps high
    # pinned to the primary, so fallbacks stay on the medium global; subagents
    # would otherwise inherit the parent's effort, so they're pinned back too.
    # Cron jobs on the primary still resolve to high unless the job pins its
    # own reasoning_effort.
    agent.reasoning_effort = "medium";
    agent.reasoning_overrides."gemini-4-hydrogen" = "high";
    delegation.reasoning_effort = "medium";

    # Tried in order when the primary is rate-limited, overloaded or
    # failing auth. The primary is benched until its declared reset time;
    # resets due sooner than min_switch_reset_seconds are waited out instead.
    fallback_providers = [
      {
        provider = "openrouter";
        model = "~deepseek/deepseek-flash-latest";
      }
      {
        provider = "opencode-go";
        model = "deepseek-v4.1-flash";
      }
      {
        provider = "claude-subscription-directsdk-experimental";
        model = "opus";
      }
    ];
    fallback.min_switch_reset_seconds = 600;

    # Tool output is most of a session's growth. These caps apply when a
    # result enters history, so they never rewrite the cached prefix.
    tool_budget.mcp_result_size_chars = 16000;
    tool_output.max_bytes = 20000;
    file_read_max_chars = 40000;

    # A follow-up sent mid-run joins after the next tool call instead of
    # interrupting the turn.
    display.busy_input_mode = "steer";

    # Memories carry timestamps too; give the model send-times to match.
    gateway.message_timestamps.enabled = true;

    # Nous Portal isn't used; guest mode still advertised the
    # manage_connections tool (~1.1k tokens) in every prompt.
    tools.connectors.enabled = false;
    nous.guest = false;

    # Backend for the web_search/web_extract tools. Auto-detect would pick
    # firecrawl anyway from FIRECRAWL_API_KEY (in the opnix envfile item),
    # but be explicit. The tools silently drop out of the model's schema
    # when the key is missing.
    web = {
      backend = "firecrawl";
      # Default 15000; the full page stays in cache/web for follow-up reads.
      extract_char_limit = 8000;
    };

    # Stream replies into the chat via progressive message edits (plain text
    # while streaming, MarkdownV2 on the final edit). Gateway streaming is
    # controlled by this top-level key; display.streaming is CLI-only.
    # Edits don't notify, so a reply whose preview was visible for 20s+ is
    # sent as a fresh message when it finishes.
    streaming = {
      enabled = true;
      fresh_final_after_seconds = 20;
    };

    display.platforms.telegram = {
      # Telegram's mobile-tuned platform default is "off"; "all" shows every
      # tool call with a short preview, accumulated into one edited bubble.
      tool_progress = "all";
      show_reasoning = false;
    };

    skills.disabled = lib.subtractLists keptSkills bundledSkills;
    # The 03:30 dreamer maintains skills, so turn off both automatic skill
    # writers: the every-10-iterations skill-review fork, and the weekly
    # curator that archives agent skills unused for 30 days (rarely used kept
    # skills like kobo-koreader would vanish).
    skills.creation_nudge_interval = 0;
    curator.enabled = false;

    # Built-in memory replaces the mem0 plugin used with openclaw
    memory = {
      memory_enabled = true;
      user_profile_enabled = true;
      # Defaults are 2200/1375 (~800/~500 tokens). Both files ride in every
      # system prompt in full, so this is a per-session token cost.
      memory_char_limit = 8000;
      # The dreamer keeps USER.md within this; its dreamer.py checks the
      # same number and refuses to run on a mismatch.
      user_char_limit = 12000;
      # The 03:30 dreamer cron reviews each day's sessions for memories, so
      # the per-10-turn background review fork is redundant.
      nudge_interval = 0;
    };

    # Core no longer applies this policy; the reset plugin checks the 4am
    # boundary on the next inbound message.
    session_reset = {
      mode = "daily";
      at_hour = 4;
    };

    # Upstream since v1.0 (was PR #135759): persisted transcript timestamps so idle detection
    # survives the watchdog reset, cache eviction, and gateway restarts.
    compression = {
      threshold = 0.75;
      # Compact at 196K whatever the model's window (the lower of this and
      # threshold × window wins), which also puts the idle-compaction floor
      # (threshold_tokens × target_ratio) near 40K. A model.context_length pin
      # can't do this: v1 drops it after /model or on another route.
      threshold_tokens = 196608;
      idle_compact_after_seconds = 60 * 60;
    };

  };
}
