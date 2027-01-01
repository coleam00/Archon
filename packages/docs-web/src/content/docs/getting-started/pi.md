---
title: Pi
description: Read this when you use Pi, one of its extensions, or a local or less common model.
category: getting-started
area: clients
audience: [user, operator]
sidebar:
  order: 5
---

Pi is a coding agent that reaches many model vendors through one provider: Anthropic, OpenAI, Google, Groq, Mistral, xAI, OpenRouter and others, and local servers such as LM Studio or Ollama. Use it when Claude Code and Codex do not offer the model you want.

## Set it up

```bash
archon provider add pi                                     # not needed from source or in Docker
archon ai default pi openrouter/minimax/minimax-m2         # optional: make it the default
```

The provider contains Pi itself. Install the Pi CLI (`npm install -g @earendil-works/pi-coding-agent`) only to log in with `pi /login` or to update the model list.

A model is written `<vendor>/<model-id>`, and the id may contain slashes. Pi has no built-in `small`, `medium` and `large`, so set each tier your workflows use:

```bash
archon ai tier set large pi openrouter/minimax/minimax-m2
```

## Log in

In this order, the first that exists is used:

1. A credential [stored in Archon](/getting-started/credentials/) and chosen for the run.
2. A key in the environment, best in `~/.archon/.env`: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY`, `CEREBRAS_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`, `HF_TOKEN`. Bedrock and Vertex use the cloud's own credentials.
3. Pi's own login in `~/.pi/agent/auth.json`, written by `pi /login`.

- **A Claude subscription does not work through Pi.** Use the `claude` provider, or an Anthropic API key.
- A ChatGPT subscription works on `openai-codex/<model>`. `openai/<model>` needs an API key.
- A key that Pi gets from a command (`!command` in `auth.json`) is read once per process. If it expires, restart `archon serve`.

## Local and custom models

Add the server to `~/.pi/agent/models.json` as Pi documents it, then use `<vendor-id>/<model-id>`. Archon needs no setting of its own. For one GPU, limit the parallel requests:

```yaml
# ~/.archon/config.yaml
concurrency:
  providers: { pi: 1 }
```

A server that reloads its weights can outlast Pi's retries. Raise `retry.maxRetries` or `retry.baseDelayMs` in Pi's own `settings.json`.

If Archon says a model is not in the catalog, run `pi update --models`. Archon never replaces a missing model with another one. Vendors also retire ids, so a model may stop resolving after an update.

## Settings

Pi's own files still count: `~/.pi/agent/settings.json`, then `.pi/settings.json` in the repository, and `AGENTS.md` or `CLAUDE.md` as context. Archon never writes to them. Archon's settings:

```yaml
assistants:
  pi:
    model: anthropic/claude-haiku-4-5
    shellTimeoutMs: 3600000      # ends a shell command that names no timeout
    enableExtensions: true       # default; false loads no extensions
    interactive: false           # default true: extensions may ask in a browser or chat
    env: { MY_EXTENSION_KEY: "1" }   # for the whole process; only in ~/.archon/config.yaml
```

**Pi's shell commands have no timeout by default.** A command that hangs holds its node until someone ends it. Set `shellTimeoutMs` above your longest build: the agent then sees a timeout and goes on.

## Extensions

Pi extensions add tools or change how the agent works. Install them with `pi install npm:<package>`. Archon loads the ones Pi is configured to load, in chat and in runs.

- **An extension in a repository's `.pi/` runs with your permissions.** Read that folder before you run a workflow on a repository you did not write, or set `enableExtensions: false`.
- **An extension that cannot load fails the turn.** The message names each one and why. Fix or remove it, or set `enableExtensions: false` to run without extensions.
- `allowed_tools` and `denied_tools` limit only Pi's built-in tools (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`). They do not limit the tools of an extension.
- Web search and MCP come only from extensions. Archon adds neither to Pi.

Turn an extension's behavior on where it is needed, not for the whole install. A planning flag set in config would also put the node that writes code into planning mode:

```yaml
name: plan-then-build
description: Plan a change, then make it.
provider: pi
model: openrouter/minimax/minimax-m2
nodes:
  - id: plan
    prompt: "Draft a plan for: $ARGUMENTS"
    pi:
      interactive: true
      extensionFlags: { plan: true }
  - id: build
    depends_on: [plan]
    prompt: "Carry out the plan: $plan.output"
    pi:
      extensionFlags: { plan: false }
```

The flags depend on the extension. For a workflow you cannot edit, set the same keys under `assistants.pi.nodes.<node-id>` in config. The node's own `pi:` block wins.
