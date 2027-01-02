---
title: GitHub App
description: Read this when Archon should act on GitHub as its own bot, when a team shares one install, or when an App token is refused.
category: adapters
area: adapters
audience: [operator]
sidebar:
  order: 3
---

With a GitHub App, Archon has an identity of its own: comments come from `your-app[bot]`, tokens live for one hour, a token in a run or a chat reaches only its project's repository, and one webhook covers every repository. Use it when a team shares the install or the repositories are in several organizations. Alone on one account, a [token](/reference/forge/) is enough.

Archon uses either the App or a token. **It refuses to start when `GH_TOKEN` or `GITHUB_TOKEN` is set beside the App's keys.**

## 1. Register the App

Go to [github.com/settings/apps/new](https://github.com/settings/apps/new), or to the same page in your organization's settings.

- **Name:** the bot's name. Note the slug in the App's address, such as `acme-archon`.
- **Webhook:** `https://archon.example.com/webhooks/github`, with a secret from `openssl rand -hex 32`. Turn the webhook off if GitHub cannot reach your install. Runs work without it; comments do not.

**Repository permissions:**

| Permission | Access | For |
|---|---|---|
| Contents | Read and write | Cloning, pushing, merging |
| Pull requests | Read and write | Opening and reading them, comments |
| Issues | Read and write | Reading and writing issues, labels |
| Checks | Read | CI results |
| Commit statuses | Read | CI that reports as a status |
| Actions | Read and write | CI runs; rerunning failed ones |
| Workflows | Read and write | Only when runs change files in `.github/workflows/` |

**Events:** Issue comments, Issues, Pull requests, Check runs.

## 2. Install it

1. Under **Private keys**, generate a key. Save the `.pem` file where only Archon's user can read it.
2. Under **Install App**, install it on every organization or account that holds your repositories. Archon finds the right installation for each repository by itself.

## 3. Give Archon the keys

In `~/.archon/.env`. In Docker, use the compose `.env`: the container's start script does not read the other one.

```ini
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY_PATH=/etc/archon/github-app.pem
GITHUB_APP_SLUG=acme-archon
WEBHOOK_SECRET=<the webhook's secret>
```

- `GITHUB_APP_SLUG` keeps the bot from answering its own comments. The default is `archon`.
- Where you cannot store a file, put the key itself in `GITHUB_APP_PRIVATE_KEY="-----BEGIN ...\n...\n-----END ..."`.
- **Without `GITHUB_ALLOWED_USERS=alice,bob`, everyone who can comment can use the bot.**
- `WEBHOOK_SECRET` is only for comments and events. Runs do not need it.
- Remove `GH_TOKEN` and `GITHUB_TOKEN`.
- These keys belong to the install. A repository's `.archon/.env` that names one stops Archon.

Restart `archon serve`, then check:

```bash
archon doctor        # the key and the id fit together
```

This is checked locally only. The first run on a repository asks GitHub for a token, and fails if the App is not installed there. To test that now, in your own shell:

```bash
archon forge check --data '{"repo":{"host":"github.com","path":"acme/widgets"},"operations":["pr.view"]}'
```

The answer names the App as `credentialSource`, or says that it is not installed there. With a `gh` login for the host, the check tests that login instead. For comments, continue with [how to use the bot](/adapters/github/).

If you had webhooks per repository from a token setup, you can remove them. While both exist, the bot still answers once.

## What works without a `gh` login

Runs always use the App, and so does a chat with a project. Outside them, event sources, waits for checks and reviews, the item tracker, the console's reads and `archon forge check` use it too, when the machine has no `gh` login for that host. No timer and no stored token are needed. Every other `archon forge` operation in your own shell still needs a login.

- **A `gh` login wins, even an expired one.** Archon does not switch to the App: each read fails, often with only `HTTP 401`. To use the App, log out with `gh auth logout` as the user Archon runs as.
- **An empty `GH_TOKEN=` or `GITHUB_TOKEN=` line blocks the App here too.** Delete both lines from the env file. An older `.env.example` had them.
- A repository the App is not installed on gives an error that names the App.
- Archon asks `gh` whether there is a login. That needs `gh` 2.81 or later, or no `gh` at all.
- The tracker's comments then come from the bot.

## What a token reaches

Only the repository of its own project, in a run and in chat alike. List others in `~/.archon/config.yaml`:

```yaml
githubApp:
  tokenRepositories:
    acme/factory: [acme/widgets, acme/docs]   # acme/factory reaches these too
    acme/tools: [acme/*]                      # everything the App may reach in acme
    _folder/services: [acme/api, acme/web]    # a folder project
```

- **A folder project has no repository of its own, so without an entry it gets nothing.** `archon project list` shows its key.
- **In a folder project, only `git` works as the App.** `gh` and `archon forge` use the `gh` login of the user Archon runs as, with that login's reach, and fail when there is none.
- In a repository project, `git` and `archon forge` work for a listed repository of another owner, but `gh` does not: `gh` holds one token, for the project's own owner. `archon forge` is refused on a repository that is not listed, a public one too.
- A repository cannot widen its own reach. The setting counts only in the install's file.
- The App must be installed on every listed repository of the project's own owner. Otherwise the run stops before its first node, and a chat answers with the error.
- **In chat, the access ends with the reply.** A process the assistant left running gets no new token.
- **A chat without a project has no GitHub access.** Choose a project in the chat first. To add a private repository there, an admin gives the assistant its address: Archon clones it with the App and registers it.
- A chat whose writer Archon cannot identify has no GitHub access either.

## Long runs, and your own shell

In a repository project's run that works as the App, `git` and `archon forge` ask Archon for a fresh token at each call, on every system and in every agent's shell, so the run may take longer than an hour. `gh` does too, except in two places:

- **in the shell of a Codex agent**
- **on Windows, in every node**

There `gh` fails once the token from the run's start has expired. That can be after an hour or after a few minutes, because Archon reuses a token until shortly before it ends. Use `archon forge` there instead. For something only `gh` can do, resume the run: it then gets a token again.

In a folder project's run only `git` gets these tokens, [as above](#what-a-token-reaches).

A run that works with a person's connected account keeps that person's token from its start, on every system. If it expires, resume the run. If that does not help, the person connects the account again first.

A chat works the same way, with a token from the start of each reply. Where a run must be resumed, send another message.

**A clone that Archon made gives your own shell no token.** Log in with `gh auth login`, or use an SSH remote.

`worktree.postCreate` commands run before the run has its token. Move a step that needs GitHub into a bash node.

## Let people act as themselves

By default all commits, pushes and comments come from the bot. To use each person's own GitHub account instead:

1. In the App's settings, enable **Device Flow**.
2. Add to the same env file:

   ```ini
   GITHUB_APP_CLIENT_ID=Iv23...                 # shown in the App's settings
   TOKEN_ENCRYPTION_KEY=<64 hex characters>
   ```

   If `~/.archon/credential-key` exists, use its content as the key. Another key makes the AI credentials you stored unreadable. Otherwise make one with `openssl rand -hex 32`.

3. Restart. Each person connects once: `archon auth github`, or **Settings, Connect GitHub** in the console.

From then on, a run pushes and comments as the person who started it, and a chat as the person who writes. Both name them as the author.

- **A person who has not connected gets no GitHub access at all, in their runs and in chat.** Their `git` and `gh` fail. To let them use the bot's token, set `ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK=true`.
- A run works with what that person may read. If a private submodule is not among it, the start fails; `worktree.initSubmodules: false` skips submodules.
- **Do not change `TOKEN_ENCRYPTION_KEY` later.** Everyone would have to connect again, and stored AI credentials become unreadable.

## Something is refused

| What you see | What to do |
|---|---|
| Startup stops and names `GH_TOKEN` or `GITHUB_TOKEN` | Remove it from the environment that starts Archon |
| `AppPrivateKeyError` | The key is not complete PEM text, or only one of id and key is set |
| `AppNotInstalledError` | Install the App on that owner. The message has the link |
| 401 from event sources or the tracker, and the message does not name the App | They use an expired `gh` login. Run `gh auth logout` to use the App, or log in again |
| 401 on every other call | Id and key belong to different Apps, or the installation is suspended. If you set `GITHUB_APP_INSTALLATION_ID`, remove it: reinstalling gives a new id |
| A push is refused | Contents must be writable, and Workflows too for changes under `.github/workflows/` |
| Archon cannot read CI | Checks and Commit statuses must be readable |
| You added a permission and nothing changed | **Someone must accept it on each installation.** Until then the old ones count |
| "outside the token reach" | List the repository under `tokenRepositories` |
| A running run lost access after an update | `archon workflow resume --run <id>` gives it a new token |
| Webhook deliveries fail with a signature error | `WEBHOOK_SECRET` differs from the App's webhook secret |
| Comments still come from you | The App keys did not load. Look for `github.adapter_mode_app` in the startup log |

An App token does not protect you from hostile code on the same machine. See [security](/reference/security/).
