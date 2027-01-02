---
title: Claude and Codex
description: Read this when Claude Code or Codex is not found, is not logged in, or needs a setting in Archon.
category: getting-started
area: clients
audience: [user, operator]
sidebar:
  order: 4
---

Archon runs Claude Code and Codex through their own programs, with your login, your settings and your project guidance (`CLAUDE.md`, `AGENTS.md`). You install and log in to each agent yourself, on the machine that runs Archon. `archon doctor` shows what it found for each.

If you use several accounts or stored API keys, see [credentials](/getting-started/credentials/): a credential stored in Archon and chosen for a run wins over everything on this page.

## Claude Code

Install it with `curl -fsSL https://claude.ai/install.sh | bash`, or `irm https://claude.ai/install.ps1 | iex` on Windows. Archon needs Claude Code 2.1.327 or newer. On an older one, a Claude node is refused at its start. Run `claude update`.

### Where Archon looks for it

1. `CLAUDE_BIN_PATH` in the environment.
2. `assistants.claude.claudeBinaryPath` in config.
3. `~/.local/bin/claude`, where the installer puts it.
4. `claude` on `PATH`.

The first two are pins: if the path is wrong, Archon fails and does not look further. A path may be the native binary or an npm platform package folder such as `@anthropic-ai/claude-code-win32-x64`. On Windows, use Anthropic's installer: npm's `claude` runs through a batch file, and a node with `output_format` cannot start through one. A source install uses the binary that comes with the Claude Agent SDK unless you pin one. If that binary fails to start on Linux, pin your own.

### Log in

Choose one:

- **Subscription:** run `claude /login` once.
- **Token:** run `claude setup-token` and put the result in `~/.archon/.env` as `CLAUDE_CODE_OAUTH_TOKEN`. Use this where no browser login exists, such as a container.
- **API key:** put it in `~/.archon/.env` as `CLAUDE_API_KEY`.

When several are set, `ANTHROPIC_API_KEY` wins, then `CLAUDE_CODE_OAUTH_TOKEN`, then `CLAUDE_API_KEY`, then the login. **A stray `ANTHROPIC_API_KEY` in your shell bills the API instead of your subscription.** A key in a repository's own `.env` does not reach Archon.

### Do not run Archon as root

Claude Code refuses to work without permission prompts as root, so Archon refuses to start a Claude node when it runs as root. Run Archon as another user. Only in a container or VM that is itself the sandbox, set `IS_SANDBOX=1` in Archon's environment to allow it.

### Settings

```yaml
# ~/.archon/config.yaml, or .archon/config.yaml in a repository
assistants:
  claude:
    model: sonnet                 # sonnet, opus, haiku or a full model id
    settingSources: [project]     # default: [project, user, local]
```

`settingSources` says which of Claude's own settings load. All three do by default; a list you write loads only what it names:

- `project`: the repository's `.claude/`.
- `user`: your `~/.claude/`. A skill that loads from there needs it.
- `local`: your own settings for this repository, `.claude/settings.local.json` and `CLAUDE.local.md`. In chat, also the MCP servers and plugins you added at Claude's `local` scope; a workflow node gets only the ones it names.

Leave out `user` and `local` when your personal hooks and commands should stay out of runs. Loading a source does not activate its skills: a node gets only the skills it names.

Codex and [Pi](/getting-started/pi/) have no such setting: each reads your own guidance as well as the project's. Codex reads the `AGENTS.md` in its home (`~/.codex`, or `CODEX_HOME`); Pi reads the `AGENTS.md` or `CLAUDE.md` in its agent directory, and Archon does not pass its `--no-context-files`, which would turn off the project's too.

An `env` block in these files cannot set `ARCHON_HOME`, `ARCHON_INSTALL_HOME` or `ARCHON_DOCKER` for the agent: an `archon` command it runs acts on the install that started it. The agent can still export another `ARCHON_HOME` in its shell.

**Local settings in a worktree.** A fresh worktree usually has no `settings.local.json`, because Git ignores it. Claude Code then uses the one in the checkout the worktree was cut from, so your local hooks, environment variables and permission rules also apply to a run in a worktree of your own checkout. So does a `model` in that file, for a step whose model neither the workflow nor Archon's config names. There is no need to copy the file into the worktree: Claude reads both files, and where they differ it runs the hooks of both. `CLAUDE.local.md` is not carried over.

## Codex

Install it with OpenAI's installer. On macOS and Linux:

```bash
curl -fsSL https://chatgpt.com/codex/install.sh | sh
```

On Windows:

```powershell
powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"
```

`npm install -g @openai/codex` also works on macOS and Linux, and `brew install --cask codex` on macOS. On Windows npm installs a `codex.cmd`, and Archon does not start a `.cmd` or `.bat` file.

### Where Archon looks for it

1. `CODEX_BIN_PATH` in the environment.
2. `assistants.codex.codexBinaryPath` in config.
3. `~/.archon/vendor/codex/codex`, if you put a binary there.
4. Where OpenAI's installer puts it: `~/.local/bin/codex`, or `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe` on Windows.
5. npm's usual global folders, on macOS and Linux.
6. `codex` on `PATH`. An install in a `CODEX_INSTALL_DIR` is found here, or needs a pin.

Here too a wrong pin fails and is not skipped. Pin the native binary. On macOS and Linux the `codex` that npm puts on `PATH` is a Node script; the native file is `vendor/<target>/bin/codex` in the package `@openai/codex-<platform>`. A source install uses the Codex version Archon depends on.

### Log in

- **ChatGPT subscription:** run `codex login` on the machine that runs Archon, also when that is a server.
- **API key:** put it in `~/.archon/.env` as `CODEX_API_KEY`. Codex does not read `OPENAI_API_KEY`.
- **Docker only:** copy the four login values into the compose `.env` as `ARCHON_CODEX_*`; see [Docker](/deployment/docker/). Outside Docker those names do nothing.

### Settings

```yaml
assistants:
  codex:
    model: gpt-6.1-sol
    modelReasoningEffort: medium      # a workflow's effort: wins over it
    webSearchMode: live               # disabled, cached or live
    additionalDirectories: [/absolute/path/to/other/repo]
```

Your Codex `config.toml` and hooks load as they do for `codex` itself. Plugins and MCP servers load in chat only; a workflow node gets the ones it names.

Some model routes refuse a request that carries both tools and a strict output schema. List those models under `toolFreeStructuredOutputModels`. A node with `output_format` then does its work first and formats its answer in one extra request.

## A run is refused, or the login fails

Before a run starts, Archon checks the logins its nodes need, without a model request.

- **Not connected, or known to be expired:** the run is refused before it creates a worktree. Log in again, then start it again.
- **The check cannot decide,** for example because the vendor did not answer, or because Claude Code does not verify its own login without a model request: the run starts, and a bad login fails its first agent node as `auth`.
- **It works in your terminal but not in a run:** the server or a timer runs with another environment. Put tokens and paths in `~/.archon/.env`, then restart `archon serve`.
- **The model refuses the effort you set:** a run is refused when the vendor's own model list says the model does not offer it. `archon doctor` lists such pairs under "Model efforts".
- **A Codex chat asks for a new chat:** its tools changed with an update. Start a new one.
