---
title: The Archon home
description: Read this when you need to know what a file in ~/.archon is, or whether you may edit or delete it.
category: reference
area: config
audience: [user, operator]
sidebar:
  order: 12
---

Everything an install owns is in one folder: `~/.archon`, `/.archon` in Docker, or what `ARCHON_HOME` names. Edit only what is yours: `config.yaml`, `.env`, and your files in `workflows/`, `commands/` and `scripts/`. Change rules and event sources with `archon trigger` and `archon event`. Stop the server and the wake job before you move or delete anything else, and [delete a whole home](/getting-started/backup-and-restore/) as that page says.

## In a backup

- `config.yaml`: the install's settings
- `.env`: the install's environment variables, secrets included
- `credential-key`: the key that decrypts stored credentials
- `bindings`: the rule files of a pack, as `archon pack bindings` wrote them
- `triggers`: the rules in force, one file each
- `events`: event sources and the rules they start
- `workflows`: your workflows for every project
- `commands`: your command files for every project
- `scripts`: your scripts for every project
- `web-push-vapid.json`: the keys for browser alerts
- `store-id`: this home's own id, which its runs record; keep it when you move the home, and never copy it to a second machine
- `trigger-host.json`: the host whose starts this install runs
- `archon.db`: the SQLite database: runs, items, projects, credentials

## Not in a backup

- `archon.db-wal`: recent SQLite writes; the copy of `archon.db` includes them
- `archon.db-shm`: SQLite shared memory, part of the database
- `store`: runs and state when `store: files` is set
- `workspaces`: each project's clone, worktrees, and the artifacts, log and source of its runs
- `worktrees`: worktrees that belong to no project folder
- `logs`: process logs
- `temp`: scratch files
- `staged-source`: workflow files of runs being prepared
- `cache`: answers kept from the forge, and the pages that `archon docs` wrote; safe to delete
- `server`: downloaded server builds
- `web-dist`: downloaded console builds
- `bin`: helpers Archon puts on the `PATH` of runs, and `archon.exe` on Windows
- `vendor`: agent binaries you placed there, such as `vendor/codex/codex`
- `plugins`: installed providers, plugins and packs
- `artifacts`: files sent with a console or Slack message, until the reply ends; a run started from it keeps its own copies
- `server.json`: where the running server listens
- `server-records`: one record per running server
- `event-watchers`: which process watches for events, and its last pass
- `leftover-processes.json`: the processes that ended runs left running, as Archon last found them
- `schedules`: timer definitions on Windows
- `install.json`: the path and version of the installed `archon`
- `telemetry-id`: the random id of anonymous telemetry
- `tier-notice.json`: which notices an earlier version showed
- `update-check.json`: the last look for a newer release
- `prepared-update.json`: on Docker, the update whose first `archon update` ran and whose second did not yet
- `restores`: what `archon home restore` replaced; delete it when you no longer need it

## Under `workspaces/`

Each project has a folder, such as `workspaces/acme/widgets/`:

- `source/`: Archon's clone, or a link to your checkout
- `worktrees/`: one folder per run branch
- `artifacts/runs/<run-id>/`: what a run wrote to `$ARTIFACTS_DIR`
- `logs/<run-id>.jsonl`: the log of a run
- `workflow-source/`: the workflow files of runs, read-only

`archon project remove` removes the clone or the link, and the worktrees. It keeps the folder with the logs, artifacts and state, and names it. A project added again under the same name uses that folder.

Do not delete these by hand. `archon workflow cleanup` and `archon isolation cleanup` know what is still in use. See [storage](/reference/storage/).
