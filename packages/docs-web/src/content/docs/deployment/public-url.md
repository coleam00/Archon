---
title: Public URL
description: Read this when Archon must be reachable from outside, for webhooks or a hosted AI client, or when your own proxy sits in front of it.
category: deployment
area: infra
audience: [operator]
sidebar:
  order: 2
---

**We do not recommend an Archon server that is open to the internet**, because a run can do anything its user can. For yourself, your phone and your team, use a private network such as [Tailscale](https://tailscale.com/). Slack, polling GitHub and agents on the same machine need no public address either.

Only GitHub webhooks and hosted AI clients such as claude.ai need one. If you open the server anyway, do all of this page: turn on a login, choose the way in, and follow the rules for the proxy.

## 1. Add a login first

**Without a login, whoever reaches the server can run commands as you.** A proxy or tunnel alone adds none. Choose one:

- **Archon's own accounts.** Needs PostgreSQL. Set in `~/.archon/.env`:

  ```ini
  DATABASE_URL=postgresql://...
  BETTER_AUTH_SECRET=<openssl rand -base64 32>
  ARCHON_AUTH_ALLOWED_EMAILS=you@example.com
  ```

  Every API call then needs a session. Only listed addresses can sign up. Without the list nobody can, unless you set `ARCHON_AUTH_OPEN_SIGNUP=true`.
- **A login in your proxy.** [Docker](/deployment/docker/#caddy-basic-auth) shows one for Caddy.

## 2. Choose the way in

| Way | For |
|---|---|
| Caddy in Docker | A server of its own. [Docker](/deployment/docker/) sets it up with HTTPS |
| Your own reverse proxy | You already run one. See the rules below |
| A named [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) | A machine without a public address, with your own domain |
| [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) | The same, without a domain |

Point a tunnel at `http://localhost:3090`. Use a name that stays the same. A quick tunnel (`cloudflared tunnel --url`, or `ngrok` without a reserved name) gets a new one at each start, and every webhook and connected client breaks. It is good for a trial only.

## 3. Tell Archon its address

```ini
# ~/.archon/.env
ARCHON_PUBLIC_URL=https://archon.example.com
```

Login, the address of `/mcp`, sign-in of hosted clients and links in chat messages use it. Without it, a script that reads the API under this name [gets 403](/reference/security/#requests-from-other-websites), unless it sends an operator token. The Docker setup derives it from `DOMAIN`.

- It must be `https`, without user name or query. Otherwise `archon serve` does not start.
- With it set, the login cookie works only over `https` and on `localhost`. A login at `http://192.168.1.10:3090` no longer holds. For an install that is only used on the LAN over `http`, leave the variable unset.
- When it changes, hosted clients must be connected again.

Restart `archon serve`.

## Rules for your own proxy

Forward to Archon's port: 3090, or 3000 in Docker. Keep the path as it is, and serve console and API under one address.

**Keep the port itself closed to others.** Archon listens on `127.0.0.1` by default. With its own login on it listens on all interfaces, so set `HOST=127.0.0.1` when the proxy is on the same machine. When it is on another machine, set `HOST=0.0.0.0` and let only the proxy through. For Docker, see "Close the app port" [there](/deployment/docker/#close-the-app-port).

**A proxy that logs people in can tell Archon who they are.** Set `ARCHON_WEB_AUTH_HEADER` to the header it uses, such as `X-Forwarded-User`. Archon then takes that header as proof of who the user is, and each person's chats are private. A request without it is nobody, not the operator. The proxy must remove the header from what clients send, on every route in the table below, and set it only after a login. Without the variable, Archon reads no such header.

| Path | What the proxy must do |
|---|---|
| `/webhooks/*` | No login. Pass the body and headers unchanged, since they are signed |
| `/api/health` | No login |
| `/api/stream/*` | No buffering. Timeouts above 60 seconds. Same login as the API |
| `/api/auth/*` | No login of the proxy when Archon's own is used |
| `/mcp`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server/api/auth`, `/api/auth/oauth2/*` | No login. Archon checks these itself, and a login page in front breaks the client |
| everything else | Your proxy's login, if you use one |

An example for nginx, with Archon's own login:

```nginx
server {
    listen 443 ssl;
    server_name archon.example.com;
    # ssl_certificate and ssl_certificate_key

    client_max_body_size 32m;
    location / {
        proxy_pass http://127.0.0.1:3090;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
}
```

[`Caddyfile.example`](https://github.com/coleam00/Archon/blob/main/Caddyfile.example) in the repository is the proxy we maintain and test.

### Under a path

To serve Archon at `https://example.com/tools/archon`, set `ARCHON_BASE_PATH=/tools/archon`, include the path in `ARCHON_PUBLIC_URL`, and let the proxy strip it before it forwards. Webhook addresses then carry the path too. **Hosted clients cannot sign in under a path.** They need Archon at the root of its host, or an operator token.

## Hosted AI clients

claude.ai, ChatGPT and others connect to `https://archon.example.com/mcp`, on port 443. How they sign in is on the page [MCP connector](/guides/mcp-connector/). Do not put Cloudflare Access or another OAuth proxy in front of `/mcp`: the client would bring that proxy's token, and Archon accepts only its own.

Some vendors offer a tunnel of their own to a private server. That serves only their client and needs no public URL.

## Check it

From a machine outside your network:

```bash
curl https://archon.example.com/api/health
curl -i https://archon.example.com/api/project/list                                  # must be 401
```

With a login page in your proxy, expect its redirect in place of 401. If you set `ARCHON_WEB_AUTH_HEADER`, repeat the second call with that header set to any name: the answer must be the same.

Then run `archon doctor` on the server. Its **Public URL** line passes when `/mcp` answers as Archon itself does. It fails when a login page or another program answers, and warns when nothing does.

Open a run in the console and watch it. When its log arrives in lumps, the proxy buffers `/api/stream/*`.
