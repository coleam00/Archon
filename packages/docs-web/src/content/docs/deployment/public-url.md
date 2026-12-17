---
title: Public URL for hosted AI clients
description: Give an install one stable public https URL, so hosted AI clients such as claude.ai and ChatGPT can reach its /mcp server.
category: deployment
area: infra
audience: [operator]
status: current
sidebar:
  order: 4
---

A hosted AI client (claude.ai, Claude Desktop and mobile, ChatGPT, grok.com) calls
[Archon's MCP server](/guides/mcp-connector/) from the vendor's cloud, not from your machine.
It can reach `archon serve` only at a public `https` URL, and claude.ai only on port 443. A
local client such as Claude Code or Codex on the same machine or network needs none of this.

## Set `ARCHON_PUBLIC_URL`

`ARCHON_PUBLIC_URL` is the install's one public base URL. Set it to the address clients use,
including any [`ARCHON_BASE_PATH`](/deployment/reverse-proxy/#serving-under-a-path-prefix)
prefix:

```bash
ARCHON_PUBLIC_URL=https://archon.example.com
# or, under a path prefix:
ARCHON_PUBLIC_URL=https://example.com/tools/archon
```

The MCP server is then at `<ARCHON_PUBLIC_URL>/mcp`. Web login trusts the URL's origin, and
console links in chat messages start with it. MCP OAuth sign-in takes its issuer
(`<ARCHON_PUBLIC_URL>/api/auth`) and resource (`<ARCHON_PUBLIC_URL>/mcp`) from it, and webhook Events, when they land,
take their callback addresses from it too. OAuth needs the URL at the root of its host: under
a path prefix the install serves no OAuth discovery and `/mcp` takes operator tokens only (see
[OAuth sign-in for hosted clients](/guides/mcp-connector/#oauth-sign-in-for-hosted-clients)).

`archon serve` refuses to start when the value is not an `https` URL (`http` is accepted only
on a loopback host such as `localhost`), or when it carries a username, password, query or
fragment. Unset means the install has no public address: local clients keep working, and
chat messages carry no console link.

An `https` URL also makes web login's session cookie `Secure`, so a browser never sends it
over plain http. Login keeps working on the public URL and on `http://localhost` (browsers
accept `Secure` cookies there), but not over plain http by LAN address, such as
`http://192.168.1.10:3090`: the browser drops the cookie and the login does not stick. Log in
through the public URL instead. An install meant for http on the LAN only leaves
`ARCHON_PUBLIC_URL` unset.

## Keep the URL stable

OAuth issuers and resource identifiers, the grants a client holds, and Events subscriptions
are all bound to the public URL. When it changes, every connected client has to be set up
again. A quick tunnel (`cloudflared tunnel --url ...`, `ngrok http` without a reserved domain)
gets a new random hostname each time it starts, so every restart breaks those bindings. Use
one of the options below, each of which keeps the same hostname.

## Options

### A reverse proxy on 443

On a host with a public address and a DNS name, put a reverse proxy with a certificate in
front of `archon serve`. [Running Archon behind your own reverse proxy](/deployment/reverse-proxy/)
gives the contract the proxy must meet; Caddy is the maintained reference.

### A named Cloudflare Tunnel or Tailscale Funnel

For a machine without a public address, an outbound tunnel with a fixed hostname works:

- A named [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)
  with a public hostname on your own domain, routed to `http://localhost:<PORT>`.
- [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) on port 443, which publishes the
  machine at its fixed `<machine>.<tailnet>.ts.net` name.

Either way, `ARCHON_PUBLIC_URL` is the tunnel's `https` hostname. Archon rate-limits OAuth client
registration per client address, and behind a proxy or tunnel on the same machine it learns
that address from `X-Forwarded-For` ([how it reads it](/deployment/reverse-proxy/#authentication-and-headers)).

### The vendors' own tunnels

Some vendors run a tunnel from your network to their cloud, so the server never gets a public
address. The vendor then connects to the URL you register with it, and the rest of this page
does not apply to that client:

- OpenAI's [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
  connects ChatGPT and other OpenAI products to a private MCP server.
- Claude's [MCP tunnels](https://claude.com/docs/connectors/mcp-tunnels/overview) connect
  claude.ai on an Enterprise plan to a private MCP server.

Each serves only that vendor's clients, so set `ARCHON_PUBLIC_URL` as well if another client
or chat console link needs the public address.

## Do not put an OAuth proxy in front of `/mcp`

Do not put Cloudflare Access managed OAuth, or any other login or OAuth proxy, in front of
`/mcp`. The client would then hold the proxy's tokens, not Archon's, and Archon refuses a
request to `/mcp` without its own [operator token](/reference/api/#operator-tokens) or its own
OAuth access token. Archon's own OAuth sign-in, arriving in parts, answers at the same origin. Let `/mcp` and its
[OAuth paths](/deployment/reverse-proxy/#upstream-and-route-contract) reach Archon unchanged.

## Check it

```bash
archon doctor
```

The **Public URL** line requests `<ARCHON_PUBLIC_URL>/mcp` without a token and passes when
Archon answers with its `401` `Bearer` challenge. It fails on an invalid value, or when
something else answers: a login redirect from a proxy, a page, or a wrong host. It warns when
nothing answers (is `archon serve` running and the proxy or tunnel up?) and when the URL is on
loopback, which only this machine can reach. With `ARCHON_PUBLIC_URL` unset it is skipped.
Run it from a machine that reaches the URL the way the client's cloud does.
