---
title: Troubleshooting
description: Common issues and solutions when running Archon locally or in Docker.
category: reference
audience: [user, operator]
status: current
sidebar:
  order: 7
---

Common issues and their solutions when running Archon.

For credential checks below, trace the value Archon actually uses rather than checking only one file:

- **Source server:** Start with the environment inherited by the server. Boot strips every key named in the CWD's `.env`, `.env.local`, `.env.development` and `.env.production`, including shell values, except the install-only keys such as `ARCHON_HOME`, `PATH` and the GitHub App keys, which keep their inherited value, and the [telemetry variables](/reference/configuration/#telemetry), which have their own rule. Archon's checkout-root `.env` then fills missing values without overriding those that remain. Next, `~/.archon/.env` overrides those values, and finally `<cwd>/.archon/.env` overrides user scope. Check all three files in that order; a key defined in either `.archon/.env` file wins over earlier sources, even if empty. CWD means the server's working directory, which may differ from the checkout.
- **CLI or compiled server:** Skip the checkout-root file. Check the inherited environment after CWD key stripping, then `~/.archon/.env` and `<cwd>/.archon/.env`. See [environment file locations and load order](/reference/configuration/#env-file-locations) for CLI workflow credential exceptions.
- **Docker:** Check the Compose `.env` and the container environment, then the container's Archon env files in the same user/repo order. See [Docker configuration](/deployment/docker/#configure-env).

Replace `/path/to/env-file` in each command with each applicable file above. A missing key in one file does not mean it is unset in Archon. Shell commands such as the GitHub API test use your current shell's value; set it to the effective credential you traced before testing.

## Codex credential preflight fails while other Codex work succeeds

Multiple Codex processes can try to refresh the same native ChatGPT login. One
process may keep a rejected refresh token after another has saved a working login,
causing a credential check to report "no usable login".

The Codex login check runs in `archon doctor` and before a run. A Codex API key,
or a ChatGPT login Archon delivers, is usable once resolved, with no read. Otherwise Archon first
reads the native account with `refreshToken: false`. A normal read proves that
Codex can resolve its native account (`usable`), not that a server-side token
refresh succeeds. A revoked login may instead fail the turn with typed `auth`.
When Codex is configured for a model provider that needs no OpenAI login, a read
that returns no account reports `not_checked` and stops, without refreshing.

A no-account result that requires OpenAI authentication then asks Codex whether it
stores a login at all (`getAuthStatus`, without the token). When it stores none,
the check reports Codex as `not_connected` and stops: there is nothing to refresh,
and the fix is to run `codex login` or connect a credential. When a login is
stored, Archon tries a forced refresh (`refreshToken: true`). If that still returns
no account, Archon reads once more in a fresh process without forcing a refresh, so
it can recover a login another process just saved. All three stages share the
caller's deadline. Three no-account results for a stored login remain `unusable` and
block the run until you run `codex login` again. When the final fresh read returns a
status, `codex.native_login_rechecked` logs only the resulting credential state,
without account or token values.
No stage bypasses authentication or sends a model request. An error, timeout or
malformed response at any stage makes the check inconclusive: the run starts with a
`credential_check_inconclusive` warning, as any inconclusive credential check does.

For host execution, run `archon doctor` under the same OS user and environment as
the server. Doctor checks only the configured host assistant. When that assistant
is Codex, its Assistant login line must read `codex: usable` to show the native
account is resolvable. A line reading `codex: uses the credential connected in Archon` means
doctor skipped the native check because an `openai` credential is connected; it
says nothing about the native login. If the native login remains unavailable, run
`codex login` under that user and environment and check again. Neither `codex login status`
nor a successful plain preflight read proves that a server-side refresh will succeed.

Codex does not support workflow container execution (`containerExec: false`). Run
Codex workflows on the host: omit `--container` and disable any effective workflow
or global/project configuration `container.enabled` setting. See the
[container selection rules](/reference/configuration/#container-isolation-folder-projects).
Repairing container credentials does not enable this capability. See
[container provider support](/guides/container-isolation/#provider-support).

A host credential preflight refusal before run creation leaves no run to resume:
repeat the original `archon workflow run` command after fixing the login.

## Claude signs in with the wrong account or reports "Not logged in"

Each Claude request and credential check logs `provider.plugin.log` through `provider.claude` with a `credentialInput` field and the env key names in `credentialKeys`, never their values. The field says what Archon handed Claude Code, not which account Claude Code then chose:

- `delivered`: the stored `anthropic` credential the project or install chose replaced every install-wide Claude credential. The run's `run_credential_sources` event names which one.
- `forwarded`: Archon passed install-wide credentials, an auth header or a cloud-backend selector (the names in `credentialKeys`); Claude Code picks among them and its own settings.
- `none`: Archon passed no Claude credential, so Claude Code's own login (`claude /login`), its settings, or a container image's environment decide.

The record is logged at `info`, so the CLI shows it only with `--verbose`, and a `LOG_LEVEL` of `warn` or quieter in Archon's environment hides it even then.

## Project uses an unexpected provider

New projects follow the configured provider when a conversation is created: repository
`.archon/config.yaml` `assistant:`, global `defaultAssistant`, `DEFAULT_AI_ASSISTANT`,
then the first registered built-in provider. `.claude` and `.codex` directories no
longer select a provider. Set `assistant:` in repository configuration to choose one.

Projects registered by older versions retain their stored provider. Upgrades cannot
distinguish an explicit choice from a registration-time snapshot, so they preserve
all stored values, and a stored provider outranks configuration. No command clears a
stored provider yet, so such a project keeps it.

A project's provider applies to new conversations. Existing conversations retain the
provider recorded when they were created. Older Archon binaries can still open the
database, but resolve a project with no stored provider to Claude instead of the
configured default on downgrade.

## Bot Not Responding

**Check if the application is running:**

If running locally:
```bash
# Check the server process
curl http://localhost:3090/api/health
# Expected: {"status":"ok",...}
```

If running via Docker:
```bash
docker compose ps
# Should show 'app' with state 'Up'
```

**Check application logs:**

Local:
```bash
# Server logs are printed to stdout when running `bun run dev`
```

Docker:
```bash
docker compose logs -f app
```

**Verify bot token:**
```bash
grep SLACK_BOT_TOKEN /path/to/env-file
```

**Test with health check:**
```bash
curl http://localhost:3090/api/health
# Expected: {"status":"ok",...}
```

## Removed adapter warning

**Symptom:** The server starts normally but logs a `platform.bundled_adapter_removed` warning that names Telegram, Discord, Gitea or GitLab.

**Cause:** Archon no longer bundles those adapters. Slack (through the `chat-slack` plugin) is the only supported chat platform and GitHub the only supported forge. The warning means the variables that used to start the removed adapter are still set:

| Adapter | Variables that trigger the warning |
| --- | --- |
| Telegram | `TELEGRAM_BOT_TOKEN` |
| Discord | `DISCORD_BOT_TOKEN` |
| GitLab | `GITLAB_TOKEN` and `GITLAB_WEBHOOK_SECRET` |
| Gitea | `GITEA_URL`, `GITEA_TOKEN` and `GITEA_WEBHOOK_SECRET` |

The adapter does not start, and the `/webhooks/gitea` and `/webhooks/gitlab` routes no longer exist. `GITLAB_TOKEN`, `GITLAB_URL`, `GITEA_TOKEN`, `GITEA_URL` and `FORGEJO_URL` still authenticate clones of private repositories on those hosts; see [Authentication environment variables](/reference/variables/#authentication-environment-variables).

**Fix:** Unset `TELEGRAM_BOT_TOKEN`, `DISCORD_BOT_TOKEN`, `GITLAB_WEBHOOK_SECRET` or `GITEA_WEBHOOK_SECRET` in every env source Archon loads, or install a community chat plugin that claims that platform's id (`telegram`, `discord`, `gitlab` or `gitea`), which also silences the notice. To build one, use as a community plugin: follow [Publishing plugins](/guides/publishing-plugins/) and the [chat contract README](https://github.com/coleam00/Archon/blob/dev/packages/chat-contract/README.md), using [`plugins/chat-slack`](https://github.com/coleam00/Archon/tree/dev/plugins/chat-slack) and [`plugins/forge-github`](https://github.com/coleam00/Archon/tree/dev/plugins/forge-github) as worked examples. Stored conversations from a removed platform stay readable. Resuming a run that started on a removed adapter reports that the adapter was removed.

## Database Connection Errors

**Check database health:**
```bash
archon doctor
# The Database check reports whether the database is reachable, its schema vintage,
# and every table the engine expects that is missing. A missing table fails the check
# and is named. On PostgreSQL, starting Archon does not recreate it: restore the database
# from a backup, or accept that its rows are gone and run `archon home recreate-tables`,
# which recreates it empty.
```

**For SQLite (default):**

SQLite requires no setup. The database is created automatically at `~/.archon/archon.db`. If you see errors, check that the `~/.archon/` directory exists and is writable.

**For remote PostgreSQL:**
```bash
# Verify DATABASE_URL
echo $DATABASE_URL
```

`archon doctor` connects with the same settings the server uses, so a database it reports as reachable is one Archon can reach.

## Clone Command Fails

**Verify GitHub token:**
```bash
grep GH_TOKEN /path/to/env-file
# Should have both GH_TOKEN and GITHUB_TOKEN set
```

**Test token validity:**
```bash
# Test GitHub API access
curl -H "Authorization: token $GH_TOKEN" https://api.github.com/user
```

**Check workspace permissions:**

The workspace directory is `~/.archon/workspaces/` by default (or `/.archon/workspaces/` in Docker). Make sure it exists and is writable.

**Try manual clone:**
```bash
git clone https://github.com/user/repo ~/.archon/workspaces/test-repo
```

## GitHub Webhook Not Triggering

**Verify webhook delivery:**
1. Go to your webhook settings in GitHub
2. Click on the webhook
3. Check "Recent Deliveries" tab
4. Look for successful deliveries (green checkmark)

**Check webhook secret:**
```bash
grep WEBHOOK_SECRET /path/to/env-file
# Must match exactly what you entered in GitHub
```

**Verify ngrok is running (local dev):**
```bash
# Check ngrok status
curl http://localhost:4040/api/tunnels
# Or visit http://localhost:4040 in browser
```

**Check application logs for webhook processing:**

Local:
```bash
# Look for GitHub-related log lines in server output
```

Docker:
```bash
docker compose logs -f app | grep GitHub
```

## Port Conflicts

**Check if port 3090 is already in use:**

macOS/Linux:
```bash
lsof -i :3090
```

Windows:
```bash
netstat -ano | findstr :3090
```

You can override the port with the `PORT` environment variable:
```bash
PORT=4000 bun run dev
```

When running in a git worktree, Archon automatically allocates a unique port (3190-4089 range) so you don't need to worry about conflicts with the main instance.

### Stale Processes (Windows)

**Symptom:** The Web UI shows a spinning indicator with no response, and the terminal shows no activity — even though you've started `bun run dev`.

**Cause:** A previous `bun` or `node` process is still holding the port. This is common on Windows when the terminal is closed without stopping the server.

**Diagnose:**

```powershell
netstat -ano | findstr :3090
```

Note the PID in the last column, then verify which process it is:

```powershell
tasklist | findstr 12345
```

(Replace `12345` with the actual PID.)

**Fix — kill by PID** (preferred):

```powershell
taskkill /F /PID 12345
```

If multiple stale processes are present:

```powershell
taskkill /F /IM bun.exe
taskkill /F /IM node.exe
```

:::caution
Do not kill `claude.exe` processes — those are active Claude Code sessions.
:::

See also: [Windows Setup](/deployment/windows/) for more Windows-specific guidance.

## E2E Testing / agent-browser

**`agent-browser: command not found`:**

`agent-browser` is an optional external dependency -- see the [E2E Testing Guide](/deployment/e2e-testing/) for installation.

```bash
npm install -g agent-browser
agent-browser install
```

**agent-browser daemon fails to start (Windows):**

agent-browser has a [known Windows bug](https://github.com/vercel-labs/agent-browser/issues/56). Use WSL as a workaround -- see [E2E Testing on WSL](/deployment/e2e-testing-wsl/).

**agent-browser daemon fails to start (macOS/Linux):**

Kill stale daemons and retry:
```bash
pkill -f daemon.js
agent-browser open http://localhost:3090
```

## Docker

These issues are specific to running Archon inside Docker containers.

### Container Won't Start

**Check logs for specific errors:**
```bash
docker compose logs app
```

**Verify environment variables:**
```bash
# Check if .env is properly formatted
docker compose config
```

**Rebuild without cache:**
```bash
docker compose build --no-cache
docker compose up -d
```

If using the `with-db` profile, add `--profile with-db` to the above commands.

### Docker Database Issues

**For local PostgreSQL (`with-db` profile):**
```bash
# Check if postgres container is running
docker compose --profile with-db ps postgres

# Check postgres logs
docker compose logs -f postgres

# Check reachability and missing tables, as the app sees them
docker compose exec -u appuser app bun run cli doctor
```

If the `app` container cannot start, check whether the postgres server accepts connections. This is a read-only diagnostic probe; it changes nothing:

```bash
docker compose exec postgres pg_isready -U postgres
```

### Docker Clone Issues

**Check workspace permissions inside the container:**
```bash
docker compose exec app ls -la /.archon/workspaces
```

**Try manual clone inside the container:**
```bash
docker compose exec app git clone https://github.com/user/repo /.archon/workspaces/test-repo
```

## "Claude Code not found" When Running Compiled Binary

**Symptom:** A workflow that uses Claude fails with:

```
Claude Code not found. Archon looked for it at ~/.local/bin/claude and on PATH.
```

**Cause:** Compiled Archon binaries (`archon` from the curl/PowerShell installer or Homebrew) do not bundle Claude Code. They look for it at the native installer's path (`~/.local/bin/claude`, or `%USERPROFILE%\.local\bin\claude.exe` on Windows), then for `claude` on `PATH`, unless `CLAUDE_BIN_PATH` or `assistants.claude.claudeBinaryPath` points elsewhere. This error means no pin is set and neither lookup found an executable. `PATH` is the one Archon was started with: a server started by a service manager may not see your shell's `PATH`. An invalid pin fails with a different error that names the setting (`CLAUDE_BIN_PATH is set to ... but the file does not exist`), in every mode and without falling back to autodetection; correct or remove that setting. Source/dev mode (`bun run`) with no pin resolves Claude Code through `node_modules`.

**Fix:** Install Claude Code with the native installer, which Archon then finds on its own:

```bash
# macOS / Linux / WSL
curl -fsSL https://claude.ai/install.sh | bash

# Windows (PowerShell)
irm https://claude.ai/install.ps1 | iex
```

If Claude Code is installed somewhere else, such as through npm, set `CLAUDE_BIN_PATH` to it:

```bash
export CLAUDE_BIN_PATH="$(npm root -g)/@anthropic-ai/claude-code/cli.js"
```

For a durable setup, set the path in `~/.archon/config.yaml` instead:

```yaml
assistants:
  claude:
    claudeBinaryPath: /absolute/path/to/claude
```

When Claude is selected, setup auto-detects and writes `CLAUDE_BIN_PATH` for you. Run `archon setup --providers claude` to select Claude and configure its path. After setup, run `archon doctor` to confirm the binary actually spawns. Docker users do not need to do anything — the image pre-sets the variable.

See the [AI Assistants → Binary path configuration](/getting-started/ai-assistants/#binary-path-configuration-compiled-binaries-only) guide for the full install matrix.

## Workflows Time Out Waiting for the First Event

**Symptom:** A workflow node produces no output and eventually fails on a first-event timeout.

**Cause:** A slow environment (cold model, constrained machine) can exceed the default 60-second wait for the AI provider's first event.

**Fix:** Raise the timeout:

```bash
ARCHON_CLAUDE_FIRST_EVENT_TIMEOUT_MS=120000 archon workflow run --workflow <name> --project <project> ...
```

> Running `archon` from inside a Claude Code session (or another coding agent) is a supported, normal way to drive Archon — it no longer emits a warning.

## Worktree Belongs to a Different Clone

**Symptom:** Running a workflow (especially with `--branch <name>`) from one local clone surfaces one of these errors:

- `Worktree at <path> belongs to a different clone (<other-clone-path>). Remove it from that clone or use a different codebase registration.`
- `Cannot verify worktree ownership at <path>: <reason>`
- `Cannot adopt <path>: path contains a full git checkout, not a worktree.`
- `Cannot adopt <path>: .git pointer is not a git-worktree reference.`

**Registration refusal:** `Project "<name>" is already registered at <path>` means this is another clone of a registered remote. Two clones of one remote cannot be separate Archon projects. Run from the named registered checkout and use `--branch` or `git worktree add` for parallel checkouts. A run started for the existing project works in its registered checkout or a worktree cut from it, whatever directory you start it from:

```bash
archon workflow run --workflow archon-investigate --project owner/repo
```

Use `archon project list` to find the registered name or ID. `--no-worktree` runs in the registered checkout, not in the separate clone. See [workflow run](/reference/cli/#workflow-run). Removing a worktree or changing the branch name does not resolve a registration refusal.

Inspect the run with `archon workflow get <full-run-id>`, or run `archon workflow runs` from the registered checkout. From the separate clone, `workflow runs` falls back to an install-wide list limited to 20 rows by default.

If this checkout replaces a moved or retired checkout, move the project to it with `archon project move --project "<name>" --path <new-absolute-path>` (`projectMove` in chat or the API) to repair the registration. Keep its existing workspace storage: it contains state, artifacts and logs. For legacy nested GitLab projects, follow the [storage recovery steps below](#legacy-nested-gitlab-storage-recovery) before changing the path.

**Registered checkout not found:** `Project "<name>" is registered at <path>, which cannot be found` means a project owning one of this checkout's remotes is stored at a path that does not exist. Archon cannot tell a deleted checkout from one on a volume that is not mounted, so the refusal names every way out. If the volume is unmounted, mount it and retry. If the path was a linked worktree an older version registered and this is the same project, move it with `archon project move --project "<name>" --path <primary-checkout-path>` to a checkout that stays, normally the primary checkout: that serves every worktree of the repository. Moving it to another worktree repeats the problem once that worktree is removed. When it is another project that shares one of this checkout's remotes, such as a fork's upstream, remove it with `/remove-project "<name>"` and register again. Both work on the server's database; a CLI install that uses the file store (`store: files`) has neither, so restore a checkout of that project at the registered path instead, which clears the refusal on any store. A path that cannot be read for another reason, such as a permission error, is treated as a live checkout. Archon never repairs the row itself.

**Ownership errors:** Older registrations or manually changed worktrees can still produce the ownership errors above. Inspect `git worktree list` from the registered checkout and the checkout named in the error. Preserve in-progress work and use the registered checkout's worktree. Only remove an obsolete worktree from its owning checkout after confirming it is no longer needed. Archon refuses to adopt worktrees from another clone.

**Other variants:**

- `path contains a full git checkout, not a worktree`: something non-Archon created a full git repo at the worktree path. Remove or move it.
- `.git pointer is not a git-worktree reference`: the `.git` file at that path points somewhere unexpected (submodule, malformed). Inspect it with `cat <path>/.git` and clean up manually.
- `Cannot verify worktree ownership`: filesystem permission or I/O error reading `<path>/.git`. Check `ls -la <path>` and file permissions on `~/.archon/workspaces`.

### Legacy nested GitLab storage recovery

A legacy GitLab project whose registered name has more than two segments (for example `group/subgroup/api`) derives its storage root from the basename of its registered checkout path, rather than from its name. Its root is `$ARCHON_HOME/workspaces/_local/<checkout-basename>` (`ARCHON_HOME` defaults to `~/.archon`). This also applies when the saved checkout is an old worktree: a path ending in `worktrees/old-api` uses `_local/old-api`.

Restoring the original checkout at its saved path preserves that storage root too. Archon refuses automatic repair when it cannot preserve the root.

A move (`archon project move`, or `projectMove`) and a rename (`archon project rename`) both keep that root: they record it with the project, which from then on no longer derives it from its path.

## Chat Says the Working Directory No Longer Exists

**Symptom:** A chat message or command in a project-scoped conversation is refused with one of:

- `This conversation's working directory no longer exists: <path>`
- `This conversation's project directory no longer exists: <path>`

A plain message, `/init` and `/commands` give either answer. `/workflow run`, `/workflow list` and `/workflow reload` give the project one. The other chat commands do not need the directory and keep working.

**Cause:**

- **Working directory:** The conversation carries a working-directory override (`cwd`) pointing at a directory that has since been removed: an isolated worktree torn down by `archon isolation cleanup`, the periodic reaper, the Environments list in the web UI, or your own `rm -rf`. The override outlives the directory. Only workflow runs re-resolve isolation; a chat turn uses the recorded path as-is.
- **Project directory:** The project is still registered, but its folder was moved, deleted, or is on a volume that is not mounted.

Archon refuses the turn instead of passing the missing path to the AI provider. It does not silently fall back to the project root, because relocating the agent into the live checkout would widen its write scope without you asking for it. Before this check existed, the provider spawned into the missing directory and the failure surfaced as an unrelated error — `posix_spawn` reports a missing *working directory* as `ENOENT` against the *executable's* path, so Codex reported `No such file or directory (os error 2)` and Claude reported a libc/architecture mismatch. Neither named the directory.

**Fix — follow the message:**

- **Working directory:** `/setproject <name>` clears the stale override and rebinds the conversation to a project. It is the one command the message offers.
- **Project directory:** mount the volume again, or run `archon project move --project <id> --path <new-path>` with the folder's new location. To work on something else, `/setproject <name>` switches the conversation to another project.

The refusal writes nothing and changes no state, so a transient cause (a mount blip, a directory mid-move) costs one refused message and nothing else — the next turn re-evaluates from scratch. Operators can find these events in the logs under `orchestrator.conversation_cwd_missing`, which records the conversation id, the path, and the isolation environment id, and `orchestrator.codebase_cwd_missing`, which records the conversation id, the project id, and the path.

## Project base branch points at an old local branch

Older registrations stored whichever local branch was checked out. Existing stored values
are preserved because Archon cannot distinguish a past choice from a detected snapshot.
New registrations store only an explicit choice; `NULL` follows the remote default when needed.
The engine reads the remote's live HEAD advertisement, so a renamed default is picked up
without refreshing local `origin/HEAD`. An unreachable remote or unknown HEAD fails resolution
with configuration guidance rather than guessing a branch.

Find the project with `archon project list`, then make it follow its remote default:

```bash
archon project set --project <id|name> --clear-base-branch
```

or pin the branch it should use with `archon project set --project <id|name> --base-branch <name>`
(see [`project set`](/reference/cli/#project-set)). This leaves other projects unchanged.
`worktree.baseBranch` in `.archon/config.yaml` still outranks the project choice, and `--base`
overrides the base for a single dispatch.
No database migration is needed: older binaries already accept `NULL` as auto-detection,
although they retain their older cached remote-HEAD behavior.

## A repository was renamed or transferred

GitHub redirects the old address of a repository that was renamed or moved to another
owner, so most things keep working. The project still records the old address though: an
event under the new name matches no project and registers a second one, and it wakes no
item that waits for it. `archon doctor` reports this and changes nothing:

```text
! Project repositories: project "acme/api" (4f1c...) records github.com/acme/api, which is now github.com/new-owner/api. To follow it, run this command. ...
archon project rename --project 4f1c... --name new-owner/api --repository new-owner/api
```

1. Run the printed command. It changes the project's name and recorded remote, and the git
   remotes in the project's checkout that point at the old repository. The project keeps its
   ID, items, runs, storage and history. A name of your own, one that was not the old
   `owner/repo`, stays.
2. Run `archon doctor` again. It reports no move.
3. Update what else names the old repository. The command does not change these:
   - trigger bindings and trigger files whose selector names the old `owner/repo`
     ([#6364](https://github.com/coleam00/Archon/issues/6364) tracks doing this for you);
   - in GitHub App mode, the project's key and any listed repository under
     [`githubApp.tokenRepositories`](/adapters/github-app-setup/), which are `owner/repo`
     names. The App must also be installed on the new owner.

**The command was interrupted.** The project still works. Its checkout may have an extra git
remote, `archon-previous`. Run the same command again: it finishes the change and removes
that remote.

**Doctor says the rename is blocked.** Another project has the new name or already holds the
new repository, and doctor names both. When an event registered that second project, decide
which one to keep: Archon does not merge two projects. To keep the original with its history,
remove the second with [`archon project remove`](/reference/cli/#project-remove), which also
removes its registration and managed clone, and run doctor again for the command. When only
the name is taken, rename the other project first.

**Doctor could not check the repository.** It says why, and never calls that a move. A
repository your credential cannot see after a transfer, and a GitHub App that is not
installed on the new owner, look the same as a deleted one. Look the repository up on the
forge. If it did move, run the command yourself with its new `owner/repo`:

```bash
archon project rename --project <id|name> --name <name> --repository <new-owner/repo>
```

## Stored project path is relative

Older versions could store a project's `default_cwd` as a relative path. Archon refuses to
use that project's checkout: a workflow run on it, a chat turn or `/setproject` that
selects it, and the cleanup of its worktrees stop before using the path. The error names the project
and gives a recovery command. Changing the invocation directory does not repair the
registration.

Commands that name another project are not affected, and what the project's runs left still
shows in the attention queue. `archon isolation list` still lists the project's worktrees, with
the repair as its `Problem`. Two things wait for the repair:

- Cleanup of the project's worktrees and containers. `archon isolation cleanup --days <n>` and
  `--merged` leave them alone, report the repair as the project's error and count the project
  as failed. The server's scheduled cleanup logs the repair as `env_cleanup_error` for each of
  the project's worktrees. All of them still clean the other projects.
- Event waits its runs left open. Observing sources do not read them, and log the repair
  instead.

`archon project list` marks the row with its `problem`. Holds and state still take the project,
but `archon metrics --project` refuses it, because it reads the packs in the checkout. When the
stored path has no directory name of its own, such as `.`, the row also has no project key, so
its KEY reads `-` (`null` in JSON), and holds and state refuse it too. Moving the project
records a key.

Move the project to its actual absolute path:

```bash
archon project move --project "my-project" --path /absolute/path/to/project
```

In chat, ask the assistant to move the project (its `projectMove` tool), or call
`POST /api/project/move`. The repair decides the replacement the way a new
registration would, keeping the project's kind: a path inside a git repository as the
repository at its root, and a path in no repository is refused for a repository
project. It refuses a path another project already holds; nothing is changed. A relative
path names no checkout, so the repair is not refused over `worktree.path`: worktrees that
exist stay on disk and stay recorded at their absolute paths. A successful repair
preserves the registration's ID, settings, and history.

If you no longer need the project, `archon project remove --project "my-project"` removes it.
While the project still has worktrees the removal is refused with the same recovery command,
also with `--force`: move the project first, so Git can remove them from its checkout.

Archon does not guess a replacement or rewrite legacy rows automatically.
