---
title: Docker
description: Read this when you run Archon in Docker, on your own machine or on a server with a domain and HTTPS.
category: deployment
area: infra
audience: [operator]
sidebar:
  order: 1
---

The Docker image runs the Archon server with the console, the agents Claude Code, Codex and Pi, and the GitHub plugin. Use it for a server that is always on. On a laptop, the [installed binary](/getting-started/installation/) is simpler and can also run folder projects in containers, which the image cannot.

**Before you start: the compose files publish the app port on every network interface, and Archon has no login of its own until you add one.** Whoever reaches the port can run commands. On anything but your own machine, do [Close the app port](#close-the-app-port) and [Add a login](#add-a-login) first.

## On your own machine

```bash
mkdir archon && cd archon
curl -O https://raw.githubusercontent.com/coleam00/Archon/main/deploy/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/coleam00/Archon/main/.env.example
# edit .env: at least one agent credential, see below
docker compose up -d
```

Open `http://localhost:3000`. This uses the published image and SQLite.

To build the image yourself, clone the repository, copy `.env.example` to `.env` and run `docker compose up -d` there. On Windows, do that in WSL, not PowerShell.

## On a server

This opens Archon to the internet, which we [do not recommend](/deployment/public-url/). If you do it anyway:

You need a server with 2 GB of memory (4 GB is better), a domain whose A record points to it, and ports 22, 80 and 443 open. With Cloudflare, set the record to "DNS only", so that Caddy can get its certificate.

**The short way:** paste [`deploy/cloud-init.yml`](https://github.com/coleam00/Archon/blob/main/deploy/cloud-init.yml) into the "User data" field when you create an Ubuntu 22.04+ or Debian 12+ server, with your SSH key. It installs Docker, sets the firewall and clones Archon to `/opt/archon`. After some minutes `/opt/archon/SETUP_COMPLETE` appears. Log in as `archon`.

**By hand:** install Docker, clone `https://github.com/coleam00/Archon`, and in the checkout copy `.env.example` to `.env` and `Caddyfile.example` to `Caddyfile`. Copy the second one before the first start. Otherwise Docker creates a folder of that name, and Caddy fails with "not a directory".

Then, both ways, edit `.env`, close the app port, choose a login, and start:

```bash
docker compose --profile with-db --profile cloud up -d
curl https://archon.example.com/api/health
```

These profiles exist in a clone. The downloaded compose file has only the app.

| Profile | Adds |
|---|---|
| none | Only the app, with SQLite in its data volume |
| `with-db` | PostgreSQL 17. Only used when `DATABASE_URL` is set too |
| `cloud` | Caddy with HTTPS for `DOMAIN` |

Use the same profiles in every later `docker compose` command.

## Settings in .env

Edit the compose `.env`. Do not run `archon setup`: it writes other files.

```ini
# one agent at least
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...     # from: claude setup-token, on your own machine
# or CLAUDE_API_KEY=..., or CODEX_API_KEY=...

# a server
DOMAIN=archon.example.com
DATABASE_URL=postgresql://postgres:postgres@postgres:5432/remote_coding_agent

# GitHub
GH_TOKEN=ghp_...
```

- **Codex with a ChatGPT subscription:** run `codex login` elsewhere and copy the values from `~/.codex/auth.json` into `ARCHON_CODEX_ID_TOKEN`, `ARCHON_CODEX_ACCESS_TOKEN`, `ARCHON_CODEX_REFRESH_TOKEN` and `ARCHON_CODEX_ACCOUNT_ID`. The container writes them into its Codex login at each start.
- **The database host is `postgres`,** the service's name, not `localhost`.
- `PORT` is 3000 by default. In a clone, `ARCHON_PUBLIC_URL` comes from `DOMAIN`. With the downloaded compose file, set it yourself when you add a proxy.
- **GitHub settings, and the keys of a [GitHub App](/adapters/github-app-setup/), must be in this file.** The container's start script does not read `/.archon/.env`. Delete empty `GH_TOKEN=` and `GITHUB_TOKEN=` lines, which an older `.env.example` had: one blocks the login of `gh`, and the App outside a run.
- `ARCHON_HOME` has no effect. The home is always `/.archon`.
- If `/.archon` is not on a volume, set `ARCHON_TRIGGER_HOST` to a fixed name. Otherwise work that waits is lost sight of when the container is recreated.

After a change, `docker compose up -d` recreates the container. `restart` keeps the old values.

## Close the app port

In `docker-compose.override.yml`, beside the compose file:

```yaml
services:
  app:
    ports: !override
      - "127.0.0.1:${PORT:-3000}:${PORT:-3000}"
```

If you leave the port open and use it over plain `http` under the host's full domain name, set `WEB_UI_ORIGIN=http://<name>:3000`. Behind Caddy you need nothing.

Caddy still reaches the app through Docker's network. A firewall such as `ufw` does not do this for you: Docker's published ports go around it.

## Add a login

Choose one.

**Accounts per person (recommended).** Archon's own login, with PostgreSQL. It guards the API itself, also behind a proxy. The downloaded compose file has PostgreSQL commented out; turn it on there.

```ini
BETTER_AUTH_SECRET=<openssl rand -base64 32>
ARCHON_AUTH_ALLOWED_EMAILS=you@example.com,teammate@example.com
```

Only the listed addresses can sign up. Without the list nobody can. New people are members; [make yourself an admin](/reference/security/). Then [check it from outside](/deployment/public-url/#check-it).

### Caddy basic auth

One shared password, asked by the browser. Make the hash, and paste it complete and unchanged:

```bash
docker run --rm caddy caddy hash-password --plaintext 'YOUR_PASSWORD'
```

```ini
CADDY_BASIC_AUTH='basic_auth @protected {
  admin REPLACE_WITH_COMPLETE_HASH_OUTPUT
}'
```

Keep the single quotes, so that the `$` signs in the hash survive.

Everyone who knows this password is the operator. Webhooks, `/mcp` and the health check stay open on purpose: they check their own credentials.

## Work in the container

```bash
docker compose exec -u appuser app bun run cli doctor
docker compose exec -u appuser app bun run cli project add --url https://github.com/acme/widgets
docker compose exec -u appuser -e HOME=/home/appuser app gh auth login    # in place of GH_TOKEN
docker compose exec -u appuser -e HOME=/home/appuser app gh auth setup-git    # git uses that login
docker compose logs -f app
```

There is no `archon` command. Always pass `-u appuser`, or files end up owned by root.

An agent outside the container needs none of this for the health checks: `installHealth` [over MCP](/guides/mcp-connector/) or `GET /api/install/health` gives them as data.

The image has Git, Bun, `gh`, `ripgrep`, `jq` and Chromium. It has no `uv`, Python or `docker`. To add tools, copy `deploy/Dockerfile.user.example` to `Dockerfile.user` (in a clone, the one in the root) and add this under `app:` in `docker-compose.override.yml`. Add it; do not replace the file, or you lose the closed port:

```yaml
    build:
      context: .
      dockerfile: Dockerfile.user
```

In a clone, build the base first, also at each update: `docker build -t archon .`. Then `docker compose up -d --build`.

`--container` does not work in the container. Do not mount the Docker socket to make it work: whoever reaches the socket owns the host.

If you build an image of your own from another base, give it an init process (`docker run --init`). Without one, a cancelled run cannot be stopped.

## Data

| Volume | In the container | Holds |
|---|---|---|
| `archon_data` | `/.archon` | The [home](/reference/home/): database, projects, worktrees, plugins |
| `archon_user_home` | `/home/appuser` | Logins and settings of Claude, Codex, Pi, `gh` and Git |
| `postgres_data` | | The PostgreSQL database |

**`docker compose down` keeps them. `docker compose down -v` deletes them.** For [backups](/getting-started/backup-and-restore/), write to a folder you mounted.

To use folders of the host, set `ARCHON_DATA` and `ARCHON_USER_HOME` in `.env`. They must belong to user id 1001: `sudo chown -R 1001:1001 <folder>`.

On a Mac, a mounted folder cannot be given to that user, and the container stops with a `chown` error again and again. Use the named volumes, or set `ARCHON_ALLOW_ROOT_FALLBACK=1` to run as root in the container. On Linux, fix the owner instead.

## Update

Run `archon update` before and after you replace the image. The first call lets running work finish and makes a backup, the second checks the new image: [what each does](/getting-started/updating/#docker).

```bash
docker compose exec -u appuser app bun run cli update
```

With PostgreSQL, take a dump first and add `--database-backed-up` to this call.

Then replace the image:

```bash
docker compose pull && docker compose up -d --wait      # the published image
```

```bash
git pull                                                # built from the repository
docker compose --profile with-db --profile cloud up -d --build --wait
```

**With a `Dockerfile.user`, use these instead.** The commands above can start the image without your tools.

```bash
docker compose build --pull && docker compose up -d --wait      # the published image
```

```bash
git pull && docker build -t archon .                            # built from the repository
docker compose --profile with-db --profile cloud up -d --build --wait
```

Then run `archon update` again, as above. The database is upgraded at the start, and `--wait` waits for it.

**The Slack plugin follows the image.** When `SLACK_BOT_TOKEN` is set, the start brings an older Slack plugin of Archon's up to the image's version, without network. A newer one, or one from another repository, stays. If the update fails, the log says `Slack was not updated`, and the server starts with the old plugin. If the container is stopped during the update, its next start puts the old plugin back and updates again. If a failed update cannot be undone, the start fails and names the files; the next start tries again.

## Images that runs build

A workflow on a Docker host can build throwaway images. Archon removes them when the run completes only if the build has `--label "archon.run_id=$WORKFLOW_ID"` and `--iidfile "$ARTIFACTS_DIR/verification-images/<name>"` (create that folder first). A failed run keeps its images: abandon the run, or find them with `docker image ls --all --filter "label=archon.run_id=<run-id>"`.

## It does not work

- **The container restarts again and again:** `docker compose logs --tail=50 app`. Usual causes are a missing `.env`, the owner of a mounted folder, or an unreachable database.
- **"Connection refused" to PostgreSQL:** the host in `DATABASE_URL` must be `postgres`, and `--profile with-db` must be on.
- **No certificate:** the domain must resolve to this server, ports 80 and 443 must be open, and `DOMAIN` must be right. See `docker compose logs caddy`.
- **`agent_credential_not_checked` in the log:** no key is set for that agent. That is fine when you do not use it, and for a copied Codex login.
- **`exec docker-entrypoint.sh: no such file or directory`:** the checkout has Windows line endings. Clone it again.
