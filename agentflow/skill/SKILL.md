---
name: agentflow
description: Dispatch coding tasks to background Claude Code agents running in isolated docker containers on jj workspaces or git worktrees, with implement→verify→review loops, live dashboard, and human steering. Use when the user wants to delegate/offload a coding task to a background agent, run several implementation tasks in parallel, run agents against their repos without touching the working copy, writes or edits an agentflow workflow graph, or mentions agentflow, "spawn a task/agent", "background agent", or the agent dashboard.
---

# agentflow

Orchestrator daemon on this machine (dashboard and API at http://127.0.0.1:4200)
running coding-agent tasks in docker containers on isolated checkouts of the
user's repo: a jj workspace, or a git worktree when the repo is plain git (or
needs what jj cannot carry, such as submodules and LFS). The user's working copy
is never touched, parallel tasks on one repo are safe, and the agent's work
appears in the repo itself as `af-<id>` — `jj log`, or `git log af-<id>`.
Containers mount the host's `~/.claude` read-only, so task agents carry the
same global instructions and skills you do.

`af` is on PATH and its help is the manual — it ships with the daemon, so it is
current in a way this file cannot be, and this file does not restate it.
`af help` lists the commands; everything takes `--json`. Read the topic before
doing the thing it covers:

- before writing or editing a graph → `af help workflow`, then copy from
  [workflows.ts](workflows.ts): the typed source of every bundled graph, the
  review panel's fork/join/reduce stage included (`delphiStage`). Read the
  graph you are adapting, not the whole file
- before writing a request by hand → `af schema` (spawn refuses keys it does not list)
- before writing node prompts or a rubric → `af help prompt`, then
  `af spawn --check --render <node>` to read the turn as the agent gets it
- before picking models or using codex → `af help model`
- before setting `--max-cost` → `af help budget`
- before relying on anything inside the container (user, mounts, `$AF_*`,
  git rewrites, docker) → `af help container`
- before choosing a repo, base, image, mount or MCP server → `af help workspace`
- before sharing caches between tasks → `af help cache`
- before wiring nodes to talk, or publishing from outside → `af help events`
- before a wait, gate, or long-lived watch loop → `af help wait`
- before asking for screenshots or proof → `af help artifacts`
- before watching a task → `af help monitor`
- before rerunning or resetting → `af help rerun`

Never start a daemon by hand: it is a user service (launchd on macOS, systemd
on Linux), already running and back on its own after reboots — a second one just fails to bind the port. If it
is not answering, or you are changing agentflow's own code (editing the
checkout deploys nothing), `~/.dotfiles/agentflow/README.md` covers restart,
logs, and the deploy loop.

## What only you know at dispatch time

- **The id becomes the workspace name** — `af-<id>` in the user's
  `jj workspace list` or `git branch`, sometimes weeks later. Two to four words
  naming the change (`json-export-flag`), not a ticket number or a verb phrase.
  Omitted, it is slugified from `title`, which is a floor rather than a good
  name.
- **The base is where the user's checkout stands** — jj's `@-`, git's HEAD —
  so their uncommitted changes are not included. If the task builds on
  unfinished work, ask them to commit it first. A repo whose work starts from
  an integration branch they are not sitting on wants `--base origin/dev`;
  `af spawn` echoes what it resolved to (`af help workspace`).
- **A change spanning repos is one task, not one per repo** — repeat
  `--repo NAME=PATH` (per-repo `--base NAME=REV`, `--vcs NAME=git`) and the
  agents see every checkout side by side and can revise any of them; separate
  tasks each design their part blind. `af help workspace`, "SEVERAL REPOS".
- **Pass `--model <your exact model id>`** unless the user says otherwise.
  Omitted, the task runs at the engine's built-in floor (`af help model`), not
  the model you were dispatched as, and nothing in the output says so. Cheap
  mechanical work can justify haiku; say so when you pick it.
- **The default review is a panel of three models** (claude, codex, copilot),
  which is roughly three times the review cost of one. For a small or
  mechanical change pass `--workflow implement-review-solo` (or
  `implement-pr-solo`). `af spawn --check` warns when the host lacks a
  credential a panel member needs.
- **`--gates` is prompt material for the verifier agent, not a gate command** —
  verification is an agent's judgement, and gates are a suggestion to it.
- **`--max-cost` is checked between nodes, never mid-turn**, so one fan-out
  turn can cross it several times over. Size it for a turn you would pay for,
  not the total (`af help budget`). On breach the task parks rather than fails.
- Write the task and rubric by pointing at real things in the repo, not prose
  about them (`af help prompt`). When proof matters — a screenshot, the output
  of the run — ask for it in the task or rubric (`af help artifacts`).
- Scripted fan-out over many tasks: the SDK is at
  `http://127.0.0.1:4200/sdk.ts`, its types are the contract, and it must be
  imported with `--reload=http://127.0.0.1:4200/sdk.ts` or deno serves a stale
  cached copy forever.

## Monitor to completion — never fire-and-forget

Tasks run minutes to hours. Do not end your turn after spawning: run
`af wait <id>` as a background shell (`run_in_background: true`) so its exit
re-invokes you. Exit 0 succeeded, 1 failed, 2 timeout — and **3 parked on a
human**: a gate question, a budget park, a full disk, or an agent that
escalated because the setup stopped it, which `af show <id>` explains. A task
the usage limit refused shows as `waiting:usage` and runs again by itself when
the window resets; `af wait` keeps waiting through it, and `af poke` runs it
early when the limit was reset ahead of the window (`af help wait`).

When it wakes you, read in layers (`af help monitor`) instead of pulling a
transcript into context. Then:

- **succeeded** — verify before reporting:
  `jj diff -r "af-<id>@" --ignore-working-copy` in the target repo — in each
  of them, for a multi-repo task (`--ignore-working-copy` skips the snapshot,
  which fails under this machine's 1Password commit signing). An approving review is one agent's
  opinion, not your check.
- **failed** — read the failing node's output; a timeout or flake usually
  earns one `af resume` or `af rerun --from <node>` (`af help rerun`), then
  re-watch.
- **stopped** — check `stoppedBy`. `"operator"` is a human's decision, so ask
  before resuming. `"daemon"` restarts resume themselves, so one still sitting
  there has the reason on its event stream.
- **waiting** — working correctly, not stuck (`af help wait`), unless it is
  waiting on `blocked`: an agent hit something only the operator can fix (an
  expired token, a missing permission) and is waiting. Fixing the
  environment is usually yours to do; then `af resolve <id> "what you did"`
  re-runs that node, or `--as <label>` routes past it if you did its job by
  hand. An implementer can also escalate a review finding it disputes and
  the panel upheld twice; that is a judgement call, so put it to the user.
  `af inbox --wait` blocks until any task needs an answer, for watching
  a fleet rather than one task.

Three calls belong to the user, not you: answering a gate they haven't weighed
in on (the gate exists to ask them), raising a budget ceiling they set, and
cleanup. Nothing is cleaned up automatically by design — finished tasks keep
container, workspace and history, and losing one loses work — so
`af cleanup`/`af rm` only when the user asks. `af help cleanup` says what each
flag deletes and what survives.

## Steering

A running task can be told things, not just watched: `af interject` puts a
note in front of the agents, `af emit` delivers outside news (CI went red,
review comments landed), and `af task --set` rewrites the requirements. A
running turn sees a note after its next tool call, or in its next prompt if it
makes no more tool calls; `--urgent` cuts the turn instead, for when it
shouldn't take another step without the note. If the graph parks before anyone
reads the note, the note wakes the park. A note adds but cannot take away, so
the cold-session judges keep failing dropped requirements until the task text
itself changes. `af help events` has the delivery rules. Reruns are not undo:
`--reset-workspace` restores workspace files, never a push, a PR, or a deploy
(`af help rerun`). Point the user at http://127.0.0.1:4200 for the live graph,
event stream, and interject box.
