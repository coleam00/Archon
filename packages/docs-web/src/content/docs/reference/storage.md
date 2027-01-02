---
title: Storage
description: Read this when you choose a database, when it is slow, broken or missing a table, or when the disk fills up.
category: reference
area: database
audience: [user, operator]
sidebar:
  order: 11
---

Archon keeps its records (runs, items, projects, credentials) in a store, and the files of runs in its home folder. The default store is a SQLite file, `~/.archon/archon.db`, which needs no setup.

## Choose a store

| Store | How | Choose it when |
|---|---|---|
| SQLite | nothing to set | One machine. This is right for most installs |
| PostgreSQL | `DATABASE_URL=postgresql://...` in `~/.archon/.env` | Several machines or containers, web login, or your own backups |
| Files | `store: files` in `~/.archon/config.yaml` | CLI only, with no database at all |

**A switch starts empty.** Nothing is imported. The old store stays where it is and comes back when you switch back.

`store: files` has no server, items, holds, stored credentials, or limits on runs and providers. It needs a local disk. `DATABASE_URL` together with `store: files` is refused.

## PostgreSQL

Archon creates and upgrades its tables when it starts. There is nothing to run by hand and no way down again, so take a dump before each update.

- **Use a direct connection.** Through a pooler in transaction mode most things work, but live updates arrive late: the console then learns of new runs only every 10 seconds.
- Keep `sslmode=require` when your provider's connection string has it.
- The role needs to create tables and triggers.
- For a local one in Docker, see [Docker](/deployment/docker/).

### Move PostgreSQL to another server

1. `archon hold set --install --reason "Moving PostgreSQL"`
2. Wait until `archon workflow runs --all --status running` and `--status pending` are both empty.
3. Stop `archon serve` and any `workflow wake --watch`, and run `archon workflow wake schedule remove`. Do this on every machine that uses the database.
4. Keep the time zone. As the role in `DATABASE_URL`, run `SHOW timezone;` on the old server and `ALTER ROLE <role> SET timezone = '<name>';` on the new one. Message, conversation and project times are read in that zone, so another one shifts those already stored.
5. Copy the database with `pg_dump` and `pg_restore`, and set the new `DATABASE_URL`.
6. `archon doctor`, start the server, and put the wake job back.
7. `archon hold withdraw --install`. The hold came along with the copy.

GitHub does not send again what it could not deliver meanwhile.

## Something is wrong

Start with `archon doctor`. Its **Database** line says whether the store answers and names each missing table.

- **A PostgreSQL table is missing,** for example after a partial restore. Archon does not recreate it, because that would hide the loss. Restore your backup. If you accept that the rows are gone, run `archon home recreate-tables`, which makes it again, empty.
- **A log line `db.sqlite_busy_waiting` repeats.** Another process holds the SQLite file. Writes wait and do not fail. Look for a stuck Archon process, or a database tool that has the file open.
- **A checkout refuses to open the database.** A copy of Archon's own source inside `~/.archon/workspaces/` would upgrade your live database to its version. Give it another home: `ARCHON_HOME=$(mktemp -d)`, and unset `DATABASE_URL`.
- **`store: files` reports a held lock.** The message names the process. Remove the lock only when that process is gone.
- **The database does not open.** Restore a [backup](/getting-started/backup-and-restore/).

## What a run leaves, and for how long

A run leaves a row in the store, and files under its project in `~/.archon/workspaces/`: its artifacts, its log and a copy of the workflow it ran. Its worktree is separate; see [worktrees](/guides/worktrees/).

14 days after a run ended, Archon removes its files and the streamed text of its agents from the store. Its row, results, questions and answers stay.

```yaml
# ~/.archon/config.yaml
retention:
  days: 30      # false keeps everything
```

- **Such a run cannot be resumed.** `archon workflow restart --run <id>` starts it again from its record.
- A run with an open question, or that another live run continues, keeps its files.
- Cleanup needs something awake: `archon serve` or the wake job. By hand: `archon workflow cleanup --retention --yes`.
- **With PostgreSQL the files stay on disk**, because other machines may use the same database. Only the streamed text goes. Delete old runs with the next command, or clear the files yourself.

## Free disk space

```bash
archon home status                             # what uses the space, per project
archon workflow cleanup --days 60              # lists old runs; add --yes to delete rows and files
archon isolation cleanup --merged              # removes at once: merged worktrees, and those of ended runs whose commits are pushed
```

Without `--yes`, `workflow cleanup` only lists. `workflow cleanup --orphans` lists files of runs the store does not know. Before you add `--yes` there, make sure `DATABASE_URL` is set as usual: with the wrong store open, every run looks like an orphan.

**A SQLite file does not shrink by itself.** Freed space is reused for new rows. To give it back to the disk, stop `archon serve`, remove the wake job (`archon workflow wake schedule remove`), and run:

```bash
archon home backup --to /backups/archon
archon home compact
```

`compact` needs as much free disk as the database is large, and refuses while anything uses the store. Then start both again. PostgreSQL reuses its space by itself.
