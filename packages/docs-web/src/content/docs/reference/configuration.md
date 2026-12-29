---
title: Configuration Reference
description: Full reference for Archon's layered configuration system including YAML config, environment variables, and streaming modes.
category: reference
area: config
audience: [user, operator]
status: current
sidebar:
  order: 6
---

Archon supports a layered configuration system with sensible defaults, optional YAML config files, and environment variable overrides. For a quick introduction, see [Getting Started: Configuration](/getting-started/).

## Directory Structure

### User-Level (~/.archon/)

```
~/.archon/
├── workspaces/owner/repo/  # Project-centric layout
│   ├── source/             # Clone or symlink -> local path
│   ├── worktrees/          # Git worktrees for this project
│   ├── artifacts/          # Workflow artifacts
│   └── logs/               # Workflow execution logs
├── workflows/              # Home-scoped workflows (source: 'global')
├── commands/               # Home-scoped commands (source: 'global')
├── scripts/                # Home-scoped scripts (runtime: bun | uv)
├── store/                  # File workflow data (store: files)
├── archon.db               # SQLite (store: database, no DATABASE_URL)
└── config.yaml             # Global configuration (optional)
```

Home-scoped `workflows/`, `commands/`, and `scripts/` apply to every project on the machine. Repo-local legacy/shared files at `<repoRoot>/.archon/{workflows,commands,scripts}/` override them by filename (or script name). Every layout supports one grouping folder: shared and grouped files one subfolder deep, packaged workflows at `workflows/<pack>/<workflow>/` with one YAML directly inside, or `workflows/<pack>/<group>/<workflow>/` when the pack declares `<group>` under `groups:` in its `.pack/pack.yaml`. Package-owned commands and scripts do not fall through across scopes. See [Global Workflows](/guides/global-workflows/) for details and dotfiles-sync examples.

### Repository-Level (.archon/)

```
.archon/
├── commands/       # Custom commands
│   └── plan.md
├── workflows/      # Workflow definitions (YAML files)
└── config.yaml     # Repo-specific configuration (optional)
```

## Configuration Priority

Settings are loaded in this order (later overrides earlier):

1. **Defaults** - Sensible built-in defaults
2. **Global Config** - `~/.archon/config.yaml`
3. **Repo Config** - `.archon/config.yaml` in repository
4. **Environment Variables** - Process-level overrides
5. **Per-user AI preferences** - Personal tiers and aliases for the acting user, and a personal default assistant for chat and, when it is `claude` or `codex`, the tiers nobody has set, unless the run's `--config` sets an assistant. A workflow node never takes its provider from the personal default directly: when it, its workflow and the run config give none, it uses the default from layers 1 to 4
6. **Run config** - Sparse content selected for one fresh run
7. **Explicit run model bindings** - Repeatable `--model` or HTTP `tiers`/`aliases`, per named binding

New runs record their resolved Archon AI configuration at launch preparation: assistant, provider defaults, tiers, aliases, and model bindings. Resume and continuation reuse that record. New child runs inherit the parent's recorded AI base; existing children keep their own record. Editing configuration or user AI preferences affects new independent runs, not an existing run. The repo config in that record comes from the run's definitions (the base branch with the launch checkout's uncommitted changes on top), not from its worktree; see [Where a run reads `.archon/config.yaml`](#where-a-run-reads-archonconfigyaml). Detached launches record the same values before handing the run to a child process; queued resource starts record them before admission.

Adoption inherits the recorded AI configuration while the selected workflow still owns its graph and scripts. New model bindings or AI-bearing run config are rejected for this adoption. Supersession prepares fresh AI configuration. Older runs without a recorded configuration keep resolving from current configuration and their existing sparse run overrides.

Credentials are checked and delivered freshly. The AI record excludes credential material and provider-native settings and guidance: Claude setting sources, provider binary paths, and Codex search and additional directories remain live. Process-owned Pi environment and concurrency settings are also excluded. Non-AI runtime settings continue to load through the normal configuration path.

The last three layers exist only where their setting has a run-time consumer. Archon-managed GitHub and provider credentials remain protected and are injected after user-authored run environment values.

## Global Configuration

### Workflow store

Set `store: database` (the default) or `store: files` in `~/.archon/config.yaml`.
With database storage, omitting `DATABASE_URL` selects SQLite at `~/.archon/archon.db`.
File storage is CLI-only and creates no database file or SQL connection. The server
refuses it, and setting `DATABASE_URL` together with `store: files` fails at startup.
Store selection has no environment override and is not a repository setting.
See [Database and file storage](/reference/database/) for file layout, recovery and limits.

Create `~/.archon/config.yaml` for user-wide preferences:

```yaml
# The @mention the GitHub bot answers to (global config only). GITHUB_BOT_MENTION,
# then BOT_DISPLAY_NAME, override it.
botName: Archon # the default

# Default AI assistant
defaultAssistant: claude # must match a registered provider (e.g. claude, codex)

# Assistant defaults
assistants:
  claude:
    model: sonnet
    settingSources:   # Which sources the Claude SDK loads (default: ['project', 'user'])
      - project       # Project-level <cwd>/.claude/ (CLAUDE.md, skills, commands, agents)
      - user          # User-level ~/.claude/ (CLAUDE.md, skills, commands, agents)
    # Optional: absolute path to the Claude Code executable. Compiled binaries
    # find the native installer's ~/.local/bin/claude, then claude on PATH, without it.
    # Accepts the native binary (~/.local/bin/claude from the curl installer),
    # the npm-installed cli.js, or the npm platform-package directory
    # (e.g. @anthropic-ai/claude-code-win32-x64 — auto-expanded to claude/claude.exe).
    # In all modes: CLAUDE_BIN_PATH wins, then claudeBinaryPath.
    # Source/dev mode uses SDK resolution only when neither pin is set.
    # Invalid explicit pins fail instead of falling back.
    # claudeBinaryPath: /absolute/path/to/claude
  codex:
    model: gpt-6.1-terra
    modelReasoningEffort: medium
    webSearchMode: disabled
    additionalDirectories:
      - /absolute/path/to/other/repo
    # codexBinaryPath: /absolute/path/to/codex  # Optional: Codex CLI path
    # toolFreeStructuredOutputModels: [glm-5.3]  # Optional: routes that reject tools + strict schema together

# Streaming preferences per platform
streaming:
  slack: batch # 'stream' or 'batch'

# Chat routes for attention notices (global config only). The platform must be an
# loaded chat plugin that declares the attentionNotices capability; destination is
# passed to the plugin unchanged. Route ids (platform:destination) appear in /api/health.
# attentionNotices:
#   - platform: slack
#     destination: C0123456789

# Item tracker (global config only, off when absent): Archon keeps one status comment on
# the issue or pull request an item's key names, and posts a new comment for each
# question, ask, ruling and final result, with or without a running server. includeUsage adds cost and token counts. See "Show progress on the item's tracker" in the workflow triggers guide.
# itemTracker:
#   includeUsage: false
#   projects:
#     - project: acme/widgets
#       repo: { host: github.com, path: acme/widgets }
#       keys:
#         - { prefix: 'issue-', kind: issue }

# GitHub App mode (global config only): a token covers its own repository only. List
# other repositories a project's runs may reach, by owner/repo or, for a folder project,
# _folder/<slug>; owner/* is every repository the App can
# reach on that owner. See "What a run's token can reach" in the GitHub App guide.
# githubApp:
#   tokenRepositories:
#     acme/factory: [acme/widgets, acme/docs]
#     acme/tools: [acme/*, partner/api]
#     _folder/services: [acme/api]   # a folder project reaches only its list
# A run of a folder project, listed or not, reaches GitHub over git only through Archon,
# for its list: its commands clear your own keychain or `gh auth git-credential` login for GitHub
# URLs (nothing is written to disk; other hosts are untouched) and get no GH_TOKEN.

# Server-wide conversation admission
# Precedence: default (10) < global YAML < MAX_CONCURRENT_CONVERSATIONS.
# Repository config cannot change this limit.
# MAX_CONCURRENT_CONVERSATIONS must be a positive whole number, like this key;
# any other value, including an empty assignment, stops startup with an error naming it.
# Copied/generated .env files set MAX_CONCURRENT_CONVERSATIONS=10.
# Remove or comment out that assignment to use the YAML limit.
concurrency:
  maxConversations: 10
  # Optional install-wide cap on simultaneous provider attempts, by provider ID.
  # Pi also honors assistants.pi.maxConcurrent. See "Provider concurrency caps" below.
  # providers:
  #   pi: 1
  # Optional capacity per workflow resource; wins over a binding's capacity.
  # See "Resource capacity" below.
  # resources:
  #   build: 5
  # Optional number of run trees this install executes at once; unset = no limit.
  # See "Run limit" below.
  # runs: 6

# Days an ended run keeps its workflow source snapshot, artifacts, log and streamed
# provider text (global config only). Its row and every other event stay.
# See "Run-file retention" below.
# retention:
#   days: 14  # the default; false turns retention off

# Live tool attention and the provider-limit wait are both on by default.
workflows:
  toolCallAttentionMs: 1800000  # 30 minutes; 0 disables tool-call advisories
  stallMessageLimit: 2          # messages the engine sends a stalled session; 0 turns them off
  autoResumeOnQuotaReset: true  # false fails a run on a provider usage or rate limit instead

# Model tiers — optional cross-provider presets used by bundled workflows,
# custom workflows, direct chat (`large`), and title generation (`small`).
tiers:
  large: { provider: claude, model: opus }
  medium: { provider: codex, model: gpt-6.1-terra, effort: high }
  small: { provider: pi, model: minimax-m3 }

# Model aliases — custom refs. Project workflows can name one directly; a bundled
# workflow names one in a preference list that ends in a tier, such as the SDLC pack's
# '@implementer' or '@reviewer', so an unset alias falls back to that tier. A name is
# '@' followed by a name; a tier name or '@' alone is refused when a run, dry run or
# validate builds its model profile.
aliases:
  '@reasoning': { provider: claude, model: opus, effort: max }

# Paths every project's worktrees share through a symlink, unless the project
# sets its own worktree.linkFiles. The only worktree key read from this file.
worktree:
  linkFiles:
    - .serena/cache

```

The `tiers:` block above is no longer hand-edit-only -- you can also set the `small`/`medium`/`large` presets from the console **AI Settings** -> **Model Tiers** panel, or from the CLI with [`archon ai tier set`](/reference/cli/#ai). Storing named provider API keys and subscriptions, and choosing which one the install or a project spends, is covered in [Named credentials and AI Settings](/getting-started/ai-assistants/#named-credentials-and-ai-settings). A tier or alias `effort` must be a level on the effort ladder; run start also refuses one the provider's model listing says the bound model does not offer, and a model the listing does not name, or a listing that cannot be read, is not refused (see [model fields in AI Settings](/getting-started/ai-assistants/#named-credentials-and-ai-settings)).

These files are persistent layers. For one invocation, use repeatable [`workflow run --model <name>=<spec>`](/reference/cli/#workflow-run), [`workflow run --config <path>`](/reference/cli/#per-run-config-files), or the run API's inline `config`, `tiers`, and `aliases` fields. Each run layer is sparse and sits above user, repository, global, and built-in values without editing a persistent config file.

### How `assistants:` is validated

Every `assistants.<provider>` block is checked by that provider when the config loads, in both `~/.archon/config.yaml` and a repository `.archon/config.yaml`. A misspelled key, an unsupported value, or a wrong type stops the load with a message naming the file, the provider, the key, and the accepted values. A block for a provider that is not registered is not checked, except `assistants.pi.maxConcurrent` in `~/.archon/config.yaml`, which must be a positive integer either way. A `--config` run layer is checked by the same provider parser at run scope. Settings that apply to the whole process, such as `assistants.pi.env` and `assistants.pi.maxConcurrent`, belong only in `~/.archon/config.yaml`. A repository config that sets a setting a bundled provider declares process-scoped is refused with an error naming the key and the provider's own reason, which for Pi names `~/.archon/config.yaml`. That refusal is checked before the provider's own parser, so it reports the repository refusal and the global file whatever the value; it reads the provider's descriptor, so it holds whether or not the provider is installed, and a registered community provider that declares no such setting is not covered by it. The invalid-value diagnostic therefore applies to the settings a repository may specify, and needs the provider registered. A `--config` run layer is refused by the provider's run-scope parser instead, which needs the provider registered, so an unregistered provider fails earlier with a different message. Pi model, extension settings, and `nodes` defaults remain valid in repository config. Values the provider would have quietly discarded used to reach a run and be reported as the setting the node ran at:

```
Invalid assistants config in '/Users/you/.archon/config.yaml':
  'assistants.claude.settingSources.0': expected 'project' or 'user'.
```

`archon doctor` reports the same failure as the **Config files** check. To repair `~/.archon/config.yaml` through Archon, change the invalid value from the console settings; any other settings, `archon ai tier set`, or `archon ai alias set` change is refused until that value is fixed, because Archon validates the whole file before writing it. Ordinary provider validation ignores an `assistants:` entry for a provider this install has not registered, as before — there is no provider to validate it. The repository refusal above is the exception: a bundled provider's process-scoped settings are still refused when that provider is not registered.

### How the rest of the file is validated

Each config file is read through one schema, whichever part of Archon reads it first: the loader, store selection, admission, forge plugin discovery, `archon setup` or `archon doctor`. A wrong value for a known key stops the load with a message naming the file, the key path and what was expected. The message never repeats the value, because config can hold secrets:

```
Invalid env config in '/path/to/repo/.archon/config.yaml': env.PORT: an env value must be a string; quote it in the YAML, for example "3000"
```

So does a file that is not valid YAML, whose top level is not a map of settings, or that Archon cannot read. The failure names the file and stops startup, run starts, chat messages and workflow listings such as `archon workflow list`; Archon never loads the file with that block replaced by defaults. Only a missing file falls back: at either level it loads as defaults, and reading config never creates one. `~/.archon/config.yaml` appears when you write it, or when Archon saves a setting to it, as `archon ai`, `archon setup` and the console do. A block written with nothing under it (`streaming:` or `concurrency:` alone) sets nothing, like an absent key; a setting written with no value (`maxConversations:` alone) is a wrong value.

Three kinds of key load with a warning instead:

- **Unknown keys**, at the top level or inside a block such as `concurrency` or `container`, because an older and a newer Archon may read the same file: `unknown key 'concurrency.maxConversationz' is ignored`.
- **Keys the other file reads**, such as `commands` in `~/.archon/config.yaml` or `streaming` in a repository config: `'commands' is read only from a repository's .archon/config.yaml, not here`.
- **`streaming` entries for a platform without a streaming setting**: `'streaming.github' has no effect: this platform has no streaming setting`. An entry for a platform this process does not know is not reported, because its chat plugin may be added later.

Keys under `assistants.<provider>` belong to that provider (see above), and `forge:` belongs to the forge plugin host, which checks it when it looks for forge plugins. Neither raises an unknown-key warning. A few blocks refuse an unknown key instead of warning, because a misspelling there would silently change behaviour: `retention`, and every `assistants.<provider>` block of a registered provider.

Archon logs each warning once per process, as the `config.keys_ignored` event with the file and the key paths, on the CLI's stderr and in the server log. `archon doctor` lists every warning each time it runs, in the **Config files** check, including the warnings of a file that loaded when the other file fails. Deprecated `workflows` quota keys are reported the same way. Before a CLI command runs, Archon checks only the `store` setting, so `archon doctor` and the `archon ai tier` and `archon ai alias` repair commands run on a file with a wrong value elsewhere; the command itself then reports or repairs it.

| Key | `~/.archon/config.yaml` | `.archon/config.yaml` |
| --- | --- | --- |
| `assistants`, `aliases`, `tiers`, `workflows`, `container` | yes | yes |
| `store`, `botName`, `defaultAssistant`, `streaming`, `attentionNotices`, `itemTracker`, `githubApp`, `retention`, `concurrency`, `chat`, `forge` | yes | no (warning) |
| `worktree` | `linkFiles` only (other keys warn) | yes |
| `assistant`, `commands`, `docs`, `env`, `recommendedWorkflows`, `defaults` | no (warning) | yes |

## Run a chat plugin from a command

`chat.plugins` in `~/.archon/config.yaml` loads a chat plugin without installing it, for example one you are [writing](/contributing/writing-a-chat-plugin/):

```yaml
chat:
  plugins:
    - plugin: example
      command: /absolute/path/to/bun
      args: [--no-env-file, /absolute/path/to/plugin/src/main.ts]
```

- `plugin`: the id in the plugin's descriptor.
- `command`: the absolute path of an executable. On Windows it must be an `.exe` file.
- `args`: optional arguments.

An entry runs its command as the user the server runs as, with the server's environment. That is why only the global config can hold one: a repository's `.archon/config.yaml` is never read for it.

When the server starts, it runs each entry once to read the descriptor, then runs the plugin like an installed one. Changes take effect at the next start. A problem shows in one of two places:

- **Refused entry.** The entry is not valid, the plugin does not answer `initialize` or has another id, or an installed plugin, an earlier entry or Archon itself already uses the id. The server never starts the plugin. It logs `Chat plugin not loaded` with the file, the entry and the reason, and `GET /api/health` does not list the plugin. `archon doctor` and `archon plugin list` show the problems that need no start: an invalid entry and an id already in use.
- **Plugin that fails after it loads.** The plugin passed the check above but stopped when it connected, for example because a setting it needs is missing. The server logs `chat.plugin.failed` with the plugin's id and `configSource`, the file and entry. `GET /api/health` lists it as `Chat: <id> (failed)`, or as `(starting)` while it retries.

The server's other chat plugins keep running in both cases. `archon plugin list` and `archon doctor` show each entry with its command, never its arguments.

CLI commands do not start chat plugins, so CLI cleanup keeps the workspaces of a platform loaded this way. The server applies the plugin's own retention policy.

## Provider concurrency caps

`concurrency.providers.<provider-id>: N` limits how many attempts against that provider run at once across every Archon process sharing this database: server, CLI, detached runs, chat, and title generation. There are no default database-wide caps. A provider without an entry has no admission cap unless Pi has `assistants.pi.maxConcurrent` configured. For Pi, the stricter of `concurrency.providers.pi` and `assistants.pi.maxConcurrent` applies, and this admission is the only cap that enforces either. Both are read from `~/.archon/config.yaml` at every attempt, so a changed value takes effect without a restart. A repository `.archon/config.yaml` that sets `assistants.pi.maxConcurrent` fails to load, naming the file and key and directing the operator to `~/.archon/config.yaml`, whatever the value. Repository `concurrency.providers` does not apply a cap. Set a cap only when the provider cannot take more, such as a local model on one GPU or an account with a hard concurrency limit.

- **Attempts, not runs.** One attempt holds one slot from the moment the provider starts until its stream has closed. Retry backoff between attempts holds no slot. A rate limit is retried with backoff as before; it never lowers the cap.
- **Waiting.** An attempt that finds the cap full waits and checks again about once a second. Waiting attempts are not queued among themselves: the first check after a slot frees takes it. A slot counts as free once its release commits, wherever the release runs, so a check that overlaps the release can find the slot still full and wait for its next check while a later check takes the slot. Cancelling the run stops the wait without starting the attempt, also when the cancel lands while a slot is being taken: the slot is given straight back. Time spent waiting for a slot does not count toward the node's `idle_timeout`.
- **Seeing a wait.** An attempt that has to wait records a `provider_slot_wait` event on its node: `waiting` when the wait starts, then `admitted` when it takes a slot, with the provider, the cap and the attempt id. An attempt that finds a free slot records nothing. While the node waits, run listings name it in `queued_nodes`, `archon workflow status` and `archon workflow runs` show it as `<node> (waiting for a <provider> slot)`, and the console shows it the same way. Retry backoff, quota continuation and workflow waits are not slot waits and hold no slot.
- **Changes apply immediately.** The cap is re-read on every admission check, including by attempts already waiting. Lowering it blocks new attempts until enough running ones finish; running attempts are never cancelled.
- **Strict.** A value that is not a positive integer fails the config load, naming the key, like any other wrong value. A key that is not a registered provider ID, or a config file that does not load, refuses every provider attempt with an error naming the problem, instead of silently running uncapped. Which providers are registered depends on the host, so loading a file with such a key is not refused; admission and settings writes refuse it, and a write leaves the file unchanged, including an edit to another setting while the file already holds one.
- **Process loss.** A slot belongs to the process that took it. When that process dies, the next admission on the same host releases the slot. A holder from another host is never released by time or guesswork: list it with `archon ai capacity` and, once you have verified that process is gone, release it with [`archon capacity release --attempt <attempt-id>`](/reference/cli/#capacity). Hosts that share one PostgreSQL database need distinct hostnames. A recreated Docker container gets a new hostname unless the compose service sets `hostname:`, so holders left by the old container need an explicit release.

## Resource capacity

`concurrency.resources.<resource>: N` sets how many runs may hold a resource at once, for a workflow that declares `resource:` and for trigger bindings. It wins over the capacity a start declares (a binding's `capacity`, or a workflow's `resource: { name, capacity }` for a hand start or a binding that sets none), which wins over the number the resource's slot recorded: what the last binding start to declare one gave it, or 1 for a new slot. A start that declares none leaves the recorded number as it is. Admission re-reads it at every start, drain and resume, so a change applies to the next admission, and lowering it never ends a run that holds a slot. An edit to the file waits for the next drain (a run ending, a wake pass, a new start) to admit a queued start; [`archon capacity set`](/reference/cli/#capacity) writes the number and drains at once, and `archon capacity list` shows each resource's limit, where it comes from, its holders, the paused runs waiting for it and its queue. A value that is not a positive integer, or a config file that cannot be parsed, refuses resource admissions with an error naming the problem. See [Choose a resource, capacity, and overlap policy](/guides/workflow-triggers/#choose-a-resource-capacity-and-overlap-policy).

This is where a machine's own number for a pack's resource belongs, such as more check runs at once on a larger machine: the pack's trigger files then stay exactly what [`pack bindings --apply`](/reference/cli/#apply-a-packs-bindings) writes. A key is the slot name `pack graph` shows; a name that no binding or workflow uses is accepted and never applies. `archon capacity list` shows a configured resource before any start uses it, so being listed does not prove a binding or workflow uses the name.

## Run limit

`concurrency.runs: N` sets how many run trees the install executes at once, whatever their workflow, resource, binding or project. A run tree is a top-level run with its `workflow:` sub-runs. Without the setting there is no limit. Set it to what the machine can carry: a resource's capacity limits one stage, and only this number limits the machine.

- **What counts.** A tree counts once, from its top-level run's admission until every run in it has ended (completed, failed or cancelled), whatever its runs are doing: pending, running, paused or resumed. A run with a sub-run that has not ended cannot be deleted, by hand or by `workflow cleanup`, so deleting a finished parent does not split its tree. The check is not atomic with a sub-run that starts or resumes in the same instant on PostgreSQL; one that does can lose its parent, and its tree is then miscounted until it ends. Nothing inside a tree can free or lose its place, so a sub-run is created, starts, continues or resumes inside its tree's place on any resource, and a paused top-level run resumes without asking for room. A pending start that nothing admitted yet does not count: a queued or skipped bound start, or a hand start before its claim. A sub-run created, or recovered from an engine cancel, after every run in its tree has ended needs room like a new start, so a late child cannot revive a tree whose place went to another; while the limit is full its creation or recovery fails, and the parent's node reports the run limit.
- **Paused trees keep their place.** A tree paused at a wait still counts, so paused trees can fill the limit overnight. Abandon or cancel a tree you will not continue (`archon workflow abandon`, `archon workflow cancel`) to free its place. A run whose process died also keeps its tree counted until it is resumed or abandoned, because Archon cannot tell it from a run that is still working.
- **Hand starts count.** `archon workflow run`, chat, API and web starts need room when they are claimed, or at resource admission when their workflow declares `resource:`. A hand start the limit holds back is queued and admitted by a later drain, like a queued trigger start; `archon workflow run --no-queue` refuses it instead.
- **With resource capacity.** A start needs a free slot on its resource and room under the limit, decided in one admission. The limit is asked only when the resource would admit the start, so a start never holds a slot while it waits for the other. A binding's `overlap` acts on the limit as on its resource: under `queue` a start the limit holds back queues, and under `skip` it is skipped, like a start its resource refuses. The limit is decided last everywhere: a start, claim or resume that its item, its checkout or its resource also holds is told about that, not the limit.
- **Waiting.** A queued start is admitted by the next drain of its host after a tree ends: the server's scheduler pass, the ending process's own trigger host, or a scheduled trigger pass. A resume of a failed run needs room like a new start; while the limit is full it is refused and the run stays failed. [`workflow runs --item`](/reference/cli/#workflow-runs) and [`trigger list`](/reference/cli/#trigger) say when a queued start waits only for the limit: the next drain of its host would admit it on its resource, counting what that drain admits ahead of it on every resource, and the limit's room goes to those older starts.
- **Queue order.** A trigger host's queued starts take room in the order they queued, across resources: a drain admits them oldest first, and a new start of that host waits behind its older runnable starts, even when there is room for both. Starts of an item with [priority](/reference/cli/#item) go first: a drain considers them before every ordinary queued start of the host, oldest first among themselves, and a new one waits only behind older priority starts. A priority start whose checkout or item another run holds is passed over like any held start, so runnable ordinary starts can take a free slot meanwhile. A slot already held is never taken. `archon workflow run` and `POST /api/run/start` record their start on the install's host, so it queues there behind that host's older runnable starts. A start of another trigger host does not wait for them: it takes room that is free when its own host drains, so it can pass an older queued start. That keeps a queue on a host that never drains from blocking other hosts, as resource capacity already treats them.
- **Changes apply immediately.** The number is re-read at every admission. Lowering it never stops a run; new starts wait until enough trees end.
- **Strict.** A value that is not a positive integer, or a config file that cannot be parsed, refuses every new run with an error naming the file, the key and the problem, instead of running without a limit. A hand start is refused with that error.
- **One install, one number.** The count covers every Archon process sharing this database. On SQLite that is one machine. Machines that share one PostgreSQL database share one limit.
- **Database storage only.** `store: files` refuses `concurrency.runs` at startup.

## Run-file retention

`retention.days: N` sets how many days an ended run keeps its files: its frozen workflow
source (`workflow-source/runs/<run-id>/`, a few megabytes per run with the bundled
workflows), its artifacts directory (`artifacts/runs/<run-id>/`) and its log
(`logs/<run-id>.jsonl`), under its project's storage root (see
[a run's files on disk](/reference/database/#a-runs-files-on-disk)). It is on by default,
at 14 days. `retention.days: false` turns it off; 0, a negative number, a fraction or any
other value refuses the config with an error naming the key. It is read from the global
config only, and fresh at every pass, so a change applies to the next one.

- **What it removes.** Only those three paths. The frozen source path is a link into the
  project's shared source store (`workflow-source/store/`), so the store entry it names
  goes only when no other run links to it; a dry run counts that entry the same way and
  moves nothing. The run's row stays, so
  `archon workflow runs`, run reads, `--item` reads, open items and asks keep working, and
  the run shows the status and results it ended with. The row records when the pass
  claimed its files for removal (`files_retired_at`), before it removes them, so a later
  pass does not scan it again; a removal that then fails leaves the files it could not
  remove and the run stays retired.
- **Its events.** The same pass deletes the run's streamed provider events for good: the
  `provider_event` rows that hold a block of the agent's reply or reasoning text, or a
  heartbeat. They are the high-volume part of a run's events, and the node's result is
  recorded apart from them. Each provider attempt keeps its first event, so a saved
  provider-history cursor still finds its place and continues to the attempts after it. The
  pass removes the rest from the events table and from the archive, including rows an
  earlier deletion moved there while the run's row stayed. Every other event stays: the
  provider's tool calls, hooks and warnings, rows older Archon versions wrote, node state,
  the run's result, waits, asks and their answers, attention notices, cleanup warnings and
  other audit records, so the reads above, resume and the item tracker see what they saw
  before. An event type Archon adds later stays too, unless it is added to the deleted set.
  Events go on PostgreSQL too, whose runs keep their files. The file store keeps every
  event: its event log (`runs/<id>/log.jsonl` under the store) never rewrites a line, and
  retention does not expire it. That log is not the project transcript (`logs/<run-id>.jsonl`)
  that retention removes with the run's files. Deletion runs in batches that each examine a
  few thousand rows in a short transaction, starting where the last one stopped, so a pass
  over millions of rows does not hold the database against live runs. The freed space
  becomes reusable by new rows; the database still grows with the events retention keeps
  and with the archive rows of runs deleted earlier. To shrink an existing file once, see
  [Reclaiming space](/reference/database/#reclaiming-space).
- **Which runs.** A run that ended (completed, failed or cancelled) more than `days` days
  ago, counted from when it ended, so a long run keeps its files for the whole window after
  it finishes. A run an older Archon ended without recording the time is counted from its
  latest start. A run is kept, with all its files, when it has not ended, a [run hold](/reference/cli/#run-holds) keeps it, it left asks or waits
  open on its item, has a `workflow:` sub-run that has not ended, or is continued from by a
  run that has not ended: the guards the old-run delete (`archon workflow cleanup`) applies. A run with a path that
  is a link Archon does not follow (a run directory linked out of `$ARCHON_HOME/workspaces`,
  or a link of its own other than its frozen-source link into the project's source store),
  or that holds a link leading out of `$ARCHON_HOME/workspaces`, is kept too, link
  included, and the path is reported. With a PostgreSQL database (`DATABASE_URL`), retention keeps every run's files
  and reports each one as kept (`shared_database`): other Archon homes may share the
  database, and nothing records which home ran a run. A SQLite database and the file store
  live in this home, so their runs are swept.
- **When it runs.** `archon serve` runs a pass at startup and then every
  `CLEANUP_INTERVAL_HOURS` (default 6), with its other cleanup.
  `archon workflow wake --watch`, the job `archon workflow wake schedule install` installs,
  runs one at its start and at the same interval, so an install without a server is
  covered too. The job discards the watch's output, so its last-pass record holds what
  the latest pass freed, the event rows it removed, each run it kept with why, each run it
  could not locate and any error, and
  `archon workflow wake schedule status --json` shows it.
  `archon workflow cleanup --retention` runs one on demand and lists what it would free,
  and how many event rows it would remove, before `--yes` removes them.
  [`archon home status`](/reference/cli/#home-status) shows what the next pass would free
  beside what each project holds, without removing anything.
- **Afterwards.** A run whose files were retired cannot be resumed, adopted or recovered by
  its parent, and its source cannot be read: the refusal says retention retired them, and
  a resume refusal gives the `archon workflow restart --run <run-id>` line that starts
  it again from its record.
  Reading its log or artifacts finds nothing.
- **What it reports.** Each pass logs every run whose files it removed
  (`run_files.retired`), every run it kept with the reason (`run_files.retention_kept`),
  every path it could not check or remove (`run_files.retention_removal_failed`, with the
  run), every run whose files it could not find, with why (`run_files.retention_unlocated`),
  the event rows it removed (`run_events.retention_removed`), and a total with the event
  count (`run_files.retention_completed`). An event batch that fails is reported under the
  path `events`, with the rows removed before it, and the file part still runs. A path
  that fails is reported and the
  pass goes on to other runs and projects. A run whose removal failed part way is not
  counted as cleared, though the bytes that did go are; it stays retired with its row, and
  what is left stays on disk until `archon workflow cleanup --days <n> --yes` deletes the
  row and removes it. A run whose directories could not be checked is not retired,
  and the next pass tries it again.

`archon workflow cleanup --days <n> --yes` is separate: it deletes whole runs, rows and
events included, and is never run on a schedule.

## Run-scoped configuration

Keep a reusable file such as `config.minimax.yaml` in a repository and select it only for runs that need it:

```yaml
assistant: pi
tiers:
  large: { provider: pi, model: minimax/MiniMax-M3 }
workflows:
  toolCallAttentionMs: 600000
env:
  BENCH_MODE: "1"
```

```bash
archon workflow run --workflow x --project my-app \
  --config ./config.minimax.yaml \
  --model large=openai/gpt-5.6
```

The file changes only the keys it contains. The explicit model flag is the final layer, so the command above replaces the file's `large` binding and keeps the file or lower-layer `small`, `medium`, aliases, assistant defaults, and other settings.

Run config accepts settings whose consumers still execute after the run is dispatched: `assistant` or `defaultAssistant`, `assistants`, `tiers`, `aliases`, `workflows`, `docs.path`, and `env`. It fails before source capture, isolation, or execution when a key cannot truthfully apply at that point:

- `commands` and `defaults` already affected workflow and command discovery.
- `worktree` and `container` already affected isolation.
- `botName`, `streaming`, `paths`, and `concurrency` are process-scoped or have no per-run consumer.
- `recommendedWorkflows` is listing-only.
- Process-scoped `assistants.pi.env` and `assistants.pi.maxConcurrent` belong only in `~/.archon/config.yaml`; a repository `.archon/config.yaml` that sets one is refused, and a `--config` run layer is refused by Pi's run-scope parser, which needs Pi registered. Pi concurrency is enforced by provider admission; see [Provider concurrency caps](#provider-concurrency-caps).

Unknown keys, unregistered providers, invalid effort values, and alias names without `@` also fail instead of being ignored. CLI accepts a local path; the HTTP run API accepts inline validated content and never a caller-selected server path.

Fresh runs seal the normalized layer before recording it. The sealed layer exposes its source label and configured key paths, not plaintext `env` or raw provider-default values. The separate launch AI record stores resolved profiles and credential-free provider defaults. A continuation restores that sealed layer without rereading the original file, and child workflows inherit it. Detached CLI launches also transfer the already-validated sealed layer to the child instead of rereading the caller's file. This is why a resume takes no `--config`.

## Repository Configuration

Create `.archon/config.yaml` in any repository for project-specific settings:

```yaml
# AI assistant for this project (used as default provider for workflows)
assistant: claude

# Assistant defaults (override global)
assistants:
  claude:
    model: sonnet
    settingSources:  # Override global settingSources for this repo
      - project
  codex:
    model: gpt-6.1-terra
    webSearchMode: live

# Commands configuration
commands:
  folder: .archon/commands

# Worktree settings
worktree:
  baseBranch: main  # Optional: auto-detected from git when not set (the remote's
                    # default branch, or the current branch when there is no remote)
  copyFiles:  # Optional: Gitignored files/dirs to copy into new worktrees.
              # Nothing is copied unless you list it here.
    - .env
    - .vscode               # Copy entire directory
    - plans/                # Local plans not committed to the team repo
  linkFiles:  # Optional: Gitignored paths every worktree shares through a symlink
              # to the canonical repo, instead of a copy. Refused on
              # Windows. See below.
    - .serena/cache
  initSubmodules: true  # Optional: default true — auto-detects .gitmodules and runs
                        # `git submodule update --init --recursive`. Set false to opt out.
  postCreate:          # Optional: sequential setup commands for newly created checkouts
    - bun install --frozen-lockfile
    - ./scripts/seed-fixtures.sh
  postCreateTimeout: 300000  # Optional: timeout in ms for EACH command
  path: .worktrees      # Optional: co-locate worktrees with the repo at
                        # <repoRoot>/.worktrees/<branch> instead of under
                        # ~/.archon/workspaces/<owner>/<repo>/worktrees/.
                        # Must be relative; no absolute, no `..` segments.
  remote: origin        # Optional: git remote name for fetch/push. Auto-detected
                        # when omitted (origin if it exists, sole remote otherwise).
                        # A repository with no remote cuts worktrees locally.

# Documentation directory
docs:
  path: docs  # Optional: default is docs/

# Defaults configuration
defaults:
  loadDefaultCommands: true   # Load app's bundled default commands at runtime
  loadDefaultWorkflows: true  # Load app's bundled default workflows at runtime

# Recommended workflows for this project (declared order = pin order in the UI)
# recommendedWorkflows:
#   - archon-ship
#   - archon-review
#   - archon-plan

# Per-project environment variables for workflow execution.
# Injected into workflow subprocess environments. For secrets, open Environment variables
# from the project row in the console project rail.
# env:
#   MY_API_KEY: value
#   CUSTOM_ENDPOINT: https://...

# Model tiers and aliases override global entries with the same name (repo > global).
# tiers:
#   small: { provider: codex, model: gpt-6-luna }
# aliases:
#   '@fast': { provider: claude, model: haiku }

```

Only `claude` and `codex` ship built-in tier defaults (claude: `haiku`/`sonnet`/`opus`;
codex: the current small/medium/large models) and work without a `tiers:` block, at the
provider's default reasoning effort. Every other provider must configure each tier it
uses — with `archon ai tier set`, the console AI Settings -> Model Tiers panel, or the
`tiers:` block — or resolving `small`, `medium`, or `large` fails with a configuration
error that names those surfaces.

### Project env and the Archon home

A project's configured env (`env:` here or in a run config file, and the project's environment variables in the console) cannot choose the Archon home for the `archon` commands Archon starts on the host. In workflow nodes, dry runs with `--exec-code`, worktree setup, chat turns and the forge calls Archon makes for a run, those commands act on the install that started them. `ARCHON_HOME`, `ARCHON_INSTALL_HOME` and `ARCHON_DOCKER` are Archon's own there: a project's value for one has no effect on the home. `HOME`, `USERPROFILE` and `WORKSPACE_PATH` arrive as configured and do not move the home. A command that sets `ARCHON_HOME` itself still chooses the home it names.

### Claude settingSources

Controls which sources the Claude Agent SDK discovers during sessions — `CLAUDE.md`, skills, commands, agents, and hooks. In workflow nodes, discovery does not activate ambient skills: the node's `skills:` list remains the exact active set, and omission/`[]` selects none.

A declared skill that is installed on disk must live under a source that remains
enabled — `settingSources: ['project']` cannot select a user-global skill, for
instance — and Archon rejects that mismatch before provider spend. Names that are
absent from disk entirely, such as Claude's built-in skills and plugin-qualified
`plugin:skill` entries, are left to the SDK to resolve. A plugin's skill loads only
when the node also names that plugin under `plugins:`.

Archon refuses a config file with an unrecognized entry such as
`settingSources: ['projct']`. Config that reaches the provider without that check
has only the unrecognized entry dropped, and logs `provider.config_invalid_fields_dropped`.
A typo therefore narrows the sources and reports itself, instead of falling back to
the permissive `['project', 'user']` default.

| Value | Description |
|-------|-------------|
| `project` | Load project-level `<cwd>/.claude/` (CLAUDE.md, skills, commands, agents) |
| `user` | Load user-level `~/.claude/` (CLAUDE.md, skills, commands, agents) |

**Default**: `['project', 'user']` — both project-level and user-level sources are loaded.

To restrict a project to project-level resources only (e.g. CI, shared environments, or when `~/.claude/` contains personal commands you don't want surfacing in workflows):

```yaml
assistants:
  claude:
    settingSources:
      - project
```

Set in `~/.archon/config.yaml` (global) or `.archon/config.yaml` (repo-specific).

### Where a run reads `.archon/config.yaml`

`.archon/config.yaml` is one of a run's definitions, with the project's workflows (`.archon/workflows`, which also holds in-repository packs), commands (`.archon/commands` and a configured `commands.folder`), scripts (`.archon/scripts`) and [pack settings](/reference/workflow-language/#pack-settings) (`.archon/packs`). A run that a binding starts, or that `archon workflow run` starts with a worktree, reads all of them from the **base branch as fetched when the run starts, with the files uncommitted in the launch checkout laid on top**: modified, deleted, untracked and gitignored files under those paths, each file on its own. Changes committed on the checkout's own branch are not a layer: a file committed there and not changed since is read from the base branch. Both layers go into the run's source capture, outside every checkout, except `.env` and `.env.*` files: no capture holds one, and a script gets its environment from Archon instead (see [Environment and Isolation](/guides/script-nodes/#environment-and-isolation)). Nothing is copied into the worktree, so a local edit applies to the run and never reaches a commit or pull request it makes. The worktree is cut from the same base commit, so the run's code and its definitions come from one commit.

So a workflow, command, script, pack setting or model alias that lands on the base branch is used by the next run, without pulling it into your checkout, and your own uncommitted edits still apply. The base branch is the one the worktree is cut from: `--base` or the item's landing branch, else `worktree.baseBranch`, else the project's default branch, on `worktree.remote` or the detected remote. A repository with no remote has nothing to fetch: the base is the local branch named as above, else the registered checkout's current branch, as it is for the worktree cut from it.

The launch checkout is the directory the run is started from:

- **`archon workflow run`, `POST /api/run/start`, and chat's `/workflow` and the assistant's `invoke_workflow`:** the project's registered checkout, whatever directory the command runs in and whatever worktree the conversation is bound to. The definitions are read when the start is prepared, before admission.
- **Queued resource starts** (triggers and forge sources): the launch path recorded on the binding. The definitions are read when the start is prepared, before admission. A start that waits in the queue runs on the base commit it was prepared on.

A start is refused, naming the files or the ref, when:

- a file is uncommitted in the checkout and also changed on the base branch since the checkout's merge base with it. You own that conflict: bring the checkout up to date with the base branch and reapply the change, or discard it. Committing it does not help, because only uncommitted files are laid on the base. A local file identical to the base's is not a conflict, and neither are two different files in one directory.
- the checkout has no commit, or shares no history with the base branch.
- git fails to read the merge base of the checkout and the base branch. The refusal carries git's own error.
- git fails to read the checkout's `HEAD`. The refusal carries git's own error, except when the commit `HEAD` names is missing or its branch ref is broken: git reports those as it reports a checkout with no commit, so the refusal says the checkout has no commit.
- the workflow is not at the base branch and not uncommitted in the checkout, such as one committed only on the checkout's own branch. The workflow list (`archon workflow list`, chat's `/workflow list`) reads the checkout as it is, so it still lists such a workflow; the refusal says where the start looked.
- the base branch cannot be fetched or read. There is no fallback to the checkout as it is.
- the run's `.archon/config.yaml`, after the layers are laid, is invalid. The base branch's copy is not validated on its own, so an uncommitted fix to an invalid committed config applies. The registered checkout's copy must still load, because the `worktree.*` settings are read from it.

These runs read their definitions as they are instead:

- **An in-place run** (`--no-worktree`, a workflow with `worktree.enabled: false`, a binding with `isolation: in-place`, a folder project) reads its checkout, which is also its one commit. When the base branch's copy of a workflow and the checkout's copy disagree on whether it runs in place, the start is refused rather than run in a lane the other copy chose. A binding's checks (`archon trigger check`, `archon pack bindings`, and the check a run gets before it starts) read the same copy its start does.
- **An explicit source** (`archon workflow try --source <dir>`, a binding's `launch.discoveryCwd`) reads its workflows, commands and scripts from that directory, and `.archon/config.yaml` from the launch checkout as it is. Its pack settings still come from the base branch with the launch checkout's uncommitted files on top, unless it runs in place, so such a start is refused too when the base branch cannot be read or a settings file changed on both sides. Name the checkout itself this way to run its committed branch changes.

A run that adopts another run's worktree or branch is not one of them: its code comes from that checkout, and its definitions, pack settings included, from the base branch.

The base layer is read from git objects at the base commit, so archive attributes such as `export-ignore` do not drop a committed definition, and a committed symlink to another file or directory in the repository reads that target at the same commit; an uncommitted edit to that target is a local change, listed under the link's path. An initialized submodule under the definition paths, a pack kept in its own repository for example, is read at the commit the base records for it, with its own uncommitted changes on top; one that lacks that commit refuses the start until it is fetched (`git submodule update`).

The run records where its definitions came from in `metadata.workflow_source.definitions`: the remote, branch and commit, and every file taken from the checkout. Its pack settings have a record of their own, `metadata.workflow_source.pack_settings`, with the same fields for the settings files alone. `archon workflow get` and `archon workflow status` print the commit and those files, so a forgotten local edit shows, and the commit the run's code started at when that differs, as it does for a run that continues another run's checkout or reuses a `--branch` worktree.

A run no longer updates your checkout. Creating a worktree fetches the base branch and never moves a locally registered checkout; earlier versions fast-forwarded a clean checkout on the base branch as a side effect. An Archon-managed clone is fast-forwarded to the base branch when it has that branch checked out and holds no work of its own; see **Base branch behavior** below.

The run records the resolved AI configuration (assistant, provider defaults, tiers, aliases, and model bindings) at launch. Resume, a continuation after an answer, child runs, and adoption reuse that record, so later edits to `.archon/config.yaml`, in your checkout or in the run's worktree, do not change a run already started. A resumed run whose definitions came from the base branch reads the rest of its project config from its capture. An adopted run whose prior run has no record reads the adopted worktree or branch instead.

A `workflow:` child of a run whose definitions came from the base branch captures its own definitions when it starts: the parent's captured definitions, config included, with the definition files the parent's checkout (its worktree) changed since the parent started laid on top. A child workflow the run writes in its checkout, or one you fix there before resuming the parent, is the one the child runs. The child's record lists those files under `run_files`. Pack settings are the exception: the child takes the ones its parent started with, whatever the parent's checkout changed. Edits in your own checkout after the parent started do not reach its children.

A path given as an input, such as a policy file, is not a definition: an agent reads it in the run's worktree. A repository-relative path therefore reads the committed file at the base commit, and an uncommitted edit to it does not apply. To try a local edit, pass an absolute path.

Some repo settings are read at launch from fixed places rather than the launch checkout:

- **`worktree.*`** (`baseBranch`, `remote`, `path`, `copyFiles`, `linkFiles`, `initSubmodules`, `postCreate`, `postCreateTimeout`) is read from the project's registered checkout as it is when Archon finds the base branch. A run whose definitions came from the base branch creates its worktree with the `worktree` settings of those definitions, the config the run records, so a setup command changed on the base applies without pulling the checkout. Other runs create it with the registered checkout's. Registration also reads `worktree.remote` from the checkout being registered to select its remote, even for runs using `--no-worktree`.
- **Workflow-source settings** (`defaults.loadDefaultWorkflows`, `defaults.loadDefaultCommands`, `commands.folder`) are read from the run's definitions when it captures its source (the base branch with local changes, the checkout, or `workflow try --source`), and are recorded with that capture.

To change the configuration a run uses:

- **Edit `.archon/config.yaml` before launching.** Committing is not needed; the launch reads your working tree on top of the base branch.
- **A running run keeps its launch config.** To use new config, start a new run, or use `archon workflow run --workflow <name> --project <project> --supersedes <run-id>` to replace a finished one with fresh config. [`archon workflow restart`](/reference/cli/#workflow-restart) keeps the old choices: it starts the run again on the run config and AI configuration the run recorded.
- **Use `--config <file>`** for a one-off layer on a fresh run. It covers the settings listed in [Run-scoped configuration](#run-scoped-configuration).

### Worktree provisioning

`worktree.postCreate` runs sequentially through `bash -c` in the new worktree root, after submodule initialization, `copyFiles` and `linkFiles`, before the checkout becomes available. It also runs when Archon creates a checkout of an existing branch. Reusing or adopting a checkout already on disk skips provisioning. Commands use ordinary shell expansion; workflow variables and node outputs are unavailable. Put setup logic in a script.

Each command has a timeout of `worktree.postCreateTimeout` milliseconds (default `300000`) and receives empty stdin. POSIX setup has no controlling terminal, so commands cannot prompt through `/dev/tty`. On macOS and Linux each command owns a process group. Archon ends the whole group at the timeout, when the command exits (success included), or when its owning Archon process ends, including Ctrl-C, detached-owner cancel/abandon, server exit, and SIGKILL. Background jobs in that group are ended too. Archon confirms the group is gone before completing setup or reporting failure for rollback. A process that starts its own session or group (`setsid`, a daemon), or a service started outside the group (`docker compose up -d`), escapes this cleanup. Use setup to provision a checkout, not to leave a server running.

On Windows the timeout reads the process table and ends the command and every descendant, including one whose parent already exited, each identified by its process ID and creation time; it fails setup when one cannot be ended. Command exit does not end background jobs. Redirect their output so they do not hold setup's output pipes open. Windows owner-stop paths retain their existing tree/console behavior.

The first nonzero exit, timeout, spawn error, unconfirmed group termination, or audit-write failure aborts creation. The error includes the command and captured output with known credentials redacted. Cleanup removes only a clean checkout owned by this attempt; installer output or other changes may leave it locked. Inspect the reported path before unlocking or removing it. A worktree does not sandbox commands or undo external side effects. A stop request while a foreground or server owner remains alive does not interrupt setup. Cancel refuses a pending run whose setup a process on this machine is running (a run that has finished setup and waits for its turn can be cancelled); it cannot see setup running on another machine that shares the database (see [`workflow cancel`](/reference/cli/#workflow-cancel)).

Setup uses the same host subprocess environment as `bash:` nodes: the cleaned host environment plus effective run configuration and managed project variables. Project variables override file-config values; run credential restrictions remain in force. In GitHub App mode setup holds no Archon git credential: it runs before the run binds its own, so Archon's git helper refuses GitHub requests from setup and stops git there, without asking your own credential helpers or askpass program. Where the POSIX `gh` shim runs, `gh` in setup fails the same way; on Windows, which has no shim, `gh` in a run's setup uses the token in `GH_TOKEN`. `GH_TOKEN` still holds the installation token minted for the run's repository, so a tool that reads `GH_TOKEN` itself keeps working. Move a step that needs `git` or `gh` against GitHub into a `bash:` node, which runs with the run's own credential. Archon does not automatically load the target repository's `.env`, including one copied by `copyFiles`. A setup script can explicitly source it.

Started, completed, and failed commands appear in the run audit trail and `workflow logs`. Child setup is recorded on the parent run with the spawning node and child index. Manual worktree creation has no workflow run and writes structured application logs instead.

### Worktree file copying (`worktree.copyFiles`)

`git worktree add` only copies **tracked** files into a new worktree. Anything gitignored — secrets, local planning docs, agent reports, IDE settings, data fixtures — is absent by default. Archon's `worktree.copyFiles` closes that gap: after the worktree is created, each listed path is copied from the canonical repo into the worktree via raw filesystem copy (not git), so gitignored content comes along for the ride.

**Why this matters for agent runs.** A run does its work inside the worktree, so anything the agent needs at runtime has to be there. `.env` is the common case: without it an agent cannot start the project's server, run an integration test, or reproduce a bug that reads local credentials — and nothing errors, it simply finds no configuration. If you want agents to verify their own work by running the thing they changed, list `.env` here.

Copy the **real** gitignored file, never a tracked template. Listing `.env.example` is wrong twice over: the worktree already has it, because it is tracked; and materialising it as `.env` produces placeholder credentials, so a server starts misconfigured instead of failing loudly.

`worktree.copyFiles` is read from the repo's own `.archon/config.yaml`. It is not a global setting — in `~/.archon/config.yaml` it has no effect and loads with a warning.

**Nothing is copied unless you list it.** Archon used to copy `.archon/` into every worktree automatically, because that was the only way a workflow's own commands and scripts could be found from inside the worktree it was running against. Runs now carry their own source (see below), so the implicit copy is gone.

If you relied on it for a gitignored `.archon/config.yaml` holding local settings, list that file explicitly:

```yaml
worktree:
  copyFiles:
    - .archon/config.yaml
```

Copy only gitignored files this way. Copying a **tracked** file overwrites the version the worktree checked out, so if the two differ the worktree starts with an uncommitted change in its `git status`, and an agent that commits everything commits it too. Listing all of `.archon` has the same effect on its tracked workflows, commands, and scripts.

A copy of an untracked file the repository does not ignore shows in the worktree's `git status` as untracked. When Archon creates the worktree it records each such copy it wrote (a copy through a symlinked source included), with a hash of its contents. Merged cleanup (`archon isolation cleanup --merged` and the scheduled sweep) does not count a recorded copy as uncommitted work while it is unchanged: once no open pull request keeps the worktree, Git removes the worktree with the copies in it. A copy edited after it was copied, including by a `postCreate` command, keeps the worktree, as does any file the copy did not write. So does a submodule, and a locked worktree is refused as before. Every removal that is not forced, merged cleanup or not and project deletion included, keeps a worktree in which a file flagged skip-worktree or assume-unchanged is present, because Git's status cannot see edits to it; a sparse checkout's skipped files, absent from disk, keep nothing. A removal that discards on purpose (a forced cleanup, abandoning a run, releasing the worktrees of a repository that is gone) discards such a file too. Changing the file in the main checkout later changes neither result. Every other removal (`archon isolation complete`, completed-run release, stale cleanup) still counts every untracked file as work, and so does merged cleanup for a worktree created before this record existed.

You do **not** need this for workflows, commands, scripts, pack settings, or `.archon/config.yaml`. A run reads them from the base branch with the launch checkout's uncommitted and gitignored files on top, and captures them outside the worktree, so they apply without copying. A `.env` file under those paths is not captured. See [Where a run reads `.archon/config.yaml`](#where-a-run-reads-archonconfigyaml).

**Workflow source no longer travels through the worktree.** When a run starts, Archon freezes the workflow's own `.archon/workflows`, `.archon/commands`, and `.archon/scripts` — plus your home-scoped `~/.archon/` source, so a statically included global workflow is frozen too — into a separate source capture beside that run's artifacts, at `~/.archon/workspaces/<project>/workflow-source/runs/<run-id>/`. It resolves frozen source from there throughout the run; `$ARTIFACTS_DIR` remains the output channel. See [workflow source capture](/reference/cli/#workflow-try). Three consequences:

- The worktree stays clean. Authoring files never appear in its `git status`, and repo validators no longer see packages that came from somewhere else.
- Editing or deleting the authoring checkout mid-run does not change a run already in flight. A resumed run executes the source it started with; the next fresh run picks up your edits.
- Uncommitted workflows work against any target, with no commit, push, or merge — see [`workflow try`](/reference/cli/#workflow-try) in the CLI reference.

**Common entries:**

```yaml
worktree:
  copyFiles:
    - .env                  # local secrets
    - .vscode/              # editor settings
    - .claude/              # per-repo Claude Code config (agents, skills, hooks)
    - plans/                # working docs that aren't committed
    - reports/              # agent-generated markdown reports
    - data/fixtures/        # local-only test data
```

**Semantics:**

- Each entry is a path (file or directory) relative to the repo root — source and destination are always identical. No rename syntax.
- A blank entry fails the config load, naming its position, such as `worktree.copyFiles.1`.
- An entry that names the repository root itself, such as `.` or `./`, fails the config load, naming its position: it would copy the whole repository, `.env` included. One that comes back to the root through its parent, such as `../<checkout name>`, fails worktree creation the same way, before any git work. List the files or directories instead.
- Missing files are silently skipped (`ENOENT` at debug level), so you can list "optional" entries without bookkeeping.
- Directories are copied recursively.
- Per-entry failures are isolated — one bad entry won't abort the rest. The run started in the new worktree reports each other failure (permissions, disk full) as a [notice](/getting-started/operate/#notices-what-the-work-did).
- Path-traversal attempts (entries resolving outside the repo root, or absolute paths on a different drive) are rejected — the entry is skipped and reported the same way.

**Interaction with `worktree.path`:** The copy step runs identically (and is still a no-op with no `copyFiles`) whether worktrees live under `~/.archon/workspaces/<owner>/<repo>/worktrees/` (default) or inside the repo at `<repoRoot>/<worktree.path>/` (repo-local). Both layouts get the same gitignored-file treatment.

### Worktree linked files (`worktree.linkFiles`)

`copyFiles` gives each worktree its own copy. For a large cache, log, or metadata directory that copy wastes disk, slows worktree creation, and leaves every worktree to warm its own. `worktree.linkFiles` makes each listed path in a new worktree a symlink to the same path in the canonical repo, so every worktree uses one directory.

```yaml
worktree:
  copyFiles:
    - .claude/settings.local.json   # small file, a copy is fine
  linkFiles:
    - .serena/cache
    - .entire/logs
    - .entire/metadata
```

**Shared state.** Every worktree and the canonical checkout read and write the same linked directory. Two runs writing the same cache at once can corrupt it or see each other's data, and deleting the content from any worktree deletes it for all of them. Link only data whose tool tolerates several concurrent writers, and copy the rest.

**The path must be ignored as a file.** Git sees a symlink as a file, so an ignore pattern with a trailing slash (`.serena/cache/`) matches the canonical directory but not the link. Write the pattern without the slash (`.serena/cache`), or ignore a parent directory (`.serena/`). The rule must be committed on the branch the worktree is cut from, and pushed when there is a remote. After creating each link Archon asks git whether it is ignored. A link git would show in `git status` is removed, and the run says so in a notice, because an agent that commits everything would otherwise commit an absolute symlink into the repository.

**Semantics:**

- Each entry is a path relative to the repo root; a trailing slash is ignored. The link points at the absolute path of the same entry in the canonical repo.
- An entry missing from the canonical repo is created there as an empty directory first, so the first run's tool writes into the shared directory. List a file only if it already exists.
- A path that already exists in the new worktree (such as a checked-out path) is left as it is, and the run reports that the entry was not linked.
- Links are made after `copyFiles` and before `postCreate`, so setup commands write through them.
- An entry whose link fails, that leaves the repo, or that is an absolute path is skipped; worktree creation goes on, and the run reports it in a notice, as with `copyFiles`.
- A `linkFiles` path may not also be in `copyFiles`, inside a copied path, or contain one (copying runs first and would put a real directory where the link belongs). Every entry must be a non-empty string that does not name the repository root itself. In the project's `.archon/config.yaml`, a blank entry, a copy/link overlap, or an entry that names the root of every checkout (`.`, `./`, `a/..`) fails config loading with an error naming the config file. Only an entry that comes back to the root from a particular checkout, such as `../` followed by the checkout's own directory name, passes config loading; worktree creation refuses it before any git work, with an error that names the entry but no config file.
- Destroying a worktree removes the link, not the canonical content.
- Windows refuses `linkFiles`: worktree creation fails with an error that says so, before any git work. Without elevated rights the only directory link Windows offers is a junction, and Git for Windows treats a junction as a real directory, so `git worktree remove` or a `git clean -fdx` in the worktree would walk into it and delete the shared content in the canonical repo. Use `copyFiles` there, or set `linkFiles: []` in the project to turn off a global list.

`linkFiles` is the one `worktree.*` key that can also be set install-wide in `~/.archon/config.yaml`, for a cache that every project keeps at the same path. A project that sets `worktree.linkFiles` in its own `.archon/config.yaml` replaces the global list rather than adding to it; `linkFiles: []` turns linking off for that project. Loading the global file skips only the repository-root and `copyFiles`-overlap checks on its list; a blank entry still fails it. When a project inherits a global list that overlaps a path it lists in `copyFiles`, or that holds an entry naming the root of every checkout, worktree creation fails and the error names both files; a global entry that names the root only from a particular checkout is refused as above, naming no file. `linkFiles` applies to worktree isolation only; container isolation does not use it.

**Defaults behavior:** The app's bundled default commands and workflows are loaded at runtime and merged with repo-specific ones. Repo commands/workflows override app defaults by name. Set `defaults.loadDefaultCommands: false` or `defaults.loadDefaultWorkflows: false` to disable runtime loading.

**Submodule behavior:** When a repo contains `.gitmodules`, submodules are initialized in new worktrees by default (git's `worktree add` does not do this). Repos without submodules skip this step. Submodule init failure throws a classified error (credentials, network, timeout). The incomplete checkout stays locked for manual inspection because parent-repository status cannot prove that submodules contain no changes. The error names the leftover path. Inspect it and preserve any changes, then finish any needed setup and run `git worktree unlock <path>` for reuse, or remove the checkout. Checkouts with index flags that can hide changes are also preserved when setup fails. Set `worktree.initSubmodules: false` to opt out.

**Blank values and spaces:** Archon trims spaces around `worktree.baseBranch`, `worktree.remote`, `worktree.path` and each `copyFiles` and `linkFiles` entry. A blank one, such as `remote: ""`, fails the config load and names the key. To use the automatic remote, base branch or worktree location, omit the key.

**Remote behavior:** By default, all git operations (fetch, push, branch tracking) use the `origin` remote. If your repo uses a different remote name, configure `worktree.remote`. Resolution order:
1. If `worktree.remote` is set: Uses the configured remote name for all operations.
2. If omitted: Auto-detects — `origin` if it exists, otherwise the sole remote if only one is configured. Merged cleanup is the exception: it judges merges only against `origin` and keeps, with a reason, the worktrees of a repository that has no `origin`.
3. If multiple remotes exist and none is named `origin`: Worktree creation **fails with an actionable error** listing the available remotes and suggesting the config fix. Registration still succeeds but records no repository URL, unless one of the remotes already belongs to a registered project, which refuses it as a second clone. A project registered this way owns none of its remotes, so a later clone of one of them registers as a separate project; set `worktree.remote` before registering to avoid that.

**Base branch behavior:** For a repository with a remote, base synchronization fetches the base branch and never moves a locally registered checkout. An Archon-managed clone is fast-forwarded to the fetched code when it has the base branch checked out, no modified tracked files and no commits the base lacks. Otherwise it stays as it is, and does not follow its base. A run whose new worktree is cut from a managed clone that holds commits on no remote branch, or uncommitted changes to tracked files, says so in a [start notice](/getting-started/operate/#notices-what-the-work-did) that names the branch and commit; [`archon project list`](/reference/cli/#project-list) shows where the clone is. When a run's captured start commit is already present in the repository, worktree creation skips this synchronization. Resolution order:
1. If `worktree.baseBranch` is set: Uses the configured branch. **Fails with an error** if the branch doesn't exist on the resolved remote (no silent fallback).
2. If omitted: Uses the project's stored explicit branch, if present; otherwise resolves the default from the remote's live HEAD advertisement. Renames are followed even when local remote HEAD is stale. A reachable remote with a known symbolic HEAD is required; no branch name is guessed.
3. If a workflow references `$BASE_BRANCH` while its base is unresolved, the node fails. See [`$BASE_BRANCH` fail-fast](/reference/variables/#base_branch-fail-fast) for causes and recovery.

Without a remote, nothing is fetched or synced. The selected base (`--base`, `worktree.baseBranch`, or the registered codebase's stored default branch) is used as a local branch; the checkout's current branch is used only when none is set. Creation fails if the selected local branch is missing, a detached HEAD has no selected base, the fallback current branch has no commit, or a `--from` start point does not exist. See [Base branch precedence](/reference/cli/#base-branch-precedence) for the full resolution order.

**Docs path behavior:** In live runs, the `docs.path` setting controls where the `$DOCS_DIR` variable points. When not configured, `$DOCS_DIR` defaults to `docs/`. Unlike `$BASE_BRANCH`, this variable always has a safe default and never throws an error. Configure it when your documentation lives outside the standard `docs/` directory (e.g., `packages/docs-web/src/content/docs`). Dry runs currently resolve `$DOCS_DIR` to `docs/` regardless of `docs.path`; executable fixtures use their scratch checkout. See the [variable reference](/reference/variables/#workflow-variables).

### Recommended workflows (`recommendedWorkflows`)

Repo owners curate an **ordered list of recommended workflows** in the project's
`.archon/config.yaml`. The console's new-run picker shows that ordered list under
**Recommended for this project** and the remaining choices under **Other workflows**.

```yaml
recommendedWorkflows:
  - archon-ship
  - archon-review
  - archon-plan
```

**Semantics:**

- **List order = pin order.** First entry appears first in both UIs.
- Each entry is a **workflow name** matched against the discovered set (bundled + global + project).
- A name that matches **no** discovered workflow is **silently ignored** (debug log). The list is advisory — a stale entry never breaks discovery.
- An entry that is not a non-empty name, or a value that is not a list, fails the config load, naming `recommendedWorkflows`. Entries are trimmed.
- Search and category filters apply to **both** partitions. If filtering hides all recommended cards, the header is not rendered.
- Key **absent or empty** → flat list, no header, no divider. Zero-config safe.
- The list lives **per-project only** — it is not part of global config (`~/.archon/config.yaml`) and is not per-user.

**Worktree path behavior:** By default, every repo's worktrees live under `~/.archon/workspaces/<owner>/<repo>/worktrees/<branch>` — outside the repo, invisible to the IDE. Set `worktree.path` to opt in to a **repo-local** layout instead: worktrees are created at `<repoRoot>/<worktree.path>/<branch>` so they show up in the file tree and editor workspace. A common choice is `.worktrees`. Because worktrees now live inside the repository tree, you should add the directory to your `.gitignore` (Archon does not modify user-owned files). The configured path must be relative to the repo root; absolute paths and paths containing `..` segments fail loudly at worktree creation rather than silently falling back.

### Container isolation (folder projects)

**Folder projects** run in place by default. Opt into overlay-isolated Docker execution — writes land in an overlay upper layer, not the live root — with the `--container` CLI flag (`container` on `runStart` over HTTP and chat), the `container.enabled` config key, or a workflow's `container.enabled` policy. Every start honours them: the CLI, the console, HTTP, chat, triggers and restarts. Valid on both global and repo `.archon/config.yaml` (repo overrides global per-field):

```yaml
container:
  image: archon-runner:latest # runner image tag (default: archon-runner:latest)
  network: bridge # 'bridge' (default) or 'none' (no egress)
  memoryMb: 4096 # hard memory cap in MiB (positive integer)
  pidsLimit: 512 # process cap / fork-bomb guard (positive integer)
  enabled: false # run folder projects in a container without --container (default false)
```

**Selection precedence:** the start's choice (`--container`, or `container` on `runStart`) > workflow `container.enabled` > config `container.enabled` > `false`. (A workflow `enabled: false` hard-disables relative to config, but the start's choice still wins.) A start that needs a container on a host without a reachable Docker daemon or the runner image is refused as `container_unavailable`; it never runs on the host instead.

**Write-back mode** is a per-workflow policy (not a config key). After a container run finishes, its overlay diff is reviewed before touching the live root:

```yaml
# In a workflow YAML (.archon/workflows/*.yaml):
container:
  write_back: approve # 'approve' (default) pauses at a write-back attention wait; 'auto' applies without pausing
```

**Prerequisites:** Docker, and the runner image built with `bun run build:runner-image` (tags `archon-runner:<version>` + `:latest`). Rebuild existing and custom runner images after upgrading Archon: native fallback requires the current entrypoint's dedicated FUSE mount failure status (78). Docker startup failures, including a missing `/dev/fuse`, and older images returning a generic failure status stop preparation without native fallback. Container mode is **folder-project-only** (a repo project errors). Pausing workflows (attention waits, including the write-back wait) **are** supported — a normal pause `docker stop`s the container (near-zero resources once stopped) and resume rediscovers and restarts it. Failed resume setup marks the run failed. Failed setup or suspension can leave its container running and consuming resources; see [Pause economics](/guides/container-isolation/#pause-economics). `$ARTIFACTS_DIR` is bound read-write at its host path; `$STATE_DIR` is not mounted — see [Container runs and run output](#container-runs-and-run-output) below. For the full flow, pause economics, and security posture, see the [Container isolation guide](/guides/container-isolation/) and `packages/isolation/docker/SECURITY.md`.

### Container runs and run output

Container runs bind `$ARTIFACTS_DIR` read-write at the same absolute path
inside the container and on the host. Write screenshots, reports, and other run output
there: they are available in the host run's artifacts directory without project write-back
and survive container teardown.

The project root is mounted read-only at `/mnt/lower`, and the per-run overlay volume at
`/mnt/upper` holds project changes until write-back. The run's frozen workflow source is
also bound at its host path, read-only. Archon does not mount all of `ARCHON_HOME`.

`$STATE_DIR` is not mounted. Files written there inside the container stay in its ephemeral
layer and disappear when the container is removed. Use `$ARTIFACTS_DIR` for host-visible
run output; use the project working directory for changes that should pass through the
overlay diff and write-back wait.

On rootful Linux daemons, artifact files are initially owned by the container's root user.
When suspending or destroying the container, Archon asks the daemon who its writes land as
and restores host ownership when that is not the host user. Docker Desktop and rootless
daemons already write as the host user and get no `chown`. This is best-effort: a failed
probe is logged as `isolation.container_artifacts_owner_probe_failed` and skips the
hand-back, a failed `chown` is logged as `isolation.container_artifacts_chown_failed`, and
neither stops suspension or destruction. Older resumed runs whose metadata predates the
artifacts bind retain container-local artifact output;
Archon logs `isolation.container_resume_without_artifacts_mount` when recreating them.

## Environment Variables

Environment variables override all other configuration. They are organized by category below.

### Core

| Variable | Description | Default |
| --- | --- | --- |
| `ARCHON_HOME` | Base directory for all Archon-managed files. **Ignored in Docker** — the container always uses `/.archon`. | `~/.archon` |
| `ARCHON_INSTALL_HOME` | The install's home, read only when `ARCHON_HOME` is empty or unset. Archon sets it, with `ARCHON_HOME` empty, for workflow agent nodes and chat turns (see [durable state documents](/reference/workflow-language/#durable-state-documents)); you do not set it yourself. | unset |
| `PORT` | HTTP server listen port | `3090` (auto-allocated in worktrees) |
| `LOG_LEVEL` | Logging verbosity (`fatal`, `error`, `warn`, `info`, `debug`, `trace`). Read from the environment or from `~/.archon/.env` or `.archon/.env`. CLI commands other than `archon serve` log at `warn` unless `--verbose` or `LOG_LEVEL=debug`/`trace` is set (a quieter `LOG_LEVEL` such as `error` is kept); see [CLI logs](/reference/cli/#logs). At `debug` or `trace`, each DAG run compares the usage totals it writes to the run with the sum of its node events, and logs `dag.run_usage_reconciliation_mismatch` with both figures when they differ. | `info` |
| `DEFAULT_AI_ASSISTANT` | Fallback AI assistant when no config file sets the assistant. Overridden by `defaultAssistant` in global config or `assistant` in repo config. Must match a registered provider id. | Only registered provider, otherwise unset |
| `MAX_CONCURRENT_CONVERSATIONS` | Maximum concurrent AI conversations | `10` |
| `SESSION_RETENTION_DAYS` | Delete inactive sessions older than N days. Must be a positive integer; invalid values stop startup. | `30` |
| `ARCHON_VERBOSE_BOOT` | When set to `1`, prints `[archon] loaded N keys from …` lines to stderr at boot. Also enabled by `LOG_LEVEL=debug` or `LOG_LEVEL=trace`. Silent by default to avoid interleaving with interactive command output. | -- |
| `ARCHON_BASH_PATH` | Override the bash executable path used by `bash` nodes and loop `until_bash`. Eagerly validated at resolution time — typos surface immediately instead of as opaque ENOENTs inside the first bash-node fire. | `bash` on Linux/macOS; on Windows, the first existing of the common Git-Bash locations: `%ProgramFiles%\Git\bin\bash.exe`, `%ProgramFiles%\Git\usr\bin\bash.exe`, `%ProgramFiles(x86)%\Git\bin\bash.exe`, `%LOCALAPPDATA%\Programs\Git\bin\bash.exe`, `%USERPROFILE%\scoop\apps\git\current\bin\bash.exe` |
| `WSL_DISTRO_NAME` | Set automatically by WSL in every distro shell. Archon reads it (via `/api/health`) to emit Windows-host-friendly `vscode://vscode-remote/wsl+<distro>/...` "Open in IDE" URIs. You do not normally set this yourself; override it only to force a specific distro name into the URI. | -- (unset outside WSL) |

### AI Providers -- Claude

| Variable | Description | Default |
| --- | --- | --- |
| `CLAUDE_CODE_OAUTH_TOKEN` | OAuth token from `claude setup-token`, used by Claude Code's own login while the install stores no `anthropic` credential. To keep several, import each by name with `archon ai login anthropic --token --name <name>` | -- |
| `CLAUDE_API_KEY` | Anthropic API key. Passed to Claude Code as `ANTHROPIC_API_KEY` when neither `CLAUDE_CODE_OAUTH_TOKEN` nor `ANTHROPIC_API_KEY` is set | -- |
| `TITLE_GENERATION_MODEL` | Lightweight model for generating conversation titles | SDK default |
| `ARCHON_CLAUDE_FIRST_EVENT_TIMEOUT_MS` | Timeout (ms) before Claude subprocess is considered hung (throws with diagnostic log) | `60000` |

Claude Code uses a token or key from its environment when one is set, and its own `claude /login` session otherwise. A fresh Docker container has no login session, so set a token or key there.

### AI Providers -- Codex

| Variable | Description | Default |
| --- | --- | --- |
| `ARCHON_CODEX_ID_TOKEN` | Codex ID token (from `~/.codex/auth.json`) | -- |
| `ARCHON_CODEX_ACCESS_TOKEN` | Codex access token | -- |
| `ARCHON_CODEX_REFRESH_TOKEN` | Codex refresh token | -- |
| `ARCHON_CODEX_ACCOUNT_ID` | Codex account ID | -- |
| `CODEX_API_KEY` | Run Codex on this OpenAI API key instead of the login in your Codex home. Held in the Codex process's memory, never written to `CODEX_HOME`. Codex does not read `OPENAI_API_KEY`. | -- |

### Platform Adapters -- Slack

These variables configure the `chat-slack` plugin. In Docker, a nonempty `SLACK_BOT_TOKEN` declares installation of the image-provided release offline at startup; both tokens are required to connect. Existing installed releases are retained. Remove the tokens from every effective env source and remove the plugin to keep Slack off across Docker restarts. Outside Docker, install the plugin manually. See the [Slack guide](/adapters/slack/).

| Variable | Description | Default |
| --- | --- | --- |
| `SLACK_BOT_TOKEN` | Slack bot token (`xoxb-...`) | -- |
| `SLACK_APP_TOKEN` | Slack app-level token for Socket Mode (`xapp-...`) | -- |
| `SLACK_ALLOWED_USER_IDS` | Comma-separated Slack user IDs for whitelist | Open access |
| `SLACK_STREAMING_MODE` | Streaming mode (`stream` or `batch`) | `batch` |

### Platform Adapters -- GitHub

| Variable | Description | Default |
| --- | --- | --- |
| `GITHUB_TOKEN` | With `WEBHOOK_SECRET`, activates the GitHub adapter in PAT mode. Used for adapter API calls, cloning and forge credentials when `GH_TOKEN` is unset or empty. Archon refuses to start when it is set next to GitHub App credentials. | -- |
| `GH_TOKEN` | Preferred token for adapter API calls in PAT mode, cloning, forge credentials and the GitHub CLI. Takes precedence over `GITHUB_TOKEN`, and with `WEBHOOK_SECRET` activates the GitHub adapter in PAT mode. Archon refuses to start when it is set next to GitHub App credentials. | -- |
| `GITHUB_URL` | Base URL of a GitHub Enterprise Server (e.g. `https://github.example.com`). The adapter and the GitHub App call `<GITHUB_URL>/api/v3`, and HTTPS clones with this exact scheme, host and port use `GH_TOKEN`/`GITHUB_TOKEN` (or the App's installation token in App mode). A value that is not a bare `http(s)://host[:port]` URL fails startup. See [GitHub Enterprise Server](/adapters/github/#github-enterprise-server). | github.com |
| `WEBHOOK_SECRET` | HMAC SHA-256 secret for GitHub webhook signature verification | -- |
| `GITHUB_ALLOWED_USERS` | Comma-separated GitHub usernames for whitelist (case-insensitive) | Open access |
| `GITHUB_BOT_MENTION` | @mention name the bot responds to in issues/PRs | Falls back to `BOT_DISPLAY_NAME` |
| `BOT_DISPLAY_NAME` | The @mention the GitHub bot answers to when `GITHUB_BOT_MENTION` is not set. It is not shown as a name anywhere. | Falls back to `botName` in the global config (`Archon`) |

### Per-user GitHub identity (App mode, optional)

An opt-in layer on top of [GitHub App mode](/adapters/github-app-setup/) that lets each teammate connect their own GitHub identity so workflow commits name the human as author while keeping the ambient Git identity as committer. PR comments and pushes use the connected user's identity. The feature gate turns on when `GITHUB_APP_ID` **and** `TOKEN_ENCRYPTION_KEY` are both set; `GITHUB_APP_CLIENT_ID` is additionally required for the connect (device) flow — set all three. Solo `GITHUB_TOKEN` installs and App-for-bot-only installs are unaffected.

| Variable | Description | Default |
| --- | --- | --- |
| `GITHUB_APP_CLIENT_ID` | The App's **Client ID** (starts with `Iv1.`/`Iv23…`, distinct from the numeric `GITHUB_APP_ID`). Required for the device flow that connects per-user identities. | -- |
| `TOKEN_ENCRYPTION_KEY` | 64-char hex (32 bytes; `openssl rand -hex 32`) used to encrypt stored per-user tokens at rest (AES-256-GCM). **Per-user GitHub identity** requires this + `GITHUB_APP_ID`. **AI credential vault** auto-provisions its own key at `~/.archon/credential-key` — this env var overrides that file on managed/multi-user deploys. **Rotating it invalidates all stored user credentials** — everyone must reconnect. | -- |
| `ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK` | When `false` (default), a workflow run by an **unconnected** user has `GH_TOKEN`/`GITHUB_TOKEN` scrubbed (so `gh`/`git` fail) rather than silently using the shared org/bot token. Set `true` to opt back into the shared token. | `false` |
| `ARCHON_WEB_AUTH_HEADER` | Name of the reverse-proxy-set header Archon trusts to identify the web user (reverse-proxy fallback; still honored alongside Better Auth web login below). Only safe when Archon is reachable **solely** through a trusted proxy that strips client-supplied values and sets the header from the authenticated identity. Use a loopback bind for a same-host proxy or a private container interface for a container proxy; clients must not be able to reach the upstream directly. See the [reverse-proxy contract](/deployment/reverse-proxy/#authentication-and-headers). Absent header → unattributed (never elevated). | `X-Archon-User` |

To connect once the vars are set: `archon auth github` (CLI) or the Web UI **Settings → Connect GitHub** card.

### Web UI login (Better Auth, optional)

Real per-user email/password login for the Web UI, mounted at `/api/auth/*` by [Better Auth](https://better-auth.com). **Opt-in and Postgres-only**: enabled only when **both** `DATABASE_URL` (Postgres) and `BETTER_AUTH_SECRET` are set. SQLite/solo installs can never enable it and behave exactly as before (no login UI). It supersedes the single-user `auth-service` sidecar; the `ARCHON_WEB_AUTH_HEADER` trust above remains a fallback for reverse-proxy deploys.

A Better Auth session resolves to the **canonical** `remote_agent_users` row via the `web` platform identity, so chat/CLI/forge identities and the `role` column live on the one Archon user — Better Auth is only the login mechanism. Better Auth owns four tables prefixed `remote_agent_auth_*` (`user`/`session`/`account`/`verification`), applied automatically on startup. Every web request resolves a `{ userId, role }` auth context (session first, then the trusted header); `role` is explicitly written as `member` for new users, while existing roles are preserved. The operator designates admins with [`archon user role <id> admin`](/reference/security/#users-and-roles); only a run's starter or an admin can act on it, while the local operator always remains allowed. See [Who can act on a run](/reference/security/#who-can-act-on-a-run). Web and CLI conversations are private to their owner; see [Adapter authorization](/reference/security/#adapter-authorization). Run reads stay open: `GET /api/workflows/runs?mine=true` is a non-enforcing "my" filter, not a security boundary.

| Variable | Description | Default |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Session signing secret, **≥32 chars** (`openssl rand -base64 32`). Its presence (with `DATABASE_URL`) is what enables web login. Boot fails fast if set but too short. | -- |
| `BETTER_AUTH_TRUSTED_ORIGINS` | Comma-separated extra origins allowed for CSRF/cross-origin (beyond same-origin). The origin of `ARCHON_PUBLIC_URL` is trusted without being listed here. | -- |
| `ARCHON_AUTH_ALLOWED_EMAILS` | Comma-separated invite allowlist for signup (case-insensitive). Set this to invite teammates. | -- |
| `ARCHON_AUTH_OPEN_SIGNUP` | `true` allows open public signup when no allowlist is set. Default (unset) + no allowlist = signup **disabled** (login only). | `false` |
| `ARCHON_WEB_AUTH_REQUIRED` | When web auth is enabled, gate every `/api/*` and `/mcp` request server-side (401 without a session/identity), except `/api/auth/*` and `/api/health*`. An [operator token](/reference/api/#operator-tokens) passes only on the operator operations, the attention queue and `/mcp`. `false` keeps login-UI-only. | on (when enabled) |

Signup uses email + password (no email verification by default). **Signup posture:** allowlist set → invite-gated (403 for non-listed emails); no allowlist + `ARCHON_AUTH_OPEN_SIGNUP=true` → open; otherwise **disabled** (login only, with a boot WARN) so enabling auth never silently opens public registration. Existing sessions remain valid until expiry even if an email is later removed from the allowlist. When `ARCHON_WEB_AUTH_REQUIRED` is on (default), Better Auth is the real access gate, so the Caddy `forward_auth` sidecar can be retired.

### Database

| Variable | Description | Default |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL connection string for `store: database` (omit to use SQLite; incompatible with `store: files`) | SQLite at `~/.archon/archon.db` under `store: database` |

### Web UI

| Variable | Description | Default |
| --- | --- | --- |
| `WEB_UI_ORIGIN` | Other origins whose pages may call the API, comma-separated, e.g. `https://ui.example.com`. Also makes an origin's host name one Archon answers to, for a console opened over plain `http` under a full domain name. `*` is not taken. See [Requests from other websites](/reference/security/#requests-from-other-websites) | -- (the console's own origin only) |
| `WEB_UI_DEV` | When set, skip serving static frontend (Vite dev server used instead) | -- |
| `ARCHON_BASE_PATH` | Path prefix the UI is published under by a reverse proxy that strips it before forwarding, e.g. `/tools/archon`. See [Serving under a path prefix](/deployment/reverse-proxy/#serving-under-a-path-prefix) | -- (served at the root) |
| `ARCHON_PUBLIC_URL` | The install's public base URL, including any `ARCHON_BASE_PATH` prefix, e.g. `https://archon.example.com/tools/archon`. It must be `https` (`http` only on a loopback host such as `localhost`) and carry no username, password, query or fragment; an invalid value stops `archon serve`. It is the address of `/mcp` for hosted AI clients, web login trusts its origin, an `https` value makes web login's session cookie `Secure` (login over plain http then works on `localhost` but not by LAN address), and OAuth and Events take theirs from it when they land. A workflow's start notice and its result in chat link the run at `<url>/console/r/<run-id>`; unset, the start notice says there is no console link and how to add one. See [Public URL for hosted AI clients](/deployment/public-url/) | -- (no public URL) |

### Worktree Management

| Variable | Description | Default |
| --- | --- | --- |
| `STALE_THRESHOLD_DAYS` | Days before an inactive worktree is considered stale. Must be a positive integer; invalid values stop startup. | `14` |
| `MAX_WORKTREES_PER_CODEBASE` | Max worktrees per codebase before auto-cleanup | `25` |
| `CLEANUP_INTERVAL_HOURS` | How often the background cleanup service runs, and how often `archon serve` and `archon workflow wake --watch` run a [run-file retention](#run-file-retention) pass. Must be a positive integer from 1 to 596 (the runtime timer limit); invalid values stop startup. | `6` |

### Docker / Deployment

| Variable | Description | Default |
| --- | --- | --- |
| `ARCHON_DOCKER` | Whether this is a Docker install, whose Archon home is always `/.archon`. `true` and `false` both decide; unset or any other value means detect it from `WORKSPACE_PATH` and `HOME`. The Compose files set `true`. | detected |
| `ARCHON_DATA` | Host path for Archon data (workspaces, worktrees, artifacts). Compose-only — read by `docker-compose.yml` to choose the bind-mount source for `/.archon`; not read by Archon source code. | Docker-managed volume |
| `ARCHON_USER_HOME` | Host path for `/home/appuser` (Claude/Codex/Pi config, `~/.gitconfig`, shell history). Compose-only — read by `docker-compose.yml` to choose the bind-mount source for `/home/appuser`; not read by Archon source code. Persisted by default to a Docker-managed volume so user state survives rebuilds. | Docker-managed volume |
| `DOMAIN` | Public domain for Caddy reverse proxy (TLS auto-provisioned). `docker-compose.yml` derives `ARCHON_PUBLIC_URL=https://<DOMAIN>` from it; an explicit `ARCHON_PUBLIC_URL` wins. | -- |
| `CADDY_BASIC_AUTH` | Caddy basicauth directive to protect Web UI and API | Disabled |
| `AUTH_USERNAME` | Username for form-based auth (Caddy forward_auth) | -- |
| `AUTH_PASSWORD_HASH` | Bcrypt hash for form-based auth password (escape `$` as `$$` in Compose) | -- |
| `COOKIE_SECRET` | 64-hex-char secret for auth session cookies | -- |
| `AUTH_SERVICE_PORT` | Port for the auth service container | `9000` |
| `COOKIE_MAX_AGE` | Form login session lifetime in seconds, enforced by the auth service | `86400` |

### Telemetry

Archon sends a few anonymous events — `archon_started` (at most once a day each for the CLI and the server, with the store kind: `files`, `sqlite` or `postgresql`), `archon_active` (daily server heartbeat), `chat_turn_handled` (direct chat turn — platform, provider, model, duration, and usage totals, counted as failed when the provider errors mid-turn and as cancelled when the operator stops it; never message content), `workflow_no_match` (agent-reported no-fit count and transport only), `workflow_invoked` (workflow start or resumed segment), `workflow_completed`/`workflow_failed`/`workflow_cancelled` (sent once when the run's final status is saved), and `codebase_registered` (pure count — no name/path/URL). Categorical only: workflow name (real for bundled workflows, `"custom"` for your own), platform, provider id (model id on `workflow_invoked`), node shape (`nodes_<type>` counts, `graph_depth`, `max_fan_out`, `command_refs`, `prompt_chars_bucket`) and feature flags, `derived_from`/`derived_similarity` naming the bundled workflow a custom one was copied from (never the copy's own name), outcome/duration, aggregate provider-reported usage (gross input, output, optional cache-read/cache-write totals plus a flag when those totals are a floor, cost, and loop iterations), a fixed-enum failure class and exit/cancel reason (never error text), a `run_ref` hash that joins one run's events without sending its id, deployment shape (adapter/db/auth booleans and a chat plugin count), OS/arch/version, install channel (`binary`/`docker`/`source`) and build commit, a `schema_version`, and a random install UUID stored at `$ARCHON_HOME/telemetry-id`. `archon plugin add`, `archon plugin update`, `archon provider add` and `archon setup`, the last two only for a provider that was not installed yet, also send `plugin_installed` with the plugin's public GitHub id (`owner/repo[/path]`), its kind and whether it was an add or an update. The id, the one identifier Archon sends, starts with the publisher's GitHub name. Archon sends it so [the plugin marketplace](/plugins/) can count installs. No code, prompts, paths, IP, geo, or error text. Any one of the variables below disables it. See `archon telemetry status` to inspect the live state.

Workflow runs and direct-chat turns both report optional `cache_read_tokens`, `cache_write_tokens`, and true-only `cache_partial`. An unreported axis is absent; a reported zero stays zero. When `cache_partial` is true, cache totals are floors because some contributing results did not report cache usage. When telemetry is enabled and stderr is a terminal, the updated first-run notice appears once again for existing installs to disclose that installing a plugin reports its public id. Headless installs show no notice; use [`archon telemetry status`](/reference/cli/#telemetry) to check the live state and the settings below to opt out.

| Variable | Description | Default |
| --- | --- | --- |
| `ARCHON_TELEMETRY_DISABLED` | Set to `1` to disable anonymous telemetry | -- |
| `DO_NOT_TRACK` | Set to `1` to disable telemetry (de facto standard honored by Astro, Bun, Prisma, etc.) | -- |
| `CI` | When set to `true` (case-insensitive), telemetry is auto-disabled so fork CI runs don't send events | -- |
| `POSTHOG_API_KEY` | Set to `off` / `0` / `false` / `disabled` / empty to disable; set to a `phc_*` key to use a custom PostHog project | Built-in key |
| `POSTHOG_HOST` | Custom PostHog instance URL (first failure on a custom host logs at `warn`) | `https://us.i.posthog.com` |

Whether telemetry is sent, and to which host and key, is the operator's decision: set these variables in the process environment or in `~/.archon/.env`. The env files and configured env that Archon reads from a repository can only turn telemetry off. In its `<cwd>/.archon/.env`:

- A value that opts out applies to commands run in that repository.
- `POSTHOG_HOST`, and a `POSTHOG_API_KEY` that is not an opt-out value, are ignored.
- A value that would lift an opt-out you made with the same variable, such as `DO_NOT_TRACK=0` when you set `DO_NOT_TRACK=1`, is ignored.

The rest of the file still loads. `LOG_LEVEL=debug` shows the file and the ignored names, never the values, in an `env.repo_telemetry_keys_ignored` record.

The repository's root env files (`.env`, `.env.local`, `.env.development`, `.env.production`) supply no telemetry setting. direnv, or sourcing such a file, can still put its values in your shell. When an exported telemetry variable equals the value in one of these files, or that value contains `$`, Archon takes it for the repository's. An opt-out stays. Any other value, such as a `POSTHOG_HOST` or a `DO_NOT_TRACK=0` that may have replaced your `DO_NOT_TRACK=1`, is dropped and telemetry is off until `~/.archon/.env` sets your own: `POSTHOG_API_KEY` for a host or key, the same variable for an opt-out. It compares the files in the directory it starts in and in every directory above it, so a value you export that is also in `~/.env` counts too when you work below your home directory. `archon telemetry status` then names this as the reason. What you set in `~/.archon/.env` applies whatever those files hold.

Archon tells the `archon` commands it starts about a dropped value or a switched-off telemetry through two variables of its own, `ARCHON_TELEMETRY_VALUES_DROPPED` and `ARCHON_TELEMETRY_PARENT_OFF`. It never takes them from an env file or from env configured for a project. When a repository's root env file names one and your shell exports that value, telemetry is off, whatever `~/.archon/.env` sets.

Env configured for a project never steers Archon's telemetry either. That is `env:` in `.archon/config.yaml`, the project's environment variables set in the console, and `env:` in a run config file. The project's own programs get these variables unchanged, except for Archon's own two above, which are left out. For the `archon` commands that nodes, chat and worktree setup run with them:

- Naming `POSTHOG_HOST` or `POSTHOG_API_KEY` turns telemetry off, also when you have your own host and key.
- A value that opts out turns telemetry off, and no value lifts your opt-out.

The `env` block in a repository's `.claude/settings.json` is not covered. In a Claude session it can replace the telemetry variables you exported and Archon's own two, so set yours in `~/.archon/.env`. See [the limit and its exception](/reference/security/#anonymous-telemetry).

An `archon` command inside a [container run](/guides/container-isolation/) sends nothing, because your settings do not reach the container. When an opt-out variable is set in the command's environment, by you or by the project's configured env, `archon telemetry status` names that variable. Otherwise it says that the Archon process that started the command turned telemetry off.

### `.env` File Locations

Archon loads its own environment files, separate from the target repository's app configuration. The CLI and compiled server load `.archon/.env` files at user and repo scope. A server running from source also loads the Archon checkout's root `.env`.

| Path | Stripped at boot? | Archon loads? | `archon setup` writes? |
| --- | --- | --- | --- |
| Target repo `<cwd>/.env` | **yes** (safety guard) | no | never |
| `<archon-checkout>/.env` | yes if the checkout is CWD | source server only, after stripping, without override | never |
| `<cwd>/.archon/.env` | no | yes (repo scope, overrides user scope with the exceptions below) | yes iff `--scope project` |
| `~/.archon/.env` | no | yes (user scope) | yes iff `--scope home` (default) |

**Load order at boot** (every entry point — CLI and server):

1. **Source checkout only:** refuse to start when any file whose name starts with `.env` (`.env`, `.env.local`, `.envrc`, ...) at the root of the Archon checkout the code runs from names `ARCHON_HOME`, `ARCHON_INSTALL_HOME`, `HOME`, `USERPROFILE`, `ARCHON_DOCKER`, `WORKSPACE_PATH`, `PATH` or one of the GitHub App keys [listed below](#env-file-locations), whatever the CWD, naming each file and key. These keys come only from the install env: move them to `ARCHON_HOME/.env` (`~/.archon/.env` by default) or export them, and an export is used as is. Nothing is deleted from the process. A Docker Compose `.env` at the checkout root that holds App keys therefore stops the source CLI and server from the same checkout. Compiled binaries have no checkout and skip this step; Docker images carry only `.env.example`.
2. Strip every key named in `<cwd>/.env`, `.env.local`, `.env.development`, `.env.production`, including shell or direnv values with those names (prevents target-repo env from leaking into Archon). The install-only keys listed in step 1 are the exception: Archon never takes their value from these files and never removes them from its own process, so an `ARCHON_HOME` or GitHub App key you export keeps choosing the install even when the target repo's `.env` names it. The `archon` command (its source shebang runs `bun --no-env-file`), `archon serve` and the compiled binary never let Bun load these files. A source entry started with plain `bun` from a directory whose env files name an install-only key refuses to start, naming the files and keys: Bun has already loaded them, so Archon cannot tell your export from the repo's value. Start it with `bun --no-env-file`. The [telemetry variables](#telemetry) are an exception too: naming one in these files does not remove a different value you export, or any opt-out, and never supplies one. A value that may come from these files, or from the same files in any directory above, is dropped unless it opts out, and telemetry is then off until `~/.archon/.env` sets your own. A source entry started with plain `bun` cannot tell the two apart, so there it drops every value the files name that does not opt out, and says so on stderr. When CWD is the Archon home itself, as for the jobs `archon home backup-schedule` and the other OS schedules install, its `.env` is the install env and is neither stripped nor refused, unless it names a key that decides the home (`ARCHON_HOME`, `HOME`, ...).
3. **Source-checkout server only:** load `<archon-checkout>/.env` without `override`, so values still in the process environment win. This path is resolved from the server source location, independently of CWD. When CWD is the Archon checkout, this deliberately reloads its root `.env` after stripping. The CLI and compiled server skip this step. Step 1 has already refused this file if it names an install-only key.
4. Load `~/.archon/.env` with `override: true` (archon config wins over shell-inherited vars and source-checkout values).
5. Load `<cwd>/.archon/.env` with `override: true` (repo scope wins over user scope, except for the keys it cannot set, below, and telemetry values that would turn [telemetry](#telemetry) on or change where it goes).

The CLI makes exceptions to this order: selected chat scope is read from the explicit `--chat-project-id` argument before Archon env loading; env files and the old `ARCHON_WORKFLOW_CODEBASE_ID` variable cannot supply or override it. Repository env cannot set `GH_CONFIG_DIR`; the CLI preserves the user-scope value, including its absence. Inside a workflow, and in the start-time forge check of a pack that declares `forge:`, an inherited `GH_CONFIG_DIR`, `GH_TOKEN`, `GITHUB_TOKEN` or `COPILOT_GITHUB_TOKEN`, including an empty value, wins over both files. The standalone server follows the general load order above, including repository overrides of `GH_CONFIG_DIR`. See [forge configuration](/reference/forge/#plugin-configuration) and [GitHub credentials](/reference/forge/#github-credentials-and-check-observations).

A repository's `<cwd>/.archon/.env` cannot set `ARCHON_HOME`, `ARCHON_INSTALL_HOME`, `HOME`, `USERPROFILE`, `ARCHON_DOCKER`, `WORKSPACE_PATH`, `PATH` or the GitHub App keys (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_INSTALLATION_ID`), even to an empty value. If it does, Archon refuses to start and names the file and the key. The first seven decide which Archon home and which executables Archon uses, so a repository could otherwise choose which plugins run. The App keys are the install's GitHub identity, which CLI runs and server runs share. Set them in your shell, your scheduler or `~/.archon/.env` instead. When `<cwd>/.archon/.env` is the install's own file, as when you run Archon in your home directory, it is not a repository's: it loads once, as user scope, and nothing in it is refused.

**Seeing what the guard strips.** Commands print nothing about the target repo's `.env` keys they strip. Run `archon doctor` in the repository to see them, and the install-only and telemetry keys those files name, which Archon leaves to your own settings:

```
✓ Target repo .env: 2 keys from /path/to/target-repo/.env, /path/to/target-repo/.env.local are kept out of runs, so the target repo's secrets cannot reach Archon's processes: API_URL, OPENAI_API_KEY. ARCHON_HOME named in /path/to/target-repo/.env, /path/to/target-repo/.env.local only the install env sets; Archon never loads the repo's value
```

Every command that loads its env also logs an `env.cwd_keys_stripped` record at debug level with the same files, the stripped key names (`keys`), the install-only key names (`installKeys`) and the telemetry key names (`telemetryKeys`), when those files name a key. A command whose env loading fails (an Archon env file that cannot be read, or a refused key in `.archon/.env`) exits before the record is written. It is written while Archon loads its env files, before command options apply, so only `LOG_LEVEL=debug` or a more verbose level such as `trace` (in the shell or an Archon env file) shows it: `--verbose` does not, and `--quiet` or `--json` do not hide it. The CLI writes it to stderr; a server writes it with its own logs. Neither the doctor line nor the record ever contains a value.

The `[archon] loaded N keys from …` lines are suppressed by default (they would otherwise interleave with `archon setup`/`archon doctor` checklist output). To enable them, set `ARCHON_VERBOSE_BOOT=1` or `LOG_LEVEL=debug` before running:

```
[archon] loaded 3 keys from ~/.archon/.env
[archon] loaded 2 keys from /path/to/target-repo/.archon/.env (repo scope, overrides user scope)
```

**Which file should I use?**

- **`~/.archon/.env`** — user-wide defaults (your personal `SLACK_WEBHOOK`, `DATABASE_URL`, etc.). Applies to every project.
- **`<cwd>/.archon/.env`** — per-project overrides. Different webhook per repo, different DB per environment, etc. It cannot set `ARCHON_HOME`, `ARCHON_INSTALL_HOME`, `HOME`, `USERPROFILE`, `ARCHON_DOCKER`, `WORKSPACE_PATH`, `PATH` or the GitHub App keys: `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_SLUG` and `GITHUB_APP_INSTALLATION_ID`. Archon reads no other `GITHUB_APP_*` name, so it refuses no other. It can turn [telemetry](#telemetry) off, but not on, and cannot choose its host or key.
- **Target repo `<cwd>/.env`** — **your app's** env file. Archon strips its keys at boot, except the install-only and telemetry keys, and does not load its values.
- **`<archon-checkout>/.env`** — configuration for a server running from Archon source, as described in the [developer guide](https://github.com/coleam00/Archon/blob/dev/CONTRIBUTING.md#getting-started). This is Archon's own checkout, not a separate target repository. Its root `.env` loads even when the server starts with another CWD; when the checkout itself is CWD, its root `.env` is the exception to the target-repo rule above.

```bash
# User-wide
mkdir -p ~/.archon
cp .env.example ~/.archon/.env

# Per-project override (e.g. a different Slack webhook for this repo)
mkdir -p /path/to/repo/.archon
printf 'SLACK_WEBHOOK=https://hooks.slack.com/...\n' > /path/to/repo/.archon/.env
```

## Docker Configuration

In Docker containers, paths are automatically set:

```
/.archon/
├── workspaces/owner/repo/
│   ├── source/
│   ├── worktrees/
│   ├── artifacts/
│   └── logs/
└── archon.db
```

Environment variables still work and override defaults.

## Command Folder Detection

When a workflow names a command, or `/commands` lists them, Archon looks for command files in this order. The first folder that holds a name wins:

1. `.archon/commands/` - Always searched first
2. Configured folder from `commands.folder` in `.archon/config.yaml` (if specified)
3. `~/.archon/commands/` - Shared by all projects

Example `.archon/config.yaml`:
```yaml
commands:
  folder: .claude/commands/archon  # Additional folder to search
```

## Examples

### Minimal Setup (Using Defaults)

Archon uses these defaults without configuration:

- `~/.archon/` for all managed files
- The only registered provider as default AI assistant, otherwise no default
- Platform-appropriate streaming modes

With multiple providers, select a default with `archon setup`, `defaultAssistant` in global config, `assistant` in project config, or `DEFAULT_AI_ASSISTANT`. A run that needs an unset default fails before creating a worktree; workflows can select providers explicitly.

### Custom AI Preference

```yaml
# ~/.archon/config.yaml
defaultAssistant: codex
```

### Project-Specific Settings

```yaml
# .archon/config.yaml in your repo
assistant: claude  # Workflows inherit this provider unless they specify their own
```

### Docker with Custom Volume

```bash
docker run -v /my/data:/.archon ghcr.io/coleam00/archon
```

## Streaming Modes

The `streaming` map in `~/.archon/config.yaml` sets the mode of each chat platform whose plugin declares a streaming setting, such as Slack. The platform's environment variable (`SLACK_STREAMING_MODE`) wins over it. Keys use lowercase kebab-case identifiers of at most 32 characters.

### Stream Mode

Messages are sent in real-time as the AI generates responses.

```ini
SLACK_STREAMING_MODE=stream
```

**Pros:**
- Real-time feedback and progress indication
- More interactive and engaging
- See AI reasoning as it works

**Cons:**
- More API calls to platform
- May hit rate limits with very long responses
- Creates many messages/comments

**Best for:** Interactive chat platforms

### Batch Mode

The assistant reply is sent after AI completes processing. Batch mode joins the assistant's text blocks with separators and drops blank ones; tool calls are not part of the reply. Provider warnings are sent as they arrive.

A warning that arrives mid-block is sent on its own; the two parts of the block stay together in the reply. Adapters may split long replies into multiple platform messages or comments.

```ini
SLACK_STREAMING_MODE=batch
```

**Pros:**
- One assembled assistant reply before delivery; adapters may split long replies
- Fewer API calls
- No spam or clutter

**Cons:**
- Assistant text is held until processing completes
- Longer wait for first response
- Tool calls are not shown in the reply

**Best for:** Issue trackers and async platforms (GitHub)

### Platform Defaults

| Platform | Default Mode |
|----------|-------------|
| Slack    | `batch` |
| GitHub   | `batch` (always, not configurable) |
| Web UI   | SSE streaming (always real-time, not configurable) |

---

## Workflow attention and continuation settings

`workflows:` can be set globally or per repository; repo fields override matching global fields.

| Field | Default | Meaning |
| --- | --- | --- |
| `toolCallAttentionMs` | `1800000` | Milliseconds without reported progress before an open provider tool call or reported background subtask raises advisory run attention. `0` disables publication; positive safe integers override the default |
| `stallMessageLimit` | `2` | Messages the engine sends into a stalled session per node attempt, at least `toolCallAttentionMs` apart; see below. `0` turns them off. At most `10`. Global and repository config only: a run config file or the run API refuses it |
| `autoResumeOnQuotaReset` | `true` | Wait until the reset instead of failing when a provider reports that its usage or credit limit is used up and when it resets, or when a rate limit outlasts its retries. `false` fails the run in both cases |

The earlier `quotaFallbackDelayMs`, `quotaMaxAttempts` and `quotaDeadlineMs` keys are removed: a config file or run config that sets one fails to load with an error naming it. A run whose stored run config still carries them keeps resuming; the keys are dropped when it is read.

Tool-call attention leaves the run and node running. It never kills, fails, cancels, pauses, retries, or resumes work. `workflow attention` lists it as a `stalled` item, and `workflow wait`, `workflow status`, and the console show the affected node, provider, tool, provider title or command, and duration. Providers that declare reported background work also receive advisories for subtasks with no open parent tool, using their task type and description. Subtasks retain their timing when their parent tool completes. A subtask's running update renews its progress; its terminal status clears its advisory. A tool's terminal update clears its advisory; a correlated subtask update renews only its parent tool and clears its advisory until the threshold passes again. Unrelated text or tool events do not count as that tool's progress. Leaving running state hides the advisory, and resume clears old descriptors.

Before a stall is left to the operator, the engine asks the agent. When a node attempt's stream has a stall raised, the engine writes one short message into the same live session: how long the open work has shown no progress and which tool call or background task is open. The message gives no instruction about the work; an agent that is waiting on purpose can say so and keep waiting. The engine never ends or interrupts the call. It sends at most `stallMessageLimit` messages per node attempt (a loop node counts per iteration attempt), at least one threshold apart; after that the stall stays in attention for `workflow end-turn` or `cancel`. Each message is a `stall_message` run event marked `sender: engine` and a row in the run's transcript, so `workflow logs` prints it with the text the engine handed to the provider. `workflow status` shows the latest one under the run, and it is logged as `workflow.stall_message_sent`. These record that the engine handed the message to the provider; a provider that then refuses it reports a `turn_message.refused` warning, and the run records a second `stall_message` with `sent: false, reason: provider_refused` and the provider's error, which `status` and `logs` show in its place.

The agent reads the message at its next step, not inside a running tool call. Claude reads it after the current tool returns, or as a new turn when its turn has ended and it is waiting on background work. Codex adds it to its active turn; once Codex's turn has completed and only background work is running, Codex refuses it, and the refusal is recorded as above. A tool call that never returns is not reached by either: that case stays with attention and `end-turn`, unless the provider can bound the tool itself. On Pi, [`assistants.pi.shellTimeoutMs`](/getting-started/ai-assistants/#pi-config-keys) ends a shell command as a tool error the agent sees and can work around, instead of leaving the turn to the operator. Any provider, including a plugin, whose capabilities declare `turnMessages` (see the [capability matrix](/reference/provider-capabilities/)) is sent messages. One that does not gets none, and while messages are on, the attempt records one `stall_message` event with `sent: false` on its first stall. With `stallMessageLimit: 0` or `toolCallAttentionMs: 0`, nothing is sent or recorded.

The threshold follows the same global, repository, and run-scoped `workflows` layering; `stallMessageLimit` follows only the global and repository layers, because a run's own config is stored with the run and older binaries refuse a key they do not know. It is an operator policy, not a workflow YAML field. Even with publication disabled, open tools and reported live subtasks suspend the silence watchdog before a result. After a result, silence counts toward the node's `idle_timeout` while waiting for settlement, even if work remains live. The node can time out before the attention threshold. A new running wake turn or newly started tool or subtask restores live-work protection until its next result. Streams without live work retain their idle timeout.

Attention stores only ids, timestamps, and bounded display fields. It never copies raw tool inputs, outputs, assistant messages, or reasoning from provider transcripts. Commands are redacted against known credentials from the effective environment and protected credential values, including the tokens inside a delivered subscription grant. Arbitrary secrets unknown to Archon cannot be discovered by that redaction.

This policy is separate from per-node `retry:`. Quota exhaustion is terminal for the current attempt, because retrying in the same provider window only repeats the failure. When the attempt fails this way and the provider reported when the limit resets, the run does not fail. It pauses in a durable wait until that time, and a continuation host continues it once: `archon serve`, `archon workflow wake`, or the CLI process that started the run. The nodes that hit the limit run again. If they hit a limit again, the run waits again, until the new reset. `workflow status`, `workflow get`, the attention queue (item kind `usage_limit`) and the console show the wait with its node and reset time. Cancel or abandon the run to stop it.

The run waits only when every node that failed in that pass hit a usage limit with a reported reset, or a rate limit (below), and the latest of those deadlines is still ahead. This also applies to failed descendants inside loop groups and fan-outs. A node that failed downstream of another failed node, such as an `all_done` node reading a limited node's output, does not prevent the wait, whatever its own error was; it runs again when the run continues, and if it then fails after its upstream succeeded, that failure fails the run. A usage limit whose reset has already passed does not prevent waiting for another node's later deadline: when the run continues, both failed nodes retry. Any other failure, a usage limit without a reset time, or no deadline still ahead fails the run as before. Archon never guesses when a usage limit resets. A container run also fails, because the continuation host cannot continue one; resume it by hand.

A rate limit (`rate_limited`, such as HTTP 429) that still refuses a node after its retries takes the same wait. Its deadline is the provider's reset when the failure reports one that is still ahead; otherwise Archon waits a computed backoff of 5 to 15 minutes, jittered so runs limited together do not retry together. Resume the run to try sooner.

While a run waits for a provider's usage limit or rate limit, a new trigger start whose workflow invokes that provider is held at admission, before it gets a run, a worktree or a branch: it could only pause on the same limit. The provider is the one the waiting node's failure was bound to, or for a loop group the one its forwarded body failure was bound to; a wait owned by a composed fan-out names none, and holds no start. The failure records the credential that ran out too, and the limit holds only starts whose project would spend that credential now; switching the default releases it (see the linked section). The start is queued in its place, whatever its binding's `overlap`, since the limit passes by itself at a recorded time, and the first drain after the reset decides it again in queue order, where anything else that holds a start, such as a full resource, still applies. [`trigger inspect`](/reference/cli/#trigger) and [`workflow attention`](/getting-started/operate/) (`usage_limited_start`) name the provider, its reset time and the waiting run. A start on another provider is admitted as before, and a start by hand (`workflow run`, a chat or API start) is never held for it. The paused run keeps its own place; see [Starts on a provider waiting for a usage limit](/guides/workflow-triggers/#starts-on-a-provider-waiting-for-a-usage-limit).

Only a provider's typed failure class starts the wait; the engine never reads the error text for it. Claude reports a `quota_exhausted` failure, with the reset time, when its subscription window rejects a request or its credit balance runs out. Codex reports `quota_exhausted` when its usage limit is reached, with the reset time of the usage window that is full. Pi does not: its SDK passes Archon only the error text, with no limit signal or reset time. The Pi adapter derives a class from the HTTP status at the start of that text when the SDK writes one there (see [Error classification](/reference/workflow-language/#error-classification)). A Pi usage limit whose text starts with 429 is therefore a `rate_limited` failure, which takes the rate-limit wait above under the same conditions, rather than a `quota_exhausted` one with a reset to wait for. A Pi failure whose text starts any other way, such as a Google error that starts with its JSON body, is `unknown` and does not wait. No other provider reports a structured quota signal.

A run that an older Archon version scheduled under the earlier `quotaMaxAttempts` settings is still `failed` with a scheduled resume, and still wakes at its scheduled time.

## Concurrency Settings

Control how many conversations the system processes simultaneously:

```ini
MAX_CONCURRENT_CONVERSATIONS=10  # Default: 10
```

**How it works:**
- Conversations are processed with a lock manager
- If the max concurrent limit is reached, new messages are queued
- Prevents resource exhaustion and API rate limits
- Each conversation maintains its own independent context

**Tuning guidance:**

| Resources | Recommended Setting |
|-----------|-------------------|
| Low resources | 3-5 |
| Standard | 10 (default) |
| High resources | 20-30 (monitor API limits) |

---

## Health Check Endpoint

`GET /api/health` is the health check for monitoring. It is public, so it needs no credentials:

```bash
curl http://localhost:3090/api/health
```

It returns `"status":"ok"` and a `concurrency` object:

```json
{"active":0,"queuedTotal":0,"maxConcurrent":10,"oldestActiveAgeMs":null,"oldestQueuedAgeMs":null}
```

`active` counts conversations holding a processing slot plus conversations running a background workflow. The [API reference](/reference/api/#health) lists the other fields.

`/api/health` does not check the database. `archon doctor` checks that the database is reachable.

Per-conversation acquisition and queue times are on the authenticated `GET /api/dashboard/conversations`.

**Use cases:**
- Docker healthcheck configuration
- Load balancer health checks
- Monitoring and alerting systems (Prometheus, Datadog, etc.)
- CI/CD deployment verification

---

## Troubleshooting

### Config Parse Errors

If your config file has invalid YAML syntax, Archon stops with an error naming the file:

```
'/Users/you/.archon/config.yaml' is not valid YAML (YAML Parse error: Unexpected token).
```

Common YAML syntax issues:
- Incorrect indentation (use spaces, not tabs)
- Missing colons after keys
- Unquoted values with special characters

Archon does not fall back to default settings: startup, `archon doctor`, run starts and workflow listings fail with this error until the file is fixed.
