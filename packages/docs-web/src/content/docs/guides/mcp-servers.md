---
title: Per-Node MCP Servers
description: Attach MCP (Model Context Protocol) servers to individual workflow nodes for external tool access.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 7
---

> This page is about workflow nodes using MCP servers. To reach Archon itself from an MCP client, see [Work attention from an MCP client](/guides/mcp-connector/).

DAG workflow nodes support an `mcp` field that attaches MCP (Model Context Protocol)
servers to individual nodes. Claude and Codex workflow nodes exclude ambient
user/project/plugin MCP by default, including the servers of plugins the node names with
`plugins:`, and expose exactly the external servers in their declared file, plus
governed native tools that Archon injects for the current workflow when applicable.

MCP works with Claude and Codex workflow nodes. On Pi, a
node with a required `mcp:` fails the run before any node starts, and
`archon validate workflows` reports it as an error. A node can instead declare its
servers [optional](#optional-servers) and run without them.

## Quick Start

1. Create an MCP config file (e.g., `.archon/mcp/github.json`):

```json
{
  "github": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-github"],
    "env": {
      "GITHUB_PERSONAL_ACCESS_TOKEN": "$GITHUB_TOKEN"
    }
  }
}
```

2. Reference it in your workflow:

```yaml
name: triage-issues
description: Triage GitHub issues using MCP
nodes:
  - id: triage
    prompt: "List open issues and label them by priority"
    mcp: .archon/mcp/github.json
```

That's it. The MCP server starts when the node runs, its tools become available
to the AI, and it shuts down when the node completes.

## Optional Servers

A node that can do useful work without its servers declares them optional:

```yaml
nodes:
  - id: intel
    prompt: |
      If mcp__posthog__* tools are available, query product usage for the area this
      change touches. Otherwise, report that no product data source is connected.
    mcp:
      path: .archon/mcp/posthog.json
      optional: true
```

The node gets exactly the servers in the file when its provider supports MCP and the
file exists. Otherwise it runs without them:

| Reason | When |
|--------|------|
| `provider_unsupported` | The node's provider cannot load MCP servers (Pi) |
| `config_missing` | The config file does not exist |

The node's `node_started` and terminal rows record `mcp_unavailable` with the declared
`path`, the `reason`, and the server names when the file was readable, and the chat
shows a warning such as
`Node 'intel' runs without its optional MCP servers (.archon/mcp/posthog.json): MCP config file not found: '.archon/mcp/posthog.json'. Tried: /repo/.archon/mcp/posthog.json.`
`optional: true` covers only a missing file or a provider without MCP. Once the file
loads, its servers are declared like any other, and one that fails to connect fails
the node as described under [Connection Failure Handling](#connection-failure-handling).

The engine adds nothing to the prompt. The agent sees which servers loaded from its own
tool list, so write the prompt to check for the `mcp__<server>__*` tools, as above.

Only a missing file counts as absent. On a provider that loads MCP, a file that exists
but fails the shared structure check (invalid JSON, a server that is not an object, an
`env` or `headers` value that is not a string) fails the node, and
`archon validate workflows` reports that structure error with the same reason. A
provider can refuse a structurally valid file for its own reasons, such as Codex
rejecting a server with no field it supports; validation does not run those checks, so
they surface when the node starts. Unreadable checkout config files fail the node too.
A host-local read failure
in a run's captured home MCP config pauses the run so it can resume on a host that
can read the capture, including when the MCP declaration is optional.
`archon validate workflows` reports nothing for an optional declaration whose file is missing or whose provider
lacks MCP, because that is the expected state for most users of a portable workflow.

Relative paths resolve against the run's checkout first. Only a declaration in a
home-scoped workflow may fall back to the directory containing its YAML file. This
is the declaring file's directory, including for nested workflows and nodes brought
in through `include:`. Project, bundled, and installed workflows use only the checkout.
Captured runs, including continuations, use the captured copy of the home YAML's
directory. An absolute path uses exactly that path and bypasses relative lookup.

This also applies to optional declarations: a home workflow whose optional `mcp:` file is
missing from the checkout but present next to its YAML runs with those servers.

Only a missing file permits fallback. An unreadable or invalid checkout config fails
instead of loading a home config. A missing-file error lists every location tried, in
order; optional missing declarations record `config_missing` and warn with those locations.

A gitignored checkout config such as `.archon/mcp/posthog.json` reaches a worktree run
only through `worktree.copyFiles`; without it, and without an eligible home fallback,
the run records `config_missing` for an optional declaration.

The plain string form, `mcp: .archon/mcp/github.json`, is a required declaration.

## Config File Format

MCP config files are JSON objects where each key is a server name and the value
is a server configuration. Three transport types are supported:

Archon also accepts the common wrapper format `{ "mcpServers": { ... } }`; this
is useful when copying config from tools that already export MCP JSON.

### stdio (default)

Runs a local process. This is the most common type.

```json
{
  "github": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-github"],
    "env": {
      "GITHUB_PERSONAL_ACCESS_TOKEN": "$GITHUB_TOKEN"
    }
  }
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | `'stdio'` | No | Default when omitted |
| `command` | string | Yes | Executable to run |
| `args` | string[] | No | Command arguments |
| `env` | Record<string, string> | No | Environment variables for the process |

### HTTP

Connects to a remote HTTP endpoint.

```json
{
  "api": {
    "type": "http",
    "url": "https://mcp.example.com/v1",
    "headers": {
      "Authorization": "Bearer $API_KEY"
    }
  }
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | `'http'` | Yes | Must be `'http'` |
| `url` | string | Yes | HTTP endpoint URL |
| `headers` | Record<string, string> | No | Request headers |

### SSE (Server-Sent Events)

Connects to an SSE endpoint.

```json
{
  "realtime": {
    "type": "sse",
    "url": "https://mcp.example.com/sse",
    "headers": {
      "Authorization": "Bearer $SSE_TOKEN"
    }
  }
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | `'sse'` | Yes | Must be `'sse'` |
| `url` | string | Yes | SSE endpoint URL |
| `headers` | Record<string, string> | No | Request headers |

## Environment Variable Expansion

Values in `env` and `headers` fields support `$VAR_NAME` and `${VAR_NAME}` references.
[Project env](/reference/configuration/#project-env-and-the-archon-home) wins over Archon's
process environment. A container run never reads the latter.

```json
{
  "db": {
    "command": "npx",
    "args": ["-y", "@mcp/server-postgres"],
    "env": {
      "DATABASE_URL": "${DATABASE_URL}",
      "POOL_SIZE": "$DB_POOL_SIZE"
    }
  }
}
```

**Rules:**
- Pattern: `$UPPER_CASE_VAR` or `${UPPER_CASE_VAR}` (matches `[A-Z_][A-Z0-9_]*`)
- Only `env` and `headers` values are expanded — `command`, `args`, `url` are left untouched
- Undefined vars are replaced with empty string and a warning is shown:
  `Warning: Node 'X' MCP config references undefined env vars: VAR_NAME`
- Expansion happens at execution time, not when the workflow YAML is loaded

**Why file-based?** MCP configs often contain secrets (API tokens, database URLs).
Workflow YAML files are committed to git. By keeping configs in separate JSON files,
you can gitignore them or rely on env var references so secrets never appear in source.

## Multiple Servers Per Node

A single config file can define multiple servers:

```json
{
  "github": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-github"],
    "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "$GITHUB_TOKEN" }
  },
  "postgres": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-postgres"],
    "env": { "DATABASE_URL": "$DATABASE_URL" }
  }
}
```

## Provider Tool Wiring

Claude nodes automatically add tool wildcards to `allowed_tools`. For servers
named `github` and `postgres`, the node gets:

- `mcp__github__*`
- `mcp__postgres__*`

With no `mcp:` declaration, a Claude workflow node receives no ambient or
author-declared MCP servers. Archon may still inject its own governed native-tool
server for a node that requests an engine capability. This does not disable
`CLAUDE.md`, built-in agents, or filesystem-defined agents.

Codex nodes pass the same MCP config as per-node `mcp_servers` overrides on the
Codex thread, so the servers are available for that node without requiring global
`~/.codex/config.toml` setup. Every other server in the user's or project's Codex
config, every plugin's server, and ChatGPT apps are turned off for the node's thread.
Before the turn starts, Archon asks Codex which servers the thread loaded and fails the
node as misconfigured if any undeclared server is live. The servers you configured are
left untouched for interactive Codex sessions.

A Codex node cannot declare a server under a name your Codex `config.toml` already
uses. Codex would merge the two definitions into one, so the node fails before it starts
with an instruction to rename the server in the `mcp:` file.

## MCP-Only Nodes

On Claude, combine `mcp` with `allowed_tools: []` and leave `skills` unset
to create a node with only MCP tools. Declaring `skills` retains the `Skill`
tool even with an empty allow list.

```yaml
nodes:
  - id: query-db
    prompt: "Find all users who signed up in the last 24 hours"
    mcp: .archon/mcp/postgres.json
    allowed_tools: []
```

This restricts which tools the node can call, not what those tools can do.
An MCP server that exposes file or shell tools can still provide filesystem
access or command execution. Codex does not support Archon's `allowed_tools` /
`denied_tools` restrictions, so a Codex node naming either fails the run before any
node starts (see [Tool Restrictions](/reference/workflow-language/#allowed_tools-and-denied_tools-for-tool-restrictions)).

## Connection Failure Handling

MCP server connections are established when the node starts executing. A node that
declares an MCP server needs it, so every declared server is required. On Claude and
Codex the node waits for its declared servers to connect before the first model turn.
If one fails to connect, needs authentication, or is disabled, you'll see a message like:

```
MCP server connection failed: github (failed)
```

and the node fails as `misconfigured` before any model call, with an error that names
the server and its reported cause:

```
Required MCP server "github" could not connect (failed): spawn ENOENT
```

Check your config file path, server command, and environment variables if this happens.

Claude and Codex report each server's status as an `mcp_server_status`
provider event, which the run record keeps with the server name and the vendor's error.

Claude's and Codex's strict workflow configuration prevents undeclared user/plugin MCPs
from starting, so their connection failures do not affect the run.

### Servers that ship in a Claude plugin

Naming a plugin with `plugins:` does not connect its MCP servers. To use one, declare
it in the node's `mcp:` file under the name Claude Code gives plugin servers,
`plugin:<plugin>:<server>`. That name lets Claude reuse the sign-in it already stored
for the plugin's server. Copy the server's definition from `claude plugin list --json`:

```json
{
  "plugin:posthog:posthog": {
    "type": "http",
    "url": "https://mcp.posthog.com/mcp",
    "headers": { "x-posthog-mcp-consumer": "plugin" }
  }
}
```

Its tools appear as `mcp__plugin_posthog_posthog__*`. This works for `http` and `sse`
servers. A `stdio` server, or a definition that uses Claude plugin placeholders such as
`${CLAUDE_PLUGIN_ROOT}`, cannot be restated this way, because Archon does not expand
those placeholders.

### Servers that ship in a Codex plugin

Naming a Codex plugin with `plugins:` does not connect its MCP servers either. To use
one, declare it in the node's `mcp:` file under the name the plugin's `.mcp.json`
gives it. Codex lets the declared
definition replace the plugin's, and the node sees only the declared one. A definition
that depends on paths inside the plugin's directory cannot be restated this way.

## Workflow Examples

### GitHub Issue Triage

```yaml
name: triage-issues
description: Fetch and label GitHub issues
nodes:
  - id: triage
    prompt: |
      List all open issues in this repo.
      For each issue, add a priority label (P0-P3) based on:
      - P0: Security vulnerabilities, data loss
      - P1: Broken core functionality
      - P2: Important but not blocking
      - P3: Nice to have
    mcp: .archon/mcp/github.json
```

### Database-Informed Code Changes

```yaml
name: schema-aware-feature
description: Build features with live database context
nodes:
  - id: inspect-schema
    prompt: "List all tables and their columns in the database"
    mcp: .archon/mcp/postgres.json
    allowed_tools: []

  - id: implement
    command: implement-feature
    depends_on: [inspect-schema]
```

### Multi-Service Orchestration

```yaml
name: full-stack-fix
description: Fix a bug using GitHub issues, database, and code
nodes:
  - id: fetch-context
    prompt: "Get issue details and related database schema"
    mcp: .archon/mcp/all-services.json
    allowed_tools: []

  - id: fix
    command: implement-fix
    depends_on: [fetch-context]

  - id: verify
    prompt: "Run the relevant query to verify the fix"
    depends_on: [fix]
    mcp: .archon/mcp/postgres.json
    allowed_tools: []
```

### Read-Only Analysis with Hooks

Combine MCP with [hooks](/guides/hooks/) to create nodes that can query external
services but cannot modify the codebase:

```yaml
nodes:
  - id: analyze
    prompt: "Analyze our GitHub PR review patterns"
    mcp: .archon/mcp/github.json
    hooks:
      PreToolUse:
        - matcher: "Write|Edit|Bash"
          response:
            hookSpecificOutput:
              hookEventName: PreToolUse
              permissionDecision: deny
              permissionDecisionReason: "Analysis only — no code changes"
```

## Push Notifications (ntfy)

A workflow can end with an optional notification node that sends a push
notification to your phone when the workflow completes. Gate it behind a `when:`
condition so the node is skipped when ntfy isn't configured. No bundled workflow
includes one; add the nodes below to your own workflows.

### Setup (30 seconds)

1. Install the [ntfy app](https://ntfy.sh/) on your phone (iOS / Android)
2. Open the app, tap "+", subscribe to a topic name (e.g. `archon-yourname-a8f3x`).
   Treat the topic name like a password — anyone who knows it can send you notifications.
3. Create `.archon/mcp/ntfy.json` in your repo:

```json
{
  "ntfy": {
    "command": "npx",
    "args": ["-y", "ntfy-me-mcp"],
    "env": {
      "NTFY_TOPIC": "archon-yourname-a8f3x"
    }
  }
}
```

That's it. The file is gitignored (`.archon/mcp/` is in `.gitignore`), so your
topic stays local.

### How it works in workflows

Workflows use a bash node to check if the config file exists:

```yaml
  - id: check-ntfy
    bash: "test -f .archon/mcp/ntfy.json && echo 'true' || echo 'false'"
    depends_on: [last-work-node]

  - id: notify
    depends_on: [check-ntfy, last-work-node]
    when: "$check-ntfy.output == 'true'"
    mcp: .archon/mcp/ntfy.json
    allowed_tools: []
    prompt: |
      Send a push notification summarizing what was accomplished.
      Keep it under 2 sentences. Use priority 3.
```

If `.archon/mcp/ntfy.json` doesn't exist, `check-ntfy` outputs `false`, the
`when:` condition skips the notify node, and the workflow runs exactly as before.

### Adding notifications to your own workflows

Add the two nodes above (check-ntfy + notify) to the end of any DAG workflow.
The notify node's prompt should reference upstream node outputs (e.g. `$synthesize.output`)
to generate a meaningful summary.

### Quick test

```bash
# Verify your phone receives notifications
curl -d "Hello from Archon" ntfy.sh/YOUR_TOPIC_NAME

# Run one of your workflows that includes the notify node
bun run cli workflow run --workflow my-workflow --project my-app --message "Review PR #123"
```

## MCP vs allowed_tools/denied_tools vs hooks

| Feature | `mcp` | `allowed_tools`/`denied_tools` | `hooks` |
|---------|-------|-------------------------------|---------|
| Add external tools | Yes | No | No |
| Remove built-in tools | No | Yes | Yes |
| Inject context | No | No | Yes |
| Modify tool input | No | No | Yes |
| Restrict to MCP tools | See [MCP-only nodes](#mcp-only-nodes) for provider-specific tool lists and the Claude skills exception | — | — |

## Limitations

- **Codex tool restrictions** — Codex nodes support `mcp`, but Archon's
  `allowed_tools` / `denied_tools` restrictions are not applied by Codex: a node naming
  either fails the run before any node starts, naming the field.
- **Haiku model** — Tool search (lazy loading for many tools) is not supported on
  Haiku. You'll see a warning. Consider using Sonnet or Opus for MCP nodes.
- **No load-time validation** — Loading the workflow YAML does not read the MCP config
  file. `archon validate workflows` checks that a required file exists and passes the shared
  structure check (JSON, a server map, string `env` and `headers` values). It does not
  run a provider's own checks on each server, so a file can validate clean and still be
  refused when the node starts. Without validation, a typo in the path surfaces when the
  node runs.
- **No inline config** — MCP configs must be in a separate JSON file, not inline in YAML.
  This is intentional — it keeps secrets out of version-controlled workflow files.

## Troubleshooting

| Problem | Cause | Fix |
|---------|-------|-----|
| `MCP config file not found` | Wrong path or file doesn't exist | Check every location listed after `Tried:`: the run checkout, then the declaring home YAML's directory (its captured copy for captured runs) when eligible |
| `MCP config file is not valid JSON` | Syntax error in JSON | Validate with `cat .archon/mcp/config.json \| python3 -m json.tool` |
| `MCP config must be a JSON object` | Top-level value is array or string | Wrap in `{ "server-name": { ... } }` |
| `undefined env vars: VAR_NAME` | Environment variable not set | Set it in project env, or in Archon's environment for a host run |
| `MCP server connection failed` / `Required MCP server ... could not connect` | Server process crashed, URL unreachable, or authentication needed | Check command/URL, test the server standalone |
| Plugin MCP missing from workflow output | User-level plugin MCPs are filtered out of workflow warnings | Run with `--verbose` and look for provider MCP debug logs |
| `Node '<id>' (provider 'codex') names allowed_tools/denied_tools` | Codex cannot apply Archon's tool restrictions, so the run refuses the node before it starts | Remove `allowed_tools`/`denied_tools` from the node or run it on Claude or Pi |
| `Haiku model with MCP servers` | Haiku doesn't support tool search | Use `model: sonnet` or `model: opus` instead |

## Finding MCP Servers

Popular MCP servers for common integrations:

- **GitHub**: `@modelcontextprotocol/server-github`
- **PostgreSQL**: `@modelcontextprotocol/server-postgres`
- **Filesystem**: `@modelcontextprotocol/server-filesystem`
- **Slack**: `@modelcontextprotocol/server-slack`
- **Google Drive**: `@modelcontextprotocol/server-gdrive`
- **Brave Search**: `@modelcontextprotocol/server-brave-search`

Browse the full directory at [modelcontextprotocol.io/servers](https://modelcontextprotocol.io/servers).
