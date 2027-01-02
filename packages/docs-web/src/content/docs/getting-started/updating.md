---
title: Updating
description: Read this when you move an install, its plugins or a workflow pack to a newer version, or an update stopped halfway.
category: getting-started
audience: [user, operator]
sidebar:
  order: 10
---

**From 0.19 or older, follow [Upgrading to 0.20](/upgrading/0-20/): those versions have no `archon update`.**

`archon update` moves an install to a new version without breaking running work. On Docker you run it [twice, with the image change between](#docker). A pack is updated differently; that is [below](#update-a-pack-and-its-rules).

First read the [upgrade page](/upgrading/) of each release you cross, oldest first. It says what to change by hand. `archon update --dry-run` prints their addresses; your old binary cannot contain the pages.

## Update the install

```bash
archon update --dry-run     # the plan; nothing installed changes
archon update
```

It does this, in order:

1. It holds new starts. Running and paused runs go on.
2. It waits for live runs to end, up to 60 minutes (`--wait-minutes`). It cancels nothing.
3. It backs up a SQLite install to `~/.archon-backups`, or to `--backup-dir`.
4. It installs the new version, the matching providers and the plugins from `coleam00/Archon`. Update plugins from others yourself.
5. It checks the install on the new code.
6. It withdraws its hold, if every step passed and it set the hold itself.

From source, run `bun run build:web` next, or the console stays old. Then **restart `archon serve`** and any `workflow wake --watch` you started by hand. The report names them. The installed wake job restarts itself.

Until you restart it, the server keeps starting what it can. A start it cannot prepare stays pending, and `archon start inspect` says it waits for the installed version and what failed. If the workflow file itself is wrong, a restart does not help: fix the file. The restarted server or the wake job then prepares it. It may queue behind a busy resource. If the resource frees and the old server cannot load the start, it is pending again, with the same reason. `archon workflow attention --all` lists each start that waits for the installed version. Without a wake job, restart the server, or start it now with `archon trigger drain --host <host>`.

Runs that failed because they lost access need `archon workflow resume --run <run-id>`. Withdraw the hold first: under a hold a failed run is not resumed.

| Install | What differs |
|---|---|
| Quick installer | `--ref v0.21.1` picks a release. The old binary stays beside the new one as `archon.previous`. On Windows it waits up to 10 seconds for a file another program holds, then stops with the old binary in place. If the folder needs `sudo`, it stops before it holds anything and prints the installer command to run |
| Homebrew | `--ref` is refused. It stops if the formula is pinned |
| Source | Run it in the checkout. It moves the branch forward to its upstream; `--ref` picks another commit |
| PostgreSQL, any install | Take your own dump first, then run `archon update --database-backed-up`. On Docker, the first call needs the flag |

It never goes back to an older release. The database moves forward only, so the way back is the backup.

## An update stopped halfway

On Docker, [run the same command again](#docker). On the other installs, a failed step leaves the hold set, so nothing starts on a half-updated install. The report lists the commands that finish the update or go back.

1. Fix what the failed step names.
2. Run the listed commands. Do not withdraw the hold until each check passes.
3. `archon hold withdraw --install`

If the report is gone, `archon hold list` shows the hold, and `archon doctor` and `archon trigger check` show what is wrong.

## Docker

A container cannot replace its own image, so you run the same command before and after you do. For the published image, in the folder with your `docker-compose.yml`:

```bash
docker compose exec -u appuser app bun run cli update    # holds, waits, backs up
docker compose pull && docker compose up -d --wait       # the new image
docker compose exec -u appuser app bun run cli update    # checks it, lifts the hold
```

An image from the repository or a `Dockerfile.user` has [its own commands](/deployment/docker/#update) for the middle step.

- **The first call** does steps 1 to 3 above and prints what to run next. The backup goes to `/home/appuser/.archon-backups`. It refuses, before it holds anything, when the home or the backup folder is not on a volume. If the published image is already the latest release, it says so and holds nothing.
- **The second call** runs `doctor`, `trigger check` and `validate workflows --all` on the new image, then lifts the hold, if the update set it. If the image is still the old one, it says so and changes nothing. A plain restart keeps the old image.
- **What the second call leaves open:** it runs outside every project. A pack's settings, and a command, script or other file that only a project has, are not checked and do not keep the hold. `docker compose exec -u appuser app bun run cli validate workflows --all` lists them as `INFO`. Add `--cwd <project folder>` to check them in a project.
- **If either call stops,** a hold that is set stays. Fix what it names and run the same command again.
- **To give up,** run the `hold withdraw` command that the first call printed. Lifting the hold ends that update, also after you replaced the image: the next `archon update` is a first call again, and the checks of the old one do not run.

## By hand

When you run the installer or `brew upgrade` yourself, or your Docker image is too old to know the two calls:

1. `archon hold set --install --reason "update"`
2. Wait until `archon workflow runs --all --status running` and `--status pending` are both empty.
3. If `archon workflow wake schedule status` shows a wake job, note its interval and run `archon workflow wake schedule remove`.
4. Back up: `archon home backup --to <folder>`, or your PostgreSQL dump.
5. Stop the server and install the new version.
6. On a release binary: `archon provider add <each provider>` and `archon plugin update coleam00/Archon/plugins/forge-github`. Docker and source skip this.
7. Update your packs, as below.
8. Start the server. Put the wake job back: `archon workflow wake schedule install --interval <seconds>`.
9. `archon doctor` and `archon trigger check`. Doctor warns about the hold you set; keep it until these pass.
10. `archon hold withdraw --install`, then resume what failed.

## Update a pack and its rules

An installed pack does not move with the engine, and the rules it registered do not move with either. After you update the pack or the engine, once for each repository:

```bash
archon plugin update <owner>/<repo>
archon validate workflows --all
archon pack bindings <pack> --repo github.com/<owner>/<name> --run-as <user-id> <your other flags> --apply --dry-run
archon pack bindings <pack> --repo github.com/<owner>/<name> --run-as <user-id> <your other flags> --apply
archon trigger check
```

- **Pass the same flags as the first time.** A flag you leave out goes back to its default, and the files change with it. Leaving out `--config`, for example, puts new items on the install's config. Your `--labellers` and `--time-zone` choices stay, and so does a time you set with `archon trigger set`.
- A rule you removed stays off, and the output prints the command that brings it back. A rule the pack gained is added and marked `(new in the pack)`.
- `--run-as` is your id from `archon trigger whoami`.
- A file you edited is kept, and the output prints the command that drops your edit. `--force` takes over files you wrote by hand. Read the file first.
- New timers start only with `--schedule`. New rules with a time of day start without it.
- A pack that you use as a folder (`--workflow-source`) is not updated for you. Update the folder yourself, and compare `compatibility.archon` in its `archon-plugin.json` with `archon version`.

A paused run keeps the pack version it started with.
