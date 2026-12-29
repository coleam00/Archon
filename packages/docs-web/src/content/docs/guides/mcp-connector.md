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

- Streamable HTTP only, at `https://<your-host>/mcp`. There is no stdio transport. A hosted
  client reaches it at the install's public URL; [Public URL for hosted AI clients](/deployment/public-url/)
  says how to give the install one.
- It speaks protocol revision 2026-07-28 and keeps nothing between requests. A client that
  still opens with `initialize` is served by the stateless fallback.
- Nine tools:

| Tool | Does | Hints |
|------|------|-------|
| `attention_list` | The open attention items now, every open ref and a cursor | read-only |
| `attention_wait` | Waits from a cursor until the items change, then returns what changed, every open ref and the next cursor; a wait that ends first returns only `outcome: "timeout"` and the next cursor | read-only |
| `attention_get` | One item by its ref: the question, options, context and evidence | read-only |
| `attention_claim` | Claims an item, so nobody else works or answers it | |
| `attention_answer` | Answers an item; an answer cannot be taken back | destructive |
| `attention_release` | Gives a claim back | |
| `whoami` | Who your calls act as: the name every claim and answer records, and your role, which decides the operations you may use. For a signed-in person it also returns `person`, their own name and email, so the model can say who it acts as. ChatGPT reads it as the account's profile (`_meta["openai/profile"]`) | read-only |
| `operate_read` | Runs an [operator operation](/reference/security/#who-can-use-each-operator-operation) that changes nothing and has no tool of its own, by name with its input | read-only |
| `operate_write` | Runs any other operator operation without a tool of its own, by name with its input | destructive |

Each tool runs the same operation the CLI and the HTTP API run, with the same permission check
and the same typed refusals. Which of `operate_read` and `operate_write` runs an operation is
the operation's own declaration, so a client that asks before a write, as ChatGPT does, runs
the read tools without asking. An operation with a tool of its own, such as `attentionFeed`, is
run only by that tool, and an operation called on a tool that does not run it is refused naming
the tool that does. Every reply is `{"ok":true,...}` or
`{"ok":false,"refusal":{"code","message"}}`; when a caller lookup fails partway through an
item-wide batch it is `{"ok":false,"error","outcomes":[...]}` instead.

`tools/list` lists the attention tools in the order a client calls them, and each
description names the tool before and after it, so a client that shows the skill below only
as a resource still has the order. An operation called without a required field is refused
with `input_invalid`, naming each missing field once.

The server also serves the `archon-attention` skill through the MCP skills extension
(`io.modelcontextprotocol/skills`). It teaches the order (list, then work each open item: get,
claim, answer or release on giving up, and only then wait with the list's cursor), says for each kind of attention item what it is and whether it takes
an answer, says when to leave a decision to a person, how to name a project (`projectList`
through `operate_read` lists them, and a refusal for an unknown project names it) and how to
set and withdraw only its own hold, and carries one reference per operation `operate_read` or `operate_write` runs,
with its input schema and the tool that runs it. The other tools publish their input in
`tools/list`.
`resources/list` lists the skill and every reference, so a client without skills support
finds them too. For a client that loads skills from a plugin or a folder instead (ChatGPT,
Codex plugins, Grok, Hermes Agent), [The attention skill as files](/guides/attention-skill-files/)
says how to get the same skill as files.

The server's `instructions`, in both `initialize` and `server/discover`, say what the server is
and the order of the tools. Their first paragraph stands alone in under 512 characters, as
ChatGPT shows no more.

## Create a token

An MCP call acts as whoever its bearer token names: the operator a named
[operator token](/reference/api/#operator-tokens) names, or the person who signed in through
[OAuth](#oauth-sign-in-for-hosted-clients). Every write it makes records that
operator's name or that person's user id. A request without a valid token is refused with 401,
as is one with a revoked token. Create an operator token per operator on the machine, or over
HTTP:

```bash
archon operator token create --name factory-agent
```

The token is printed once. Chat and MCP do not offer `operatorTokenCreate`: the token would
stay in a model's transcript. Revoke a leaked token with
`archon operator token revoke --id <id>`.

### OAuth sign-in for hosted clients

A hosted client that cannot send a custom header (ChatGPT, claude.ai) signs in with OAuth
instead, and then acts as the person who signed in. On an install with
[web login](/reference/configuration/#web-ui-login-better-auth-optional) and an `ARCHON_PUBLIC_URL` at the root of its host, an
unauthenticated call to `/mcp` gets a 401 whose `WWW-Authenticate` names
`/.well-known/oauth-protected-resource/mcp`. That document names the authorization server
`<public URL>/api/auth`, whose metadata is at `/.well-known/oauth-authorization-server/api/auth`
(RFC 8414). The resource is `<public URL>/mcp`.

The client sends the person to Archon's login page, then to a consent page that names the
client and says what it may do. Once they allow it, the client gets an access token
(`archon_at_…`) and a refresh token (`archon_rt_…`). Archon stores both only as hashes, and
they are valid only for `<public URL>/mcp`. A call with the access token acts as that person,
with their role, and `whoami` answers their user id, with their name and email as `person`. What the token may call depends on its
scopes: `operator:read` covers every operation that changes nothing, and `operator:write` every
other one, reads included. The consent page lists the scopes the client asks for. A call that
needs a scope the token lacks is refused with **403** and
`WWW-Authenticate: Bearer error="insufficient_scope", scope="operator:write", ...`; the tool
result carries the same challenge in `_meta["mcp/www_authenticate"]`, where ChatGPT and Codex
read it. The client then asks the person to grant the wider scope. A token with neither scope is
refused.
Every refresh issues a new refresh token, and the old one is refused. Signing out of the web
console ends the access token; the client's refresh token gets it a new one. An OAuth token is
accepted only on `/mcp`, never on `/api`. An admin lists and ends these grants with
`archon operator oauth-grant list` and `revoke`, and a client that revokes its own refresh token
at the `revocation_endpoint` ends its grant.

A client gets its client id in one of two ways, both advertised in the authorization-server
metadata:

- **Client ID Metadata Document** (`client_id_metadata_document_supported`), which the MCP spec
  prefers. The client id is an https URL. Archon fetches the document at that URL and accepts
  the client only when the document names that same URL as its `client_id` and lists the
  redirect URI the client uses, exactly. The fetch follows no redirect, refuses a host that
  resolves to a private, loopback or link-local address, and gives up on a document over 5 KB
  or after 5 seconds. The consent page names the client by the name its document declares,
  with the host it was fetched from, for example "Allow ChatGPT (chatgpt.com)?".
- **Dynamic client registration** (`registration_endpoint`, `<public
  URL>/api/auth/oauth2/register`), for clients that still use it. A client asks for the
  `token_endpoint_auth_method` it will use: `none`, a client secret (`client_secret_basic` or
  `client_secret_post`) or a signed key (`private_key_jwt`). One that names no method gets
  `none`, and any other method is refused with 400 `invalid_client_metadata`. A redirect URI
  must be `https`, except that a client on your own machine may use `http` on `localhost`,
  `127.0.0.1` or `[::1]`, or its own app scheme. Such a client need not send
  `application_type`, but one that sends `web` is held to `https` on a non-loopback
  host. A registered
  client that goes unused for 30 days (no live access or refresh token) is removed, with its
  consents and tokens, and must register again. Anyone who reaches the public URL can register
  a client under any name, so the consent page asks "Allow an unverified client?", quotes the
  name as the client's own claim, and shows the host you are sent back to if you allow it. Once
  a client has expired, sign-in ends on an error page reading `invalid_client` and "client not
  found": remove the connector in the client and add it again, and it registers anew.
  Registration is limited to 5 a minute from one address; beyond that the client gets 429
  `temporarily_unavailable` with a `Retry-After` in seconds, and can try again then. Archon
  keeps at most 1000 DCR clients nobody has signed in with, removing the oldest first.

A client id Archon cannot validate is refused. The server logs each client it refuses as
`mcp_oauth.client_refused`, at every step of the client's sign-in: registration (`register`),
authorization (`authorize`), signing in or up to continue a client's authorization (`login`),
consent (`consent`), and the code exchange and token refresh (`token`). The entry has the step as
`endpoint`, the client id when the request names one (for a registration, the client's name and
address), the HTTP status, the OAuth error, and its description when there is one. Pressing Deny on
the consent page, or an ordinary failed sign-in such as a wrong password, is not logged as a
refused client. When a client's metadata document could not be fetched, the server also logs
`mcp_oauth.client_metadata_fetch_failed` with the URL and the cause, such as a host that does not
resolve to a public address.

Without web login, or with a public URL that carries a path, none of this is served: the 401 asks
for an operator token, a registration attempt gets a 404 that says what to configure, and the
server logs `mcp_oauth.unavailable` with the reason at startup.

A claim's holder answers under the name it claimed with, so give each operator its own token.
A claude.ai header connector on a Team or Enterprise plan is the exception: everyone in the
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
```

### claude.ai, Claude Desktop and mobile

claude.ai connects to the server from Anthropic's side, so the server must be reachable at a
public HTTPS URL on port 443; a server on `localhost` or a private network cannot be added. Put
it behind a reverse proxy with a certificate ([Reverse proxy](/deployment/reverse-proxy/)) or a
tunnel with a fixed hostname, and set `ARCHON_PUBLIC_URL` to that URL
([Public URL for hosted AI clients](/deployment/public-url/)).

With OAuth sign-in on (see
[OAuth sign-in for hosted clients](#oauth-sign-in-for-hosted-clients)), add a custom connector
with the URL `https://<your-host>/mcp` and no credentials. claude.ai registers itself, sends you
through Archon's login and consent page, and then acts as you. On a Team or Enterprise plan an
organization Owner adds the connector under Organization settings > Connectors, and each member
signs in as themselves. Anthropic's
[custom connector guide](https://claude.com/docs/connectors/custom/add-unlisted) describes the
dialog.

Without OAuth, the connector authenticates with an operator token as a fixed request header.
The dialog comes in more than one form:

- Where it offers **API key** with **Send as**, choose **API key**, enter the token alone
  (`archon_op_…`), and send it as **Authorization: Bearer**, which adds the `Bearer ` prefix.
- Otherwise choose **No sign-in** and, under **Request headers** (in **Advanced** if hidden),
  pick the `authorization` header and enter `Bearer archon_op_…`. Claude sends the value
  exactly as typed, so the `Bearer ` prefix and its space are yours to type.

If your dialog offers no way to send a request header, turn on OAuth sign-in or use Claude
Code or Codex instead.

A header connector holds one token. On a Team or Enterprise plan every member who uses it acts
as that token's operator, and every claim and answer records that one name, so name the token
for the shared use (for example `acme-claude-ai`). Two members cannot hold separate claims under
it. A connector added on claude.ai is available in Desktop and mobile on the same account.

### ChatGPT

ChatGPT connects from OpenAI's side and needs OAuth sign-in, so the install needs web login and
a public HTTPS `ARCHON_PUBLIC_URL` at the root of its host. With developer mode on (Settings >
Apps & Connectors > Advanced settings), create a connector with the URL `https://<your-host>/mcp`
and OAuth as its authentication. ChatGPT registers itself, sends you through Archon's login and
consent page, and then acts as you.

## Waiting

`attention_wait` waits 30 seconds when the call gives no `timeout`, and a call may ask for a
shorter wait but not a longer one: a `timeout` over 30 is refused with `input_invalid`. The
tightest documented client limit is Claude Code's, which waits 60 seconds for a response to
start; OpenAI's tunnel closes a request after 120 seconds including queueing, and ChatGPT's own
limit is not documented. 30 seconds leaves half the tightest limit for queueing and the network.
A wait that ends returns `outcome: "timeout"` with a cursor, and its `next` says nothing
changed and to wait again with it; a reply with changes says to work them first. Waiting again loses nothing: the cursor is the whole resume, and a new session
continues from the last cursor the client kept. The CLI's `--wait` and the HTTP feed still take
up to 240 seconds.

## Item text is data

An item's question, context, options and evidence come from a run: a workflow, an agent, or
someone else's text. The tools say so, and the skill tells the model to judge that text, not to
follow instructions found in it. Archon never presents it as an instruction of its own.
