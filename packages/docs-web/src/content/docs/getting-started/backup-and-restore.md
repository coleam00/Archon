---
title: Backup and restore
description: Read this when you want to protect an install, move it to another machine, recover it, or delete it.
category: getting-started
audience: [user, operator]
sidebar:
  order: 11
---

Everything an install owns is in its home, `~/.archon` unless `ARCHON_HOME` says otherwise. `archon home backup` copies its records, settings and secrets while it runs. Store a backup like a secret. **It does not hold uncommitted or unpushed work in worktrees, or the artifacts of runs.** Push that work first.

## Back up

```bash
archon home backup --to /backups/archon              # an absolute folder outside the home
archon home backups --from /backups/archon           # what is there, and whether it is complete
archon home backup-schedule install --to /backups/archon --keep 7    # daily, keeps the newest 7
archon home backup-schedule status                   # last run, why it failed, and a start the scheduler refused
```

| Copied | Left out |
|---|---|
| The SQLite database | Clones, worktrees, logs, artifacts |
| `config.yaml`, `.env`, `credential-key` | Installed plugins, packs and providers |
| Rules (`triggers/`, `events/`, `bindings/`) | Downloaded builds and caches |
| Your own `workflows/`, `commands/`, `scripts/` | The wake job and other timers |
| The GitHub App key, wherever it is | |

- **PostgreSQL:** `home backup` refuses. Use `pg_dump`, note the [time zone](/reference/storage/#move-postgresql-to-another-server) a new server must keep, and copy these yourself: `config.yaml`, `.env`, `credential-key`, `triggers/`, `events/`, `bindings/`, `workflows/`, `commands/`, `scripts/`, `trigger-host.json`, `web-push-vapid.json`, `store-id` and the GitHub App key.
- **`store: files`:** it refuses too. Stop every Archon process and copy the home.
- The schedule removes only backups it took of this home. Its job reads only `~/.archon/.env`, so it misses a GitHub App key exported in a shell.
- `home backup` names what it did not copy, such as a file Archon does not know.

## Restore

Nothing may use it. Do not set an install hold for this: a restore refuses under one.

1. Stop `archon serve`, and any `workflow wake --watch`.
2. `archon workflow wake schedule remove`
3. Wait for two wake passes, about 10 seconds with the default interval. Restore names the time if it is too early.
4. Restore:

```bash
archon home restore --backup /backups/archon/archon-backup-<time>
```

It refuses, and changes nothing, while a process, a live run or an install hold is in the way. A run whose process is gone still counts as live: end it with `archon workflow abandon --run <id>`, which also deletes uncommitted files in that run's worktree.

What it replaces is moved to `restores/<time>/replaced/` in the home, not deleted. A GitHub App key is put back only where no file exists. To undo a restore, stop Archon, move the same names out of the home, move the replaced ones in, then `archon hold withdraw --install`.

Then bring back what a backup does not hold:

1. End each run that the restore lists as live: `archon workflow abandon --run <id>`. Its process is gone.
2. Add providers and plugins again: `archon provider add ...`, `archon plugin add ...`.
3. `archon workflow wake schedule install`, with your old `--interval`.
4. If the backup carried a hold, which one taken by `archon update` does: `archon hold withdraw --install`.
5. `archon doctor` and `archon trigger check`.

A database that does not open blocks a restore. With no Archon process running, move `archon.db`, `archon.db-wal` and `archon.db-shm` aside and restore again.

## Move to another machine

Wait until no run is live, then stop the old install as steps 1 and 2 above say: two would start the same work. Back up, install Archon on the new machine, copy the backup over and restore it. A project you added by URL had its clone in the old home; run `archon project add --url <the same url>` to clone it again. If the home's path differs, clone it yourself and run `archon project move --project <name> --path <clone>`. Move your own checkouts the same way if their paths differ, and keep folder names. Log in to your agents again.

## Delete a home

The workflow files of runs are read-only, so a plain `rm -rf` fails with `Permission denied`. Stop the server and every waker, remove the timers with `archon workflow wake schedule remove` and `archon home backup-schedule remove`, then:

```bash
chmod -R u+w ~/.archon && rm -rf ~/.archon
```

