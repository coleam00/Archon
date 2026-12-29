---
name: archon-cli-setup-config
description: Install or update Archon and its providers, log in to the agent CLIs, pick the default provider, add the skills and the forge plugin, verify with doctor, and change config.yaml (tiers, aliases, adapters). Read when setting up or updating Archon or changing its configuration.
---

# Setup and config

Install or update Archon, verify it, and change its configuration. Run from the repo you
want to work on unless setting up globally.

## First: is it already working?

```bash
archon --version      # CLI present?
archon doctor         # installed providers, default provider, database, holds, adapters
```

If `doctor` is green, the install works: skip to the skills and the forge plugin if the
person needs them, else to Config files. Only set up what is actually broken. To
move a working install to a newer release, read "Update Archon" below.

A run starts only in a registered project. Register a checkout once with
`archon project add --path <dir>` (add `--folder` for a non-git folder), then pass the
name, id or key `archon project list` shows as `--project`.
To set up the SDLC pack on a project, read `../operate/queues.md` ("Setting up the
pack"): it points at the pack README's setup guide, which is the source of truth.

## Install

The order below is the order to prefer. The full guide is
https://archon.diy/getting-started/installation/.

**1. Quick installer (compiled binary).** A release binary ships without providers.
In a terminal the installer asks which to add; in an agent's shell there is no
terminal, so without `--providers` it adds none. Ask the person which agents they use
(`claude`, `codex`, `pi`), then pass them:

```bash
curl -fsSL https://archon.diy/install | bash -s -- --providers claude,codex
```

Without `INSTALL_DIR` the installer uses `/usr/local/bin` when it can write there,
else `~/.local/bin` or `~/bin` when that folder is on `PATH`, else `/usr/local/bin`
with `sudo`, and `sudo` cannot ask for a password in an agent's shell. If the
installer stops at `sudo`, offer the person both: run the same command themselves in
a terminal, or install into a folder they own that is on `PATH`. The variable goes
before `bash`, not before `curl`:

```bash
curl -fsSL https://archon.diy/install | INSTALL_DIR="$HOME/.local/bin" bash -s -- --providers claude,codex
command -v archon        # must print $HOME/.local/bin/archon; if not, put that folder first on PATH
```

**2. Homebrew (macOS, Linux).** Homebrew adds no providers; add them after:

```bash
brew install coleam00/archon/archon
archon provider add claude codex
```

**3. Source.** Needs `git` and Bun. Source checkouts run Claude, Codex and Pi from
source, so `provider add` is not needed there (it refuses).

```bash
git clone https://github.com/coleam00/Archon && cd Archon
bun install
cd packages/cli && bun link && cd ../..
```

An installed provider must match the CLI version, so a binary update needs its
providers added again ("Update Archon" below). `archon doctor` shows what is
installed and any stale provider. No provider is ever picked silently: a run that needs a missing one fails
before it starts and names the command.

## Agent CLIs and their login

`archon provider add` connects Archon to an agent CLI or SDK; it does not install
it. For each provider the person chose, check the agent itself is installed and
logged in, and install it if not:

- **Claude:** `curl -fsSL https://claude.ai/install.sh | bash`, then the person runs
  `claude` and signs in (`/login`).
- **Codex:** `npm install -g @openai/codex` (or `brew install codex`), then `codex login`.
- **Pi:** `npm install -g @earendil-works/pi-coding-agent`, then `pi /login`.

Login is interactive, so the person usually runs it. On a solo install, the agent's
native login is all Archon needs. https://archon.diy/getting-started/ai-assistants/
has the details per provider.

## The default provider

With exactly one provider installed, it is the default. With two or more, none is
the default until one is set, and `archon doctor` fails on any workflow that needs
one. Ask the person which to use, then:

```bash
archon ai default claude              # or: codex, pi; an optional second argument sets the chat model
```

This writes `defaultAssistant` in `~/.archon/config.yaml`. A repository overrides it
with `assistant:` in its own `.archon/config.yaml`.

## Setup without the wizard

`archon setup` is an interactive wizard (providers, credentials, config, skill), and
an agent's shell cannot drive it. Either the person runs it in their terminal, or
`archon setup --spawn` opens it in a new terminal window for them, or you do the same
steps directly: `provider add`, the agent's native login, `ai default`, `archon skill
add ~`, then `archon doctor`.

### Install the skills

```bash
archon skill add ~                    # recommended: for the user, in ~/.claude/skills and ~/.agents/skills
archon skill add                      # alternative: only this project, in ./.claude/skills and ./.agents/skills
```

The software factory pack (`dynamous-community/archon-software-factory`) has its own
skill. Once the pack is installed (`archon plugin add
dynamous-community/archon-software-factory`), add its skill the same way:
`archon skill add ~ --pack dynamous-community/archon-software-factory`.

When you register the factory's bindings (`archon pack bindings <pack> --repo
<host>/<owner>/<name> --apply`), ask who may start work by adding a label, and propose the
operator's own forge login (`gh api user --jq .login`). Pass the answer as
`--labellers <login,...>`. Without it, anyone who can label an issue or pull request
in the repository starts work on this machine, with its accounts.
Every later apply keeps the answer, so do not repeat the flag; `archon event set
<binding-id> --labellers <login,...>` changes it. The apply adds the GitHub event
source when the install has none. Confirm that a watcher uses the bindings with
`archon trigger check`, and run the same command for each further repository.

## Shared installs

AI credentials belong to the install, stored by name, several per vendor. A run
spends its project's default for the vendor, else the install's; whoever starts the
run does not choose. With stored credentials and no default, runs refuse until one
is set. With nothing stored for a vendor, the provider's own login is used.

```bash
archon ai key set anthropic --name work           # API key (prompt/stdin): anthropic, openai, ...
archon ai login anthropic --name personal         # Claude Pro/Max subscription
archon ai login anthropic --token --name client   # import a `claude setup-token` token
archon ai login openai --name work                # ChatGPT/Codex subscription
archon ai login github-copilot --name work        # GitHub Copilot subscription
archon ai logout anthropic --name client          # remove one
archon credential use --vendor anthropic --name work                    # install default
archon credential use --vendor anthropic --name client --project <p>    # a project's default
archon credential list                            # credentials and every default
archon auth github                                # GitHub identity via device flow
```

## The forge plugin

"Forge" is Archon's connection to the code host (GitHub): pack workflows read and
write issues and pull requests through a forge plugin. The SDLC pack and the
software factory need it, plus a GitHub credential (`gh auth login`, or `GH_TOKEN`
or `GITHUB_TOKEN`):

```bash
archon plugin add coleam00/Archon/plugins/forge-github   # release binaries; source checkouts run it from source
archon forge check --data '{"remote":"<the checkout remote URL>","operations":["pr.view","pr.merge"]}'
```

`forge check` proves access without starting a run: the `remote` form makes one read
on the repository. The engine runs the same check when a pack workflow starts. See
https://archon.diy/reference/forge/#check-forge-access-before-a-run-spends. Other
GitHub-touching workflows may call `gh` directly, so keep it authenticated
(`gh auth status`).

## Config files

| Scope | File | Wins |
|---|---|---|
| Repo | `<repo>/.archon/config.yaml` | over global |
| Global | `~/.archon/config.yaml` | defaults |

Read both before changing anything; change the narrowest scope that fits the ask.
The two files do not take the same keys:

```yaml
# Both files
assistants:
  claude:
    model: <default model for claude nodes>
    # provider-specific options live here too
tiers:                     # how much model a step deserves; keywords small/medium/large
  large:
    provider: claude
    model: claude-<...>
    effort: high
aliases:                   # @name shortcuts resolvable in workflows
  "@fast":
    provider: ...
    model: ...

# Global only
defaultAssistant: claude   # the repo file spells it `assistant:`

# Repo only
defaults:
  loadDefaultWorkflows: true   # bundled archon-* pack
  loadDefaultCommands: true
docs:
  path: docs/                  # where $DOCS_DIR points
env:                           # per-project env vars injected into execution
worktree:                      # global takes only worktree.linkFiles; see below
  baseBranch: main
  copyFiles:
    - .env
```

The full list per file is at https://archon.diy/reference/configuration/.

### Files agents need in worktrees

`git worktree add` carries **tracked** files only. Everything gitignored is absent
from a fresh worktree, `.env` above all, so an agent cannot start the project's
server, run integration tests, or reproduce anything reading local credentials
from the checkout it was handed. Nothing errors; the agent just finds no config.

If a user asks why something works in their checkout but not in a run, check this
first. The fix is one entry:

```yaml
# <repo>/.archon/config.yaml
worktree:
  copyFiles:
    - .env
```

Rules worth knowing before suggesting entries:

- **Repo scope only.** `worktree` is read from `<repo>/.archon/config.yaml`.
  Putting it in `~/.archon/config.yaml` parses and does nothing, except
  `worktree.linkFiles` (below).
- **Copy the real gitignored file, never a tracked template.** Suggesting
  `.env.example` is wrong twice: a worktree already has it, and materialising a
  placeholder `.env` makes a server start against fake credentials instead of
  failing.
- **Entries are plain paths.** Source and destination are always identical; there
  is no rename syntax.
- **Missing entries are skipped silently**, so listing an optional path is safe
  and a contributor without the file is unaffected.
- Nothing is copied unless listed. Workflows, commands, and scripts do **not**
  need an entry: a run freezes its own source.

Other common entries: `.vscode/`, `.claude/`, and local-only fixture or plans
directories. Full semantics, including path-traversal rejection and the
`worktree.path` interaction, are at https://archon.diy/reference/configuration/.

Large caches can be linked instead of copied. `worktree.linkFiles` makes each
listed path a symlink to the canonical repo, so every worktree shares one
directory. Shared means concurrent runs write the same data: suggest it only for
data whose tool tolerates that. Ignore the path without a trailing slash
(`.serena/cache`, not `.serena/cache/`): git sees a symlink as a file, and Archon
removes a link git would not ignore. The rule must be committed on the branch the
worktree is cut from, and pushed when there is a remote. The run reports an entry it
could not link as a notice. `linkFiles` may also be set in `~/.archon/config.yaml`
for every project; a project's own `linkFiles` replaces that list, and `[]` turns
it off. Windows refuses `linkFiles` (a junction is a real directory to git, so
removing the worktree would delete the shared content); use `copyFiles` there.

For global settings, prefer the typed commands over hand-editing; they validate:

```bash
archon ai tier set large claude claude-<model> --effort high
archon ai tier list --json     # configured vs built-in defaults
archon ai alias set @fast pi minimax/MiniMax-M3
archon ai default codex
```

`ai tier`, `ai alias` and `ai default` write `~/.archon/config.yaml`, or with
`--scope user` one person's preferences on a shared install. None of them writes a
repository's `.archon/config.yaml`: a repo override is a hand edit of that file.

Claude and Codex have built-in tiers. Pi has none: a Pi user sets `small`, `medium`
and `large` with `archon ai tier set <tier> pi <vendor>/<model>`.

After edits, confirm with `archon doctor` and one cheap probe:
`archon workflow list` should load with no errors.

## Alternate config layers (per-run model setups)

A user who wants a second model setup, such as a cheap free-model combo or a
premium one, does not need to edit their main config. Create a **sparse YAML
layer** holding only the keys it overrides, and load it per run with `--config`:

```yaml
# e.g. .archon/config.free.yaml; add it to .gitignore if it is one person's setup
tiers:
  small:
    provider: pi
    model: minimax/MiniMax-M3
  large:
    provider: pi
    model: minimax/MiniMax-M3
aliases:
  "@fast":
    provider: pi
    model: minimax/MiniMax-M3
```

Valid layer keys: `assistant` or `defaultAssistant`, `assistants`, `tiers`,
`aliases`, `workflows`, `docs` (with `path`), and `env`. A tier or alias entry
stores the Archon provider separately from the model. For `provider: pi`, the
model is Pi's inner `<vendor>/<model>` reference, such as
`minimax/MiniMax-M3`. The outer `pi/` appears only in a single-string CLI
binding such as `--model large=pi/minimax/MiniMax-M3`.

```bash
archon workflow run --workflow archon-ship --project <project> --branch fix/x --message "..." --config .archon/config.free.yaml
```

Notes:
- The layer applies to that fresh run and its descendants, and a run records it.
  On an item it becomes the item's run config: a later fresh start on the item given
  no `--config` runs on it. `--config-from-run <run-id>` reuses a named run's layer.
  To change the config of items in flight without starting anything:
  `archon workflow config --project <p> [--item <key>] --config <absolute path>`.
- Mutually exclusive with resuming an existing run.
- One-off, ad-hoc rebinding without a file: use `--model tier=provider/model`
  instead; see `../operate/managing-runs.md`.

To help a user decide scope: persistent default → edit config.yaml (below);
a named alternate setup they will reuse → a config layer;
a one-time experiment → `--model` flags.

## Adapters (Slack / GitHub / Web)

Adapters let platforms drive Archon remotely. Each configures via env vars and is
verified by `doctor`. The web UI is the zero-config surface:

```bash
archon serve            # web console; downloads the server and UI on first run (default port 3090)
```

Set up a chat adapter only when the user actually asks to drive Archon from that
platform; do not configure Slack unasked. Slack is the only supported chat
platform and GitHub the only supported forge; others need a community plugin.

## Update Archon

Follow the update guide at https://archon.diy/getting-started/updating/. It updates
without breaking running work: hold new runs (`archon hold set --install`), wait until no run
is live, update with the method Archon was installed with, update the packs and
re-apply their bindings, check the install with `archon doctor` and `archon trigger
check`, withdraw the hold (`archon hold withdraw --install`), and resume the runs that stopped. A
release binary also needs its providers added again (`archon provider add <ids>`)
and its forge plugin updated (`archon plugin update <id>`); the guide says when.

Before updating, run `archon update --dry-run`. It names the upgrading page of each
release the update crosses, with its address (the `upgrading` field with `--json`). Read
each one, oldest first: it lists the breaking changes that need an action from the
operator; do each one it names before withdrawing the hold. When the dry run could not
look them up, or this Archon has no `archon update`, https://archon.diy/upgrading/ lists
every page.

## Project initialization for workflow authoring

Creating `.archon/` content (workflows, commands, scripts) belongs to the authoring
capability: see `../authoring/authoring-workflows.md`. Setup only ensures the CLI works.
