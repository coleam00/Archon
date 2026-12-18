---
title: Running Archon behind your own reverse proxy
description: The routing, authentication, webhook, and streaming contract for an Archon reverse proxy.
category: deployment
area: infra
audience: [operator]
status: current
sidebar:
  order: 4
---

You can use your own reverse proxy if it satisfies the contract below. Caddy is Archon's single maintained reference proxy: start with [Caddyfile.example](https://github.com/coleam00/Archon/blob/dev/Caddyfile.example) and the [Cloud deployment guide](/deployment/cloud/). Other proxies are community examples, not supported Compose profiles.

## Upstream and route contract

Forward to Archon's **configured app port** (`PORT`), preserving the request path. Docker defaults to **3000**; local development defaults to **3090** (worktrees may allocate another port). See [Start the server](/deployment/local/#start-the-server). Serve the UI and API at the same public origin.

Keep the upstream private so clients cannot bypass the proxy. Unless Web authentication gates the API, Archon binds `127.0.0.1` when `HOST` is unset, so a proxy on the same host needs nothing; that includes login-UI-only installs (`ARCHON_WEB_AUTH_REQUIRED=false`). When Web authentication gates the API the default is `0.0.0.0`: set `HOST=127.0.0.1` for a proxy on the same host. A proxy on another machine, or a browser on the Windows host reaching Archon inside WSL2, needs `HOST=0.0.0.0`; keep the port reachable only from the proxy. The Docker image sets `HOST=0.0.0.0`. A container proxy needs a reachable container interface, but the app's host port must not be exposed publicly. The base Compose file publishes the app port on every interface; in `docker-compose.override.yml`, replace that mapping with a loopback-only one:

```yaml
services:
  app:
    ports: !override
      - "127.0.0.1:${PORT:-3000}:${PORT:-3000}"
```

The `!override` tag replaces the base file's `ports` list instead of merging with it. The port is then reachable only from the Docker network, where Caddy runs, and from the host itself.

| Route group | Proxy behavior |
| --- | --- |
| `GET /api/health` | Forward without interactive authentication for load-balancer and uptime checks. This is the Docker/production health endpoint. |
| `/webhooks/*` | Forward without interactive authentication. Preserve the raw body and the provider's signature, secret, event, and delivery headers. |
| `/api/stream/*` | Forward with response buffering off and timeouts that allow long-lived SSE connections. Apply the same access boundary as other protected API routes. |
| `/mcp`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server/api/auth`, `/api/auth/oauth2/*` | Forward without interactive authentication. Archon checks `/mcp` credentials itself, and hosted MCP clients read the OAuth discovery documents and call the OAuth endpoints before they hold any. |
| `/api/auth/*` | Forward login/session requests and cookies to Archon when using web auth; do not put them behind a proxy login that prevents users reaching Archon's login. |
| Other `/api/*`, UI pages, and assets | Forward normally, with the authentication posture described below. |

### Webhooks: preserve the signed payload

Archon reads webhook bodies as raw text before verification. Do not parse and reserialize JSON, rewrite the body, or strip verification headers. Proxy login pages and redirects must not intercept webhook deliveries; the configured adapter or webhook source verifies them. Preserve the original `/webhooks/...` path.

### Live streams: flush each event

Both the dashboard stream (`/api/stream/__dashboard__`) and conversation streams (`/api/stream/:conversationId`) send an initial heartbeat and another every **30 seconds**. Disable response buffering and caching for these routes. Set any idle/read timeout in the proxy chain above 30 seconds with margin, for example 60 seconds or longer, and avoid a fixed response-duration limit that cuts off a healthy stream.

The Caddy reference uses `flush_interval -1` for `/api/stream/*`. Verify events arrive as they are emitted, rather than appearing in a batch when the connection closes.

## Serving under a path prefix

To publish Archon under a path such as `https://tools.example.com/tools/archon/` next to other apps on one origin,
set **`ARCHON_BASE_PATH=/tools/archon`** and have the proxy **strip** the prefix before forwarding: Archon's own
routes, including the contract above, stay at the root. The server announces the prefix in `index.html`, and the UI
builds every link, API call, stream and service-worker URL under it. One web build serves both layouts.

```nginx
location /tools/archon/ {
    proxy_pass http://127.0.0.1:3090/;   # trailing slash: strips /tools/archon
    proxy_set_header X-Archon-User "";   # drop a client-supplied identity
    proxy_buffering off;                 # /api/stream/*
}
```

The rest of the route contract applies to the prefixed paths in the same way. Archon does not add the prefix to the
webhook URLs it shows, so register the public URL with the provider yourself, for example
`https://tools.example.com/tools/archon/webhooks/github`. Cookies are set for the whole origin, as at the root.

**Moving an existing install under a prefix:** browser push is registered per path. Turn push off in Settings >
Alerts before the move, and turn it on again from the prefixed URL afterward. A subscription left at the old path
keeps receiving alerts, and its notifications open the old URLs.

## Authentication and headers

With [Web UI login](/reference/configuration/#web-ui-login-better-auth-optional) enabled (`DATABASE_URL` and `BETTER_AUTH_SECRET`), Better Auth handles sessions and Archon's server-side gate protects `/api/*`. The gate is on by default; `ARCHON_WEB_AUTH_REQUIRED=false` disables it and leaves login as a UI feature only. `/api/auth/*` and `/api/health*` are public exceptions. An [operator token](/reference/api/#operator-tokens) passes the gate only on the operator operations, the attention queue and `/mcp`. Static UI files can be served without proxy authentication; the API gate is the access boundary.

The proxy does not need its own login when that gate is enabled, but **it must strip client-supplied `X-Archon-User`** (or the name configured by `ARCHON_WEB_AUTH_HEADER`). Archon accepts this trusted identity header as a fallback even with Better Auth enabled; allowing clients to supply it bypasses the API gate. If you deliberately use proxy authentication and identity attribution, strip incoming values and set the header only from the authenticated identity. Keep the upstream reachable solely through that trusted boundary.

Without web auth, or with its API gate disabled, the proxy must provide the access boundary for a network-accessible UI and API. Use the authentication options in the [Docker guide](/deployment/docker/#protect-the-web-ui), or your proxy's equivalent, while keeping health checks and webhooks reachable. A reverse proxy alone does not add authentication.

Archon's application code does not read `X-Forwarded-*` headers as an access or identity contract. It reads `X-Forwarded-For` only to tell clients apart for the OAuth client-registration rate limit, and only when the proxy connects from a loopback or private address: then the client is the rightmost entry that is not itself a loopback or private address, the one the nearest trusted proxy wrote. Entries to its left come from the client and are ignored. Append the address the proxy saw (Caddy does by default). A proxy or tunnel that does not, or that reaches Archon from a public address, makes every client share one registration limit. Set **`ARCHON_PUBLIC_URL=https://archon.example.com`** (with any `ARCHON_BASE_PATH` prefix) to the public URL: Better Auth trusts its origin, so a login from the public `https` page is accepted although the upstream request is plain HTTP, and hosted AI clients reach `/mcp` under it ([Public URL for hosted AI clients](/deployment/public-url/)). Preserve session cookies. `BETTER_AUTH_TRUSTED_ORIGINS` is for additional allowed origins, not a replacement for the public URL. See the [configuration reference](/reference/configuration/#web-ui-login-better-auth-optional) for signup policy and auth settings.

## Community example: Traefik labels

This **community example is not a supported profile**. It assumes Traefik v3 with the Docker provider, a `websecure` HTTPS entry point and TLS certificates already configured, and a shared Docker network named `archon-network`. It uses **Archon's web auth with the API gate enabled**, `ARCHON_PUBLIC_URL` set to the public URL, and the default identity header. Add these labels to your app service; adjust the host, network, and port to your deployment.

```yaml
labels:
  - "traefik.enable=true"
  - "traefik.docker.network=archon-network"
  - "traefik.http.routers.archon.rule=Host(`archon.example.com`)"
  - "traefik.http.routers.archon.entrypoints=websecure"
  - "traefik.http.routers.archon.tls=true"
  - "traefik.http.routers.archon.service=archon"
  - "traefik.http.routers.archon.middlewares=archon-strip-identity"
  - "traefik.http.middlewares.archon-strip-identity.headers.customrequestheaders.X-Archon-User="
  - "traefik.http.services.archon.loadbalancer.server.port=3000"
  - "traefik.http.services.archon.loadbalancer.healthcheck.path=/api/health"
  - "traefik.http.services.archon.loadbalancer.responseforwarding.flushinterval=-1ms"
```

The [headers middleware](https://doc.traefik.io/traefik/reference/routing-configuration/http/middlewares/headers/) removes the identity header, and the [service flush setting](https://doc.traefik.io/traefik/reference/routing-configuration/http/load-balancing/service/) flushes responses immediately. Do not add a buffering middleware to the stream routes. Keep the HTTPS entry point's [`transport.respondingTimeouts.writeTimeout`](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/) at `0s` (no response-duration limit) for long-lived streams, and check any outer load balancer's idle timeout as well.

Keep the app port private as described above. Verify `/api/health`, a real webhook delivery, an unauthenticated API request (401 with the gate enabled, including when a forged identity header is sent), and a live stream through the public proxy.
