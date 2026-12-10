---
title: Updating Archon
description: Update an existing Archon installation.
category: getting-started
audience: [user, operator]
sidebar:
  order: 1
---

Use the same method you used to [install Archon](/getting-started/installation/).
Read the [release notes](https://github.com/coleam00/Archon/releases) before updating.
Let active workflows finish ([update without breaking running work](#update-without-breaking-running-work))
and stop any running Archon server before replacing its executable or source checkout. Restart the server afterward so the console
and new runs use the updated version.

A release binary checks that each installed provider matches its own version.
After a Homebrew or quick-installer update, reinstall the providers you use
(the quick installer asks; Homebrew does not):

```bash
archon provider add claude codex   # the providers you use
```

Until you do, a run that needs one fails before it starts and prints this
command. `archon doctor` lists each provider's installed version. Docker and
source installs run providers from source and skip this step.

A release binary also runs the GitHub forge plugin you installed, at the version
you installed. Update it with `archon plugin update coleam00/Archon/plugins/forge-github`.
Docker and source installs run the GitHub forge plugin from source too, so it
always matches the checkout.

## Update without breaking running work

A run that an older Archon started can lose access it needs once the new
version is running. For example, a GitHub App token request is bound to the
run that makes it, and a run started before that binding existed gets no
token until it is resumed ([who the credential source answers](/adapters/github-app-setup/#who-the-credential-source-answers)).
Resuming a run gives it a fresh credential. So let the install go quiet before
you update, and resume what waited afterward.

On a source install, [`archon update`](#from-source) holds, waits, backs up,
updates, checks and lifts for you; you restart the server, and resume what
failed (step 8). Its wake watcher restarts on the new code by itself. On a
Homebrew, quick-installer or Docker install, follow these steps by hand:

1. Hold new work. Nothing new starts; running and paused runs carry on.

   ```bash
   archon hold set
   ```

2. Wait until no run is live. A `pending` run is live too: it was dispatched
   and is preparing its checkout. Both lists must be empty:

   ```bash
   archon workflow runs --all --status running
   archon workflow runs --all --status pending
   ```

   The hold stops new starts, not running ones, so on a busy install this can
   take minutes.

3. If a [wake watcher](/reference/cli/#wake-timers) is installed, remove it. It
   is a second process running the old code, and it keeps continuing runs. On
   macOS removal stops it at once; elsewhere it stops itself within one poll.

   ```bash
   archon workflow wake schedule status   # installed: true means you have one
   archon workflow wake schedule remove
   ```

4. Back up the database. There is no migration ledger, so the backup is the
   way back. For SQLite, with no Archon process using it:

   ```bash
   sqlite3 ~/.archon/archon.db ".backup '$HOME/archon-before-update.db'"
   sqlite3 ~/archon-before-update.db "pragma quick_check"   # prints ok
   ```

   For PostgreSQL, take a backup with your provider's tools or `pg_dump`; see
   [schema initialization and upgrades](/reference/database/#schema-initialization-and-upgrades).

5. Stop the server, update with your method below, and restart the server. If
   you removed a wake watcher, install it again, and check that its status
   shows a successful pass:

   ```bash
   archon workflow wake schedule install
   archon workflow wake schedule status
   ```

6. Check the install. `archon doctor` names each check that failed. A failure
   for a provider nothing on this install uses does not mean the update went
   wrong. `archon trigger check` reports any binding the new version reads
   differently.

   ```bash
   archon doctor
   archon trigger check
   ```

7. Lift the hold. Every start that waited under it begins now.

   ```bash
   archon hold lift
   ```

8. Resume what stopped. Paused runs continue when they are answered or when
   their wait ends, as usual. A run that failed because it lost access needs
   `archon workflow resume <run-id>`. Lift the hold first: under the hold, a
   failed run's resume is refused (`held`).

   ```bash
   archon workflow runs --all --status failed
   archon workflow resume <run-id>
   ```

See [`hold`](/reference/cli/#hold) for what the hold keeps and what it lets
through.

## Homebrew

`archon update` does not update a Homebrew install; it prints these steps.

```bash
brew update
brew upgrade archon
archon version
```

## Quick installer

Re-run the installer to download and replace the executable with the latest release.
`archon update` does not update a quick-installer install; it prints this step.

### macOS / Linux

```bash
curl -fsSL https://archon.diy/install | bash
archon version
```

### Windows (PowerShell)

```powershell
irm https://archon.diy/install.ps1 | iex
archon version
```

## Docker

`archon update` does not update a Docker install; it prints these steps.

For the [pre-built image](/deployment/docker/#pre-built-image), pull the new
image and recreate the container from the directory that holds your
`docker-compose.yml`, then check the version:

```bash
docker compose pull
docker compose up -d
docker compose exec -u appuser app bun run cli version
```

`docker compose up -d` recreates the app with the new image and keeps the data
volumes. A plain restart does not change the image.

For a container you started with `docker run`, pull the image
(`docker pull ghcr.io/coleam00/archon:latest`), then remove the container and run
it again with the same options and volumes.

The repository's Docker Compose deployment builds from source. Follow its
[update instructions](/deployment/docker/#update), retaining the profiles you
used for deployment; rebuilding and recreating the app loads the updated source.

## From source

In your Archon checkout, run `archon update` (it refuses to run from another
directory). It holds new starts, waits for live runs to end, backs up a SQLite
database, fast-forwards the checkout to the upstream of its branch, installs
dependencies, runs `archon doctor`, `archon trigger check` and
`archon validate workflows` on the new code, waits for the wake job to pass
again on it, and lifts the hold, only if it set the hold and every step passed.
Read the plan first:

```bash
archon update --dry-run
archon update
```

- `--ref <ref>` moves to another commit the checkout knows, such as
  `origin/main` after `git fetch origin main`. A detached checkout, or a branch
  with no upstream, needs it.
- On PostgreSQL, take a backup with your provider's tools or `pg_dump`, then
  run `archon update --database-backed-up`.
- A step that fails before the lift leaves the hold set and names what to do
  next. If the checkout did not move, fix the failure, lift the hold with
  `archon hold lift` and run `archon update` again. If it already moved, run
  what the report lists as left (the dependency install and the checks that did
  not pass) and lift the hold only once each passes. Restart a running
  `archon serve`, and any archon process you started yourself, afterward; the
  report names them. If you serve the console from source, rebuild it with
  `bun run build:web` first.

See [`update`](/reference/cli/#update) for every option and the `--json`
report. To update by hand, or to switch branches, use the steps below. First
check for local changes:

```bash
git status
```

Commit or stash your changes before updating. Then follow one of two branches:
`main` holds releases and is the recommended branch, and `dev` is the working
development branch.

The commands below use Bash syntax (`&&` and `\` line continuations). On native
Windows, run them in Git Bash in the same checkout.

### Follow releases

If `git branch --list main` prints nothing, your checkout has no local `main`
yet. Create it once from origin's `main`, with origin's `main` as its upstream
so a plain `git pull` on it also works:

```bash
git fetch origin main && \
  git branch main FETCH_HEAD && \
  git config branch.main.remote origin && \
  git config branch.main.merge refs/heads/main
```

Then update. Each step runs only if the one before it succeeded:

```bash
git fetch origin main && \
  git switch main && \
  git merge --ff-only FETCH_HEAD && \
  bun install --frozen-lockfile && \
  bun run cli version
```

This fetches `main` by name, so it works on a clone made with
`--single-branch` of `dev`, which never fetches `main` on its own.

### Follow development

Use this on a checkout whose `dev` branch tracks the repository's `dev`, as a
normal clone does. A clone made with `--single-branch` of `main` has no `dev`;
follow releases instead.

```bash
git switch dev && \
  git pull --ff-only && \
  bun install --frozen-lockfile && \
  bun run cli version
```

If you serve the console from source, rebuild it with `bun run build:web` before
restarting your server.

## Update notices

Compiled CLI installs check for updates in the background during `workflow run`
and `workflow resume`. When fresh release data is available, they print update
instructions to stderr at most once every 24 hours, even when the command fails.
`--quiet` and `--json` suppress this notice. An unavailable network or stale cache
does not delay the command.

The console shows a banner when a newer release is available. Dismissing it is
remembered in your browser for that release; a later release shows the banner again.
