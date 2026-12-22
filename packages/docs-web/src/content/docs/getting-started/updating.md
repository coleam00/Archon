---
title: Updating Archon
description: Update an existing Archon installation.
category: getting-started
audience: [user, operator]
sidebar:
  order: 1
---

Use the same method you used to [install Archon](/getting-started/installation/).
Read the [release notes](https://github.com/coleam00/Archon/releases) before updating,
and the release's page under Upgrading, such as [Upgrading to 0.19](/upgrading/0-19/),
which lists the actions that release needs.
Let active workflows finish ([update without breaking running work](#update-without-breaking-running-work))
and stop any running Archon server before replacing its executable or source checkout. Restart the server afterward so the console
and new runs use the updated version.

A release binary checks that each installed provider matches its own version.
`archon update` reinstalls them on a quick-installer or Homebrew install. After
a run of the installer by hand, or a `brew upgrade` you ran yourself, reinstall
the providers you use (the installer asks; Homebrew does not):

```bash
archon provider add claude codex   # the providers you use
```

Until you do, a run that needs one fails before it starts and prints this
command. `archon doctor` lists each provider's installed version. Docker and
source installs run providers from source and skip this step.

A release binary also runs the GitHub forge plugin you installed, at the version
you installed. `archon update` updates it on a quick-installer or Homebrew
install; otherwise update it with
`archon plugin update coleam00/Archon/plugins/forge-github`.
Docker and source installs run the GitHub forge plugin from source too, so it
always matches the checkout.

A workflow pack and the bindings written from it do not update with the engine.
See [update a pack and its bindings](#update-a-pack-and-its-bindings).

## Update without breaking running work

A run that an older Archon started can lose access it needs once the new
version is running. For example, a GitHub App token request is bound to the
run that makes it, and a run started before that binding existed gets no
token until it is resumed ([who the credential source answers](/adapters/github-app-setup/#who-the-credential-source-answers)).
Resuming a run gives it a fresh credential. So let the install go quiet before
you update, and resume what waited afterward.

On a source, quick-installer or Homebrew install, `archon update`
([from source](#from-source), [quick installer](#quick-installer),
[Homebrew](#homebrew)) holds, waits, backs up, updates, checks and withdraws for
you; you restart the server, and resume what failed (step 10). Its wake watcher
restarts on the new code by itself. On a Docker install, or on 0.19 or older,
which has no `archon update`, follow these steps by hand. 0.19 also has no
`archon home backup`; [Upgrading to 0.20](/upgrading/0-20/#update-steps) says
what to run in its place.

1. Hold new work. Nothing new starts; running and paused runs carry on.

   ```bash
   archon hold set --install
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
   Note its interval first: `status` prints "restarted within Ns", and
   `status --json` reports it as `intervalSeconds`.

   ```bash
   archon workflow wake schedule status   # installed: true means you have one
   archon workflow wake schedule remove
   ```

4. Back up the install. There is no migration ledger, so the backup is the
   way back. For SQLite ([what a backup holds](#back-up-the-install)):

   ```bash
   archon home backup --to ~/archon-backups
   ```

   For PostgreSQL, take a backup with your provider's tools or `pg_dump`; see
   [schema initialization and upgrades](/reference/database/#schema-initialization-and-upgrades).

5. Stop the server and update with your method below. Do not start the server
   yet.

6. Update each workflow pack you use and re-apply its bindings, as
   [update a pack and its bindings](#update-a-pack-and-its-bindings) describes.
   The server reads the GitHub source plugin's config only when it starts, so
   do this before starting it.

7. Start the server. If you removed a wake watcher, install it again with the
   interval you noted in step 3, and check that its status shows a successful
   pass:

   ```bash
   archon workflow wake schedule install --interval <seconds>
   archon workflow wake schedule status
   ```

   Without `--interval` the job gets the default (5 seconds, 60 on Windows).

8. Check the install. `archon doctor` names each check that failed. A failure
   for a provider nothing on this install uses does not mean the update went
   wrong. `archon trigger check` reports any binding the new version reads
   differently, including the files a pack apply just wrote.

   ```bash
   archon doctor
   archon trigger check
   ```

9. Withdraw the hold. Every start that waited under it begins now.

   ```bash
   archon hold withdraw --install
   ```

10. Resume what stopped. Paused runs continue when they are answered or when
    their wait ends, as usual. A run that failed because it lost access needs
    `archon workflow resume --run <run-id>`. Withdraw the hold first: under the hold, a
    failed run's resume is refused (`held`).

    ```bash
    archon workflow runs --all --status failed
    archon workflow resume --run <run-id>
    ```

See [`hold`](/reference/cli/#hold) for what the hold keeps and what it lets
through.

## Back up the install

Everything an install holds lives in its home (`~/.archon` unless `ARCHON_HOME`
says otherwise). A backup copies what you cannot rebuild into a directory you
name, while the install keeps running:

```bash
archon home backup --to ~/archon-backups
archon home backups --from ~/archon-backups   # list what is there
```

Each backup is a new directory, `archon-backup-<time>/`, readable without any
tool:

- `archon.db`: a consistent copy of the SQLite database, taken while runs go on
  writing, and checked with `PRAGMA quick_check`. A copy that fails or does not
  check is reported as a failure and leaves nothing behind.
- `files/`: the files you own: `config.yaml`, `.env`, `credential-key`,
  `bindings/`, `triggers/`, home-scoped `workflows/`, `commands/` and
  `scripts/`, the web push keys, `store-id`, and the GitHub App private key the
  install uses: an inline `GITHUB_APP_PRIVATE_KEY`, even one set only in the
  environment, wins over `GITHUB_APP_PRIVATE_KEY_PATH` as it does at runtime,
  and either is stored under `files/external/` unless the key file lives in
  the home. The event-sources file `ARCHON_WEBHOOK_SOURCES` names is held the
  same way, in the home or outside it, and so is the sources file an installed
  wake watcher loads (its `--sources`), taken from the record the watcher
  keeps. A watcher's file the backup cannot copy is named by path in the
  result's `notHeld`, so the backup never reports plain success without it.
  A backup holds no links: a link to a
  file is copied as the file, so the backup holds it independently, and a link
  to a directory inside a copied entry is left out.
  Secret files keep owner-only permissions, and the backup directory is
  readable by you alone.
- `manifest.json`: when the backup was taken, by which install and version
  (and by which schedule, for a scheduled backup),
  each file it wrote by path and size, what was left out and why, and any entry of the
  home the backup does not know (`unclassified`). It never holds a file's
  contents.

A backup leaves out what Archon rebuilds or what changes by the second:
`workspaces/` (clones, worktrees and run artifacts), logs, installed plugins and
pack copies, downloaded builds, and caches. An entry of the home it does not
know, such as a copy you made by hand, is not copied but is named in the
result and the manifest, so nothing is skipped silently.

- `--to` takes an absolute path outside the home, so deleting the home does not
  delete the backup. A path inside the home is refused unless you pass
  `--inside-home`, and a path inside an entry the backup copies, such as
  `bindings/`, is refused either way.
- Only SQLite can be copied this way. On PostgreSQL the backup is refused,
  because Archon does not own that server's dumps: take one with `pg_dump` or
  your provider. The file store (`store: files`) is refused too, because it
  cannot be copied consistently while runs write to it.
- `archon home backups` reads each backup's manifest and lists its time,
  install, version and files, each reported present or missing. A directory
  that looks like a backup but whose manifest does not read, such as an
  unfinished `.partial` one, is named under `unreadable`.

`archon update` takes its pre-upgrade backup the same way, into
`<home>-backups` beside the home (`~/.archon-backups`) unless `--backup-dir`
says otherwise.

### Schedule backups

A backup someone has to remember is usually old when it is needed. Install a
schedule that takes one on an interval and keeps only the newest:

```bash
archon home backup-schedule install --to ~/archon-backups --keep 7   # daily, keeps 7
archon home backup-schedule status                                    # its last result
archon home backup-schedule remove
```

The operating system's scheduler (launchd, systemd or Task Scheduler) runs it,
with no server needed. Each run takes a backup through the same code as
`archon home backup`, with the same checks and refusals, and installing on
PostgreSQL or the file store is refused for the same reasons. The job's
environment holds only `ARCHON_HOME/.env`, not your shell's: set the GitHub
App private key and `ARCHON_WEBHOOK_SOURCES` there, or the scheduled backups
do not hold those files. `install` refuses when its own environment sets them
differently from `ARCHON_HOME/.env`. Only after the new backup checked
does the run remove backups, and only the oldest ones this schedule took of
this home beyond `--keep`, counting the new one. It never removes a backup you
or `archon update` took, one another home or schedule took, or anything it
cannot read; a failed backup removes nothing. `status` says when it last ran
and what it wrote and removed, or why it failed. To change the destination,
count or interval, remove it and install again.
[`home backup-schedule`](/reference/cli/#home-backup-schedule) has the details.

## Restore the install

`archon home restore` puts a backup back: the database, readable by you alone
(owner-only, `0600`), and the files you own, each with the permissions it had,
and secret files readable by you alone. Pick the backup from the list, then
restore it:

```bash
archon home backups --from ~/archon-backups
archon home restore --backup ~/archon-backups/archon-backup-<time>
```

Restore replaces the store, so nothing may be using it. Stop `archon serve`
and remove the wake job (`archon workflow wake schedule remove`) first, then
wait until two wake passes have gone by: a stopped server or `--watch` waker
on this host counts as gone two wake passes after its last one, and the
refusal names that time. Restore refuses, and changes nothing in the home,
while:

- a server runs for the home;
- a waker may still open the store: the installed wake job, a one-shot
  `archon workflow wake --once` that has run (delete its record, which the
  refusal names, once no cron or person runs it), or a `--watch` or server
  that may still pass. For one on this host, the refusal names the time from
  which a stopped one counts as gone. A record from another host, or from an
  older Archon that did not record its host, never expires: once no such
  waker runs for the home, delete the record the refusal names;
- the install hold is set: an `archon update`, another restore or you hold
  the install, and restore cannot tell whether that process still runs. If
  none does, run `archon hold withdraw --install`;
- the store records any run as live or waiting on a hold. Wait for it to end;
  if its process is gone, settle it with `archon workflow abandon --run <id>`.
  Restore never marks a run;
- any process has the database open that no record above names, such as a
  server whose discovery record did not write or a command still running.
  Stop it and run restore again. A run the database records as live is named
  as such even while its process has the database open;
- the backup is missing, its manifest does not read, a file its manifest
  lists is missing or not the size the manifest records, or its database copy
  does not check with `quick_check`;
- the home's database does not open, so restore cannot read its runs. Once
  you are sure no Archon process uses the home, move `archon.db`,
  `archon.db-wal` and `archon.db-shm` aside yourself and run restore again.

Only SQLite restores this way. On PostgreSQL restore with `pg_restore` or
your provider; the file store is refused too. Over the HTTP API
(`POST /api/backup/restore`) restore always refuses, naming the server that
answers it, since that server holds the store open: run it from the CLI with
the server stopped.

Restore never throws away what it replaces. It stages the backup inside the
home, sets the install hold, checks once more that nothing started, and then
moves the home's database and every entry a backup copies into
`restores/<time>/replaced/` before moving the backup's copies into place. An
entry the backup does not hold, such as a `workflows/` directory added after
it was taken, is moved aside too, so the home's files are the backup's. To go
back, move the entries from `replaced/` into the home. The replaced database
still records the install hold restore set: run `archon hold withdraw --install` if you put
it back. Delete `restores/` once you no longer need it. If restore stops in the
middle of the swap, run it again: what was already replaced is in the first
`replaced/` directory.

After a restore:

- A run the restored store records as live is not running: the process that
  ran it is gone. Restore lists these runs; settle each with
  `archon workflow abandon --run <id>`.
- A backup `archon update` took records the install hold the update set.
  Restore reports it and leaves it set; run `archon hold withdraw --install` when you are
  ready for runs to start.
- A file the backup holds from outside the home, such as a GitHub App key
  file, goes back to its original path only when nothing is there. An inline
  `GITHUB_APP_PRIVATE_KEY` comes back with `.env` when `.env` set it.
- Restoring into a different home (the result's `fromHome` says where the
  backup came from) leaves the paths the store records, such as run
  worktrees, pointing at the old home.

A backup leaves out what Archon rebuilds. After a restore it comes back this
way:

- **Installed plugins and workflow packs** (`plugins/`): add each again with
  `archon plugin add <owner/repo[/path]>`.
- **Triggers** (`triggers/`) are in the backup. If a pack's bindings changed
  since the backup was taken, run `archon pack bindings --apply` again.
- **Worktrees, clones, workspaces and logs**: runs recreate them when they
  need them.
- **The wake job**: install it again with `archon workflow wake schedule install`, adding
  `--interval <seconds>` when the old job had another interval than the default.

Then check the install with `archon doctor` and `archon trigger check`.

## Update a pack and its bindings

A workflow pack declares its bindings in its `.pack/pack.yaml`, and
[`archon pack bindings`](/reference/cli/#pack-bindings) writes them as files for
one repository. An engine update does not rewrite those files, and a pack update
does not either. Re-apply the bindings of each pack you use after every update
of the engine or the pack, for each repository you applied them to. Do it under
the hold, after the engine is updated and before the server starts (step 6
above).

1. Get the pack at a version that supports the new engine. How depends on where
   the pack comes from:

   - **The bundled SDLC pack** ships inside Archon, so updating Archon updated
     it. A copy of it in a project's `.archon/workflows/` does not change; update
     that copy yourself.
   - **An installed pack** (`archon plugin add`) declares the Archon versions it
     supports as the `compatibility.archon` range in its `archon-plugin.json`.
     `archon plugin list` shows each installed pack's range. Update it with the
     new Archon in place: `plugin update` checks the range against the running
     Archon and installs nothing when it is outside it.

     ```bash
     archon plugin list
     archon plugin update <owner>/<repo>[/<path>]          # default branch head
     archon plugin update <owner>/<repo>[/<path>]@<tag>    # a tag
     ```

   - **A pack folder** that bindings read through `--workflow-source`, such as a
     clone of the pack's repository, is read as it is: nothing checks its range.
     Bring the folder to the version you want, then compare the
     `compatibility.archon` range in its `archon-plugin.json` with
     `archon version` yourself.

   A run freezes the pack it started with, so a paused run keeps its old copy.

2. Validate the pack with the new engine. For a pack folder, name the folder;
   for an installed or bundled pack, validate from the checkout the bindings
   launch in. Exit code 1 means errors: fix them before applying.

   ```bash
   archon validate workflows --workflow-source <pack folder> --cwd <checkout>
   archon validate workflows --cwd <checkout>
   ```

3. Re-apply the bindings with the same flags as the first apply: `--repo`, and
   `--host`, `--run-as`, `--cwd`, `--out`, `--config`, `--workflow-source` and
   `--labellers` when you passed them. A flag you leave out takes its default,
   and the apply then rewrites every file that held another value: leaving out
   `--config` puts new items' starts on the install's config, and leaving out
   `--labellers` lets anyone start the label bindings. The command prints each
   value it chose by default. Preview the apply first; the preview needs
   `--run-as` even when the apply does not (`archon trigger whoami` prints
   yours):

   ```bash
   archon pack bindings <pack> --repo <host>/<owner>/<name> [<the same flags>] --apply --dry-run
   archon pack bindings <pack> --repo <host>/<owner>/<name> [<the same flags>] --apply
   ```

   `<pack>` is the pack's folder name (`sdlc`), or `<owner>.<name>` for an
   installed pack; the output names the copy it read. A file belongs to the
   apply when its `pack` field names the same pack and repository. The apply:

   - adds the files of bindings the pack added;
   - replaces its own files whose content changed;
   - removes its own files of bindings the pack dropped, unschedules their
     timers and reschedules a timer whose interval changed;
   - names each dropped event binding and where it sits in the GitHub source
     plugin's config, which you delete yourself;
   - refuses, and writes nothing, when a file at a path the pack writes
     belongs to another pack or repository, or has no `pack` field.

   A file with no `pack` field counts as written by hand, and `--force` makes
   the apply take it over and lose your edit. So `--force` is not the answer to
   a refusal: read the file first, and use it only when you want the pack's
   file in its place. A pack's own files written by an engine older than this
   release have no `pack` field either; this release's apply rewrites them
   without `--force` when their binding matches the pack's, so a refusal of a
   "no pack provenance" file you never edited means the engine is older than
   this release: update it first. The `--dry-run` preview lists each such file
   the apply will rewrite, and each one it refuses with the fields whose values
   differ from the pack's. New timers are not scheduled unless you add
   `--schedule`; the apply prints the command for each. See
   [apply a pack's bindings](/reference/cli/#apply-a-packs-bindings) for every
   rule.

4. Bring the event bindings in step. Archon never writes the GitHub source
   plugin's config, the file `ARCHON_WEBHOOK_SOURCES` names. The apply lists
   each event binding's file under `Event bindings`; each holds a `binding`
   object, which is what goes in the `bindings` array of the plugin's `config`.
   Whenever the apply adds or replaces an event binding's file in `--out`, copy
   that file's `binding` object into the config, in place of the entry with the
   same `bindingId`. Copy `binding`, not the whole file: the plugin refuses keys
   it does not know. Delete each entry the apply names as dropped. A source
   that receives webhooks needs `observe` in its entry for the bindings
   [a read serves](/guides/workflow-triggers/#what-a-delivery-starts), or the
   server does not start. The server
   reads the config only when it starts, so a change reaches it at the next
   start (step 7 above). A wake watcher that a `wake schedule` job runs starts
   again on its own when the file changes.

5. Check the bindings. `archon trigger check` checks every file in the triggers
   directory and every installed timer against the workflow it starts, and
   names the fix for each problem. It exits 1 when one fails.

   ```bash
   archon trigger check
   ```

To update a pack without updating the engine, follow the same steps under the
hold. When an event binding changed, restart the server afterward so it reads
the config again.

## Homebrew

Run `archon update`. It does what a quick-installer update does: holds new
starts, waits for live runs to end, backs up a SQLite install
([what it holds](#back-up-the-install)), reinstalls the
providers you had installed and updates the GitHub forge and other
`coleam00/Archon` plugins to the new release, checks the install on the new
code, waits for the wake job to pass again on it, and withdraws the hold, only if
it set the hold and every step passed. Homebrew keeps owning the files: in
place of replacing the binary, `archon update` runs
`brew upgrade coleam00/archon/archon` with
`HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1`, so it upgrades only archon.

```bash
archon update --dry-run
archon update
archon version
```

- Before it holds anything, it runs `brew update`, so it sees the newest
  published release; a dry run does too, so its plan is the one a run makes.
  A new formula revision of the release you run counts as an update.
- It uses the `brew` in the Homebrew prefix archon is installed under, and runs
  every check and plugin command through `<prefix>/bin/archon`, the link the
  upgrade moves to the new version.
- It refuses, with nothing changed, when that prefix has no `brew`, when the
  formula is pinned (`brew unpin coleam00/archon/archon` first), when Homebrew
  does not link the running archon, or when the wake job runs the versioned
  file the upgrade removes, as a job an earlier version installed does (remove
  it and install it again from `archon`).
- `--ref` is refused: Homebrew installs only its formula's version.
- When `brew upgrade` fails, the hold the update set stays set, and the report
  carries brew's output and the commands to run once you fixed it. If brew had
  already moved archon to the new version, those commands finish the update
  (`brew upgrade` again, the plugins, the checks) before you withdraw the hold. Run
  again while the hold is set, `archon update` says it is already at the new
  version but held, and prints the same commands instead of reporting success.
- It does not go back to an older release: Homebrew removes the old version
  when it upgrades.

0.19 and older have no `archon update`. Cross to 0.20 once by hand: follow
[update without breaking running work](#update-without-breaking-running-work),
and in step 5 run:

```bash
brew update
brew upgrade coleam00/archon/archon
archon provider add claude codex   # the providers you use
archon plugin update coleam00/Archon/plugins/forge-github   # if you installed it
archon version
```

From then on, `archon update` does this for you.

## Quick installer

Run `archon update`. It does what a source install's update does: holds new
starts, waits for live runs to end, backs up a SQLite install
([what it holds](#back-up-the-install)), checks the
install on the new code, waits for the wake job to pass again on it, and withdraws
the hold, only if it set the hold and every step passed. In place of the git
fast-forward it:

- reads the latest release, or the one `--ref` names;
- downloads the archon asset for this machine, checks it against the release's
  `checksums.txt` as the installer does, and runs its `version`, all before it
  holds anything: a failure here changes nothing;
- replaces the executable, keeping the old one beside it as `archon.previous`
  (`archon.previous.exe` on Windows);
- reinstalls the providers you had installed and updates the GitHub forge and
  other `coleam00/Archon` plugins to the new release, on the new binary.

Read the plan first:

```bash
archon update --dry-run
archon update
archon update --ref v0.20.0   # a named release instead of the latest
archon version
```

- This works from the first release that ships it: the binary you run does the
  update. To reach that release, run the installer one last time (below).
- The update writes the new binary into the folder the old one is in, and it
  never elevates. If that folder needs `sudo`, such as `/usr/local/bin`, it
  refuses before holding anything and prints the installer command at the
  target release for that folder, with your providers; the installer asks for
  `sudo` itself.
- It does not go back to an older release. When an update stops after the swap,
  its report prints one block that goes back to the old binary and the plugins
  at its version, and stops at the first command that fails.
- The swap gives the old binary a second name, `archon.previous`, then moves the
  new one into place with one rename. If the update is interrupted, `archon`
  is still the old binary or the new one, never missing. The folder must allow
  hard links, as local disks do.
- On PostgreSQL, take a backup with your provider's tools or `pg_dump`, then
  run `archon update --database-backed-up`.
- A wake job installed by an earlier version is upgraded by the update on the
  new code, so its own watch records its passes, and the hold withdraws only once
  that watch passes on the new code. If the update stops,
  `archon workflow wake schedule status` says whether it has.

See [`update`](/reference/cli/#update) for every step and the `--json` report.

To update with the installer instead, follow the steps of
[update without breaking running work](#update-without-breaking-running-work)
by hand, and in step 5 re-run the installer:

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
install, fast-forwards the checkout to the upstream of its branch, installs
dependencies, runs `archon doctor`, `archon trigger check` and
`archon validate workflows` on the new code, waits for the wake job to pass
again on it, and withdraws the hold, only if it set the hold and every step passed.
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
- A wake job installed by an earlier version is upgraded by the update on the
  new code, so its own watch records its passes, and the hold withdraws only once
  that watch passes on the new code. If the update stops,
  `archon workflow wake schedule status` says whether it has.
- A step that fails before the withdrawal leaves the hold set and names what to do
  next. If the checkout did not move, fix the failure, withdraw the hold with
  `archon hold withdraw --install` and run `archon update` again. If it already moved, run
  what the report lists as left (the dependency install and the checks that did
  not pass) and withdraw the hold only once each passes. Restart a running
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
