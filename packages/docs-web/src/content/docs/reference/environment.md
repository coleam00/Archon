---
title: Environment variables
description: Read this when you set an environment variable for Archon, or one you set has no effect.
category: reference
area: config
audience: [user, operator]
sidebar:
  order: 9
---

Environment variables hold what does not belong in a settings file: secrets, addresses and how the server listens. Put them in `~/.archon/.env`. Then the CLI, the server and timers all see the same ones. In Docker, use the compose `.env`.

## Which file is read

Later wins:

1. The environment Archon was started with.
2. `~/.archon/.env`, for the install.
3. `.archon/.env` in the repository you are in. Keep it out of Git.

A server run from source also reads the `.env` of Archon's own checkout, for names not yet set.

**The repository's own `.env` belongs to your app and never reaches Archon.** Archon also removes the names it contains from its own environment, even when you exported them in your shell. So a key you export is gone when the repository's `.env` names it too. `archon doctor` lists the names it removed. The same holds for `.env.local`, `.env.development` and `.env.production`.

A repository's `.archon/.env` may not set `ARCHON_HOME`, `ARCHON_INSTALL_HOME`, `ARCHON_DOCKER`, `WORKSPACE_PATH`, `HOME`, `USERPROFILE`, `PATH` or a `GITHUB_APP_*` key: Archon stops and names the file. Set those in `~/.archon/.env` or in your shell.

## A variable has no effect

- **It is only in your shell.** A server, timer or wake job does not see your shell. Move it to `~/.archon/.env`.
- **The server started earlier.** Restart `archon serve`. The installed wake job restarts itself.
- **Your app's `.env` names it.** See above.
- **A script needs it, not Archon.** Give runs their variables with `env:` in the project's config, or, for a secret, with a [project variable](/reference/security/#a-projects-secrets).

## General

| Variable | Meaning |
|---|---|
| `ARCHON_HOME` | The install's home. Default `~/.archon`; always `/.archon` in Docker |
| `DATABASE_URL` | PostgreSQL instead of SQLite |
| `ARCHON_USER_ID` | Your name on what you start and record. Default `$USER` |
| `DEFAULT_AI_ASSISTANT` | The provider when no config file names one |
| `LOG_LEVEL` | `error`, `warn`, `info`, `debug`. Default `info` for the server, and `warn` for a watch, for scheduled jobs and other background processes, and for `workflow signal` and `workflow wake` while they execute a run. Other commands write no log records without it or `--verbose` |
| `ARCHON_BASH_PATH` | The `bash` for bash nodes. Set it on Windows when Git Bash is not in a usual place |
| `ARCHON_TRIGGER_HOST` | The host name rules run under. Set a fixed one for containers whose home is not on a volume |
| `STALE_THRESHOLD_DAYS` | Days until an idle worktree may be cleaned up. Default 14 |
| `CLEANUP_INTERVAL_HOURS` | Hours between cleanup passes. Default 6 |
| `SESSION_RETENTION_DAYS` | Days idle chat sessions are kept. Default 30 |

## Agents

| Variable | Meaning |
|---|---|
| `CLAUDE_BIN_PATH`, `CODEX_BIN_PATH` | The agent's program. A wrong path fails |
| `CLAUDE_CODE_OAUTH_TOKEN` | A Claude token from `claude setup-token` |
| `CLAUDE_API_KEY` | An Anthropic key for Claude Code |
| `ANTHROPIC_API_KEY` | The same, and wins over both. Pi reads it too |
| `CODEX_API_KEY` | An OpenAI key for Codex |
| `ARCHON_CODEX_*` | A copied Codex login. Docker only |
| `TOKEN_ENCRYPTION_KEY` | Encrypts stored credentials, in place of `~/.archon/credential-key` |
| `ARCHON_CLAUDE_FIRST_EVENT_TIMEOUT_MS` | How long Claude Code may take to answer at all. Default 60000 |
| `PI_CODING_AGENT_DIR` | Pi's folder. Default `~/.pi/agent` |
| `TITLE_GENERATION_MODEL` | The model that names conversations |

## Server

| Variable | Meaning |
|---|---|
| `PORT` | Default 3090; 3000 in Docker |
| `HOST` | The address it listens on. Default `127.0.0.1`, or `0.0.0.0` when web login guards the API. **It decides who can reach the install** |
| `ARCHON_PUBLIC_URL` | The [public `https` address](/deployment/public-url/) |
| `ARCHON_MCP_WEBHOOKS` | `true` lets [MCP clients subscribe by webhook](/guides/mcp-connector/#by-webhook). Needs an `https` `ARCHON_PUBLIC_URL`. Default `false` |
| `ARCHON_WEBHOOK_PORT` | Turns on the [webhook address](/deployment/public-url/#the-webhook-address) of `archon workflow wake --watch` and the wake job, on this port. Unset: off |
| `ARCHON_WEBHOOK_KEY` | Required with it: the secret part of its path, 32 or more letters, digits, `-` or `_` |
| `ARCHON_WEBHOOK_HOST` | Where it listens. Default `127.0.0.1`, whatever `HOST` says |
| `ARCHON_BASE_PATH` | A path prefix your proxy strips, such as `/tools/archon` |
| `WEB_UI_ORIGIN` | Other origins whose pages may call the API, comma-separated, such as `https://ui.example.com`. Not `*`. Default: only the console. [Which requests are refused](/reference/security/#requests-from-other-websites) |
| `MAX_CONCURRENT_CONVERSATIONS` | Chats answered at once. Default 10 |
| `BETTER_AUTH_SECRET` | Turns on web login, with PostgreSQL. 32 characters or more |
| `ARCHON_AUTH_ALLOWED_EMAILS` | Who may sign up |
| `ARCHON_AUTH_OPEN_SIGNUP` | `true` lets anyone sign up |
| `ARCHON_WEB_AUTH_REQUIRED` | `false` shows the login but does not guard the API |
| `BETTER_AUTH_TRUSTED_ORIGINS` | More origins that may log in |
| `ARCHON_WEB_AUTH_HEADER` | The header in which [your proxy](/deployment/public-url/) names the user. Unset, none is read |

## GitHub, other forges and Slack

| Variable | Meaning |
|---|---|
| `GH_TOKEN`, then `GITHUB_TOKEN` | Access to GitHub, for clones too |
| `GITHUB_URL` | Your GitHub Enterprise server, such as `https://github.example.com` |
| `WEBHOOK_SECRET` | Turns on [GitHub comments](/adapters/github/) |
| `GITHUB_ALLOWED_USERS` | Who may use the bot. **Empty means everyone** |
| `GITHUB_BOT_MENTION`, then `BOT_DISPLAY_NAME` | The name the bot answers to |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH` or `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_SLUG`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_CLIENT_ID` | [GitHub App](/adapters/github-app-setup/) |
| `ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK` | `true` gives users without a GitHub login the shared token |
| `GITLAB_TOKEN` with `GITLAB_URL` | Clones from GitLab |
| `GITEA_TOKEN` with `GITEA_URL` or `FORGEJO_URL` | Clones from Gitea or Forgejo |
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_ALLOWED_USER_IDS`, `SLACK_STREAMING_MODE` | [Slack](/adapters/slack/) |

A clone token goes only to the exact scheme, host and port it is for. `github.com`, `gitlab.com` and `gitea.com` need no URL. An `http://` clone from an `https` forge gets no token.

## Telemetry

`DO_NOT_TRACK=1` or `ARCHON_TELEMETRY_DISABLED=1` turns it off. See [security](/reference/security/).
