---
title: Server and console
description: Read this when you want the browser console, webhooks or chat, when a team should share one install, or when you must know where the server listens.
category: getting-started
area: server
audience: [user, operator]
sidebar:
  order: 9
---

`archon serve` runs the browser console, the HTTP API, webhooks and chat. It also continues runs that waited, starts work from rules and cleans up. The CLI does not need it.

```bash
archon serve                  # http://localhost:3090
archon serve --port 4000
curl http://localhost:3090/api/health
```

A binary install downloads both the first time. From source, run `bun run build:web` before the first `archon serve` and after each update.

## Who can reach it

Without a login, whoever reaches the server is the operator and can run commands as you. So the server listens only on `127.0.0.1`, unless you set `HOST` or turn on web login.

- **From another device on a network you trust:** set `HOST=0.0.0.0` in `~/.archon/.env` and restart. WSL2 needs this too for a browser on Windows. Open it by IP address or short name. Under a full domain name over plain `http`, also set `WEB_UI_ORIGIN=http://<name>:3090`, or the server [answers 403](/reference/security/#requests-from-other-websites).
- **From anywhere else:** use a private network such as [Tailscale](https://tailscale.com/). We do not recommend a server that is open to the internet: a run can do anything your user can. If you open it anyway, turn on web login, put a proxy in front, and follow [public URL](/deployment/public-url/).

## One install for a team

Share it only with people you trust: runs act as one user of the machine, and everyone who gets in can read every run.

1. Reach the server over a private network, as above.
2. Turn on [web login](/deployment/public-url/#1-add-a-login-first) and list who may sign up.
3. Everyone who signs up is a member, you too. On the server, find your id with `archon user list` and run `archon user role <id> admin`. [What a member may do](/reference/security/#who-may-act).
4. Add the projects. Only the operator and admins can.
5. Choose [whose credentials pay](/getting-started/credentials/#which-credential-a-run-spends): the project's or the install's, whoever starts the run.
6. Set up a [GitHub App](/adapters/github-app-setup/), and list who may use the bot there and in [Slack](/adapters/slack/).

## The console

| Page | For |
|---|---|
| Runs | Each run's steps, log, files, questions and cost, and the starts that wait or were refused |
| Needs you | Everything that waits for a decision |
| Chat | Talk about one project or all of them, start and steer runs |
| Factory | A pack's stages and what moves through them |
| Metrics | What workflows [recorded](/guides/metrics/) |
| Plugins | What is installed, what an update would change, and the marketplace. It gives you the command to run and changes nothing |
| Settings | Agents, credentials, model tiers, alerts |

A project's variables for its runs are under **Environment variables** on its row. [Secrets](/reference/security/#a-projects-secrets) go there, not in the repository. **Base branch** in the row's menu shows which branch new worktrees start from and which setting names it, and changes or clears the one saved with the project. Only the operator and admins can change either, and the install's credentials and model tiers.

## Keep it running

Run it under your own supervisor, such as systemd or launchd, or in [Docker](/deployment/docker/). Restart it after an update or a change to `~/.archon/.env`. Without a server, the wake job continues waiting runs and rules: `archon workflow wake schedule install`. To install nothing, leave `archon workflow wake --watch` open in a terminal.
