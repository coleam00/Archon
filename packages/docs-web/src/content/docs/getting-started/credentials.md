---
title: Credentials and models
description: Read this when you use several accounts or API keys, set model tiers and aliases, or a run refuses because of a credential.
category: getting-started
area: clients
audience: [user, operator]
sidebar:
  order: 6
---

A run needs two choices: which model each node uses, and which account pays for it. With one login per agent you need nothing here except the tiers. Store credentials in Archon when you have more than one account, for example a personal and a client subscription.

## Choose models: tiers and aliases

A workflow names a tier, and your install says what the tier means. There are three: `small`, `medium` and `large`.

```bash
archon ai default claude                                  # used where nothing else is said
archon ai tier set large claude opus --effort high
archon ai tier set small codex gpt-6-luna
archon ai alias set @reviewer codex gpt-6.1-sol           # a name of your own
archon ai tier list
```

- Claude and Codex have built-in tiers. For every other provider, set each tier your workflows use.
- An **alias** starts with `@`. A workflow that lists `model: ['@reviewer', large]` uses the alias if you set it, and the tier if you did not.
- For one run: `archon workflow run ... --model large=claude/opus`.
- The same settings can stand in `tiers:` and `aliases:` in [config](/reference/configuration/), for the install or for one repository. The repository wins.
- On the web, only the operator and admins change what holds for the install. `--scope user`, or **Just me** in the console, makes a setting yours alone. Your tiers and aliases then win for runs and chats you start. A user default covers chat and tiers nobody set. It does not choose the provider of a workflow node.
- With several providers installed there is no default until you set one. A run that needs it is refused.

A run records the models it resolved when it starts, and resumes with the same ones. A change applies to the next run. A running `archon serve` sees a change made on the command line only after a restart; one made in the console applies at once.

## Named credentials and AI settings

A stored credential belongs to a **vendor**, such as `anthropic`, `openai`, `github-copilot` or `openrouter`, and has a name. It belongs to the install, not to a person. **Once one is stored for a vendor, runs that need that vendor are refused until you choose a default**, also when the agent's own login worked before.

```bash
printf %s "$KEY" | archon ai key set openrouter --name work     # an API key, any vendor
archon ai login openai --name personal                          # a subscription, in a browser
claude setup-token                                              # prints a Claude token
archon ai login anthropic --token --name client                 # stores that token: paste or pipe it

archon credential use --vendor anthropic --name personal                      # the install's default
archon credential use --vendor anthropic --name client --project client-repo  # one project's default
archon credential list
```

Never pass a key as an argument. The commands read it from a prompt or from stdin. In the console, the same is under **Settings**. Only the operator or an admin may change credentials.

A Claude token from `setup-token` cannot be refreshed. When it expires, Claude nodes fail as `auth`; store a new one under the same name. Archon cannot see the expiry beforehand, so `archon doctor` lists such a token as not checked.

## Which credential a run spends

For each vendor it needs, at its start and at each resume:

1. The project's default, if it has one.
2. Otherwise the install's default.
3. Otherwise, if any credential is stored for that vendor, **the run is refused**: none is chosen.
4. Otherwise the agent's own login or key, as [Claude and Codex](/getting-started/agents/) and [Pi](/getting-started/pi/) describe.

A default whose credential was removed also refuses. A project's default never falls back to the install's. Who starts the run does not matter.

**Archon never switches accounts by itself**, not even at a usage limit. A running node keeps the credential it began with.

## A run refuses, or stops at a limit

| What you see | What to do |
|---|---|
| No credential chosen | `archon credential use --vendor <vendor> --name <name>`, with `--project` for one project |
| The chosen credential was removed or cannot be read | Store it again under the same name, or choose another |
| You want the agent's own login back | `archon ai logout <vendor> --name <name>` for each stored one, then `archon credential use --vendor <vendor> --clear`, and the same with `--project <project>` for each project default that `archon credential list` shows |
| A run waits on a usage limit | It continues at the reset. To go on sooner, choose another credential for the install or that project: waiting runs continue at the next wake pass |
| A node failed as `auth` | The vendor refused the login. Store it again, then `archon workflow resume --run <run-id>` |
| The tier is not set | `archon ai tier set <tier> <provider> <model>` |

## What a kind of credential can do

- A Claude subscription runs only on Claude Code. Pi then uses its own login or `ANTHROPIC_API_KEY`.
- A ChatGPT subscription runs on Codex, and on Pi as `openai-codex/<model>`.
- An API key counts as usable once Archon can read it. Only a model request proves it works.
- With `store: files`, stored credentials are not used. Agents use their own login.

## The key that protects them

Stored credentials are encrypted with `~/.archon/credential-key`, which Archon creates and a backup contains. You can set `TOKEN_ENCRYPTION_KEY` in `~/.archon/.env` instead. **If credentials are already stored, use the content of that file as the value.** With another key, or without the file, every stored credential is unreadable and must be stored again; `archon doctor` lists them. On a GitHub App install the variable also [makes people act as themselves](/adapters/github-app-setup/#let-people-act-as-themselves).

A credential reaches only the agent that uses it, not the scripts of the same run. Claude and Codex get it in their environment, so that agent's own shell can read it.
