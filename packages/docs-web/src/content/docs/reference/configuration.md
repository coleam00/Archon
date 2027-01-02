---
title: Configuration
description: Read this when you change config.yaml, give one run its own settings with --config, or a setting has no effect.
category: reference
area: config
audience: [user, operator]
sidebar:
  order: 8
---

Archon reads settings from two YAML files: `~/.archon/config.yaml` for the install, and `.archon/config.yaml` in a repository for that project. Both are optional. A single run can add its own layer. Secrets and server addresses are [environment variables](/reference/environment/), not settings.

## Which value wins

Later wins:

1. Archon's defaults
2. `~/.archon/config.yaml`
3. `.archon/config.yaml` in the repository
4. Your own tiers and aliases (`archon ai ... --scope user`)
5. The run's `--config <file>`
6. The run's `--model <tier|@alias>=<provider>/<model>`

What a workflow or node sets itself (`provider:`, `model:`, `effort:`) wins over the default assistant and its settings. `DEFAULT_AI_ASSISTANT` is only a fallback: it counts when neither file names an assistant.

**Some variables beat the files:** `BOT_DISPLAY_NAME` beats `botName` (`GITHUB_BOT_MENTION` beats both for the GitHub mention), `MAX_CONCURRENT_CONVERSATIONS` beats `concurrency.maxConversations`, and `SLACK_STREAMING_MODE` beats `streaming.slack`.

`archon project config <project>` shows the merged assistants, tiers and aliases of one project, the names of its variables, and the base branch its settings name with where it comes from, without secrets. `archon pack graph <pack>` shows the result for a pack's registered rules: the model each alias runs on, and which of these layers set it.

## The install's file

```yaml
# ~/.archon/config.yaml
defaultAssistant: claude
assistants:
  claude: { model: sonnet }
  codex: { model: gpt-6.1-sol, modelReasoningEffort: medium }
tiers:
  large: { provider: claude, model: opus, effort: high }
aliases:
  '@reviewer': { provider: codex, model: gpt-6.1-sol }
concurrency:
  runs: 6
  items: { build: 20 }
  providers: { pi: 1 }
retention:
  days: 14
```

## A repository's file

```yaml
# .archon/config.yaml
assistant: codex                  # this project's default assistant
worktree:
  baseBranch: dev                 # default: the remote's default branch
  copyFiles: [.env]               # untracked files each worktree gets
  postCreate: [bun install]       # runs in each new worktree
docs:
  path: docs                      # what $DOCS_DIR means; default docs/
commands:
  folder: prompts                 # a second folder for command files
env:
  API_BASE: https://staging.example.com
recommendedWorkflows: [explain]   # listed first in the console
```

**`env:` is committed with the repository.** Every value must be a string, so quote numbers. Put secrets in the project's Environment variables in the console instead.

## Every key, and which file it belongs to

| Key | File | What it does |
|---|---|---|
| `assistants.<provider>` | both | Settings per agent: [Claude and Codex](/getting-started/agents/), [Pi](/getting-started/pi/) |
| `tiers`, `aliases` | both | [What a model name means](/getting-started/credentials/) |
| `workflows.toolCallAttentionMs` | both | Silence of a tool call before the run is listed as `stalled`. Default 1800000 (30 minutes); 0 turns it off |
| `workflows.stallMessageLimit` | both | Messages Archon itself sends a stalled agent. Default 2; 0 turns them off. `archon workflow steer` works either way |
| `workflows.autoResumeOnQuotaReset` | both | Wait for a usage limit to reset. Default true; false fails the run |
| `container` | both | `enabled`, `image`, `network`, `memoryMb`, `pidsLimit`: [container runs](/guides/container-isolation/) |
| `defaultAssistant` | install | The provider used where nothing else names one |
| `store` | install | `database` (default) or `files`: [storage](/reference/storage/) |
| `concurrency` | install | [How much runs at once](/reference/capacity/) |
| `retention.days` | install | How long ended runs keep their files. Default 14; `false` keeps them |
| `streaming.slack` | install | `batch` (default) or `stream` |
| `attentionNotices`, `itemTracker` | install | [Notifications](/guides/notifications/) |
| `githubApp.tokenRepositories` | install | [Which repositories a token reaches, in runs and in chat](/adapters/github-app-setup/) |
| `forge` | install | [Forge plugins and hosts](/reference/forge/) |
| `chat.plugins` | install | Chat plugins run from a command |
| `botName` | install | The @mention the GitHub bot answers to |
| `assistant` | repository | The project's default provider |
| `worktree` | repository | [Worktrees](/guides/worktrees/). `linkFiles` may also stand in the install's file |
| `docs.path`, `commands.folder`, `env`, `recommendedWorkflows` | repository | As in the example |
| `defaults.loadDefaultWorkflows`, `defaults.loadDefaultCommands` | repository | `false` hides the workflows and commands that come with Archon |

`assistants.pi.env` acts on the whole process. A repository file that sets it is refused.

## Where a run reads the repository's file

A run that works in a worktree reads this file, like its workflows, from **the base branch as fetched when the run starts, with your uncommitted changes on top**. So an edit applies as soon as you save it, and **a change that is committed only on your own branch is not used**. [Where a run works](/guides/worktrees/#which-files-a-run-reads) has the details.

`archon workflow list`, the console and chat show a project's workflows by the same rule, but with the base branch as last fetched. They name the ones a start cannot run. The `worktree` settings that locate the base branch come from the registered checkout.

A run keeps the models, tiers and settings it started with. A resume and its child runs use the same ones, so an edit applies to the next run. Credentials are the exception: they are read fresh. `archon workflow restart` keeps the old settings too. For new ones, start a new run.

## Settings for one run

```bash
archon workflow run --workflow explain --project my-app \
  --config ./cheap.yaml --model large=codex/gpt-6-luna --message "..."
```

`cheap.yaml` holds only what differs. It takes `assistant` (or `defaultAssistant`), `assistants`, `tiers`, `aliases`, `workflows` (without `stallMessageLimit`), `docs.path` and `env`. Any other key is refused, because it has already done its work by then or applies to the whole install.

On an item, the file becomes that item's config for its later runs too. `archon workflow config` changes it.

## A setting has no effect, or the file is refused

Run `archon doctor` in the project. Its **Config files** line lists everything below.

- **A wrong value** stops the load and names the file and the key. Archon never falls back to defaults for a broken file. Fix the value, or set it again with `archon ai ...`, which repairs only the key it writes.
- **An unknown key** is ignored with a warning. Under `retention` and under a registered provider in `assistants` it is refused.
- **A key in the wrong file** is ignored with a warning.
- **The run started before the edit**, or the edit is committed only on your branch. See above.
- **An environment variable beats it.** `.env.example` sets `MAX_CONCURRENT_CONVERSATIONS` and `SLACK_STREAMING_MODE`, so in Docker their config keys do nothing until you delete those lines.
- **The server still has the old file.** `archon serve` reads `~/.archon/config.yaml` once. After an edit, or after `archon ai ...`, restart it. Only `retention` and the `runs`, `resources`, `items` and `providers` limits are read fresh, and what you save in the console applies at once. A repository's file is read at each start.
