---
title: Work attention from an MCP client
description: Connect Claude Code, Codex, claude.ai or any other MCP client to an Archon install's /mcp server, and work its attention with a named operator token.
category: guides
area: server
audience: [user, operator]
status: current
sidebar:
  order: 8
---

`archon serve` serves MCP at `/mcp`. An operator agent in any MCP client (Claude Code, Codex,
claude.ai, Claude Desktop, mobile) can wait for the install's attention, read an item, claim
it, answer it and release it, without a shell on the machine. A local agent that has a shell
uses the [CLI](/reference/cli/) instead.

This is Archon as an MCP **server**. Archon as an MCP **client**, giving a workflow node
external tools, is [Per-Node MCP Servers](/guides/mcp-servers/).

## What the server is

- Streamable HTTP only, at `https://<your-host>/mcp`. There is no stdio transport.
- It speaks protocol revision 2026-07-28 and keeps nothing between requests. A client that
  still opens with `initialize` is served by the stateless fallback.
- Seven tools:

| Tool | Does | Hints |
|------|------|-------|
| `attention_list` | The open attention items now, with a cursor | read-only |
| `attention_wait` | Waits from a cursor until the items change, then returns what changed and the next cursor | read-only |
| `attention_get` | One item by its ref: the question, options, context and evidence | read-only |
| `attention_claim` | Claims an item, so no other operator works or answers it | |
| `attention_release` | Gives a claim back | |
| `attention_answer` | Answers an item; an answer cannot be taken back | destructive |
| `operate` | Runs any [operator operation](/reference/security/#who-can-use-each-operator-operation) by name with its input | destructive |

Each tool runs the same operation the CLI and the HTTP API run, with the same permission check
and the same typed refusals. Every reply is `{"ok":true,...}` or
`{"ok":false,"refusal":{"code","message"}}`.

The server also serves the `archon-attention` skill through the MCP skills extension
(`io.modelcontextprotocol/skills`). It teaches the order (list, wait, get, claim, answer,
release on giving up) and carries a reference of every operation `operate` accepts, with its
input schema.

## Create a token

Every MCP call acts as the operator a named [operator token](/reference/api/#operator-tokens)
names, and every write it makes records that name. A request without a valid token is refused
with 401, as is one with a revoked token. Create one per operator on the machine, or over HTTP:

```bash
archon operator-token create --name factory-agent
```

The token is printed once. A chat or MCP client cannot create one (`surface_unsupported`): the
token would stay in a model's transcript. Revoke a leaked token with
`archon operator-token revoke --id <id>`.

A claim's holder answers under the name it claimed with, so give each operator its own token.
A claude.ai connector on a Team or Enterprise plan is the exception: everyone in the
organization shares its one token (see below).

## Connect a client

### Claude Code

```bash
claude mcp add --transport http archon https://<your-host>/mcp \
  --header "Authorization: Bearer archon_op_…"
```

### Codex

In `~/.codex/config.toml`, with the token in an environment variable:

```toml
[mcp_servers.archon]
url = "https://<your-host>/mcp"
bearer_token_env_var = "ARCHON_OPERATOR_TOKEN"
# Only if you pass attention_wait a timeout over 50 seconds; Codex's default is 60.
# tool_timeout_sec = 250
```

### claude.ai, Claude Desktop and mobile

claude.ai connects to the server from Anthropic's side, so the server must be reachable at a
public HTTPS URL on port 443; a server on `localhost` or a private network cannot be added. Put
it behind a reverse proxy with a certificate ([Reverse proxy](/deployment/reverse-proxy/)).

Archon serves no OAuth, so the connector authenticates with the token as a fixed request
header. Add a custom connector with the URL `https://<your-host>/mcp`; on a Team or Enterprise
plan an organization Owner adds it under Organization settings > Connectors. Anthropic's
[custom connector guide](https://claude.com/docs/connectors/custom/add-unlisted) describes
the dialog, which comes in more than one form:

- Where it offers **API key** with **Send as**, choose **API key**, enter the token alone
  (`archon_op_…`), and send it as **Authorization: Bearer**, which adds the `Bearer ` prefix.
- Otherwise choose **No sign-in** and, under **Request headers** (in **Advanced** if hidden),
  pick the `authorization` header and enter `Bearer archon_op_…`. Claude sends the value
  exactly as typed, so the `Bearer ` prefix and its space are yours to type.

If your dialog offers no way to send a request header, claude.ai cannot connect to Archon;
use Claude Code or Codex instead.

The connector holds one token. On a Team or Enterprise plan every member who uses it acts as
that token's operator, and every claim and answer records that one name, so name the token for
the shared use (for example `acme-claude-ai`). Two members cannot hold separate claims under it.
A connector added on claude.ai is available in Desktop and mobile on the same account.

## Waiting

`attention_wait` waits 50 seconds when the call gives no `timeout`, and at most 240. Most
MCP clients give up on a tool call after 60 seconds by default (Codex's `tool_timeout_sec`,
clients built on the MCP TypeScript SDK), claude.ai and Claude Desktop after 240, and many
proxies and tunnels in front of port 443 close a request that is silent for 100. A longer
`timeout` only helps when every hop allows it. A wait that ends returns
`outcome: "timeout"` with a cursor, and waiting again from it loses nothing: the cursor is the
whole resume, and a new session continues from the last cursor the client kept.

## Item text is data

An item's question, context, options and evidence come from a run: a workflow, an agent, or
someone else's text. The tools say so, and the skill tells the model to judge that text, not to
follow instructions found in it. Archon never presents it as an instruction of its own.
