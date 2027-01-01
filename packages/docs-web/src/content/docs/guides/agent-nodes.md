---
title: Give an agent tools, skills and MCP servers
description: Read this when an agent in a workflow needs tools, skills, MCP servers, plugins, sub-agents or hooks, or must be kept from some of them.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 11
---

An agent node is a workflow node with a `prompt:` or a `command:`. It runs a coding agent (Claude, Codex or Pi) once, in the run's checkout. This page is about what that agent can reach.

## What a node starts with

An agent node gets **no skills, plugins or MCP servers** unless the node names them, even when they are installed on the machine. Your own `CLAUDE.md`, `AGENTS.md`, settings and hooks still load, and the agent has its provider's normal built-in tools.

```yaml
name: triage-errors
description: Find the noisiest errors of the last day
provider: claude
nodes:
  - id: triage
    prompt: |
      Find the noisiest error groups of the last day with the mcp__errors__* tools.
      Read the code behind each one. Change nothing.
    allowed_tools: [Read, Grep, Glob]
    mcp: .archon/mcp/errors.json
    skills: [error-triage]
```

Pi extensions are the exception: they belong to your Pi configuration and load as Pi configures them.

## When the provider cannot do it

| The node names | On a provider without it |
|---|---|
| `mcp`, `skills`, `plugins`, `tools`, `agents`, `allowed_tools`, `denied_tools`, `maxBudgetUsd` | The run is refused before any node starts |
| `hooks`, `sandbox`, `fallbackModel`, `betas`, `settingSources` | A warning, and the field is ignored |

Codex takes `mcp`, `plugins` and `tools` from the first row. Pi takes `skills`, `tools`, `allowed_tools` and `denied_tools`. Claude takes everything. [Provider capabilities](/reference/provider-capabilities/) has the full table, and `archon validate workflows <name>` reports both kinds before a run.

An MCP file or a skill can be marked `optional: true`. The node then runs without it when the file or skill is missing or the provider cannot load it, and the run records why. `optional` does not cover a server that is configured but fails to connect.

These fields belong on `prompt:` and `command:` nodes. A `loop:` node reads only `allowed_tools` and `denied_tools` of them; see [Loops](/guides/loop-nodes/).

## Limit the tools

```yaml
nodes:
  - id: review
    command: review
    allowed_tools: [Read, Grep, Glob]    # only these built-in tools

  - id: build
    command: build
    denied_tools: [WebSearch, WebFetch]  # everything except these
```

- A tool in both lists is denied.
- Names are the provider's own. Claude ignores a name it does not know, so `denied_tools: [Task]` denies nothing: that tool is called `Agent`. Validation warns about old names.
- On Pi the lists cover only `read`, `bash`, `edit`, `write`, `grep`, `find` and `ls`. They never filter tools from Pi extensions. A deny list alone starts from all seven, not from your Pi defaults, so use `allowed_tools` when the node must stay narrow.
- Codex has no tool lists, and its nodes always have network access. The workflow field [`webSearchMode`](/reference/workflow-language/#workflow-fields) switches only its search tool, which can be on when you do not set it.

A tool list is not a security boundary. A node with `Bash` can do whatever your user can do. See [Security](/reference/security/).

## Connect MCP servers

Put the servers in a JSON file and name the file. A path is relative to the run's checkout.

```json
{
  "errors": {
    "type": "http",
    "url": "https://mcp.example.com/mcp",
    "headers": { "Authorization": "Bearer $ERRORS_API_KEY" }
  },
  "database": {
    "command": "npx",
    "args": ["-y", "@example/postgres-mcp"],
    "env": { "DATABASE_URL": "${DATABASE_URL}" }
  }
}
```

- A server with a `command` runs as a local process. For a remote one, set `type` to `http` or `sse`, and `url`.
- `$NAME` and `${NAME}` are expanded in `env` and `headers` only, never in `url` or `args`. Names are upper case. The values come from the project's variables (**Environment variables** in the console), then from Archon's own environment, such as `~/.archon/.env`, which a running server reads only when it starts. In a container run, Archon's own environment is not read. An unset one becomes empty, with a warning.
- The agent sees a server's tools as `mcp__<server>__<tool>`. You do not add them to `allowed_tools`.
- **Every server in the file must connect.** One that fails, or needs a login, fails the node before the first model call and is named in the error.
- A run in a worktree sees the file only when it is committed or listed under `worktree.copyFiles`. See [Worktrees](/guides/worktrees/).
- A workflow in `~/.archon/workflows/` may keep the file beside its YAML. The checkout is looked at first.
- Codex refuses a server whose name your own Codex `config.toml` already uses. Rename it in the file.

To let a node work with or without the servers, say so in both places:

```yaml
nodes:
  - id: usage
    prompt: |
      If mcp__analytics__* tools are available, report how much the changed area is used.
      Otherwise say that no usage data is connected.
    mcp: { path: .archon/mcp/analytics.json, optional: true }
```

For a Claude node that has only MCP tools, set `allowed_tools: []` and leave `skills` out: naming a skill keeps the `Skill` tool. What the servers themselves can do is still up to them.

## Name skills

A skill is a folder with a `SKILL.md`. It must be installed before the run.

| Provider | Where it must be | How the node gets it |
|---|---|---|
| Claude | `.claude/skills/<name>/` in the project or in your home | `skills: [name]` |
| Pi | A skills folder Pi reads | `skills: [name]` |
| Codex | `.agents/skills/<name>/` in the project, or your Codex skills | Write `Use $name to ...` in the prompt |

Codex cannot load a `skills:` list, so a required name there refuses the run. A node that may run on either provider marks the skill optional:

```yaml
nodes:
  - id: check-page
    prompt: Open the changed page and check that the form still submits.
    skills:
      - { name: browser-check, optional: true }
```

On Claude, a skill installed only in a folder Claude does not read, such as `.agents/skills`, fails the node before the model is called. A name found nowhere on disk is only a warning, because Claude has built-in and plugin skills that Archon cannot see, so check the spelling. In a container run only the project's `.claude/skills` is visible.

## Load a plugin

Name an installed plugin by its exact id, as `claude plugin list` or `codex plugin list` prints it:

```yaml
nodes:
  - id: investigate
    prompt: Investigate the newest error group.
    provider: claude
    plugins: [errors@example-marketplace]
    skills: [errors:investigate]          # its skills are still chosen one by one
    mcp: .archon/mcp/errors-plugin.json   # and its MCP servers are declared like any other
```

On Claude the plugin brings its agents, hooks, commands and language servers. On Codex it brings its hooks and skills, which the prompt calls as `$<plugin>:<skill>`. A plugin that is not installed fails the node.

**Naming a plugin never connects its MCP servers.** Copy the server's definition into the node's MCP file. For Claude, use the server name `plugin:<plugin>:<server>`, so that Claude reuses the login it has stored; `claude plugin list --json` prints the definition, and the tools appear as `mcp__plugin_<plugin>_<server>__*`. For Codex, use the name in the plugin's `.mcp.json`. A definition that depends on paths inside the plugin cannot be copied this way.

## Define sub-agents

`agents:` gives a Claude node helpers it can start by itself, for example cheap readers for many files:

```yaml
name: brief-issues
description: Summarize the open issues and group duplicates
provider: claude
nodes:
  - id: triage
    model: large
    allowed_tools: [Bash, Read, Agent]
    agents:
      issue-reader:
        description: Summarizes one GitHub issue in two sentences
        prompt: Read the issue you are given. Return its symptom and the affected area.
        model: haiku
        tools: [Bash, Read]
    prompt: |
      List the open issues with gh. Start one issue-reader per issue, in parallel.
      Then group the issues that describe the same problem.
```

- The tool that starts a sub-agent is `Agent`. A node with an `allowed_tools` list must include it.
- An id is lower-case words joined by hyphens. `description` and `prompt` are required.
- Agents in `.claude/agents/` are available as well. Use those when several workflows share one.

When each item needs its own record, retry or cost, use one run per item instead. See [Composition](/guides/composition/).

## Offer a script as a tool

With `tools:` the agent decides when to call a script of yours, and Archon checks what goes in and out. It works on Claude, Codex and Pi.

```yaml
name: read-checks
description: Say whether the checks of a pull request are green
nodes:
  - id: inspect
    prompt: Look up the checks of pull request $ARGUMENTS and say whether they are green.
    tools:
      lookup_checks:
        description: Get the check status of a pull request
        script: lookup-checks
        timeout: 30000
        input_schema:
          type: object
          properties: { pr: { type: integer } }
          required: [pr]
        output_schema:
          type: object
          properties: { green: { type: boolean } }
          required: [green]
```

```ts
// .archon/scripts/lookup-checks.ts
const { pr } = JSON.parse(await Bun.stdin.text());
const checks = await Bun.$`gh pr checks ${pr} --json state`.json();
console.log(JSON.stringify({ green: checks.every(check => check.state === 'SUCCESS') }));
```

The script reads the arguments as JSON on stdin and prints one JSON document. It must be a named script, not inline code. Bad arguments, a non-zero exit, a timeout or wrong output go back to the agent as an error and do not fail the node.

**A tool must be safe to run twice, and should only read.** A retried node starts over and calls its tools again, and Archon cannot tell whether an interrupted call finished. Put a write in a [script node](/guides/script-nodes/).

## Return a fixed answer from a hook

`hooks:` (Claude only) returns the same response each time an event matches. Use it to deny a tool with a reason or to add a reminder:

```yaml
nodes:
  - id: migrate
    prompt: Write the migration for $ARGUMENTS.
    provider: claude
    hooks:
      PreToolUse:
        - matcher: "Bash"
          response:
            hookSpecificOutput:
              hookEventName: PreToolUse      # must repeat the event's name
              permissionDecision: deny
              permissionDecisionReason: "Write the SQL only. Do not run it."
```

`matcher` is a regular expression on the tool name; without one every tool matches. The response is [Claude's own hook output](https://code.claude.com/docs/en/hooks), passed on unchanged. A hook that must look at its input, such as one that allows `git status` and blocks `git push`, belongs in `.claude/settings.json`, where Claude runs it for the node too. A check the workflow depends on belongs in a `bash:` or `script:` node.

## Settings, instructions and effort

| Field | What it does |
|---|---|
| `effort` | How hard the model thinks: `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`. A level the provider lacks becomes the nearest weaker one. Also a workflow field |
| `systemPrompt` | Your system instructions. On Claude they replace the Claude Code prompt |
| `settingSources` | Which [Claude settings](/getting-started/agents/#settings) load: `[project, user, local]` by default. `[]` loads no `CLAUDE.md`, settings, hooks or installed skills, for a small and fast node |
| `maxBudgetUsd` | Fails the node when it has cost this much. Claude only |
| `sandbox` | Claude's own [sandbox settings](https://code.claude.com/docs/en/sandboxing), passed on as written. Archon does not catch a misspelled key in them. Also a workflow field |
| `fallbackModel`, `betas` | Passed to Claude. Also workflow fields |
| `pi` | Pi extension settings for this node: `enableExtensions`, `interactive`, `extensionFlags` |
| `idle_timeout` | Milliseconds of silence before the node is stopped. 30 minutes by default. It counts silence, not work: any output resets it, and an open tool call pauses it |

With `settingSources: []`, a skill the node names cannot load.
