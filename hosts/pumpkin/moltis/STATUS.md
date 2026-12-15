# Pumpkin Migration Status: Hermes to Moltis

**Date:** 2026-12-15
**Host:** Pumpkin (`aarch64-linux`, NixOS on Raspberry Pi 4)
**Status:** Phases 1–3 deployed and verified live. Hermes remains disabled behind a toggle with `/var/lib/hermes` left untouched for rollback.

## Goals and Requirements

- **Lower footprint on Pi 4:** Replace Hermes (`~1.26 GiB` peak RAM plus `120 MiB` swap) with Moltis (`20261023.01`, single Rust binary). Live footprint is `~82 MiB` total (`moltis` `61.5 MiB`, `moltis-watch-bridge` `19 MiB`, `tinyproxy` `1.2 MiB`), leaving `2.8 GiB / 3.7 GiB` RAM available.
- **Reversible cutover:** Gate both stacks behind `services.pumpkin-hermes.enable` and `services.pumpkin-moltis.enable` in `hosts/pumpkin/default.nix`. Disable the unused `hermes-mac` service on `chauffeur`.
- **Lean, cache-friendly context without RAG or vector DB:** Trim the resident profile from ~24k chars down to <= 12k chars, disable RAG embeddings and automatic pre-turn prefetching, and preserve prefix caching.
- **Scoped proxy routing:** Route only `api.telegram.org` through the `yorgos` proxy; send LLM, MCP, GitHub, and Money Lover traffic directly from Pumpkin.
- **Secrets in 1Password:** Manage the GitHub App private key through `opnix` instead of a static PEM file on disk.
- **Telegram topics with full private context and voice notes:** Keep per-topic session isolation, personalized tone/memories, local `whisper-cli` STT, and capped 256k context windows.
- **Session lifecycle parity:** Preserve threshold auto-compaction, 1h / 100k-token idle compaction, and daily 04:00 session rotation without discarding transcripts needed by the 03:30 memory dreamer.

## Architecture

```
Telegram (Bot DM Threaded Mode)
  <-> yorgos tinyproxy (:18888, Timeout 180s)
  <-> pumpkin loopback tinyproxy (127.0.0.1:18889)
        |-- api.telegram.org -> yorgos
        '-- everything else  -> direct (Upstream none ".")
  <-> moltis.service (:9119)
        |-- Apple Shortcuts via moltis-watch-bridge (:8788, scoped mk_* API key)
        |-- moltis-idle-compact.timer (every 10m) & moltis-daily-reset.timer (04:00)
        '-- moneylover-sync.timer (hourly, direct; alerts via yorgos on failure)
```

## Decisions and Upstream Quirks

1. **Resident context in `agents/main/AGENTS.md` (12k cap) instead of `USER.md` or `MEMORY.md`:**
   Moltis only parses YAML frontmatter (`name`, `timezone`, `location`) from `USER.md` and truncates `MEMORY.md` at 8,000 chars (`MEMORY_BOOTSTRAP_MAX_CHARS`). `AGENTS.md` and `TOOLS.md` load in full under `chat.workspace_file_max_chars` (32,000), and the `main` agent reads from `/var/lib/moltis/data/agents/main/`. The resident profile and top-level voice rules live in `agents/main/AGENTS.md` (~10.1k chars, maintained by `dreamer.py`), `SOUL.md` stays minimal, `MEMORY.md` acts as a lean between-dreamer scratchpad, and deep topic notes live under `agents/main/memory/*.md`.

2. **RAG and prefetch disabled (`disable_rag = true`, `enable_prefetch = false`, `session_export = "off"`):**
   Inspecting `crates/chat/src/run_with_tools.rs` and `crates/agents/src/prompt/builder.rs` (both `main` and `20261023.01`) confirmed that `enable_prefetch` appends `<recalled_context>` into the middle of the single `ChatMessage::System` block before tools, guidelines, and cache breakpoints, invalidating prefix caching on every match even in keyword-only mode. Disabling RAG, prefetch, and session export eliminates vector/embedding overhead and keeps prompt caching intact (`cache_read_tokens = 22,809` verified live).

3. **Bot DM Threaded Mode instead of a Telegram supergroup:**
   `crates/gateway/src/channel_events.rs` hardcodes `_private_context = false` for every negative Telegram chat ID (`is_shared_chat() == true`), regardless of `untrusted_audience = "trusted"`. That strips `SOUL.md`, `AGENTS.md`, `TOOLS.md`, `MEMORY.md`, runtime context, and skills. Enabling Telegram Bot Threaded Mode on the owner DM (positive chat ID) classifies the chat as private (`_private_context = true`) while still isolating every topic (including newly created ones) via `msg.thread_id` into `telegram:pumpkin:<owner_id>:<thread_id>`.

4. **`HTTP_PROXY` / `HTTPS_PROXY` set alongside `moltis.toml` `upstream_proxy`:**
   `crates/telegram/src/bot.rs` bundles `teloxide` (`reqwest 0.11`), which ignores `moltis.toml`'s `upstream_proxy` and only honors standard proxy environment variables. Setting `HTTP_PROXY` and `HTTPS_PROXY` on `moltis.service` to the local splitting `tinyproxy` (`127.0.0.1:18889`) sends only `api.telegram.org` through `yorgos` while all other outbound requests connect directly. A short `preStart` probe waits for `api.telegram.org` reachability so startup polling does not fail silently on transient hiccups.

5. **Curated provider model lists (`fetch_models = false`) and no channel-level `model` pin:**
   - `crates/gateway/src/channel_events/dispatch.rs` overwrites `params["model"]` on every Telegram message when `channels.telegram.<acct>.model` is set, clobbering `/model` switches. Omitting it lets new sessions default to the first `chat.priority_models` entry (`github-copilot::gemini-4-neon`) while keeping `/model` switches persistent.
   - `crates/telegram/src/handlers/callbacks.rs` builds a single unpaginated inline keyboard for all models under a provider, hitting Telegram's 100-button limit on large catalogs such as OpenRouter (749 models). Setting `fetch_models = false` with explicit shortlists keeps `/model` responsive.

6. **256k context caps and compaction tuning:**
   Per-model `[models.<id>].context_window = 262144` caps 1M-context models at 256k (`contextWindow = 262144` verified via `chat.context`). Setting `protect_tail_min = 10` and `tail_budget_ratio = 0.15` keeps ~29.5k tokens verbatim so both 100k idle compaction and 75% (~196k) threshold compaction have room to summarize middle turns.

7. **Sandbox backend set to `restricted-host` with `mode = "off"`:**
   Leaving `backend = "auto"` caused Moltis to probe `podman` on every web UI request and `sessions.switch`, hanging for ~5 seconds until timeout. Setting `backend = "restricted-host"` dropped `/chats/main` latency from `5,044 ms` to `1.6 ms`.

8. **Wrapped `whisper-cli` STT (`whisper-cli-moltis`):**
   `crates/voice/src/stt/whisper_cli.rs` expects `whisper-cli` to accept Telegram OGG/Opus directly, print JSON to stdout, and emit `timestamps` as an array. `pkgs.whisper-cpp` (`1.8.4`) does not decode Opus without ffmpeg, writes `-oj` JSON to a file, and emits `timestamps` as an object. `whisper-cli-moltis` transcodes audio to 16 kHz mono WAV via `ffmpeg-headless`, runs `whisper-cli -l auto` against `/var/lib/moltis/data/models/ggml-base-q5_1.bin` (~15.6s on Pi 4 vs ~55s for `small-q5_1`), and prints normalized JSON to stdout.

9. **Declarative bundled skill disabling and scoped API key:**
   - All 19 bundled skill categories are listed under `skills.disabled_bundled_categories` because UI toggles write to `moltis.toml`, which `preStart` replaces on restart.
   - `moltis-watch-bridge.service` mints its API key with `--scopes operator.read,operator.write` so RPC calls (`watch-bridge`, `idle-compact`, `daily-reset`) continue working once gateway auth is enabled.

10. **Cron delivery model:**
    Moltis cron only supports boolean `deliver` and does not suppress `[SILENT]`. Quiet or conditional jobs (`dreamer-daily`, `morning-orientation-brief`, `gta6-pc-port-watch`) use `deliver: false` and call Moltis's `send_message` tool only when reporting errors or milestones; `weekly-finance-commitments` (`0 18 * * SUN`) uses `deliver: true`. All jobs run with `sandbox.enabled = false`.

## Services, Timers, and State

- **Active systemd services:** `moltis`, `moltis-watch-bridge`, `tinyproxy`.
- **Active systemd timers:** `moneylover-sync.timer` (hourly, direct; `sync_moneylover.py` updated to read `moltis.toml`), `moltis-idle-compact.timer` (every 10m; >= 1h idle and >= 100k tokens), `moltis-daily-reset.timer` (04:00 `Asia/Ho_Chi_Minh`, `Persistent = false`; rotates active Telegram sessions like `/new`, preserving transcripts for the 03:30 dreamer).
- **Skills (`11` enabled, `0 / 19` bundled categories):** 5 consolidated custom skills (`memory-dreamer`, `personal-finance-analysis`, `ticktick-workspace`, `kobo-koreader`, `agent-bot-identity-github-app`), 4 Nix-managed skills (`context-engineering`, `human-writing`, `page-design`, `jj-musubi`), and 2 default workspace skills (`tmux`, `template-skill`).
- **Workspace binaries & secrets:** `/var/lib/moltis/.local/bin/diffui-serve` copied directly; GitHub App private key served by `opnix` at `/var/lib/opnix/secrets/githubAppPrivateKey` (`GH_APP_KEY_PATH`).

## Verification

- **Unit tests and formatting:** 5/5 Python unit tests pass (`test_dreamer.py`, `test_session_maintenance.py`); `nixfmt --check` clean.
- **Telegram & proxy:** Yorgos `tinyproxy` logs confirmed `CONNECT api.telegram.org:443` for Moltis `GetMe`, `SetMyCommands`, and polling; bot connected cleanly with zero warnings.
- **Providers & MCP:** Copilot Enterprise (`gemini-4-neon`), OpenRouter (`deepseek/deepseek-v4.1-flash-1214`), OpenCode Zen, `ticktick` (63 tools), and `moneylover` (6 tools) verified live.
- **Session maintenance E2E:** Verified `contextWindow = 262144`, live `moltis-idle-compact.service` compacted a 40-message / 116k-token idle session to 1 summary and deduplicated on rerun, and `moltis-daily-reset.service` rotated cleanly while preserving the old transcript and resolving the default model from `moltis.toml`.
- **Money Lover sync:** `moneylover-sync.service` succeeded direct (no proxy), publishing 5,675 rows with `unmapped_transaction_count = 0`.
- **GitHub App & STT & Dreamer:** `gh-app --token` minted a 383-byte token via `opnix` with no local PEM copy; `stt.transcribe` processed an OGG/Opus clip end-to-end in 15.6s (`ok: true`); `moltis-dreamer prepare` -> `abort` verified against `agents/main/{AGENTS.md,memory}` with `cap = 12000`.

## Known Limitations and Rollback

- **Telegram typing indicator:** Upstream Moltis cancels the initial typing loop once `chat.send` spawns and omits `message_thread_id` in `stream.rs`.
- **Compaction `summary_model`:** Schema field is not wired upstream yet (`moltis-8me`), so structured compaction uses the session's active model.
- **Phase 4 follow-ups:** After a few days of burn-in, optionally prune `/var/lib/hermes` and `hosts/pumpkin/hermes/` and point any individual cron jobs to dedicated Bot DM topics (`<owner_id>:<thread_id>`).
- **Rollback:** Set `services.pumpkin-hermes.enable = true` and `services.pumpkin-moltis.enable = false` in `hosts/pumpkin/default.nix`, then switch Pumpkin (`nixos-rebuild switch --flake .#pumpkin --target-host wonrax@pumpkin --build-host wonrax@pumpkin --sudo --no-reexec`).
