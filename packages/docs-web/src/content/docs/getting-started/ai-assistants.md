---
title: AI Assistants
description: Install, authenticate and configure Claude Code, Codex and Pi for Archon.
category: getting-started
area: clients
audience: [user]
status: current
sidebar:
  order: 4
---

Archon needs at least one AI assistant. You can configure several and mix them in one workflow. This page covers what each provider needs installed, how it authenticates, and its `assistants.<provider>` keys in `.archon/config.yaml`.

Which workflow features each provider supports is in the generated [Provider Capability Matrix](/reference/provider-capabilities/). Every config key, with the other settings around it, is in [Configuration](/reference/configuration/).

## Install a provider

Release binaries (quick install, Homebrew) ship without Claude, Codex and Pi. Add the ones you use:

```bash
archon provider add claude codex pi   # any subset
```

`archon setup` asks which to add and then sets up their authentication. An added provider must match the CLI version, so add it again after you upgrade Archon. Adding a provider connects Archon to the agent; it does not install the agent's own CLI. Your native configuration and login (`~/.claude`, `~/.codex`, Pi's `auth.json`) keep working. Source checkouts and Docker images run Claude, Codex and Pi from source with no add step. See [Installation → Providers](/getting-started/installation/#providers).

## Removed providers

The bundled OpenCode and GitHub Copilot providers were removed. A config, workflow or tier that names `opencode` or `copilot` fails with an error that says so. To keep using one, install a community provider plugin that registers that id (`archon plugin add owner/repo`), or build one: see [Adding a Community Provider](/contributing/adding-a-community-provider/).

## Chat tools

In chat, Claude, Codex and Pi launch runs through the native `invoke_workflow` tool, and reach every operator operation through one tool each: the operations the CLI runs as `archon <resource> <action>` and the HTTP API serves under `/api`, such as `projectAdd`, `attentionFeed`, `attentionAnswer`, `runCancel`, `runResume`, `runAbandon`, `waitSignal` and `holdSet`. Each tool is named as the operation is, takes the same input as `--data-file`, and replies with the envelope `--json` prints: `{"ok":true,...}`, `{"ok":false,"refusal":{"code",...}}` with the same refusal codes as the CLI and the API, or `{"ok":false,"error","outcomes":[...]}` when a caller lookup failed partway through an item-wide batch. The tools are the same in project-scoped and unscoped chats, and for everyone in the chat. Who may use each is checked when it is called, as on every other surface: a run operation is refused (`not_permitted`) unless you started the run or are an admin, and an admin operation unless you are the operator or an admin. A run the chat resumes continues on the host that serves the chat: the server, in the conversation the run came from, or a background process for `archon chat`. A wait the chat answers is continued afterwards by a continuation host (the server, or `archon workflow wake`), not inside the chat turn. An answer is recorded at once and cannot be taken back, so say which item you mean.

## Structured output guarantees

When a node sets `output_format`, the parsed output is validated against the schema before downstream nodes see it. A node that produces no schema-valid output fails. A correction never uses up a loop iteration, its usage counts in the node's usage, and an answer cut off by a timeout or an abort is not asked again. An answer the provider stopped at its output-token limit is never accepted and never asked again, even when what was cut off still parses and fits the schema: the node fails as `schema_unmet` with the output limit named, and is retried only under `retry.on_error: schema_unmet` or `all`. This needs a provider that reports why a turn stopped; Codex does not yet, and reports an incomplete response as an error instead. How hard the provider works to produce valid output depends on its tier, which `GET /api/providers` reports as `capabilities.structuredOutput`. Whether Archon asks again after a miss is a separate fact, reported as `capabilities.structuredOutputCorrection`:

| Provider | Tier | How it works | On a validation miss |
|---|---|---|---|
| Claude | enforced | The SDK constrains decoding to the schema. A refusal or `max_tokens` truncation can still bypass the constraint, which is why the output is validated anyway and a `max_tokens` answer is refused. | The Claude SDK retries an invalid answer itself; if it gives up, the node fails. |
| Codex | enforced | The turn's output schema constrains decoding. The output is validated anyway, for the same reason. | The executor asks the same Codex thread to correct it with the schema errors, up to 3 times, then fails the node. The correction sends only the errors, and the agent's work in the thread is kept. |
| Pi | best-effort | The schema, which must have `type: object` at its root, becomes the parameters of a `structured_output` tool the prompt asks the model to call. Pi validates each call and returns errors to the model in the same session; after 3 invalid calls the turn ends without output. A model that answers in text instead has JSON extracted from the reply, never from its thinking. The tool call cannot be forced, so the tier stays best-effort. | The executor asks again in a fresh session with the original prompt and the schema errors, up to 3 times, then fails the node. |

See [Workflow language → `output_format`](/reference/workflow-language/#output_format-for-structured-json) for field access.

## Claude Code

Use Claude Code with a Claude Pro or Max subscription, an OAuth token, or an Anthropic API key.

### Install Claude Code

Archon does not bundle Claude Code. Install it with Anthropic's native installer:

```bash
# macOS / Linux / WSL
curl -fsSL https://claude.ai/install.sh | bash

# Windows (PowerShell)
irm https://claude.ai/install.ps1 | iex
```

Homebrew (`brew install --cask claude-code`), npm (`npm install -g @anthropic-ai/claude-code`) and winget (`winget install Anthropic.ClaudeCode`) work too. See [Anthropic's setup guide](https://code.claude.com/docs/en/setup).

### Binary path configuration (compiled binaries only)

A compiled Archon finds Claude Code in this order:

1. `CLAUDE_BIN_PATH` in the environment.
2. `assistants.claude.claudeBinaryPath` in `~/.archon/config.yaml` or a repository `.archon/config.yaml`.
3. The native installer's path: `~/.local/bin/claude`, or `%USERPROFILE%\.local\bin\claude.exe` on Windows.
4. `claude` (`claude.exe` on Windows) on `PATH`, which covers Homebrew and npm global installs.

If none resolves, the first Claude query fails with install instructions. Run `which claude` (or `where claude` on Windows) to find the path. Archon accepts the native binary, an npm `cli.js` (`$(npm root -g)/@anthropic-ai/claude-code/cli.js`), or an npm platform-package directory such as `@anthropic-ai/claude-code-win32-x64`, which it expands to the `claude` executable inside. The Docker image sets `CLAUDE_BIN_PATH` when the container starts.

A configured or installed Claude Code must be 2.1.327 or newer. Archon sends a workflow node's plugin settings, its `sandbox:` and its `mcp:` servers over stdin rather than the command line, and an older Claude Code fails those nodes at startup. `archon doctor` reports the Claude Code version and fails below 2.1.327, telling you to run `claude update`; a Claude node on an older host Claude Code is refused at start with the same message. A container run's Claude Code is not checked. Below 2.1.334, Archon no longer retries a resume of a missing session on a fresh session: the node fails with Claude Code's own error instead.

A source install (`bun run`) uses the binary bundled with the Claude Agent SDK. Set `CLAUDE_BIN_PATH` or `claudeBinaryPath` only to override it, most often on glibc Linux, where the SDK can pick the musl build first and fail to start. An explicit path that is invalid fails in both modes instead of falling back.

Archon asks Claude Code for session-state events and finishes a node when the session goes idle after its final result. The CLI the bundled SDK ships emits them. A configured binary that does not still works if its process exits after the turn. If the process hangs instead, the node fails at the idle timeout, saying the provider never signalled that its turn settled.

### Authenticate Claude Code

Claude Code authenticates from its environment, or from its own login when the environment has no credential. Pick one:

- **Subscription login.** Run `claude /login` once. This is the default for a solo install.
- **OAuth token.** Run `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...` in `~/.archon/.env`.
- **API key.** Create a key at [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys) and set `CLAUDE_API_KEY=sk-ant-...`. Archon hands it to Claude Code as `ANTHROPIC_API_KEY` only when neither `CLAUDE_CODE_OAUTH_TOKEN` nor `ANTHROPIC_API_KEY` is set, so an OAuth token wins over `CLAUDE_API_KEY`. `archon setup` saves the key you enter as `CLAUDE_API_KEY`.

When both `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` are set, Claude Code uses `ANTHROPIC_API_KEY`. `archon setup` warns when one of these three keys, set in your shell or in either Archon env file, overrides the login, token or key you chose, and lists every place to remove it from.

With `store: database`, a credential stored in Archon and chosen for a project or the install takes precedence over these settings for its runs; these settings apply only while nothing is stored for the vendor (see [Named credentials](#named-credentials-and-ai-settings)).

### Claude config keys

```yaml
assistants:
  claude:
    model: sonnet          # sonnet, opus, haiku, a claude-* id, or inherit
    settingSources:        # default: [project, user]
      - project            # <cwd>/.claude/
      - user               # ~/.claude/
    claudeBinaryPath: /absolute/path/to/claude   # optional, see above
```

`settingSources` sets where the Claude Agent SDK discovers `CLAUDE.md`, skills, commands, agents and hooks. Use `[project]` to leave out your personal `~/.claude/`, or `[]` for a node with no setting sources. Discovery only makes a skill eligible: a workflow node activates exactly the skills its `skills:` list names. See [Claude settingSources](/reference/configuration/#claude-settingsources).

## Codex

Use Codex with a ChatGPT subscription login or an OpenAI API key.

### Install the Codex CLI

Archon does not bundle the Codex CLI in a compiled install:

```bash
npm install -g @openai/codex   # any platform; on Windows OpenAI recommends WSL2
brew install codex             # macOS
```

Native binaries are on the [Codex releases page](https://github.com/openai/codex/releases). See [OpenAI's Codex CLI docs](https://developers.openai.com/codex/cli).

A compiled Archon finds Codex in this order:

1. `CODEX_BIN_PATH` in the environment.
2. `assistants.codex.codexBinaryPath` in config.
3. A binary you place at `~/.archon/vendor/codex/codex` (`codex.exe` on Windows).
4. npm's default global install locations: `~/.npm-global/bin/codex`, `/opt/homebrew/bin/codex` and `/usr/local/bin/codex`, or `%APPDATA%\npm\codex.cmd` and `%USERPROFILE%\.npm-global\codex.cmd` on Windows.
5. `~/.local/bin/codex`, where Codex's standalone installer puts it (`codex.exe` on Windows).
6. `codex` on `PATH` (`codex.exe` on Windows).

For a binary in none of these places, set the path explicitly, to the native `codex` binary itself. The `codex` an npm global install puts on `PATH` is a Node launcher; its native binary is `vendor/<target>/bin/codex` inside the package's `@openai/codex-<platform>` dependency.

A source install runs the binary from the `@openai/codex` package Archon depends on, unless you set a path.

### Authenticate Codex

By default Codex uses the login in your Codex home (`~/.codex`, or `CODEX_HOME`), exactly as `codex login` left it. Outside Docker, Archon never writes to that directory.

- **Login on the host.** Run `codex login` on the machine that runs Archon. This works for a server too.
- **API key.** Set `CODEX_API_KEY` in Archon's environment, for example `~/.archon/.env`. Archon passes it to the Codex process in memory. Codex does not read `OPENAI_API_KEY`.
- **Copied login tokens, Docker only.** For the Docker image, run `codex login` on another machine and copy the four values from `~/.codex/auth.json` into `.env`:

  ```ini
  ARCHON_CODEX_ID_TOKEN=eyJhbGc...
  ARCHON_CODEX_ACCESS_TOKEN=eyJhbGc...
  ARCHON_CODEX_REFRESH_TOKEN=rt_...
  ARCHON_CODEX_ACCOUNT_ID=6a6a7ba6-...
  ```

  At each start, the container's `setup-auth` step writes them to `~/.codex/auth.json`. They are not a credential Codex reads, so the server logs `agent_credential_not_checked` for Codex at startup and starts anyway; the Codex login written from them is what Codex uses. Outside Docker nothing turns them into a login, so a host needs its own `codex login` or `CODEX_API_KEY`. The `ARCHON_` prefix keeps the values from overriding a Codex login, because Codex reads `CODEX_ACCESS_TOKEN` itself. Archon reads only the `ARCHON_CODEX_*` names: if your `.env` still has the old unprefixed `CODEX_ID_TOKEN`, `CODEX_ACCESS_TOKEN`, `CODEX_REFRESH_TOKEN` and `CODEX_ACCOUNT_ID` setup lines, rename them to the `ARCHON_CODEX_*` names.
- **Stored credential.** With `store: database`, an `openai` credential stored in Archon (`archon ai key set openai --name <name>` or `archon ai login openai --name <name>`) and chosen for the project or the install takes precedence over the native login, in workflows and in chat. An API key reaches Codex as `CODEX_API_KEY`; a ChatGPT subscription logs the Codex process in, in memory. A subscription token that expires during a run fails the turn with `auth`, and resuming the run picks up the refreshed token.

Before a run, Archon checks that Codex can resolve its native login. With no stored login the check reports Codex not connected: log in through Codex or connect a credential. A stored login that cannot be refreshed blocks the run until you run `codex login` again. An error or malformed response leaves the check inconclusive, not proof of a bad login. The stages of the check are in [credential preflight troubleshooting](/reference/troubleshooting/#codex-credential-preflight-fails-while-other-codex-work-succeeds).

### How Archon runs Codex

Each Codex turn runs on its own `codex app-server` process. Your Codex config, hooks and `AGENTS.md` guidance load as they do for `codex` itself. In direct chat your plugins and MCP servers load too. A workflow node loads only the MCP servers its `mcp:` file declares and the plugins its `plugins:` list names, with ChatGPT apps off (see [Plugins](/reference/workflow-language/#plugins)). Failed turns carry a typed failure class from Codex's own error code; the classes are listed under [Error classification](/reference/workflow-language/#error-classification).

Codex chats get Archon's `invoke_workflow` tool, and the operator operation tools, through Codex's experimental dynamic-tool API. The tool catalog is fixed when a thread starts. If a chat predates Archon's record of that catalog, or the tools have changed since (an Archon upgrade that adds an operation changes them), Archon asks you to start a new chat before it runs a model turn.

In workflow nodes Archon turns Codex's automatic skill catalog off, so a prompt invokes an installed skill from `.agents/skills/` explicitly with `$skill-name`. Direct chat keeps native discovery. See [Per-Node Skills](/guides/skills/#codex-compatibility).

### Codex config keys

```yaml
assistants:
  codex:
    model: gpt-6.1-sol
    modelReasoningEffort: medium  # minimal, low, medium, high, xhigh, max, ultra or persistent
    webSearchMode: live           # disabled, cached or live
    additionalDirectories:
      - /absolute/path/to/other/repo
    codexBinaryPath: /absolute/path/to/codex   # optional, see above
    toolFreeStructuredOutputModels:            # routes that reject tools and a strict schema together
      - glm-5.3
```

A workflow's `effort:` overrides `modelReasoningEffort`.

Some model routes reject a request that carries both tools and a strict output schema. On a model listed in `toolFreeStructuredOutputModels`, a node with `output_format` runs its tool turn without the schema, then one final turn on the same thread with the schema and no tools. That costs one extra model request per node. The list matches only a model Archon resolves (`assistants.codex.model`, a tier, an alias or the node's `model:`), not one set in Codex's own `config.toml`. The list is read live, so a resumed run uses the current list.

The final turn drops the tools a Codex model catalog entry adds (`tool_mode`, `experimental_supported_tools`, `apply_patch_tool_type`): its process loads a catalog whose only entry is that model with no tools. The entry keeps the context window Codex reported for the tool turn, so Codex compacts the conversation before the final turn at about the size it would for the tool turn. Codex multi-agent is off on these threads, with one limit: Codex keeps a catalog entry's `multi_agent_version: v2` with the thread, so that entry's collaboration tools (`spawn_agent`, `send_message` and the rest) stay on both turns, including the final one. If such a model's route rejects them, drop `multi_agent_version` from that model's entry in the catalog Codex loads (`model_catalog_json` in Codex's `config.toml`; `codex debug models` prints the current one).

## Pi

Pi (`@earendil-works/pi-coding-agent`) is a coding-agent harness the Archon core team maintains alongside Claude and Codex. One `provider: pi` reaches Anthropic, OpenAI, Google (Gemini and Vertex), Groq, Mistral, Cerebras, xAI, OpenRouter, Hugging Face, and local models such as LM Studio, ollama and llamacpp.

### Install Pi

Add Pi with `archon provider add pi`. The provider embeds the Pi SDK, so you need the Pi CLI only to log in with `pi /login` or to refresh the model catalog. Source installs include the provider already. Install the CLI with `npm install -g @earendil-works/pi-coding-agent`.

`archon setup` can configure Pi: pick **Pi**, choose a backend, then either use the login Pi already has from `pi /login` or paste a key. If `~/.archon/config.yaml` already sets a different Pi model, setup asks whether to keep it before the login-or-key question, and that question then names the backend of the model you keep. If `~/.archon/config.yaml` does not load, for example because another block in it is invalid, setup stops before it asks about the backend. It prints the error, which names the file and the setting, and changes neither `config.yaml` nor the `.env` file; provider plugins it already installed in that run stay installed. Fix the file and run setup again. Setup saves the model to `~/.archon/config.yaml` the way `archon ai default` does, keeping your comments and other settings; when Pi is the default assistant, setup writes the same file as `archon ai default pi <model>`. When the file cannot take the change in place without altering another setting, setup warns and leaves the file unchanged. Cancelling the model question stops setup before it changes `config.yaml` or the `.env` file; provider plugins it already installed in that run stay installed. A pasted key goes in the `.env` file `--scope` selects (`~/.archon/.env` by default), and setup asks before replacing a different value already saved for that key. Because Archon uses a backend key from the environment over Pi's login, picking the login while such a key is still set makes setup say where it is: it offers to remove the key from the `.env` file it writes, and asks before going on when the key is in your shell, the other scope's `.env`, or `config.yaml`. Setup can't see codebase env vars set in the Web UI or stored credentials, and those win over Pi's login too.

### Authenticate Pi

Archon reads your Pi credentials from `~/.pi/agent/auth.json`, written by `pi /login`, and from environment variables. Environment variables win per request, so codebase-scoped overrides work. A stored credential that Archon delivers wins over all of them. Archon hands it to Pi as request data, held in memory: it is never written to disk and never placed in Pi's environment, so Pi's tools cannot read it.

`pi /login` covers these OAuth subscriptions: OpenAI ChatGPT Plus or Pro, GitHub Copilot, Google Gemini CLI, Google Antigravity and the Google AI Ultra plan (`google-ai-ultra`). Archon cannot connect or deliver a Google AI Ultra login; it uses only the one Pi stored.

Key-based backends read these variables:

| Pi provider id | Env var |
|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `google` | `GEMINI_API_KEY` |
| `groq` | `GROQ_API_KEY` |
| `mistral` | `MISTRAL_API_KEY` |
| `cerebras` | `CEREBRAS_API_KEY` |
| `xai` | `XAI_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |
| `huggingface` | `HF_TOKEN` |

The full map is generated from the installed Pi SDK (`bun run generate:pi-vendor-map`) and covers every other key-based backend, such as DeepSeek, Together, Fireworks and Azure OpenAI. Amazon Bedrock and Google Vertex use ambient cloud credentials (the AWS chain or gcloud ADC).

For Anthropic models, use `provider: claude` with a Claude subscription, or give Pi an `ANTHROPIC_API_KEY`. Claude Pro or Max OAuth through Pi, including a native `pi /login` session, is not supported: Anthropic can reject Pi's default system prompt on subscription tokens. Archon never delivers its stored Claude subscription to Pi.

Local and custom endpoints need no Archon configuration. Register them in `~/.pi/agent/models.json` as Pi documents, then reference them as `<pi-provider-id>/<model-id>`. With no credential found, Archon continues and Pi connects to the endpoint.

Pi caches the result of an API key stored as `!command` in `auth.json` for the life of the process, keyed by the command text. All Pi nodes in one Archon server share that cache. If the command returns a short-lived token, the server keeps sending it after it expires. Restart the server to run the command again, or use a longer-lived credential. Keys and headers from `models.json` commands are not cached this way.

### Pi config keys

```yaml
assistants:
  pi:
    model: anthropic/claude-haiku-4-5   # <pi-provider-id>/<model-id>
    enableExtensions: true              # default true; false skips extension discovery
    interactive: true                   # default true; false loads extensions with no UI bridge
    extensionFlags:                     # per-extension flags, like Pi's --flag switches
      plan: false
    nodes:                              # per-node extension posture, keyed by node id
      plan: { interactive: true, extensionFlags: { plan: true } }
    env:                                # set in process.env for extensions; shell env wins
      PLANNOTATOR_REMOTE: "1"
    maxConcurrent: 2                    # install-wide cap on concurrent Pi attempts; read from ~/.archon/config.yaml
    shellTimeoutMs: 3600000             # default deadline for a shell command that names none
```

`env` applies to the whole process, and `maxConcurrent` is an install-wide cap enforced by [provider admission](/reference/configuration/#provider-concurrency-caps); repository `.archon/config.yaml` and per-run `--config` layers refuse both. Set them in `~/.archon/config.yaml`. `shellTimeoutMs` is neither: it is read per turn, so a repository or run layer can set its own. Use codebase env vars, not `assistants.pi.env`, for secrets that vary per project.

Pi's shell tools have no default timeout, and an open tool call suspends the node's `idle_timeout`: a command that never returns — a blocked pipe, a FIFO open, a `read` on a terminal — holds the turn until an operator ends it. `shellTimeoutMs` gives every `bash` and `powershell` command that names no timeout of its own a deadline, including a shell the agent activates later in the turn. The command then ends as a tool error (`Command timed out after N seconds`), which the agent sees and can work around, and the turn's work stays. A command that names its own `timeout` keeps it, so an agent that knows it needs longer still can. It applies to every Pi node and to chat; leave it unset (the default) and Pi behaves as before.

Set it above the longest command you expect — a default deadline cannot tell a long build from a hang. Without it, a hung command shows up as a [`stalled` item](/getting-started/operate/#find-the-runs-that-need-you) once its call makes no progress for `workflows.toolCallAttentionMs`, and `archon workflow end-turn` ends the whole turn and discards its unfinished work; this ends one command and keeps the turn. The value is a whole number of milliseconds up to Pi's own maximum, `2147483647` (about 24.8 days); a larger one is refused, because Pi rejects it before spawning and every command would then fail.

Model references can nest slashes, as in `openrouter/qwen/qwen3-coder`. Archon reads Pi's model catalog from `~/.pi/agent/models-store.json`, or `$PI_CODING_AGENT_DIR/models-store.json` when that variable is set. If a model is newer than your catalog, run `pi update --models` and retry. Pi releases also retire model ids, so a model you set in `assistants.pi.model` or on a node can stop resolving after you upgrade Archon; the error says the id is not in the catalog. Pick a supported id from the models Archon's Pi offers and set the replacement yourself. The console's **Settings** model fields list the Pi models the connection for the scope you edit offers: the install's own Pi login and env, or the install's chosen stored credentials (see [Named credentials and AI Settings](#named-credentials-and-ai-settings)). The list is what Pi resolves as available for that connection, without a model request: Pi's backends have fixed catalogs and Pi checks only that a credential is configured, so a key the vendor has revoked still lists its backend's models until a turn uses it. `pi --list-models` is not a substitute: it lists only models that a standalone Pi login can reach, so it shows nothing for a backend whose credential exists only in Archon. Archon never refreshes the catalog itself and never substitutes another model when a lookup fails.

Pi names Azure models `azure/<model-id>`, including Foundry Chat Completions deployments. If you are upgrading from Pi 1.0.2 or earlier, change `azure-openai-responses` to `azure` in your Archon model references and in Pi's own `auth.json`, `models.json` and `settings.json`. Archon does not rewrite Pi's files. See the [Pi 1.0.3 release notes](https://github.com/earendil-works/pi/releases/tag/v1.0.3).

If you are upgrading from Pi 1.7.0 or earlier and a custom entry in Pi's `models.json` uses `"api": "openrouter-images"` for a chat-completions image model, change it to `"api": "openrouter-chat-images"`. Since Pi 1.8.0, `openrouter-images` sends requests to OpenRouter's `/images` endpoint instead. Archon does not rewrite Pi's files. See the [Pi 1.8.0 release notes](https://github.com/earendil-works/pi/releases/tag/v1.8.0).

### Pi settings and context files

Every session starts from `~/.pi/agent/settings.json`, with `<repo>/.pi/settings.json` on top. Edit those files for retries, transport, compaction, thinking budgets and the default model; you do not restate them in Archon's config. Archon never writes to them, and changes made during a session are discarded when it ends. Missing files fall back to Pi's defaults, and a file that fails to parse is logged as `pi.settings_load_error` without stopping the session.

Pi keeps its native context-file discovery: `~/.pi/agent/AGENTS.md`, plus `AGENTS.md` or `CLAUDE.md` in the project and its parent directories. `AGENTS.override.md` replaces the ordinary file in the same directory.

### Retries

Pi retries a failed model request inside its own agent loop, under the `retry` block of Pi's own settings; Archon adds no switch of its own. Each attempt shows in the run log as a `pi.auto_retry` warning. A turn that still fails reaches the node with the class justified by the HTTP status at the start of its error text, or as `unknown` when the text starts some other way, and that class decides whether the node's own `retry:` tries again. [Pi retries inside its own runtime](/reference/workflow-language/#pi-retries-inside-its-own-runtime) says which failures Pi retries and how its attempts multiply with the node's, and [the usage-limit wait](/reference/configuration/#workflow-attention-and-continuation-settings) says when a rate-limited run pauses instead of failing.

A local model server that reloads its weights after a restart can outlast Pi's default retry budget; raise `retry.maxRetries` or `retry.baseDelayMs` in Pi's settings for it.

### Extensions

Pi extensions are packages installed with `pi install npm:<package>`, or your own local files, that hook into the agent's lifecycle. They can add tools, intercept tool calls or block for human review. Archon loads them by default.

`allowed_tools: []` does not restrict user Pi extension tools, and `denied_tools` cannot block them. These fields filter only Pi's `read`, `bash`, `edit`, `write`, `grep`, `find`, and `ls` coding tools, before Archon adds separately supplied tools. Archon's chat tools when supplied, and `structured_output` when requested, also remain outside the filter. See [workflow tool restrictions](/reference/workflow-language/#allowed_tools-and-denied_tools-for-tool-restrictions) for selection and precedence.

Extensions remain user-owned. To disable an unwanted extension, remove or exclude it through Pi's [settings resources](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/settings.md#resources) or [package management](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md#install-and-manage-packages), normally in `~/.pi/agent/settings.json` or the project's `.pi/settings.json`. For auto-discovered local files, move or remove them from Pi's [extension locations](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md#extension-locations). Resource lists combine across user and project settings: `extensions: []` is not a universal off switch, and `defaultTools: []` does not control extension discovery.

:::warning[Repo-controlled `.pi/` directories]
Extension discovery includes `<cwd>/.pi/extensions/*.ts` and `<cwd>/.pi/settings.json` in the run's working directory. When you run a workflow against a repository you did not write, anything in its `.pi/` runs with the Archon server's OS permissions. Audit that directory first, or set `enableExtensions: false` globally or on the node.
:::

Set an extension's posture (`enableExtensions`, `interactive`, `extensionFlags`) on the node that needs it, not install-wide. A planning flag set under `assistants.pi` also reaches the implement node, which then starts in planning mode, has its edits blocked and waits for a review nobody asked for. Three layers resolve per node, later ones winning:

1. `assistants.pi.*`, the install-wide default.
2. `assistants.pi.nodes.<nodeId>`, for a workflow you cannot edit. It lives in one machine's config and is keyed by node id, so renaming the node orphans it.
3. A `pi:` block on the node in the workflow YAML. It travels with the workflow and is the one to use.

Each layer's `extensionFlags` merge over the layer below key by key, so a node can turn off an inherited flag with `plan: false`. The `pi:` block works on `prompt`, `command` and `loop` nodes. On a `loop_group` it is ignored with a warning; put it on the body nodes.

For example, with the [plannotator](https://github.com/dmcglinn/plannotator) review extension installed (`pi install npm:@plannotator/pi-extension`), turn planning mode on for the planner only:

```yaml
name: plan-then-build
provider: pi
nodes:
  - id: plan
    prompt: "Draft a plan for: $ARGUMENTS"
    pi:
      interactive: true          # plannotator opens its review server
      extensionFlags: { plan: true }

  - id: implement
    depends_on: [plan]
    loop:
      prompt: "Implement the approved plan."
      until_bash: "bun run test"
      max_iterations: 10
    pi:
      interactive: false
      extensionFlags: { plan: false }
```

The `plan` node prints a review URL and blocks until you approve or deny in the browser. Archon flushes that URL to the CLI or chat straight away.

Archon adds neither web search nor MCP to Pi; Pi rejects MCP by design. Both come from extensions that call `pi.registerTool`, such as a search API wrapper or an MCP bridge, and the tools reach workflow nodes with no Archon configuration. A tool's `execute` must return `{ content, details }`; a bare string reaches the model as an empty result. Search the [package ecosystem](https://shittycodingagent.ai/packages) before writing one.

An exception that escapes a detached extension callback, such as a timer or a watcher, fails the Pi node that loaded the extension instead of the Archon process. Archon routes it by the extension path in the stack. If several running Pi nodes loaded that extension, each fails with an error that says so. An escaped error that names no loaded extension still ends the process.

See the [Pi documentation](https://pi.dev) for extensions, the model registry and settings.

## Named credentials and AI Settings

Everything above configures the provider's own login, which every run shares. Archon can also store credentials itself, several per vendor, each under a name: a personal, a company and a client Claude subscription, for example. The install has one default per vendor, and a project can set its own. A project's runs spend its default, or the install's when it has none. Who starts a run, or sends a chat message, does not choose its account.

The credential vault works on every install. Archon creates a local encryption key at `~/.archon/credential-key` on first use. To manage the key yourself, for example to share it across containers or keep it in a secrets manager, set `TOKEN_ENCRYPTION_KEY` (64 hex characters, `openssl rand -hex 32`) and the key file is not used. Changing the key, or deleting the key file, makes every stored credential unreadable. `archon doctor` then lists each one as "cannot be used", with the `archon ai login <vendor> --name <name>` or `archon ai key set <vendor> --name <name>` command that stores it again.

### Store a credential

Credentials belong to a vendor (`anthropic`, `openai`, `github-copilot`, `openrouter` and others), and one credential serves every agent that uses that vendor. Every vendor accepts an API key. `anthropic`, `openai` and `github-copilot` also accept a subscription login, and `anthropic` accepts a Claude Code setup token. The legacy ids `claude`, `codex` and `copilot` are accepted and normalized. A name is 1 to 64 lowercase letters, digits, `-` or `_`; storing under a name already used replaces that credential.

An `anthropic` subscription runs only on Claude Code. On Pi, an `openai` (ChatGPT) subscription runs on the `openai-codex` backend (`openai-codex/<model>`); `openai/<model>` needs an OpenAI API key, and a turn on it with only the subscription chosen is refused. A project spends one credential per vendor, so a provider that cannot use the chosen credential's kind (Pi and an Anthropic subscription) uses its own login, as if nothing were stored. To give Pi an Anthropic key while Claude Code uses the subscription, set `ANTHROPIC_API_KEY` in the install or codebase env.

From the CLI ([`archon ai`](/reference/cli/#ai) and [`archon credential`](/reference/cli/#credential)):

```bash
echo "$MY_KEY" | archon ai key set openrouter --name work   # API key for any vendor
archon ai login anthropic --name personal                   # subscription: anthropic, openai or github-copilot
claude setup-token                                          # prints a long-lived Claude Code token
archon ai login anthropic --token --name client             # import it: paste it, or pipe it on stdin
archon credential use --vendor anthropic --name personal                       # the install's default
archon credential use --vendor anthropic --name client --project client-repo   # one project's default
archon credential list                                      # credentials and every default
archon ai logout anthropic --name client                    # remove one
```

A setup token needs no browser login. Before storing it, Archon runs one minimal Claude turn on it against Anthropic's own API; a token Anthropic rejects is not stored. Archon cannot refresh a setup token: once it expires or is revoked, the first Claude node fails as `auth`.

Setting a default is the operator operation `credentialUse`, the same on the CLI, over HTTP (`POST /api/credential/use`) and in chat; only the operator or an admin may call it. `credentialList` lists stored credentials, never a value, with the install's default per vendor and each project's.

In the console, open **Settings**. The **Agents** section has one card per agent with its credentials and a ready or not-checked state. Not checked means Archon sees no credential for the agent, but it may be signed in through its own login (`claude /login`, `codex login`); **Check** runs that login check and shows the result. The Pi card lists its backends behind **Add backend…** and shows Bedrock and Vertex as status-only rows. The operator or an admin can add, remove and choose the install's default credential there.

### Which credential a run spends

For each vendor a run needs, at its start and at every resume:

1. The project has a default: the run spends it. If that credential was removed, the run refuses; it never falls back to the install's default.
2. Otherwise the install has a default: the run spends it, or refuses when it was removed.
3. Otherwise, when the install stores any credential for the vendor, the run refuses: none is chosen.
4. Otherwise nothing is stored for the vendor, and the provider uses its own login or environment, such as `claude /login` or `CLAUDE_CODE_OAUTH_TOKEN` in `~/.archon/.env`, as before any credential was stored.

A refusal names the vendor, the missing credential and the `archon credential use` command that sets a default, and stops the run before its first node. Each start and resume records a `run_credential_sources` event naming the credential each provider spends, or its own login, shown in the run's timeline. Archon never switches a run to another credential by itself, not even when an account hits its usage limit. Switch the default instead: a run paused on the old credential's limit goes again at the next wake pass (every 5 seconds under `archon serve`, the next pass of the wake watcher, or one that an `archon workflow run` still following the run starts within a few seconds), and a trigger start that limit held is admitted at the next drain, each on the new default and recorded in its `run_credential_sources`. Its `usage_limit` attention item, `archon workflow get` and `archon workflow status` on the run, and the chat agent's context for it name the credential that ran out and the operation that switches it, with the `--project` form for a project's default. When the failure recorded no credential, none of them offers a switch. When it was the provider's own login, it says to store a named credential first (`archon ai key set <vendor> --name <name>`, or `archon ai login <vendor> --name <name>` for a subscription), since a default can only name a stored credential. A node already running keeps the credential it started with. A run whose project keeps its own default on the limited credential stays paused until its reset.

Chat turns and conversation titles follow the same rule for the vendor their model needs: a conversation in a project spends that project's default, any other the install's.

When this build first opens a database whose users stored per-user credentials, it stores each as a named credential, once, named after its user's display name (or user id). A vendor only one user stored becomes the install's default. A vendor several users stored has no default, and its runs refuse until you choose one with `archon credential use`.

### When credentials are checked

A run checks the credentials its AI nodes need before it creates isolation, and again before any node runs when execution starts or resumes. Vendors the run does not use are not checked, and a child workflow checks its own graph when it starts.

- With `store: database`, a chosen credential that cannot be read or is rejected blocks the run. Archon never falls back to another account.
- With `store: files`, or with nothing stored for the vendor, runs use the provider's native or environment account, and a missing login blocks launch. A host run checks that login before isolation; a container run checks it inside the container.
- Claude checks account information in the target directory with each node's setting sources, without a model request. An `apiKeyHelper` must exit successfully with a non-empty credential, unless an environment credential authenticates instead.
- Providers that cannot check without a model session, such as Claude cloud backends, report "not checked" and may proceed.
- A check that cannot decide (the vendor or the provider's runtime gave no answer, or the 60 s check timed out) does not block the run. The run starts and records a `credential_check_inconclusive` event with the evidence, shown in the Web UI. A bad credential then fails the first AI node as `auth`, without retry. A chosen credential is refreshed again when execution starts, and blocks the run then if it still cannot be used.

A chat turn uses the same rule for the one vendor its model needs: it receives the credential chosen for that vendor when its provider can use one of that kind, as a workflow node does, and a chosen credential that cannot be used, or a refusal, stops the turn. Credentials for other vendors are not delivered, and one that cannot be used does not stop the turn. A credential reaches only the provider that uses it. On Pi, in chat and in workflows alike, Archon hands the credential to Pi as request data, held in memory: nothing is written to disk and nothing enters any process environment, so Pi's tools cannot read it. When a subscription expires during a turn, Pi does not refresh it itself: it asks Archon for the current one, and Archon refreshes it once and saves it as the stored credential. Nodes running at the same time, later nodes of the same run and the next turn all use that one grant, so none is left holding a refresh token the vendor already invalidated. Claude and Codex read their credentials from the environment, so Archon puts them in the environment of that provider's own process only (such as `CODEX_API_KEY` for a Codex node), where that agent's own tools can read them. A workflow's bash, script and exec nodes, script tools, and the other providers' nodes in the same run receive none of them.

A key that resolves is only usable; only a model request proves the vendor accepts it.

### Model tiers, aliases and defaults

The `small`, `medium` and `large` tiers map to a provider and model. Only `claude` and `codex` have built-in tier defaults; every other provider must configure each tier it uses. Set tiers and `@alias` references in the console's **Model Tiers** and **Model Aliases** sections, with `archon ai tier set` and `archon ai alias set`, or in the `tiers:` and `aliases:` blocks described in [Configuration](/reference/configuration/). These need no encryption key.

Every model field in the console's **Defaults**, **Model Tiers** and **Model Aliases** sections lists the selected provider's models for the scope you edit, through `GET /api/providers/{id}/models?scope=install|user`. A field looks up its list when you open it, not when the page loads; only the **Agents** section's Pi model counts load with the page. You can search the list and refresh it: the server keeps a listing for five minutes, and **Refresh** asks the provider again. When it lists nothing, the field says why: the connection lists no models, the scope has no connection, the provider cannot list its models, or the lookup failed, with its reason. The effort select offers the reasoning levels the chosen model reports, and picking a model that does not offer the current level clears it. A stored level the model does not offer is shown as not offered. A save sends exactly the rows you edited and never changes a value you did not edit. A model ID you type is saved as typed, whatever the lookup answered. Run start checks what Settings does not refuse: a run is refused before any node starts when a tier, alias, node, workflow or `modelReasoningEffort` sets an effort that the provider's listing, for the credential the run spends, says the bound model does not offer. The refusal names the binding, the model, the effort and the levels the model offers. A model the listing does not name, a model that reports no levels, or a listing that cannot be read is not refused. Run start waits at most three seconds for a listing, so a lookup that takes longer counts as unreadable for that start and answers the next one from the cache. An unreadable listing is shown as a warning in the run's events. `archon doctor` reports the stored tiers, aliases and `modelReasoningEffort` defaults the same way, as its **Model efforts** check.

When you are signed in to the web UI, those sections and **Defaults** have a **This install / Just me** toggle. Only the operator or an admin can change **This install**; everyone else sees its values. Just-me settings are stored in Archon's database and apply only to runs and chats you start. Your tiers and aliases win over the install config. Your default covers chat and, when it is `claude` or `codex`, the tiers nobody has set, unless the run's `--config` sets an assistant; other providers have no built-in tiers. It never supplies a workflow node's provider directly: when the node, its workflow and the run's `--config` give none, the node uses the install or repo default. The CLI equivalent is `--scope user`:

```bash
archon ai tier set large claude opus --scope user
archon ai default pi openrouter/minimax/minimax-m2 --scope user   # pin your chat provider and model
```

Chat picks its provider from your personal default, then the conversation's recorded assistant, then the install default. Its model is your personal pin when the pin's provider matches, then the configured `large` tier (yours, then repo, then global), then `assistants.<provider>.model` when no `large` tier is configured, then the built-in default. If chat asks for `large` and only another tier is configured, Archon uses the nearest one and says which. Workflow nodes ignore the chat pin; `model: large` always means the tier.

When your just-me settings cannot be read, or a stored one is not valid, Archon refuses the run, dry run, validation or chat message that needs them and names the command that fixes them. It does not continue on the install config. See [`ai`](/reference/cli/#ai).

For a single run, `archon workflow run --model <name>=<spec>` or the console's **Start a new run** card rebinds named tiers or aliases without touching shared config. See [`workflow run`](/reference/cli/#workflow-run).

## How assistant selection works

A new conversation uses the repository's `assistant` in `.archon/config.yaml`, then `defaultAssistant` in `~/.archon/config.yaml`, then the `DEFAULT_AI_ASSISTANT` environment variable. Each must name a registered provider. Once a conversation starts, its assistant is fixed.

Workflows set `provider` and `model` at the workflow or node level. Tier and alias references resolve from your personal preferences, then repository and global config, then built-in defaults. A literal model id passes unchanged to the provider.
