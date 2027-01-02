---
title: Security
description: Read this when others can reach the install, when you run code you do not trust, or when you must decide who may do what.
category: reference
audience: [user, operator]
sidebar:
  order: 13
---

Archon runs agents that execute commands as your user, without asking. This page says what that lets them do, who can tell Archon to do it, and where your secrets go. One install is meant for one operator or one team that trusts each other.

## What an agent can do

An agent in a run can read, write and execute whatever your operating system user can. Nobody confirms each step.

- **A worktree is not a sandbox.** It separates files, so that runs do not overwrite each other. Commands still run on your machine, with its network and logins.
- **A tool list is not a sandbox either.** `allowed_tools` and `denied_tools` remove tools. An agent that keeps a shell can still reach the network and any file. On Pi they do not cover the tools of extensions.
- **Real limits:** Claude's own `sandbox:` option on a node, or a machine or user account of its own for Archon.
- **A [container run](/guides/container-isolation/)** of a folder project keeps a well-behaved agent's changes out of your files. It is not always a limit for a hostile one, and on a Mac it can [reach an Archon server without web login](/guides/container-isolation/#what-it-does-not-protect-against).

Before you run a workflow on a repository you do not trust, read what it brings along: `.archon/`, `.claude/` (its settings can define hooks), `.codex/`, `.pi/`, and the setup commands in its config. All of it runs as you. So does a plugin or pack you install.

## Who can reach it

**Without web login, whoever reaches the server is the operator.** The server therefore listens on `127.0.0.1` only. If you set `HOST`, use a proxy, or run Docker, put a login in front of it.

**We do not recommend an Archon server that is open to the internet**, because a run can do anything its user can. Reach it over a private network such as [Tailscale](https://tailscale.com/). If you open it anyway, turn on web login, put a proxy in front, and follow the rules in [public URL](/deployment/public-url/).

Three more doors to close:

- **Slack and GitHub:** without `SLACK_ALLOWED_USER_IDS` or `GITHUB_ALLOWED_USERS`, or with an empty one, everyone who can write there may use the bot. Set both. Others are ignored without an answer.
- **The identity header:** if you set `ARCHON_WEB_AUTH_HEADER`, Archon believes that header, with or without web login. Your proxy must remove it from what clients send, on every route.
- **Labels:** a rule that starts work on a label lets everyone who may set that label start runs. Name the people with `--labellers` when you install the rule. A label does not freeze the text: the author can edit the issue afterwards, anyone who may comment can add to it, and an agent reads what is there at the moment it looks, also after the run has started. Read it again before you label it a second time or lift a hold.

GitHub webhooks are checked against `WEBHOOK_SECRET`. A delivery with a wrong signature is dropped.

The [webhook address](/deployment/public-url/#the-webhook-address) of the wake watcher is built to be open to the internet. A delivery there can only make Archon read GitHub. It is off until you set `ARCHON_WEBHOOK_PORT`.

- Each source's signature is checked. That is the protection.
- `ARCHON_WEBHOOK_KEY` in the path only keeps strangers cheap: without it, no body is read. Change it when it leaks.
- With the key, a body may be 2 MiB and take 5 seconds, and 64 are read at once. One more ends the oldest. So someone who has the key can delay deliveries with a flood. Polling still finds the change.

With `ARCHON_MCP_WEBHOOKS=true` the server also sends: whoever holds a token for `/mcp` can have it POST [attention events](/guides/mcp-connector/#by-webhook) to an address they choose. It sends only to public `https` addresses and follows no redirects.

## Requests from other websites

A website open in your browser can send requests to your machine. Archon answers these with 403:

- **A page of another website.** Only the console itself, `ARCHON_PUBLIC_URL` and the origins in `WEB_UI_ORIGIN` may call the server. A link to the console still opens.
- **A host name Archon does not know, over plain `http`.** A website can point its own name at your machine. So a page, and any reading request, must use one of these: an IP address, `localhost`, a name without a dot, a name that ends in `.localhost`, `.local`, `.internal`, `.home.arpa`, `.lan` or `.ts.net`, the machine's own name, or the host of one of the two settings.

| You use | Set |
|---|---|
| The console behind an `https` proxy | Nothing |
| The console over plain `http` under a full domain name | `WEB_UI_ORIGIN=http://archon.example.com:3090` |
| A script that reads under a public name | `ARCHON_PUBLIC_URL`, or an [operator token](#operator-tokens) in the script |

Restart the server after a change. The log names each refusal as `request_origin.refused`. `/mcp`, its OAuth addresses and `/webhooks/*` take any website and name, because they check a token or signature themselves. `/api/health` is public.

## Who may act

A person who first shows up in chat, on the web or on a forge becomes a **member**. The operator makes admins:

```bash
archon user list
archon user role <user-id> admin
archon user link <user-id> slack:U123      # one person, two logins
```

| Who | May act on a run |
|---|---|
| The operator (the CLI, or an operator token) and admins | every run |
| A member | only runs they started |
| Someone Archon cannot identify | none |

To act means to answer, resume, cancel, abandon, restart or signal. Only the operator and admins change a project's variables and the install's credentials and models. **Reading is open:** whoever gets in sees every run. With web login or `ARCHON_WEB_AUTH_HEADER`, web chats are private to their owner. A member who started a run in Slack cannot answer it on the web until you link the two logins.

Users from an install older than roles are admins. Check `archon user list` once and demote those who should not be.

Without web login or `ARCHON_WEB_AUTH_HEADER`, the console acts as the operator, so you cannot lock yourself out.

### The chat assistant

The assistant in chat has a full shell as the install's user. With web login on, or `ARCHON_WEB_AUTH_HEADER` set, its `archon` commands act as the person who writes, so a member's assistant is refused what the member may not do. **Without either, they act as the operator, whoever writes**, also from Slack and GitHub. Even the first is a guard, not a wall: a shell command can still open the database file. **Do not give chat to people you would not give that shell.**

With a [GitHub App](/adapters/github-app-setup/), its `git` and `gh` get the access that a run of the same person on the chat's project gets, until the reply ends. A chat without a project gets none. Without an App, they use the login of the machine.

## Operator tokens

A program that calls the HTTP API or `/mcp` uses a token. The token acts as the operator, under its own name:

```bash
archon operator token create --name ci      # shown once
archon operator token list
archon operator token revoke --id <id>
```

Treat a token like the login itself: its holder may do everything the operator may there, also create more tokens, under any name. Names may repeat, so **a token's name on an answer does not prove who answered**. **You cannot give a person or a program read-only access:** a token has all the rights of the operator, and a person who signs in is at least a member, who can start runs. The one exception is a hosted AI client that [signs in over `/mcp`](/guides/mcp-connector/) and asks only for the scope `operator:read`. Revoking works from the next request.

## Secrets

- **Archon's own secrets** belong in `~/.archon/.env`. Keep a repository's `.archon/.env` out of Git.
- **A project's secrets for its runs** are project variables or copied files: see [below](#a-projects-secrets).
- **Your app's `.env`** never reaches Archon, so a key in it cannot change which account a run bills. See [environment](/reference/environment/).
- **Stored AI credentials** are encrypted, never shown again, and given only to the agent that uses them.
- **Run output:** Archon hides the credentials it knows in logs and output. It cannot know others. A script that prints a secret stores it with the run, and every reader of runs can see it. An agent's reply is not masked in the terminal or in the run's transcript: if an agent repeats a secret, both show it, also one Archon knows. Give an agent only the secrets it needs, and read a transcript before you share it. The server log masks less than a chat does; treat it as sensitive.
- **Replies on a public repository are public.** Archon masks the credentials it knows there, and any text in a common vendor's key format, also in what a workflow posts through `archon forge`, and shortens the paths of its own folders. Other paths and the rest of an error are posted as written.
- **A backup** holds all of these.

In [GitHub App mode](/adapters/github-app-setup/) the token of a run or a chat reaches only its own project's repository, and the repositories you list for it. That limits mistakes. It does not stop hostile code on the same machine, since processes of one user can read each other's environment.

### A project's secrets

**A run reads it from its environment:** set a project variable, with the command below or under **Environment variables** in the console. The command reads the value from standard input, or from a prompt:

```bash
printf %s "$TOKEN" | archon project env set API_TOKEN --project my-app
archon project env set TLS_KEY --project my-app < key.pem
archon project env list --project my-app        # names, never values
archon project env unset API_TOKEN --project my-app
```

One final line break is removed. A binary or UTF-16 file is refused, because no environment variable can hold its NUL bytes. To keep a value exactly, pass the whole input as JSON with `--data-file`. An agent cannot set a variable through chat or MCP tools, because the value would stay in its transcript. It can list and remove them.

Project variables are stored as plain text in the database. On macOS and Linux, Archon lets only the owner read its SQLite file; on Windows, the rights of the home folder decide.

**A tool must read it from a file**, such as `.env`: keep the file in the registered checkout, ignored by Git, and list it under [`worktree.copyFiles`](/guides/worktrees/).

**Never for secrets:** `env:` in `.archon/config.yaml`, which is committed, and workflow inputs, which are stored and shown as plain text.

## Telemetry

Archon sends anonymous usage events to PostHog: that it runs, which bundled workflows run and how they end, provider and model names, token counts, and the public name of a plugin you install. A workflow pack that needed your git sign-in to read, as one in a private repository does, is not reported, and neither is one from a folder. It never sends code, prompts, messages, paths, error text or the names of your own workflows.

Turn it off with `DO_NOT_TRACK=1` in `~/.archon/.env`. A repository can turn it off for itself, but not on again. `archon telemetry status` shows what applies where you are.

## Who may use which command

The CLI acts as the operator, who may use them all. In a chat it acts as the person who sent the message. `archon <command> --help` also shows what a command deletes and how it can refuse.

- **Anyone who reaches the install:** `workflow attention`, `project list`, `project env list`, `validate workflows`, `isolation list`, `event list`, `workflow get`, `workflow runs`, `workflow limit-waits`, `item get`, `item list`, `capacity list`, `hold list`, `credential list`, `operator whoami`.
- **The run's starter or an admin:** `workflow answer`, `workflow withdraw`, `workflow claim`, `workflow release`, `workflow label`, `workflow signal`, `workflow cancel`, `workflow abandon`, `workflow pause`, `workflow resume`, `workflow end-turn`, `workflow steer`, `workflow restart`, `workflow release-container`, `workflow end-processes`.
- **Anyone identified; continuing a run needs its starter or an admin:** `workflow run`.
- **Whoever may reach the conversation:** `workflow reset-sessions`.
- **Admin only:** `project add`, `project rename`, `project move`, `project set`, `project remove`, `project env set`, `project env unset`, `isolation cleanup`, `isolation complete`, `start retry`, `start withdraw`, `start recover-preparation`, `trigger retry-hand-off`, `workflow cleanup`, `item order`, `workflow config`, `item end`, `item title-set`, `item priority-set`, `item priority-withdraw`, `item change-record`, `item merge-record`, `ruling record`, `ruling withdraw`, `landing record`, `link record`, `link withdraw`, `capacity set`, `capacity release`, `tracker release`, `home backup`, `home backups`, `home restore`, `home compact`, `home recreate-tables`, `home doctor`, `hold set`, `hold allow`, `hold withdraw`, `credential use`, `operator token create`, `operator token list`, `operator token revoke`, `operator oauth-grant list`, `operator oauth-grant revoke`.
