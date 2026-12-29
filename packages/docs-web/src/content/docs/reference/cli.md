---
title: CLI Reference
description: Every Archon command, what it does beyond its --help text, and the output and exit codes scripts can rely on.
category: reference
area: cli
audience: [user]
status: current
sidebar:
  order: 3
---

`archon --help` lists every command and flag, and `archon <command> --help` shows one command's slice, with the exit codes it uses above 0 and 1 and what each means. For a command that runs an [operator operation](/reference/security/#who-can-use-each-operator-operation), it also shows who may use it, what it deletes, every refusal code with its meaning, and the fields of its result; where a command has several modes, each section names its mode. This page covers what the help text cannot: behavior, output shapes and the rules that decide where a command runs.

## Before you start

Install Archon and add a provider; see the [Quickstart](/getting-started/quick-start/). From a source checkout, run `bun run cli` in the repository, or `bun link` inside `packages/cli` to put `archon` on your PATH; see [Installation](/getting-started/installation/#from-source).

The `workflow` subcommands, except `attention`, `answer`, `withdraw`, `cancel`, `resume`, `notice`, `test`, `types`, `wake`, `signal`, the run reads `get`, `logs`, `artifacts` and `wait <run-id>`, the `--item-of` form of `runs`, and `runs` and `status` with `--all`, plus `validate` and `setup --scope project`, run inside a git repository; a subdirectory resolves to the repository root. A non-git directory also works when it is a registered [folder project](/guides/multi-repo-projects/) (`archon project add --path <dir> --folder`). `workflow run` and `workflow try` name their project with `--project` and do not read the directory's project. The run reads take a full run id from any directory; a short id prefix resolves only in the directory's registered project or the one `--chat-project-id` selects. `wait --item` still needs a project. Every other command works from any directory. See [Working directory](#working-directory) for how the project is resolved.

## Setup and maintenance

### `setup`

Interactive wizard for credentials and configuration.

```bash
archon setup                      # writes ~/.archon/.env (home scope, the default; applies to every project)
archon setup --scope project      # writes <repo-root>/.archon/.env, overriding home scope; needs a git repository
archon setup --providers codex    # install maintained providers (claude, codex, pi) and skip that question
archon setup --force              # replace the target file instead of merging (a backup is still written)
archon setup --spawn              # open the wizard in a new terminal window
```

Project scope overrides home scope except for CLI `GH_CONFIG_DIR` and inherited workflow identity, and it cannot set the GitHub App keys at all; see [forge configuration](/reference/forge/#plugin-configuration).

`--providers` takes precedence over `ARCHON_PROVIDERS`; both accept comma-separated IDs and skip the provider selection question. An explicit empty value selects none. Without either, setup asks which maintained providers to install, installs that selection in release binaries, and renders their diagnostics before collecting native authentication and configuration. Those diagnostics check each provider against the models `archon doctor` would in the target repository, from its existing configuration. Source checkouts run maintained providers from source. Selecting none installs nothing and prints `archon provider add <claude|codex|pi>`; setup never silently selects a provider.

Setup asks which assistant should be the default when there is more than one candidate, counting the default already saved for the install and the providers you selected. The saved default is marked and preselected, so replacing one provider's credential does not change it unless you pick another. The saved default is `defaultAssistant` in `~/.archon/config.yaml`, or `DEFAULT_AI_ASSISTANT` when that is not set. With no saved default, a single selected provider becomes the default without a question. If `~/.archon/config.yaml` does not load, setup prints the error and stops before the credential questions, changing neither it nor the env file.

Setup never writes to `<cwd>/.env`; that file belongs to the project. It writes one Archon-owned file chosen by `--scope`, and writes a timestamped backup such as `~/.archon/.env.archon-backup-2026-04-20T09-28-11-000Z` before every rewrite.

On an existing file, setup offers **Add providers or platforms**, which skips the platforms already configured, and **Update config**, which asks about every platform you select. Both merge into the file the same way:

- **An answer that differs from the saved value.** Before writing, setup lists these answers in one question, by name and never by value, with the keys each one replaces or removes. All are selected, so Enter applies what you typed; an answer you deselect keeps its saved value. A new Claude credential replaces the other kind, and a new GitHub App ID removes the old App's slug, client ID and installation ID.
- **A question left empty or declined.** The saved value stays. To clear a saved list of allowed users or a saved @mention, delete its line from the file.
- **Everything else in the file**, such as keys you added and platforms you did not enter again, stays.
- **The default assistant.** It stays unless you pick another in the default question. The answer is written to the env file and to `~/.archon/config.yaml` without a second question.

With `--force`, setup does not merge: it replaces the whole file with this run's answers, so settings it never asks about, such as `DATABASE_URL` or `TOKEN_ENCRYPTION_KEY`, are gone from it and remain only in the backup.

For GitHub, choose a personal access token (the solo default) or a [GitHub App](/adapters/github-app-setup/) (recommended for teams). App mode is offered only at home scope, since the App is the install's identity; `--scope project` collects a token. If the project's `.archon/.env` sets a key Archon refuses there, such as a [GitHub App key](/reference/configuration/#env-file-locations), setup stops before asking anything and names the file and key. App mode collects the App ID, private-key path or inline PEM, webhook secret, and optional slug. When switching modes, setup asks for confirmation before replacing GitHub authentication keys, removes the other mode’s keys, and writes the webhook secret you enter when switching to App mode. In token mode setup generates the webhook secret, and keeps a saved one because your repository webhooks already use it. The @mention question names the mention the bot answers to now. With `--force`, Add mode asks for credentials again for every existing platform as well as any additions. An incomplete App ID/key pair is replaced together after confirmation; Add also collects missing webhook settings and resolves dual-mode settings through the same confirmation. If the other scope supplies conflicting GitHub credentials, setup stops and names that file so you can remove the conflict explicitly. Secrets are saved to the selected env file and are not displayed.

When the default assistant is a provider you selected in this run, the wizard offers an optional default chat model for it: the provider's built-in tier models (for Claude, `sonnet`, `opus` and `haiku`) plus free text. Press Enter to keep the saved model, or the SDK default when none is saved. A default you kept without selecting its provider keeps its saved model. The default is written to `~/.archon/config.yaml` as `defaultAssistant`, plus `assistants.<provider>.model` when you chose a model, the same write as [`archon ai default <provider> [<model>]`](#ai). Pi skips the model prompt because its backend and model are chosen earlier in the wizard.

### `doctor`

Verify your Archon setup. Runs a checklist of common failure points: installed provider versions and unavailable-plugin reasons, diagnostics for each provider in use, the configured assistant's native login, database reachability and any missing engine tables, the [holds](#hold) that keep work from starting, how Archon was installed (a source checkout, Homebrew, the quick installer or Docker, which decides how it is [updated](#update)), workspace writability, bundled defaults, the project a run from the checked directory would use (a folder project with its contained repos, or a repository not registered yet), whether a registered project's repository was renamed or transferred, the target repo `.env` keys kept out of runs, the script runtimes discovered workflows need, whether each stored tier, alias and `assistants.<provider>.modelReasoningEffort` sets an effort its model offers, telemetry state, AI credentials connected in Archon, adapter token pings (Slack, best-effort), and whether `ARCHON_PUBLIC_URL` is set, valid, and answers `/mcp` with Archon's own `Bearer` challenge (see [Public URL for hosted AI clients](/deployment/public-url/)). Doctor exits 1 when any check fails and 0 when every check passes or is skipped. A warning does not change the exit code; the summary line counts warnings instead of reporting that all checks passed. Adapter pings report `skip` on network errors, so a flaky connection does not fail the run. `archon setup` offers to run doctor when it finishes.

```bash
archon doctor
archon doctor --cwd /path/to/repo
archon doctor --json
```

With `--json`, doctor prints one JSON document and no text: `{ ok, directory, checks }`. `ok` is false exactly when doctor exits 1, and `directory` is the directory it checked, also with `--cwd`. Each entry of `checks` has the `check` it comes from (a stable id; one check can have several entries), its `label`, `status` (`pass`, `warn`, `fail` or `skip`), and `message`, the text doctor prints without `--json`, with the repair when the check knows one. A check that throws is a `fail` entry with the label `unknown`. `--json` turns the log off, so run doctor without it when a message points to a log line.

With `--cwd`, doctor runs in that directory: every check reads its project, config, workflows and `.archon/.env`, and commands the report suggests are meant to be run from there. A relative `ARCHON_HOME` is still resolved against the directory you run the command from. Startup still reads the directory you run from first: exported keys its `.env` files name are removed, with the exceptions listed under [Environment](#environment), and an `.archon/.env` in it that startup refuses stops the command. A `--cwd` that is not an existing directory is refused before any check runs.

The Forge config check fails when the `forge:` block of `~/.archon/config.yaml` is not valid, with the error every use of the forge gives. The Chat config check fails when the server would refuse a [`chat.plugins`](/reference/configuration/#run-a-chat-plugin-from-a-command) entry before starting it. Both name the plugins the config runs from a command. They start no plugin and contact no forge or chat platform.

The Holds check warns about each [hold](#hold) on the install or a project and each [run hold](#run-holds), with who set it, when and why, and the command that withdraws it. Holds on single items are counted in one line that names `archon hold list`. A condition that is already met keeps nothing and is left out. A hold is a deliberate act, so it does not change the exit code; the check fails only when the holds cannot be read. It withdraws nothing.

The Script runtimes check warns when a discovered workflow has a `bun` or `uv` script node, including in a loop group or a composed fan-out body, and that runtime is not found on the PATH a run from the checked directory gets on this host: the project's `env:` over Archon's own environment, looked up as the run looks it up before it spawns. A run's checkout can be a worktree, so a relative PATH entry is resolved against the checked directory. It warns once per missing runtime, names how many workflows need it and how to install it, and does not change the exit code. A compiled Archon runs `bun` steps on its own Bun, so it never warns that `bun` is missing. Workflows from installed plugins count.

The Project repositories check asks each project's forge, through its plugin and with the project's credential, where the recorded remote leads now. It warns when the forge answers with another repository, and prints the [`project rename`](#project-rename) command that makes the project follow it, or names the project that blocks it. It changes nothing itself, and a difference in letter case alone is no move. What it could not ask is one skipped row with the reason for each project: no plugin or no [`repo.identity`](/reference/forge/) for the forge, a missing or refused credential, a repository that is deleted or not visible to the credential, or no answer in time. Folder projects and projects with no recorded remote are left out. See [A repository was renamed or transferred](/reference/troubleshooting/#a-repository-was-renamed-or-transferred).

Doctor does not check forge access for the bundled SDLC reference pack. The engine checks it when a run of a pack workflow starts, and [`archon forge check`](/reference/forge/#check-forge-access-before-a-run-spends) answers the same question without starting one. See [Use the forge path in the SDLC reference pack](/reference/forge/#use-the-forge-path-in-the-sdlc-reference-pack).

Without a resolved default provider, doctor checks discoverable workflows using the runtime provider resolver. If a workflow needs a default, doctor fails and names `archon ai default <provider>` and `archon setup`. Workflows that explicitly select their providers remain supported without a default. When every workflow file loads and no workflow needs a provider (including an empty workflow set), a healthy empty provider inventory is skipped. Otherwise, no registered providers fails and prints `archon provider add <claude|codex|pi>`. The Workflow files check discovers workflows whether or not a default provider is set and fails naming each file that does not load. Broken installed plugins still fail. Stale maintained plugins fail with their installed and CLI versions and the reinstall command.

A provider is in use when it is the install default or your user-scope default, a tier or alias binds it, or a node in a discoverable workflow resolves to it. Only workflows discoverable from the checked directory count. Doctor lists every other registered provider as skipped, `present but unused`, without running its diagnostics, so an unconfigured Pi on a source install does not fail doctor while Claude is the default. Selecting that provider anywhere runs its diagnostics again. A provider's diagnostics run once for each distinct model selected for it: its `assistants.<id>.model`, each model a discovered workflow node resolves to for it, and the model of each tier or alias that binds it. A node that selects the provider with no model adds no model to check: the run decides which model and credential it uses. Each row names its model, as `pi (<model>): Pi backend credentials`, so a backend without a credential fails doctor even when another passes. Pi's credentials row fails when the backend has no credential or one that cannot be used, as a run's credential preflight would refuse it, and is skipped when Pi cannot check that backend (for example a local model). Pi bound only through a tier is checked against that tier's model, and fails for a missing model only when nothing names one; diagnostics then run once without a model. When doctor cannot tell everything that is in use, because a workflow file does not load, a workflow does not resolve its provider, or the stored AI settings cannot be read or used, it diagnoses every registered provider, each against the models that did resolve for it, so one broken workflow file does not hide the model a tier binds. A provider whose credential depends on its model, such as Pi, then labels the rows it checks without a model with what could not be read, as `pi (model not resolved: <what failed>)`. Claude and Codex, whose credential does not depend on the model, are then diagnosed without models and without a label.

The Workflow providers check resolves models with your user-scope [AI settings](#ai), as a run does. It fails, with or without a default provider, when those settings cannot be read or a stored tier or alias is not valid, and when a workflow needs a tier, alias or default that cannot be used, for example because its provider is not installed. It warns about one that no workflow needs. Each message names the command that repairs the setting, or points to the Database check when the settings cannot be read. Without a CLI identity, and with `store: files`, there are no user-scope settings to check.

The Model efforts check judges what the stored settings send, the way a run start does: each tier and alias, and each `assistants.<provider>.model`, paired with its own effort or, when it sets none, with `assistants.<provider>.modelReasoningEffort`. It reads the provider's model listing for the credentials the install spends outside any project. It fails, with the message a run would be refused with, when the listing names the model with reasoning levels that exclude the effort. A model the listing does not name or that reports no levels passes. It warns when a listing failed or found no connection, which a run records as a warning too, and names providers that cannot list their models as not checked; only settings a listing judged count as checked. Efforts a workflow node or workflow declares are judged only at run start.

The AI credentials check reads every credential the install stores. The check uses each one the way a database-store run would: it decrypts it and refreshes a subscription grant that has expired or expires within five minutes (saving the rotated grant only if the credential it refreshed is still stored). It prints one line per credential and fails when one cannot be used (it cannot be read, the vendor rejected the refresh, or the refresh replaced the refresh token and the new grant could not be saved), naming the command that stores it again. It then prints, per vendor, which credential the install spends outside any project, and fails when a vendor's runs would refuse (stored credentials with no default, or a default whose credential was removed). It warns when a credential could not be verified, for example because the vendor was unreachable or a concurrent credential change superseded the refresh. Run doctor again to verify the replacement. An API key is reported usable once it decrypts; only a model request proves the vendor accepts it.

The assistant login check uses the merged configuration and the provider's own runtime, unless the install spends a stored credential for that model's vendor that the assistant can use. When the default assistant's credential depends on its model, as Pi's does, it checks each model doctor selects for it, as the diagnostics do, and with more than one model each row names its model. Claude and Codex get one check. With no model selected and something doctor could not read, the row names what failed when the assistant's credential depends on its model, as Pi's does. Provider specifics:

- **Pi:** Pi cannot use a connected Claude subscription: with no native Anthropic login, the check fails and names `provider: claude`. When nothing selects a model for Pi (`assistants.pi.model`, a tier, an alias or a workflow node; Pi then uses its own default), doctor cannot tell which vendor the run uses, so a missing native login is a warning, not a failure, if you have connected a credential the assistant can use. Pi resolves its configured key during the check, so a key command runs during `archon doctor`; a command that prompts can prompt again at run start. The check builds the runtime a run builds, which runs every provider's `!command` key stored in Pi's `auth.json`, not only the configured provider's. For a model in Pi's catalog, a run resolves a `models.json` key command once when a node starts and uses that key for the whole node, so a short-lived token can expire before a long node ends; a model from an extension provider runs its key command on each request. Pi OAuth checks may refresh through Pi's runtime.
- **Codex:** with no stored native login the check reports Codex not connected; a stored login that cannot be refreshed is unusable and blocks a run until `codex login` is run again. Errors and malformed responses remain inconclusive. The check's stages are in [Troubleshooting](/reference/troubleshooting/#codex-credential-preflight-fails-while-other-codex-work-succeeds).
- **Claude:** Claude reads account information through its SDK without sending a model request.
- **Claude cloud backends** with externally resolved credentials report "not checked".

`doctor` still inspects SQL credentials and may skip a native login check when a stored credential covers that vendor. Its stored-credential results do not describe authentication for `store: files`: file-store runs ignore stored credentials and check the native or environment account at launch.

In GitHub App mode, doctor validates the App ID and RSA private key from `GITHUB_APP_PRIVATE_KEY` or `GITHUB_APP_PRIVATE_KEY_PATH` locally. It reports incomplete, invalid, or conflicting App/PAT configuration as a failed check, without printing secrets. This check does not require `WEBHOOK_SECRET` and does not verify GitHub access remotely.

### `home status`

Show where the Archon home's disk goes, per project and kind of file, and how much of it
the next [run-file retention](/reference/configuration/#run-file-retention) pass would
free. It reads only, so it is safe to run on a live install, with or without
`archon serve`, from any directory. `--json` prints the same report as one JSON object.

```bash
archon home status
archon home status --json
```

It opens the store for inspection only: SQLite read-only, PostgreSQL in read-only
transactions, and the file store from its committed logs without taking its lock. It
creates, migrates, recovers and removes no data, and it does not wait on a live run's
writes. A home with no store yet, or a database another Archon version last opened, is
refused with a message saying so, and the command exits 1 without changing it. A stopped
SQLite database whose write-ahead log was checkpointed away is read as it is, without
creating one. Reading a SQLite database that has a write-ahead log uses its
shared-memory index, `archon.db-shm`, as any SQLite reader does: the command may update
that index, or create it beside a log that has none. The index holds no data; the
command changes no data. It also writes nothing of the CLI's own: unlike other commands, it sends no
[usage telemetry](/reference/configuration/#telemetry), so it writes no telemetry marker,
and a compiled binary does not refresh its install manifest.

```text
Archon home /home/me/.archon: 18.0 GB; retention frees the files of runs that ended more than 14 days ago.
SQLite database: 4.4 GB shared by every project, 1,204,331 event rows. The next pass removes 912,440 of them (streamed provider text and heartbeats of runs past the window); every run's row stays.

owner/repo: 13.2 GB, 1,190,020 event rows, 812 run(s) the next pass clears whole
  kind            total       held   eligible     orphan     recent
  source         7.4 GB     1.1 GB     6.2 GB    48.0 MB        0 B
  artifacts      2.1 GB   402.6 MB     1.7 GB     2.3 MB   120.0 KB
  logs         468.0 MB    96.1 MB   371.0 MB     1.0 MB        0 B
  worktrees      3.2 GB     3.2 GB        0 B        0 B        0 B
  other          4.0 KB     4.0 KB        0 B        0 B        0 B

Legacy worktrees (outside any project): 0 B
Other files in the home: 412.0 MB
Kept 3 run(s) past the window: it left asks or waits open on its item.
Next retention pass would free 8.3 GB (`archon workflow cleanup --retention --yes` frees it now).
Orphans: 51.3 MB (`archon workflow cleanup --orphans` lists them).
```

The store line gives its size and its event rows. Its bytes are shared by every project
and are not split between them; each project's line gives the event rows of the runs
whose files are under it. Rows of a run with no row, of a run no project can be found
for, and of a project whose root links elsewhere are counted on the store line.
Retention keeps every run's row; the line says how many event rows the next pass removes
(the streamed provider text and heartbeats of runs past the window), counted by the pass's
own dry run. The file store keeps every event, because its logs only append, and the line
says so. New rows reuse the space removed rows leave, but the database file keeps its
size, so the store's bytes are never counted as freed; see
[reclaiming space](/reference/database/#reclaiming-space).

Each project under `$ARCHON_HOME/workspaces` gets one row per kind of file:

- `source` is the project's `workflow-source/` directory: each run's frozen workflow
  source link and the shared source store the links name.
- `artifacts` and `logs` are the project's `artifacts/` and `logs/` directories.
- `worktrees` is the project's `worktrees/` directory, where Archon checks out isolation
  worktrees by default. A repository that sets `worktree.path` keeps its worktrees inside
  the repository instead: outside the home for a local checkout, and in `other` (as part
  of the project's `source/` clone) for a clone Archon made.
- `other` is everything else under the project root, such as `state/` and `source/`, so
  a project's rows add up to its size.

Each row's `total` is split into four parts that add up to it:

- `eligible` is what the next retention pass would free. The report gets it from the
  pass itself, run without removing anything (the dry run of
  `archon workflow cleanup --retention`), so the two cannot disagree. The dry run checks
  that each path could be removed: a path removal would be refused, such as one in a
  directory without write permission, is not counted and is printed as a failure.
  Worktrees are never eligible: retention does not remove them, and
  [`isolation cleanup`](#isolation-cleanup) owns them.
- `orphan` is files that belong to no run the store records, which
  `archon workflow cleanup --orphans` lists. A shared source entry no run links to is
  counted as eligible rather than orphan when the next pass sweeps that project's store.
- `recent` is files with no recorded run that changed in the last 6 hours. They may be
  a run being created, so neither command removes them yet.
- `held` is the rest: files of runs that keep them (inside the window, or kept for a
  reason printed below the table), worktrees, and directory entries.

Sizes are bytes on disk as `lstat` reports them: a symlink counts as the link itself,
never what it names. A path that is not where its name says is printed as not measured,
with where it points, and nothing behind it is counted: an owner directory or project
root that is a link (even one whose runs have recorded events), a project's category
directory that is one, any run-id link other than a run's frozen-source link into its
project's source store (whether or not the run has a row), and a shared source store entry
that is a link, such as a capture moved out of the home and linked back. Such a link is
never eligible and never removed: the retention pass keeps that run's files, link
included, and the store sweep leaves the entry. Any other link under a project that leads
out of `$ARCHON_HOME/workspaces`, such as one inside a worktree, or a local project's
`source` link to its checkout, is listed the same way. When such a link sits inside a
run's files (say, under its artifacts), the tree that holds it is never removed either:
the retention pass keeps that run whole and counts none of it as eligible. Every removal
Archon makes goes through this one check. The report never follows such a path, and
`--orphans` never lists it to remove. `Other files in the home` is the home's size less its projects, its legacy
worktrees and, for SQLite or the file store, its store: configuration, caches, plugins
and the like. A PostgreSQL database is not in the home, so its size is not part of the
home's. The home's sizes come from one walk of it, but the retention dry run and the
orphan scan also read the run paths and shared store entries they consider, so those are
read more than once.

Below the totals, each reason the pass keeps runs past the window is printed with how
many runs it keeps, followed by each run whose files it cannot locate. With a PostgreSQL
database every run is kept because other Archon homes may share it, so nothing is
eligible; see [run-file retention](/reference/configuration/#run-file-retention). With
`retention.days: false` nothing is eligible and the report says retention is off.

Running `archon workflow cleanup --retention --yes` right after frees the eligible
bytes. Free space on disk can grow slightly more, because the `logs/` and `artifacts/runs/`
directories shrink as entries leave them, and less or more again by whatever runs write in
between.

A path it cannot read, check or remove is printed with the error to stderr, the rows it
belongs to are marked incomplete (`complete: false` in `--json`), and the command exits 1;
the rest of the report stands. The report walks every file in the home, so a home with
large worktrees takes a few seconds.

### `home backup`

Back up the install into a new directory under `--to`, while it runs: a consistent copy of
the SQLite database, checked with `PRAGMA quick_check`, the operator-owned files of the home,
and a manifest. [Back up the install](/getting-started/updating/#back-up-the-install) says
what a backup holds and leaves out.

```bash
archon home backup --to ~/archon-backups
archon home backup --to ~/.archon/backups --inside-home
echo '{"to":"/srv/archon-backups"}' | archon home backup --data-file - --json
```

`--to` takes an absolute directory, created when missing. The backup goes into
`<to>/archon-backup-<time>/`, built under a `.partial` name and renamed into place only
once the database copy checked and every file was written. `--json` prints
`{ ok: true, path, takenAt, database: { quickCheck, bytes }, files: [{ name, secret, bytes }], unclassified, notHeld }`;
`unclassified` names the entries of the home the backup does not know and did not copy, and
`notHeld` names by path a file the install's wake watcher loads that the backup could not copy,
with the reason.

A refusal exits 2 and, with `--json`, prints `{ ok: false, refusal: { code, message, ... } }`:

| Code | When |
|---|---|
| `store_not_copyable` | The install uses PostgreSQL (take a dump with `pg_dump` or your provider) or the file store; `store` says which. Nothing is written |
| `store_absent` | The SQLite database does not exist yet |
| `destination_inside_home` | `--to` is inside the home, through a link too, and `--inside-home` was not passed; or it is inside an entry the backup copies, such as `bindings/`, with or without `--inside-home` |
| `copy_failed` | The database copy failed, or `quick_check` did not print `ok` (`verdict` holds what it found); nothing is kept |
| `input_invalid` | `--to` is empty or relative |

### `home backups`

List the backups in a directory, read from their manifests.

```bash
archon home backups --from ~/archon-backups
archon home backups --from ~/archon-backups --json
```

`--json` prints `{ ok: true, backups, unreadable }`. Each backup has its `name`, `path`,
`takenAt`, `install.home`, `engineVersion`, `database`, `files`, `unclassified` and `notHeld`,
oldest first, as its manifest records them; no file contents. A backup a
[backup schedule](#home-backup-schedule) took also has `schedule`, the schedule's id, and
`install.storeId`, the home's store id when it had one. The database and each file carry
`present`: whether every item the manifest lists for it is in the backup, of the type and (for a
file) the size the manifest records. `unreadable` names each
directory that looks like a backup but whose manifest does not read, with the reason, such as an
unfinished `.partial` directory. Other directories are ignored. A
directory that does not exist is refused as `destination_missing`.

### `home restore`

Put a backup back: the database and the operator-owned files of the home, each with the mode it
had in the home and secret files owner-only. Stop `archon serve` and remove the wake job first;
[Restore the install](/getting-started/updating/#restore-the-install) says what comes back and
how the rest is rebuilt.

```bash
archon home restore --backup ~/archon-backups/archon-backup-2026-12-11T07-00-00-000Z
echo '{"backup":"/srv/archon-backups/archon-backup-2026-12-11T07-00-00-000Z"}' | archon home restore --data-file - --json
```

`--backup` takes the absolute path of a backup `archon home backups` lists. Restore copies the
backup's database, checks the copy with `PRAGMA quick_check`, and stages it and the files inside
the home. With a store in the home, it then sets the install hold and checks again that nothing
uses the store, and, with its own connection closed, that no process has the store open. It moves the home's database and every operator-owned entry into
`restores/<time>/replaced/`, moves the staged copies into place, and opens the restored store,
which brings it to this version's schema. A file the backup holds from outside the home goes back
to its original path only when nothing is there. `--json` prints
`{ ok: true, backup, takenAt, fromHome, database, files, external, replaced, restoredStore }`:
`replaced` is the directory that holds what was replaced, or null when nothing was, and
`restoredStore` names the install hold and the live runs the restored store records, which
restore reports and never changes.

Over HTTP (`POST /api/backup/restore`) restore runs inside the server, which holds the store open, so
it always refuses there: `server_running` or, when the server's record is missing, what the store
records (`install_held`, `runs_live`) or else `store_in_use`. It reads the store through the
server's own connection and leaves it open.

A refusal exits 2 and, with `--json`, prints `{ ok: false, refusal: { code, message, ... } }`.
Every refusal but `copy_failed` is decided before anything in the home is written, and
`copy_failed` removes what it staged. The refusals that name something come first: a run the store
records as live is named even while its process has the store open. The check that no process has
the store open comes last, and it changes neither `archon.db` nor its write-ahead log:

| Code | When |
|---|---|
| `store_not_copyable` | The install uses PostgreSQL (restore with `pg_restore` or your provider) or the file store; `store` says which |
| `backup_missing` | There is no directory at `--backup` |
| `backup_unreadable` | The directory is not named `archon-backup-*`, or its manifest does not read; `reason` says which |
| `backup_incomplete` | The database or a file the manifest lists is not in the backup, or is not the type or size the manifest records; `missing` names them |
| `copy_failed` | The backup's database does not copy, or its copy's `quick_check` did not print `ok` (`verdict` holds what it found): pick another backup |
| `server_running` | `archon serve` runs for this home (`pid`, `port`): stop it, wait two wake passes for its waker to count as gone, then run restore again |
| `waker_may_run` | A waker may still open the store; `record` says which record keeps it possible (`job`, `once`, `watch`, `unreadable`) and `path` where it is. For `watch`, the message names when a stopped waker on this host counts as gone, or, for a record from another host or an older Archon, says it will not expire: delete `path` once no waker runs |
| `install_held` | The install hold is set (`setBy`, `setAt`) and restore cannot tell whether its setter still runs; once it does not, run `archon hold withdraw --install` |
| `runs_live` | The store records runs as live or waiting on a hold; `runs` names each with its state, `live` or `waiting`. Wait for them, or settle a run whose process is gone with `archon workflow abandon` |
| `store_in_use` | A process has the store open that no server, waker or run record names, such as a server whose record did not write or a command still running: stop it |
| `store_unreadable` | The home's database does not open, so restore cannot read its runs: move `archon.db`, `archon.db-wal` and `archon.db-shm` aside yourself, then run again |
| `input_invalid` | `--backup` is empty or relative |

### `home compact`

Shrink the SQLite database file. Run retention deletes rows, but SQLite keeps the file at its
size until it is rewritten; compact rewrites it. Stop `archon serve` and remove the wake job
first, and take a backup with `archon home backup` before you start.

```bash
archon home compact
archon home compact --json
```

Compact checks that nothing uses the store, with the same checks and refusals as
[`home restore`](#home-restore), and that the home's volume has free space of about the
database's size, which the rewrite needs. It then sets the install hold, checks again, rewrites
the file with SQLite's `VACUUM`, checks it with `PRAGMA quick_check`, and withdraws its hold.
SQLite rolls back a rewrite that fails, so the store stays as it was. It never marks a run.
`--json` prints `{ ok: true, database, before: { bytes }, after: { bytes }, quickCheck }`: the
size of `archon.db` and its write-ahead log before and after.

Over HTTP (`POST /api/backup/compact`) compact runs inside the server, which holds the store open,
so it always refuses there, as restore does.

A refusal exits 2 and, with `--json`, prints `{ ok: false, refusal: { code, message, ... } }`.
Every refusal is decided before anything is written:

| Code | When |
|---|---|
| `store_not_compactable` | The install uses PostgreSQL, which Archon does not compact (its `VACUUM` belongs to your database tools or provider), or the file store; `store` says which |
| `store_absent` | The home has no database yet |
| `disk_insufficient` | The home's volume has less free space (`freeBytes`) than the database and its write-ahead log take (`neededBytes`) |
| `server_running`, `waker_may_run`, `install_held`, `runs_live`, `store_in_use`, `store_unreadable` | As for [`home restore`](#home-restore): something may still use the store, or it does not open |

### `home recreate-tables`

Recreate the engine tables a PostgreSQL database has lost, empty. Archon never does this on its
own when it opens the database, because an empty table hides that its rows are gone: commands that
need a lost table fail and name it, and so does `archon doctor`. To get the rows back, restore the
database from a backup. Run this when you accept the loss.

```bash
archon home recreate-tables
archon home recreate-tables --json
```

It creates only what is missing and changes nothing when every table exists. The tables' own indexes
come back with them; foreign keys other tables had on them do not. Unlike an upgrade, it copies
nothing into the new tables from older ones: a credential you removed stays removed, and an item
whose run config was lost has none. New events are numbered after the highest position still
recorded in the event head, the events or their archive. If the table of queued starts was lost,
new starts are numbered after the highest position a start-limit reset recorded, so positions given
after that reset are used again. With no reset recorded, they start at 1.
Two tables come back with bookkeeping only: the record of adopted per-user keys, which marks every
stored key as adopted, and the event head. It takes the same locks as the
first start after an upgrade, so running work may wait for it briefly. `--json` prints
`{ ok: true, recreated, message }`: the tables' names, and a sentence that says their rows are gone.

On an install that does not use PostgreSQL it exits 2 with the refusal `store_not_postgresql`: a
SQLite database gets a missing table back, empty, whenever Archon opens it. Over HTTP it is
`POST /api/database/recreate-tables`.

### `home backup-schedule`

Install, inspect and remove the OS timer that backs up the install on an interval and keeps
only its newest backups.

```bash
archon home backup-schedule install --to ~/archon-backups --keep 7
archon home backup-schedule install --to /srv/archon-backups --keep 30 --interval 3600
archon home backup-schedule status [--json]
archon home backup-schedule remove
```

`install` takes `--to`, an absolute directory, and `--keep`, how many of its own backups the
schedule keeps there (a whole number, at least 1). `--interval` is a positive integer in
seconds, defaulting to 86400 (one day); `--inside-home` allows a `--to` inside the home, as
for [`home backup`](#home-backup). Before it installs anything, `install` refuses what every
run would be refused: a PostgreSQL or file-store install (`store_not_copyable`) and a `--to`
inside the home (`destination_inside_home`), with the backup's own message, exit 2 and,
with `--json`, `{ ok: false, action, refusal }`. A SQLite database that does not exist yet
is not refused: the job reports `store_absent` as its result until it does.

The timer starts the job with only `ARCHON_HOME`, `PATH` and its launch key in its
environment, so the job sees the settings in `ARCHON_HOME/.env` and nothing from your shell
or a service's environment. `install` therefore also refuses (`setting_outside_home_env`) when
the GitHub App private key (`GITHUB_APP_PRIVATE_KEY` or `GITHUB_APP_PRIVATE_KEY_PATH`) is set
in its own environment differently from `ARCHON_HOME/.env`:
`home backup` from that shell would hold the file, and the scheduled job would not. The
refusal names the settings, never their values; set them in `ARCHON_HOME/.env` and install
again. A setting made only in another process's environment, such as the server's service
definition, is not visible to `install`, and the scheduled backups do not hold it.

The job runs `archon home backup-schedule run --to <dir> --keep <n> --schedule-id <id>` (with
`--inside-home` when it was installed so), at load (so `install` takes a first backup at once)
and then every interval, from the Archon home. Its command line holds every setting `install`
gave it, and the job reads nothing else, so it runs the same whatever user home the scheduler
starts it with. Started by hand, `run` does what its flags say: it marks its backup with
`--schedule-id` and prunes that schedule's backups of this home at `--to` down to `--keep`,
after the new backup checked. `--schedule-id` takes letters, digits, dots, underscores and
hyphens, starting and ending with a letter or digit; anything else is refused before any work.
Each run:

1. takes a backup into `--to` with the code `home backup` runs, so its checks and refusals
   are exactly those of `home backup`, and records the schedule's id and the home's store id
   in its manifest. Only the job can record a schedule's id: `home backup` and
   `POST /api/backup/create` refuse a `schedule` key. A home with no `store-id` gets one
   first;
2. only when that backup checked, removes the oldest backups this schedule took of this home
   beyond `--keep`, counting the new one among those kept, so the new backup is never
   removed;
3. prints its result as one JSON line (to the job's log, for the timer's run) and, when the
   timer started it, records it in `ARCHON_HOME/schedules/<schedule id>.last-result.json` with
   the timer's launch key (`ARCHON_SCHEDULE_KEY`). A run by hand records nothing, so it never
   replaces the timer's result that `status` shows.

Retention removes only a backup whose manifest names this schedule's id and this home's
store id. It never removes a backup taken by hand or by `archon update`, one another schedule
or another home took, one whose manifest does not read, an unfinished `.partial` directory or
a link. A home recreated empty at the same path keeps the schedule's id, because the job's
definition lives outside the home, but gets a new store id, so the schedule does not remove
the backups of the home it replaced. A failed backup removes nothing.

`status` prints the interval, the destination and the count, read from the installed timer's
command line, and the job's last result, only from a record whose key is the installed
timer's (a record an earlier definition wrote reads as not run yet): when it ran, and either the backup it wrote and the
backups it removed, or why it failed (the refusal's code and message, or the error).
`status --json` prints `installed` and, for an installed job, the fields
[`isolation cleanup schedule status`](#isolation-cleanup-schedule) prints,
`settings: { to, keep, insideHome, scheduleId }` from that command line, `lastResult`
(`key`, `at`, `ok`, `to`, `keep`, `backup: { path, takenAt }`, `refusal: { code, message }`,
`error`, `retention: { removed, failed }`), or `lastResultUnreadable` with the reason when
the record does not read. `ok` is true only when the backup checked and every backup
retention meant to remove was removed; a run that is not ok exits 1. The record and the log
hold paths, backup names, codes, messages and the launch key, never a file's contents or an
environment value. `remove` removes the job and its record, and keeps the backups and the log.

There is one backup schedule per install, keyed on the real path of `ARCHON_HOME`. Its
settings are in the installed timer's command line, so to change the destination, the count or the
interval, remove it and install again; installing different settings over an installed job
is refused with those commands. The timer is the one [`trigger schedule`](#trigger-schedules)
installs, on the same platforms and with the same files and log.

### `provider add`

Add or replace maintained providers from the matching Archon release:

```bash
archon provider add claude codex pi
```

Adding a provider connects Archon to your agent CLI or SDK; it does not install that CLI.

The command accepts only `claude`, `codex`, and `pi`, pins the first-party repository tag to the CLI version, and uses the plugin installer's checksum verification. Pi also installs `photon_rs_bg.wasm` beside its executable: the image library its `read` tool needs to return an image. If you copied that file into the plugins directory by hand to restore image reads, `provider add pi` refuses to replace a file it did not install: move or delete `photon_rs_bg.wasm` from the plugins directory first, then run it again. Maintained ids cannot be installed from another repository. Remove a receipt with `archon plugin remove coleam00/Archon/plugins/provider-<id>`.

Release binaries ship without Claude, Codex and Pi and load them only from what this command installs. The quick installers run it for the providers you select (`--providers` / `-Providers` / `ARCHON_PROVIDERS`), and `archon setup` runs it for its selection. An installed provider must match the CLI version, so run it again after upgrading Archon: `archon provider add claude codex pi` replaces all three in one command. Readable same-ID older-protocol receipts can establish ownership without moving the executables aside, including when several old providers are installed. Source checkouts and Docker run these providers from source over the process transport and refuse this add command.

The default provider comes from explicit configuration (`assistant` in project config or `defaultAssistant` in global config), then `DEFAULT_AI_ASSISTANT`, then the only registered provider. With multiple providers and no configured default, a run needing one fails before creating a worktree. A workflow can select its provider explicitly.

### `docs`

Read the documentation of the installed version, without a network.

```bash
archon docs                          # what to read when, and the folder holding the files
archon docs <page>                   # one page as Markdown: a slug, a link inside a page or an archon.diy URL
archon docs <page>#<heading>         # one section of it
archon docs examples/<pack>[/<file>] # a workflow pack this Archon carries
```

`archon docs` writes every page and example pack to `ARCHON_HOME/cache/docs/<version>-<digest>/` for an agent to open and grep, and removes the folder of any other version. When it cannot write there, it says so and pages still print. `archon plugin copy <pack>` copies an example pack into a project.

### `plugin`

Add and manage plugins published on GitHub. A plugin is `owner/repo[/path]`, the directory holding its `archon-plugin.json`; a version is a tag. Forge plugins, provider plugins, chat plugins, and workflow packs install through this command.

```bash
archon plugin search [words] [--kind <kind>] [--json]            # find one on archon.diy/plugins
archon plugin add coleam00/Archon/plugins/forge-github         # forge: latest release
archon plugin add coleam00/Archon/plugins/forge-github@<tag>   # a specific release
archon plugin add owner/repo[/path]                             # workflow pack: default branch head
archon plugin add owner/repo[/path]@<tag>                       # workflow pack: a tag
archon plugin update <id>[@<tag>]
archon plugin remove <id>
archon plugin copy <id>                                             # workflow pack into ./.archon/workflows/
archon plugin copy <bundled-pack>                                   # one this Archon carries, by its name
archon plugin list [--updates] [--json]
archon plugin check <folder|owner/repo[/path][@<tag>]> [--json]    # for publishers: would `add` take it?
```

`add` refuses an already-installed plugin (use `update`) and a file it did not install. Every check, including the manifest's `compatibility.archon` range and a provider or chat plugin's staged handshake, runs before installed files or receipts are replaced. Without `@<tag>`, the manifest at the default branch head decides the kind: a workflow pack installs that commit, and a forge, provider, or chat plugin installs its latest release, because its executables exist only as release assets. See [Forge operations](/reference/forge/#install-the-github-plugin) for what a forge install downloads and where it writes.

`search` finds plugins on [archon.diy/plugins](/plugins/). Every word must appear in the plugin's id, name, kind or description; without words it lists them all. Each result says `official` or `unvetted`, and names the Archon versions it needs when this one is not among them. Official plugins come first, then the most recently updated. It reads `https://archon.diy/plugins/catalog.json`, which the site rebuilds daily, so a plugin published today may not be listed yet. Nothing else reads that file: `add` and `update` work without it, also for a plugin that is not listed. The Archon versions come from the plugin's default branch, and `add` installs an executable plugin's latest release, so it can still refuse one. `--json` prints `generatedAt` and `plugins`, each with `compatible` and `installCommand`.

`check` tells a publisher whether `add` would take a plugin. It installs nothing and never starts the plugin's executable. It exits 1 when an install would be refused, by the plugin's files, its release or the version of Archon that runs the check.

- **On GitHub**, `owner/repo[/path]` is looked up as `add` does. A workflow pack is fetched and checked. For a forge, provider or chat plugin it lists the platforms the release can be installed on: those with an executable that `checksums.txt` lists. It does not download the executables, so it proves neither their digests nor that they answer Archon; install the plugin once for that.
- **On disk**, name the folder: `.`, `<folder>`, `./<folder>` or an absolute path. A folder that exists is taken as a folder, also when its name reads like `owner/repo`; the first line of the output shows the folder that was checked. Its manifest is checked, and for a workflow pack every file a commit would hold, with the refusals of an install: files Git ignores are left out. The folder needs no commit, and its repository is not changed. Check a pack's workflows with `archon validate workflows --workflow-source <folder>`.
- **A warning** names what works today and will not last or not everywhere: an upper limit on the Archon version, or an executable that `checksums.txt` leaves out.

`--json` prints `installable`, `target`, `kind`, `name`, `problems` and `warnings`, with `tag`, `commit` and `platforms` where they apply. A lookup or a file that is refused outright is an error on stderr, as with `add`.

`list` prints one row per receipt: id, kind, tag, commit and the Archon range it accepts, plus the executable for a forge plugin, which ties a `forge check` refusal to the id `update` takes. A forge or chat plugin that the global config runs from a command is listed as `from config`, with its entry and command but not its arguments. It reports unreadable or malformed receipts with their file path and error. A well-formed provider receipt using a different protocol is listed as `unavailable`, with both protocol versions and a repair command. Release binaries use `archon provider add` for maintained providers; source checkouts and Docker already run these providers from source, so remove their obsolete installed receipt with `archon plugin remove <id>`. They also run the GitHub forge plugin from source and skip an installed `archon-forge-github`; `list` still shows its receipt until you remove it. Community providers use `archon plugin update`. For maintained providers with an older protocol, `provider add` and `plugin update` can replace the existing executable directly when the same-ID receipt names the canonical provider executable and records the exact target filename (including `.exe` on Windows). Every other unusable receipt must also be a validated older-protocol provider receipt that does not claim that file, treating names that differ only in case as ambiguous on every platform. Malformed, unreadable, misplaced, future-protocol, or competing receipts still block this allowance. Community providers retain the existing conservative repair behavior. If ownership remains ambiguous, inspect the named executable and move it aside before retrying; keep it aside until the upgrade succeeds. These providers cannot run and do not count as workflow-load errors. `workflow list --json` and `workflow test --json` keep their normal stdout payload and report this notice on stderr. For a receipt at a valid `owner/repo[/path]` location, `remove <id>` deletes that receipt but leaves the files it named, because their ownership cannot be verified. `update <id>` installs the plugin again and writes a fresh receipt; it replaces an existing executable only when no other receipt, valid or unusable, could own it. The existing sole broken-self-receipt repair, including malformed or future-protocol receipts, remains supported when no other receipt could own the executable. A binary plugin update must still read the old receipt to back it up. If permissions prevent that, restore read access first, or remove the receipt, then inspect its leftover executable and move or delete it if unused before reinstalling. A stray receipt outside a valid plugin-id location cannot be removed or repaired by these commands; delete the receipt file by hand using the path shown by `list`. `copy <id>` requires a readable workflow-pack receipt for that id and rejects a broken one; run `update <id>` to repair it, or `remove <id>` then reinstall it before copying. `add` of any other plugin refuses until every unusable receipt, including an incompatible provider receipt, is repaired or removed, because file ownership cannot be verified.

`list --updates` also asks GitHub what `update <id>` would install for each plugin, with the lookup the installer uses, and adds it to the row:

| Row ends with | Meaning |
| --- | --- |
| `up to date` | The plugin is at the version `update` would resolve to |
| `update installs <tag or commit>` | `update` would go to this version, and still makes its own checks on the files. It is the latest release, or the default branch head for a workflow pack, so it can be older than a prerelease you installed by tag |
| `update to <tag or commit> refused: <reason>` | `update` would refuse it, for example because it requires another Archon version. It can name the installed version, after Archon itself changed |
| `pinned` | A workflow pack you installed at a tag. `update <id>` without a tag moves it to the default branch |
| `updates with Archon` | On a quick-installer or Homebrew install: a maintained provider, or a forge or chat plugin from the Archon repository. [`archon update`](#update) moves it |
| `not used: this Archon runs it from source` | On a source checkout or in Docker: a maintained provider or the GitHub forge plugin. The installed copy is skipped, so `archon plugin remove <id>` is safe. Other Archon plugins, such as Slack, are looked up like any plugin there |
| `update unknown: <reason>` | GitHub or the repository could not be read. The other rows keep their answer, and the command still exits 0. A repository that does not respond is given up on after 30 to 60 seconds |

A workflow pack that follows the default branch shows an update after any commit to its repository, also one that does not touch the pack. Without `--updates`, `list` contacts nothing.

`list --json` prints `plugins`, `broken` and `configured`. With `--updates` each plugin carries `update`, whose `state` is `current`, `available`, `blocked`, `pinned`, `follows-archon`, `runs-from-source` or `unknown`.

A provider plugin records its descriptor in the receipt and registers on the next CLI invocation or server restart. A workflow names its descriptor id in `provider:`. See [Provider plugins](/guides/publishing-plugins/#provider-plugins) for executable naming, capabilities, credentials, and the process environment.

A chat plugin records its validated descriptor after an initialization-only handshake. On server restart, each usable chat receipt starts one supervised plugin process; a receipt that is unreadable or does not own its executable is logged and skipped until `update <id>` or `remove <id>` repairs it. Install, update, and removal take effect at the next restart. In Docker, `SLACK_BOT_TOKEN` declares offline provisioning of the image-provided Slack plugin: removing it while tokens remain configured reinstalls it on the next boot. Remove the tokens from every effective env source as well to keep Slack removed. Valid installed Slack releases are retained; image upgrades do not update them. See [Chat plugins](/guides/publishing-plugins/#chat-plugins) for release assets, platform-id collisions, and installation behavior.

A workflow pack installs complete at one commit. The command fetches the tag, or the default branch head, with `git fetch --depth 1` into a private repository, reads the plugin directory of that commit, and refuses the pack if that directory holds a symlink, a submodule, a path that escapes it or a file name containing `\` or `:`, if an entrypoint is missing, if the manifest declares a `skill` whose folder holds no `SKILL.md`, or if another installed pack has the same owner and `name`. Git's credential setup applies to the fetch, but the manifest is first read unauthenticated from `raw.githubusercontent.com`, so a private repository cannot be installed. The tree is written to `ARCHON_HOME/plugins/packs/<id>/<commit>/` and then the receipt to `ARCHON_HOME/plugins/installed/<id>/receipt.json`, so a reader sees either the previous complete install or the new one. With a readable receipt, `update` replaces the tree and prints the old and new commit; `remove` deletes the receipt and that tree. When repairing an unreadable receipt, `update` prints only the newly installed commit and cannot identify old trees at other commits. Inspect `ARCHON_HOME/plugins/packs/<id>/` and remove old trees manually only after confirming they are unused. Nothing updates in the background. A pack that ships an agent skill gets one more line naming it and the command that adds it to a project, `archon skill add --pack <id>`; installing the pack writes nothing into a project. Installed entrypoints run as `owner/plugin:entrypoint`; see [Installed workflow packs](/guides/global-workflows/#installed-workflow-packs) for the pack layout and how runs resolve them.

`copy` writes the installed tree, or the bundled pack as this version ships it, to `.archon/workflows/<name>/` at the root of the repository you run it in (or `--cwd`); in a folder project, the directory itself. It refuses when that directory exists. The copy is an ordinary project workflow pack from then on: you own and edit it, and `update` or `remove` do not touch it.

### `skill add [path]`

Install the bundled `archon-cli` skill into both `.claude/skills/archon-cli/`
(Claude Code) and `.agents/skills/archon-cli/` (Codex). The command overwrites
existing files so both destinations match the current Archon binary. It also
removes the retired `archon` and `manage-run` skill directories.

```bash
# Install into the current directory
archon skill add

# Install into a specific project
archon skill add /path/to/project
```

The unified skill covers running and watching workflows, answering runs that need a
decision, driving the bundled reference pack, setup and configuration, authoring, and
prompt guidance. It is also installed automatically during
`archon setup`.

#### `skill add --pack <id> [path]`

Install the agent skill an installed workflow pack ships, instead of `archon-cli`.
The command copies the folder the pack's manifest names in `skill.path` to
`.claude/skills/<name>/` and `.agents/skills/<name>/`, where `<name>` is
`skill.name`, and writes a `.archon-pack` file naming the pack into each. A rerun, for
example after `archon plugin update <id>`, replaces both folders whole, so a file the
pack dropped disappears. Each copy is finished beside the skill roots before it replaces
the installed folder, so a copy that fails leaves the installed skill as it was and the
command can simply be run again. It leaves `archon-cli` and every other skill folder alone.
Like `archon plugin copy`, it takes the plugin mutation lock, so it refuses while
another `archon plugin` command is changing installed plugins.

```bash
archon skill add --pack acme/tools/packs/review-kit
```

The skill is read from the installed pack's own `archon-plugin.json`, at the commit
`archon plugin list` shows. The command exits 1 and writes nothing when the pack is not
installed or its receipt is broken, when the plugin is not a workflow pack, when the
pack declares no `skill`, when the skill folder holds no `SKILL.md`, when another
installed pack ships a skill with the same name, and when a destination folder already
exists and its `.archon-pack` does not name this pack. That last refusal covers a
folder another pack installed before it was removed or renamed its skill, and a folder
you copied by hand or wrote yourself; move or delete it, then run the command again. An installed pack skill is for your own
agent: it does not change which skills a workflow node gets, which is still only the
skills the node names.

A pack declares its skill in its manifest:

```json
"skill": { "name": "review-kit", "path": "skill" }
```

`name` is the folder name in both skill roots, in lowercase words joined by `-`; the
names `archon-cli`, `archon` and `manage-run` are refused, because `archon skill add`
writes or deletes those folders. `path` is a folder relative to the plugin root, such as
`skill` or `skills/review-kit`, holding a `SKILL.md` and any reference files. The field
is optional.

### `skill export --out <dir>`

Write the `archon-attention` skill that an install's `/mcp` server serves into
`<dir>/archon-attention/`: `SKILL.md` and one `references/operations/<name>.md` per
operation `operate_read` or `operate_write` runs. The command creates `<dir>` when it is missing and replaces
`<dir>/archon-attention/` whole. It is for MCP clients that load skills from files rather
than over MCP; [The attention skill as files](/guides/attention-skill-files/) says where each
client wants the folder. The files match the `/mcp` server of the same Archon version.

```bash
archon skill export --out ./skills
```

### `serve`

Start the web UI server in the foreground. The same command works from a binary install and from a source checkout. The server runs as a child process.

**Binary installs** automatically download the server executable and web UI from the matching GitHub release on first run. The command announces the version, asset and download size, verifies each against the checksum embedded in the CLI, and starts the server. Later runs use the cached artifacts. Non-serve commands need no server installation.

**Source checkouts** start `packages/server/src/bin.ts` with Bun and serve the web UI you build yourself, at `packages/web/dist`. Run `bun run build:web` from the repo root before your first `archon serve`, and again after frontend changes. Nothing is downloaded, so `--download-only` is refused, and a missing build stops the command with the build command to run instead of serving an empty page.

```bash
# Start web UI server (binary installs download the server and UI on first run)
archon serve

# Override the default port (3090); 1 to 65535
archon serve --port 4000

# Download the server and web UI without starting the server (binary installs only)
archon serve --download-only

# Serve the API and web UI, but continue no paused runs
archon serve --no-wake
```

By default the server is a continuation host: every 5 seconds it continues due runs, including runs started or answered in a terminal, in its own process and with its own environment, and records each pass as the watch waker (`ARCHON_HOME/schedules/waker-watch.last-pass.json`). With `--no-wake` it does neither and logs `workflow_continuation_wake_disabled` at start. A paused run then continues through [`workflow wake`](#workflow-wake), `workflow wake --watch`, the installed wake job, or [`workflow resume --run <run-id>`](#workflow-resume) by hand. [`workflow signal`](#workflow-signal) continues its run in the terminal; an answer, from any surface, does not. An answer given through this server's API, Web UI or chat, and a signal sent to its [`POST /api/wait/signal`](/reference/api/#attention-queue), is recorded, and its response's `continuation` says whether another waker on the install continues the run ([the kinds](#answering-by-ref)). The commands it names to start a waker leave out `archon serve`, since this server is the install's server. A run you start or resume through the server still runs in the server. Trigger starts and webhook-source observation still run.

The server starts [trigger bindings](/guides/workflow-triggers/) for [the install's trigger host](/guides/workflow-triggers/#the-installs-trigger-host), kept in `ARCHON_HOME/trigger-host.json` (`ARCHON_TRIGGER_HOST` overrides it), and for the host IDs that file adopted; it is the same host [`pack bindings`](#pack-bindings) writes by default. So an answer given in the Web UI starts the next stage of a default setup with nothing to configure. At start it logs `resource_start_host_enabled` with the host, where it came from and the adopted IDs; it reads them at start, so restart it after you change the file. When several machines share one database, give each its own host.

The server executable is cached at `~/.archon/server/<version>/` and the web UI at `~/.archon/web-dist/<version>/`. Upgrading the CLI downloads matching artifacts on the next `archon serve`. A failed download installs nothing for that asset and exits non-zero with its URL; retry with `archon serve --download-only`. Docker continues to bundle both.

### `version`

Show version, platform, build type, database, and the Archon commit it was built or started from. The commit line is left out when that commit is unknown.

```bash
archon version
```

### `update`

Update a source, quick-installer or Homebrew install without breaking running work. It runs the steps of [update without breaking running work](/getting-started/updating/#update-without-breaking-running-work) in order, and stops at the first step that fails. What differs per install kind is how the code moves: a source checkout fast-forwards and installs its dependencies; a quick-installer binary is replaced by the archon asset of a newer release; Homebrew upgrades its archon formula itself. On both release-binary kinds the first-party plugins are then brought to that release.

Run it on a source install from its checkout: Archon reads its settings from the directory you run it in, so from anywhere else it refuses. On a quick-installer or Homebrew install, run it where you run archon; the checks run in that directory.

1. **preflight** only reads: it opens the database read-only (a SQLite database that does not exist yet stays absent) and writes no startup files in the home. It resolves the target first: an install already there is reported as such and nothing more is asked or done, except on a Homebrew install whose install hold is set. Then an earlier update may have stopped after the code changed (brew can relink archon and then fail) without its recovery having run, so the update changes nothing, leaves the hold, and prints that recovery (the move's own steps at the target, such as the plugin commands, every check and the wake job's status) and the withdrawal, as a stopped update does. Otherwise it refuses PostgreSQL without `--database-backed-up`, a wake job the scheduler cannot run (its recorded executable is gone, or the scheduler has not loaded it; the refusal names the repair `workflow wake schedule status` gives: remove it, then install it with its own `--interval`), a wake job whose definition runs another installation than the one being updated (the job belongs to the home, so another copy of Archon sharing it, such as a second checkout at the same commit, can own it: remove it, then install it from this archon with its own `--interval`), and a trigger file that does not read. A database last opened by another Archon version is refused rather than upgraded. Last, it reads the install hold, the live runs and a running `archon serve`.
   - Every kind: once the target is resolved, and when it is a newer release, it reads the list of [upgrading pages](/upgrading/) from `https://archon.diy/upgrading/pages.json` and names the page of every release after the running version, up to and including the target, with its address, oldest first. A dry run and a refusal print them in the report. A real run also prints them on stderr before the download and the hold. An update that crosses no release with a page says nothing. When the list cannot be read, the update says so and carries on.
   - Source: it reads git status without refreshing the index and moves no git ref or object into the checkout, and refuses a checkout with local changes. `--ref` names a commit the checkout already knows; without it, the upstream of the checkout's branch is read from its remote with `git ls-remote`, and its objects are fetched into a scratch object directory that is removed afterwards, so the checkout gets them, with its remote-tracking ref, only in the **fast-forward** step. When the remote cannot be read, a dry run included, the update stops there with nothing changed and says so; `--ref` works without the remote. A detached HEAD, or a branch with no upstream, needs `--ref`. A target that is not a fast-forward of the checkout is refused. The releases it crosses are read from the `version` in the root `package.json` of both commits, so a checkout that follows `dev` names a page only once that release's version is in its target.
   - Quick installer: `--ref` names a release tag such as `v0.20.0`; without it, the latest release is read from GitHub. A release older than the running binary is refused: `archon update` does not go back. `archon update` never elevates: a directory the binary sits in that this user cannot write, such as `/usr/local/bin` from the installer's `sudo` path, is refused before anything is held or downloaded, and the refusal names the installer at the target release (`VERSION`, `INSTALL_DIR`, `SKIP_CHECKSUM=false` and the installed providers, an empty selection included, so nothing the shell inherited skips verification or adds providers), which asks for `sudo` itself, followed by the first-party plugin updates. It reads the installed plugins: the maintained providers and the other `coleam00/Archon` binary plugins (the GitHub forge, Slack) are brought to the new release, and any other plugin is listed and left as it is.
   - Homebrew: it reads the formula `coleam00/archon/archon` with `brew info --json=v2`, using the `brew` of the Homebrew prefix archon is installed under, and refuses a prefix without `brew`, a pinned formula, a running archon Homebrew does not link, `--ref` (Homebrew installs only its formula's version), and a wake job that runs the versioned file the upgrade removes rather than `<prefix>/bin/archon` (remove it, then install it from this archon with its own `--interval`). Then it runs `brew update`, a dry run included, and reads the target from the refreshed formula: the install is current when the keg brew links is the keg of the formula's stable version, so a formula revision of the same release (keg `<version>_<revision>`) is upgraded too. `brew update` refreshes Homebrew's formula data and changes nothing installed; when it fails, the update stops with nothing changed. Brew's outcome is read from its exit status and its JSON, never from its text. It reads the installed plugins as the quick installer does.
2. **download** (quick installer) downloads the release's archon asset for this machine, checks it against the release's `checksums.txt`, writes it beside the executable as `.archon-update-<pid>` and runs its `version` with a scratch `ARCHON_HOME`, so the live home's `install.json` never names a binary that was not swapped in. A missing asset, a checksum that does not match, or a binary that does not run here stops the update with nothing changed: no hold, no backup, the executable as it was. Nothing skips the check.
3. **hold** opens the install for writes and sets the install hold through the same operation as `archon hold set --install`, so the hold records `setBy` as that command does (`cli`) with the reason `archon update`. A hold that is already set is kept, and this update will not withdraw it.
4. **drain** waits up to `--wait-minutes` for live runs to end on their own. A run is live while it is `running` or `pending`; a start the hold keeps, such as a waiting hand start or a queued start, is not. Paused runs stay paused. Nothing is cancelled.
5. **backup** backs up the install into `--backup-dir` as [`archon home backup`](#home-backup) does: a new `archon-backup-<time>/` directory with the database copy, the operator-owned files and a manifest, which records the version the update started from. A copy whose `PRAGMA quick_check` does not print `ok`, or a backup the operation refuses (a `--backup-dir` inside the home among them), stops the update. Then the update checks once more that no run is live.
6. The code moves.
   - Source: **fast-forward** updates the upstream's remote-tracking ref, then moves the checkout with `git merge --ff-only`; **install** runs `bun install --frozen-lockfile`.
   - Quick installer: **swap** replaces the executable with the verified file and keeps the old one beside it as `archon.previous` (`archon.previous.exe` on Windows), replacing the one an earlier update kept. The old binary gets its second name as a hard link, then one rename puts the new one in its place, so the path holds the old or the new binary at every moment, on Windows too, where a running executable cannot be overwritten but a name of it can be replaced. **plugins** runs `archon provider add <ids>` and `archon plugin update <id>@<tag>` on the new binary.
   - Homebrew: **brew-upgrade** runs `brew upgrade coleam00/archon/archon` with `HOMEBREW_NO_AUTO_UPDATE=1` and `HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1`, so brew installs the release preflight resolved and upgrades or reinstalls no other formula, then reads the formula again: the step passes when brew exited 0 and links the new version. Archon writes nothing into the Homebrew prefix. **plugins** then runs as on the quick installer, through `<prefix>/bin/archon`, the link the upgrade moved to the new version.
7. **doctor**, **trigger-check** and **validate** check the new code. `archon doctor` and `archon trigger check` run in the checkout (source) or the directory you ran the update from (quick installer, Homebrew), and `archon validate workflows --workflow-source <pack source>` runs for each pack source, in the project its binding launches in. A source install also runs `archon validate workflows --all` in the checkout, so it covers the installed packs too. Every check runs; its exit code decides it.
8. **wake-definition** runs only for a wake job whose definition an earlier version installed, without a launch key ([wake timers](#wake-timers)): it runs the new code's `workflow wake schedule install --interval <the job's interval>`, which adds the key and keeps the job's command, `PATH` and interval. Its watch could otherwise never write a record the update counts.
9. **wake-restart** waits until the installed job's own watch passes a wake on the updated archon: its watch exits when the code changes, its scheduler starts it again, and the new watch's record names the definition's launch key, this installation and the new revision. A watch started by hand, a pass of a definition since replaced, a failed wake pass, or a record that shows only the watch's retention pass keeps it waiting, up to two minutes from when the code moved or the definition was upgraded. `workflow wake schedule status` gives the same verdict as `passesHere`.
10. **withdraw** withdraws the hold, only when this update set it, every step passed, and the hold is still the one it set (by the set id the hold recorded when this update set it). The withdrawal is the update's last write.
11. **start-held** starts what the hold kept, like `archon hold withdraw --install`. The hold is already withdrawn when this step fails: it names each start that was refused, with the command that starts it again, and each host that did not drain, with the `archon trigger drain` command to run.

When a step before the withdrawal fails, the hold this update set stays set, and the report names the step and what to do next. Every command it names is the argv the update ran, in the directory it ran in, quoted for your shell (sh, or PowerShell on Windows); on a source install that argv is Bun running the checkout's `packages/cli/src/cli.ts`, on a quick-installer install the updated executable by its path, and on a Homebrew install `<prefix>/bin/archon`, so another archon on `PATH` cannot stand in for it. Whether the code moved is read from the installed revision (the checkout's commit, or the file the executable path leads to), not from which step failed: brew can relink archon and then fail. If the code did not move, fix the failure, withdraw the hold this update set with the `archon hold withdraw --install --set-id <id>` the report prints, which removes only that set, and run `archon update` again (an update run under a hold it did not set keeps that hold). If it already moved, the report prints what is left to run as one block (the dependency install, `brew upgrade` again when it did not pass, or the plugin commands, each check that did not pass, the wake job's definition upgrade, the wake job's status), and on a quick-installer install a second block that goes back to the old version (the old binary back over the executable, then the plugins at its version). Each block runs its commands in order and stops at the first that fails: an `&&` chain in sh, and in PowerShell a script block that stops on a cmdlet's error or a nonzero exit code. Withdraw the hold only once each passes, and only once `workflow wake schedule status` says the job's own watch passed a wake on this archon; the report prints the withdrawal, too, as a block that runs in the update's directory, because the CLI reads its project's settings, `DATABASE_URL` included, from where it runs. `archon update` never restarts `archon serve` or an archon process you started by hand, such as `workflow wake --watch`; it names them so you can restart them.

With `--json` the pages are in the report's `upgrading` field: `{ "status": "read", "pages": [{ "version", "url" }] }`, with an empty list when the update crosses none, or `{ "status": "unavailable", "reason" }` when they could not be looked up. It is `null` when the update stopped before it had a target.

On a Docker install, `archon update` does not open the install and changes nothing. It prints the commands that update it, from [Updating Archon](/getting-started/updating/#docker), for both Compose and a container started with `docker run`, and the upgrading pages between the running version and the latest release, in the same `upgrading` field. Archon's image is recognised by `ARCHON_INSTALL_KIND=docker`, which its Dockerfile sets.

```bash
archon update --dry-run                                   # print the plan; change nothing installed (Homebrew still runs brew update)
archon update                                             # source: the upstream of the checkout's branch; quick installer: the latest release; Homebrew: the formula's version after brew update
git fetch origin main && archon update --ref origin/main  # source: another commit
archon update --ref v0.20.0                               # quick installer: a named release
```

| Option | Effect |
|---|---|
| `--dry-run` | Print the plan; no download and no write. Source: it reads the upstream from its remote as a run does, and leaves no ref or object in the checkout. Homebrew: it runs `brew update` as a run does, which refreshes Homebrew's formula data and changes nothing installed |
| `--ref <ref>` | Source: a commit the checkout knows to move to; default: the upstream of the checkout's branch, read from its remote. Quick installer: a release tag; default: the latest release. Homebrew: refused |
| `--backup-dir <dir>` | Where the backup goes. Default: `<home>-backups`, beside the home (`~/.archon-backups` for `~/.archon`), so deleting the home does not delete it. A directory inside the home is refused |
| `--database-backed-up` | PostgreSQL: you took a backup with `pg_dump` or your provider; the update cannot take one |
| `--wait-minutes <n>` | How long to wait for live runs to end. Default: 60 |
| `--workflow-source <path>` | Also validate the workflows of this pack source |
| `--json` | Print the report as one JSON object |

It exits 0 when the install was updated and every step passed, or was already at the target (on Homebrew, with no hold set), and 1 otherwise. With `--json` the report has `ok`, `dryRun`, `installKind`, `from` and `target` (commits on a source install, versions on a quick-installer install, and on a Homebrew install keg versions, `<version>` or `<version>_<revision>`), `targetRef` (the ref or upstream, or the release tag), `hold` (`before`, `setByThisUpdate` and `withdrawnByThisUpdate`), `steps` (each with `name`, `status` of `done`, `failed`, `skipped` or `planned`, `summary`, and for a command the tail of its output as `output`), `restart` (`{ "kind": "serve", "pid", "port" }` for a running server, and always `{ "kind": "hand-started" }` for the archon processes you started yourself) and `message`. A source install's report adds `checkout`; a quick-installer install's adds `executable` and `previous` (where the old binary is kept, `null` until the swap); a Homebrew install's adds `executable` (`<prefix>/bin/archon`) and `formula`. Once the code moved and the update stopped, or a Homebrew install is at the target under a hold, `recovery` holds the blocks the message prints, as data: `retry` and `back` (`null` on a source or Homebrew install), each an ordered list of `{ "argv", "cwd" }` (every step names its directory), with `"kind": "cmdlet"` on a PowerShell cmdlet step; it is `null` otherwise. On a Docker install it has `ok: false`, `installKind`, `instead` (the commands to run) and `message`. The report is printed only.

### `telemetry`

- `telemetry status` shows whether anonymous telemetry is enabled, the opt-out reason if not, the install UUID, the PostHog host and the key source. Use it to confirm that an opt-out such as `DO_NOT_TRACK=1`, `ARCHON_TELEMETRY_DISABLED=1`, `CI=true` or `POSTHOG_API_KEY=off` is picked up. It never creates a `telemetry-id` file while you are opted out.
- `telemetry reset` rotates the anonymous install UUID in `ARCHON_HOME/telemetry-id`. The old ID is overwritten and cannot be recovered. It exits 1 when the file cannot be written.
- `telemetry no-match` records an agent's decision that the user asked for work and no available workflow fits. Chat agents on CLI-channel providers call this command; native-tool chats record no no-match decision. It emits the anonymous `workflow_no_match` event, respects opt-out and launches nothing. Ordinary questions and missing project or input details are not no-match decisions.

## Workflows

### `workflow list [name]`

List workflows available in the target directory, or inspect one workflow by name.

```bash
# Compact discovery output
archon workflow list --cwd /path/to/repo

# Machine-readable output for scripting
archon workflow list --cwd /path/to/repo --json

# Exact, untouched description for one candidate
archon workflow list sdlc-review --full --json
```

Discovers flat, one-level grouped, and `<pack>/[<group>/]<workflow>/` packaged layouts from `.archon/workflows/` and `~/.archon/workflows/`, plus bundled defaults. See [Global Workflows](/guides/global-workflows/).

The default output is a compact discovery view. Descriptions of at most 160 Unicode code points are returned unchanged. Longer descriptions are whitespace-normalized and reduced to their first sentence when it fits, or to preview content of at most 160 code points at a word boundary. Human-readable output appends ` [truncated]` after a shortened description. JSON keeps the description text separate from its truncation state: `descriptionTruncated` is `true` when content was omitted. Fetch the full description before choosing or launching a workflow when that field is `true`.

The optional `name` resolves like a run does (see [Workflow name matching](#workflow-name-matching)). A name without an exact match fails with suggestions instead of choosing a workflow.

`--full` returns exact authored descriptions; give it a `name` to see one workflow's full detail. With `--json`, the output is `{ "workflows": [...], "errors": [...] }`, and `--full` sets every `descriptionTruncated` to `false`. Optional fields (`provider`, `model`, `effort`, `webSearchMode`, `parseWarnings`, `deprecated`) are omitted when a workflow does not set them. `deprecated` carries the deprecation message of the workflow's pack, or of the workflow itself; the human-readable list prints it as a `Deprecated:` line. Each `parseWarnings` entry names a key the engine dropped or deprecated, where it was found and what to write instead; see [Unknown keys](/reference/workflow-language/#unknown-keys-are-reported-not-rejected). Discovery errors remain in the top-level `errors` array when a name filters the workflow list. If the exact workflow name is missing, the failure envelope is `{ "ok": false, "error": "...", "errors": [...] }`, retaining errors found during the same discovery.

### `workflow test`

Replay the dry-run fixtures declared next to a workflow. A fixture is a `<name>.stubs.yaml` file in the `fixtures/` folder beside the workflow YAML. `workflow test` never creates a run or contacts a provider; [Build your first workflow](/getting-started/first-workflow/#keep-the-routes-as-fixtures) walks through writing them.

```bash
archon workflow test                     # every fixture in scope
archon workflow test build-change        # one workflow, by name
archon workflow test .archon/workflows/my-team   # a workflow folder or pack, by path
archon workflow test build-change --json
```

Without a target, it checks the fixtures of the project's workflows and your home workflows. On a Docker or source install it also checks those of the packs Archon ships, unless bundled workflows are turned off.

A relative path resolves from the invoking directory before the repository root. Every key in a fixture other than the two reserved keys is a node stub, exactly what `workflow dry-run --stubs` accepts. The reserved keys are:

| Key | Meaning |
| --- | --- |
| `fixture.expect` | Simulation outcome: `completed` (the default), `failed`, `paused` or `cancelled` |
| `fixture.authored` | Optional authored outcome expectation: `succeeded` or `failed` for a boolean outcome, or the value of a named one. A mismatch or an undeclared outcome fails the fixture |
| `fixture.fail-node` | Required when `expect: failed`. A node id, or a list naming the exact failed set (a loop body failure is the node and its group) |
| `fixture.reached` | Nodes that must complete or be stubbed |
| `fixture.inputs` | Values for the workflow's declared inputs |
| `fixture.resolved-text-contains` | Map of node id to a fragment that must appear in that node's resolved text |
| `fixture.session-continues` | Map of node id to the session that `context: { resume }` node's first reached turn continues: its named source, a newer upstream resumer, or a completed loop group's export as `<group>__archon_resume__<source>` |
| `fixture.iteration-stubs` | Map of node id to a nonempty array of outputs, selected by local loop iteration; the final entry repeats |
| `exec-code` | `true` executes unstubbed `bash:`/`script:` bodies and declared loop `until_bash` probes in a scratch worktree of `HEAD` |

For a review that rejects its first round and accepts its second, keep iteration data in the reserved `fixture` block:

```yaml
fixture:
  expect: completed
  reached: [verdict, rounds, after]
  iteration-stubs:
    verdict:
      - { done: false, note: revise }
      - { done: true, note: accepted }
exec-code: true
after: received
```

Pair this with the [multi-iteration loop example](/guides/loop-nodes/#dry-run-loop-fixtures).
Each selected entry must satisfy the reached node's `output_format`. A node cannot have both a static stub and an iteration sequence. Ordinary outputs such as `results: [one, two]` and `wrapper: { iterations: [one, two] }` keep their literal meaning; a sequence entry may itself be an array.

Selection uses the innermost loop's iteration number, not the number of times the node ran. A skipped second round does not consume a third-round value early. Nested loops restart at entry 1 on each invocation; outside a loop, entry 1 is used. The final entry repeats after the sequence ends, and unused sequence ids are reported like unused static stubs. Sequences are fixture metadata, not a format for plain `--stubs` files or generated scaffolds.

| Fixture execution | Loop `until_bash` behavior |
| --- | --- |
| `exec-code: true` | Executes after successful iteration work unless a field/signal already completes the loop. Exit 0 completes; numeric nonzero continues |
| `exec-code: false` or omitted | Does not execute the probe; preserves assumed first-iteration completion when field/signal channels do not complete |

An authored body stub suppresses that body's execution, not an enabled loop probe. Generated defaults and tolerated missing stubs cannot fabricate probe success. Never-met probes stop at exactly `max_iterations`: default/explicit `on_exhausted: fail` fails, while `on_exhausted: complete` returns the last output and reports exhaustion without changing its shape. Probe reference, provisioning, timeout or signal failures, and a generated verdict standing in for an authored one, fail immediately, even with opted-in exhaustion completion. Such a failure stops the whole run, parallel interactive peers included, and no fixture expectation matches it, `expect: failed` and `expect: cancelled` included. Executed probes require current output references to resolve, including composed inputs; an authored `if_skipped` fallback remains supported. They default to a 300000 ms (five-minute) deadline when the node omits `timeout`. Probes with authored or executed outputs receive fresh typed-artifact and node-outcome listing files under disposable run storage. Generated previous text and observation paths are withheld from the subprocess environment (`LOOP_PREV_OUTPUT` is unset, not empty); direct references to generated data fail. Dry-run `$DOCS_DIR` currently uses `docs/` under the execution checkout regardless of `docs.path`; see the [variable reference](/reference/variables/#workflow-variables).

The scratch worktree keeps ordinary checkout-relative writes away from the caller's checkout; it is not a security sandbox. Trusted code inherits host access and can affect external paths or services. No provider call or live workflow run is created.

The command exits 0 when every fixture passes, including when none are declared. It exits 1 when a fixture fails, a workflow cannot load, or a named target has no fixtures. `--json` prints `{ results, passed, failed, errors }`. Each result can include `nodeFailures: [{ nodeId, reason }]` with the failed nodes' diagnostics. This field can be present when the fixture passes because it correctly expects a node to fail; `failureReason` describes a fixture verdict failure and can be absent in that case.

A failed fixture also prints a per-node trace under `trace:`, the status lines `workflow dry-run` prints: each node stubbed, completed, skipped with its reason, paused or failed. With `--json` the failed result carries the same entries as `trace: [{ nodeId, nodeType, state, iteration?, reason? }]`. The trace carries no resolved text, outputs or skip conditions; a failed node's diagnostic stays in `nodeFailures`. A passing fixture prints no trace and its JSON has no `trace` field. The trace needs no configured provider.

Fixtures with `exec-code: true` receive the same environment as [executable dry runs](#workflow-dry-run-name): inherited process values, file-configured `env`, then registered-project environment values, with later sources winning. Environment lookup happens only for executable fixtures. If lookup fails, that fixture fails with the lookup error; independent stub fixtures still run and workflow-load errors remain in the report.

### `workflow types`

Generate TypeScript from the [`output_format`](/reference/workflow-language/#typescript-for-output_format) of a workflow's nodes, so scripts read node outputs through generated types instead of restating each schema by hand. The file holds, for every node that declares `output_format`, its output type (`NodeOutput<'<workflow>', '<node>'>`) and, for every `enum` in those schemas, its values as an `as const` tuple (`OUTPUT_ENUMS`). It contains no imports.

```bash
archon workflow types my-team                          # a pack of this project, by name
archon workflow types .archon/workflows/my-team        # the same pack, by directory path
archon workflow types my-team --check                  # write nothing; exit 1 when stale
archon workflow types build-change --out src/build-change.gen.ts   # one workflow
```

| Target | Written to |
| --- | --- |
| A pack: its name under `.archon/workflows/`, or its directory path | `<pack>/.shared/outputs.generated.ts`, unless `--out` names another file |
| One workflow: its name, its YAML file, or its folder | The `--out` file, which is required |

A relative path target and `--out` resolve from the invoking directory. A workflow file can live anywhere, inside or outside the project. A name resolves in the project's `.archon/workflows/` only; bundled, global and installed workflows are not targets. The generated file's header names the command that regenerates it, with paths relative to the project root.

| Flag | Effect |
| --- | --- |
| `--out <file>` | The file to write |
| `--check` | Compare instead of writing. Exits 1 naming the file when it is missing or its content differs. CRLF line endings in the file are read as LF, so a checkout that converts line endings stays current |
| `--json` | Print `{ ok, path, status, workflows, nodes }`; `status` is `written`, `unchanged`, `current` or `stale` |

Output is deterministic: workflows sorted by name, nodes and fields in YAML order. The command exits 1 without writing when a workflow of the pack does not load, when no node declares `output_format`, or when a schema uses a keyword the generator cannot state as a type; that error names the workflow, the node and the keyword. See [the supported keywords](/reference/workflow-language/#typescript-for-output_format).

### `script types`

Print the TypeScript declaration of `archon:script`, the module Archon provides to every Bun `script:` node. It declares the module's functions and the request and result type of every forge operation, so an editor or `tsc` checks a pack's scripts with no `node_modules`. See [The script API](/guides/script-nodes/#the-script-api).

```bash
archon script types                                   # print the declaration
archon script types --out types/archon-script.d.ts    # write it to a file
archon script types --out types/archon-script.d.ts --check   # write nothing; exit 1 when stale
```

| Flag | Effect |
| --- | --- |
| `--out <file>` | The file to write, relative to the invoking directory. Without it the declaration goes to stdout |
| `--check` | Compare instead of writing. Exits 1 naming the file when it is missing or its content differs. Needs `--out` |
| `--json` | Print `{ ok, path, status }`; `status` is `written`, `unchanged`, `current` or `stale`. Needs `--out` |

The declaration is embedded in Archon and describes the module that version provides. Write the file again after an upgrade.

### `script preload`

Write the preload file that provides `archon:script`, so a workflow script or its tests run outside a run. It is the file Archon passes to every Bun `script:` node, and it needs nothing else: the module's source is inside it. See [The script API](/guides/script-nodes/#the-script-api).

```bash
archon script preload --out test/archon-script.preload.ts           # write it
archon script preload --out test/archon-script.preload.ts --check   # write nothing; exit 1 when stale
bun --preload ./test/archon-script.preload.ts scripts/triage.ts     # run a script with it
```

| Flag | Effect |
| --- | --- |
| `--out <file>` | The file to write, relative to the invoking directory. Required |
| `--check` | Compare instead of writing. Exits 1 naming the file when it is missing or its content differs |
| `--json` | Print `{ ok, path, status }`; `status` is `written`, `unchanged`, `current` or `stale` |

The file is written with LF line endings on every platform, and describes the Archon that wrote it: write it again after an upgrade.

### `workflow run`

Start a run through the `runStart` operation, as the console, [`POST /api/run/start`](/reference/api/#start-a-run) and chat do, then follow it to its end. The message is optional; the workflow reads it as `$ARGUMENTS`.

```bash
# Start a run in a registered project and follow it
archon workflow run --workflow investigate --project my-app \
  --message "Why does the export job time out?"

# Work in a worktree on a named branch
archon workflow run --workflow build-change --project my-app --branch feature-x --message "Add caching"

# Supply a workflow's declared inputs (one flag per input)
archon workflow run --workflow review-block --project my-app \
  --input diff="$(git diff)" --input style=terse --message "focus on the auth changes"

# Supply a large input from a file
archon workflow run --workflow review-block --project my-app \
  --input-file diff=changes.diff --message "focus on the auth changes"

# Rebind only the large tier for this run
archon workflow run --workflow issue-to-pr --project my-app \
  --model large=openai/gpt-5.6 --message "fix #2481"

# Load a saved sparse layer, then replace only its large tier for this run
archon workflow run --workflow issue-to-pr --project my-app \
  --config ./config.minimax.yaml --model large=openai/gpt-5.6 --message "fix #2482"

# Return at once with the run id, then wait for the run elsewhere
archon workflow run --workflow investigate --project my-app --no-follow --json
archon workflow wait <run-id>

# Continue the exact estate left by an ended run
archon workflow run --workflow build-change --project my-app \
  --adopt 6d5066ca-47b4-4ee8-8d1d-2f3db8039190 --message "finish the delivery"
```

`--project` names a registered project by id, name or key (`archon project list` shows them); register one with [`project add`](#project-add). The run works in that project's registered checkout, not in the directory the command runs in. A relative `--config` or `--input-file` path resolves from the directory the command runs in (or `--cwd`): the CLI reads the file and the start carries its content. The start runs as the CLI's user, `ARCHON_USER_ID`, else `$USER`; with neither set, it is refused.

**What it does.** The start is recorded for this install's trigger host, which admits it, queues it or refuses it, as it does every start. The CLI then drains that host, so an admitted run starts at once in a detached background executor, and the command follows it: it prints the run's transcript as text, as [`workflow logs <run-id> --follow --format text`](#workflow-logs) does, until the run ends or waits for an operator. A run paused on a time, event or usage-limit wait, or on its child runs, has not ended, and following goes on; nor has a paused run [asked to stop](#workflow-cancel), which is followed until it is recorded `cancelled`. For a usage-limit wait the command prints, on stderr, what [`workflow get`](#workflow-get) says of it: which credential ran out and how to switch it, when the failure recorded one. When a time, event or usage-limit wait comes due, the follower starts a detached [`workflow wake`](#workflow-wake) pass, so the run continues on a machine with no wake job. If that pass is refused, for example because the run's resource is full, the run stays paused and the engine records when it may be tried again, about a minute later; the follower then starts another pass, and so on until the run continues. While other runs keep the run out of its resource it also prints, once per such wait and on stderr, what `workflow get` says of it: which resource, which runs hold it or which earlier paused run goes first, and when the run may be tried again. A usage-limit wait also comes due before its reset when you [switch the default](/getting-started/ai-assistants/#which-credential-a-run-spends) to another credential: the follower starts a pass within a few seconds of the switch, and tries again in the same way if it is refused.

| Exit | When |
|------|------|
| `0` | The run completed, its own `cancel:` node ended it, or it waits for an operator. For a run its `cancel:` node ended, the last line is `Ended by the workflow at node '<id>': <reason>`; for a wait, it names the wait, as [`workflow wait`](#workflow-wait) does. |
| `1` | The run failed, or was cancelled by anything but its own `cancel:` node. The last line names `archon workflow get <run-id>`; when start refused the run in preflight, such as for a credential, an effort its model does not offer, an item's landing branch that is missing from the remote, cannot be read, is unclear from the item's records, or cannot be used by a run that works in place, or a base branch that changed while the start waited, the refusal's message comes before it. Also a usage error, or a waiting start that was withdrawn, skipped or refused, or stopped reading, before it ran; the last line then says which. A refused start instead ends with its reason, what starts it again and the `archon trigger inspect` that shows it. |
| `2` | `runStart` refused the start: an unknown project or workflow, missing or undeclared inputs, a run `--adopt` or `--supersedes` cannot continue, no CLI user, a refusal from preparation or admission (`refused`), a recorded start that did not begin because a fault stopped its preparation (`start_not_prepared`, see [below](#a-start-that-was-not-prepared)), or a recorded start that does not read (`start_unreadable`). The refusal's message is the last line; under `--json` it is `{ "ok": false, "refusal": { "code", "message" } }`. The codes are those [`POST /api/run/start`](/reference/api/#runs) answers. |
| `130` | Ctrl-C stopped following. |

A follow also ends with exit `1` when the process of the run, or of the sub-run it waits on, is gone, by the rule [`workflow wait`](#workflow-wait) uses for `owner_lost`. The last lines name that run and the commands that continue or end it. The run is left as it is.

Ctrl-C only stops following: it cancels and withdraws nothing. The command says what it leaves behind and prints the command for it:

| Left behind | Command |
|-------------|---------|
| A running run | `archon workflow cancel --run <run-id>` |
| A paused run | `archon workflow abandon --run <run-id>`. When a server or foreground process still executes the run, abandon refuses and names what ends it. |
| A run already [asked to stop](#workflow-cancel) | `archon workflow get <run-id>` |
| A start still queued | `archon trigger withdraw --request <request-id>` |
| A start no drain has prepared yet, or [sent back](#workflow-run) to be prepared again | `archon trigger inspect <receipt-id>` |

A shell timeout likewise kills only the follower, so read [`workflow get <run-id>`](#workflow-get) for the run's real status.

When the completed run's end caused a start that was refused at its [start limit](/guides/workflow-triggers/#limit-how-often-a-stage-starts-on-an-item) or before launch, the command also prints that refusal, under `Its next stage was refused:`, as the run's record: a limit with how many of its starts were used and `archon trigger inspect <receipt-id>`, and for a start refused before launch the refused workflow, its binding, the reason, its fix, and what its refusal recorded moves it on, [`archon trigger retry --receipt <receipt-id> --binding <binding-id>`](#trigger) once that is fixed or, when retry does not apply, the route that works, with `archon trigger inspect <receipt-id>`; the item is then [`stopped`](/guides/workflow-triggers/#when-nothing-follows-a-run). The exit status stays `0`: the run itself completed. A start that a later drain by another process refuses is recorded on the run too; [`workflow get <run-id>`](#workflow-get) and the item show it.

**Without following.** `--no-follow` returns once the start is admitted or queued and prints it. `--json` does the same and prints `{ "ok": true, "receiptId", "workflowName", "status", "runId", "start" }`: `status` is `admitted`, `queued` or `pending` (not prepared yet), and `runId` is the run once it is admitted or queued. A queued start has no run and no logs yet: the text says what it waits for, and [`workflow get <run-id>`](#workflow-get) says so until it is admitted. Follow the run with [`workflow logs <run-id> --follow`](#workflow-logs), or wait for its next end or pause with [`workflow wait <run-id>`](#workflow-wait); both first wait for a queued start to be admitted. A run started this way that pauses on a time or event wait continues only through a pass of [`workflow wake`](#workflow-wake): the install's wake job, `archon serve`, or one you run.

**Queued starts.** When another run holds the run's resource slot, its checkout or its item ([one run of a workflow per item](/guides/workflow-triggers/#one-run-of-a-workflow-per-item)), the start is queued and admitted once the holder ends; `workflow run` follows it from the queue. A drain can send a queued start back to be prepared again: when the worktree its branch names was promised to another start meanwhile, or when the [trigger file](/guides/workflow-triggers/) of a start a run caused changed. It then goes on under a new id. `workflow run` says so on stderr and keeps following it, and the by-id commands on the old id ([`get`](#workflow-get), [`wait`](#workflow-wait), [`logs`](#workflow-logs), [`artifacts`](#workflow-artifacts)) answer for the start as it stands now. `--no-queue` refuses such a start instead and withdraws its queued request (exit `2`, `refused`). `archon workflow runs --item <key>` lists queued starts, and `archon trigger withdraw --request <request-id>` withdraws one; the receipt the start printed works too, also while a hold keeps it. See [Workflows that declare a resource](/guides/workflow-triggers/#workflows-that-declare-a-resource) for where a resource's capacity comes from.

**Flags:**

| Flag | Effect |
|------|--------|
| `--workflow <name>` | The workflow to start, by its exact name; see [Workflow name matching](#workflow-name-matching). Required. |
| `--project <project>` | The registered project to start it in, by id, name or key. Required. |
| `--item <key>` | Name the [item](#items) this run belongs to, in the selected project. Without it, a run started with `--adopt` or `--supersedes` belongs to the item of the run it continues. |
| `--message <text>` | The run's message, which the workflow reads as `$ARGUMENTS`. |
| `--input <name>=<value>` | Supply one value for the workflow's declared `inputs:`. **Repeat the flag per input.** Splits on the first `=`, so the value may itself contain `=`; `--input name=` supplies an empty string. Omitted inputs take their declared `default:`. A missing **required** input (`missing_inputs`) or an **undeclared** name (`refused`) is refused before any worktree, clone, or AI cost. A continuation (`workflow resume`, `answer`) keeps the inputs recorded on the run. A value that looks like a path stays that string; for a large value, use `--input-file`. See [Running a workflow that declares inputs](/reference/workflow-language/#running-a-workflow-that-declares-inputs). |
| `--input-file <name>=<path>` | Supply one declared input from a file. **Repeat the flag per input.** The value is the file's exact contents read as UTF-8, trailing newline included (unlike `$(cat file)`), and the run records it exactly as it would record the same value given with `--input`. The CLI reads the file before it records the start, so the file may be removed as soon as the command returns. A missing or unreadable file is a usage error naming the flag and the path. Use it for a large value: on Linux a single command-line argument over 128 KiB fails with "Argument list too long", and an argument shows in process listings and shell history. `trigger fire --inputs <file>` takes a different shape on purpose: one JSON object of event inputs that the binding maps onto its workflow, not the workflow's declared inputs. |
| `--config <path>` | Load one sparse run config layer, from a YAML or JSON file, for this run. Values in it override persistent config and user AI preferences; explicit `--model` flags then replace only their named bindings. The layer is sealed with the start, so later file edits cannot change it, and a continuation restores the sealed layer. On an [item](#items), the layer becomes the item's run config: later starts on the item that name none run on it. A start on an item given neither `--config` nor `--config-from-run` runs on the config the item records. See [Per-run config files](#per-run-config-files). |
| `--config-from-run <run-id>` | Start this run with the run config layer the named run of the project, by id or id prefix, was started with, as if its `--config` file were passed again. A run started without one contributes nothing, so the new run uses the install's config alone. Use it when one workflow launches another to continue the same work, so the continuation keeps the provider configuration it started on. On an item, it becomes the item's run config, as `--config` does. Exclusive with `--config`. |
| `--model <name>=<spec>` | Rebind one `small`, `medium`, `large`, or `@alias` for this run. **Repeat the flag per binding.** An Archon agent prefix selects that agent (`codex/gpt-6.1-sol`); another valid vendor/model ref selects Pi (`openai/gpt-5.6`); an unqualified model keeps the binding's current provider, so binding an `@alias` no config defines (one a workflow's model preference list names, such as `@reviewer`) needs a prefixed model, a tier, or another alias; a tier or alias RHS copies that preset. Unspecified names keep their user → repo → global → built-in values. Literal `model:` pins and nodes that never reference the rebound name do not change. There is no run-wide `--provider`. A resume keeps the run's own bindings. |
| `--branch <name>` | Branch name for the worktree; reuses a healthy active worktree registered in Archon for the project and branch, whichever start created it, or a usable checkout at the configured target path. If another path holds the branch and was not reused, check for a live Archon run before freeing it and retrying. A worktree created for a named branch is never removed when the run ends; `isolation cleanup --merged` removes it. See [Where the run executes](#where-the-run-executes). |
| `--from <ref>` | Start point for the new worktree only. An existing worktree whose history lacks it is refused, not reused; see [Where the run executes](#where-the-run-executes). Unlike `--base`, it does not change the PR target. |
| `--base <branch>` | Per-dispatch base override, inherited by fresh shared-checkout children. Sets **both** the worktree cut-from **and** the PR target (`$BASE_BRANCH`), and outranks the item's [landing branch](#landing), `worktree.baseBranch` in config and the codebase default; see [Base branch precedence](#base-branch-precedence) below. The branch **must already exist on the remote** (in a repository with no remote, as a local branch); a missing one is a hard error, not a fallback. Combine with `--from` to drive the two separately. Rejected with `--no-worktree`, for folder projects, and for workflows pinning `worktree.enabled: false`. To change the project's stored base branch, use [`project set --base-branch`](#project-set). |
| `--no-worktree` | Run directly in the project's checkout, without isolation. Cannot be combined with `--branch`, `--from` or `--base`. |
| `--container` | Run a **folder project** inside an overlay-isolated Docker container instead of in place (writes land in an overlay, not the live root, until the run's [write-back attention wait](/guides/container-isolation/#running) is answered `apply` and the run resumes). Folder-only; a repo project refuses it. Requires the runner image (`bun run build:runner-image`); a host that cannot reach Docker, or lacks the image, refuses the start (`refused`, reason `container_unavailable`). Normal pauses `docker stop` the container; `workflow answer --ref` records the decision, and `workflow resume` rediscovers and restarts it after resume admission. Failed resume setup marks the run failed. Failed setup or suspension can leave its container running and consuming resources; see [Pause economics](/guides/container-isolation/#pause-economics). See the [Container isolation guide](/guides/container-isolation/) and [configuration](/reference/configuration/#container-isolation-folder-projects). |
| `--adopt <run-id>` | Start a new run adopting an ended run's estate, with `adopted_from_run_id` provenance and `$ADOPTED_RUN_DIR` access. Reuse its recorded worktree when it survives, or check out its surviving branch in a new worktree. If the prior run explicitly released its clean worktree and no branch survives, fall back to `fresh-worktree` instead of promising the exact prior checkout. While another live run holds the reused worktree, a workflow that writes to its checkout does not start in it; one that declares `mutates_checkout: false` runs beside the holder. Inherits its recorded AI configuration; conflicting AI config or model overrides are refused. Takes no `--branch`, `--from`, `--base`, `--no-worktree` or `--container`. For repository adoption, a workflow that disables worktrees has no worktree or branch estate to inherit, so the run is refused: drop the adoption or choose a worktree-isolated workflow. Folder projects adopt in place for provenance and artifact references even when `worktree.enabled` is false. A unique run-id prefix resolves within the project; a run that cannot be continued (unknown, ambiguous, still live, or its checkout gone) is refused as `continuation_refused`. Adoption never infers a run from workflow name or prompt text. |
| `--supersedes <run-id>` | Start in a fresh estate while recording that this run replaces an ended prior run, by full id or unique prefix within the project. Unlike `--adopt`, it inherits no checkout, and the two cannot be combined. When it names the same workflow as the superseded run, it starts from the inputs that run recorded: each `--input` or `--input-file` replaces the input it names and adds one the record lacks, so a rerun that changes one input passes only that one. When it names a different workflow, it takes only the inputs typed for it. To start a stopped run again from its record alone, with its workflow, message, inputs, definitions source, item and checkout hand-off, use [`workflow restart`](#workflow-restart). |
| `--conversation <id>` | Record the run on this Archon conversation, named by its record id: the `id` field that [`GET /api/conversations`](/reference/api/#create-a-conversation) lists, not its platform id (`platform_conversation_id`). No CLI command lists conversations. The run keeps its messages there, its `persist_session` nodes use that conversation's [scope](/reference/workflow-language/#scope), and when a server runs the start it streams into that conversation on its platform: in web chat through a hidden worker conversation whose progress and result show in the chat. Without `--branch`, `--from`, `--base` or `--no-worktree`, the run works in the worktree the conversation is bound to while it has one, and the worktree a run gets is bound to its conversation. A conversation that does not exist, or that you cannot reach, is refused (`not_permitted`). Without it the run belongs to no conversation. |
| `--no-follow` | Return once the start is admitted or queued, instead of following the run to its end. |
| `--no-queue` | Refuse the start, rather than queue it, when another run holds its slot, checkout or item. |
| `--data-file <path\|->` | In place of the flags above: the input as one JSON object, from a file or stdin (`-`), with the input names in camelCase (`workflow`, `project`, `inputs`, `configFromRun`, `noWorktree` and the rest). `inputs` and `model` are objects; `config` is an inline config layer, not a path. `pullRequest` (`{ "repo": { "host", "path" }, "number" }`), which has no flag, starts the run in a worktree of its own detached at that pull request's head; it takes none of `branch`, `from`, `base`, `noWorktree`, `container` or `adopt`. |
| `--json` | Print the start, or the refusal, as one JSON line, without following. |

A start from inside a run's node, on a checkout that run or one of its ancestors holds, queues until that run ends; followed, it would wait for itself. To run a workflow inside a run, use a `workflow:` node.

#### Where the run executes

By default, a run:

- creates a worktree on a generated branch, `archon/task-<workflow>-<run id>` (identifiers longer than 50 slug characters use a shortened prefix and a digest of the full identifier), so starts of one workflow at the same instant each get their own branch and worktree;
- reads its workflows, commands, scripts, pack settings and `.archon/config.yaml` from the base branch as fetched now, with the uncommitted and gitignored files of the project's registered checkout on top, and cuts the worktree from that same commit. A local edit applies to the run without entering the worktree; changes committed on the checkout's own branch do not. A file changed both locally and on the base branch refuses the run. See [Where a run reads `.archon/config.yaml`](/reference/configuration/#where-a-run-reads-archonconfigyaml).

With `--branch <name>`:

- Archon first looks for a healthy active task worktree registered for that project and branch. It reuses the registered path without advancing it, even if it differs from the configured target.
- Without a healthy registration, worktree creation uses `~/.archon/workspaces/<owner>/<repo>/worktrees/<name>/` (or the repo-local path `worktree.path` configures). A usable existing checkout at that target path is reused without advancing it.
- Before either reuse path, Archon verifies the checkout is on the requested branch. A different branch or detached HEAD fails with the requested branch, actual branch, and checkout path, leaving the checkout unchanged.
- If no healthy active task registration was reused and another path holds the branch, the run fails with `branch_checked_out`, naming the holder, whether or not it is registered in Archon. Check whether a live Archon run still needs that checkout before freeing the branch. Once it is safe, preserve its changes, then detach it with `git -C <holder-path> switch --detach` or remove it before retrying.
- If the branch already exists but no worktree holds it, checks it out at its current head: the local branch, or `<remote>/<branch>` when that contains the local branch (the local branch is fast-forwarded to it). It never resets an existing branch to the base.
- Fails before any work if the local branch and `<remote>/<branch>` have diverged. Reconcile them, or delete the local branch to start from the remote one.
- To start fresh from the base, delete the branch (`git branch -D <name>`, and the remote branch if there is one) or choose another name.
- If a new worktree must be created, `--from` is rejected when the branch already exists, locally or on the remote. Reusing an existing worktree, registered or found at the target path, leaves its checkout unchanged, so `--from` must already be in its history: its HEAD or an ancestor of it. `--from` resolves in the repository, as it does on creation, so `--from HEAD` means the repository's HEAD, not the worktree's. Otherwise the run is refused before it starts, naming the worktree, its base (where its history meets `--from`, or that they share none) and the requested start point, and nothing is changed. Omit `--from` to continue in the worktree, or remove the worktree and delete the branch to start fresh from `--from`.

`--no-worktree` runs in the project's checkout with no isolation and cannot be combined with `--branch`, `--from` or `--base`.

#### Per-run config files

New runs record the resolved assistant, provider defaults, tiers, aliases, and model bindings at launch preparation, reading `.archon/config.yaml` from the project's registered checkout, including uncommitted and gitignored edits. See [Where a run reads `.archon/config.yaml`](/reference/configuration/#where-a-run-reads-archonconfigyaml). Resume and continuation reuse them even after config or user AI preferences change. New child runs inherit the parent's recorded AI base; existing children keep their own record. Adoption inherits the prior run's recorded AI policy, while supersession prepares fresh policy. Adoption of a recorded run rejects new `--model` bindings and AI fields in `--config`; non-AI fields remain allowed. Older runs without this record keep today's current-config resolution.

Credentials are checked freshly and are excluded from the AI record. Provider-native settings and guidance remain live, including Claude setting sources, provider binary paths, and Codex search and additional directories. Process-owned Pi environment and concurrency settings and non-AI runtime settings also remain live. Workflow source selection still controls the graph and scripts separately from this AI policy.

A run config is an ordinary YAML file selected explicitly for one invocation. It is useful for reusable choices such as `config.minimax.yaml`, but it is not a registered profile and does not change `.archon/config.yaml`.

```yaml
# config.minimax.yaml
tiers:
  large: { provider: pi, model: minimax/MiniMax-M3 }
env:
  BENCH_MODE: "1"
```

The layer is sparse: omitted settings keep their normal lower-layer values. In `--config ./config.minimax.yaml --model large=openai/gpt-5.6`, only `large` is replaced by the flag; `small`, `medium`, aliases, and every other omitted setting still fall through. See [Run-scoped configuration](/reference/configuration/#run-scoped-configuration) for the supported keys and fail-fast exclusions.

#### Base branch precedence

"Base branch" means two things, and by default one flag sets both: the **cut-from**
(the commit a new worktree's branch starts at) and the **PR target** (`$BASE_BRANCH`, which
bash nodes pass to `gh pr create --base`). Five sources can supply it, highest first:

| Precedence | Source | Scope |
|------------|--------|-------|
| 1 | `--base <branch>` | one dispatch |
| 2 | The item's [landing branch](#landing): its own, else that of the nearest item it is `part_of` | every fresh run on the item |
| 3 | `worktree.baseBranch` in `.archon/config.yaml` | the repo |
| 4 | The registered codebase's stored default branch | the repo |
| 5 | Live symbolic HEAD advertised by the selected remote; with no remote, the checkout's current branch | the repo |

Level 2 applies to a fresh run on an item: `--item <key>`, or the item of the run that
`--supersedes` or `--adopt` names (or `supersedes` or `adopt` on `runStart`, as
`POST /api/run/start` and chat take it), and every [trigger start](/guides/workflow-triggers/#land-an-items-runs-on-its-own-branch)
on an item. A run on no item, or on an item where neither it nor anything it is part of
records a branch, skips it. Levels 3 and 4 are project choices; level 5 is resolved live using `worktree.remote`
or the automatically selected remote. Use `--base` for a different base on one dispatch. New registrations store a branch only when explicitly chosen with `project add --base-branch`.
An unset project branch follows the remote's live HEAD advertisement, including renames;
resolution requires a reachable remote with a known symbolic HEAD and never guesses `main`.
A repository with no remote fetches nothing: its worktree is cut from the local branch
level 1, 3 or 4 names, else from the branch checked out in it, and the run records that
base. A detached HEAD with none of those set is refused. A landing branch (level 2) needs
a remote, so a run on an item that records one is refused there. A later run that reuses
a worktree Archon cut (the same `--branch`, `--adopt`, a trigger lane's `branch` or
hand-off, or a chat conversation's worktree) reports the base that worktree was cut from,
unless `--base` or a landing branch names another. A start that creates a new branch on an
item with a landing branch (`--item`, `--supersedes`, or `runStart`'s `item` or `supersedes`) never reuses a
conversation's worktree: it gets a new one cut from the landing branch. An adoption
(`--adopt`, or `runStart`'s `adopt`) is not cut again: it keeps the surviving worktree or checks out
the adopted run's exact branch, and proposes against the landing branch. An
Archon-managed clone stays on its own branch.
Existing stored branches remain explicit, including values older versions detected from a
local checkout. See [Troubleshooting](/reference/troubleshooting/) to clear a stale choice.

`--base` is the per-dispatch level, which is what makes parallel multi-base
dispatch (epic slices, A/B variants) config-free.

**Scope: isolated children resolve independently.** A `workflow:` node with `isolation: worktree`
creates a worktree for its child run, and that worktree is cut using levels 3--5
only. Parent `--base` and `--from` do **not** change an isolated child's cut-from. A parent
dispatched with `--base release/2.0` still branches its isolated children off the
repo's configured base, and the child's `$BASE_BRANCH` reports that provisioning base.
When reusing an isolated branch without a surviving child run record, its original base
is unavailable: `$BASE_BRANCH` stays unresolved rather than guessing from current config.
A fresh shared-checkout child (`isolation: inherit` or omitted) inherits the parent's
resolved `$BASE_BRANCH`, including a parent `--base` override. Existing child runs keep
their recorded base on resume. See [Choosing the child's
checkout](/reference/workflow-language/#choosing-the-childs-checkout-with-isolation).

**Driving cut-from and PR target separately.** `--from` overrides only the
cut-from, so pairing the two flags splits them:

```bash
# Branch off release/2.0, but open the PR against dev
archon workflow run --workflow build-change --project my-app \
  --from origin/release/2.0 --base dev --message "Backport the fix"
```

`--from` accepts anything git resolves to a commit, so a remote ref such as
`origin/release/2.0` works. Note the sync-before-create step refreshes the
`--base` branch, not the `--from` start point, so pass a remote ref when the local
copy of the start point may be stale.

**Where `--base` is rejected** (rather than half-applied): with `--no-worktree`,
against a [folder project](/guides/multi-repo-projects/),
and against a workflow pinning `worktree.enabled: false`. None of these create a
worktree, so the flag could only move the PR target, which would report a base
no worktree was ever cut from. For the same reason a run on an item with a landing branch
is refused in these cases (and when it runs in a folder project) before it starts, naming
the branch. `--adopt` on such an item continues the adopted run's checkout and proposes
against the landing branch.

**When an existing worktree is adopted** by `--branch` reusing a healthy Archon
registration or a usable checkout at the configured target path, the cut-from is already
fixed, so `--base` or the item's landing branch changes only the PR target. Archon warns,
naming which of the two it was.

**A continuation keeps the base it started with.** A run records its resolved
`$BASE_BRANCH` when it starts, and every continuation of it (`workflow resume`, an answered attention wait, or the automatic resume of a parent whose sub-run finished) reports that
value rather than re-running levels 2--5 against whatever config, items and git say later.
Continuations refuse `--base`, and recording a new landing branch on the item does not move
a run already started. A run started before Archon
recorded this re-resolves through levels 3--5 and logs
`workflow.dispatch_not_recorded_resolving_live` when it does.

#### Continuing an existing estate

Use structured continuation whenever a workflow must work on an existing branch or pull request. If you have the prior run id, `--adopt <run-id>` is the authoritative form. Archon reuses the prior worktree as-is. If the prior worktree is gone, Archon reuses a same-repository checkout already holding that branch, or creates one on the exact local branch. It does not fetch, reset, or synchronize the branch; update it first if the remote advanced.

Every node in the new run uses that selected checkout, including bash/script delivery assertions. A branch name written only in the message is model context; it does not move engine-owned nodes to another checkout.

#### Workflow name matching

`workflow run`, the workflow query commands and the chat adapters require an exact,
case-sensitive workflow name. Use `sdlc-review`, not `review` or `Sdlc-Review`.
Qualified installed names such as `owner/plugin:entrypoint` must also match exactly.
The same rule applies to YAML `workflow:` and `include:` targets, composed fan-outs,
resource starts and run continuation.

On a miss, CLI and chat errors suggest nearby names without selecting one:

```
Workflow 'review' not found.

Did you mean:
  - sdlc-review
  - custom-review
```

#### A start that was not prepared

A fault, such as a file that is busy for a moment, can stop the preparation of a start that is already recorded. `workflow run`, `workflow restart`, `item order` and `trigger retry` then refuse with `start_not_prepared` and exit `2`, in text and under `--json`. The start is kept: do not start it again. The refusal carries `receiptId`, `reason` (the fault, with every secret Archon knows masked) and `retry`:

- `retry.by` says who tries it again: `this_server` (the server that answered, over HTTP, MCP or chat), `running_process` (a wake watch or server that runs on this install), `nothing`, or `unknown` when the records do not say, as for a wake job.
- `retry.command` tries it now: `archon trigger drain --host <host-id>`.
- `retry.wakeWith`, when present, lists the commands that start a waker.

Until a later try gets past the fault, `trigger inspect <receipt-id>` shows it as the binding's `error`, and [attention](/getting-started/operate/) lists the start under its host's `drain_failed`. A start that meets a fault while the command already follows it goes on being followed, with the reason on stderr. When the store takes neither the preparation nor the reason, the command exits `1` and names the receipt to inspect: whether the start began is then not known.

### `workflow try`

Start a run, as [`workflow run`](#workflow-run) does, of a workflow read from a local checkout as it is, instead of from the project's definitions. It takes every `workflow run` flag, plus `--source <dir>`. `--project` and `--source` answer two different questions: what the run acts on, and where the workflow itself is read from. `--source` defaults to the directory the command runs in.

```bash
# Author in ~/dev/archon (uncommitted), run against a clean checkout of another project
archon workflow try --workflow build-change --project archon-target \
  --source ~/dev/archon --message "implement the plan"
```

`--source` takes a checkout root, the directory that contains `.archon/`, or [a pack's own folder](#a-pack-folder-as-the-source). The workflow `--workflow` names must resolve from that directory's `.archon/workflows` (a pack in `.archon/workflows/<pack>/` counts). If it does not, the run is refused before it starts. The error names the directory searched, and the scope the name would otherwise have resolved from when another scope has it. Archon never silently runs a bundled, global, or installed workflow of the same name in its place. Commands, scripts, and `include:` or `workflow:` children the named workflow uses may still resolve from your home-scoped or bundled source as usual, so a source can override some of a pack's files only if it holds the pack's named workflow. A run that resolves from the source records `project` as its `metadata.dispatch.source`.

Every run freezes its workflow source when it starts, whether or not it is a `try`. That means the source directory's `.archon/workflows`, `.archon/commands`, and `.archon/scripts`, plus your home-scoped `~/.archon/` source and Archon's own bundled defaults. A `workflow run` that gets a worktree takes those directories, `.archon/config.yaml` and `.archon/packs`, from the base branch as fetched at its start, with the uncommitted files of the project's registered checkout laid on top; see [Where a run reads `.archon/config.yaml`](/reference/configuration/#where-a-run-reads-archonconfigyaml). Everything a static `include:` can reach is frozen together, so an included global or bundled workflow cannot change shape under a run either. That freeze is what makes the rest predictable:

- **The target stays clean.** Nothing from the source checkout is written into it, so its `git status` and its validators only ever see its own files.
- **A run does not change shape while it is running.** Edit, move, or delete the source checkout after a run starts and a resume still executes what the run began with. Start a new run to pick up the edits.
- **Resume needs no source path.** Every continuation (`archon workflow resume --run <run-id>`, or a continuation host continuing an answered pause) loads the run's own captured source.

#### A pack folder as the source

A pack author can run a pack from its own repository without installing it. When `--source` is a directory whose root holds an `archon-plugin.json` with `"kind": "workflow-pack"`, Archon reads that directory as a project pack named by the manifest `name`, exactly as if it sat at `.archon/workflows/<name>/`:

```bash
archon workflow try --workflow review --project widgets --source ~/dev/review-kit --message "review the change"
```

The local copy runs under project naming: its workflows by their YAML `name:` (`review`), and the pack as `review-kit` in `pack graph` and `pack bindings`. An installed copy of the same pack keeps its own name (`acme/review-kit:review`, pack `acme.review-kit`) and is never changed. An installed workflow is refused under `--source`, so to run the installed copy, start it with `workflow run` and name it in full. [`pack graph`](#pack-graph) names the copy it reads and any other copy in reach.

The local copy reads its [project settings](/reference/workflow-language/#pack-settings) from the project's `.archon/packs/<name>.yaml`, on the base branch with your uncommitted files on top, not from the source folder. When the manifest declares [`owner`](/guides/publishing-plugins/#workflow-packs), it reads the installed copy's file, `.archon/packs/<owner>.<name>.yaml`, instead, so one file sets both copies. The pack is still named `<name>` everywhere else.

A run freezes what an install of the folder would hold: in a git checkout, its tracked files and the untracked ones git does not ignore, so ignored files such as `node_modules` or build output stay out; outside git, the whole folder. A `.env` file is never frozen, and the folder's own `.archon/` is frozen as for any project (its workflows, commands and scripts). The folder is read live, as any `--source` is; a `workflow run` in a worktree reads its definitions from the base branch, which covers only the `.archon/` definition paths, so run a pack folder with `workflow try`.

A pack folder that also holds `.archon/workflows/<name>/` has two copies of one pack, and neither loads. A `defaults` or `fixtures` directory there is project data, not a copy, so a pack with either name still loads from its folder. An invalid manifest fails the same way. Either is reported as that pack's load error, and the project's other workflows still run. A manifest of another kind (provider, forge) does not make its directory a pack folder.

The capture lives at `~/.archon/workspaces/<project>/workflow-source/runs/<run-id>/`, beside the run's artifacts, and is kept as long as the run's other output. That path is a link into `workflow-source/store/<key>/`, which holds one copy of each capture for every run of the project that froze the same files, directories, permission bits and source-resolution settings, from whichever checkout. The run row records the key, and a resume reads the entry it names through the run's link. A missing entry or link fails the run with `source_unavailable`, whether a [resume](#workflow-resume) (CLI, server, web or chat) or a [`workflow wake`](#workflow-wake) finds it: the link is never recreated, and a copy outside the store never stands in, nor does a link placed at `store/<key>` itself. A link to anything but that entry, or an entry whose files, directories or permissions changed, is refused the same way. A run captured before the store existed holds its own copy. Each entry is stored read-only, so a node that writes into its run's source fails at that write rather than changing the entry other runs share; Archon running as root on Linux or macOS, or a new file on Windows, is not stopped that way. A home or project workspace that holds an entry is deleted the same way; see [deleting a home](/reference/archon-directories/#deleting-a-home). A damaged entry fails every run that links to it, and a new run of the same source refuses to start; give it write back and remove it (`chmod -R u+w` then `rm -rf` on `workflow-source/store/<key>/`) and the next run stores the capture again. It is not inside `$ARTIFACTS_DIR`, which is the run's output channel. Its manifest records a content digest and the source-resolution settings, and the run row stores both too. Archon hashes the full capture during discovery, on resume and before every later command, named script or composed-source read, and refuses the read, and any container dispatch, when the capture changed. Start a fresh run to execute the current workflow.

When this host cannot read the capture, or a capture with its own directory is missing here, the run never falls back to live source. (A shared store entry or run link that is missing fails the run, as above.) After admission, Archon releases the run so a host that can read the capture continues it (see [`workflow wake`](#workflow-wake)); if recording that release fails, the run is recorded as failed. Before admission, execution is refused until the capture is readable. A run that started before Archon captured source resumes against the current source with a warning. An older capture without stored source-resolution settings is verified against its digest, and its settings are copied from the manifest to the run row on first resume.

These checks find a mismatch that exists when Archon checks. They do not seal the directory or make execution a security sandbox: another process running as the Archon user can still change a file after a check, and parallel nodes that already started are not cancelled. Inline node bodies and command bodies compiled into an included graph are already in memory. A runtime `workflow:` child captures the live authoring source when the child starts. Under a parent whose definitions came from the base branch, that is the parent's captured definitions with the definition files the parent's checkout changed since it started laid on top. If the parent's recorded authoring directory has moved or been deleted, Archon refuses to start the child rather than capture a same-named workflow from the target checkout.

A compiled binary writes its embedded bundled workflows, commands and scripts into the capture too, so upgrading Archon between a pause and its resume is safe: the run keeps the bundled content it started with.

For `--container` runs, Archon checks the host capture before dispatch and bind-mounts it read-only at the same absolute path inside the container, so a named script resolves the same way on the host and in the container. `$ARTIFACTS_DIR` is bound the same way, read-write. The read-only bind does not contain a hostile process: native overlay mode has `CAP_SYS_ADMIN`, and a same-UID host process can still race a check.

### `workflow dry-run <name>`

Trace a workflow's DAG through the simulator, deterministically, to test routing, joins, loops, `when:`, strict output fields, and variable substitution without starting a real workflow. It creates no run, worktree, session, event or provider request; only opt-in code execution (`--exec-code`) can create disposable observations and perform authored side effects. It reads the workflows and pack settings of the directory it runs in (or `--cwd`), registered or not, as a start from that checkout would read them: the base branch as fetched now with the checkout's uncommitted changes on top (see [Where a run reads `.archon/config.yaml`](/reference/configuration/#where-a-run-reads-archonconfigyaml)), and it refuses what the start refuses, a conflicting local change or a base it cannot read. A folder project and a workflow that pins `worktree.enabled: false` read the checkout as it is.

It takes `--message`, `--input`, `--input-file`, `--model` and `--config` as [`workflow run`](#workflow-run) does, and the stub flags below. It takes no project, checkout or lifecycle flag: `--branch`, `--no-worktree`, `--container` and the like are usage errors.

| Flag | Effect |
|------|--------|
| `--stubs <path>` | YAML mapping of node ids to scalar or structured outputs. Relative paths resolve from the directory the command runs in. |
| `--stubs-init <path>` | Write a stub scaffold for the expanded workflow and exit. Omits child-workflow nodes; add their stubs manually as described below. Refuses to overwrite an existing file, and cannot be combined with `--stubs` or `--default-stubs`. |
| `--default-stubs` | Fill reachable AI, bash, and script nodes omitted from `--stubs` with schema-valid placeholders. Never substitutes for child-workflow stubs. With `--exec-code`, unstubbed bash/script nodes execute locally instead of receiving placeholders. Explicit stubs still win; without either flag, a missing reachable AI, bash, or script stub remains an error unless that node declares `trigger_rule: all_done`. Reached child-workflow nodes require authored stubs unless fan-out items resolve to `[]`; skipped branches need no stubs. |
| `--exec-code` | Execute trusted unstubbed `bash:`/`script:` bodies and declared loop `until_bash` probes locally, even with `--default-stubs`. Explicit stubs suppress bodies, not probes. Default is no code execution. |
| `--json` | Print one complete trace document, safe to pipe. When the simulation fails, the document's `outcome` is `failed` and the exit code is 1; an error before the trace, such as an unreadable stub file, prints `{ "ok": false, "error": ... }` instead. |

```bash
cat > stubs.yaml <<'YAML'
triage:
  outcome: build
  summary: The cause is clear and the fix is small.
  report: /tmp/triage.md
  asks: []
YAML

archon workflow dry-run sdlc-triage --cwd /path/to/repo \
  --input issue=2100 --stubs stubs.yaml

# One complete JSON document, safe to pipe in CI
archon workflow dry-run sdlc-triage --cwd /path/to/repo \
  --input issue=2100 --stubs stubs.yaml --json | jq '.trace, .outcome, .completedOutcome'
```

Generate a starting stub file when a composed workflow has many nodes, then keep the values that drive the path you want to test and manually add any required child-workflow stubs:

```bash
archon workflow dry-run build-change --cwd /path/to/repo --stubs-init stubs.yaml

# After editing the generated YAML and adding required child-workflow stubs:
archon workflow dry-run build-change --cwd /path/to/repo --stubs stubs.yaml --default-stubs
```

The scaffold is derived from the already-expanded workflow, so included top-level nodes use their flattened ids (for example, `review__classify`). Body nodes of a `loop_group` keep their bare ids even inside an included block; only the group node gets the `<includeId>__` prefix. The scaffold omits runtime `workflow:` nodes, including fan-outs. Add those entries manually: use the node's YAML `id` for a top-level child and prefix it with the enclosing include id for an included child (for example, `review__review-each`). Nested includes add each enclosing prefix in order (for example, `delivery__review__review-each`). Structured `output_format` values are emitted as YAML objects with native booleans, numbers, arrays, and nested required properties. Loop completion fields are generated as `true`. If Archon cannot prove that a generated value satisfies its JSON Schema, scaffold generation fails before creating the file.

The stub file must contain one YAML mapping. Each value can be a string, object, array, number, boolean, or `null`. Strings become output text; when a node declares `output_format`, a string must contain one JSON document matching that schema. Objects, arrays, numbers, booleans, and `null` are preserved as structured output and serialized as JSON for output text, so downstream `$classify.output.severity` references behave like live structured producers. Authored values must satisfy the node's `output_format` when declared. An explicit `null` is an authored value, not a missing stub. Coverage is strict by default: a reachable AI, bash, or script node without a stub fails the simulation and appears in `missingStubs`.

Reached runtime `workflow:` sub-runs require an authored stub instead of being launched; skipped branches need no stubs. `--default-stubs` cannot stand in for child runs. For `workflow:` + `fan_out:`, supply a YAML array with one result per item, in item order, for example `review-each: [{ approved: true }, { approved: false }]` for two items. A non-array stub or a result count that differs from the resolved item count fails. Item expressions and static `with:` inputs resolve before the stub is accepted. When items resolve to `[]`, the node completes with `[]` without consuming or requiring a stub. Composed `include:` + `fan_out:` nodes remain unsupported in dry-run, even with a stub.

For AI, bash, and script nodes, the exception to strict stub coverage is a `trigger_rule: all_done` join, which runs after its dependencies settle regardless of their result. An interaction in a loop body is an exception: a prior body failure prevents it from starting, even with `all_done` (see [loop failure behavior](/guides/loop-nodes/#how-it-works)). A reachable join gets a generated placeholder and is listed in both `missingStubs` and `toleratedMissingStubs` once the placeholder exists; invalid placeholders still fail. Without code execution, a tolerated `loop:` completes on its generated placeholder in the first iteration. With code execution, a placeholder may repeat while a probe that does not read it remains incomplete; the gap is tolerated only if the loop completes, including by `on_exhausted: complete`. Enabled probes refuse generated current or previous outputs, including verdicts delivered through included-block input bindings, and observation listings containing placeholders; supply authored stubs or execute the producer's body. A generated field cannot short-circuit an enabled probe. A failed probe or failed exhaustion remains untolerated. A generated placeholder always completes the first iteration without code execution: an `until_field` is generated as `true`, and an `until_bash` probe is assumed to pass.

Add `--default-stubs` to fill omitted reachable AI, bash, and script nodes with the same schema-aware placeholders used by scaffold generation. With `--exec-code`, unstubbed bash/script nodes execute locally instead of receiving placeholders. Explicit values always take precedence. Reached child-workflow nodes still require authored stubs unless fan-out items resolve to `[]`; skipped branches need no stubs. Without `--exec-code`, a reachable `bash:` or `script:` node that arrived through `include:` needs a stub like any other: a stubbed node never runs its body. The `with:` values it would receive, its own and the caller's, are still resolved, so one that a real run would refuse fails the stubbed node too. With `--exec-code` it can run unstubbed and reads those values as described below. Supplied stubs for unknown or unreachable nodes appear in `unusedStubs`, while generated placeholders do not. References behave as in a real run: a whole `$node.output` of a skipped node is empty text inside a prompt or other text, but as a whole `with:` value without `if_skipped` it fails the node, and an invalid strict `$node.output.field` reference fails it everywhere. See [Node Output References](/reference/variables/#node-output-references) and [Reading across a skipped branch](/reference/workflow-language/#reading-across-a-skipped-branch).

A dry run refuses to start when the real run would refuse the model settings of an AI node, with the same error. Every AI node counts, also one its `when:` would skip. The run refuses a node that:

- is left without a provider: the node, its workflow and `--config` give none, directly or through a tier or alias, and neither the install nor the repo sets a default. Set one in the install or repo config, for example with `archon ai default <provider>`.
- uses an `@alias` that is not defined, or a tier that nothing sets.
- resolves to a provider that is not installed.

`archon validate workflows` reports the first two as errors and the last as a warning, so a workflow can be written and saved before its provider is installed.

A workflow's declared `inputs:` resolve exactly as in a real run: omitted inputs take their declared `default:`, `--input name=value` binds a value (visible in the trace's resolved text), and a missing **required** input or an **undeclared** name fails at the invocation gate with the same errors a real run gives, before any trace output. With `--exec-code`, bash and script nodes also receive the same `INPUTS_<UPPER_SNAKE>` environment variables a real run delivers: run-level inputs, an included block's own inputs, and a script node's `with:` bindings.

With `--exec-code`, child processes inherit Archon's process environment, then apply file-configured `env`, registered-project environment values, and per-run `env` overrides from `--config`, in that order (later values win). Node input variables and engine-owned variables such as `ARTIFACTS_DIR` take precedence over those layers. Registered-project values come from the project resolved for the invocation's working directory. See [configuration](/reference/configuration/) for file configuration and [managed environment variables](/reference/security/#secrets-handling) for stored credentials. Executable fixtures use the same layers, without per-run CLI overrides.

By default, bash/script bodies and loop probes are never executed. `--exec-code` is an explicit opt-in for trusted local workflow code and is the only dry-run mode that can cause code-level side effects. An executed node that declares `output_format` is certified exactly as in a real run: stdout must be one JSON document that satisfies the schema, and downstream `$node.output.field` references read that certified value. Executed bodies and probes receive `$ARTIFACTS_DIR` and `$STATE_DIR` under an ephemeral per-simulation directory in `~/.archon/temp/` (honoring `ARCHON_HOME`), created lazily and removed when the simulation ends. Engine-owned observations stay outside the repository; authored executable code can write to its execution checkout or external paths. With execution enabled, authored typed stubs are also published to disposable simulation storage even when no body or probe executes; publication failures fail the simulation. Disabled execution creates no simulation directory. If a probe process tree cannot be confirmed stopped, the simulation fails and retains its writable scratch and fixture checkout, reporting their paths for cleanup. An attention wait pauses the simulation where a real run would pause, unless the stub file gives that wait node a stub; the stub then stands in for its answer and must match the form's output, for example `review: { decision: approve, text: "" }`.

An attention wait's question, referenced options and recommendation, and labels are resolved and validated with the same code a real pause uses, before the dry run checks for an answer stub. Invalid asks fail on the wait with the real run's reason, including when no answer is supplied. A legal unanswered wait still pauses the simulation, while its `resolvedText` and structured `attentionAsk` show the resolved question, form, options, recommendation, labels, and reserved `other` option. A fixture can assert one wait's complete resolved label map with `fixture.wait-labels.<node-id>`; equality is exact. Failed fixture summaries retain only their narrow trace projection, not the resolved ask values.

The ordered trace records each node as completed, stubbed, skipped, failed, or paused, including its reason, resolved text, and safe output. The result reports two independent facts. `outcome` is the simulation execution result (`completed`, `failed`, `paused`, or `cancelled`) and still controls the CLI exit code. `completedOutcome` is the outcome the run would complete with, or `null`: set only when the simulation completed, the workflow declares `returns: { node, outcome }`, and the return node has a schema-valid structured result supplied by a stub or produced by code executed with `--exec-code`. It is `succeeded` or `failed` for a boolean outcome and the value for a named one; `authoredOutcome` carries the boolean form only, as the run row's `outcome` column would, and `declaresOutcome` says whether the workflow declares one. Generated placeholders from `--default-stubs` or an unstubbed `all_done` node do not invent an outcome. A completed simulation can therefore report a failed outcome. Human output labels these as `Simulation outcome:` and `Authored outcome:`; simulation JSON always includes the fields. `--stubs-init --json` does not run a simulation and instead returns a scaffold acknowledgement with `workflow`, `stubsPath`, and `nodeCount`.

Every node that takes an AI turn also reports the provider and model it will run on and where each value came from, using the executor's own resolution. This answers what a node in a composed workflow runs on, since a composed workflow runs with the configuration its own file declares:

```text
STUBBED   review__scope (prompt)
  runs on: codex (node) / gpt-6.1-sol (node) [from review-block]
  effort: high (node)
```

The origin in parentheses is one of `node`, `model ref` (a tier keyword or `@alias`), `workflow`, `assistant config`, or `default assistant`. `[from <name>]` names the workflow file a composed node was authored in. A node whose declared `provider:` disagrees with the provider its `model:` ref resolves to also reports the warning a real run would emit. `--json` carries the same values under each trace entry's `resolution` object.

`until_field` is evaluated from each supplied output. With `--exec-code`, loop `until_bash` probes execute and use their actual exit status; otherwise the existing assumed first-iteration completion remains. Executed probes default to 300000 ms (five minutes) when the node omits `timeout`. See [`workflow test`](#workflow-test) for per-iteration fixture data, observation availability, the dry-run docs-path exception and the execution-mode table. `workflow dry-run --exec-code` retains local execution in its checkout, not the fixture runner's scratch worktree.

This validates deterministic engine wiring; it does not validate model reasoning.

### `workflow status`

Show active runs (running and paused) for the current project, resolved from `cwd` through its registered checkout, including linked git worktrees. `--all` shows active runs across the install, from any directory. Under [`--chat-project-id`](#global-options) the selected project is used and `--all` is rejected. For every status, use `workflow runs`.

```bash
archon workflow status
archon workflow status --json
archon workflow status --all       # active runs across all projects
archon workflow status --all --lost # only active runs reported unreachable, install-wide
archon workflow status --verbose   # add a per-node summary for each run
archon workflow status --json --verbose
```

If `cwd` is an unregistered Git checkout, the command falls back to install-wide active runs and says so. Every successful JSON result carries `scopeFallback`: `true` for that fallback and `false` for a resolved project or explicit `--all` request. A registry lookup failure fails the command instead of returning install-wide runs under the fallback label. A registered folder project scopes normally; without `--all`, an unregistered non-repository directory is rejected with `Not in a git repository` before status lookup.

Each run carries the latest [notice](#workflow-notice) it emitted, which says what the run
is about: a `Notice:` line in text, and `notice` (`{ at, node, text, labels }` or null) in
JSON. `archon workflow status --all` therefore answers "what is running right now, and on what".

The normal human and JSON views include every active node without fetching each run's event
history. In JSON, `active_nodes` is the ordered list of unresolved node starts: `node_started` adds
an identifier and `node_suspended` keeps it active, while `node_completed`, `node_failed`, `node_skipped`, and
`node_skipped_prior_success` remove it. Retries re-add the node in their new start position. This
is node lifecycle state, not evidence that a process owner is alive. A node waiting for a provider slot under a [provider cap](/reference/configuration/) is also listed in `queued_nodes` (`{ node_id, provider }`), and the text view names it `<node> (waiting for a <provider> slot)`.

Each `running` run also carries what this process observes about its owner, by the rule
`workflow wait` and `workflow resume` use: an `Owner:` line in text and `owner` in JSON,
`reachable`, `unreachable` or `unknown`. An owner on another host or user is `unknown`, never
`unreachable`; a run that needs no owner carries null. For an `unreachable` run the text names
the two commands that move it, `archon workflow resume --run <id>` and `archon workflow abandon --run <id>`.
Reading changes nothing. `--lost` keeps only the `unreachable` runs in the selected scope, like
the rest of `status`; `archon workflow status --all --lost` is the install-wide recovery read
after a crash or a kill, since it checks every active run rather than the bounded listing. A run
whose owner reads `unknown` is never listed. JSON carries `ownerFilter: "unreachable"` with
`--lost` (`null` otherwise). `unreachable` means the recorded owner on this host did not answer
on two reads; a live process whose endpoint is unresponsive reads the same way, so check before
`abandon`.

Each run that needs something says what, with the commands that answer it: an attention wait, with one `archon workflow answer --ref <run-id>:<occurrence>` command per choice it accepts (a sub-run's wait by the sub-run's own ref), a stall, an operator pause, a provider usage-limit wait, a sub-run it waits on, or a row that needs a look. Chat has no status command. Messages chat posts about a run, such as pause notices, spell their commands as these same `archon workflow` CLI commands on every surface. `workflow get` and the paused print of `workflow run` show the same lines; the ref names the pause shown, so an answer to a pause the run has moved past is refused. JSON's `attention` field is the run's `RunAttention` value: it reports no operator pause.

Tool-call advisories appear in nonverbose text and in the JSON `attention` field. The run remains `running`; every overdue tool shows its node, provider, sanitized command/title, and elapsed/no-progress duration. The default is 30 minutes without reported progress; see [workflow attention settings](/reference/configuration/#workflow-attention-and-continuation-settings).

While a [hold](#hold) is set, the text view starts with the holds, and lists the starts they keep. JSON always carries `holds` (`{ holds, allows }`, as `hold list` prints them) and `heldStarts`, the starts a hold keeps now, empty while none does. Each held start has a `kind` and the `holds` that keep it: `trigger` (`{ receiptId, bindingId, hostId, workflow, cwd, itemKey, receivedAt, holds }`), a binding start not yet prepared, listed install-wide and placed by its checkout; `queued` (`{ requestId, hostId, resource, workflow, queuedAt, holds }`), a request that was already waiting for capacity, its item or its checkout; or `run` (`{ runId, workflow, holds }`), a hand start in scope waiting in the process that started it. `workflow` is null when the stored binding or launch does not read.

### `workflow runs`

List recent runs of every execution status for the current project, resolved from `cwd` like [`workflow status`](#workflow-status). `--all` lists every project's runs, from any directory. A separate clone does not resolve to that project, even after a launch with `workflow run --project`. `--open` lists the open-work inbox: failed runs that no later run has adopted or superseded, leaving out runs on an item whose end still holds.

```bash
archon workflow runs
archon workflow runs --json
archon workflow runs --json --verbose  # add per-node state and attention to each run
archon workflow runs --since 7d --failed        # what failed since then, and why
archon workflow runs --since 7d --outcome replan # completed with that named outcome
archon workflow runs --status failed   # filter to one status
archon workflow runs --limit 50        # cap rows (default 20)
archon workflow runs --throughput      # effective output tok/s by run and model
archon workflow runs --throughput --json --verbose
archon workflow runs --all             # list across all projects
archon workflow runs --open            # failed, unadopted runs; ended items are left out
archon workflow runs --item issue-42   # one item: its runs, links, open questions, answers and rulings
archon workflow runs --item-of <run-id> --json  # the item a run belongs to
```

#### Runs that ended since a time

`--since <time>` lists the runs that ended at or after a time, newest end first. It takes
`40m`, `24h`, `7d`, `2w` or an ISO date or time, as [`archon metrics`](#metrics-name) does. The window
is about when a run ended, not when it started: a run started before the weekend can fail during
it. A failed run that was resumed leaves the list until it ends again. Say which runs you want:

- `--failed` lists the runs that failed, each with why: those whose status is `failed`, and those
  that completed with the boolean outcome `failed`. A run that recorded no reason says so. A
  launch failure reads as `workflow attention` says it; `workflow get <run-id>` has the full error.
- `--outcome <name>` lists the runs that completed with an outcome their workflow names itself,
  such as `approve` or `replan`. It never matches the boolean `succeeded` or `failed`; asked for
  one of those names, the list says so and points to `--failed`.

Archon does not guess that a named outcome is a failure, not even one called `failed`. The
`--failed` list ends with how many runs completed with each named outcome in the same time.
(`workflow attention --watch` also marks a named outcome spelled `failed` with `look`: that asks
you to read the run, and says nothing about whether it failed.) A failed sub-run and its failed
parent are both listed and both counted; the sub-run names its parent.

The list covers the working directory's project, `--project <id|name|key>` or `--all`, and prints
at most `--limit` runs (default 20, at most 500). When more match, it says how many are not shown.
The other flags of `workflow runs`, such as `--status`, `--open` and `--item`, are refused beside
`--since`; `--status` still reads the execution status only. `--verbose` is accepted, as on every
command, but only raises the log level: it adds nothing to this list.

`--json` prints `{ since, ending, runs, total, namedOutcomes, degraded, note? }`. `note` is there
when `--outcome` names `succeeded` or `failed`, and says that the boolean outcome is not included. `total` counts every
match, `namedOutcomes` holds `{ outcome, runs }` per name, and `degraded` the listed runs that
could not be read. An entry of `runs` has the run's `id`, `workflow`, `pack`, `status`, `outcome`,
`startedAt`, `completedAt` and `cancelledByNode`, its `project` name, its `item`
(`{ key, title }` or null), its `parentRunId`, and with `--failed` its `reason`: lines of text,
empty when none was recorded.

This list is an operator operation: the HTTP API ([`POST /api/run/list-ended`](/reference/api/)),
the chat agent and the MCP connector's `operate_read` reach the same `runListEnded` entry, with
the same input, result and refusals. There, a call without `project` reads the whole install.
Anyone may read it. It refuses `unknown_project`, `project_ambiguous` and `input_invalid`, and
exits 2 on a refusal.

#### Recent runs

`--throughput` adds effective output throughput per listed run and an aggregate grouped
by exact provider + requested model across **only the listed runs**. It prints the sample's
run count, including runs without measurements. Project scope, `--all`, `--status`, `--open`
and `--limit` still select the page (default 20); increase `--limit` to expand the sample.
This is not an install-wide total. In JSON, each run gains `throughput` with attempt rows
and a summary; the top-level `throughput` contains `runIds`, `runCount` and `models`.
`--json --verbose` keeps its node/attention fields and reuses the event read. Throughput
reads events in batches of up to 20 runs; without the flag, listing costs are unchanged.
Unreadable history or invalid typed execution metadata fails the opted-in request rather
than returning a partial report.

A run that is on an [item](#items) names the item's key on its row, between its status and
its workflow name, so runs of one workflow on different items read apart; a run on none leaves
that column empty. The cell is the item's key whole, never an abbreviation, and the column is
absent when no listed run is on an item. `workflow status` prints the same key as an `Item:`
line after `Name:`. In JSON each such run carries `item`, `{ project, key }`, and a run on none
carries no `item` field. A `workflow:` sub-run is on no item of its own — it belongs to its
parent's — so it reads as a run on none in both views.

After the workflow name, a row shows what the run is about: the first line of its message,
quoted and cut to 60 characters, or, for a run a [trigger binding](/guides/workflow-triggers/)
started with no message, why it started: `binding <id>` and the cause its start receipt
records (`trigger <source>` when the source is not named like the binding, or the run it
followed, as `after run 1a2b3c4d ended`). The console's runs list shows the same. In JSON
each run carries `start_origin`, `{ bindingId, cause }`, or null for a run no binding
started; `cause` is the receipt's cause as `--item` reports it, or null when the receipt is
gone. `start_origin` is read for display only; nothing that admits or queues a start reads it.
`--open` rows do not show it.

`--item <key>` reads one [item](#items) in the current project and ignores the other filters. Under its name it prints the merge recorded on it, if any, its work order state when items are part of it (`Work order: open, 1 of 2 members open: issue-43`), the items it depends on with their states (`Depends on: issue-17 (open)`), and the branch it lands on with where that came from (`Lands on: feat/order (own)`, or `(part_of WO-12)` when it is the branch of an item it is part of), the [run config](#workflow-config) it carries with the key paths it sets and who set it when (`Run config: claude.yaml (aliases.reviewer), set 2026-12-14T10:58Z via cli by operator ops (declared)`; `--json` gives it as `runConfig`, `{ source, keys, at, via, by, byProof, fromRun }`, or null when it records none, and a record that does not read as `Run config: unknown.` and the `run_config_unreadable` degraded reason), and its [priority](#item) when it has one (`Priority: own`, or `Priority: part_of WO-12`). Then it prints these sections: the item's runs (id, workflow, status, authored outcome, start and end, and for a start waiting behind another run of its workflow on the item, that run), oldest first; its starts still waiting to start, in queue order, each with its full request id (what `trigger inspect` and `trigger withdraw` take), workflow, resource, and what it waits behind: how many queued starts of that resource and host are ahead of it in queue order (starts of items with priority first, then the rest, each group oldest first), or, with none ahead, a free slot on the resource; the host that drains it; when it queued; the run of its workflow on the item it waits behind, when one holds it; and what will admit it: the next run end or [`workflow wake`](#workflow-wake) pass on this install, with `trigger drain --host` to try it now (a drain admits it only once its slot, checkout and item are free), or, for a host this install does not drain, that host's own drain. When a request queued ahead of it on that resource and host has a stored start that does not read, admission, which keeps queue order, admits nothing behind it: the line names that request and `archon trigger withdraw --request <request-id>` instead, and `--json` gives its id as the start's `blockedBy` (null otherwise). `trigger withdraw` withdraws such a request too, reported as `unreadable_launch`, and removes no source for it. Trigger starts not yet prepared are listed first by receipt, waiting for the install hold or for their host's drain the same way; its refused starts when there are any (starts its binding's `overlap: skip` refused, with the run each was refused for); its withdrawn starts when there are any, by receipt; the item's start limits when a binding counted any, each with its starts used of those allowed, what was granted, since when it counts and how many are left; its [links](#link), active ones first, each with its id, its kind and an arrow for its direction (`this item depends_on → issue-3` for a link from this item, `← issue-9 duplicate_of this item` for a link to it), and ended ones after them, marked with who ended them and when; then, oldest first, the questions open in those runs or their sub-runs and the asks open on the item, and the answers recorded in them (attention answers and gate decisions, with the run, node, time and surface) together with the item's [rulings](#ruling) (text, time, surface, who when they said, and when it was withdrawn). A sub-run is not listed as a run; its question or answer names its own run id, and `workflow get` on the parent shows it. The read reports recorded facts, and the work order state its members' facts give; it computes no stage for the item. A start's count ahead is queue order, not a promise: a start whose checkout or item is held, or whose provider waits for a usage limit, is passed over. It needs a registered project.

While a [hold](#hold) keeps the item's new starts, a `Held:` line under its name names each one, and the waiting section says so and lists first the item's trigger starts the holds keep before they are prepared, each with its receipt, binding, workflow and when it was received. While the install's [run limit](/reference/configuration/#run-limit) is full, the waiting section says so with how many run trees count against it. A queued start that only the limit holds now (the next drain of its host would admit it on its resource) says `waits for the run limit` with the count in place of its place in the queue.

`--json` prints `{ spend, item, project, standing, runs, queued, skipped, holds, held, preparing, runLimit, startLimits, waits, questions, answers, links, merged, landing, runConfig, priority, ended, workOrder, dependsOn, degraded }`: `project` is the registered project the item's `projectKey` belongs to now, as `{ id, name }`, or null when none has that key. `standing` is where the item stands, derived on each read and stored nowhere, as `{ runId, state, pack }`. `runId` is the run that says which workflow the item is on: the latest started of its steps that have not ended, else the latest started of all its steps, or null with no step; a run of a workflow that declares `observes: true` is no step, so standing reads past it. `pack` is the key of the pack the item counts for: the pack that run recorded at dispatch, else the one the newest of its other runs, observers included, recorded, or null when none did. The item's parts are the items an active `part_of` link joins to it, and what it depends on are the items its own active `depends_on` links point at. A part is done when it merged, an [end](#item-end) holds on it, or it reads `done`; an item it depends on is open until it merged or an end holds on it, an operator's included, or, for a work order, until every member is closed: the same rule attention reads, under `dependsOn` below. `state` is the first that holds of `stopped` when attention lists work on the item that nothing moves: its owner is provably gone (`owner_lost`, `preparation_lost`), or a continuation host gave up on its paused run (`unreadable` with reason `continuation_given_up`); `runId` then names that run when the question names one, even beside a lost preparation or a newer healthy run, `running` (a step of the item is running), `waiting` (a step is paused, a question is open, or the item waits for an event; an `undrained_start`, a start queued on a host this install does not drain, needs a decision rather than an answer and does not count), `queued` (a start is admitted or waits for admission; a queued start of a workflow that observes the item does not count, as its run would not), then, when attention lists no stop for the item, `done` (its change merged, or it has parts and every one merged or is done), `resting` when it has parts (its work goes on in them, and attention does not list a quiet stop on it), `done` when the end that holds is the engine's, recorded for an outcome that finishes the item (`returns.ends`), and `resting` when the end that holds is an operator's (the decision a failed or stopped item waited for); a stop attention lists (a failure, a start limit, a refused start or an incomplete hand-off) places the item by the cases below whatever merge, parts or end holds: `failed` (the attention queue holds a stop for a failed run of the item; a failed run it does not list, because a later run moved the item on, even one deleted since, does not fail the item; `runId` then names the run whose failure attention lists, which can be older than the run the item is on, or one that observes it), `waiting` when the step the item is on failed with a scheduled resume still to come, `waiting` when an item it depends on is open, `stopped` (the engine's own stop rule, and nothing wider: the attention queue holds a `stopped` item for it: a run completed after which the engine recorded the stop or refused the next start, the asks or waits its last step left all closed with no step after them, or its last step was a top-level run that was cancelled or abandoned; or a start no run caused was refused on the item and nothing started since, the attention queue's `refused_start`) and `resting` (none of these: the last run completed with no stop recorded and left no ask or wait, as only a run from a build before stops were recorded does, failed with no stop listed, or there is no run; or its stop is held back because a step of an item it depends on is pending, running or paused, as while a merged item's landing run is live, until that step's end records the item's next start and it reads `queued`, or records none and it reads `stopped`). A `failed` or `stopped` item stays so while attention lists its stop. For an ordinary stop, a newer run starting on it, its change merging or its end closes that, except that a run that failed with an unknown outcome stays listed until it is resumed or abandoned, and the item reads `failed` with it, whether merged or ended. A loss of ownership (`owner_lost`, `preparation_lost`) and a give-up (`continuation_given_up`) are the exception: a newer run, a merge or an end does not close them; only resuming, abandoning, executing or recovering that work does. An item reads `done` only when the engine knows it is. `holds` lists the [holds](#hold) that keep a new start on the item now, on the install, its project, the item or an item it is `part_of`, that no allow excepts (empty when none does), and `held` lists the item's trigger starts not yet prepared as `{ receiptId, bindingId, hostId, workflow, receivedAt }`: kept by those holds, otherwise waiting for their host's next drain; `preparing` lists the item's trigger starts a process is preparing now, as `{ receiptId, bindingId, hostId, workflow, ownerId, claimedAt }`: nothing else prepares one until that process finishes, and if it stopped, `trigger recover-preparation --receipt <receiptId> --binding <bindingId> --owner <ownerId> --yes` returns it to pending. A start in `held` or `preparing` makes the item `queued` when nothing on it runs or waits and no `owner_lost` or `preparation_lost` question applies. The read never decides that a preparer stopped: once this process can prove it gone, the start is also among `questions` as `preparation_lost`, and the item stands `stopped`. A run or admitted start whose owner is provably gone is among `questions` as `owner_lost`, with its resume, abandon or execute command; `runLimit` is the [run limit](/reference/configuration/#run-limit) with how many run trees count against it now, `{ limit, live }`, full when `live` reaches `limit`, or null when none is set; `startLimits` lists each [start limit](/guides/workflow-triggers/#limit-how-often-a-stage-starts-on-an-item) a binding counted on the item, `{ name, starts, resetOn, since, granted, used, left, bindings }`: `since` is when its `resetOn` workflow last completed on the item, or null, at `left: 0` the binding's next start on the item is refused, and `bindings` lists the trigger files on this install that count under it as `{ bindingId, workflow, runEnded }` (`runEnded` is `{ workflowName, outcome }`, or null for an asks-settled binding), or is null when the trigger files did not read; `item` is `{ id, projectKey, key }`; each run is `{ id, workflow, status, outcome, startedAt, completedAt, cancelledByNode, cause, awaitingExecution, startLimit, heldBehind, operatorPause, spend }`, where `cancelledByNode` is `{ nodeId, reason }` for a run ended by its own `cancel:` node, or is null, where `startLimit` names the start limit its start counted under, or is null, where `awaitingExecution` is null unless the run's start is admitted and no executor has claimed it, and then `{ requestId, hostId, state, executor }`: `state` is `starting` when its executor answers as the run's owner, `unowned` when nothing can be running it (its hand-off started nothing, or the process it was handed to is gone from this host; run it once with `archon trigger execute <requestId> --host <hostId>`), or `unknown` when this process cannot tell, and `executor` is the process the start was recorded as handed to, `{ host, pid, uid }`, or null; `spend` at the top is the item's own runs added up, `{ usd, inputTokens, outputTokens, coverage }`: each total is the sum of the own runs that recorded it, null when none did, so a run that recorded only one token field still contributes the one it recorded. `coverage` carries the state and counts a run report does, over all of them; its `gaps` name only the item's own runs that could not be read, by `runId`, and every other gap stands under its run. Each run's `spend` is `{ usd, inputTokens, outputTokens, coverage }` as [`workflow get`](#workflow-get) reports that run's `usage`, what it has recorded so far for a run that has not ended, each total null when the run recorded none, with the coverage of the AI nodes it certified, and `operatorPause` is null, or `{ state, requested, pausedAt }` for a [pause](#workflow-pause): `state` is `requested` while the run finishes its running nodes and `paused` once it stopped, `requested` is `{ at, via, by, byProof, fromRun }`; each queued start is `{ requestId, workflow, role, resource, hostId, queuedAt, ahead, blockedBy, heldBehind, waitsForRunLimit, movesItem }`, where `ahead` is read when the item is read, `workflow` is null when the stored launch does not read, `role` is `step` or `observer` as its prepared launch recorded, `blockedBy` is the first request ahead of it whose stored launch does not read, or null, `waitsForRunLimit` is true when only the run limit holds the start now, and `movesItem` is false for an observer's start, which `standing` does not count; each skipped start is `{ requestId, workflow, resource, heldBehind }`; each start in `withdrawn`, withdrawn before it was prepared or while it was queued, is `{ receiptId, bindingId, workflow, receivedAt }`. `heldBehind` is null, or the run of the same workflow on the item that the start waits behind, was skipped for, or was refused for (a start an older `workflow run --no-wait` cancelled keeps it after that run ends): `{ runId, workflow, status, owner }`, where `owner` is what this process observes about that run's execution owner while it is running (`reachable`, `unreachable` when it is gone and only `workflow resume` or `workflow abandon` moves it, or `unknown`), and null otherwise. A queued start with a null `heldBehind` waits for capacity, its checkout or a provider's usage limit (`trigger inspect <requestId>` names the limit); each question is the attention queue item `workflow attention --json` lists; each answer has `kind` `attention` (with `answer`, `by`, `byProof`, `fromRun`) or `gate` (with `decision`, and `text` for its comment or rejection reason), and `runId`, `node`, `occurrence`, `at`, `via`, null where the row does not record them; or `kind` `ruling`, with `id`, `text`, `at`, `via`, `by`, `byProof`, `fromRun` and `withdrawn` (null, or `{ at, via, by, byProof, fromRun }`), and no run. Each link is `{ id, kind, direction, other, at, via, by, fromRun, ended }` in recording order: `direction` is `outgoing` when this item is the one that depends on, is part of, or is a duplicate of `other`, and `incoming` when `other` points at this item; `other` is `{ id, projectKey, key }`; `ended` is null while the link is active, or `{ at, via, by, byProof, fromRun }`. An [ask](/reference/workflow-language/#asks-decisions-a-run-leaves-on-its-item) a completed run left reads as `kind` `ask`, with its `ref`, the `question` it asked, `answer` (null for a withdrawal), `chosen` (the chosen option's `id` and what it `does`, or null), `withdrawn`, `by`, `byProof` and `fromRun`, and `runId` naming the run that left it; `kind` `asks_settled` records that the last open ask of that run's set closed, with `answered` and `withdrawn` counts, at the time of that close; a set with an ask row that could not be read does not settle, and `degraded` names its run. Both are read from the item's asks, so they stay after the run that left them is deleted. Open asks on the item are among its questions. `merged` is the merge [recorded on the item](#item-merge-record), `{ change, commit, at, recordedAt, via, fromRun }`, or null. `landing` is the branch a fresh run on the item is cut from and proposes against, `{ branch, from }`, where `from` is `{ kind: "own" }` for the item's own [landing branch](#landing) or `{ kind: "part_of", item }` for that of the nearest item it is part of; null when neither records one. `runConfig` is the [run config](#workflow-config) the item carries, `{ source, keys, at, via, by, byProof, fromRun }`: the file's label and the key paths it sets, never their values, and who set it, through which surface and when; null when it records none. The read does not check that the branch is on the remote; a run does when it starts. `priority` is `{ own, inheritedFrom }` when the item has [priority](#item): `own` is true when the item records it itself, and `inheritedFrom` lists the items it is `part_of`, directly or further up, that record it, as `{ id, projectKey, key }`; null when it has none. `ended` is the [end](#item-end) of the item while it holds, `{ kind, id, reason, at, via, by, byProof, fromRun }`; null when the item was not ended, a step created or resumed on it since, or a start of a step queued on it, opened it again, or its row could not be read. `workOrder` is null unless items are `part_of` this one through an active link; then it is `{ state, members }`, derived on each read from the members and stored nowhere. Each member is `{ item, state }`, where `state` is `merged` (a merge is recorded on it), `ended` (its end holds), `done` (items are part of it in turn and its work order is done), `open`, or `unknown` (a part it depends on could not be read, or its `part_of` links form a cycle). A member that is a work order itself takes its state from its own members, whatever merge or end is recorded on it. `state` is `open` while any member is open, `done` once every member is merged, ended or done, and `unknown` when none is open but a member, or a link of this item, could not be read. No stage ends a work order, and its own `ended` stays a separate fact. `dependsOn` lists the items this one depends on through an active `depends_on` link, each `{ item, state }` with `state` read as a work-order member's, except that the item's own merge or end makes it `merged` or `ended` even when it is a work order with an open member. While one is `open`, a stop of the item's last step that completed or was cancelled is not listed in `workflow attention`, whether or not it names a refused start or start limit; a failed run is listed either way. The same stop is also not listed while a step of an item it depends on is pending, running or paused, even when that item reads `merged`: a landing run records the merge before its end records the starts that wake the items depending on it, so the item stands `resting` until then. This closes a dependency on any end that holds, an operator's included, and `standing` (above) reads the same rule: an operator's end of the item depended on releases this one, so it needs a decision rather than waiting on an item nothing more will happen on. `degraded` names each part that could not be read: a run in the item's tree, one of its own runs or a paused child (`reason: "run_unreadable"`, `runId`), a ruling (`reason: "ruling_unreadable"`, `rulingId`), a link (`reason: "link_unreadable"`, `linkId`), the merge (`reason: "merge_unreadable"`, `itemId`), the end (`reason: "end_unreadable"`, `endId`), a merge, end or link of a member (`reason: "member_unreadable"`, `member`, and the member's own report as `report`), or where the item lands (`reason: "landing_unresolved"`, `message`: a landing or link row on the way could not be read, or two items it is part of at the same distance land on different branches; a run on the item is refused for the same reason), its run config (`reason: "run_config_unreadable"`, `itemId`; a start on the item that names no config is refused for the same reason), or a held trigger start naming the item's key whose checkout matches more than one registered project, so it could not be placed in one (`reason: "held_start_unplaced"`, `receiptId`, `workflow`, `message`; it is not in `held` and does not make the item `queued`, and every item with that key reports it); the rest of the item still reads. An item named with no run yet reads with empty sections but for its queued and skipped starts, rulings and links; a key nothing has named exits 1, and with `--json` prints `{ "ok": false, "error": "not_found", "item": "<key>", "refused": [...] }`. `refused` lists, as `refused_start` attention items, the starts on that key in this project that were refused before a start was accepted for it (empty when none); the text names them with what to do.

`--item-of <run-id>` reads the item a run belongs to, the item of its top-level run when it is a `workflow:` sub-run, in whichever project the run is, from any directory. It prints the same read as `--item`. A run on no item, or one the store does not know, exits 1, and with `--json` prints `{ "ok": false, "error": "not_found", "run": "<run-id>" }`. It is the host command behind the `archon:script` [`item()`](/reference/workflow-language/#reading-the-item-a-run-belongs-to) export.

With the SQL store, the recent-run list rejects the entire result if a returned row or a
status-count group contains an unsupported persisted status; it never returns a partial
list or silently drops that row. Counts cover the project scope before `--status` and
`--limit`, so narrowing either option cannot bypass a bad row in that scope. The command
fails with the offending run ID and exact stored value; `--json` returns `{ok:false,error}`
with exit code 1. The error is also logged. `--open` uses a separate failed-run query rather
than these counts.

If `cwd` is an unregistered Git checkout, the command falls back to a global list and says so; `--json` carries `scopeFallback: true` so a consumer never mistakes a global result for a project-scoped one. A registry lookup failure fails the command, including with `--open`; JSON mode returns `{ok:false,error}` with exit code 1.

After a separate-clone launch, use `archon workflow get <full-run-id>` to inspect the run directly, or run `archon workflow runs` from the registered checkout for a project-scoped list. The global list defaults to 20 rows and may omit the run.

The run-list JSON uses the same `active_nodes` contract as `workflow status`.

`--json --verbose` adds two fields to every run, including `--open` rows:

- `nodes`: every node the run declared, in declared order, followed by any node that ran
  without being declared (a loop body such as `candidates.step`) in the order it first ran. A
  declared node no event has reached is `{ "nodeId": "...", "state": "pending" }`; every other
  entry has the same shape as the `nodes` array of `workflow status`/`get --json --verbose`. A
  run with no recorded graph (it has not started executing, or an older Archon ran it) lists
  only the nodes that ran.
- `attention`: what the run needs from outside, if anything: `null`, or an object whose `kind`
  is `terminal`, `attention` (a
  `wait: attention` waiting for its answer), `usage_limit` (node `nodeId` hit a provider
  usage limit, or a rate limit that outlasted its retries; the run continues by itself at `resumeAt`), `blocked_on_children` (a `workflow:` or `fan_out`
  node waiting on the listed sub-runs; each is its own attention item, and the run continues by itself when they finish), `stalled_tool_calls` (still-running
  work with overdue provider tools or reported subtasks), or `unreadable` (a paused run nothing here can describe or will continue, `reason` says why).
  It is read from the run row alone.

Without `--throughput`, the node events for every listed run are read in one query.
With `--throughput`, events are read in batches of 20 runs as described above, and the
same reads supply the verbose node summaries.

The listing shows short 8-character run ids. `workflow run --adopt` and `--supersedes` also resolve unique prefixes within the project and reject ambiguous prefixes. Full IDs select the exact run; adoption still requires the same project, the one `--project` names. Every `<run-id>` command below (`get`, `artifacts`, `logs`, `wait`) accepts these short ids when run from the project directory: a unique prefix resolves to the full id, an ambiguous prefix errors naming up to five matching ids, and full ids keep working from any git repository or registered project folder. `get`, `artifacts`, `logs` and `wait` also take a full id from any directory, and a short id from any directory when `--chat-project-id` selects the run's project. From a directory in no registered project, a plain directory or an unregistered checkout, these four refuse a short id with a request for the full id. Short ids from `--all` rows belonging to *other* projects cannot be resolved; use the full id from `--json` for those. The operator operations [`cancel`](#workflow-cancel), [`abandon`](#workflow-abandon), [`pause`](#workflow-pause), [`resume`](#workflow-resume) and [`restart`](#workflow-restart) take no short id: `--run` takes the run's full id, from any directory, and a prefix names no run. `archon workflow runs --json` lists each run with its full id.

### `workflow get`

Show detail for a single run by ID, regardless of status (unlike `status`, which is active-only). Use it to inspect both how execution progressed and, when declared, the workflow author's verdict. Exits non-zero when the run is not found.

A start that is still [queued](#workflow-run) has a run id but no run yet. `workflow get` with its full id then says so and exits `0`: what holds its resource now, with the limit; the run or start it queued behind when that is something else, such as a checkout, an item or the [run limit](/reference/configuration/#run-limit); each [hold](#hold) that keeps it, and each [run hold](#run-holds) on a run it names, with the command that withdraws the hold; and the command that withdraws the start. A drain passes over a held start even when its resource has room. Once a drain admits it, the same command shows the run. With `--chat-project-id`, a start of that project reads the same, and a start of another project is refused like an unknown id. `--verbose`, `--events` and `--throughput` add nothing, as there is no history. `--json` prints:

```json
{
  "id": "<run-id>",
  "status": "queued",
  "workflow_name": "plan",
  "codebase_id": "<project-id>",
  "host_id": "<host-id>",
  "resource": "plan",
  "slot": {
    "limit": 1,
    "source": "start",
    "holders": [{ "run_id": "<holder-id>", "workflow_name": "plan" }],
    "waiters": []
  },
  "blocker": { "kind": "run", "id": "<holder-id>", "run_status": "running" },
  "holds": [],
  "run_holds": []
}
```

`slot` is the limit, holders and waiting paused runs of the resource as [`capacity list`](#capacity) reads them, or `null` for a start on no named resource. A run in `waiters` holds nothing now, but counts against the limit and goes ahead of this start. `blocker` is what the start queued behind when it was recorded, a `run` or a `request` (another queued start), and is not updated after that; `run_status` is that run's status now. `holds` are the install, project and item holds that keep the start now. `run_holds` are the run holds on the `blocker` run and, when the resource is full, on its holders: such a run has ended, and the hold keeps its slots and checkout occupied. Each hold reads as `hold list --json` gives it. Something neither names, such as a provider's usage limit, can keep the start too. An id whose start ended without a run is still `not_found`, with a `message` that says how and `start` with its `status` (`withdrawn`, `skipped`, `refused`, `unmatched`, or `unreadable` when its record does not read) and its `receiptId`, `null` for a start no receipt made.

The id of a start that was [sent back](#workflow-run) from the queue answers for what the start is now: the request it queued under next, or its run, each under its own id. While it waits to be prepared again, the command says so and exits `0`, and `--json` prints:

```json
{
  "id": "<run-id>",
  "status": "pending",
  "workflow_name": "plan",
  "codebase_id": "<project-id>",
  "host_id": "<host-id>",
  "receipt_id": "<receipt-id>",
  "binding_id": "operator-start",
  "problem": null
}
```

`problem` is the fault that [stopped its last preparation](#a-start-that-was-not-prepared), or `null` when none did. A run can be `pending` too; only a start carries `receipt_id`.

A paused run can be ready to continue, because its time came, its event was signaled or its question was answered, while other runs keep it out of its resource. Such a run needs no answer: it stays paused until a [wake pass](#workflow-wake) finds room for it. In place of the wait it is past, `workflow get` then prints the resource with its limit, the runs that hold it now when they fill it, each [run hold](#run-holds) on them, and the time after which a wake pass tries the run again:

```text
  Waiting for resource 'plan': 1 of 1 held by
    run <holder-id> (plan)
  The run is ready to continue and needs no answer. The first wake pass after 2026-12-28T21:40:22.000Z tries it again.
```

A paused run that was refused before it goes first, and counts against the limit while it waits. When the holders do not fill the resource and only such runs keep this one out, the first of them is named instead:

```text
  Waiting for resource 'plan': 0 of 1 held, but an earlier paused run goes first:
    run <earlier-run-id> (plan)
  The run is ready to continue and needs no answer. The first wake pass after 2026-12-28T21:40:22.000Z tries it again.
```

Every `--json` view carries the same as `capacity_wait`:

```json
{
  "capacity_wait": {
    "resource": "plan",
    "since": "2026-12-28T21:39:22.000Z",
    "retry_at": "2026-12-28T21:40:22.000Z",
    "slot": {
      "limit": 1,
      "source": "start",
      "holders": [{ "run_id": "<holder-id>", "workflow_name": "plan" }],
      "waiters": [{ "run_id": "<run-id>", "workflow_name": "plan", "since": "2026-12-28T21:39:22.000Z" }]
    },
    "ahead": null,
    "run_holds": []
  }
}
```

`since` is when the run was first refused, and `retry_at` is `null` when no retry time is recorded. `slot` and `run_holds` read as they do for a queued start; `slot.waiters` lists this run too. `ahead` is the earlier waiting run in the second form, `{ run_id, workflow_name, since }`, and `null` while holders fill the resource. `capacity_wait` is `null` for any other run, also once the run is next and the resource has room for it but it has yet to continue, and absent when it could not be read.

```bash
archon workflow get <run-id>
archon workflow get <run-id> --json
archon workflow get <run-id> --verbose   # add the per-node summary and loop rounds
archon workflow get <run-id> --json --verbose
archon workflow get <run-id> --throughput
archon workflow get <run-id> --throughput --json
```

The text view includes the run's recorded cost and input and output tokens, for any run status. An ended run shows its totals:

```text
  Usage: cost $0.024, input tokens 8420, output tokens 2180, recorded by all 2/2 AI nodes.
```

Each metric is `complete`, `partial`, `unknown` or `not_applicable`. `complete` means every AI node that executed recorded that metric, and the usage is the one line above. Otherwise each metric carries its state and how many AI nodes recorded it, then one short line follows per gap, naming the node and the reason:

```text
  Usage: cost $0.024 (partial; 1/2 AI nodes recorded), input tokens 8420 (complete; 2/2 AI nodes recorded), output tokens 2180 (complete; 2/2 AI nodes recorded).
    review: cost not recorded (unsupported)
```

`partial` means some node did not record the metric or recorded only a floor. `unknown` means the report cannot say: the run's history could not be read, a total was not recorded, the recorded total disagrees with the node records, or a run that has not ended has recorded nothing yet. `not_applicable` means no AI node executed, and a run whose metrics are all `not_applicable` prints no usage line. Cost and token coverage are independent: a provider that reports tokens but not cost leaves cost unknown unless a node supplies the recorded cost, while the tokens stay complete. A `?` in place of a count means the number of AI nodes could not be established.

A run that has not ended, paused included, shows what has been recorded so far, never as `complete`:

```text
  Usage: cost $0.024 (partial; 1/2 AI nodes recorded), input tokens 8420 (partial; 1/2 AI nodes recorded), output tokens 2180 (partial; 1/2 AI nodes recorded).
    review: cost, input tokens and output tokens execution has no recorded end
    cost, input tokens and output tokens not final: the run has not ended
```

It counts what the final total counts: failed tries, finished rounds and branches, and child runs, those still in progress included. A working node counts only what it has recorded, and a plain `loop:` records its rounds when the loop ends. A run cancelled while no process executes it can report less than its last live figure.

A node reads its own run's spend so far with one command, in the `usage` field described below:

```bash
archon workflow get "$WORKFLOW_ID" --json | jq '.usage.totals'
```

A node of a [container run](/guides/container-isolation/) cannot: the host's CLI and its run records are outside the container.

None of these figures is an estimate or a certified bill. An ended run's are stored and never repaired: a readable node measurement does not replace a total the run did not record. Provider usage metadata is optional: a missing or malformed value prints `unknown`, and a recorded zero prints `0` (or `$0`). An unknown or malformed token-uncertainty marker makes both token counts unknown. A settled result card a conversation receives prints the same usage lines, and `Usage: unavailable (persisted run unavailable)` when the run's own records cannot be read. A run whose execution hands off omits usage because it has not settled.

Each [notice](/getting-started/operate/#notices-what-the-work-did) the run recorded prints as
a `Notice:` line, oldest first, and `--json` lists them as `notices`, each `{ at, node, text, labels }`.
The field is absent for a run with none, and under `--events`, which has their rows.

For a completed run whose end caused a start that was refused at its start limit or before
launch, it also prints the refusal under `Its next stage was refused:`, as a followed
`workflow run` does. It prints what the run's end recorded, also after a later step moved
the item on; [`workflow attention`](#workflow-attention) says whether it still stops the item,
and `trigger retry` checks a retry it names again when it runs. `--json` retains the raw usage values in `metadata`, including nulls or malformed
historical values, and adds a top-level `usage` in default, verbose and raw-event modes:

```json
{
  "totals": { "usd": 0.024, "inputTokens": 8420, "outputTokens": 2180 },
  "coverage": {
    "usd": {
      "state": "partial",
      "recordedNodes": 1,
      "expectedNodes": 2,
      "gaps": [{ "path": "review", "reason": "unsupported" }]
    },
    "inputTokens": { "state": "complete", "recordedNodes": 2, "expectedNodes": 2, "gaps": [] },
    "outputTokens": { "state": "complete", "recordedNodes": 2, "expectedNodes": 2, "gaps": [] }
  }
}
```

Per metric, `state` is the coverage printed in the text view; `expectedNodes` is how many executed AI nodes should have recorded the metric, or `null` when that count cannot be established; `recordedNodes` is how many of them did. `gaps` has one entry per node and reason for a node that did not record a usable figure: `unsupported`, `not_reported`, `unknown`, `not_applicable`, `invalid` or `incomplete` when the node itself recorded why it has no measurement, `partial_measurement` when it recorded only a floor, or what the report found, such as `unfinished_execution`, `measurement_source_absent` or `record_unreadable`. A gap about the run rather than a node has no `path`: `history_unavailable`, `history_absent`, `total_unavailable`, `total_invalid` or `total_mismatch`, or `run_not_ended`, which every metric of a run that has not ended carries. A gap about a child run carries that run's id in `runId` and its reason, such as `child_unavailable`, `child_usage_mismatch` or `child_cycle`. Nodes that recorded are counted, not listed. An ended run's stored totals are read, never recalculated or repaired.

`--throughput` adds **effective output throughput**, not model decode speed, beside the
usage summary: output tokens divided by execution duration in seconds (`tok/s`). Each
terminal agent attempt has its own row identified by node path, invocation, loop iteration
path and attempt ID. Failed attempts count too. Run and model totals divide summed output
tokens by the summed durations of those same eligible attempts, rather than averaging
rates. Tool work and thinking within an attempt are included; durable waits, pauses and wrapper durations are excluded. Concurrent attempts each contribute their own
duration, so this measures model work rather than scheduler throughput. Only attempts
physically recorded on the run count; child runs are separate rows in `workflow runs`.
Running and paused runs show terminal agent attempts and exclusions for terminal or
suspended loop attempts recorded so far, without estimating unfinished work.

Only provider-reported output tokens with a positive usable duration enter the calculation.
`N nodes without token data` counts excluded attempts, including recognizable historical
agent rows without explicit token-source provenance. Missing or invalid durations have a
separate exclusion count; missing tokens take precedence so the counts do not overlap.
Unavailable rates display `unavailable` (JSON `null`); provider-reported zero is `0 tok/s`.
All own terminal and suspended `loop:` attempts are excluded and counted as
`N loop nodes not measured` on run and model summaries (`loopNodesNotMeasured` in JSON). Their persisted durations can
include approval pauses, and the records do not distinguish safe durations. This exclusion
takes precedence over missing tokens or duration. A suspended attempt that later completes
or fails counts once; feedback that starts a new attempt counts separately. Historical
aggregate restatements do not count as attempts. Historical rows that cannot be identified as agent or loop executions
are outside the sample.
Historical rows retain their recorded provider and requested model (`model_usage.requested`,
then `model`); resolved-only model names are not substituted. Typed execution bindings
remain authoritative. Missing provider/model binding components remain distinct
`not recorded` groups. These rates inherit the stored counts and their limitations, including Codex's resumed-turn
first-snapshot accounting edge case; they do not repair old capture errors or establish
benchmark decode performance.

JSON adds a top-level `throughput` report with `nodes` and `summary`, retaining unrounded
rates, eligible `outputTokens`/`durationMs`, `measuredExecutions`, `nodesWithoutTokenData`,
`nodesWithoutDuration` and `loopNodesNotMeasured`. It combines with `--verbose` and
`--events` without replacing the existing `nodes`, `events` or metadata usage fields. No new persistence is written.



`workflow status`, `workflow runs`, and `workflow get` report two independent facts:

- **Execution status** (`pending`, `running`, `paused`, `completed`, `failed`, or `cancelled`)
  controls terminality, resume and cancellation, filters, and CLI exit behavior. A `cancelled`
  run whose metadata holds `cancelled_by_node` (`{ node_id, reason }`) was ended by its own
  `cancel:` node, not by an operator, and is not a failure.
- **Authored outcome** is the outcome a completed run declared through `returns.outcome`:
  `succeeded` or `failed` for a boolean, the value for a named outcome. Only the write that
  completes the run records it, so a run that has not completed shows none. Human output labels
  it separately when present. JSON carries it as the nullable `completed_outcome` field beside
  `status`, and the boolean form also as the older nullable `outcome` field.
- **Reason** is why a run that ended needs a look, in up to two short lines: for a failed
  outcome, what the `returns:` node said (its first lines, or its text fields as `key: text`);
  for a failed run, the first line of its first failed node's error, falling back to the
  run's own error when no failed-node error is available, including launch failures. A failed
  node's recorded kind leads its line, as in `(schema_unmet) the answer was rejected`. `workflow get` prints
  it as `Reason:` under the status and carries it as `reason` in `--json`; both are omitted
  when the record holds no reason text. The full value stays in `terminal_record`.

The axes may disagree without either being rewritten: `completed` with authored outcome `failed`
means execution finished normally but the workflow judged the work unsuccessful. A null outcome
means the workflow did not declare one, the run has not completed, or the run predates the field.
What the `returns:` node said before a later failure or pause stays in its `node_completed` event. In that case human output keeps its status-only
presentation. [`workflow run`](#workflow-run) prints no outcome: its exit code follows execution
alone, so a run that completed with outcome `failed` exits 0, and a run its own `cancel:` node
ended, which is recorded `cancelled`, also exits 0. Read the outcome with `workflow get`.

Verbose JSON node summaries include `execution` for newly recorded work. It identifies the
invocation, attempt, provider, requested model and any model the provider reported. Inner retries
share an invocation; each retry has its own attempt. A new loop-group iteration creates new body
invocations. Resuming unfinished work keeps its invocation identity.

`nodes` holds each loop body node once, with its latest round. For a run that entered a
`loop_group`, `--verbose` also prints a `Rounds:` block, and `--json --verbose` adds
`loop_rounds`: one entry per round, in order, each with its `loop_group_path` (frames
outermost first, iterations from 1) and the body nodes it reached, with `state`, `error`, `failure_kind` (a failed node's recorded kind),
`started_at` (the invocation's first attempt), `duration_ms` (every attempt's recorded duration summed,
so a retry counts, the wait between attempts does not; absent until the last attempt ends),
`output` (bounded as stored, with `output_truncated`): a completed node's output, or the
stdout a failed `bash:` or `script:` node recorded, and a completed node's `structured_output`. A round still running lists the node it is in;
nodes it has not reached are absent. A nested loop's rounds are separate entries whose path
extends the outer round's. The field is absent for a run that ran no loop, and under `--events`.
The API's `GET /api/workflows/runs/{runId}` serves the same rounds as `run.loop_rounds`.

The run's starting checkout appears as `checkout_baseline` in JSON and as the `Start:` line
in human output. The engine observes it once, right after the run wins its execution claim
and before the first node, and never rewrites it; a resume keeps it. A Git observation gives
the commit, that commit's tree, whether the worktree was clean or dirty (with staged,
unstaged, and untracked counts), and, when Archon created the run's branch, the commit it was
cut from. `not_git` means the directory is not in a Git repository; `unavailable` means the
engine could not read it. `null` means not recorded: the run predates this field or never
started. Node execution records carry the same observation as `invocation.checkoutStart` and
`attempt.checkoutStart`, so you can see which commit each node started at.

Ctrl-C on [`workflow run`](#workflow-run) stops only the follower: it leaves the run or
queued start as it is and prints how to end it.
The process that executes the run is the detached executor `workflow run` starts, or a
`trigger execute`. When SIGINT or SIGTERM reaches that process, it stops the run without losing
it: it records why the run stopped, and the run stays `failed`, which is the resumable status:
it is accepted by `workflow resume --run <run-id>`.
For a `failed` run, human output adds a `Stopped:` line naming the interrupt and the
signal, above the usual `Error:` line. JSON carries the same fact as `metadata.stop_reason`, an object with the
categorical `reason` and the `signal` that arrived. Resuming the run clears it, so a run
that resumed and then completed does not keep reporting an interrupt. Runs that stopped
before this field existed carry no `stop_reason`.

After recording why the run stopped, the owner ends the process tree of every `bash:` or
`script:` node still running, including an `until_bash` check, so a resume does not overlap the
interrupted attempt, apart from the escapes below. A node counts as running until its output
closes, so a background job that still writes to the node's output ends with it. On macOS and
Linux the detached executor runs each node in a process group it owns. A `trigger execute` run
directly in a terminal runs those subprocesses in their own session, so they have no
controlling terminal, and a small watcher process ends the node's process group if the owner dies before its teardown does (a
terminal hangup, a second Ctrl-C, `kill -9`); a run whose stop was never recorded stays
`running`. A process that starts its own session or process group (`setsid`, a daemon)
escapes this. On Windows the tree is ended from the node's root process, so a descendant whose
root already exited is not reached, and an owner killed before its teardown leaves the tree
running.

Each usage observation is either `{ source: "provider", value: ... }` or unavailable. Reasons
separate unsupported reporting, a supported value not reported, unknown capability, non-provider
work and invalid reported numbers. A reported zero stays zero. Historical nodes omit `execution`
when their rows lack these facts; they do not receive a guessed model or start time.

`timing.durationMs` is elapsed wall time, not active compute time. Resumed loop durations can
include time spent paused.
`execution.binding.sessionPreview` holds at most eight session-ID characters; the full id is
in the node's `sessionIds`, described below. JSONL
transcripts retain the names `node_start`, `node_complete` and `node_error`; their `execution`
metadata describes the same fact as the durable node event. Suspended nodes remain active and
appear as running until their wait resolves.

A `workflow:` fan-out node whose children did not all complete prints a `Fan-out work:`
line with the tally, then up to 10 unfinished slots (item index, outcome, child run and
error). The rest are counted as `… and N more`; the complete record is
`terminal_record.nodes[].fan_out_outcome` in `--json`, or `nodes[].fanOutOutcome` with
`--json --verbose`. The text view shows it under the terminal record for a finished run and
under the node with `--verbose`. See
[fan-out join semantics](/reference/workflow-language/#a-completed-fan-out-node-is-not-completed-child-work).

Every `workflow get --json` shape includes `terminal_record`. The API detail endpoint,
`GET /api/workflows/runs/:runId`, exposes the same value as `run.terminal_record`.
The engine persists this record with the terminal status transition, including detached
runs and failures before a reporting node. It contains observed node states and skip
causes, the selected `returns:` value or its explicit unavailability, and an artifact
manifest. Historical runs without a record and active resumed runs report `null`.

An event-query failure exits non-zero with `error: "workflow_events_unavailable"` in
JSON and the cause in `message`, for example the engine tables a PostgreSQL database has
lost and [how to recreate them](#home-recreate-tables); it does not masquerade as a missing
historical record.

A completed run's record has `result_commit`: `{ "held": true, "commit": "<sha>" }` when
the checkout was clean at that commit when the run's `returns:` node completed and when the
run completed, the commit its result holds at, or `{ "held": false, "reason": ... }` with
`dirty`, `not_git`, `unavailable`, `unborn`, `moved` (HEAD moved after the `returns:`
node completed, even to another commit and back, or a `mutates_checkout: false` run ended on
a commit other than its start or saw HEAD move since its first pass began), `concurrent`
(another node of its layer ran, or could still start, beside the `returns:` node) or
`unobserved` (no `returns:` node completed in the pass that completed the run, HEAD or its
branch keeps no reflog to show it did not move, or a `mutates_checkout: false` run has no git commit or
mark recorded for its start, as on a resume after an earlier pass completed a node). Runs
completed before it was recorded have none and hold at no commit. See [the result that holds
at this run's commit](/reference/workflow-language/#the-result-that-holds-at-this-runs-commit).

When the run holds proof that it created its worktree, the record has
`worktree_disposition`; a completed run has it only when that worktree is on the run's own
generated branch (launched without `--branch`). `{ "disposition": "release" }` means the
completed run's checkout was clean and every commit on its HEAD and branch was on a
remote, whether or not the branch was published, so the engine removes it after the
completion write, keeping the local and remote branch. The record is written before the
removal, so a removal that is refused because work appeared in the meantime, or that
fails, leaves the checkout and the run's output says so. Otherwise it is
`{ "disposition": "retained", "reason": ... }` with an optional `detail`. A completed
run whose checkout is kept for uncommitted changes, unpushed commits, another run or a
failed check also prints a warning naming the path:

| Reason | Meaning |
|---|---|
| `resumable` | The run failed and can resume; `workflow abandon` attempts release, and names the step that removes a checkout it keeps, or the stale sweep can release eligible checkouts |
| `cancelled` | The run was cancelled; `workflow abandon` attempts release, and names the step that removes a checkout it keeps |
| `workspace_retained` | The originating platform keeps its workspaces |
| `in_use` | Another claimable run uses the checkout; `detail` names it |
| `uncommitted_changes` | The checkout has uncommitted changes; `detail` names which kind, including an edit to a file flagged skip-worktree or assume-unchanged that `git status` does not show |
| `unpushed_commits` | A commit on the HEAD or branch is on no remote; `detail` gives the count |
| `published_branch` | Written by earlier versions: the configured remote had the branch |
| `check_failed` | The check could not run; `detail` gives the error |

The artifact manifest records paths, sizes, and typed metadata observed at termination.
It survives later file deletion, but does not preserve file contents or contain previews.
Its `limitations` array identifies missing roots, unreadable entries, invalid metadata,
and excluded links. The scan is bounded, and each bound is a limitation of kind
`unsupported_entry`:

- `node_modules` and `.git` directories are not walked; each is recorded with code
  `excluded_directory`.
- The scan stops after 10,000 entries. It records code `entry_limit` at the first entry it
  did not list; entries after it in sorted depth-first order are not listed.

The scan runs just before the terminal write, outside its database transaction. Files may
change during the scan, especially during cancellation: this is an observation, not an
atomic filesystem snapshot. When a run's artifacts directory was not scanned before its
terminal write, the manifest is empty and records a `root_unavailable` limitation with code
`not_observed`. The human terminal-record display lists up to 20 non-engine file paths,
counts engine-internal files instead of listing them, and reports truncation and inventory
limitations with their codes. The persisted manifest and `--json` output list every entry the
scan observed within those bounds. The separate leave-behind file listing reflects the
filesystem when you query it.

`leave_behind.artifactFiles` lists the files a person or an agent would open, capped at
200 for display. Each directory contributes its own files before its subdirectories,
sorted by name, so a run's top-level reports lead the list. It excludes the engine's
own `$ARTIFACTS_DIR/.archon/` child: the typed-artifact and node-outcome listings and
node-output spills the engine writes for itself, which on a long run outnumber the reports.
Nothing leaves the list quietly: `leave_behind.artifactFilesOmitted` reports how many
engine-internal files were skipped (`internalFiles`), whether the display cap was
reached (`truncated`), and any directory the walk could not read (`unreadable`). Human
output prints the same facts under the file list. The console run page leaves out the
same child and nothing else, so both show a workflow's own dotfiles.

Human output includes `Transcript: <path>`. Every successful JSON shape includes the
same value as `transcript_path`, including verbose node summaries and raw events. A
historical run whose storage location can no longer be resolved remains inspectable and
reports `null` (human output says `(unavailable)`) instead of guessing a path from the
current directory.

For both commands, `--json --verbose` adds a `nodes` array. Nodes are ordered by the
first appearance of each node in the deterministically ordered event stream. Every
entry includes `nodeId` and `state`; nodes with a start event include the original ISO
`startedAt`, and terminal nodes with both start and end events include `durationMs`.
A failed node includes `failureKind`, the recorded kind a `retry.on_error` policy targets
(such as `schema_unmet`), and the text views print it before the error as
`Error:  (schema_unmet) ...`.
Completed nodes with recorded output include `output` (the full persisted text),
`outputTruncated` (whether persistence truncated it), and `outputPreview` (the first
200 characters followed by ASCII `...` when longer). These fields also apply to
replayed prior successes and to `workflow runs --json --verbose`. Empty output is
`output: ""`; nodes without recorded output omit these fields. `outputTruncated: true`
means the persisted text is incomplete, even though `output` returns all of that text.
Successful bash and script output stays bounded to 32 KiB in persistence; this view
does not load spill files. Human output keeps the short preview. Failed nodes include
`error` (or `Unknown error` when none was recorded). Failed `bash:` and `script:` nodes
also include `exitCode` (the numeric process exit code, absent for spawn failures,
timeouts, and cancellations) and, when the subprocess wrote to stdout before failing,
`output`, `outputTruncated`, and `outputPreview`. Unlike a completed node, a failed
node keeps only the last 2,000 characters of stdout, exactly as written, and
`outputTruncated: true` means earlier text was dropped. A node a resume reset for re-running (`always_run`, or a stale cached success)
reads `pending` until its new attempt starts, matching `terminal_record.nodes`.
Nodes whose provider reported a session include `sessionIds`: the full
session id of each attempt and loop iteration, in order. Human `--verbose` output prints
them on a `Session:` or `Sessions:` line, so you can continue a node's conversation in
the provider's own tool, for example with `claude --resume <id>`. Claude Code finds a
session by the directory it ran in, so run it from the node's working directory: the run's
worktree when the run used one.

Add `--events` to `--json --verbose` to return raw `events` rows instead of `nodes` for
debugging. Raw events are not the recommended integration surface.

### `workflow artifacts`

List the files a run left in `$ARTIFACTS_DIR`, or print one of them. Reads the store and filesystem directly; no server needs to be running.

```bash
archon workflow artifacts <run-id>                 # list every artifact file
archon workflow artifacts <run-id> --json
archon workflow artifacts <run-id> review/report.md # print one file's bytes
archon workflow artifacts <run-id> review/report.md --json
```

`<run-id>` accepts the same short ids as `workflow get`: a unique prefix from the project directory, or the full id from any directory. A start that is still [queued](#workflow-run) has no artifacts: the command says it is queued and exits `1`. One [sent back](#workflow-run) to be prepared again reads the same way.

The list is uncapped. Files under the engine's own `.archon` child are counted, not listed. `--json` returns `{ "runId", "artifactsDir", "files", "internalFiles", "unreadable" }`, where `artifactsDir` is the absolute directory and `unreadable` names directories the walk could not read. A run that wrote nothing lists no files and exits `0`. A run whose output location cannot be resolved exits `1` instead, so an empty list always means the run wrote nothing.

With a path, the command writes the file's exact bytes to stdout. `--json` returns `{ "runId", "path", "content" }` with the content as UTF-8 text, and fails for a file that is not valid UTF-8; read that one without `--json`. A path that does not exist, names a directory, or resolves outside the run's artifacts (`..`, or a symlink pointing elsewhere) exits `1`. Under `--json` every failure is one `{ "ok": false, "runId", "error" }` document.

### `workflow logs`

Print the run's existing JSONL transcript, or follow it as rows are appended:

```bash
archon workflow logs <run-id>
archon workflow logs <run-id> --follow
archon workflow logs <run-id> --follow --format text
```

Without `--follow`, the command copies the snapshot that exists at invocation time to
stdout and exits. With `--follow`, it announces the resolved local path on stderr, waits
for a live run's file to appear, and streams appended bytes until the run becomes
`completed`, `failed`, or `cancelled`. A paused run is still live: the follower stays
attached across pauses and resumes, reading the same file. Each resume appends one
`workflow_resume` row (the run's first execution writes `workflow_start`). A transcript
an older version wrote may also hold `gate_decision` rows from the removed approval gate.

Stdout is the transcript's exact JSONL, with no log messages or wrapper document. Each
line is one persisted event and fields may be added over time, so consumers should parse
the fields they need and tolerate others.

Provider activity (agent text, thinking, tool calls with their input and output,
warnings, MCP status, compaction, subtasks, hooks and state) is written as
`provider_event` lines: the line frame (`type`, `workflow_id`, `ts`, `step`) plus the
engine envelope `attemptId`, `seq`, `observedAt` and `event`, where `event` is the
provider's object unchanged. `seq` counts one node attempt's events from 0. Transcripts
written before this line type have `assistant` lines (`content`) and `tool` lines
(`tool_name`, `tool_input`) instead, with no step, call id or output. `--json` is invalid because the output is
already JSONL and a live stream cannot satisfy the CLI's one-document JSON contract;
`--events` is also limited to `workflow status/get`.

`--format text` reads the same transcript, with the same snapshot and follow behaviour,
and prints it for a person instead: workflow start, resume, completion and failure; what the
start had to [tell the operator](/getting-started/operate/#notices-what-the-work-did) and any
worktree a completed run kept with the reason, as `Notice:`; node
start, completion with its duration, failure and skip with its cause; and each subprocess's retained output with its exit code. Each node is named
by its node id, and a command node's start line also names its command.

A node's provider activity is indented beneath it: agent text in full, thinking on one
line, one line per tool call, and each call's outcome naming the tool with its exit code
and the last lines of its output. Warnings, MCP servers that failed, need auth or are
disabled, compaction, subtask starts and ends, failed or cancelled hooks, and waits on
the user get one line each; progress-only events (running subtasks, started or
successful hooks, connected or pending MCP servers) are left out.
`provider_event` lines record their node, so when parallel nodes interleave a `[node]`
line marks each switch. The older `assistant` and `tool` lines record no node and are
indented without a label. Rows the text view does not render (watchdog renewals,
historical rows, row or event types newer than the CLI, or a line that is not JSON) are
left out; `--format jsonl`, the default, keeps every row.

A missing or empty snapshot exits `1`; for a live run the diagnostic points to
`--follow`. Follow mode waits while the run is live, performs a final read after a
terminal status, and exits `1` if a terminal run never produced content or if the file
shrinks. When the process that executes the run is gone, it says so once on stderr, names
the commands that continue or abandon the run, and keeps following. Stopping the follower only stops the reader. It never resumes, cancels, or
otherwise changes the run.

A start that is still [queued](#workflow-run) has no transcript yet. Without `--follow`, the
command says on stderr that it is queued and what it waits for, and exits `1`. With
`--follow`, it says the same, waits until the start is admitted, and then follows its run. A
start that was sent back to be prepared again is treated the same way. A start withdrawn,
skipped or refused meanwhile exits `1`.

Transcripts can contain user prompts, tool inputs, and retained subprocess output. Treat
access to the local file as access to the run's input and execution data.

### `workflow wait`

Block until a run reports attention: it finished, awaits an answer to an attention wait, has an overdue live tool call, or lost its execution owner while still
non-terminal. Then print what it needs. This is the intended
partner of `workflow run --no-follow --json`: take the `runId` from the start and wait on it,
instead of polling `workflow get` in a loop.

The answer a pause is waiting for does not have to come from a person. An
orchestrating agent can supply it with [`workflow answer --ref`](#workflow-answer) just as a
reviewer can; the engine only reports that one is owed, and who answers is the waiting
host's business. The ref names the pause (`<run-id>:<occurrence>`, from the reported
`attention.occurrence`), so the answer is refused if the run has moved to a different pause in
the meantime, and the refusal names the ref of what the run asks now.
For an attention wait, the output carries `attention.kind: "attention"`, the authored
message, the paused node id, the `form`, the `options` an answer may choose from (with
each option's `does` when the wait declares it), and the `recommendation` when there is one.
Answer it with [`workflow answer`](#workflow-answer); use `archon workflow abandon
<run-id>` if the run should not continue.

An overdue tool returns `result: "attention"` with `attention.kind: "stalled_tool_calls"`, `status: "running"`, the affected `runId`, and `calls` naming nodes, providers, tools, sanitized titles, timestamps, `elapsedMs`, and `stalledForMs`. Exit `0` means attention was found; it does not mean the run completed. Inspect with `workflow logs`, request recovery with [`workflow end-turn`](#workflow-end-turn), or explicitly cancel if appropriate. This advisory grants no approve or resume action. Reattaching returns it immediately while active. When a parent waits on a child, the advisory names the child's run id.

```bash
archon workflow wait <run-id>
archon workflow wait <run-id> --json
archon workflow wait <run-id> --json --timeout 900
```

There is no default timeout. Pass `--timeout <seconds>` when the host needs an upper bound.

A start that is still [queued](#workflow-run) is waited for too: the command waits until a
drain admits it, then waits on its run. `--timeout` covers both together. While a hold keeps
the start, the wait lasts until the hold is withdrawn. A start [sent back](#workflow-run) to be
prepared again is waited for in the same way, and the answer's `runId` is the run it becomes.

`archon workflow wait --item <key>` waits on an [item](#items) instead of one run. It
watches every run on the item that has not ended at call time, plus every run that starts
on the item while it waits, and returns when the first of them reports something, as
`workflow wait <run-id>` would for that run. Runs that had already ended are history and
do not end the wait, unless one is resumed in place while waiting; it is then watched
too, and reported even when it has already ended again by the time the wait looks.

A start on the item that waits for a slot, for a hold or to be prepared has no run yet. The
command says so on stderr, waits until the start is admitted, and then waits on its run.
`--timeout` covers that time too. A start that is withdrawn, skipped or refused ends the wait
only when nothing else on the item is live or waiting, with exit `1`.

Each result names its run: one line per run, or
under `--json` one `{ "ok", "action": "wait", "item", "results": [...] }` document whose
`results` hold exactly what `workflow wait <run-id> --json` prints for each run or start, and
whose `ok` is false when the exit status is `1`. A start that was never queued has no run id: its
result has `runId: null`, with the `receiptId` and `bindingId` that name it. Runs that reported
together are all listed. An item with no live run and no waiting start is refused rather than
waited on (`reason: "no_run"`, exit `1`, listing the item's runs). Exit codes are as below: `0`
when a run reported, `3` when the timeout passed first.

Exit codes describe the command, not the run:

| Exit | Meaning |
| --- | --- |
| `0` | The run reported something: it finished (`completed`, `failed` or `cancelled`), awaits a response, needs attention, has an overdue tool call while still running, or lost its execution owner. The status is data on stdout. |
| `3` | The timeout passed with the run still live, or its start still queued. The `--json` payload carries `observedStatus`, which is `queued` for such a start, or `pending` for one that waits to be prepared. |
| `1` | The wait itself failed: unknown run id, a start that was withdrawn, skipped or refused, or does not read (`not_found`, with the `message` and `start` that [`workflow get`](#workflow-get) gives), unreachable database, or output that could not be delivered. |

Owner loss is also exit `0`: the wait obtained a typed answer, but Archon did not
invent a terminal status or change the run. Its JSON result is `owner_lost` with the
persisted non-terminal `observedStatus` and no `attention` or terminal `status` field.
A slow or incomplete owner handshake is not evidence of loss; the wait retries until
it can attach, observe attention, or reach an explicit timeout.
After verifying that the run's work has stopped, release its persisted state with
`archon workflow abandon --run <run-id>`.

The owner endpoint is local to one host and, on POSIX, one user. `owner_lost` is
reported only when the run's recorded execution owner is on this host and user and its
endpoint is gone. When the owner ran on another host or as another user, as with a
PostgreSQL database shared by several machines, or the run records no owner, the wait
cannot tell whether the owner is alive. It says so on its `waiting` line and keeps
watching the run's stored state until it changes or `--timeout` passes. `abandon` prints
the host the run recorded and says when it is not this one. The console applies the same rule from the server's host and user, showing "Running · owner not answering" or "Running · owner unknown" instead of live progress. The page of a run that attention lists as `owner_lost` says "Owner gone".

`--json` emits one document. On a wake it carries the attention value:

```json
{ "ok": true, "action": "wait", "runId": "…", "result": "attention",
  "attention": { "kind": "terminal", "runId": "…", "status": "completed", "at": "…" } }
```

`attention.kind` is one of:

- `terminal`: the run finished; `status` is `completed`, `failed`, or `cancelled`.

- `attention`: a `wait: attention` needs an answer to `message`, in its `form`
  (`message`, `approval`, `select` or `multi_select`). `options` lists the ids an answer may
  choose (none for `message`, `approve` and `reject` for `approval`), each with its `does`
  text and `value` when the wait declares them; `recommendation` is the option the wait
  recommends, when it declares one; and `occurrence`
  identifies this pause. A parent blocked on a `workflow:` sub-run wakes when the chain
  below it reaches a wait, and `runId` is the sub-run you answer; a parent blocked on a
  sub-run that is merely still running wakes nobody.
- `usage_limit`: node `nodeId` hit a provider usage limit, or a rate limit that outlasted
  its retries. Nothing needs an answer: the run continues by itself at `resumeAt`. Resume
  it to try sooner, or cancel or abandon it to stop it.
- `unreadable`: the run is parked but nothing here can describe or continue it. `reason`
  says why and `detail` says what: `paused_without_wait` (paused with nothing recorded),
  `child_run_missing` or `child_chain_too_deep` (a sub-run it waits on cannot be followed),
  `continuation_given_up`, or a pause an older version recorded that this version does not
  interpret: `removed_approval_gate` (an approval gate, interactive loop gate, old sub-run
  or write-back gate) or `wait_without_pause_id` (an event or attention wait from before
  pauses had an identity). Nothing resumes, answers, labels or signals those two, and any
  ref on such a run, including a `legacy:` or gate ref an older version handed out, reads
  this item, never `item_moved`; their text names only `workflow abandon --run <run-id>`.
  It also reports `reason: source_release_not_continued` for a container paused by a
  host-local captured-source read failure. Resume that container by hand on a host
  that can read its source; see [Operate runs](/getting-started/operate/).

Two pauses deliberately do **not** wake a waiter, because neither is owed a response: an
attention wait that has already been answered and is awaiting continuation, and a
[`wait:` node](/reference/workflow-language/) whose timer or event has not fired.

Once the wait is watching, it says so once on stderr: one plain sentence, or under `--json` the
same envelope with `"result": "waiting"` and the status it attached on:

```json
{ "ok": true, "action": "wait", "runId": "…", "result": "waiting", "observedStatus": "running" }
```

When the owner cannot be checked from this host, the line adds `"ownerLiveness":
"unknown"` and, if the run recorded one, the owner it names:

```json
{ "ok": true, "action": "wait", "runId": "…", "result": "waiting", "observedStatus": "running",
  "ownerLiveness": "unknown", "recordedOwner": { "host": "build-2", "pid": 4242, "uid": 501 } }
```

For a queued start, a line with `"observedStatus": "queued"` comes first, whose `start` is the
document [`workflow get --json`](#workflow-get) prints for it; for a start sent back to be
prepared again, both say `pending`. The line above follows once
its run is admitted and watched.

Until its first line the command prints nothing. A run that already has something to report answers on the first read and never prints the line.

The run id may be the short prefix printed by `workflow runs`. Once the wait returns,
inspect the run normally with `workflow get <run-id>`.

### `workflow attention`

List, count, stream or read the [attention queue](/getting-started/operate/): readable paused
runs that need an answer or inspection, stalled running runs, and observable provider usage- and rate-limit waits.
Batch reads report unreadable stored rows and affected paused parents through `degraded` warnings, described below.
Branch on `kind`: `ask` accepts answers, `usage_limit`
continues automatically after reset, and `unreadable` needs inspection. `stalled` is a node of
a running run whose open `calls` made no progress since `quietSince`; it takes no answer, and
[`workflow end-turn`](#workflow-end-turn) ends the turn and discards its unfinished work.
`stopped` is an
item that nothing moves: its last step failed, ended in an outcome no step followed and left
no ask or wait, left asks or waits that have all closed with no step after them, or was a
top-level run that was cancelled or abandoned (`cancelled: true`). Nothing is listed while
anything on the item still moves it (an open ask or wait, a queued or unprepared step start,
or another step pending, running or paused). A stop that names a refused start that still
stands is the exception for an unprepared step start, which does not hold it back; a live or
queued run of the refused stage's own workflow, one that observes the item included, holds
that refusal. An item with parts is not listed for a quiet
stop, and one that depends on an open item, or on an item with a step pending, running or
paused (merged or not), is not listed for any stop but a failure; a refused start on it is
held by the same rule. A refused start on its item that the stop does not record (a fire, a
schedule, a webhook, a label, a linked start, or one an earlier step caused), whatever its
reason, is shown on the stop, in `refusedStarts` with its reason, fix and retry (the admin's
`trigger retry ... --grant` for one refused at its limit), rather than as its own
`refused_start`, so the item is one entry. It takes no
answer, and its text gives the two actions that close it: a new step on the item (not a run
of a workflow that observes it), or [ending the item](#item-end); so does
[recording its merge](#item-merge-record) ([kinds](/getting-started/operate/)). A run
that failed with stop reason
[`outcome_unknown`](/reference/workflow-language/#a-failure-whose-outcome-is-unknown) is a
`stopped` item too, also as a child run or with no item; it names the nodes whose outcome is
unknown, offers `resume` and `abandon`, and closes only when the run is resumed or abandoned.
`no_waker` (not in `--watch`) is one item for the whole install, in every scope: the due continuations a wake
pass would take while no waker passes, the event rules nothing reads and the starts nothing
drains, with the commands that start a waker; it takes no answer
and closes once a waker passes ([kinds, and what keeps it away](/getting-started/operate/)). A waker records a pass
only when it settles, so while one waker is in a pass longer than the grace and a second has
recorded and exited, `no_waker` can be listed even though the first is alive; it clears when
that pass settles and the live waker records again.
`unread_trigger_files` is one item for the whole install, in every scope: each trigger file
with `on` that does not read, as `files: [{ file, reason, fix }]`, or the triggers directory
itself when it cannot be listed. Each file starts nothing and fails no run; a run whose end it
may bind, at its completion or when its asks settle, records it on its stop as `handOffIncomplete`, which [`trigger retry --ref`](#trigger) hands
on once the file reads. It takes no answer and closes once each
file is fixed or removed ([`trigger check`](#trigger-check) reports the same files).
`event_sources` is one item for the whole install, in every scope: each event source or binding
file that does not load, and an old sources file the install still names, as
`files: [{ file, reason, fix }]`. Every other binding runs, and a watcher that had loaded an earlier
version of the file keeps running that one. It takes no answer and closes once each file loads or
is removed, or [`event move`](#event) has moved the old file.
`container_leaked` is a managed container an ended container run left behind because its
removal still failed after the engine's retries: `leakedBy` (the run, null when the container's
record names none), `container` (`envId`, `name`) and the Docker `error`. The run keeps its own
status. [`workflow release-container`](#workflow-release-container) retries the removal; it takes
no answer and closes once the container is removed.
Read-only.

```bash
archon workflow attention --json                                   # this project
archon workflow attention --json --all                             # the whole install
archon workflow attention --json --project acme/web --label ci=other
archon workflow attention --json --sort label:urgency
archon workflow attention --json --all --count-by label:class
archon workflow attention --json --count-by label:class --since 30d
archon workflow attention --json --count-by answerer --since 30d
archon workflow attention <run-id> --json                          # one item
archon workflow attention --ref <ref> --json                       # one open item, by the ref the queue gave it
archon workflow attention --watch --json --all                     # what needs someone, as it happens
archon workflow attention --watch --json --label stage=merge       # one queue's questions
archon workflow attention --watch --notices --json                 # also runs that ended or resumed, and notices
archon workflow attention --notices --since 24h --json             # the notices runs emitted in a window
archon workflow attention --notices --since 24h --count-by label:kind
archon workflow attention --watch --protocol --json                # the full sync protocol, for programs
archon workflow attention --watch --protocol --json --after <cursor>  # resume it
archon workflow attention --wait --json --all                    # every open item now, with a cursor
archon workflow attention --wait --after <cursor> --json --all   # block until something changed since it
```

The default scope is the current project, resolved from the working directory as [`state`](#state) resolves it. `--all` covers the install. `--project` takes a registered project by its project id, project name or project key (`archon project list` shows them). A key no registered project has, including an unregistered directory's `@cwd/<basename>-<digest>`, is refused as a mistyped project is, not listed as empty; list such a directory's runs from the directory itself, or with `--all`. A refused `--project` exits 2, as an operation refusal does; with `--json` it prints `{ ok: false, action: "attention", error, refusal: { code, message, ... } }`, where `code` is `unknown_project`, or `project_ambiguous` with `candidates` for a name or key several projects share. A run is in scope when its project id matches, when both sides have one, and otherwise when its project key matches, so a run paused before its project was renamed is still listed under the new name. Under [`--chat-project-id`](#global-options), list, count and watch use the selected project whatever the working directory; `--all` and a `--project` naming another project are rejected.

`--label k=v` filters must all match. `--sort label:<key>` compares the label's value as a plain string and puts items without it last. `--count-by` replaces the list with counts.

`--count-by` counts the items open now. Add `--since` to count the attention waits opened in a window instead, whether each has been answered or is still open, so a class of question that recurs stays visible after its runs continue. `--since` takes a duration in minutes, hours, days or weeks back from now (`40m`, `24h`, `7d`, `2w`) or an ISO date or time. Scope and `--label` filters apply as they do to the open count. This count reads each wait's `wait_started` event, so it uses the labels the wait opened with and ignores later [`workflow label`](#workflow-label) writes. A wait opened by an Archon version that did not record labels on that event counts under no label (`value: null`, shown as `(no '<key>' label)`). Gates, usage-limit waits and waits of deleted runs are not counted. `--since` needs `--count-by`.

Each group of a `--since` count also carries `recommendations: { asked, answered, followed }`: the waits that opened with a recommendation, those of them that were answered, and those answers that chose the recommended option. Text output prints them after the group when any wait carried one. `--count-by answerer`, which needs `--since`, groups the waits by who answered: each entry has `answeredBy`, which is `{ declared }` for a name given with [`--as`](#workflow-answer) or an operator token (an operator answer with neither records the install operator: `ARCHON_USER_ID`, else `$USER`, else `operator`), `{ userId }` for an answer through a chat platform or the signed-in web console, and null for waits still open and answers recorded before this rule (0.19 and earlier recorded none for an unnamed operator). The count groups on `answeredBy` alone: neither how the name was established (`byProof`) nor the run an answer was given from (`fromRun`) forms a group, so an answer from inside a run without `--as` counts under the install operator. These numbers come from the `wait_started` and `wait_answered` events alone. `wait_started` records the wait's `occurrence`, `form`, the `options` ids offered, `other` when the reserved option is offered, and the recommendation's `option` and `confidence`; it never records the message, an option's label or the recommendation's reason. A wait opened by an Archon version that did not record them counts as carrying no recommendation.

`--json` prints `{ ok, action: "attention", scope, items }`, or `counts` in place of
`items` with `--count-by`. With a run id it prints `{ ok, action, runId, item }`, where
`item` is null when there is no queue item; a parent blocked on sub-runs resolves to the
item of the child that holds the pause, or to its own `unreadable` item for a missing
child, a revisited run, or a tree exceeding 500 runs. A descendant with unreadable stored
origin data can instead make a single read fail. Batch lists omit a parent blocked on an
unreadable paused descendant and report that child through `degraded`; if the descendant
is not paused, they report the affected paused parent instead. An absent parent does not
mean its block has cleared. An unknown run id prints `error: "not_found"` and
exits `1`. The item shape is described in the [Operate page](/getting-started/operate/#queue-items).

`--ref <ref>` reads the open item the queue lists under that ref, from any directory, exactly
as the list shows it: anyone who can reach the install reads every item. Only an answer or a
withdrawal is held to the rule of the run behind the item. It is the `attentionGet`
operation, so it prints and exits as [answering by ref](#answering-by-ref) does:
`{ ok: true, item }`, or a refusal with exit `2`: `unknown_ref`, `item_closed` (with
`closedAs` for an ask: `answered`, `withdrawn` or `replaced`) or `item_moved` (the pause the
ref named is over; `movedTo` is the ref of what its run asks now). `--data-file <path|->`
takes `{ "ref": "<ref>" }` instead. A ref takes no other `workflow attention` flag.

Batch list and count reads add an optional `degraded` array when a paused row or a descendant
needed to project its attention item cannot be read. Each entry has the shape
`{ "type": "degraded", "reason": "run_unreadable", "runId": "<id>" }`.
`runId` identifies the unreadable paused row, or an affected readable paused parent when
its unreadable descendant is not paused. It is present only for install-wide reads;
the unreadable row's project membership cannot be established.
Warnings survive label and project filters. Readable items remain available, counts cover only
readable matches, and mixed reads still exit `0`. Text output prints a repair advisory per warning.
Healthy JSON omits `degraded`. Operator logs retain safe run IDs without stored origin contents;
use the logged unreadable run ID to locate the data to repair, since a warning may name its
readable parent instead. Read again after repair.

**`--watch`** streams the queue instead of reading it once, and writes a line only when
someone has to act: `attention` for an item that takes an answer or a look (the open
items first, each with its message, options and recommendation), `resolved` or
`unmatched` when an item it wrote closes or leaves the `--label` filter, `terminal` for a
run that failed or that completed with `outcome: "failed"`, `owner_lost`, `degraded` when
a run could not be read, and `error`. It writes nothing for a run that completed with any
other outcome, was cancelled or resumed, and it has no
heartbeat, so a silent stream does not prove it is reading. Every JSON line carries
`needs`: `answer`, `look` or `nothing`. The watch writes the first two, and the close of an
item it wrote, which needs `nothing`
([what each means](/getting-started/operate/#stream-the-queue)). Combine it with `--label k=v`
to watch one queue or class of question. With `--json` each line is one compact JSON
object. Without it each line is text a reader can act on: an ask is a short block with its
labels, the question's first line, the recommendation and its reason, each option with what
it does, and the commands that answer that occurrence, including the `--recommended` form
when a recommendation exists; a failed run, a lost owner and an unreadable item name the run and the reason a failed outcome gave, and the
command that shows more; a lost owner also names the item the run holds, if any (`item` on the JSON line), and gives `resume` beside `abandon`; the close of an ask is one line. The list prints the same blocks, except that the
usage-limit waits of one provider and credential print as one block naming each run it holds and the `credential use` command that switches it, and `workflow attention <run-id>` prints the whole message. An open ask a completed run left
is headed by its ref, `open ask`, its project and item key, and when it opened, and prints
its whole question and context in every form, since its run is no longer paused. Read the watch unfiltered: a
filter in the pipe can hold lines until the watch ends. Scope and `--label` work as for the list;
`--sort`, `--count-by` and a run id are refused. See
[Stream the queue](/getting-started/operate/#stream-the-queue).

**`--notices`**, with `--watch`, also writes the `needs: "nothing"` lines that say what
happened to work: a run that completed, was cancelled or resumed, and each [`workflow notice`](#workflow-notice) a run emits. It leaves
out `ready` and `bookmark`. It cannot be combined with `--protocol`.

**`--notices --since <40m|24h|7d|2w|ISO>`**, without `--watch`, lists the notices runs emitted
in the window, oldest first, one line each: time, text, labels. Scope and
`--label` apply as for the list. `--count-by project|label:<key>` counts them instead.
`--json` prints `{ ok, action: "attention", scope, since, notices }`. A run id, `--sort`
and `--count-by answerer` are refused.

**`--protocol`**, with `--watch`, writes the full sync protocol, for a program that keeps its
own copy of the open set: one `attention` line per open
item in scope and an identifier-free `degraded` warning for each batch report of an affected
paused run (an unreadable row or a readable parent whose descendant cannot be read),
then `ready`, then follows changes any process commits, as
`attention`, `resolved`, `unmatched`, `terminal`, `resumed`, `owner_lost` and idle `bookmark` lines.
Every run line carries the run's `workflow` and `parentRunId`, so a consumer can keep
top-level runs or one parent's children. A failed `terminal` line carries `cause` with the
failed node and its recorded error class when available; `cause` is null for failures
outside a node, including launch failures, and for runs without terminal records. A recorded
`launch_failed` event carries the run ID and a `reason`: up to two lines of the refusal's
message when start refused the run in preflight, else
`["launch failed before the first node"]`, without error text. Read the full error with
`archon workflow get <run-id>` or
`archon trigger inspect <receipt-or-request-id>`
([fields](/getting-started/operate/#the-full-protocol-for-programs)).
Repeated run-projection failures send an identifier-free `degraded` line with
`reason: "run_unreadable"` and the last handled `cursor`, without exiting. Independent
readable deliveries can continue while unreadable deliveries are omitted. An open ask whose row turns unreadable stays open, with one `degraded` line, rather than reading as `resolved`. Store-wide
projection outages retain the cursor and retry. Check the operator log and reconnect
after repair to refresh the open set; replay from before the gap for historical transitions.
Later bookmarks do not establish repaired coverage.
With `--json` each line is one compact JSON object; without it, a short sentence per
change. Scope and `--label` work as for the list; `--sort`, `--count-by` and a run id are
refused. **`--after <cursor>`**, valid only with `--protocol`, takes the `cursor` of an earlier line and, after the
snapshot, replays readable feed events strictly after it. Multiple lines can share an
event cursor; resuming after it excludes all of them. For a partially handled event,
replay from an earlier checkpoint as described in the guide. A `degraded` warning means replay may have
gaps; use the repair and replay steps above. The line shapes and the consumer contract are in
the [Operate page](/getting-started/operate/#the-full-protocol-for-programs). Exit codes: `0` when a signal or a
closed stdout stops the stream (a closed stdout is noticed at the next line), `1` when it
cannot start or an output write fails for another reason, `4` when the store cannot read the stream's cursor, an `--after` cursor this
install did not issue or the stream's own position (with `--json`, the last line is
`{"type":"error","error":"cursor_invalid","needs":"look"}`; rerun without `--after`).

#### Waiting for a change

**`--wait`** answers once and exits, for an agent that acts when a command returns (a
background command whose exit wakes it, or a command in an outer loop). Without `--after` it
prints every open item in scope at once. Its scope is a registered project, so in an
unregistered directory it needs `--all`. With `--after <cursor>` it waits until the items differ
from what the cursor describes, then prints one batch. A write that opens, changes or closes
an item, from any process, wakes the wait at once on PostgreSQL and within about a quarter of
a second on SQLite. An item that opens or closes when a clock passes (a wait going overdue, a
claim's lease ending, a usage limit resetting) wakes the wait at that moment. The kinds only
a probe finds (an owner gone on this host, `no_waker`, a trigger file that does not read) wake
it within about two seconds: while any process on a host waits on attention, one of them
probes these every two seconds and wakes every waiter when the result changes. A waiting
process takes that turn itself, so no server is needed. When the prober exits or is killed,
the next waiting process on the machine takes over at its next probe. Only a prober on another
machine with the same host id is waited out, for up to 30 seconds; until then those kinds show
at the next wake or at the timeout. A wait reads the list only when woken or at its timeout:

```json
{ "ok": true, "outcome": "changed", "cursor": "af1.…", "items": [ … ], "open": ["<ref>", …] }
```

`items` are the items new or changed since the cursor: a new ask, or any change to an open
item, a label, its priority or what it asks, delivers it again. `open` is every ref still
open, so a ref of the cursor missing from it closed; the caller keeps no list of its own.
`degraded` is added as for the list when a row does not read; an item whose run stops reading
stays in `open` and is never reported closed, and a degraded row alone does not end a wait.
Pass the next `cursor` to the next call. `--timeout <seconds>` is a whole number from 0 to
240 (default 240): text that is not a whole number (`--timeout 1s`) is a usage error naming the
flag, exit `1`, and a number out of range is refused as `input_invalid`, exit `2`. When the timeout
passes first, it prints `{ "ok": true, "outcome": "timeout", "cursor": "…" }` and exits `3`.
Every kind is covered, also those that open with no event (`stalled`, `usage_limit`,
`owner_lost`, `no_waker`).

The cursor is opaque and stores nothing: it is a short digest of each item handed out,
signed with this install's credential key (`TOKEN_ENCRYPTION_KEY`, or `ARCHON_HOME/credential-key`), so any process of the install takes it, and one with another key refuses it. A cursor
from another install, an altered one, or text that is no cursor is refused `cursor_invalid`
(exit `2`); start again without `--after`. At worst a cursor delivers an item again. Scope and
`--label k=v` work as for the list: the current project by default, `--project <id|name|key>`
for another, `--all` for the whole install. Pass the same scope on every call: the cursor
does not record it, so a call in another scope sees the difference as changes and closes.
`--chat-project-id` is refused. It cannot be combined with `--watch` or the list's other
flags. `--data-file <path|->` takes the same input as JSON, `{ after?, timeout?, project?,
all?, label? }`; given neither `project` nor `all`, the working directory's project is filled
in as for the flags. Over HTTP it is `POST /api/attention/feed`, where no `project` means the
whole install, as for the list's route.

HTTP: `GET /api/runs/attention` takes `project`, `all`, `label` (repeated), `sort` and
`countBy` (`project` or `label:<key>`; it counts open items, so not `answerer`), and returns `items` beside the console's `runs`, or `{ counts }`. A server has
no working directory, so without `project` it covers the whole install.
`GET /api/attention/get?ref=<ref>` reads one item by its ref. `POST /api/attention/feed` waits for a change, as `--wait` does.

### `workflow notice`

Say what a run did, from inside one of its nodes, for whoever watches attention with
`--notices`. The run does not pause and nobody can answer. See
[Notices](/getting-started/operate/#notices-what-the-work-did).

```bash
archon workflow notice "Merged pull request 7 into dev" --label kind=merged --label pr=7
```

| Flag | Effect |
| --- | --- |
| `--label <k=v>` | A label readers filter and count by; repeatable, at most 16, each value at most 200 characters |
| `--json` | Print `{ ok, action: "notice", runId, count, limit }`, or `{ ok: false, error }` with `reason` when the engine refused the notice itself |

The text is one line of at most 300 characters with no control characters, which labels
may not contain either, and a run may emit 50 notices. The command
exits 1 without recording anything when the text or labels are outside those bounds
(`reason: "invalid"`), when the run has reached its limit (`run_limit`), when the run is
not running (`run_not_running`), and, with no `reason`, when a label is not `key=value` or
it is not called from a workflow node: it reads
`WORKFLOW_ID` and `ARCHON_NODE_EXECUTION` from the node's environment, and the two must
name the same run. Put the text after `--` when it may start with a dash.

### `ruling`

Record a ruling on an item: a decision made about the item without a question having been
asked, such as "leave the chat readers for a follow-up". Every later read of the item shows it
with the answers, and a run on the item can read it through
[`item()`](/reference/workflow-language/#reading-the-item-a-run-belongs-to). The engine
stores the text and never reads it.

```bash
archon ruling record --project acme/widgets --item issue-42 --text "Leave the chat readers for a follow-up" --as triage-agent
archon ruling withdraw --ruling <ruling-id>
archon ruling record --data-file <path|-> [--as <name>] [--json]
```

`ruling record` and `ruling withdraw` are operator operations: the CLI and the HTTP API
([`POST /api/ruling/record`](/reference/api/) and [`POST /api/ruling/withdraw`](/reference/api/))
reach the same `rulingRecord` and `rulingWithdraw` entries, take the same input and give the
same result and refusals. They take no positional and no `--chat-project-id`: a record names
its project itself, and a ruling id names one ruling across the install. `--data-file` takes
the same input as JSON: `{ "project", "item", "text" }` to record, `{ "ruling" }` to withdraw.
Only the operator or an admin may record or withdraw a ruling, since a ruling reaches every
later run on the item. Rulings need the database store.

| Flag | Effect |
| --- | --- |
| `--project <id\|name\|key>` | Record: the project the item is in, by project id, project name or project key |
| `--item <key>` | Record: the item the ruling is on. A key nothing has named yet is written as a new item, as a start would write it |
| `--text <text>` | Record: the decision, as the stages that read the item's answers will see it; not blank |
| `--ruling <id>` | Withdraw: the ruling, by its id. The ruling stays in the item read with `withdrawn` set; a ruling is withdrawn once |
| `--as <name>` | The name you declare for yourself, recorded as a claim nothing checks |

Called from inside a workflow node, a ruling or a withdrawal records the node's run and node as
`fromRun`, read from the node's environment.

A stage whose binding takes the item's answers as an input
([`{ "item": "answers" }`](/guides/workflow-triggers/#start-a-stage-again-when-its-asks-are-answered))
receives them when its start is caused, fixed in the start. So the change does not reach a
start already waiting on the item, queued or not yet prepared, and the result names each one:

- `ruling record` lists every start a trigger receipt caused before the ruling. It runs without
  the ruling.
- `ruling withdraw` lists every start a trigger receipt caused after the ruling was recorded and
  before it was withdrawn. It runs with the withdrawn ruling still in its inputs. A start caused
  before the ruling never had it, so it is not listed.

A start you queued by hand is not listed: it takes no item answers. The report changes no start.
A queued one is stopped with [`archon trigger withdraw --request <request-id>`](#trigger), and one
not yet prepared with `archon trigger withdraw --request <receipt-id> --binding <binding-id>`; a
[hold](#hold) on the item (`archon hold set --project <p> --item <key>`) only keeps it from
starting meanwhile. A start whose trigger file
changes before it runs is built again from the item as it then stands, so it carries the change
even when it is listed: the report reads when the start was caused, which a rebuild does not
move. A stage that reads the item live through `item()` sees the change either way.

The text output names the ruling, then each such start with how to stop it, or says that no
start waiting on the item was caused before the ruling (for a withdrawal, while it stood). Under `--json` both print
`{ "ok": true, "ruling", "item": { "projectKey", "key" }, "unreached": [...] }`, `ruling` as
the item read lists it. Each `unreached` entry is
`{ "phase": "queued", "requestId", "workflow", "receivedAt" }` or
`{ "phase": "unprepared", "receiptId", "bindingId", "workflow", "receivedAt" }`; `workflow` is
`null` when the start's stored launch does not read.

A refusal exits `2` and writes nothing. Under `--json` it prints
`{ "ok": false, "refusal": { "code", "message", ... } }`:

| `code` | Meaning |
| --- | --- |
| `unknown_project` | Record: no project matches `--project`. |
| `project_ambiguous` | Record: several projects share the name; `candidates` lists each `{ id, name }`, to name one by ID. |
| `unknown_ruling` | Withdraw: no ruling has the id. A withdrawal's own record is not a ruling either. |
| `already_withdrawn` | Withdraw: the ruling was already withdrawn. |
| `not_permitted` | Only the operator or an admin may record or withdraw a ruling. |
| `input_invalid` | A value is malformed, such as blank text. |

### `item end`

End an item: say that nothing more will happen on it, such as a duplicate, work done by hand
elsewhere, or an experiment. An item that [stopped](/getting-started/operate/) or whose last
run failed then rests: its stop leaves [`workflow attention`](#workflow-attention), and so do
the refused starts already on it, and [`runs --item`](#workflow-runs) shows who ended it, when and why.
A run that failed with an unknown outcome is the exception: it stays listed and keeps the item
`failed` until it is resumed or abandoned.
Nothing ends an item by age. A workflow ends one when a run completes with an outcome it lists
in [`returns.ends`](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs):
the engine records the same end, `via engine`, naming the workflow and the outcome.

```bash
archon item end --project acme/widgets --item issue-42 --reason "Folded into issue-40" --as triage-agent
archon item end --data-file <path|-> [--as <name>] [--json]
```

`item end` is an operator operation: the CLI and the HTTP API
([`POST /api/item/end`](/reference/api/)) reach the same `itemEnd` entry, take the same input
and give the same result and refusals. It takes no positional and no `--chat-project-id`: it
names its project itself. `--data-file` takes the same input as JSON:
`{ "project", "item", "reason" }`. Only the operator or an admin may end an item, since an end
changes how every reader sees an item other users' runs are on. Ends need the database store.

| Flag | Effect |
| --- | --- |
| `--project <id\|name\|key>` | The project the item is in, by project id, project name or project key |
| `--item <key>` | The item to end. A key nothing has named is refused; an end never writes an item |
| `--reason <text>` | Why nothing more will happen on the item; not blank |
| `--as <name>` | Who ends the item, recorded as a claim nothing checks. Without it the end records the install operator: `ARCHON_USER_ID`, else `$USER`, else `operator`. Over HTTP an [operator token](/reference/api/#operator-tokens) names who ends it |

Called from inside a workflow node, an end records the node's run and node as `fromRun`, read
from the node's environment.

The end changes no run. It holds until a step starts on the item again: a new step or a queued
start of one on the item, or a [resume](#workflow-resume) of one of its steps or a run below
one, opens the item, with no further command, and the item's next stop is listed as usual. A
run of a workflow that declares [`observes: true`](/reference/workflow-language/#workflow-fields),
and a queued start of one, is not a step: it neither opens the end nor keeps it from holding. A
trigger start not yet prepared, while a [hold](#hold) keeps it or before its host's next drain,
has no role yet: it opens the end only once it is prepared and queued as a step, or its run
exists. The rule reads the runs that exist now: deleting runs the end saw
([`workflow cleanup`](#workflow-cleanup)) leaves it holding, and deleting the run that opened
the item lets the end hold again. Ending the item again records a new end.

While the end holds, the [refused starts](#workflow-attention) (`refused_start`) on the item
leave attention, and so does a stop that names one; the end names those that stopped the item
when it was recorded. The end hides them and does not clear them. The work that opens the item
usually does: a step or a resume is work those refusals did not see either, and a queued start
of a step holds them back until its run starts. A step that a sibling binding of the same
receipt or engine event started opens the end without answering the refusal, so it shows again.
A start refused while the end holds is hidden too, for the same reason. An end that cannot be
read hides nothing. A refused start whose key names no item has no end to hide it.

The text output says the item ended, then lists each refused start on it that leaves attention,
with its ref, workflow and when it was refused, or says there is none. Under `--json` it prints
`{ "ok": true, "end", "item": { "projectKey", "key" }, "refusedStarts": [...] }`: `end` as the
item read shows it under `ended`, and each refused start as
`{ "ref", "receiptId", "bindingId", "workflow", "refusedAt" }`, `workflow` null when its stored
intent does not read.

A refusal exits `2` and writes nothing. Under `--json` it prints
`{ "ok": false, "refusal": { "code", "message", ... } }`:

| `code` | Meaning |
| --- | --- |
| `unknown_project` | No project matches `--project`. |
| `project_ambiguous` | Several projects share the name; `candidates` lists each `{ id, name }`, to name one by ID. |
| `unknown_item` | The project has no item under the key. |
| `item_active` | Something on the item is still active or waiting; `blocker` names the first found: a step on the item, or a run below one of its steps, that is pending, running or paused (`{ kind: "run", runId, status }`), a queued start of a step (`{ kind: "queued_start", requestId }`), an open ask (`{ kind: "open_ask", ref }`), or an open wait (`{ kind: "open_wait", runId }`). A trigger start not yet prepared refuses nothing. Let what it names end, or cancel, abandon, withdraw or answer it, then end the item. |
| `not_permitted` | Only the operator or an admin may end an item. |
| `input_invalid` | A value is malformed, such as a blank reason. |

### `link`

Record a link from one item of a project to another, or end one. A link is a
directed relation the engine stores and reports; it ranks or starts nothing because of a
link by itself. An active `depends_on` to an open item keeps a stop of the item that is no failure, a refused
start or start limit included, out of [`workflow attention`](#workflow-attention) while it
waits; a failed run stays listed. See [when nothing follows
a run](/guides/workflow-triggers/#when-nothing-follows-a-run). A trigger file can start a stage on an item when the items linked to it
end a workflow; see [start a stage on an item when the items
it links to end](/guides/workflow-triggers/#start-a-stage-on-an-item-when-the-items-it-links-to-end).
An active `part_of` gives an item that records no [landing branch](#landing) the
branch of the item it is part of, and makes the item it points at a work order, whose state
the read derives from its members: open while one is open, done once every one has merged,
ended, or is a work order that is done. Both items' reads show it
([`runs --item`](#workflow-runs)), and a run on either item can read it through
[`item()`](/reference/workflow-language/#reading-the-item-a-run-belongs-to).

```bash
archon link record --project acme/widgets --item issue-42 --kind depends_on --to issue-17
archon link record --project acme/widgets --item issue-42 --kind part_of --to order-3 --as triage-agent
archon link withdraw --link <link-id>
archon link record --data-file <path|-> [--as <name>] [--json]
```

`link record` and `link withdraw` are operator operations: the CLI and the HTTP API
([`POST /api/link/record`](/reference/api/) and [`POST /api/link/withdraw`](/reference/api/))
reach the same `linkRecord` and `linkWithdraw` entries, take the same input and give the same
result and refusals. They take no positional and no `--chat-project-id`: a record names its
project itself, and a link id names one link across the install. `--data-file` takes the same
input as JSON: `{ "project", "item", "kind", "to" }` to record, `{ "link", "project"? }` to
withdraw. Only the operator or an admin may record or withdraw a link, since a link reaches other items.
`--json` prints `{ ok, link, created }` for a record (`created` is false when the same active
link was already recorded, and nothing is written) and `{ ok, link }` for a withdrawal. A refusal
exits 2 with its code: `unknown_project`, `project_ambiguous`, `self_link` (both keys name one
item), `unknown_link`, `outside_project`, `already_ended` or `input_invalid` (a kind that is not
one of the three included). Links need the database store.

| Kind | Read from `--item` to `--to` |
| --- | --- |
| `depends_on` | `--item` waits for `--to` |
| `part_of` | `--item` is a piece of the whole `--to` |
| `duplicate_of` | `--item` goes away; `--to` stays |

| Flag | Effect |
| --- | --- |
| `--project <id\|name\|key>` | Record: the project both items are in, by project id, project name or project key. Withdraw: refuse with `outside_project` unless the link is from an item of this project |
| `--item <key>` | Record: the item the link is from. A key nothing has named yet is written as a new item, as a start would write it |
| `--kind <kind>` | Record: `depends_on`, `part_of` or `duplicate_of` |
| `--to <key>` | Record: the item the link points at, in the same project; written too when nothing has named it |
| `--link <id>` | Withdraw: the link, by its id. The link stays in both items' reads with `ended` set; a link is withdrawn once |
| `--as <name>` | The name you declare for yourself, recorded as a claim nothing checks |

Called from inside a workflow node, a record or a withdrawal records the node's run and node as
`fromRun`, read from the node's environment. A script links its run's own item with
[`linkItem`](/guides/script-nodes/) in `archon:script`.

### `item list`

List where a project's items stand now: which are in flight, which wait, and which need a
decision. Every item of the project is read, whether or not it has a run, and placed by the
same standing rule as every other item read (`standing`, as [`runs --item`](#workflow-runs)
shows it). Without `--state` it lists the items that are not settled: every state but `done`
and `resting`. So an item between runs, waiting on CI or on an ask, is listed, and a merged or
ended item is not. An accepted start puts its item on the list at once: until the start is
prepared the item is `queued`, waiting on that start and on any [hold](#hold) that keeps it.

```bash
archon item list --project acme/widgets                  # running, waiting, queued, failed, stopped
archon item list --project acme/widgets --state done
archon item list --project acme/widgets --state failed --state stopped --json
```

| Flag | Effect |
| --- | --- |
| `--project <id\|name\|key>` | The project, by project id, project name or project key |
| `--state <state>` | Keep the items standing in this state: `running`, `waiting`, `queued`, `failed`, `stopped`, `done` or `resting`; repeatable. Without it, every state but `done` and `resting` |
| `--json` | Print the result, or `{ ok: false, refusal: { code, message } }` |

Items come most recently active first. Each prints its state, key and title, the run it stands
at, and one line for each thing it waits on; then comes a count of the project's items in each
state:

```text
waiting  issue-42: Add dark mode
  run 9f2f7d72-…  build  completed (built), ended 2026-12-01T11:00Z
  waits on event 'checks' about 3c1e0ab, due 2026-12-01T12:00Z

failed   issue-43
  run 7036a44c-…  build  failed, ended 2026-12-01T10:30Z
  attention stopped:7036a44c-…: build failed: tests failed
```

`--json` prints `{ states, items, totals }`: `states` the states read, and `totals` how many
items of the project stand in each state, whatever `--state` keeps. An entry of `items` is short:

| Field | What it holds |
| --- | --- |
| `item` | The item's `id`, `projectKey`, `key` and `title` |
| `standing` | Its `state`, the `runId` it stands at, and the `pack` it counts for |
| `run` | That run: its live step, else its last, with its `status`, `outcome` and times. Its stage is `pack.workflow`, or `workflow` for a run of no pack. Null when no step has a run |
| `waitsOn` | What is open on it, each by `on`: `attention` (a question or a stop, with the `ref` that answers or reads it and its first line as `text`), `event` (such as checks finishing), `item` (an open dependency), `start` (a start that has not begun), `hold`, `time`, `signal`, `sub_runs` or `resume` (an operator's pause) |
| `degraded` | Its runs that could not be read |

To read one item's runs, answers and links, use [`workflow runs --item`](#workflow-runs).
`item list` is an operator operation: the HTTP API ([`POST /api/item/list`](/reference/api/)),
the chat agent and the MCP connector's `operate_read` reach the same `itemList` entry, with the same input, result and refusals.
Anyone may read it. It refuses `unknown_project`, `project_ambiguous`, and `input_invalid` for a
state that is not one above, and exits 2 on a refusal. Every call places every item of the
project, so it costs more on a project with a long history. It needs the database store.

`item list` reads where items stand now; [`workflow items`](#workflow-items) is the history
read: the items with a run started in a window.

### `workflow items`

Read the items of the current project that had a run in a window, a page at a time: the
history read. To see which items are in flight now, use [`item list`](#item-list). Each
item is read whole, as [`runs --item`](#workflow-runs) reads it: all of its runs in start
order, not only those in the window, its open questions, its answers and rulings, its
merge and its `degraded` parts. Only `runs --item` adds up what the item spent and says how
complete each run's figures are.

```bash
archon workflow items                       # the last 30 days
archon workflow items --since 7d --json
archon workflow items --after <cursor> --json
```

| Flag | Effect |
| --- | --- |
| `--since <40m\|7d\|24h\|2w\|ISO>` | Start of the window, as [`metrics`](#metrics-name) takes it; default 30 days before `--until` |
| `--until <ISO>` | End of the window, exclusive; default now |
| `--limit <n>` | Items a page, 1 to 100; default 20 |
| `--after <cursor>` | Read the page after the one that returned this cursor. It carries the project and the window, so it cannot be passed with `--since` or `--until` |
| `--json` | Print the page, or `{ ok: false, error }` |

An item is in the window when one of its own runs (not a `workflow:` sub-run) started in
`[since, until)`. Items are ordered by their id. The order carries no meaning; it is what a
cursor resumes from, so following each page's cursor returns every remaining item once,
over the window the first page fixed. The project is found as `runs --item` finds it.

`--json` prints `{ window: { since, until }, items, next }`, where each entry of `items` is
the document `runs --item --json` prints, without the item's `spend` and each run's
`spend.coverage`, and `next` is the cursor of the following page, or
null on the last. Here a run's `spend` is the total stored on it, so for a run that has not
ended it is null or left from when it last stopped (paused, failed or cancelled); read what
such a run has spent so far with
[`workflow get`](#workflow-get) or `runs --item`. The command exits 1 for a directory with no registered project, a malformed window
or limit, and a cursor that is not one this read returned or is for another project. Items
need the database store. It is the host command behind the `archon:script`
[`items()`](/reference/workflow-language/#reading-a-projects-items-over-a-window) export, and
`GET /api/items/window` returns the same page over HTTP.

### `workflow result`

Read one run's returned result and outcome, in the project of the run `--project-of` names.

```bash
archon workflow result <run-id> --project-of <run-id> [--json]
```

Both ids are full run ids. `--json` prints `{ id, workflow, pack, status, outcome, startedAt,
completedAt, cancelledByNode, result }`, where `cancelledByNode` is `{ nodeId, reason }` for a
run ended by its own `cancel:` node (null for any other run, and for one recorded before the
engine kept that node), and `result` is `{ kind: 'result', value }`, the value a
[`result_of` input](/reference/workflow-language/#reading-an-earlier-runs-result) naming the
run reads, or `{ kind: 'none', reason }` for a run still active, one that did not complete,
one with no `returns:`, or a text result past the output cap. It exits 1 with
`{ ok: false, runId, error }` when no run has either id (`not_found`), the `--project-of`
run belongs to no project (`no_project`), or the run is in another project
(`other_project`), and then prints nothing about the run. With `--chat-project-id`, both runs must be in that project, as for `workflow get`. A run whose terminal record does not read fails the command instead of reading as `none`. It needs no working directory.
It is the host command behind the `archon:script`
[`runResult()`](/reference/workflow-language/#reading-another-runs-result) export; to read any
project's run by id, use [`workflow get`](#workflow-get).

### `item merge-record`

Record that an item's change merged, as the forge reported it. The caller decides which
change belongs to which item, typically the step that merged the pull request or read it
back from the forge, or an operator who merged by hand, and the engine stores the fact. An
item with a recorded [change](#item-change-record) needs no such call: a run's end on it reads
the merge itself. A workflow script records its own item's merge with `recordMerge` in
[`archon:script`](/guides/script-nodes/).

```bash
archon item merge-record --project acme/web --item issue-42 \
  --change https://github.com/acme/web/pull/12 --at 2026-11-02T10:00:00Z --commit <sha> \
  [--branch main] --json
archon item merge-record --data-file <path|-> [--json]
```

`item merge-record` is an operator operation: the CLI and the HTTP API
([`POST /api/item/merge-record`](/reference/api/)) reach the same `itemMergeRecord` entry,
take the same input and give the same result and refusals. It takes no positional and no
`--chat-project-id`: it names its project itself. `--data-file` takes the same input as JSON:
`{ "project", "item", "change", "at", "commit", "branch" }`. Only the operator or an admin may record a
merge.

| Flag | Effect |
| --- | --- |
| `--project <id\|name\|key>` | The project the item is in, by project id, project name or project key |
| `--item <key>` | The item whose change merged |
| `--change <ref>` | The merged change as the forge names it, such as its pull request URL; 1 to 2048 characters, never parsed |
| `--at <ISO time>` | When the forge says it merged, with an offset |
| `--commit <sha>` | The merge commit, a full lowercase hash, when the forge reported one |
| `--branch <name>` | The branch the change landed on, recorded as the item's [landing branch](#landing) when it has none |
| `--json` | Print `{ ok: true, merge, recorded, outcome }`, or `{ ok: false, refusal: { code, message } }`; `outcome` only with `--branch` |

The fact is recorded once. A second report keeps the first and prints it with
`recorded: false`, so a caller can see a different `change`. Called from inside a workflow
node, it records the node's run and node as `fromRun`. A refusal exits 2: `unknown_item` for a
key nothing has named in the project (a merge never creates an item), `unknown_project`,
`project_ambiguous` for a project name several projects share, and `input_invalid` for a
malformed flag or a `--branch` that is not a valid branch name. Every later item read carries the fact as `merged`, and
[`workflow attention`](#workflow-attention) no longer lists the item as stopped, whatever its
runs did before or after the merge. Without `--branch` it records only the merge: an item's
landing branch stays as it was, or absent. With `--branch` it also records that branch as the
landing when the item has none, never replacing one, and `outcome` says what was written:
`recorded` (the merge and the landing), `landing_kept` (the merge; the item's landing stays),
or `already_recorded` (nothing: the item already had this merge and a landing, or a merge of
another change). It needs the database store.

A run that merges through [`archon forge pr.merge`](/reference/forge/#workflow-host-integration-and-audit)
records the merge on its item by itself, through this entry with `--branch` (`via: forge`), when the forge plugin reports the
merge time (`merged_at`), so a later `item merge-record` for that item keeps the forge's
record. So does one the forge refuses because the pull request is already merged, from the
facts of the earlier merge the refusal carries. An item that already has a merge keeps it;
for that same change it only gains the landing branch when it has none.
With a plugin that omits the merge time, nothing is recorded and the exit is what it would
have been: 0 for an applied merge, 1 for an already-merged refusal (on which `forge()` in
`archon:script` throws `ForgeError`).

A change merged any other way, such as with `gh pr merge`, the forge's web UI or a merge
queue, is recorded when a run on the item ends (a launch failure included), once the item has
a [change](#item-change-record) on record — or the run carries a `checkout_handoff` whose
branch has a pull request merged after its source run started — and no merge (`via: engine`,
`fromRun: null`).

### `item order`

Order an issue or pull request by its URL.

```bash
archon item order --url https://github.com/acme/widgets/issues/42
archon item order --url <url> [--priority] [--input <name=value>]... [--json]
archon item order --data-file <path|-> [--json]
```

The URL names everything else. Its repository names the one registered binding that takes orders
for it: a trigger file whose `order` a pack declared
([pack bindings](/reference/workflow-language/#pack-bindings)) and whose `pack` names that
repository. [`pack bindings --apply`](#pack-bindings) registers it. The binding's `order` makes the
item key and the start's inputs from the URL, and the start runs in the project the binding's
checkout is registered as. The start is then recorded exactly as
[`trigger fire --binding <that file>`](#trigger) with the same inputs records it: the same receipt,
resource, capacity and run-as user.

| Flag | Effect |
| --- | --- |
| `--url <url>` | The issue's or pull request's web URL, read by a [forge plugin](/reference/forge/) without a credential; the forge is not asked whether it exists |
| `--priority` | Give the item priority with the order, as `trigger fire --priority` does |
| `--input <name=value>` | A further input, one of those the binding lists in `order.accepts`; repeatable |

An item already in work is refused (`item_open`), also while its first start still waits to be
prepared, and of two orders made at once one is refused. An item is in work once anything was
started on it, until its change merged, an [end](#item-end) holds on it, or, for a work order, its
parts are done. An item that only has a title, a priority, a landing branch or a link was never
ordered. `trigger fire` keeps accepting a repeat, and a start fired by hand does not look at the
item.

The refusal says what the item is at and what frees it, with the commands:

- While a run or a start on it is live, or an ask or a wait is open, let that finish or stop it
  first; `item end` is refused until then.
- When a run failed with an unknown outcome, resume or abandon the run first; an end does not
  close it.
- A work order is freed by its open parts, which the refusal names: merge or end each. Ending the
  work order itself does not free it.
- Anything else, such as a stopped item, is free once you [end](#item-end) it. An item whose first
  start was refused in preparation is stopped too: [retry](#trigger) that start, or end the item.

`--json` prints `{ receiptId, project, item, bindingId, workflowName, status, runId, start }`:
`status` is `admitted`, `queued`, or `pending` while no drain of the binding's host has prepared the
start, and `runId` the run it admitted or queued. The refusals:

| Code | When |
| --- | --- |
| `url_unresolved` | No forge plugin reads the URL as an issue or pull request |
| `wrong_subject` | The binding takes orders for the other kind (`order.kind`) |
| `undeclared_input` | An `--input` the binding does not accept; `accepts` lists those it does |
| `unknown_repository` | The repository, or the binding's checkout, is no registered project |
| `no_order_binding` | No registered binding takes orders for the repository; files that do not read are named |
| `several_order_bindings` | More than one does; each file is named with the command that removes it |
| `item_open` | The item is in work; `standing` says where it stands, and `receiptId` names a start that waits to be prepared |
| `binding_unusable` | The binding cannot be fired, such as one whose run-as user this install does not know |
| `refused` | The start was recorded, then refused in preparation or at admission; `receiptId` and `reason` say which and why |
| `start_unreadable` | The start was recorded and a stored binding of it does not read, so nothing runs it until that is repaired; do not order again |
| `start_not_prepared` | The start was recorded and a fault stopped its preparation, so it [did not begin](#a-start-that-was-not-prepared); do not order again. `receiptId`, `reason` and `retry` say which, why and who tries it again |

It is an operator operation: [`POST /api/item/order`](/reference/api/), chat and MCP reach the same
`itemOrder` entry. Only the operator or an admin may use it, since the start runs as the binding's
user, whoever orders. It takes no `--chat-project-id`, and needs the database store.

### `item`

Set what an item is called, and give an item priority or clear it.

```bash
archon item title-set --project acme/widgets --item issue-42 --title "Checkout fails for saved cards"
archon item priority-set --project acme/widgets --item WO-12     # WO-12 and every item part_of it
archon item priority-withdraw --project acme/widgets --item WO-12
archon item title-set --data-file <path|-> [--json]
```

`item title-set`, `item priority-set` and `item priority-withdraw` are operator operations: the
CLI and the HTTP API ([`POST /api/item/title-set`](/reference/api/),
[`POST /api/item/priority-set`](/reference/api/) and
[`POST /api/item/priority-withdraw`](/reference/api/)) reach the same `itemTitleSet`,
`itemPrioritySet` and `itemPriorityWithdraw` entries, take the same input and give the same result
and refusals. They take no positional and no `--chat-project-id`: each names its project
itself. `--data-file` takes the same input as JSON: `{ "project", "item" }`, with `"title"` to
set a title. Only the operator or an admin may use them, since an item has no starter and its
priority reorders everyone's queued starts. A workflow node calling them through the CLI acts
as the operator. They need the database store.

| Flag | Effect |
| --- | --- |
| `--project <id\|name\|key>` | The project the item is in, by project id, project name or project key |
| `--item <key>` | The item. A title or a priority set on a key nothing has named yet writes the item, so a title can be set, or a work order given priority, before the item has a run |
| `--title <title>` | `title-set`: the title, one to 300 characters after trimming |

**Title.** Every read of the item returns the title beside the key: `workflow runs --item`,
`workflow items`, the attention queue and the API. The engine gives it no meaning and never
derives it from the key; whoever knows the title sets it, such as a pack's first stage from
the issue it read (`recordTitle` in `archon:script` sets the run's own item's). Setting it
again replaces it. An item no one titled reads `title: null`. Under `--json` it prints
`{ "ok": true, "item": { "id", "projectKey", "key", "title" } }`.

**Priority.** At each resource, a queued start of an item with priority goes ahead of every
ordinary queued start of the same host, and so does a queued start of any item `part_of` it
through an active link, at any depth. Within each group the queue stays first in, first out.
A slot a run already holds, running or paused, is never taken: priority only reorders starts
still waiting, and the next drain of the host (at a run end, a
[`workflow wake`](#workflow-wake) pass, or `trigger drain`) admits in that order. A new start
of a priority item may also pass an ordinary start of its host that is still queued while
there is room for it. Ordinary starts wait as long as runnable priority starts are queued
ahead of them; a priority start whose checkout or item another run holds is passed over like
any held start.

Priority is recorded on the item, so every later start of it honours it without its trigger
binding passing anything. [`trigger fire --priority`](#items) gives a start's item priority as
part of the fire. Setting it again changes nothing. `priority-withdraw` removes the item's own
priority; priority it has from an item it is `part_of` stays, and the text output names that
item: withdraw it there. Under `--json` both print
`{ "ok": true, "item": { "projectKey", "key" }, "priority" }`, `priority` as the
[item read](#workflow-runs) gives it (`null` after a withdrawal that leaves none). An older Archon
binary that opens the same database ignores priority and admits in the order starts queued.

A refusal exits `2` and writes nothing. Under `--json` it prints
`{ "ok": false, "refusal": { "code", "message", ... } }`:

| `code` | Meaning |
| --- | --- |
| `unknown_project` | No project matches `--project`. |
| `project_ambiguous` | Several projects share the name; `candidates` lists each `{ id, name }`, to name one by ID. |
| `unknown_item` | `priority-withdraw`: the project has no item under the key. A withdrawal never creates one. |
| `not_permitted` | Only the operator or an admin may set a title or a priority. |
| `input_invalid` | A value is malformed, such as a title that is blank or longer than 300 characters. |

### `landing`

Record the branch an item's change lands on. Every fresh run on the item is then cut from
that branch and proposes against it (`$BASE_BRANCH`), as [`--base`](#base-branch-precedence)
makes one run do, and so is every fresh run on an item that is [`part_of`](#link)
it and records no branch of its own. A work order made of several items records its branch
once, links its members to it, and their changes land together on that branch.

```bash
# The project's remote is origin here; name your remote's tracking branch.
archon landing record --project acme/widgets --item WO-12 --branch feat/checkout-redesign --from origin/main
archon link record --project acme/widgets --item issue-42 --kind part_of --to WO-12
archon landing record --data-file <path|-> [--json]
```

`landing record` is an operator operation: the CLI and the HTTP API
([`POST /api/landing/record`](/reference/api/)) reach the same `landingRecord` entry, take the
same input and give the same result and refusals. It takes no positional and no
`--chat-project-id`: it names its project itself. `--data-file` takes the same input as JSON:
`{ "project", "item", "branch", "from" }`. Only the operator or an admin may record a landing
branch, since it reaches every later run on the item. It needs the database store.

| Flag | Effect |
| --- | --- |
| `--project <id\|name\|key>` | The project the item is in, by project id, project name or project key |
| `--item <key>` | The item. A key nothing has named yet writes the item |
| `--branch <name>` | The branch it lands on; must be a valid branch name |
| `--from <start-point>` | Create the branch on the project's remote from this start point before recording it |
| `--json` | Print `{ ok: true, landing: { branch, recordedAt, fromRun }, item: { projectKey, key }, create }`; `create` is null without `--from` |

Recording again replaces the branch. A run already started keeps the base it recorded. A
run that merges through `archon forge pr.merge` records the merged pull request's base
branch as its item's landing by itself, together with the merge and under the same
conditions (the forge plugin reports `merged_at`, and the item has no merge yet or a merge
of that change), and only when the item has no landing yet, so later fresh runs on the
merged item stay on the branch it landed on. A landing already recorded, such as one set
with this command before the merge, is never replaced this way.

Without `--from`, the command only records, and does not check the remote, so a branch may
be recorded before it exists. With `--from`, it creates the branch on the remote first and
records it second. The branch name, the project and the calling node are checked before the
push, so a create that fails, or a record that would be refused, leaves the remote and the
item as they were. The branch is created in the project's registered checkout, on the remote
runs use: `worktree.remote`, else the automatically selected one. Over HTTP the push runs as
the server process, with its git credentials. A folder project, or a project with no remote,
is refused. The start point resolves in the project's repository after a fetch of that
remote, as [`workflow run --from`](#workflow-run) does: a commit, a local branch,
or a remote-tracking branch. Name `<remote>/main` for that remote's tip of `main`, such as
`origin/main`, or `upstream/main` when `worktree.remote` is `upstream`. Only that remote is
fetched, so another remote's tracking branch may be stale. There is no implicit default. A
branch the remote already has is left where it is, never moved, and is still recorded.
`create` is `{ remote, status: "created", commit }` or `{ remote, status: "exists" }`.
Nothing else creates a landing branch: a start never does.

A run checks the branch when it starts: a branch the project's remote does not have refuses
the run before its first node, naming the branch, the remote, where the branch came from, and
the command that creates it (`archon landing record --project <id> --item <key> --branch
<name> --from <start-point>`, filled in with the project and the item that records it, each
value shell-quoted when it needs quoting). It never falls back to the base branch.

The branch a run takes is found in this order: `--base` on the dispatch; the item's own
branch; the branch of the item it is `part_of` through an active link, nearest first (a
member of a member of `WO-12` lands on `WO-12`'s branch when the member between records none).
Two items at the same distance with different branches refuse the run, naming both; record
the branch on the item itself to settle it. Then come the existing sources: a trigger
binding's `launch.isolation.baseOverride`, `worktree.baseBranch`, the codebase default and
the remote's HEAD. Called from inside a workflow node, it records the node's run and node as
`fromRun`, read from the node's environment. `workflow runs --item <key>` shows the branch
and where it came from.

A refusal exits `2` and records nothing. Under `--json` it prints
`{ "ok": false, "refusal": { "code", "message", ... } }`:

| `code` | Meaning |
| --- | --- |
| `input_invalid` | The branch is not a valid branch name, or another value is malformed. |
| `unknown_project` | No project matches `--project`. |
| `project_ambiguous` | Several projects share the name; `candidates` lists each `{ id, name }`, to name one by ID. |
| `unknown_start_point` | `--from` names no commit in the project. Nothing was created or recorded. |
| `create_failed` | The branch could not be created: the project has no registered checkout, is a folder, has no remote, its remote could not be read, or the push failed. Nothing was recorded. |
| `not_permitted` | Only the operator or an admin may record a landing branch. |

With `store: files`, `--from` fails before anything is pushed.

### `workflow config`

Set the [run config](#per-run-config-files) an [item](#items) runs on from its next start, for
one item or for every open item of a project, without starting or cancelling anything. Use it
when the models work already in flight runs on must change: a provider's quota is spent, an
account lapses, a model is withdrawn.

```bash
archon workflow config --project acme/widgets --item issue-42 --config /etc/archon/claude.yaml
archon workflow config --project acme/widgets --config /etc/archon/claude.yaml   # every open item
archon workflow config --data-file <path|-> [--as <name>] [--json]
```

`workflow config` is an operator operation: the CLI and the HTTP API
([`POST /api/item/config-set`](/reference/api/)) reach the same `itemConfigSet` entry, take the
same input and give the same result and refusals. It takes no positional and no
`--chat-project-id`. `--data-file` takes the same input as JSON:
`{ "project", "item"?, "config" }`. Only the operator or an admin may set it.

| Flag | Effect |
| --- | --- |
| `--project <project>` | The project, by project id, project name or project key |
| `--item <key>` | The item to set. A key that names no item is refused, never written. Without it, every open item of the project: each one neither merged nor ended, by the rule [`depends_on`](#link) and the item read use |
| `--config <absolute path>` | The run config file. The whole file is the item's config; it is read and sealed once, where the operation runs, so later edits of the file change nothing |
| `--as <name>` | Record the name you declare as who set it; a claim, never checked |

Each item records the config with who set it, through which surface and when, and
[`workflow runs --item <key>`](#items) shows it (`Run config:`, and `runConfig` with `--json`).
The next start on the item that names no config runs on it. What already has its config keeps
it, and the result names each so you can stop it:

- a pending, running or paused run keeps the config it started with, also when it is resumed;
  cancel or abandon it to stop it;
- a start already queued keeps the launch it was sealed with, and runs on the config from
  before the set. Nothing prepares it again. To run that stage on the new config instead, read
  its workflow and inputs with `archon trigger inspect <request-id>` (`launch.run.workflow_name`
  and `launch.run.metadata.inputs`), withdraw it with `archon trigger withdraw --request <request-id>`,
  and start it by hand with `archon workflow run --workflow <workflow> --project <id|name> --item <key>`
  and an `--input <name>=<value>` for each input. Nothing starts a withdrawn start again by
  itself. A stage its binding starts on another run's checkout (`checkout: ended-run` or
  `asking-run`) starts again by hand only with `--adopt <run-id>`, which runs on the adopted
  run's AI configuration, not the new config, so such a stage keeps the old models either way;
- a start a process is preparing now may have read the config from before the set.

Under `--json` a set prints `{ "ok": true, "items": [...], "unread": [...] }`. Each item is
`{ "item": { "projectKey", "key" }, "runConfig": { "source", "keys", "at", "via", "by", "fromRun" }, "keeps": { "runs", "queued", "preparing" } }`.
`runConfig` names the file and the key paths it sets, never their values. With a project
target, `unread` lists the items whose state does not read, so whether they are open is not
known; they are not set, and `--item` sets one once it reads.

A refusal exits `2` and writes nothing. Under `--json` it prints
`{ "ok": false, "refusal": { "code", "message", ... } }`:

| `code` | Meaning |
| --- | --- |
| `unknown_project`, `unknown_item` | Nothing has the project or item named. |
| `project_ambiguous` | Several projects share the name; `candidates` lists each `{ id, name }`, to name one by ID. |
| `config_invalid` | The file does not read, or is not a run config; the message names the path and the key. |
| `not_permitted` | Only the operator or an admin may change the config items run on. |
| `input_invalid` | A value is malformed, such as a relative `config` path in `--data-file` JSON. |

### `item change-record`

Record the change proposed for an item, such as its pull request URL. When a run on the item
ends (including a launch failure after its credentials are prepared) and the item has no merge
on record, the engine reads the change's merge from the forge and records a merge the forge
reports, with its landing branch, under the rules [`item merge-record`](#item-merge-record)
and [`landing record`](#landing) describe for `archon forge pr.merge`, however the change was
merged. While a hold waits for this item or its pull request (`archon hold set --until-item` or
`--until-pull-request`), the server and `workflow wake` read it too, about once a minute, with
no run ending.
When the item has no recorded change yet and the run carries a `checkout_handoff`,
the engine falls back to looking up a pull request on `checkout_handoff.branch` in the
project's repository at each run end and launch failure, accepting it only when the hand-off's
source run belongs to the item and the pull request merged after that run started. A
completing run reads it before its completion write, so a stage that run's end starts sees
the merge; a run that fails or is cancelled while it executes (or fails at launch after its
configuration is prepared) reads it after its terminal write. A paused run is not read,
and neither is a run an operator ends with no executor left to finish it:
[`workflow abandon`](#workflow-abandon),
or [`workflow cancel`](#workflow-cancel) of a pending run or of one whose owner it stops. Its
item's merge is read when the next run on the item ends, or while a hold waits for the item. The
read at a run's end uses the env the run's own nodes run with, so a forge credential the
project's configuration supplies reaches it. A run that ends before its credentials are prepared,
such as one whose GitHub App token cannot be read, is not read either, rather than read with the
host's own credential. An item whose merge of this change is on record without its landing branch
is read again, and gets the landing.

```bash
archon item change-record --project acme/web --item issue-42 --change https://github.com/acme/web/pull/12
archon item change-record --data-file <path|-> [--json]
```

`item change-record` is an operator operation: the CLI and the HTTP API
([`POST /api/item/change-record`](/reference/api/)) reach the same `itemChangeRecord` entry,
take the same input and give the same result and refusals. It takes no positional and no
`--chat-project-id`. `--data-file` takes the same input as JSON: `{ "project", "item",
"change" }`. Only the operator or an admin may record a change. A workflow script records its
own item's change with `recordChange` in [`archon:script`](/guides/script-nodes/).

| Flag | Effect |
| --- | --- |
| `--project <id\|name\|key>` | The project the item is in, by project id, project name or project key |
| `--item <key>` | The item. A key nothing has named yet writes the item |
| `--change <ref>` | The change as the forge names it, such as its pull request URL; 1 to 2048 characters, never parsed |
| `--json` | Print `{ ok: true, change, recordedAt, fromRun }`, or `{ ok: false, refusal: { code, message } }` |

A refusal exits 2: `unknown_project`, `project_ambiguous` or `input_invalid`. Recording again
replaces it. A run that opens a pull request through
[`archon forge pr.create`](/reference/forge/#workflow-host-integration-and-audit) records it
as its item's change by itself. The read at the run's end is `resolve` of the change with
`web: true`, then `pr.view`, which reports whether it merged, its merge commit and its merge
time with no comparison against its base branch, so a merge into a branch deleted since is
still read. Each runs as `archon forge` with the run's credential and is audited on the run.
Only a change the forge names as a pull request, reports merged with a merge time, and gives a
merge commit is recorded; anything else, including a
plugin that lacks `resolve:subject`, records nothing and leaves an `item_merge_observed`
event on the run with `outcome: "unobserved"` and the reason, and the next run end on the item
reads again. A change the forge reports open, or closed without merging, records nothing and
writes no event. A merge made after the item's last run ended is not read until another run
on the item ends, unless a hold waits for it. Called from inside a workflow node, it records the
node's run and node as `fromRun`. It needs the database store.

### `workflow answer`

Answer a paused [attention wait](/reference/workflow-language/#attention-waits) by its
ref, `<run-id>:<occurrence>` with the full run id, as [`workflow attention`](#workflow-attention)
lists it. Every surface that shows a pause (`workflow status`, `get`, `attention`, `wait`, the
run's notices, chat) prints this command once per choice the pause accepts; a sub-run or
fan-out child is answered by its own ref. The ref names the pause, so an answer meant for an
earlier pause is refused. `answer` takes no other address: a run id with an occurrence is
refused with the usage.

```bash
archon workflow answer --ref <run-id>:<occurrence> --choose approve --text "Looks good" # approval
archon workflow answer --ref <run-id>:<occurrence> --text "Rotated the key"            # message
archon workflow answer --ref <run-id>:<occurrence> --choose use-dev                    # select
archon workflow answer --ref <run-id>:<occurrence> --choose lint --choose test --json  # multi_select
archon workflow answer --ref <run-id>:<occurrence> --recommended --as triage-agent     # accept the recommendation
```

`--choose` names a declared option id; repeat it for a `multi_select`, and omit it for a
`message`. `--text` is free text recorded with the answer. An undeclared option, the wrong
number of options, or an option on a `message` wait is refused and the run stays paused.
The next node reads the answer as `$<wait-id>.output`: `{ text }`, `{ decision, text }`, or
`{ decisions, text }`. In the `approval` form `reject` never cancels the run.

`--recommended` takes the place of `--choose` and chooses the option the wait's
recommendation names. It records the same answer as naming that option and passes the
same validation. It is refused, and the run stays paused, when the wait has no
recommendation, and when the wait's form is `message` or `multi_select`.

`--as <name>` records the name the answerer declares for itself, 1 to 64 characters on
one line. It is a claim: Archon does not check it and no permission depends on it. Use
it to tell an agent's answers from a person's.

The answer records `answeredVia` and `answeredAt` on the run's `metadata.wait`, and
`answeredBy` when the answerer is known: `{ declared }` is the operator's name, here the
`--as` name or the install operator's, which nothing checks, and for a request that carries
an operator token, the token's name; and
`{ userId }` is the Archon user that Archon resolved the caller to: the signed-in web console user or a chat platform's sender. Beside an
operator's name it records how that name was established as `answeredByProof`: `token` when an
operator token named it, `declared` for an `--as` name or the install operator's; a user's
answer records none. A `wait_answered` event carries the surface as `via`, the `occurrence`,
the answer, the answerer as `by`, and that proof as `byProof` (null for a user). When the command runs inside a workflow node, the event also carries
`fromRun: { runId, nodePath }`, the run and node that answered. No flag sets it and `--as`
does not replace it: Archon reads it from the run identity it put in the node's
environment. A node process can change its own environment and Archon does not verify
the value, so it is attribution, not proof: do not let an approval or a permission rule
depend on it.

The command records the answer and does not continue the run itself. An answered pause is a
due continuation: a running `archon serve` (unless started with `--no-wake`) or
[`workflow wake`](#workflow-wake) continues it, and `workflow resume --run <run-id>` continues it by
hand. The reply says [whether a waker continues the run](#answering-by-ref), and names the
commands that start a waker and the `resume` command only when none runs or when that cannot
be known. A container run is only continued by hand; the result names
only the `resume` command for it.

**Sub-runs:** when a `workflow:` sub-run pauses, its parent pauses on a `children` wait (`.metadata.wait.childRunIds` in `archon workflow get <parentRunId> --json`). The parent has no decision of its own: each sub-run is its own [attention](#workflow-attention) item, answered by its own ref. `archon workflow attention <child-run-id>` prints that ref with the choices the sub-run's pause accepts, and `workflow wait` on the parent wakes with the first sub-run, in item order, that needs someone. A sub-run still running needs nothing; if its process stopped, its attention item says so and names `workflow resume --run <child-run-id>`. The parent continues by itself when its sub-runs finish. A child inside a `fan_out:` expansion pauses the same way, and the parent waits on every unfinished child.  A parent an older version paused on its `child_workflow` or `fan_out` gate is not continued: attention lists it as `unreadable` and names `workflow abandon`.


#### Answering by ref

`--ref <ref>` answers the item the [attention queue](#workflow-attention) lists under that
`ref`, through the attention operations the API and the chat tool call. It also answers an
[ask](/reference/workflow-language/#asks-decisions-a-run-leaves-on-its-item) a completed run
left, which has no paused run to name. A ref names its item in the whole install, so an answer by
ref runs from any directory. [`workflow withdraw`](#workflow-withdraw) closes an ask, or the
waits a run left, unanswered. A kind that takes no answer is refused as such first, for anyone;
then the answer is held to the rule of the run behind the item: whoever started it, or an admin;
then an item another operator has [claimed](#workflow-claim) is refused `claim_held` until the
lease ends. The answer's write checks the claim again as it commits, so of two answers racing
under claims only one is recorded.

```bash
archon workflow answer --ref ask:<id> --choose keep --as planner --json   # answer an ask
archon workflow answer --ref ask:<id> --recommended --text "Agreed"       # accept its recommendation
archon workflow answer --ref ask:<id> --choose other --text "Split it"   # none of its options
archon workflow answer --data-file answer.json --json                     # the same, as the operation's JSON
```

`--data-file <path|->` reads the answer as the operation's JSON input, from a file or, for
`-`, from stdin: `{ "ref": "<ref>", "choose": ["<id>"], "recommended": true, "text": "<text>" }`,
with `choose` or `recommended` and optional `text`. It takes the place of `--ref`, `--choose`,
`--recommended` and `--text`, so text with quotes or parentheses never passes through a shell.
Either way an answer names its ref: one without a ref, as a flag or in the JSON, is refused
before anything is read or recorded. `--as` stays a flag: it names who answers, not what the
answer is.

An ask is a `select` question that also offers `other`, answered with text. `--recommended` is refused
on an ask that has no recommendation, and the ask stays open: choose one of its options. Who may answer or
withdraw it is the rule of the run that left it: its starter, or an admin; the operator always.
`--as` and `fromRun` are recorded as for any answer. The same answer to an answered ask, or a
second withdrawal, changes nothing; a different answer to an answered ask, withdrawing an
answered one, or either on an ask a newer run replaced, is refused. The write that closes the
last open ask of a run's set records `asks_settled` once, and writes the start of each
[asks-settled binding](/guides/workflow-triggers/#start-a-stage-again-when-its-asks-are-answered)
that settlement matches; the command then prepares it, as the end of a run prepares a run-ended
binding, and reports each start by where its preparation stands: prepared, waiting for its
host's next drain, or not started, with its receipt and how to start it by hand. A settlement
no binding matches, such as an answer choosing an option no binding names, says that nothing was
started. The answer is
recorded either way. A trigger file that cannot be read refuses the close that would settle the
set, naming the file. An answer recorded through the server (the Web UI, the API or chat) writes
the start the same way, but the server prepares only starts on its trigger host,
[the install's](/guides/workflow-triggers/#the-installs-trigger-host), the same host
`pack bindings` defaults to. A start on any other host waits for that host's next drain. See
[who prepares the start](/guides/workflow-triggers/#who-prepares-the-start).

`--json` prints `{ ok: true, ...result }`, the answer operation's result, the same on every
surface. `answered` says what was answered. For an ask, `answered: "ask"` with
`{ ref, action: "answer", unchanged, item, settled?, nothingStarted?, starts }`: `item` is the
ask, as it was read; `unchanged: true` when it already had this answer; `settled` is true when this
write settled the set, and `nothingStarted: true` when it settled the set and no binding
matched, so nothing was started (the text says so too). `starts` lists each start the
settlement wrote, as `{ receiptId, outcome, reason?, bindings, unread? }`: `outcome` is
`matched` when a binding matched, and otherwise `reason` says why not; each binding is
`{ bindingId, hostId, workflow, status, error, retryable, refusal, disposition }`, with `status` where its
preparation stood when the answer returned: `complete` (prepared), `pending` or `preparing`
(waiting for its host's next drain; `error` then says what stopped its last preparation, if a
fault did), or `failed`, `rejected` or `unmatched` (not started, `error` says why), and `retryable` true for a `rejected` binding that recorded its start and that no
retry has taken on yet, which [`trigger retry`](#trigger) can start again, and `refusal` the typed refusal it recorded, or null (at a start limit, the retry offered is an admin's `--grant`). Prepared is not run: `disposition` is what admission
then decided for a `complete` binding, as its start request reads now, `{ status: "admitted",
requestId, runId }`, `{ status: "queued", requestId, blocker }` or `{ status: "skipped",
requestId, blocker }` (under `overlap: skip` it will not run), with `blocker` the
`{ kind: "run" | "request", id }` it waits behind; null before admission, or when the request
was withdrawn or does not read. The CLI prepares
the starts on its own install's hosts before it returns; a server prepares only those on its
trigger host, so through the API a start on another host reads `pending`. `unread` holds the
error when a start was written but where it stands could not be read back, or why a binding of
it does not read, which is then not in `bindings` and never runs until repaired; the answer still
stands, and `archon trigger inspect <receipt>` shows it. For the pause a run holds,
`answered: "run"` with `{ ref, action: "answer", item, runId, continuation }`, where
`continuation` says who continues the run, on every surface:

| `continuation` | Meaning | What to do |
| --- | --- | --- |
| `{ kind: "scheduled" }` | A waker on this install (a server, or a `workflow wake --watch`) continues the run on its next pass. It does not promise that the continuation succeeds | Nothing; do not resume |
| `{ kind: "not_scheduled", wakeWith, resumeCommand }` | No waker runs on this install, so the run stays paused | Start a waker with a command from `wakeWith`, or continue this run with `resumeCommand` |
| `{ kind: "waker_unknown", wakeWith, resumeCommand }` | Whether a waker continues the run cannot be known | Read the run with [`workflow get`](#workflow-get); if it stays paused, do as for `not_scheduled` |
| `{ kind: "not_continuable", resumeCommand }` | No waker continues this run, such as a container run | Run `resumeCommand` |

`resumeCommand` is `archon workflow resume --run <run-id>`, from the CLI in the run's project.
Whether a waker runs is read from the records wakers write, as the
[`no_waker` attention item](/getting-started/operate/#find-the-runs-that-need-you) reads them. A waker is
proven only by a watch or server on this host that recorded a pass in the last 10 seconds and
still runs. With only an installed wake job, a one-shot wake that ran before, a waker on another
host or a PostgreSQL store, the answer is `waker_unknown`, and so it is while a waker is in a
pass longer than that or has just stopped.

The text names, for each start
waiting on a host, whether this install drains that host, and for each one not
started, how to start the stage by hand.

A refusal exits `2` and prints `{ ok: false, refusal: { code, message, ... } }`; scripts branch
on `code`, never on `message`:

| `code` | Meaning |
| --- | --- |
| `unknown_ref` | Nothing has the ref |
| `not_permitted` | The caller may not act for the run behind the item: only whoever started it, or an admin, may answer, withdraw, label or signal it. Anyone reads it |
| `run_deleted` | The run behind the item was deleted, so nobody may act on it |
| `item_closed` | The item is no longer open; `closedAs` (`answered`, `withdrawn`, `replaced`, `met`) says how, when the store records it |
| `item_moved` | The pause the ref named is over; `movedTo` is the ref of what its run asks now |
| `takes_no_answer` | The item is open but no answer moves it (a stall, an overdue wait, a stopped item, a run asked to stop, or a start no run holds, such as a refused start); `item` is the item, with what does. The text prints the item's lines |
| `not_withdrawable` | Only an ask, or the waits a completed run left, can be withdrawn |
| `not_event_wait` | Only an event wait takes a [signal](#workflow-signal); the ref names another pause or item |
| `not_labelable` | Only an open `wait: attention` pause a run holds takes labels, not an ask a completed run left |
| `already_answered` | The ask was answered differently; that answer stands |
| `claim_held` | Another operator holds the item (see [`workflow claim`](#workflow-claim)); `claim` is `{ by, byProof, leaseEnds }`, the holder and when the lease ends. Nothing was recorded |
| `answer_invalid` | The answer does not fit the item: an option it does not declare, `other` without text, or `--recommended` with no recommendation |
| `input_invalid` | The input does not match the operation's schema, such as `choose` and `recommended` together, an empty `ref`, or a key the operation does not take (a misspelt `text` is refused, not dropped) |

Exit `1` is a [usage error](#operator-operation-input) (`{ ok: false, error }`), such as a flag
left out, both `--data-file` and an answer flag, or a flag the command does not take (an
attention command by ref takes only its own flags and `--json`, `--cwd`, `--quiet`,
`--verbose`, and `--as` on `workflow answer`, `workflow withdraw`, `workflow claim` and
`workflow release`; `--chat-project-id` is
refused, since a ref names one item across the install and project scope on refs comes in a
later change).
It is also a failure of Archon's own. The HTTP
equivalents are `GET /api/attention/get`, `POST /api/attention/answer`,
`POST /api/attention/withdraw` and `POST /api/attention/label`, which answer the same refusal
with an HTTP status.

### `workflow withdraw`

Withdraw an [ask](/reference/workflow-language/#asks-decisions-a-run-leaves-on-its-item) a
completed run left: it closes unanswered and settles its set as an answer does. With a
`wait:<run-id>` ref it withdraws the
[waits](/reference/workflow-language/#waits-what-an-item-waits-for-outside-archon) that run
left open, which then start nothing. Held to the rule an answer is, and runs from any
directory.

```bash
archon workflow withdraw --ref ask:<id> --json           # withdraw an ask
archon workflow withdraw --ref wait:<run-id>             # withdraw overdue waits
echo '{"ref":"ask:<id>"}' | archon workflow withdraw --data-file - --json
```

`--json` prints `{ ok: true, ref, action: "withdraw", unchanged, item, settled?, nothingStarted?, starts }`,
as [answering by ref](#answering-by-ref) does. Withdrawing what is
already withdrawn exits `0` with `unchanged: true`. A refusal exits `2` with
`{ ok: false, refusal }`: `unknown_ref`, `not_permitted`, `run_deleted`, `item_moved` (the pause the ref named is over, with `movedTo`), `item_closed` (an ask answered or replaced, or waits
already met or replaced, with `closedAs`), `takes_no_answer` (an open item no answer moves,
such as a stall or a refused start, with the item and what does move it), `claim_held` (another
operator holds the ask) or `not_withdrawable` (any other item). The HTTP
equivalent is `POST /api/attention/withdraw`.

### `workflow claim`

Claim the question a ref names before working it, so no other operator works or answers it
while you do. The claim is a lease: it holds for `--minutes <n>` (default 15, at most 120)
and then lapses by itself, with nothing acting. Claiming again as the holder renews it from
now. Every list, read and feed batch shows the item's `claim`, and another operator's answer,
or withdrawal of a claimed ask, is refused `claim_held` until the lease ends or the holder
[releases](#workflow-release) it. Claiming is optional: an item nobody holds takes anyone's
answer. Only a question takes a claim: a `wait: attention` pause a run holds, or an ask a
completed run left. A claim reserves answering; labels stay open to anyone who may act on the
run. Held to the rule an answer is, and runs from any directory.

```bash
archon workflow claim --ref <ref> --as triage-agent --json             # claim for 15 minutes
archon workflow claim --ref <ref> --as triage-agent --minutes 60 --json  # or renew, for an hour
```

The holder is who the caller is, as an answer records it: the name `--as` declares (over HTTP,
an [operator token](/reference/api/#operator-tokens)'s name), a signed-in user, or, for an
operator that names nobody, the install operator by name: `ARCHON_USER_ID`, else `$USER`, else
`operator`. Every unnamed operator caller on one machine is that same holder and never refuses
another. Agents that share a queue claim with `--as` or their own token.

`--json` prints `{ ok: true, ref, action: "claim", claim: { by, byProof, leaseEnds }, renewed }`: `by`
is `{ declared }` or `{ userId }`, and `renewed` is true when
the caller already held the item. A refusal exits `2` with `{ ok: false, refusal }`:
`claim_held` when another operator holds it, with their `claim`, or `unknown_ref`,
`not_permitted`, `run_deleted`, `item_closed`, `item_moved` or `takes_no_answer`, as for an
answer. The HTTP equivalent is `POST /api/attention/claim`.

### `workflow release`

Let go of your claim on the item a ref names, so another operator can claim it at once.

```bash
archon workflow release --ref <ref> --as triage-agent --json
```

`--json` prints `{ ok: true, ref, action: "release", unchanged }`; `unchanged` is true when
nobody held the item. Another operator's claim stays and is refused `claim_held`; the other
refusals are an answer's. The HTTP equivalent is `POST /api/attention/release`.

### `workflow label`

Set or remove labels on the attention wait a ref names, without answering it. Runs from any
directory.

```bash
archon workflow label --ref <ref> --set class=ci-other --set urgency=high --json
archon workflow label --ref <ref> --unset urgency --json
echo '{"ref":"<ref>","set":{"class":"ci-other"},"unset":["urgency"]}' | archon workflow label --data-file - --json
```

`--set k=v` splits at the first `=`; a set key replaces the same key, and every other label
stays. Only an open `wait: attention` pause a run holds takes labels: an ask a completed
run left is refused, and a run an older version paused at a removed pause is refused
`takes_no_answer` with its reason. The write is pinned to the pause
the ref was handed out at, so a run that has moved to another pause refuses it. Each write
bumps the item's `revision` and commits an `attention_labeled` event in the same transaction,
carrying the occurrence, the keys set and unset, the surface as `via`, and the new revision.
Who may write is the same as who may answer. A label write records no answerer, so `--as` is
refused.

`--json` prints `{ ok: true, ref, action: "label", runId, revision, labels }`, with the labels
after the write. A refusal exits `2` with `{ ok: false, refusal }`: `unknown_ref`,
`not_permitted`, `run_deleted`, `item_moved` (with `movedTo`), `item_closed` (the wait was
answered or its run moved on), `takes_no_answer`, `not_labelable`, or `input_invalid` (a key
both set and unset, a malformed key such as `__proto__`, or `--data-file` JSON with no key to
set or unset); a refused write changes nothing. A call with neither `--set` nor `--unset`, a
`--set` without `=`, or a key given twice, is a usage error (exit `1`). The HTTP equivalent is
`POST /api/attention/label` with `{ ref, set?, unset? }`.

In chat, the `attentionLabel` tool takes the same input as `--data-file`, and replies with
the same JSON this command prints with `--json`:

```json
{ "ref": "<ref>", "set": { "class": "ci-other" }, "unset": ["urgency"] }
```

### `workflow pause`

Request a pause of a running run before its next node. The nodes running now finish and the run starts no node after them: it waits paused until you resume it, or completes when no node is left to start.

```bash
archon workflow pause --run <run-id> [--json]
archon workflow pause --project <project> --item <key> [--all] [--json]
archon workflow pause --data-file <path|-> [--json]
archon workflow pause --run <run-id> --as ops   # record who asked
```

`workflow pause` is an operator operation: the CLI, the HTTP API
([`POST /api/run/pause`](/reference/api/)) and the Web console's Pause action reach
the same `runPause` entry, take the same input and give the same result and refusals. It
takes no positional and no `--chat-project-id`. `--run` takes the run's full id; a prefix
names no run. `--data-file` takes the same input as JSON: `{ "run" }` or
`{ "project", "item", "all"? }`. With `--project <project> --item <key>`, pause acts on the
[item's](#items) running run, chosen as [`workflow cancel`](#workflow-cancel) chooses: when
several are running it refuses and lists them, and `--all` pauses each in start order.

The command records the request and returns at once. The process that executes the run honours it: before the next layer of the graph starts, or before the next node of a layer it runs one node at a time, it moves the run to `paused`. Until then the run reads `pause requested` in `workflow status`, `workflow get` and `workflow runs`. A pause never interrupts an agent mid-turn or a command mid-execution. A `loop`, `loop_group` or `workflow:` node counts as one node: the pause waits for the whole node to end. A request that arrives when no node is left to start lets the run complete.

A paused run keeps its checkout and worktree, the results of the nodes it finished, its resource slot and its hold on its item, so no other run of its workflow starts on that item meanwhile. It asks nothing, appears in no attention queue, and nothing continues it on its own, also after a restart. `workflow get` and the item read show who paused it, through which surface, and when.

End the pause with [`workflow resume`](#workflow-resume), which starts the next node with the earlier nodes' output, or with [`workflow abandon`](#workflow-abandon). [`workflow cancel`](#workflow-cancel) refuses a paused run only when no process answers for it.

A second pause of a run that already has one pending changes nothing and reports the first request, provided its owner still answers; otherwise it is refused like the first. A request that a wait overtakes ends when that pause is resumed; pause the run again if you still want it paused.

Under `--json` a pause prints `{ "ok": true, "runs": [...] }`, one entry per run, in start
order: `{ "runId", "workflowName", "requestedAt", "alreadyRequested" }`. `alreadyRequested` is
true when an earlier request was still pending; nothing was written, and `requestedAt` is that
request's. `--as <name>` records the name you declare as who asked; it is a claim, never
checked.

A refusal exits `2` and leaves each refused run unchanged. Under `--json` it prints
`{ "ok": false, "refusal": { "code", "message", ... } }`; branch on `code`, never on the
message:

| `code` | Meaning |
| --- | --- |
| `unknown_run`, `unknown_project`, `unknown_item` | Nothing has the run, project or item named. |
| `project_ambiguous` | Several projects share the name; `candidates` lists each `{ id, name }`, to name one by ID. |
| `item_unreadable` | A run of the item does not read; `runIds` names it. Pause each run by `--run`. |
| `no_run`, `several_runs` | The item has no running run, or several without `--all`; `runs` lists them. |
| `not_permitted` | Only the user who started the run, or an admin, may pause it. |
| `not_running` | The run is not running: paused at a gate or a wait, already paused by an operator, pending, completed, failed or cancelled. The message says which. |
| `sub_run` | The run runs inside a node of its root run; pause the root, which pauses when that node ends. The message names the root. |
| `no_owner_answered` | No live owner answers for the run on this host, at its own endpoint or at the endpoint of the run its process was started for, so nothing would reach a node boundary. If its process is gone, `workflow resume` or `workflow abandon` it. |
| `owner_unreachable` | The recorded owner runs on another host or as another user; pause it from there. |
| `some_refused` | With `--all`: `requested` lists the runs whose pause was requested, `refused` each other with its refusal. |
| `input_invalid` | The input names both a run and an item, or a value is malformed. |

A [usage error](#operator-operation-input), such as a flag left out, exits `1`.

### `workflow resume`

Resume a run: a failed or paused run, or a run its killed process left `running`. Nodes that completed in the earlier attempt are skipped. A failed run, or one its killed process left `running`, in which no node completed runs again from its first node, under the same run id, in the same checkout and with the inputs, source and configuration it started with. A run [paused by an operator](#workflow-pause) continues at the next node, as if it had not stopped. A paused run [asked to stop](#workflow-cancel) resumes only once no process on this host holds it any more: the resume clears the stop request, and a question nobody answered is asked again. Resume never picks a run for you; find the id with `archon workflow runs` (`--item <key>` narrows it to one item).

```bash
archon workflow resume --run <run-id> [--json]
archon workflow resume --project <project> --item <key> [--all] [--json]
archon workflow resume --data-file <path|-> [--json]
```

`workflow resume` is an operator operation: the CLI and
[`POST /api/run/resume`](/reference/api/) reach the same `runResume` entry, take
the same input and give the same result and refusals. It takes no positional and no
`--chat-project-id`. `--run` takes the run's full id; a prefix names no run. `--data-file`
takes the same input as JSON: `{ "run" }` or `{ "project", "item", "all"? }`. The input names
the run, so resume works from any directory, inside a project or not.

With `--project <project> --item <key>`, resume acts on the [item's](#items) run that is
`failed` or `paused`, through the same path as `--run`. `--project` is a project id, a
project name or a project key. A `running` run whose owner is gone is resumed by `--run`
only: on an item, a running run is most often one a live owner executes. Archon never
chooses between runs: when several runs on the item are failed or paused, resume refuses
and lists them; name one with `--run`, or pass `--all` to resume each in start order. With
`--all`, one run's refusal does not stop the rest; every run is attempted, and when any is
refused the command refuses as `some_refused`, naming the runs it resumed and why each other
was refused.

Resume always hands the run to a background process and returns once that process has
claimed the run; it does not run the workflow in your shell. The background process runs in
its own process group on POSIX or Job Object on Windows; when launched inside a Windows run,
it escapes the launching run's job, so cancelling the launcher leaves it running. The command
returns after the engine accepts the resume and clears the old pause, not when the workflow
completes, so an immediate `workflow wait` can report a new pause, even repeated attention at
the same node, but never the cleared one. Confirmation is bounded to 60 seconds; if the claim
is not confirmed, the command reports an error with the log path. The background process may
still continue, so inspect the run before retrying. Follow the run with
`archon workflow logs <run-id> --follow` or [`archon workflow wait <run-id>`](#workflow-wait),
and read its state with `archon workflow get <run-id>`.

Under `--json` a resume prints `{ "ok": true, "runs": [...] }`, one entry per run it resumed,
in start order: `{ "runId", "workflowName", "from" }`, where `from` is the status the run
had (`failed`, `paused` or `running`).

A refusal exits `2` and leaves each refused run unchanged, except `source_unavailable`. Under `--json` it prints
`{ "ok": false, "refusal": { "code", "message", "final"?, ... } }`; branch on `code`, never on
the message. A refusal about the run's state carries `final`: `true` means resuming again
cannot work until something else changes the run (answer it, restart it from its record,
abandon it, or resume it on another host); `false` means it may clear on a retry, once the
work in the way ends.

| `code` | `final` | Meaning |
| --- | --- | --- |
| `unknown_run`, `unknown_project`, `unknown_item` | | Nothing has the run, project or item named. |
| `project_ambiguous` | | Several projects share the name; `candidates` lists each `{ id, name }`, to name one by ID. |
| `item_unreadable` | | A run of the item does not read; `runIds` names it. Resume each run by `--run`. |
| `no_run`, `several_runs` | | The item has no failed or paused run, or several without `--all`; `runs` lists them. |
| `not_permitted` | | Only the user who started the run, or an admin, may resume it. |
| `not_resumable` | `true` | The run's status or record cannot continue. `restartCommand`, when present, starts it again from its record. |
| `awaiting_answer` | `true` | The run is paused at an attention wait that needs an answer; [answer it](#workflow-answer). |
| `live_owner` | `false` | A process on this host still holds the run: it executes it, or it paused or stopped the run and has not let go of it yet, or it is another resume of the run starting. The run was not continued; resume it again once that process no longer holds the run, unless the run has completed or been cancelled by then. The process need not exit. |
| `owner_unreachable` | `false` | The recorded owner is on another host or user, or did not answer in time. |
| `already_continuing` | `false` | Another process claimed the run first: the run is now `running`. |
| `resource_busy` | `false` | The run's resource is full; `holderRunId` when a run holds it. `state` is what the run stays as: `failed`, `paused`, or `waiting`, a paused run that keeps its place as a capacity waiter and continues once the resource has room. |
| `item_held` | `false` | Another run of the same workflow holds the run's item; `holderRunId` names it. |
| `checkout_held` | `false` | Another run took the failed run's checkout; `holderRunId` names it. |
| `run_limit_full` | `false` | The install's run limit is full. |
| `held` | `false` | A [hold](#hold) keeps the failed run from starting its work again; `holds` lists each. |
| `run_files_retired` | `true` | Retention retired the run's source snapshot, artifacts and log. |
| `checkout_released` | `gone` | The run's worktree was removed (`gone: true`) or is being removed. `restartCommand` starts the run, or its parent, again. |
| `checkout_missing` | `true` | The run's working path (`path`) does not exist on this host. `restartCommand` starts it again. |
| `source_unavailable` | `true` | The run's stored workflow source (its store entry or its link to it) is gone; the message names which. The resume failed the run with stop reason `source_unavailable` (a paused run too, whether or not it still has a checkout), or found it failed and dropped its scheduled resume. A run that already failed with that stop reason, whatever made its source unusable, is refused from its record and nothing is written. `restartCommand`, when present, starts it again. |
| `not_continuable_here` | `true` | The surface cannot continue the run (`reason`), such as the server for a container run; the message names where it can be resumed. |
| `some_refused` | | With `--all`: `resumed` lists the runs resumed, `refused` each other with its refusal. |
| `input_invalid` | | The input names both a run and an item, or a value is malformed. |

A [usage error](#operator-operation-input), such as a flag left out, exits `1`.

A run that failed before its checkout was prepared, such as a trigger start whose worktree could not be created, has nothing to resume, and resume refuses it as `not_resumable`. The refusal prints the command that starts it again: `archon workflow restart --run <run-id>`. [`workflow restart`](#workflow-restart) takes the workflow, message, inputs, definitions source, item and checkout hand-off from the run's record, so the line holds nothing a shell would need quoted, and starts the new run in the background.

A `cancelled` run, such as one [`workflow abandon`](#workflow-abandon) ended, is refused too: abandon removes its worktree, so there is no checkout left to continue. That refusal prints the same command, which starts the run fresh from its record, without its completed nodes. Either refusal carries the command as `restartCommand`. A `workflow:` sub-run gets no command: restarting it alone would run it outside its parent, so resume or abandon the parent instead. A run started on a pull request's head (`checkout: pr-head`) gets none either: `workflow restart` refuses it as `pr_head`, since a restart cannot read the head again, and only a new event its binding matches starts it again.

A run whose worktree directory is gone is refused as `checkout_missing` before anything is admitted, and keeps its status: resume reports that the run's working path no longer exists. The server and chat refuse it the same way. The continuation host leaves such a run as it is and tries again on a later pass: no record says which host's disk holds a checkout, so the directory may exist on the host that owns the run. A failed run whose worktree records were removed, or are being removed (for example by worktree cleanup) when the resume is admitted, is refused as `checkout_released` and stays failed. Both refusals name the same `workflow restart` command and carry it as `restartCommand`. For a `workflow:` sub-run they name its parent's commands instead: abandon the parent, then `archon workflow restart --run <parent-run-id>` (with the top run if the parent is a sub-run too), since resuming the parent does not continue the sub-run; `restartCommand` is then the parent's. While a removal still holds the checkout, the refusal has `final: false`, and its message says a retry can work if the removal fails and leaves the checkout in place.

A failed run whose checkout another run has taken since, and still holds, is refused as `checkout_held` and stays failed. The refusal names that run; resume again once it ends. While a [hold](#hold) keeps it, a failed top-level run is refused as `held`, naming who set the hold; resume it after `archon hold withdraw` with that hold's scope; the refusal prints the command.

**A run still marked `running`.** A process that is killed (a closed terminal, a `kill`, a crashed server) leaves its run `running`. Resume asks whether the process that executes it still answers, and acts on the answer rather than on how old the run's activity is:

- **Nothing listens for it on this host**: the run resumes from its completed nodes. A run admitted through a resource keeps the slot it already holds.
- **An owner answers** (the process may have been started on another run of the same tree): resume refuses as `live_owner`, names the owner's host and pid, and leaves the run unchanged. Run resume again once that process no longer answers at the run the refusal names. The process need not exit: a server stops answering for the run when its execution of the run ends, and keeps running. If the owner is stuck, stop the process the refusal names and then resume, but check first what that process is: a server may host other runs, and stopping it interrupts them too. [`workflow cancel`](#workflow-cancel) is not that step: it ends the run as `cancelled`, and resume refuses a cancelled run.
- **The owner cannot be reached, but may still be running**: it does not answer in time, or refuses the connection while the process that opened the run's endpoint exists, as a hung process does. Resume refuses as `owner_unreachable` and leaves the run unchanged. Try again. If that does not help, check whether the pid it names is an Archon process that was already running when the run last made progress, because the system may have reused the pid. If it is, stop it and resume. If it is not, then on macOS and Linux remove the socket file the message names and resume.
- **The recorded owner ran on another host or as another user**: this host cannot ask it, so resume refuses as `owner_unreachable` and leaves the run unchanged. Resume it from that host and user, or [`workflow abandon`](#workflow-abandon) it if its process is gone.

Two resumes of the same run cannot both start it. On this host, the second meets the run's endpoint, which the first holds from before its claim until its execution of the run ends, and is refused as `live_owner`. The first one admitted changes the run's execution claim and records its own process as the run's owner in the same update, so a resume on another host that reaches the claim after that update is refused as `already_continuing`. Either refusal leaves the run as the first resume made it.

**A paused run whose owner has not let go of it yet.** A run that pauses, such as at an attention wait, is paused in the database a moment before the process that executed it releases the run, so [`workflow wait`](#workflow-wait) can report the pause inside that window. A resume there is refused as `live_owner` and exits non-zero: nothing tells an owner that is letting go of the run from one that is executing it, so the resume does not claim it. Resume again once that process no longer holds the run; it need not exit.

### `workflow restart`

Start a stopped run again from its record, as a new run without its completed nodes. Use it
when resume cannot continue the run: it failed before its checkout was prepared or because
its workflow source could not be used, it was cancelled or abandoned, or its worktree is gone. The stopped run keeps its status; the new run
is recorded as replacing it.

```bash
archon workflow restart --run <run-id> [--json]
archon workflow restart --project <project> --item <key> [--json]
archon workflow restart --data-file <path|-> [--json]
```

`workflow restart` is an operator operation: the CLI, the HTTP API
([`POST /api/run/restart`](/reference/api/)) and the Web console's Restart action
reach the same `runRestart` entry, take the same input and give the same result and refusals.
It takes no positional and no `--chat-project-id`. `--run` takes the run's full id; a prefix
names no run. `--data-file` takes the same input as JSON: `{ "run" }` or
`{ "project", "item" }`. There is no `--all`: a restart names one run. The input names the run,
so restart works from any directory, inside a project or not.

By `--run`, restart takes any ended top-level run: `failed`, `cancelled` or `completed`. With
`--project <project> --item <key>`, it acts on the [item's](#items) stopped run: the run
[`workflow attention`](#workflow-attention) lists for the item as `stopped` or `run_failed`, so it
finds none once attention closed that entry ([when each kind closes](/getting-started/operate/#find-the-runs-that-need-you)). `--project` is a
project id, a project name or a project key. Archon never chooses between runs: when the item
has no stopped run, or several, restart refuses and lists its runs; name one with `--run`.

The new run starts from what the stopped run recorded:

- the same workflow, message and inputs. A number or boolean a trigger binding supplied stays
  one, so a `with:` value that passes it to a child workflow keeps its type; a script's `input()`
  and the `INPUTS_*` environment variables carry its text, as they did on the first run;
- the same definitions source: a run started with `workflow try --source` reads that directory
  again, and a run whose definitions were read from a base branch is cut from that branch again,
  unless the item has a [landing branch](#landing), which wins. A run refused because its base
  changed while its start waited is the exception: its restart reads the definitions and cuts the
  worktree from the base the start takes now, by [the order a start takes its base
  in](/guides/workflow-triggers/#land-an-items-runs-on-its-own-branch);
- the same [item](#items), and the [run config](#per-run-config-files) and AI configuration
  (assistant, tiers and aliases) the run recorded. The item's own run config is neither read nor
  changed;
- the same checkout hand-off. A run that continued another run's checkout continues that
  checkout again, and the new run adopts the hand-off run. A run that worked on a copy gets a
  fresh worktree cut at the hand-off's commit.

Any other run starts in a fresh worktree in the project's registered checkout, or, for a run
whose definitions were read from a checkout in place, in that checkout. It never starts from the
directory the command was typed in. The new run records the stopped run as the one it replaces
(`adopted_from_run_id`, with metadata `continuation.mode` `supersede`, or `adopt` for a
continued hand-off), so the item's history and [attention](#workflow-attention) move on to it.

The restart is written as a start receipt and admitted like any [resource
start](/guides/workflow-triggers/): capacity, [holds](#hold) and checkout. Its resource is the one
the stopped run's own start held, else the workflow's name; a declared `workflow.resource` wins.
The CLI prepares the start at once and the new run executes in a detached background process;
there is no foreground form. Follow it with `archon workflow logs <new-run-id> --follow` or
[`archon workflow wait <new-run-id>`](#workflow-wait). A restart that has to wait is queued: the
command says what it waits for, and [`archon workflow get <new-run-id>`](#workflow-get) says the
same until its host's next drain admits it; its logs exist only from then. [`workflow runs --item <key> --json`](#workflow-runs) lists the
new run with the `cause` `{"kind": "restart", "runId"}`, naming the stopped run.

A run has one restart open at a time. While an earlier restart of it waits (to be prepared or in
its resource's queue), or that restart's run has not ended, another restart starts nothing: it
answers with the earlier one, exits `0`, and names its run or receipt with the commands to inspect
it and, while it waits, to withdraw it. When a fault stopped the preparation of the earlier
restart, the answer is instead the refusal `start_not_prepared`, with exit `2` and the earlier
restart's receipt: it [did not begin](#a-start-that-was-not-prepared) and is still tried again.
`archon trigger withdraw --request <receipt-id>` drops it. With `--project` and `--item`, the
answer is the same, though attention lists no stopped run on the item then. Once that restart was
[withdrawn](#trigger) or refused, or its run completed, failed or was cancelled, `--run` restarts
the run again.

To start the run with changed inputs or another workflow, use
[`workflow run --workflow <name> --project <project> --supersedes <run-id>`](#workflow-run) instead: it records
the same replacement for a start you describe.

Under `--json` a restart prints `{ "ok": true, "runs": [{ "runId", "workflowName", "receiptId",
"status", "newRunId", "start", "alreadyRequested" }] }`. `runId` is the stopped run, and `start` is
where the restart's receipt stands, as an [answer's](#workflow-answer) `starts` entry.
`alreadyRequested` is `true` when an earlier restart of the run was open, so nothing was written
and the other fields describe that one. `status` says where the start stands:

- `admitted`: `newRunId` is the run that replaces the stopped one.
- `queued`: `newRunId` is the id that run will have. No run has it until the start is admitted;
  `archon workflow get <newRunId>` answers for it now.
- `pending`: the start waits for its host to prepare it, and `newRunId` is `null`. Inspect it with
  `archon trigger inspect <receiptId>`.

A refusal exits `2` and leaves the stopped run unchanged. Under `--json` it prints
`{ "ok": false, "refusal": { "code", "message", ... } }`; branch on `code`, never on the
message.

| `code` | Meaning |
| --- | --- |
| `unknown_run`, `unknown_project`, `unknown_item` | Nothing has the run, project or item named. |
| `project_ambiguous` | Several projects share the name; `candidates` lists each `{ id, name }`, to name one by ID. |
| `item_unreadable` | A run of the item does not read; `runIds` names it. Restart a run by `--run`. |
| `no_run`, `several_runs` | The item has no stopped run, or several; `runs` lists the item's runs, or the stopped ones. |
| `not_permitted` | Only the user who started the run, or an admin, may restart it. |
| `not_terminal` | The run has not ended. Resume it, or abandon it before restarting it. |
| `sub_run` | The run is a `workflow:` sub-run; restarted alone it would run outside its parent. Restart its parent, or the top run. |
| `pr_head` | The run started on a pull request's head (`checkout: pr-head`), which a restart cannot fetch. Only a new event its binding matches starts it again. |
| `source_unreadable` | The run's recorded workflow source cannot be read, so where it was meant to start is not known. |
| `source_missing` | The directory the run read its definitions from is no longer a directory. |
| `project_missing` | The run's project no longer exists. |
| `no_start_user` | Neither the caller nor the run names a user to start as. Set `ARCHON_USER_ID`. |
| `refused` | The restart was written, and its preparation or admission refused it. `receiptId` is the refused restart's, `reason` says why, with what failed for a refusal in preparation (such as a workflow its definitions no longer hold), and `refusal` carries it as the start recorded it, that detail as `problem`. Attention shows it on the run's `stopped` entry, which then offers the restart again (`restartable`); when no stop shows it (a run on an item listed as `run_failed`, or one a later step moved past), as a `refused_start` with `restartOf`. A refused restart of a run on no item is not listed in attention; this response and `archon trigger inspect <receipt-id>` show it. Fix the cause and restart again. |
| `start_unreadable` | The restart was written as `receiptId`, but its stored binding does not read, so nothing runs it. Repair what the message names instead of restarting again: the next drain of its host then prepares it. |
| `start_not_prepared` | The restart was written as `receiptId`, but a fault stopped its preparation, so it [did not begin](#a-start-that-was-not-prepared). Do not restart again: `reason` gives the fault and `retry` says who tries it again. |
| `input_invalid` | The input names both a run and an item, or a value is malformed. |

A [usage error](#operator-operation-input), such as a flag left out, exits `1`.

### `workflow cancel`

Stop a run that has not ended, or withdraw a `pending` one before it starts. Every cancel
surface (this command, the Web UI's Cancel action,
[`POST /api/run/cancel`](/reference/api/), and the Slack Cancel button) does the same thing, decided by who executes the run and its unfinished `workflow:` sub-runs, at any depth. That is asked of each process, never read from a status: a gate pauses a run while the nodes beside it still run.

- **The run is `pending` and no process holds it** (an admitted start, or a detached
  launch, that no process has picked up; for a `workflow:` sub-run, nothing answers for the
  process that would execute it either, as described below): cancel takes the run's owner lock, records it
  `cancelled` while it is still pending, and releases the lock. A starter takes the same
  lock and checks the run is still pending before it prepares a checkout, so the start
  never runs and its resource slot frees. Cancel stops no process and prints no
  host-command or checkout warning. A checkout an earlier, failed start already prepared
  is left in place. A pending run that a live process is still preparing, or one that starts
  while cancel records it, is refused and left unchanged; cancel it again once it is
  running. A pending run that is waiting for its turn (its checkout, resource, item,
  install hold or run limit, recorded in `metadata.start_wait`) is cancelled though a
  process waits with it: the waiter sees the cancel and never starts it. A start still `queued` for its resource has no run yet;
  withdraw it with `archon trigger withdraw --request <request-id>`.

  The owner lock and endpoint cancel checks live on this machine. A starter on another
  machine that shares the same database holds its own lock there, and cancel cannot see
  it. Cancel then records the run `cancelled` and frees its slot while that machine keeps
  preparing the checkout and running setup. Until Archon records preparation in the
  shared store, cancel a pending run only when no other machine starts runs from the same
  database.
- **Only detached processes execute the run and its sub-runs** (`workflow run`, a trigger and
  `workflow resume` each start one): cancel stops them all, then records the runs `cancelled`.
  On macOS and Linux it first stops unfinished node groups whose leaders remain unreaped,
  then confirms those groups and the owner group are gone. A group whose leader was already
  reaped is never signalled. When a process cannot be confirmed gone (a group that
  survives, or a process outside the run's process group that still holds a node's
  output), cancel sets a [run hold](#run-holds) before it records the run `cancelled`, and
  the cancellation event names what was not confirmed. Windows uses the owner's Job
  Object, including descendants whose parent exited.
- **A process that executes one of them must stay**: an Archon server, a foreground
  `archon workflow run`, or the process of a sub-run that finished and went on to continue its
  parent. Cancel stops no process then. It records a stop request on the run and on each sub-run a
  process may still execute, and answers `stopping`. Each executor sees the request at its next
  status check, stops what its nodes left running and records its run `cancelled` itself, a
  parent after its sub-runs. Until then the run keeps its status, slots and checkout, and
  `workflow status` and `workflow get` show it as `running, stopping since <time>` or
  `paused, stopping since <time>`, and `workflow attention` lists it as stopping. A paused run's
  question is withdrawn: an answer to it is refused with the command that works, and no timer,
  event, reset or finished sub-run continues the run. A stop request whose run no process owns any more shows in
  `workflow attention` with `abandon` as the next action; abandoning a sub-run that never ends
  lets its parent end. An explicit [resume](#workflow-resume) clears the stop request.
- **No process executes the run**, as for most paused runs, **or one cannot be asked or
  stopped:** cancel fails and leaves the run unchanged. When no process executes the run and
  none that executes a sub-run must stay, it prints what the run recorded (host, pid, last
  activity) and the `abandon` command. When a sub-run's process must stay, abandon would be
  refused too, so cancel names that sub-run and what ends it instead.

```bash
archon workflow cancel --run <run-id> [--json]
archon workflow cancel --project <project> --item <key> [--all] [--json]
archon workflow cancel --data-file <path|-> [--json]
```

`workflow cancel` is an operator operation: the CLI, the HTTP API and the Web console reach
the same `runCancel` entry, take the same input and give the same result and refusals. It
takes no positional and no `--chat-project-id`. `--run` takes the run's full id; a prefix
names no run. `--data-file` takes the same input as JSON: `{ "run" }` or
`{ "project", "item", "all"? }`.

With `--project <project> --item <key>`, cancel acts on the [item's](#items) run that is
`pending` or `running`, through the same path as `--run`, so a live owner is handled the
same way. `--project` is a project id, a project name or a project key. Archon never
chooses between runs: when several runs on the item are pending or running, cancel refuses
and lists them; name one with `--run`, or pass `--all` to cancel each in start order. With
`--all`, one run's refusal does not stop the rest; every run is attempted, and when any is
refused the command refuses as `some_refused`, naming the runs it cancelled and why each
other was refused. Cancel also refuses an item with no pending or running run, and an item
one of whose runs cannot be read, since that run may be the one to act on.

Under `--json` a cancel prints `{ "ok": true, "runs": [...] }`, one entry per run it
cancelled or asked to stop, in start order: `{ "runId", "workflowName", "stop", "pid"?,
"cleanupWarnings", "cascadeFailures"?, "blockedParentRunId"? }`. `stop` is `pending` for a
run withdrawn before it started (no process was stopped), `stopping` for a run that, with
the sub-runs still executed, carries a stop request its executor honours at its next status check
(the run reads `cancelled` once it has), and `stopped` for a run whose live owner process
`pid` was stopped first. Only `stopped` carries `pid` and `blockedParentRunId`. `stopping`
and `stopped` carry `cascadeFailures` when some of the run's unfinished sub-runs could not
be cancelled or asked to stop and may still be running.

A refusal exits `2` and leaves each refused run unchanged. Under `--json` it prints
`{ "ok": false, "refusal": { "code", "message", ... } }`; branch on `code`, never on the
message. A `no_owner_answered` or `not_stopped` refusal names its `runId`, and carries
`"next": "abandon"` when the engine advises abandoning the run once you have confirmed its
process is gone; the text then prints the `abandon` command. Every surface offers abandon
exactly when `next` says so: the Web console's Abandon button and a chat platform's abandon
hint read the same field.

| `code` | Meaning |
| --- | --- |
| `unknown_run`, `unknown_project`, `unknown_item` | Nothing has the run, project or item named. A start that still waits has no run, so its id is refused as `unknown_run` too; the message says so and names the withdrawal. |
| `project_ambiguous` | Several projects share the name; `candidates` lists each `{ id, name }`, to name one by ID. |
| `item_unreadable` | A run of the item does not read; `runIds` names it. Cancel each run by `--run`. |
| `no_run`, `several_runs` | The item has no pending or running run, or several without `--all`; `runs` lists them. |
| `not_permitted` | Only the user who started the run, or an admin, may cancel it. |
| `not_running` | The run has ended. A failed one can be abandoned once no process that must stay answers for it, such as one that may still continue its parent; the message says which applies. |
| `starting` | A live process is starting the pending run. Cancel it again once it is running. |
| `no_owner_answered` | No process executes the run, and none that executes a sub-run must stay; `next` is `abandon`. |
| `not_stopped` | The owner, or the run's container, could not be stopped or confirmed, the run's sub-runs could not be read, or no process executes the run while a sub-run's process must stay (the message names that sub-run and what ends it). `next` is `abandon` when the container could not be confirmed or the owner's endpoint could not be asked; it is absent otherwise. |
| `some_refused` | With `--all`: `cancelled` lists the runs cancelled, `refused` each other with its refusal. |
| `input_invalid` | The input names both a run and an item, or a value is malformed. |

A [usage error](#operator-operation-input), such as a flag left out, exits `1`.

A cancel, or an [abandon](#workflow-abandon), ends the run and decides nothing about its
item: when the cancelled run is a top-level step and still the item's last, nothing moves
the item, and [`workflow attention`](#workflow-attention) lists it as `stopped` with
`cancelled: true` until a new step starts on it or it is [ended](#item-end).

Refusing a run with no answering owner is deliberate: `cancelled` releases the
run's worktree lock and resource slot, and a database transition cannot prove that host
work stopped. After verifying that the owner process is gone, use
`workflow abandon --run <run-id>`. A pending run with no owner needs no abandon; cancel ends it
as described above.

A process publishes one owner endpoint, for the run it was started on, and executes other
runs of the tree without one: a `workflow:` sub-run normally executes inside its root run's
process, and when a sub-run that was resumed on its own finishes, its process goes on to
continue the parent it was blocking, at any depth. Cancel, abandon, resume, pause and
[`workflow wait`](#workflow-wait) find that process by one rule: an ancestor's endpoint, or
a finished sub-run's, answers for the run when both record the same process (or the
ancestor records none). Sub-runs that could not be asked or cancelled are counted in
`cascadeFailures`. When the endpoint that would answer cannot be asked, cancel refuses
`not_stopped` and names that run.

`cancel` and `abandon` stop a run tree through one operation, so cancel can report the same
cascade failures or blocked parent described below.

On Windows a detached owner runs in a Job Object that every process it starts inherits, so
cancel and abandon stop and confirm the whole tree even when an intermediate process has
already exited. The job ends with its owner: when the owner process exits for any reason,
including a normal finish, a failure or a pause, Windows ends every process
still in it, so background work a node left running does not outlive the owner. An owner
started by an Archon version without this reports no job, and its
tree cannot be confirmed, so cancel and abandon refuse it while it runs: stop the owner
process and its descendants yourself, then use `workflow abandon`.

A run that a node starts with `workflow run`, or resumes with `workflow resume`, starts outside the launching run's job and owns its own. So
does a run started through a trigger, whether a node fires it or the launching run's end
starts it as a follow-up. Cancelling or ending the launching run leaves it running; stop
it with its own `cancel`.
The broker and relayed CLI ignore
`BUN_OPTIONS` and `bunfig.toml` startup hooks, which would execute outside the owner's job.
On POSIX a detached run starts its own process group, so the same holds.

The job grants no other way out: a tool in the run that asks Windows to start a process
outside its job fails to start it.

For a detached container run, cancel must also confirm container teardown after stopping
the owner and before recording cancellation. If that teardown fails, cancel fails and
leaves the run's state unchanged, even though the owner process has stopped. It is refused
as `not_stopped` (exit `2`, and `{ "ok": false, "refusal": { "code": "not_stopped", "message" } }`
with `--json`), and nothing reports cleanup warnings.

Once cancellation is recorded, further managed container reclamation is best-effort. If it fails,
the run stays `cancelled`, but container resources may remain allocated. Every cancel
surface reports a warning identifying the run and environment; inspect the managed
containers before retrying cleanup. Each cancelled run in a successful `--json` response
carries a `cleanupWarnings` array, empty when there are none, for container reclamation
failures, scratch and image removal failures and the [run hold](#run-holds) the stop set for processes it
could not confirm gone. A held run keeps its scratch and owned checkouts for inspection, and
its resource slots and checkout stay occupied, until you stop those processes and run
`archon hold withdraw --run <run-id>`. A cleanup warning does not change `ok: true`.

### `workflow abandon`

Discard a workflow run by marking it `cancelled`. `cancelled` releases the run's
worktree lock and resource slot, so abandon first finds every process that executes the run or
one of its unfinished sub-runs on this host, as [`workflow cancel`](#workflow-cancel) does.

- **Only detached processes execute them:** abandon stops them all through the same path as
  `workflow cancel` (proves the owner, stops its process trees, waits), then records the run and
  its sub-runs `cancelled`. A process it cannot confirm gone sets the same
  [run hold](#run-holds), on the sub-run it executed and on the runs above it, which share its
  slots, and abandon then retains owned checkouts, including descendant checkouts and their root. A hold set
  while the owner of a descendant is stopped, or during a conversation reset, is appended to that run as
  `workflow_cleanup_warning` events. If writing a warning event fails, cleanup continues
  and the command reports the persistence failure with the cleanup warnings.
  Verification-image inventory warnings are returned in the immediate result only;
  they are not saved as cleanup events. Keep that result for recovery guidance and
  any warnings missing from the run history.
- **A process must stay, or cannot be asked or stopped:** abandon refuses (`not_stopped`)
  before it stops anything, and names the run and the command that ends it. For a server, a
  foreground run or the process of a finished sub-run that continues its parent, that is
  `archon workflow cancel --run <id>`, which works on a paused run too while its process
  answers. A failed or cancelled sub-run is refused while its root's or parent's process
  answers, since that process may still continue the parent from the sub-run's outcome; abandon
  it once that process no longer executes the parent and no longer answers at the run the
  refusal names. The process need not exit: a server stops answering when that execution ends
  and keeps running. Sub-runs that cannot all be read are refused the same way.
- **Nothing answers:** abandon records `cancelled` and prints what the run recorded:
  the host and pid of the process that last executed it, and its last activity. If that
  host is not this one, or the owner ran as another user on this host, it says so:
  abandon can only reach owners on its own host running as its own user. Nothing
  decides the run is dead from its age or pid.

```bash
archon workflow abandon --run <run-id> [--json]
archon workflow abandon --project <project> --item <key> [--all] [--json]
archon workflow abandon --data-file <path|-> [--json]
```

`workflow abandon` is an operator operation: the CLI, the HTTP API
([`POST /api/run/abandon`](/reference/api/)) and the Web console reach the same
`runAbandon` entry, take the same input and give the same result and refusals as each
other. It takes the same input as [`workflow cancel`](#workflow-cancel): no positional and no
`--chat-project-id`; `--run` takes the run's full id, and a prefix names no run.
`--data-file` takes the same input as JSON: `{ "run" }` or `{ "project", "item", "all"? }`.

By `--run`, abandon takes a `pending`, `running`, `paused` or `failed` run, or a
`cancelled` run whose worktree is not yet released, to retry its removal; a cancelled run
with no worktree left to release is refused as `not_running`. With `--project <project> --item
<key>`, it acts on the [item's](#items) run that is `pending`, `running` or `paused`,
through the same path as `--run`, so a live owner is handled the same way. `--project` is a
project id, a project name or a project key. Archon never chooses between runs: when
several runs on the item are live, abandon refuses and lists them; name one with `--run`, or
pass `--all` to abandon each in start order. With `--all`, every run is attempted, and when
any is refused the command refuses as `some_refused`, naming the runs it abandoned and why
each other was refused. Abandon also refuses an item with no live run, and an item one of
whose runs cannot be read. A failed run, or a cancelled run whose worktree is not yet released,
is abandoned by `--run`.

Abandon prints the command that starts the run again from its record, without its
completed nodes: [`archon workflow restart --run <run-id>`](#workflow-restart) (see
[`workflow resume`](#workflow-resume), which refuses a cancelled run). A `workflow:`
sub-run gets none; its parent is the run to resume or abandon. A run started on a pull
request's head gets none either; only a new event its binding matches starts it again.

Abandoning a run does not stop a restart of it. When one is still waiting to start, or its run has
not ended, abandon names that restart and the command that inspects it in place of the restart
command, and, while it waits, the [`archon trigger withdraw`](#trigger) command that
drops it.

Under `--json` an abandon prints `{ "ok": true, "runs": [...] }`, one entry per run it
abandoned, in start order: `{ "runId", "workflowName", "cancelled", "owner",
"releasedWorktrees", "cleanupWarnings", "cascadeFailures"?, "blockedParentRunId"?,
"openRestart"?, "restartCommand"? }`. The arrays are always present, empty when there is nothing to report.
`cancelled` is `false` only for the cleanup retry of a run that was already cancelled.
`owner` is `{ "outcome": "stopped", "pid" }`, or `{ "outcome": "no_owner_answered",
"detail", "thisHost", "thisUid", "recordedOwner": { "host", "pid", "uid"? } | null,
"lastActivityAt" }`, where `thisUid`, `recordedOwner` and `lastActivityAt` are `null` when
nothing is known. `openRestart` is the restart abandon left alone, `{ "receiptId", "status",
"runId", "withdrawCommand"? }`: `status` is `pending` (its host has not prepared it, and `runId`
is `null`), `queued` or `admitted`, and `withdrawCommand` is absent once it is `admitted`.
`restartCommand` is the command above, absent for a sub-run, a run on a pull request's head, or
while `openRestart` is set.

A refusal exits `2` and leaves each refused run unchanged. Under `--json` it prints
`{ "ok": false, "refusal": { "code", "message", ... } }`; branch on `code`, never on the
message. The codes are cancel's for the same states:

| `code` | Meaning |
| --- | --- |
| `unknown_run`, `unknown_project`, `unknown_item` | Nothing has the run, project or item named. |
| `project_ambiguous` | Several projects share the name; `candidates` lists each `{ id, name }`, to name one by ID. |
| `item_unreadable` | A run of the item does not read; `runIds` names it. Abandon each run by `--run`. |
| `no_run`, `several_runs` | The item has no pending, running or paused run, or several without `--all`; `runs` lists them. |
| `not_permitted` | Only the user who started the run, or an admin, may abandon it. |
| `not_running` | The run is completed, or cancelled with no worktree left to release (its isolation record says destroyed and the checkout is gone), or it changed while abandon recorded it. |
| `not_stopped` | A process that executes the run or an unfinished sub-run must stay, cannot be asked, or could not be stopped. The message names the run and what ends it. |
| `some_refused` | With `--all`: `abandoned` lists the runs abandoned, `refused` each other with its refusal. |
| `input_invalid` | The input names both a run and an item, or a value is malformed. |

A [usage error](#operator-operation-input), such as a flag left out, exits `1`.

Abandon also attempts to remove the worktree Archon created for this run, and for each
cancelled `workflow:` sub-run. It keeps a checkout when it cannot account for the owner of a
run that may use it, and says so in one warning per checkout: its path, every reason, and
[the step that removes it](#removing-a-checkout-abandon-kept). When removal proceeds, it is forced, so
uncommitted, untracked, and ignored files (including copied `.env` files) and
initialized submodules are deleted with it. A branch with commits of its own is kept,
so committed work, pushed or not, stays recoverable. A branch Archon generated for the
run that is still at the commit it was cut from is deleted with the worktree; a branch
the launch named is always kept. The result lists each removed worktree, its branch,
and whether the branch was deleted (`releasedWorktrees[].branchDeleted` in `--json`), and the isolation record is marked `destroyed`.

When the selected run is a sub-run and no owner answers at its own endpoint or, as
above, at another run of its tree, Archon retains its subtree's owned checkouts. A sub-run can execute inside an enclosing
run without publishing its own endpoint; silence does not establish that execution
stopped. Cancellation still succeeds, with a cleanup warning. A separately resumed
sub-run whose exact owner is stopped without warnings can release its owned checkout.
Each descendant needs its own owner check. A silent descendant retains its checkout
and the selected root's checkout even if the root's owner stopped.
Conversation reset also retains a silent sub-run's checkout, even if another run with
matching host, PID, and user metadata stops: those fields cannot identify a process
incarnation. Retention follows the checkout ID; a separate checkout can still release
after its owner stops. A sub-run without a checkout of its own counts for the checkout it
works in, under abandon and reset alike, even when it was cancelled before the reset.

Only a checkout this run created is removed. Adopted, reused, inherited, and legacy
checkouts without that creation proof stay in place, with a reason. The project's own
checkout, where a `--no-worktree` run works, also stays, without a warning. A checkout another
resumable or live run uses, one locked with `git worktree lock`, one whose owner runs on
another host or as another user, or one under a descendant that could not be accounted
for is also kept.

The run is cancelled even when removal fails, such as for a locked worktree; the failure is
reported as a cleanup warning. Fix the cause, then retry `workflow abandon --run <run-id>` on
that cancelled run to retry removal. The retry also ends any sub-run still unfinished.

Managed container reclamation behaves as it does for [`workflow cancel`](#workflow-cancel). Its
warnings are in the run's `cleanupWarnings` array.

**Sub-run trees:** abandoning a parent that spawned `workflow:` sub-runs cancels every sub-run below it, at any depth, except completed and cancelled runs. Those are left alone, but the walk still looks beneath them. The command reports a cascade failure for each stopped sub-run it could not record `cancelled`. Conversely, abandoning a **child** that its parent is paused-and-blocked on strands that parent (nothing re-fires the auto-resume hook); the command surfaces the blocked parent's run id so you can `resume` it (which fails the sub-run node cleanly) or abandon it too.

#### Removing a checkout abandon kept

The step depends on the reasons, and the warning names it: the first row that applies.

| Reason | Step |
| --- | --- |
| A sub-run could not be recorded cancelled, or an owner could not be checked | Abandon the run again. Its answer says what is left. |
| A sub-run was silent, or was held, or its owner was on another host or user; or a run has no recorded owner | Abandoning again keeps the checkout again. Inspect the enclosing execution and make sure it has ended; stop it only if you intend to stop its whole scope. Withdraw a hold first. Then run [`isolation complete --branch <branch>`](#isolation-complete), which the warning prints with the branch. It removes the checkout and its local branch, and refuses while the checkout holds work not saved elsewhere or a run can still claim it. |
| The top-level run is held | Stop what still runs (`lsof` on the checkout finds what holds output), withdraw the hold, then abandon the run again. |
| The top-level run's owner is on another host or user | Stop that owner, then abandon the run again from its host and user. |
| Another top-level run in the same checkout has its owner on another host or user | Stop that owner, then abandon the run the warning names. |

When no active isolation record matches the checkout, the warning names no branch: inspect the
directory and `archon isolation list` before you remove it by hand. Only the operator or an
admin may use `isolation complete`. Each run of the checkout keeps the warning in its history
as a `workflow_cleanup_warning` event.

### `workflow end-turn`

Record a request to end the stalled tools or reported background work named by a
running run's `stalled_tool_calls.calls` advisory. The run keeps running.

```bash
archon workflow end-turn --run <run-id> [--json]
archon workflow end-turn --project <project> --item <key> [--json]
archon workflow end-turn --data-file <path|-> [--json]
archon workflow wait <run-id> --json
```

`workflow end-turn` is an operator operation: the CLI, the HTTP API
([`POST /api/run/end-turn`](/reference/api/)), chat's `runEndTurn` tool and the Web console's
"End the run's stalled turns" action reach the same `runEndTurn` entry, take the same input and
give the same result and refusals. It takes no positional and no `--chat-project-id`. `--run`
takes the run's full id; a prefix names no run. With `--project <project> --item <key>`, it acts
on the [item's](#items) one running run with a stalled turn. `--data-file` takes the same input
as JSON: `{ "run" }` or `{ "project", "item" }`, optionally with `stalls`, the
`[{ "streamId", "toolCallId", "raisedAt" }]` you saw in attention. A request that names `stalls`
is refused when the run's stalls are no longer exactly those, so a stall that appeared since is
not ended unseen. Only the user who started the run, or an admin, may end its turn; the CLI acts
as the operator.

Before a result, open tools and reported background work remain running when silent. After
`workflows.toolCallAttentionMs` without progress (30 minutes by default), a `stalled` item in
[`workflow attention`](#workflow-attention) shows their node, provider, sanitized description and idle duration. A silent turn
with no open tool or reported background work still fails after its node's
`idle_timeout` and follows its existing retry policy. After a result, silence also
counts toward `idle_timeout` while waiting for settlement, even with live work;
the node can fail before the attention threshold. A new running wake turn or
newly started tool or subtask restores live-work protection until its next result.

Before that, the engine sends the stalled session up to `workflows.stallMessageLimit`
messages (2 by default) stating how long the work has shown no progress, without ending
the call; `workflow status` shows the latest under the run, and `workflow logs` prints
each with its text, or the provider's refusal. An agent that continues needs no
request. See [workflow attention settings](/reference/configuration/#workflow-attention-and-continuation-settings).

The command records each observed `(streamId, toolCallId, raisedAt)` occurrence.
A live owner checks about every ten seconds and aborts only one of its own current
stalls that matches all three fields by equality. The attempt fails as `timeout`;
its retry policy decides whether to start a fresh attempt. Progress clears an
occurrence, and a later stall gets a new `raisedAt`. The requester's clock is not
used to decide whether a request applies.

Exit `0` means the request was recorded, not that an owner accepted it or the run
progressed. The owner might exit or the run might finish before it reads the request.
Use `workflow wait <run-id>` to inspect attention or the terminal result; it can
return the same advisory while recovery is pending. An `owner_lost` result requires
operator recovery of the run's ownership. The CLI itself kills nothing and does not cancel the run or answer a pause.

Under `--json` a recorded request prints
`{ "ok": true, "runs": [{ "runId", "workflowName", "nodes" }] }`, `nodes` naming each node whose
stalled turn it ends.

A refusal exits `2` and records nothing. Under `--json` it prints
`{ "ok": false, "refusal": { "code", "message", ... } }`; branch on `code`, never on the
message.

| `code` | Meaning |
| --- | --- |
| `unknown_run`, `unknown_project`, `unknown_item` | Nothing has the run, project or item named. |
| `project_ambiguous` | Several projects share the name; `candidates` lists each `{ id, name }`, to name one by ID. |
| `item_unreadable` | A run of the item does not read; `runIds` names it. Name the run by `--run`. |
| `no_run`, `several_runs` | The item has no running run with a stalled turn, or several; `runs` lists the item's runs, or the matching ones. |
| `not_permitted` | Only the user who started the run, or an admin, may end its turn. |
| `not_running` | The run is not running (a paused run included), or stopped before the request was written. |
| `nothing_stalled` | The run has no stalled tool or background work to end. |
| `unreadable_attention` | The run's record of its stalls cannot be read. |
| `stalls_changed` | The request named `stalls` the run no longer has exactly. Review them and confirm again. |
| `input_invalid` | The input names both a run and an item, or a value is malformed, such as its `stalls`. |

A [usage error](#operator-operation-input), such as a flag left out or a positional run id, exits `1`.

### `workflow release-container`

Remove again the managed container of an ended container run whose own teardown failed, as a
`container_leaked` item in [`workflow attention`](#workflow-attention) names it.

```bash
archon workflow release-container --run <run-id> [--json]
```

A container run's container and volume are removed before the run's terminal status is
written, and a failed removal is retried with backoff first. One that still fails leaves the
run with its own outcome, a `workflow_cleanup_warning` event on it, and a `container_leaked`
attention item. This operation retries the removal through the same path abandon uses, and
a removal that succeeds marks the container's environment destroyed, which closes the item.

It is an operator operation: the CLI, the HTTP API
([`POST /api/run/release-container`](/reference/api/)) and chat's `runReleaseContainer` tool reach
the same entry. `--run` takes the run's full id. Only the user who started the run, or an admin,
may release its container; the CLI acts as the operator. It is refused with `unknown_run`;
`not_permitted`; `not_ended` while the run is pending, running or paused (its owner removes the
container when it ends); `no_container` when the run ran in no managed container or it is
already removed; `not_leaked` when no removal of its container has failed, so the container is
kept on purpose, such as the overlay of a write-back that never resolved; and `not_released` when
the removal failed again, which keeps the item open. It acts only on a container whose removal
already failed, so it never decides on its own to discard an overlay: the engine, abandon,
cancel or isolation cleanup made that decision when it first tried.

### `workflow wake`

Without running a server, wake due durable time waits, event deadlines, signaled events, scheduled quota resumes, answered attention waits, and runs released because their host could not read their frozen source, and meet open item waits that a source observes:

```bash
archon workflow wake --json
archon workflow wake --watch --json
```

A pass scans up to 25 due continuations across the configured install database, regardless of the current directory. It awaits each admitted execution segment. A segment can complete, fail, or pause at another wait; later occurrences belong to another pass. A run released for an unreadable source is due 60 seconds after its release and retries the failed source read. This can include restoring the captured source before any node starts. Concurrent CLI and server hosts use the engine's existing occurrence claim, so only one executes a continuation.

Once it has tried to admit its due continuations, so a due paused run takes a freed slot before a queued new start, and without waiting for them to finish, each pass also drains every trigger host this install serves, as a CLI run end does ([`trigger`](#trigger)): [its trigger host](/guides/workflow-triggers/#the-installs-trigger-host) and the IDs it adopted, and every host its trigger files in `ARCHON_HOME/triggers` or the event bindings of its sources with `observe` have named (`fileHostIds`). A start whose admitting process died, after a run end or an answer, is admitted at the next pass. Each admitted start runs in its own detached `trigger execute` process. The pass's result, written once the runs it resumed settle, lists each run the pass handed to such a process under `startedRuns`, as `{runId, hostId}`, empty when it started none. That covers the queued starts its drain admitted and, for each resumed run that ended in the pass, the starts that end caused and the queued starts it made room for. When Archon was updated since the pass's process started, a run's end leaves its starts to the installed Archon, and they are not listed. Without `--json` it prints one `wake: started run <run-id> on host <host-id>` line for each. These runs have started, not finished: `accepted` and `outcomes` count only continuations. A drain that fails, or a trigger file that does not read, makes the pass fail: its one result has `ok: false` and lists each failure, redacted, under `drainErrors` (printed to stderr without `--json`); the other hosts still drain.

A due run whose shared store entry or run link is gone is failed with stop reason `source_unavailable` by the first pass that finds it, which reports it `failed`; no pass lists it again. In a long-lived `workflow wake --watch` or server process, if any other run's frozen source is missing, unreadable, or fails verification (invalid manifest or source record, digest or resolution settings mismatch, or missing captured workflow), automatic continuation stops attempting that occurrence on this host after three failures and logs one warning per run per process naming the run, the path when available, and the operator actions. Resume it on the owning host with `archon workflow resume --run <run-id>`, or abandon it with `archon workflow abandon --run <run-id>`. The run's status stays unchanged, and another host can still resume it. The bound lives in process memory and resets on restart. Temporary I/O failures, such as exhausted file descriptors, and other retryable admission failures keep the 60-second retry. A successful manual resume can reach a new wait, gate, or quota occurrence; that occurrence can wake in the same process. One-shot `workflow wake` invocations start a fresh process each time and cannot accumulate this bound. Installed wake schedules run `workflow wake --watch` so repeated passes share the bound.

A due run whose worktree is being removed is reported `failed` and retried after the 60-second deferral, since the removal can fail and leave the checkout in place. Once no record of its worktree is active, the pass reports it `failed` once and records the give-up on the run (`continuation_given_up` with `reason: "checkout_gone"` in its metadata). No pass on any host takes it again. A failed run drops its scheduled quota resume in the same write, so [`workflow attention`](#workflow-attention) lists its item as `stopped` with the [`workflow restart`](#workflow-restart) command; a paused run is listed as `unreadable` with reason `continuation_given_up` and the abandon-then-restart commands, or, for a `workflow:` sub-run, the same commands for its parent. A waker from an earlier Archon version does not read the record and keeps retrying such a paused run, so the skip holds once every waker on the install is upgraded. A resume clears the record; abandoning the paused run, or a new step on the failed run's item, closes the item.

When an [event source](#event) has `observe`, `wake` also observes the open item waits, the [label bindings](/guides/workflow-triggers/#label-an-issue-or-pull-request-without-a-webhook) and the [opened-issue bindings](/guides/workflow-triggers/#start-work-on-every-new-issue-without-a-webhook) through it, once per its `everySeconds` and, for a source whose [webhook deliveries](/guides/workflow-triggers/#what-a-delivery-starts) a server takes, within seconds of a delivery about them, and starts the stages the met waits, the newly labelled issues and pull requests, and the newly opened issues name on their hosts, each in a detached `trigger execute` process as `trigger fire` does ([Without a webhook](/guides/workflow-triggers/#without-a-webhook)). A source with no `observe` is never read, and with no open wait, no label binding and no opened-issue binding nothing reads the forge. A watch reads the event files at the start of each pass. On its first pass, and when what it observes changes, it writes `{"ok":true,"action":"wake","observe":[{"source","everySeconds"}]}` (one `wake: observing source <id> every <n>s` line each without `--json`). An event file that does not load writes `{"ok":false,"action":"observe","file","error","fix"}` once until it changes and makes the pass fail, while the last good version of that file and every other one still run. A pass that read waits, labels or opened issues, or whose source has bindings it cannot observe, writes `{"ok","action":"observe","source","cause","waits","labels","openedIssues","reads","started","conflicts","unserved","unservedBindings"}`, with `error` when a read or an admission failed: `cause` is `interval` for the poll, or `event` for a read of only what a delivery or a newly opened wait named, `waits` the open waits it passed the source, `labels` and `openedIssues` the label and opened-issue reads it passed it, `reads` the commits, pull requests, label lists, items' label events and opened-issue lists it read from the forge (an unchanged item whose earlier answer a watch reuses is not a read), `started` the starts first recorded, `conflicts` the deliveries refused for reusing an id with other content, `unserved` each wait it cannot observe with `reason`, and `unservedBindings` each binding it cannot observe, of any kind, as `{bindingId, reason}` (empty on an `event` line). `reads` counts label and opened-issue reads as well as wait reads. An active target is about `3600 / everySeconds` logical reads an hour; one logical read can include resolving the repository and the plugin's retries, so it is not an HTTP request count. A poll does not read a wait past its deadline, except a [settled-check](/guides/workflow-triggers/#wait-for-a-commits-checks-to-settle) wait, which is read on every pass while it stays open. A `rate_limited` or `unavailable` read pauses that source, from the longer of its interval and 60 seconds up to 15 minutes, and the next clean pass returns to the interval. The pause resets when the process exits. A host whose drain started a run, refused a start or failed writes `{"ok","action":"observe","drain","startedRuns","refusedStarts"}`, with `error` and `hint` when the drain failed. `startedRuns` is as in the pass's result (one `observe: started run <run-id> on host <host-id>` line each without `--json`). `ok` is false when the drain refused a start or failed, and a one-shot `wake` then exits 1. A start in `refusedStarts` carries the command that starts it again, since another drain does nothing for it. The host is one this install serves, so the next wake pass drains it again, also after a one-shot wake or a restart, and a start on it that is queued at capacity is admitted once its slot frees. Observation runs in its own loop beside the continuation passes, so a resumed run that takes a long time does not delay it; a one-shot `wake` observes once. A failed observation or drain makes a one-shot `wake` exit 1. A watch exits 0 when it is stopped (a signal, or, for the installed wake job's watch, its job removed or replaced, or an env file changed; a watch the job did not start only warns on an env change), whatever its earlier passes did: they are in its last-pass record. It exits 75 when the engine changed, and 1 when it fails.

`--watch` repeats serial passes, sleeping five seconds between completed passes. Its JSON output is JSONL: one document per pass with `ok`, `action`, `accepted`, per-run `outcomes`, and `startedRuns`. Outcomes distinguish admission from settlement (`completed`, `paused`, `handed_off`, `failed`, or `cancelled_by_node` for a run ended by its own `cancel:` node, whose `cancelledByNode` is `{ nodeId, reason }`). Without `--json`, the command prints a summary and run-specific outcomes.

A watch keeps running the Archon it loaded at start, so every run it resumes, including the run's hand-off at its end, would run that code until the process restarts. It therefore records the installed engine when it starts: the checkout's commit for a source install, or the executable file for a compiled binary. Before each pass it reads it again. When it differs, the watch writes `{"ok":true,"action":"wake","restart":"engine_changed","loaded":…,"current":…}` (one line without `--json`), runs no further pass, continuation or observation, and exits with status 75 once the runs it resumed have ended. The installed wake job then starts its watch again on the updated code. Nothing starts a watch you ran in a terminal again, so that one says so in one sentence instead: why it starts no more work, and to run `archon workflow wake --watch` again or install the job. The sentence goes to stderr, or with `--json` into the line's `message`. You need not wait for the old watch to exit before you start the new one. So no pass starts on code older than the install. A run the watch is already executing when Archon updates finishes on the code it loaded; if its hand-off then refuses a trigger file that only the updated install understands, the run fails naming the file, and `archon workflow resume --run <run-id>` hands it off on current code. A compiled binary reached through a symlink to a versioned file, as Homebrew installs it, is read as that versioned file. `brew upgrade` removes the old version, so the watch sees the upgrade; with `HOMEBREW_NO_INSTALL_CLEANUP` set the old version stays, the watch does not see it, and you restart it after upgrading. When the engine cannot be read at start, the watch writes `{"ok":true,"action":"wake","engine":"unknown"}` and must be restarted by hand after an update. `archon serve` resumes continuations in its own process and has no such check; restart it after updating Archon, or runs it resumes keep its old code.

Exit status is 0 for an empty batch, a concurrent claim loser, a completed segment, a run ended by its own `cancel:` node, a legitimate pause, or a run whose resource is full, reported with the run or request that holds it. A paused run stays paused and keeps its place (`waiting_for_capacity`); a later pass continues it once capacity frees. A failed run with a scheduled quota resume stays failed and keeps no place (`resource_busy`, `refusal: "failed"`): it is retried after the 60-second deferral and admitted only after waiting runs and queued requests. A run refused because the install's [run limit](/reference/configuration/#run-limit) is full (`run_limit_full`) keeps its state, also exits 0, and is retried after the deferral. Other refusals, execution failures, and deferral failures return 1. Watch continues after failures and returns 0 when it is told to stop, or 75 when Archon was updated under it. Retryable prerequisite failures defer the exact occurrence for 60 seconds.

The CLI preserves the run's recorded source, inputs, configuration, user, conversation, and working path. It accepts local CLI/API conversations. Container execution, missing paths or captured source, and external platform origins are refused with the run ID and reason. Use manual `workflow resume` for a container, or the server hosting the external conversation. A run stays parked if no waker runs; age never marks it failed. [`workflow attention`](#workflow-attention) lists it as `no_waker` while no waker passes on this install.

SIGINT/SIGTERM stops scheduling new passes and drains admitted segments and owner cleanup. Shutdown can wait for a long executing segment. An abrupt kill retains the existing ambiguous-owner behavior; it does not provide automatic recovery of a running segment. On Windows, SIGTERM ends the process immediately, so it behaves as an abrupt kill rather than a drain.

#### Wake timers

Install a per-install job that keeps `workflow wake --watch --json` running, on macOS, Linux and Windows:

```bash
archon workflow wake schedule install --json
archon workflow wake schedule status --json
archon workflow wake schedule remove --json
```

The job is the same native schedule `trigger schedule install` writes (see [trigger schedules](#trigger-schedules) for the files on each platform): a LaunchAgent on macOS, a systemd user timer and the oneshot service it starts on Linux, and a `\Archon\<label>` Task Scheduler task on Windows. Each scheduler starts the command at an interval and never starts it while it is still running, so the job holds one long-lived watch per install, and the interval is how soon a watch that exited is started again: after a crash, after a kill, or after an update to a source install or to a binary replaced in place, when the watch exits with 75 so it starts again on the new code. The watch process itself polls every five seconds. `--interval <seconds>`, on `install` only, sets that interval: a positive integer, defaulting to 5, or on Windows a whole number of minutes, defaulting to 60, because Task Scheduler repeats a task in whole minutes. The job id is keyed on the real path of `ARCHON_HOME`, so each install on the machine gets its own job and any spelling of one home (a trailing slash, a symlink) names the same one. A job an earlier version installed under another spelling is not found; see [trigger schedules](#trigger-schedules) for how to remove it.

The job runs at load and at login, and records an absolute executable (the link that outlives an upgrade, as [trigger schedules](#trigger-schedules) describes, so on Homebrew the job survives `brew upgrade`), working directory, `ARCHON_HOME`, and the installing shell's `PATH`. The job's definition also sets `ARCHON_SCHEDULE_KEY` in the watch's environment: its launch key, the job's label and a digest of the definition, so any change to the definition gives it another key. A watch follows the job only when its key is the installed definition's, and takes the key out of its environment so nothing it starts inherits it. Everything below about the job's watch, its stops and its record, applies to that watch alone: a watch started by hand, one started from a copy of the job's command line, and one a replaced definition started never write the job's record, even with the job installed. The key guards against those accidents, not against someone who sets it on purpose. Each time the job's watch stops it writes `{"ok":true,"action":"wake","stop":<code>,"path":<file>}`, with `stop` one of `job_removed`, `job_replaced`, `env_changed` and `plugins_changed`, and `path` the job's definition, the file that changed or the folder of the installed plugins. A changed [event source or binding](#event) does not stop it: it uses the change on its next pass. It stops when `ARCHON_HOME/.env`, or the `.archon/.env` in its working directory, changes, appears or is removed (`{"ok":true,"action":"wake","stop":"env_changed","path":<file>}`, the file's path only), because the runs it resumes run in its own process on the env it loaded at start. The job starts it again within its interval, so a credential rotated in that file, such as `CLAUDE_CODE_OAUTH_TOKEN`, reaches the next run it resumes without restarting the job by hand. A resumed run already executing keeps running on the old value: the watch takes no new pass once it has seen the change, but exits only after that run ends, so the job's next watch starts after it. The new runs it starts already read the file as it is, since each runs in its own `trigger execute` process. It stops for `plugins_changed` when a plugin is installed, updated or removed, because it loads the plugins once, at start: `archon update` replaces the executable before the plugins, so a watch started between the two would refuse starts for the old provider version. A watch that follows no installed job (started by hand, from a copy of the job's command line, or by a replaced definition) watches the same files and plugins but does not stop, because nothing would start it again: on each change it writes `{"ok":true,"action":"wake","warning":"env_changed","path":<file>}`, with the code the job's watch stops with, (one line without `--json`, the path only), once per change, and keeps using the env and plugins it loaded at start until you restart it. Its output is discarded, so each pass of the job's watch is recorded in `ARCHON_HOME/schedules/<job id>.last-pass.json` instead: `at`, `pid`, `ok`, per loop (`wake` for continuations and drains, `observe` for sources, `retention` for [run-file retention](/reference/configuration/#run-file-retention)) the time, `ok` and `errors` of its latest pass, and for `retention` also `runs` (runs cleared whole), `bytes` (freed), `events` (event rows removed; absent on the file store, which keeps them), `kept` (each run past the window that keeps its files, as `{ runId, reason, detail }`, such as `shared_database` on PostgreSQL) and `unlocated` (each run whose files could not be located, as `{ runId, reason }`), `lastFailure` (the time and errors of this watch's latest failed pass, kept after later passes succeed, because a watch reuses what it read of an unchanged issue, so a label start it failed to record may not be tried again until it restarts), `lastRecordFailure` (when this watch could not write the record: `since` its first failed write of the latest run of them, `at` its last, the record's `path` and the filesystem's `error`, carried into the next record it writes and kept after that as history, so a gap in which its failures went unrecorded stays visible; a record that holds it was written, so the gap is over and `trigger check` and `workflow attention` do not list it as a problem), and the writer: `key`, the launch key of the definition that started the watch, `installation`, the install it ran (the binary's real path, or a source checkout's real `cli.ts`, so two checkouts at the same commit differ), and `revision`, the code it loaded (the binary's file identity, or the checkout's commit). The watch creates `ARCHON_HOME/schedules/` again when it is missing. A record it cannot write never fails a pass; it logs the failed write with the path and the error, once per distinct error, which only a watch run by hand without `--json` shows. A job-started watch that fails before its first pass, such as on a database it cannot open, records that as a failed pass. A job-started watch that exits with a failure, other than the engine-changed exit, records `lastExit` (`at`, `pid`, `host`, `code`, and `reason`, the error that ended it with credential values redacted), also for an uncaught exception or an unhandled rejection; the watchers after it keep that field, so the next start does not erase it. Every other waker, a one-shot `workflow wake`, a watch the job did not start, and `archon serve`'s continuation scheduler, records its latest wake pass apart, in the same shape with only a `wake` part and with `host`, the host its `pid` ran on: a watch or the server in `ARCHON_HOME/schedules/waker-watch.last-pass.json`, a one-shot in `waker-once.last-pass.json`; `status`, `trigger check` and `remove` leave that file alone, and [`workflow attention`](#workflow-attention) reads both to tell whether any waker passes. A job an earlier version installed names Homebrew's versioned file, which an upgrade deletes: `status` says so, and a remove then install replaces it, once. A job an earlier version installed carries no launch key, so its watch writes no record: `install` upgrades it in place for this installation, keeping its command, `PATH` and interval. It does the same for a job that still passes `--sources`, which nothing reads, and and [`archon update`](#update) runs that install on the new code. Reinstalling identical configuration loads the job when the scheduler has not. Remove then install to change its interval, executable, or `PATH`, to add `PATH` to a schedule installed before it was recorded, or to upgrade an existing one-shot wake schedule to watch mode.

`remove` takes the job off the scheduler and deletes its files. Only launchd stops a running watch when its job is removed, so a watch that found the job's definition file when it started stops itself within one poll once that file is gone or is a different file, such as the one a later `install` writes. A remove then install therefore leaves one watch, on the new configuration. A watch started by hand is not affected by removing the job. `status` prints `{"installed": false}`, or `"installed": true` with `path` (the job's definition file), `registered` (the scheduler has it loaded), `intervalSeconds`, `executable` and `executableMissing` (as for [trigger schedules](#trigger-schedules)) and, once the job's watch has run a pass, `lastPass`, the record above, or `lastPassUnreadable`, why the record exists but could not be read (it is never read as no pass), and `passesHere`, the latest wake pass of the job's own watch on the archon that runs `status`, at its current revision, or `null` (the verdict `archon update` waits for); without `--json` it says the interval, when the last pass ran and what it failed on, when the watch could not write its record, and the latest watcher that exited with a failure, or that its record could not be read, and last whether the job's own watch has passed a wake on this archon. When the job's executable no longer exists, it says that first; for that job and for one the scheduler has not loaded, it gives the `remove` and then `install` commands that replace the job, the `install` command carrying the installed `--interval`. A job that is installed but not registered is loaded again by `install`. `remove` also deletes the last-pass record. On Linux the watch shows as `activating` in `systemctl --user status <label>.service` for as long as it runs. On Windows, a launcher failure is appended to `ARCHON_HOME\schedules\<label>.log`, and Task Scheduler shows the task's last run result as `0x800710E0` ("the operator or administrator has refused the request") once a minute while the watch runs: that is the scheduler declining to start a second copy, as the job intends, not a failure. See [workflow trigger scheduling](/guides/workflow-triggers/#scheduling-limits) for login, sleep, environment, and scheduler caveats, and [`trigger check`](#trigger) for the report of observing sources that no installed watch reads.

### `workflow signal`

Signal the event wait a ref names:

```bash
archon workflow signal --ref '<ref>' --json
echo '{"ref":"<ref>","data":{"conclusion":"success"}}' | archon workflow signal --data-file - --json
```

A run paused at an event wait shows its ref: `event_wait_ref` in `workflow get --json` and `workflow status --json`, and a `signal it with:` line in their text and in the run's pause output. The ref names the run and the wait's occurrence, so it cannot signal a later wait of the same run. Event data, any JSON value, goes in the `--data-file` input as `data`; the wait's node reads it as its `payload`. `--chat-project-id` is refused, as for [answering by ref](#answering-by-ref). A ref on a run an older version paused at an approval gate, or at an event wait recorded without a `pauseId`, is refused `not_event_wait`, naming why and `archon workflow abandon --run <run-id>`.

The command records the signal, then tries to continue the run at once in its own process, as [`workflow wake`](#workflow-wake) continues a due wait. With `--json` the result is `{ ok: true, ref, action: "signal", runId, event, continuation }`, where `continuation` is that attempt's outcome in the shape of one of `workflow wake`'s `outcomes` (`not-accepted` when the owner or another waker already continued the run). The signal stands whatever the attempt reports, so the command exits 0: a refused or failed attempt leaves the run to its owner, a running `archon serve` or a later `workflow wake`. A refusal exits 2 with its code, as for [answering by ref](#answering-by-ref): `unknown_ref` (including a run deleted before the signal: nothing is left to tell it from a ref never issued), `not_permitted`, `run_deleted` (the run was deleted while the signal was written), `item_closed` (the wait was already signaled, expired, or the run is no longer paused), `item_moved` (with `movedTo`, the ref of the wait its run is at now), `not_event_wait` (the ref names a pause or an item that is not an event wait) and `input_invalid`.

### `workflow cleanup`

Three operator operations ([input](#operator-operation-input)) on one command, each a cleanup of run
records or run files across the whole install, so each runs from any directory and needs the
operator or an admin. Each lists what it would remove and removes nothing until it is given
`--yes`. Over HTTP and in chat they are `runDeleteOld` (`POST /api/run/delete-old`),
`runRemoveOrphanFiles` (`POST /api/run/remove-orphan-files`) and `runRetireFiles`
(`POST /api/run/retire-files`), with the input `{ days?, yes? }` or `{ yes? }`.

```bash
archon workflow cleanup                     # List runs that ended more than 7 days ago
archon workflow cleanup --days 30 --yes     # Delete those older than 30 days, with their files
archon workflow cleanup --orphans           # List files of runs deleted earlier
archon workflow cleanup --orphans --yes
archon workflow cleanup --retention         # List files and events of runs that ended over retention.days ago
archon workflow cleanup --retention --yes
```

Without a mode flag it deletes old terminal workflow run records and prunes state-document
revisions from the selected store (files or database). `--days <n>` (default 7) is the
window: a run that ended more than `n` days ago, however long ago it started; a run that
an older Archon ended without recording the time is counted from its latest start. Without `--yes` it lists
the runs it would delete and counts the revisions it would prune, by the same rule the
delete uses. Every latest revision survives, including tombstones:
removing a tombstone would allow revision numbers to repeat and a stale replacement to overwrite recreated state.
A run that left asks or waits open on its item is kept, and so is a run with a `workflow:`
sub-run, at any depth, that has not ended: deleting it would split the run tree the
[run limit](/reference/configuration/#run-limit) counts as one. A run a [run hold](#run-holds)
names is kept, at any age, until the hold is withdrawn. A run that a run which has
not ended continues from is kept too, because an adopter reads its artifacts. A later
cleanup removes it once they have closed or ended.

With `--yes`, each deleted run's artifacts directory, log and frozen workflow source are removed with it
(see [a run's files on disk](/reference/database/#a-runs-files-on-disk)). A shared
workflow source entry is removed once no remaining run links to it, and the command counts
those entries. The command reports the runs deleted, the disk space their files took and the state revisions pruned.
A path it could not remove, or state revisions it could not prune, refuse the call with
`removal_incomplete` (exit 2): it prints what was removed and each path it could not remove
with the error. The rows stay deleted, and once the cause is fixed a later `--orphans --yes` removes those paths.
A removal that failed part way has just changed its path, and `--orphans` waits until a
path is 6 hours past its last change, so the refusal gives the time after which the retry
lists them.
A path that is not where its name says under `$ARCHON_HOME/workspaces` (its directory, or the
path itself, is a link other than a run's frozen-source link into its project's source
store), or that holds a link leading out of `$ARCHON_HOME/workspaces`, is reported and never
removed.

`--retention` deletes no run rows. It runs [run-file retention](/reference/configuration/#run-file-retention)
once: for the runs that ended more than `retention.days` days ago (default 14), it
prints, per project storage root, how many runs and how much space their frozen workflow
source, artifacts and log take (`<root>: <n> run(s), <size>`), then the total it would
free. Only `--yes` removes them; it then prints the totals it freed. The run count is the
runs cleared whole; the size counts every file that went, including those of a run whose
removal failed part way. It also prints how many event rows of those runs it would remove
(`Would remove <n> streamed provider event row(s) ...`), or with `--yes` removed: their
streamed reply and reasoning text and heartbeats, on PostgreSQL too. The runs keep their rows and every other event, including their results,
asks and audit records, and a later `--retention` does not list them again. With
`store: files` it says the file store keeps every event, since its run logs are
append-only. Each run past the window that
keeps its files is printed with why: it has not ended, a run hold keeps it, it left asks or waits open on its
item, a sub-run of it has not ended, a run that continues from it has not ended, or one
of its files or run directories is, or holds, a link Archon does not follow, or this install uses a
PostgreSQL database other Archon homes may share (then every run is kept). A run whose
files it could not find is printed because no storage location can be built for it. A path
it could not check
or remove is printed with the error, and its run is not counted as freed. With `--yes`
that refuses the call with `removal_incomplete` (exit 2), after printing what the pass
removed. Without `--yes` it checks that each path could be removed, so a path
removal would be refused, such as one in a directory without write permission, is
printed the same way and not counted in what it would free, and the command exits 1.
With `retention.days: false` it is refused with `retention_off` (exit 2) and removes
nothing. It takes no `--days`: the window is `retention.days`. `archon serve` and
`archon workflow wake --watch` run the same pass on their own.

`--orphans` deletes no rows. It lists run-id paths under every project whose run has no
row in the selected store, and shared workflow source entries that no remaining run links
to, with each size and the total. It leaves a run path that changed in the last 6 hours,
because a container run's frozen source can exist before its row does.
It says how many paths it left this way and when to run it again to list them.
An owner directory, project root or run directory that is a link, any run-id link
other than a frozen-source link into the project's source store, and any link inside a
run-id path that leads out of `$ARCHON_HOME/workspaces`, are printed as skipped, with where
they lead, and are never followed or removed, whether or not a run has a row.
A run-id path it cannot check, such as one holding a link cycle, is printed with the error
and never listed or removed; the other paths are listed as usual, and the command exits 1.
A frozen-source link into the project's source store is the engine's own: with no row it
is listed like any other path. Only
`--yes` removes the listed paths. It removes a listed source entry only if no run linked
to it in the meantime, and also removes the entries the removed links were the last to use.
`--yes` is refused with `other_store_history` (exit 2), removing nothing, while this
`ARCHON_HOME` also holds the other store's history, because those runs have no row here.
A path `--yes` could not remove refuses the call with `removal_incomplete` (exit 2), after
printing what was removed. Moving that history out of `ARCHON_HOME` does not make its runs' files safe to remove: they still belong to its rows.

A PostgreSQL database leaves nothing in `ARCHON_HOME` to detect. When the command opened
SQLite or the file store, it says that it could not check a PostgreSQL database. If runs of
this home live in one, run `--orphans` with that `DATABASE_URL` set: from a shell without
it, every PostgreSQL run's files are listed, and `--yes` removes them.

### `workflow reset-sessions`

Delete a workflow's persisted per-node AI sessions: the cross-run memory kept by nodes that opt in with `persist_session` (or workflow-level `persist_sessions: true`) or `context: same`. Use it when a workflow should forget its earlier conversation. A `persist_session` node's sessions are scoped by the conversation the runs started from; a `context: same` node's are scoped `item:<item_id>`, and its `--node` id is the node's path (`<group>.<node>` inside a `loop_group`).

```bash
archon workflow reset-sessions --workflow <name> --scope <key>             # one scope: a conversation id, or item:<item_id>
archon workflow reset-sessions --workflow <name> --all-scopes              # every scope
archon workflow reset-sessions --workflow <name> --node <id> --all-scopes  # one node, every scope
archon workflow reset-sessions --workflow <name> --scope <key> --json
```

`workflow reset-sessions` is an operator operation: the CLI, the HTTP API
([`POST /api/node-session/reset`](/reference/api/)) and chat's `nodeSessionReset` tool reach the
same `nodeSessionReset` entry, take the same input and give the same result and refusals. It
takes no positional. The input names exactly one of `--scope <key>` and `--all-scopes`, so a
dropped scope never widens to every scope; there is no interactive prompt. `--data-file` takes
the same input as JSON: `{ "workflow", "scope" | "allScopes": true, "node"? }`.

Under `--json` it prints `{ "ok": true, "workflow", "scope", "node", "deleted" }`, with `null`
for every scope or every node. Where [conversations are private](/reference/security/#adapter-authorization)
(web auth on, or `ARCHON_WEB_AUTH_HEADER` set), a signed-in user of the HTTP API or chat may
reset only a scope that is a conversation they may reach, and nobody but the operator may reset
every scope; the CLI is always the operator.

A refusal exits `2` and deletes nothing. Under `--json` it prints
`{ "ok": false, "refusal": { "code", "message" } }`.

| `code` | Meaning |
| --- | --- |
| `input_invalid` | The input names both one scope and every scope, or a value is malformed. |
| `not_permitted` | While conversations are private: the caller is not signed in, or asked for every scope. |
| `unknown_scope` | While conversations are private: no conversation the caller may reach has the scope's id. |

### `workflow event emit`

Write a workflow event directly to the database, usually from a loop prompt that records story-level lifecycle events such as `ralph_story_started`.

```bash
archon workflow event emit --run-id <run-id> --type <event-type> [--data <json>]
```

`--run-id` takes the full run ID, or an unambiguous prefix when you run the command from the run's registered project directory or one of its worktrees. `--data` is a JSON string attached to the event; invalid JSON prints a warning and the event is emitted without it.

Node-state events, including completion, failure, skip, and resume-cache changes, and
`workflow.checkout_shared` events print `Event persisted` only after the database write
succeeds. Storage failures exit with code 1. Checkout-sharing data must contain
`parent_run_id`, `parent_node_id`, `working_path`, and `sibling_run_id` as nonempty strings.
Other events print `Event submitted (best-effort)`; check server logs if they appear missing.

Exit code: 0 after persistence or best-effort submission, 1 when a required argument is
missing, the event type is invalid, run-ID prefix resolution fails, required event data is
invalid, or a required event write fails.

### `validate workflows [name]`

Validate workflow YAML definitions, project pack settings, and referenced resources (command files, MCP configs, skill directories).

```bash
archon validate workflows                 # Validate the project's and the Archon home's workflows
archon validate workflows my-workflow     # Validate a single workflow, from any scope
archon validate workflows --all           # Also validate the bundled and installed ones
archon validate workflows my-workflow --json  # Machine-readable JSON output
archon validate workflows --workflow-source ~/dev/my-pack  # Validate a staged pack
```

Without a name, the command reports the workflows of the project and of the Archon home, and the exit code is about those. Bundled workflows and the workflows of installed packs are not checked: name one to check it, or pass `--all`. The text output ends with how many were left out, and `--json` gives the number as `summary.unchecked`. The project's own settings file for a bundled or installed pack is still checked, and what is wrong with it is listed under the file's name. `--all` takes no workflow name and no `--workflow-source`.

With `--workflow-source <dir>`, the command validates the workflows in that directory, split between source and project as [`workflow try --source`](#workflow-try) splits them. `<dir>` can be a checkout root or [a pack's own folder](#a-pack-folder-as-the-source). Workflows, their commands and scripts, the source's command settings and its `archon-plugin.json` come from the source. Config, `.archon/.env` names, MCP configs, skills and project pack settings come from the project (`--cwd`). Only the source's own workflows and load errors are reported. A bundled, global or installed workflow still resolves what a source workflow composes, but it is not reported in the source's place. A source with no workflows, or a named workflow found only in another scope, exits 1. The directory is read live, as `workflow try --source` reads it, so in a Git pack folder validation also sees ignored files that a real run's capture leaves out. The output names the source it read, and `--json` carries it as a top-level `source`. Only `validate workflows`, `pack bindings`, `pack graph` and `update` accept `--workflow-source` (`workflow try` takes `--source`); every other command refuses it and exits 1.

Checks: YAML syntax, DAG structure (cycles, dependency refs), command file existence, MCP config files, skill directories, provider compatibility, tier/alias model refs (with your [user-scope AI settings](#ai) applied, as a run applies them), and supported static environment reads in inline or named exec sources. An unprovided `INPUTS_*` read is an error when the workflow declares an input contract; other unprovided Python or JavaScript/TypeScript environment reads warn. See [Variables](/reference/variables/#shell-quoting-in-bash-vs-script) for the supported forms and fixes. For bundled and global workflows, validation rejects a bare `@custom` model alias because it isn't portable across projects; use `small`, `medium`, `large`, a literal provider model string, or a preference list that ends in one, such as `['@reviewer', medium]`. Returns actionable error messages with "did you mean?" suggestions for typos.

A workflow that starts itself through [`workflow:`](/reference/workflow-language/#limits-of-workflow), directly or through other workflows, gets a `workflow` error on the node that leads back, with the path: `starts itself through workflow: 'a' -> 'b' -> 'a'`. A run would refuse that start, after the steps before it ran. A target that does not exist is not reported, because a run can write its child workflow before it starts it.

A [wait's question](/reference/workflow-language/#attention-waits) or label that names a workflow variable the wait does not fill, such as `$BASE_BRANCH`, gets a `wait.attention` or `wait.labels` warning on that node: whoever is asked would read the variable's name.

Project pack settings in `.archon/packs/<pack>.yaml` are checked against each discovered workflow's pack declaration using the same value rules as run start. Errors name the file and setting, including allowed values for enum settings. A setting the pack declares with [`file: true`](/reference/workflow-language/#pack-settings) is an error on each workflow that reads it when its value names a path that does not exist or is not a file; an empty value is fine. The value is resolved as run start resolves it (the project file, else the workflow's input default, else the pack's default), and a run start makes the same check, so a value validate accepts starts. A relative path resolves against the project root, also when validate runs from a subdirectory, and is checked as written, without folding `..` or dropping a trailing slash. Validation checks values present in the file; required values that an invocation can supply are checked at run start. These errors are about the checkout you run it in, which is how a branch's proposed settings are checked before they land. A run in a worktree reads its settings [from the base branch](/reference/workflow-language/#pack-settings), so the command also reads those, fetching the base branch when a pack that runs in a worktree declares settings. Under a result named after the settings file it gives a `pack_settings` warning for each problem in them, and one naming the settings whose values differ from this checkout's and where the run's copy is from. A base branch that cannot be read is a warning with the reason. When a pack's own file is missing and `.archon/packs/` holds one under another key for a pack of the same name (`<name>.yaml`, or `<owner>.<name>.yaml` for any owner), each of its workflows gets a `pack_settings` warning naming both files.

Each outcome of a step workflow that would [stop its item](/guides/workflow-triggers/#when-nothing-follows-a-run) gets a `stops` warning on that workflow, such as `outcome 'not_ready' starts no step on the item, leaves no ask or wait and ends nothing: a run that ends with it stops its item`. That is an outcome that is not in the workflow's [`returns.ends`](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs) and that no binding its pack declares starts a step on the item from (a binding that names a stage the pack did not load, a `linked` one, or one that starts a stage declaring `observes: true` starts no step on the item), of a workflow that does not declare `observes: true`. A workflow outside a pack declares no bindings, so each such outcome is reported. For a workflow that declares `returns.asks` or `returns.waits` the warning says it stops the item only when a run leaves none. It is a warning, because a stop can be deliberate. Trigger files installed in this `ARCHON_HOME` are read by [`trigger check`](#trigger-check), not here.

In a pack whose bindings put stages in flow, each in-flow stage with no [`display.label`](/reference/workflow-language/#workflow-fields), each of its steps (an included node by the id its runs record), each value of its declared outcome with no `display:` words, and each option an asks-settled binding starts from that has no `label` in `returns.options`, gets a `display` warning on that stage, such as `step 'review__review' of stage 'stage-check' has no display.label`. A console shows such a name as its id in words. A `display.replaces` entry naming a workflow the pack still has is a `display` error: its runs are that stage's own. So is a retired workflow named twice, in one stage's `replaces` or in two stages': its runs would stand in two places.

A workflow's `display:` declarations a reader counts with are checked too, each a `display` error on that workflow. A mark, in `display.marks` or a `replaces` entry's `marks`, whose `means` is neither `returns` nor `approves` is refused: a reader ignores any other, so its count would go missing without a word. So is a `display.results` pointer that does not reach a property the returns node's `output_format` declares, through `properties` and, for an array index, `items` (`additionalProperties` does not count). A `replaces` entry's `results` point into a retired workflow, which has no YAML to check against. The loader itself never refuses a workflow for its words: what it drops is a `parse_warning`.

A pack's [wake binding](/guides/workflow-triggers/#start-a-stage-when-what-an-item-waits-for-happens) that reads `{ input: <name> }` from the run that left the wait gets a `pack_bindings` error on its `wake.workflow` when that workflow does not declare `<name>`, such as `binding 'checks-done' in .pack/pack.yaml: input 'land_on' reads 'land_on', which 'host' does not declare`: the waiting run has no such input, so the read would map nothing on every start. [`pack bindings`](#pack-bindings) refuses the same binding.

A pack that declares [forge needs](/reference/workflow-language/#pack-forge-needs) gets a `pack_forge` warning for each listed capability no installed forge plugin advertises, and for a plugin that could not be discovered. It is a warning, not an error: which plugins are installed is a fact about this install, and a run of the pack is refused at start until one serves it.

When the directory you run it in holds an `archon-plugin.json` (a plugin root, also one inside a repository), each key its manifest kind does not declare gets a `manifest_unknown_key` warning under the result named `archon-plugin.json`, with or without a workflow name, such as `unknown key 'compatibility.min' is ignored`. Archon ignores such keys when it installs or loads a plugin, so a manifest written for a newer Archon still works here; the warning is how a misspelled key shows up. A workflow-pack manifest that declares a `skill` whose folder holds no `SKILL.md` gets a `manifest_skill` error there, because installing the pack would refuse it.

A binding in a pack's `.pack/pack.yaml` that names a workflow its `archon-plugin.json` does not list under `entrypoints` gets a `pack_bindings` error under the result `<pack>: .pack/pack.yaml`, for each such name, with the refusal [`pack bindings`](#pack-bindings) gives, such as `Binding 'plan-after-triage' names workflow 'triage', which pack 'factory' does not provide.` The check reads each pack of the project (or of the `--workflow-source`): the root when it is a pack folder, and each pack under `.archon/workflows`, whether or not its workflows load, so it gives the same result from whatever directory of the project you run it in, with or without a workflow name. A plugin folder kept elsewhere in a repository is checked from its root or any directory below it. Only this entrypoint check needs an `archon-plugin.json`: a pack without one may bind any of its stages, as `pack bindings` lets it, so only the self-start check below applies to it. A manifest that cannot be read is reported there instead. A binding names its own pack's stage by its bare name (`plan`), and `pack bindings` adds the installed `owner/plugin:` prefix; a qualified name such as `acme/factory:plan` is refused from a pack folder, because the folder's stages are bare.

The same check refuses a run-ended binding that starts, on the same item, the workflow whose end fires it, once per outcome, with the refusal `pack bindings` gives, such as `Binding 'land-after-land-moved' (outcome 'moved'): binding starts 'land', the workflow whose end fires it: each run that completes with 'moved' starts another on the same item`. It applies to every pack, with or without a manifest; in a pack without one, a binding's names resolve against the pack's stages that loaded, and a stage that fails to load is reported as its load error. A `linked` binding starts the stage on other items, so it is not refused.

The command reads the project's config (and, with `--workflow-source`, the source's) once. A `config.yaml` that cannot be parsed or validated fails it with the error a run would give, and it exits 1.

Exit code: 0 = all valid, 1 = errors found.

### `validate commands [name]`

Validate command files (.md) in `.archon/commands/`.

```bash
archon validate commands                  # Validate all commands
archon validate commands my-command       # Validate a single command
```

Checks: file exists, non-empty, valid name.

Without a name, it also validates the scripts in `.archon/scripts/` and warns when a script's `bun` or `uv` runtime is not found on the PATH a run gets (the project's `env:` over Archon's environment), as `validate workflows` and `doctor` check it. A compiled Archon runs `bun` scripts on its own Bun, so it does not warn about `bun`.

As with `validate workflows`, a `config.yaml` that cannot be parsed or validated fails it with the error a run would give.

Exit code: 0 = all valid, 1 = errors found.

## Worktrees

### `isolation list`

Show all active worktree environments.

```bash
archon isolation list
archon isolation list --json
```

Groups by codebase, shows branch, workflow type, platform, and days since activity. Listing
changes nothing: a record whose worktree directory is gone is listed as it is, so a disk
that is not mounted cannot cost a record. `isolation cleanup --days <n>` retires such a
record when its project's checkout is there, and `--merged` releases the records of a project
whose checkout is gone only with `--release-gone`.

`isolation list`, `isolation cleanup --days <n>` and `isolation cleanup --merged` are
operator operations: the same operations answer `GET /api/isolation/list`,
`POST /api/isolation/cleanup-stale` and `POST /api/isolation/cleanup-merged` (see the
[API reference](/reference/api/)). Each takes its input as flags or as JSON with
`--data-file <path|->`, and covers every project registered in the install, so
`--chat-project-id` does not apply. With `--json`, each prints `{ "ok": true, ... }` with
the operation's result beside `ok`. `isolation list --json` prints `projects` (each with
`codebaseId`, `repositoryUrl`, `path`, a `problem` (`kind` and `message`) when its
[stored path is relative](/reference/troubleshooting/#stored-project-path-is-relative), and its
`environments`: `id`, `branchName`, `workflowId`, `workflowType`, `workingPath`,
`createdByPlatform`, `daysSinceActivity` and, when cleanup keeps it, `cleanupSkipReason`), `totalEnvironments` and `containers` (`envId`, `codebaseName`, `workingPath`, `ageDays`, `runId`, `runStatus`).

Also lists active container environments. `run lookup failed` means the listing's
environment-ID lookup failed; `no run (orphan)` means no run matched that lookup
(`metadata.isolation_env_id`). Neither label establishes cleanup eligibility:
cleanup checks wider live ownership through run metadata, conversation links, and
same-codebase checkout paths before removing an environment.

Includes worktrees created for `workflow:` sub-run children that declared `isolation: worktree`
(branch `archon/task-<parentRunId8>-<nodeId>-<hash>-child-<n>`). They are tracked and cleaned
up exactly like top-level run worktrees. Avoid `isolation complete` on one while its run tree is still
resumable: a resume reuses the child's recorded worktree and fails if it has been removed.
`cleanup` removes it only under the run-lock rule below.

### `isolation cleanup`

`isolation cleanup` runs one of two cleanups, so it needs `--days <n>` or `--merged`; with
neither, or with a positional such as `isolation cleanup 7`, it prints both usages and exits
`1`.

`isolation cleanup --days <n>` removes eligible worktrees inactive for `n` or more days and
eligible containers created `n` or more days ago. `n` is a whole number, `0` or more: text
that is not a whole number (`--days 1.5`) is a usage error naming the flag, exit `1`; a whole
number below `0`, or a bad value in `--data-file`, is refused as `input_invalid`, exit `2`. Recent activity does not
reset a container environment's creation age; containers a running, pending, or paused run
can claim remain protected. `isolation cleanup --merged [--include-closed] [--release-gone]`
removes worktrees whose existing local
tips are covered by Git integration or an eligible PR head instead. A flag of one cleanup is
refused on the other: `--merged --days 3` and `--days 3 --release-gone` print the usage and
exit `1`. Worktree cleanup only handles
worktree records. Container cleanup removes eligible containers and their volumes
through the container backend,
including when no stale worktrees exist. A missing host folder does not make a container
destroyed. To clean eligible containers without waiting for the default age threshold,
run `archon isolation cleanup --days 0`; containers owned by resumable runs remain protected.

Project removal ([`archon project remove`](#project-remove), or `POST /api/project/remove`) is refused while active container
environments remain. The error lists their environment IDs and the cleanup command.
Clean them up explicitly, then retry deletion.

Cleanup continues after individual errors and reports each one; protected skips (a worktree
with uncommitted changes, unpushed commits, or a run that can still claim it) are reported
as skipped. Both exit with status `0` once the pass has run: the counts it prints, and
`totals.failed` under `--json`, say whether anything failed. With `--days`, `totals` counts
worktrees and containers together, and `failed` also counts a failed container removal or
image release, and each project whose pass stopped. A project whose
[stored path is relative](/reference/troubleshooting/#stored-project-path-is-relative) counts as
one failed project in both cleanups: its worktrees and containers are left alone, and its
`error` gives the repair. An input
the operation refuses exits `2` with `{ ok: false, refusal: { code: "input_invalid", message } }`;
a [usage error](#operator-operation-input) exits `1`. After container teardown, cleanup attempts image
release for every associated run. Image lookup/removal failures count as errors even when
the container was successfully removed.

Age cleanup uses the originating platform's registered policy.
Both the CLI and server read chat policies from installed plugin receipts without starting
the plugins. A receipt supersedes a bundled chat policy with the same platform id.

If an environment names a platform that is no longer registered, cleanup keeps it and
reports the reason. This also applies to merged branches and missing-path reconciliation:
removing a plugin must not make its historical workspaces eligible for deletion. `isolation list`
shows the cleanup skip reason. Rows with no originating platform keep their existing cleanup
behavior.

Ordinary removal requires a stored creation proof matching
Archon's marker and Git registration in the expected repository. Replacement
repositories and checkouts without matching stored proof, including newly registered
adoptions and older records, are retained for operator inspection. Reusing a registered
checkout sets `adopted: true` while preserving its creation proof, so that checkout
can remain eligible for cleanup. When Git stops partway through a removal, for example at a
read-only directory, cleanup deletes the rest itself; only when that fails too does it report
the environment as failed and keep it active.

A directory cleanup cannot verify stays, such as the rest of a removal an older Archon version
left unfinished. Every pass reports it as failed and names its path: check the directory, and
if nothing in it is needed, delete it by hand. The next cleanup then clears the environment.

Ordinary age-based cleanup deletes an environment's local branch only when Archon
created that branch. It keeps pre-existing local branches and branches on legacy
records that lack branch-creation tracking. Merged cleanup (`--merged`) and
`archon isolation complete` can delete those local branches after their checks. Completion with `--force` bypasses commit-safety checks, so it can
delete a branch with unmerged commits. Merged cleanup and completion never delete
remote branches; when the branch is still on the remote after local removal, they
say so in a note. A remote commit ID cannot prove which
registration owns a branch: a replacement may publish the same commit after the
selected registration retires. This refusal also applies with `--force` and with
separate fetch/push URLs. See [recovering remote branch cleanup](#recovering-remote-branch-cleanup).

These ownership checks also apply to `archon isolation complete`;
`--force` never bypasses them.

To explicitly discard a resumable run and attempt removal of the worktree it created, use
`archon workflow abandon --run <run-id>`. Ordinary cleanup follows the run-lock rule at the end
of this section. Abandon removes a checkout only when the run holds its matching creation
proof, even if the checkout has since been adopted. When it cannot account for the owner of a
run that may use the checkout, it keeps it and names the step that removes it.
When removal proceeds, it deletes uncommitted work there and keeps a branch that holds commits; see [`workflow abandon`](#workflow-abandon) for what it keeps and how to retry.

```bash
# Worktrees inactive 7+ days, containers created 7+ days ago
archon isolation cleanup --days 7

# Remove environments covered by a merged PR (never deletes remote refs)
archon isolation cleanup --merged

# Also release the records of a project whose checkout is gone
archon isolation cleanup --merged --release-gone
```

Before any evidence counts, merged cleanup asks the forge about the branch and each
local tip. An open PR on any of them keeps the environment as active review (`PR is
open (active review)`), whatever Git integration or a merged PR shows, and a lookup
that fails keeps it too (`PR state lookup failed`): it cannot rule an open PR out.
A tip already on the remote default branch is integrated work that survives on the
remote, so an open PR on another branch that contains it, such as a promotion PR into a
release branch, does not keep the environment. GitHub lists only the merged PR that
introduced such a commit.

Merged cleanup accepts ancestry into the configured base branch or patch equivalence
through `git cherry`. Patch equivalence cannot cover a tip with merge commits outside
that base's history, because `git cherry` omits their conflict resolutions. Both the
recorded branch ref and worktree HEAD must be covered.
When Git cannot prove integration, one merged PR head must cover every existing local
tip: each must equal that head or be an ancestor of it. Pass `--include-closed` to
also accept a closed but unmerged PR with the same coverage check.

The PR path first checks the PR found by the local branch name. If it cannot prove
coverage, cleanup discovers PRs associated with the worktree's HEAD, then the local
branch tip when it is different. This also finds work published under another name.
Coverage from different PR heads is never combined. With no local tips remaining,
a merged branch PR can settle the registration on its own.

Missing PR heads are fetched by SHA from the configured remote. A failed comparison
stops the judgment, reports the error, and keeps the environment. A failed PR lookup
(auth, rate limit, or unreadable response) keeps the environment and reports
`PR state lookup failed`. The optional `gh` CLI currently supplies GitHub PR evidence;
without it, merged cleanup keeps every environment on a GitHub remote, Git-integrated
ones included. On unsupported remotes there is no PR evidence: Git integration alone
can settle a merge, and other environments stay unproven and kept.
For commit association lookups, an error-free GitHub object query distinguishes a
local commit not found in the configured repository from a lookup failure. This does
not establish whether the commit exists in another repository. Without covering
evidence, cleanup reports
`no pull request covers all local work — a local commit was not found in the configured repository`
and keeps the environment, including during scheduled cleanup.

A worktree a run created on its own generated branch, from a platform that does not keep
workspaces, needs no merge evidence once its run has ended. When the judgment finds every
local commit in the configured repository, sees no open pull request and no evidence
covers the tips (an ordinary unmerged verdict), merged cleanup and the server's scheduled
cleanup still remove it when no run or waiting start uses it, it has no uncommitted
changes, and every commit on its HEAD and branch is reachable from a ref the remote
advertises during that pass: a branch, a tag, or a pull request's head ref such as
`refs/pull/<n>/head` (see "on no remote" below). This is the judgment a completing run
makes (see the end of this section), so a worktree kept then, because a lookup failed or
a commit was published later, is removed by a later pass. Its remote branch is kept, with
no warning: nothing about it is merged. This never releases a failed run's lock; the
rules for a failed run below still apply.
Otherwise `--merged` reports what keeps it, such as `<n> unpushed commit(s); remove it
explicitly with archon isolation complete --branch <branch> --force` or `has uncommitted changes`, instead of
`no cleanup evidence covers all local tips`.

When a project's checkout directory no longer exists, for example a checkout under a
temporary directory a restart emptied or a disk that is not mounted, `--merged` does not
check that project's worktree environments. It reports the missing directory once, lists
each environment with its worktree path, keeps every record, and names the command that
releases them. These environments are not failures and do not change the exit status. A
checkout that exists but cannot be read still fails the pass.

Archon cannot tell a deleted project from an unmounted disk, so releasing these records
takes an explicit flag:

```bash
archon isolation cleanup --merged --release-gone
```

With `--release-gone`, `--merged` releases each worktree record of a project whose checkout
is gone, through the same checkout lease other removals use, and reports one line per record.
`Released` deletes what is left of the worktree directory when it lies inside the project's
Archon worktree base (`~/.archon/workspaces/<owner>/<repo>/worktrees`), reports it already
gone when nothing is left, and keeps a directory outside that base, such as a worktree
added by hand elsewhere or a symlink that resolves outside it, naming the path it kept.
`Skipped` keeps a record in two cases: a live run, a failed run or a waiting start holds
it, and it stays until that holder ends (abandon a run to end it now); or the platform that
created it is no longer registered, which abandoning a run does not clear, only registering
that platform again. `Failed` keeps a record whose directory could not be deleted, and counts as failed. Skipped and failed records stay active and are reported again on the next pass;
a second pass reports nothing for the project only when every record was released. The
flag changes nothing for a project whose checkout exists, and `--release-gone` without
`--merged` is refused. The timer `isolation cleanup schedule` installs runs `--merged`
without it, so unattended passes only report.

Merged cleanup judges merges against `worktree.remote`, or `origin` when that is unset. A
repository with neither, such as one with no remote, or with only remotes under other names,
gets no merge judgment. A worktree environment that reaches the merge judgment in `--merged`
or the scheduled sweep is kept instead and reported as skipped, with a reason that names
`worktree.remote`. Checks that come earlier still apply first: the platform, missing-path and
run-ownership rules above. These skips are not failures and do not change the exit status.
`--merged` prints the reason; the scheduled sweep's server log records only totals.

With `--json`, `--merged` prints one document, `{ "ok": true, "projects": [...], "totals": {...} }`.
`totals` counts `cleaned`, `skipped`, `failed` and `notChecked` (records of a gone repository
left unchecked) over every project. Each entry of `projects` carries
`codebaseId`, `repositoryUrl` (a login other than `git`, and text after `?` or `#`, shown as `***`), `path`, and a `kind`: `swept` with the sweep's `result`
(`removed`, `skipped`, `warnings`, `releasedFailedRuns`, `errors`); `repository-gone` with
`released: false`, `reason`, `release` (the call that releases them: `operation`
`isolationCleanupMerged` with `input` `{ "releaseGone": true }`) and `environments` (`branchName`,
`workingPath`), or, with `--release-gone`,
`released: true` and `releases`, each with `branchName`, `workingPath` and a `kind`:
`released` with `directory` (`removed`, `already-gone` or `kept-outside-base`), `held` or
`refused` with `reason`, or `failed` with `error`; or `failed` with `error`, when the
project's sweep stopped; the next project is still swept. The exit status is the same as
without `--json`.

`--days <n>` runs project by project. It first retires each project's ghosts (records whose
worktree directory is gone and that nothing holds), then removes that project's stale
worktrees and containers. A project whose checkout directory does not exist is not checked:
age says nothing about whether a disk is unplugged, so its worktree records are kept and
listed as not checked, with the command that releases them,
`archon isolation cleanup --merged --release-gone`. Its containers are still reaped. A
project whose records cannot be read, or whose containers cannot be listed, stops there: its
report keeps what was already done, adds the `error`, and the next project is still swept.
With `--json` it prints `{ "ok": true, "days", "projects": [...], "totals" }`. `totals`
counts `cleaned`, `skipped`, `failed` and `notChecked` over every project. Each entry of
`projects` carries `codebaseId`, `repositoryUrl`, `path`, `repositoryGone` when its checkout
is missing (`reason`, `release` and `environments`, as `--merged` reports a gone repository),
`ghostsReconciled`, `unknownPlatform` (records kept because their
platform is not registered, each `branchName` and `reason`), `worktrees`, `containers` and,
when the project's pass stopped, `error`. Each worktree
carries `envId`, `codebaseId`, `branchName`, `workingPath`, `warnings` and an `outcome`:
`cleaned` (with `released`, the failed run whose lock the age released, when one held it),
`skipped` or `failed` with `reason`. `containers` holds `removed` (environment ids),
`skipped` (`id`, `reason`) and `errors` (`id`, `error`).

Manual `--merged` cleanup reports ordinary retained work as
`no cleanup evidence covers all local tips`. A missing branch ref with no discovered PR is
reported as `merge state unverifiable`. The scheduled sweep uses the same merged
judgment and keeps unavailable or failed inspections out of its stale sweep.
Ordinary unmerged work can still reach scheduled stale cleanup, subject to its age
and unpushed-commit checks. Git integration checks use `worktree.baseBranch` or default-branch discovery.
A base inspection failure stops the judgment and retains the worktree, even when
a PR could otherwise prove coverage.

Cleanup does not coordinate with direct Git commits or other operator edits. Do not
modify a worktree or its branch while cleanup runs; a commit after inspection can
otherwise lose its checkout and branch reference.

A running, pending, or paused run keeps its environment in both modes, regardless of
age or merge state. The scheduled sweep applies the same
run lock. Stale environments with quiet conversations still pass the activity filter;
the run lock is what keeps them on disk.

A start handed another run's worktree (`checkout: "ended-run"` or `"asking-run"`, see
[workflow triggers](/guides/workflow-triggers/)) keeps that worktree the same way while
it waits: still being prepared, or queued for its resource. Its run then keeps it once
admitted. The skip reason names the start; `archon trigger withdraw --request <request-id>`
withdraws a queued one. A start that was withdrawn, skipped or refused keeps nothing. A
run that left asks for a `checkout: "asking-run"` binding keeps its worktree at completion
(`retained`, `in_use`), and cleanup keeps the worktree it recorded while those asks are
open, as it does for waits a `checkout: waiting-run` wake binding will hand on. The skip
reason names the run, and `archon workflow runs --item <key>` lists its open asks or
waits. Once they close, the start they cause keeps the worktree as above. A worktree
removed anyway, by hand, refuses that start, naming the worktree, whether it is removed
before the asks settle or before the start runs.

A **failed** run keeps its environment only until its outcome is settled:

- `--merged` (and the server's scheduled merged cleanup) removes it once Git integration
  or one merged PR covers both existing local tips. Manual `--include-closed` also
  accepts a covering closed PR.
- The stale sweep removes it once the run has been inactive since it failed for longer
  than the stale window (`[days]` here; `STALE_THRESHOLD_DAYS` for the server's scheduled cleanup).

The output names each failed run whose environment it removed, with the reason:
`merged`, `PR closed` or `stale`. Removal leaves the run's status unchanged. Resuming
it afterwards fails with `the working path from the run no longer exists`; start a
fresh run. To discard a failed run sooner, use `workflow abandon`.

Age alone never removes work that exists nowhere else. The stale sweep, here and in the
server's scheduled cleanup, keeps any environment whose
worktree HEAD or branch holds a commit on no remote, whether or not a run owns it. It
reports a failed run's environment as `failed run <id> has <n> unpushed commit(s)`, and
any other as `<n> unpushed commit(s); remove it explicitly with archon isolation complete --branch <branch> --force`.
The scheduled cleanup keeps an environment whose checkout is missing the same way while
the branch Archon created for it holds such a commit.

"On no remote" means that no ref the remote advertises during that pass reaches the
commit: a branch, a tag or a pull request's head ref. The remote is `worktree.remote`,
else `origin` or the repository's only remote. Every cleanup and a completing run read
the refs from the remote itself (`git ls-remote`), once per repository per pass. A
remote-tracking ref is not evidence, since it outlives a remote branch deleted since the
last prune. When the remote cannot be read, the environment is kept and the failure is
reported; a repository with no such remote keeps every environment whose tips hold
commits.

Each cleanup pass (`--merged`, the server's scheduled cleanup, and age-based cleanup)
runs `git fetch <remote>` once per repository, the same fetch a run start does, before it
judges a merge or counts unpushed commits there. Git integration is then judged against the
remote's current base rather than a tracking ref from an older fetch, and a commit that
reached the remote through a newer branch tip counts as on the remote. The fetch updates
the project checkout's remote-tracking refs and prunes nothing (`--no-prune`), whatever
`fetch.prune` or `remote.<name>.prune` is set to. When it fails, the pass
keeps the repository's environments and reports the error.

A completed run removes the worktree it created on its own generated branch when it
completes, if the checkout is clean and no commit on its HEAD or branch is on no remote,
as defined above. A published branch does not keep it. The removal keeps the local and remote
branch, so the run can still be adopted. Otherwise the worktree stays, the run prints a
warning naming the path and what removing it would lose, and the run's
`terminal_record.worktree_disposition` records the reason (see
[`workflow get`](#workflow-get)). A worktree launched with `--branch` is never removed
when its run ends: `--merged` removes it once Git integration or a merged PR covers its local tips.
Nor is a worktree that belongs to a chat conversation, an issue or a pull request rather than to one run; the merged and age-based cleanups remove it. A
workflow launched from the Web UI runs in its own per-run worktree on a generated branch,
and completion removes it the same way. A failed run keeps its worktree for resume
until merged or stale cleanup removes it under the rules above.

#### Recovering remote branch cleanup

Cleanup and completion never delete remote refs because ownership cannot be proved after
registration retirement. Completion and merged cleanup print a note naming the remote
branch they kept, read live from the remote (`git ls-remote`), when it is still there. Retrying either command cannot delete a retired
registration's remote branch. On GitHub, enable **Automatically delete head branches**
in the repository settings if you want merged pull requests' branches removed automatically.

If the ref belongs to a replacement registration or ownership is uncertain, leave
it alone. To remove a ref manually, first ensure no one is reusing or publishing
that branch. From the surviving primary checkout, verify that the branch still
belongs to the completed work and is no longer in use. Use `worktree.remote` (default: `origin`).
The branch reported by cleanup is the local branch; a published remote ref can have
a different name. Cleanup may already have deleted the local branch and does not
report its tip OID. If available, establish the completed tip from a surviving local
branch, a commit recorded in the run's artifacts or logs, the pull request's head
commit history, or a surviving Git reflog. Verify that the commit belongs to the
completed work; a squash or merge commit is not necessarily its original tip.
If that evidence is unavailable, use the candidate-ref inspection below with the
repository owner instead. First check for service overrides or a transport helper:

```bash
remote='<remote>'
git config --get-all "remote.$remote.uploadpack"
git config --get-all "remote.$remote.receivepack"
git config --get-all "remote.$remote.vcs"
```

Either service override or a transport helper can redirect Git to a repository
other than the URL. Before manual cleanup, verify the actual receiving repository
with the service or helper owner.
Use an endpoint whose upload and receive services you have verified target that
repository; do not infer absence from the configured URL or upload service.
The URL procedure below applies only when no service override or transport helper
is configured and the endpoint is known to match the receiver.

Inspect the push destinations:

```bash
git remote get-url --push --all <remote>
```

For each destination you intend to clean, copy its exact URL, including any
leading or trailing spaces, into `push_url`. Run these commands in Bash:

```bash
push_url='<push-url>'
endpoint="archon-cleanup-$$-$RANDOM:"
git_at_endpoint() (
    config_index=${GIT_CONFIG_COUNT:-0}
    export "GIT_CONFIG_KEY_${config_index}=url.${push_url}.insteadOf"
    export "GIT_CONFIG_VALUE_${config_index}=$endpoint"
    export "GIT_CONFIG_KEY_$((config_index + 1))=url.${push_url}.pushInsteadOf"
    export "GIT_CONFIG_VALUE_$((config_index + 1))=$endpoint"
    export GIT_CONFIG_COUNT=$((config_index + 2))
    git "$@"
)
git_at_endpoint ls-remote --symref -- "$endpoint" HEAD 'refs/heads/*'
```

Inspect all advertised branch names and OIDs. Start with the reported local branch's
name; when the completed tip is known, also check differently named non-default refs
containing it. For example,
local `topic` may have been published as `refs/heads/review-name`; an empty query
for `refs/heads/topic` proves only that exact ref is absent. The default branch
normally contains merged work and is not a cleanup target merely for containing
the completed tip.

When the completed tip is known, verify each candidate's ancestry with
`git merge-base --is-ancestor <completed-tip-oid> <advertised-oid>`
(exit 0 means it contains the completed tip; exit 1 means it does not). If commits
are missing, fetch the candidate from the same verified endpoint with
`git_at_endpoint fetch --no-tags -- "$endpoint" '<full-remote-ref>'`, re-read the
advertisement and repeat the check. A failed inspection or unknown ancestry does
not prove absence. Ancestry alone does not prove ownership: confirm that the ref
belongs to the completed work and is no longer in use before deleting it.

If the completed tip cannot be established, do not guess a differently named ref
or treat it as absent. Inspect candidate refs with the repository owner: match the
receiving repository's pull request head-ref and commit history to the completed
run and review the candidate's commits. Fetch candidates from the verified endpoint
with the command above as needed, then inspect their advertised OIDs with
`git show <advertised-oid>` and `git log <advertised-oid>`. A same-name ref can be
inspected this way too; recovering the deleted local tip is not required. Confirm
the candidate's provenance, current ownership, and that no replacement registration
or other user is using or publishing it. If the evidence cannot identify a ref
confidently, retain it. Once verified, re-read the advertisement and use that ref's
current OID for the leased delete below.

Keep the same `push_url` and `endpoint`. Enter the verified full remote ref name
and its advertised OID, independently of the local branch name:

```bash
remote_ref='refs/heads/<verified-remote-branch>'
verified_oid='<verified-oid>'
git_at_endpoint push --force-with-lease="$remote_ref:$verified_oid" -- "$endpoint" ":$remote_ref"
```

The temporary alias maps directly to the resolved URL for both commands, preventing
another `insteadOf` or `pushInsteadOf` rewrite from changing the destination.
Separate config keys and values preserve URLs containing `=`. The destination
listing is line-delimited; if a configured URL contains a newline,
do not split it into destinations. Inspect the NUL-delimited configuration with
`git config --null --list` and verify the exact destination before proceeding.

The explicit lease refuses deletion if the tip changes after inspection. It cannot
detect a same-commit republish, so delete only while no one is reusing or publishing
that branch. If ownership is uncertain, leave the remote branch in place.

### `isolation complete`

Remove one branch's worktree and local branch, and mark its isolation environment as
destroyed. Remote branches are never deleted because registration ownership cannot
be proved after local removal. This also applies with `--force`. When the branch is still on
the remote, the output says so in a note (the JSON `notes`); follow
[recovering remote branch cleanup](#recovering-remote-branch-cleanup) for manual cleanup.

```bash
archon isolation complete --branch feature-auth
archon isolation complete --branch feature-auth --force  # skip the uncommitted-change, live-run, open-PR and unmerged or unpushed commit checks; ownership checks still apply
```

It completes one branch per call; complete several branches with one call each. The branch is
looked up among every project's active environments, so it runs from any directory and
`--chat-project-id` does not apply. `isolation complete` is an operator operation: the same
operation answers `POST /api/isolation/complete` and the `isolationComplete` chat tool, and
only the operator or an admin may use it. It takes `--branch` and `--force` as flags or
`{ "branch", "force"? }` as JSON with `--data-file <path|->` (`force` is `true` or absent).
With `--json` it prints `{ "ok": true, ... }` with `branch`, `codebaseId`, `workingPath`,
`branchDeleted`, `warnings` and `notes`.

A refusal exits `2`, and with `--json` prints `{ "ok": false, "refusal": { "code", "message" } }`:

- `completion_blocked`: the checks below, or a holder, keep the branch. The refusal lists every
  one in `blockers`, each with a `reason` (`uncommitted_work`, `uncommitted_unverified`,
  `held`, `holder_unverified`, `remote_ambiguous`, `remote_unverified`, `open_pull_request`,
  `pull_request_unverified`, `remote_branch_missing`, `remote_branch_unverified`,
  `unpushed_commits`, `unique_commits`, `commits_unverified`) and a `message`.
  `--force` overrides them all. An `uncommitted_work` blocker for a present file flagged skip-worktree or assume-unchanged says so, since
  `git status` does not show its edits: `git ls-files -v` lists the flagged files (an `S` or a
  lowercase letter), and `--force` discards those edits.
- `unknown_branch`: no active environment has the branch.
- `branch_ambiguous`: active environments in several projects have the branch.
- `not_a_worktree`: the branch's environment is a container.
- `not_removable`: the removal is not Archon's to make: an environment of a platform that is
  no longer registered, or a worktree whose ownership Archon cannot prove (no creation proof,
  or not registered with the project's repository), which is kept for inspection. `--force`
  does not override it. When nothing in such a worktree's directory is needed, such as the
  rest of a removal an older Archon version left unfinished, delete the directory by hand and
  complete the branch again.
- `removal_incomplete`: something is left that Archon could not delete, or it could not confirm
  that Git no longer tracks the worktree. When Git stops partway through a removal, for example
  at a read-only directory, Archon deletes the rest itself, so this refusal means that failed
  too. The message says whether the worktree and the local branch were removed, and names the
  path; the environment stays active, and once nothing is left at that path, completing the
  branch again finishes the removal.

Without `--force`, completion refuses an environment a workflow run can still claim: a running, pending or paused run, or a
failed run that can still be resumed, or a start handed its worktree that still waits.
Unlike `isolation cleanup`, completion never
releases a failed run's lock by merge state or age. If that lookup fails, completion
refuses rather than skipping the check.

Completion checks one remote: `worktree.remote`, else `origin`, else the repository's only
remote. With several remotes, none of them `origin` and no `worktree.remote`, it refuses with
`remote_ambiguous` and lists them; set `worktree.remote` in `.archon/config.yaml`. A repository
with no remote has no pull request or push to check: completion goes ahead, with a note, only
when every commit on the branch and in its worktree is on another branch or tag.

Completion also refuses while a pull request is open, using the same check as `isolation
cleanup`: it asks that remote for an open PR on the branch or one containing its local tips. If
that lookup cannot run, for example because `gh` is missing or not logged in, completion refuses
rather than skipping the check. A remote that is not on GitHub has no PRs to find and passes. As in cleanup, an open PR on
another branch does not block a tip that is already on the remote default branch.

Use this after a PR is merged and you no longer need the worktree or branches. If GitHub
has deleted a squash-merged branch, first prune its remote-tracking ref so the local clone
reflects that deletion:

```bash
git fetch --prune origin # replace origin with the configured remote when needed
archon isolation complete --branch feature-auth
```

Without `--force`, completion checks for unique and unpushed commits before deletion. If the
branch's remote-tracking ref is missing, it verifies that any unique commits are patch-equivalent
to the configured base branch or detected remote default branch, and says so in `notes`. With
`--force`, these checks are skipped, so deletion can discard the only reachable copy of commits.

### `isolation cleanup schedule`

Install a host timer that runs `isolation cleanup --merged` on an install that runs no
server. A server already sweeps merged worktrees on its cleanup schedule, so do not
install the timer beside one. Nothing installs it but this command:

```bash
archon isolation cleanup schedule install --interval 21600 --json
archon isolation cleanup schedule status --json
archon isolation cleanup schedule remove --json
```

The interval is a positive integer in seconds, defaulting to 21600 (6 hours, the server's
default). The job runs at load and then every interval, from the Archon home, and records
an absolute executable (the link that outlives an upgrade, as
[trigger schedules](#trigger-schedules) describes, so on Homebrew it survives an upgrade),
`ARCHON_HOME`, and the installing shell's `PATH`, which must
contain `git` and `gh`. There is one job per install: one pass covers every project
registered there, and the scheduler never starts a pass while the previous one runs. The
job id is keyed on the real path of `ARCHON_HOME`, so any spelling of one home names the
same job, as for [trigger schedules](#trigger-schedules), which also says how to remove a
job an earlier version installed under another spelling.
Reinstalling identical configuration loads the job when the scheduler has not; to
change the interval, executable or `PATH`, remove it and install again. `install`
refuses a file-store install, because merged cleanup needs the database.

The timer is the one [`trigger schedule`](#trigger-schedules) installs, on the same
platforms and with the same files: a LaunchAgent on macOS, a systemd user timer on Linux,
and a Task Scheduler task on Windows, where the interval must be a whole number of
minutes. Its output is appended to `ARCHON_HOME/schedules/<label>.log`. `install --json`
prints `path` (the job's definition file) and `log`; `status --json` prints `installed`
and, for an installed job, `path`, `registered` (the scheduler has it loaded), `log`,
`lastRunAt`, `intervalSeconds`, `executable` and `executableMissing`, as for trigger
schedules; without `--json` it leads with an executable that no longer exists, and for
that job or one the scheduler has not loaded gives the `remove` then `install` commands. On a host with no supported scheduler, `install` prints the command to
schedule by hand.

`isolation` commands act on every registered project, so they run from any directory,
including one that is not a git repository. See
[workflow trigger scheduling](/guides/workflow-triggers/#scheduling-limits) for login,
sleep, and environment caveats.

## Identity, credentials and models

### `auth github`

Connect your GitHub identity through the GitHub device flow. Workflow commits then name you as author and keep the ambient Git identity as committer; PR comments and pushes use your connected identity.

```bash
archon auth github
```

The command needs GitHub App mode (`GITHUB_APP_ID` and `GITHUB_APP_CLIENT_ID`) and `TOKEN_ENCRYPTION_KEY`. A solo `GITHUB_TOKEN` install does not need it, and the command exits with an error explaining why.

Your **CLI identity** is `ARCHON_USER_ID` when set, otherwise `$USER` or `$USERNAME`, mapped to a stable Archon user through the `cli` platform identity. `archon ai`'s `--scope user` settings use the same identity; its credential subcommands do not.

The command prints a `verification_uri` and a one-time `user_code`; visit the URL, enter the code, and authorize. On success the access and refresh tokens are stored encrypted (AES-256-GCM) in Archon's database. The command exits 1 when per-user GitHub is disabled, the identity cannot be resolved, the code expires or authorization is denied.

### `ai`

Store and remove the install's named AI credentials (API keys, subscriptions and Claude Code setup tokens), and manage model configuration. `archon ai --help` lists the subcommands. Which stored credential the install or a project spends, and the listing, are [`archon credential`](#credential).

```bash
echo "$KEY" | archon ai key set openrouter --name work   # an API key
archon ai login anthropic --name personal                # a subscription login
archon ai login anthropic --token --name client          # a Claude Code setup token (`claude setup-token`)
archon ai logout anthropic --name client                 # remove one
```

The credential subcommands (`key set`, `login`, `logout`) work on any install; the vault is provisioned automatically. They belong to the install, not to a user, and need no CLI identity. Credential ids are vendor ids: `anthropic`, `openai`, `github-copilot`, and Pi backends such as `openrouter`. The legacy ids `claude`, `codex` and `copilot` are accepted and normalized with a notice. Every credential has a `--name`: 1 to 64 lowercase letters, digits, `-` or `_`, starting with a letter or digit. Storing under a name already used replaces that credential. A stored credential is spent only once it is a default ([`credential use`](#credential)).

- `ai login` stores a subscription for `anthropic`, `openai` (ChatGPT or Codex) or `github-copilot`. The `openai` login is a PKCE flow owned by Archon: authorize in the browser, then paste the authorization code or the full `localhost:1455` redirect URL at the prompt. Nothing needs to listen on that port.
- `ai login anthropic --token` imports a Claude Code setup token instead, with no browser login. Archon checks it with one minimal Claude turn against Anthropic's own API before storing it; a token Anthropic rejects is not stored, and a check that cannot decide stores nothing and exits 1.
- `ai key set` and `ai login --token` never read the secret from argv, where it would land in shell history. Pipe it or type it at the masked prompt.
- `ai logout` removes a credential. A default that names it stays, so the runs it covers refuse rather than spend another credential; the command prints each such default with the command that sets another.

The config subcommands (`tier`, `alias`, `default`) edit the same `tiers:`, `aliases:` and `defaultAssistant` settings you can write by hand in `~/.archon/config.yaml` (see [Configuration](/reference/configuration/)) or change on the console **AI Settings** page. An unknown provider exits non-zero. An alias name is `@` followed by a name: `alias set` refuses a tier name or `@` alone. `workflow run --model`, run config files, `config.yaml`, the console and the API refuse a bad alias name with the same message; where a tier can also be bound, as in `--model small=...`, a tier name binds the tier. `tier unset` returns the tier to its built-in preset, which exists only for `claude` and `codex`; with any other default provider the tier is left unset and must be configured before use. The setup walkthrough is in [Named credentials and AI Settings](/getting-started/ai-assistants/#named-credentials-and-ai-settings).

`--scope` selects where a config subcommand writes:

- `install` (the default) writes `~/.archon/config.yaml`, shared by everyone on the install.
- `user` writes your personal preferences row in Archon's database. Your tiers and aliases then override the install config for runs and chats you start, and nobody else's. Your default covers chat and, when it is `claude` or `codex`, the tiers nobody has set, unless the run's `--config` sets an assistant; other providers have no built-in tiers. It never supplies a workflow node's provider directly: when the node, its workflow and the run's `--config` give none, the node uses the install or repo default. It needs a CLI identity but not `TOKEN_ENCRYPTION_KEY`, because model names are not secrets. `ai tier list` and `ai alias list` show both scopes and mark your overrides `[just you]`. The console's "This install / Just me" toggle edits the same scopes.

A run, dry run, `validate workflows` or chat message that resolves a model through your user-scope settings is refused when they cannot be read or a stored one is not valid, because the install config could name another model or provider. The error names the fix: `archon doctor` when the read failed, otherwise the `ai tier`, `ai alias` or `ai default` command to run with `--scope user`. A user-scope `set` or `unset` of a tier or alias also removes the stored tiers or aliases that cannot be read as a provider and model, and prints their names. A tier or alias whose provider is not installed is different: only what uses that tier or alias is refused, and writes to others keep it, so it works again when you reinstall the provider. `set` or `unset` it by name to repair it without the provider. A default that is not valid, or whose provider is not installed, refuses only what resolves through the default: a tier that neither your settings, the install config nor the run sets, a chat message when you pinned a default chat model, and a workflow with a `workflow:` node unless all three tiers are set. When the settings cannot be read or a stored tier or alias is not valid, a workflow starts anyway when each of its AI nodes uses a literal model, no model, or a tier or alias the run itself binds with `--config` or `--model`, and it has no `workflow:` node: a child run resolves its models from the parent's record. Chat does not.

A run or chat message whose user cannot be looked up is refused, whatever models it uses, because it would otherwise run without that user's AI settings. This covers chat plugins, GitHub comments and the web, and commands such as `/help` too. Nothing is started or stored. Check the database with `archon doctor`, then try again. `archon workflow run` then exits with status 1 and prints the message to stderr, or to stdout as `{ "ok": false, "error" }` with `--json`. It never prompts. Only a failed lookup is refused: a name in `ARCHON_USER_ID` that Archon has not seen creates that user, a run with no CLI identity starts without a user, and a resumed run keeps the user it started with.

`ai default <provider> [<model>]` also sets the default **chat** model. At install scope it writes `assistants.<provider>.model`; omitting the model leaves that field alone. At user scope the provider and model are written together, so `archon ai default pi --scope user` clears an earlier model pin. A user-scope chat model applies to direct chat only. An install-scope one is also the model of a workflow node that runs on that provider when neither the node nor its workflow sets a model. The model may be an `@alias` or a tier keyword: chat and a workflow node both resolve it through your tiers and aliases, so the alias's provider and model are used. One that does not resolve is refused by chat, `validate`, a dry run and a run, naming `assistants.<provider>.model`.

`ai capacity` lists provider attempts holding `concurrency.providers` slots. [`capacity release --attempt <attempt-id>`](#capacity) frees one, and is for an attempt whose owner process you have verified is gone.

### `user`

`archon user` manages identities and persisted roles as the local operator. It uses the install's configured database (`DATABASE_URL` for PostgreSQL, otherwise `ARCHON_HOME/archon.db`).

```bash
archon user list                    # Full ids, roles, display names and platform identities
archon user role <id> admin         # Designate an admin using a full Archon user id
archon user role <id> member        # Demote a user
archon user link <id> slack:U123    # Link a platform identity to an existing user
archon user link <id> slack:U123 --move # Reassign an identity from another user
```

Linking requires an existing full user id and a valid platform id. The first colon separates the platform from its opaque user id. A conflicting link fails and names both Archon users unless `--move` is supplied. Moving changes only the identity mapping; both users, their roles and their other data remain unchanged. Linking to the run starter lets chat actions use that user’s existing permissions and record that user as the actor.

Roles must be `admin` or `member`; unknown ids and invalid roles fail with a non-zero exit code. New users are members, while upgrades preserve existing roles. There is no last-admin restriction because the CLI is the operator. Only a run's starter or an admin can act on it; the local operator can always act through the CLI. See [Who can act on a run](/reference/security/#who-can-act-on-a-run) for the action policy and [Users and roles](/reference/security/#users-and-roles) for the upgrade policy and Docker commands.

### `operator token`

`archon operator token` manages the named tokens an HTTP or MCP caller sends to say who it is:
an operator's agent, a connector client, a script. A request with
`Authorization: Bearer <token>` acts as the operator, and every write it makes records the
token's name, as `--as <name>` does here. See [Operator tokens](/reference/api/#operator-tokens)
for what a token reaches.

```bash
archon operator token create --name factory-agent   # Print a new token once
archon operator token list                          # Live tokens by id, name and creation time
archon operator token revoke --id <id>              # Its next request is refused
```

`create` prints the token once; Archon keeps only its SHA-256 hash, so a lost token is revoked
and replaced, never shown again. The name is 1 to 64 characters on one line, the same rule as
`--as`; names may repeat, so a new token can take over an old one's name before the old one is
revoked. `list` never shows a token. `revoke` deletes the token, and its next request is refused
with 401.

These are operator operations: the CLI, the HTTP API (`POST /api/operator-token/create`,
`GET /api/operator-token/list`, `POST /api/operator-token/revoke`) and chat reach the same
`operatorTokenCreate`, `operatorTokenList` and `operatorTokenRevoke` entries, and only the
operator or an admin may use them. Chat and MCP do not offer `operatorTokenCreate`: their tool
results stay in the transcript and go to the model. A refusal
exits `2` and writes nothing; `unknown_token` means no live token has the id, and
`input_invalid` that the input does not fit.

### `operator oauth-grant`

`archon operator oauth-grant` lists and revokes the OAuth grants hosted MCP clients hold: each
person who [signed a client in](/guides/mcp-connector/#oauth-sign-in-for-hosted-clients-in-progress),
with the consent and tokens between them. OAuth needs PostgreSQL, so on SQLite the list is
always empty.

```bash
archon operator oauth-grant list                                  # Who, which client, scopes and times
archon operator oauth-grant revoke --client-id <id> --user-id <id> # Its tokens are refused next
```

`list` shows, per grant, the client's name and id, the person's name and Better Auth user id,
the scopes, when it was granted, and when its newest token was issued (a sign-in or a refresh);
never a token. `revoke` deletes the grant's consent and every access and refresh token from it,
so the client's next call to `/mcp` and its next refresh are refused, and it has to ask the
person again. Operator tokens are not grants and are not touched.

These are operator operations: the CLI, the HTTP API (`GET /api/oauth-grant/list`,
`POST /api/oauth-grant/revoke`), chat and MCP reach the same `oauthGrantList` and
`oauthGrantRevoke` entries, and only the operator or an admin may use them. A refusal exits `2`
and writes nothing; `unknown_grant` means the client holds no grant for the user, and
`input_invalid` that the input does not fit.

### `operator whoami`

`archon operator whoami` prints who the call acts as: the name every write it makes records,
how that name was established, and its role. Here the name is the install operator's, or the
one `--as` gives; over HTTP and MCP it is the token's name, or a signed-in user's id. `byProof`
says how the name was established, as the writes record it: `declared` here, `token` for an
operator token, `null` for a user. The role is `operator` for the CLI and an operator token, a
signed-in user's own `admin` or `member`, and `null` when the request identifies nobody; it
decides which operations the caller may use. `mayAdmin` is whether the caller may use what is
for the operator or an admin only. For a signed-in user the answer also has `person`, their own
name and email, so whoever acts for them can say who that is; the operator has none. It is the operator operation `operatorWhoami`
(`GET /api/operator/whoami`, and MCP's `whoami`), and anyone may use it.

```bash
archon operator whoami                 # by: the install operator's name, byProof: declared, role: operator, mayAdmin: true
archon operator whoami --as reviewer   # by: reviewer, byProof: declared, role: operator, mayAdmin: true
```

## Projects, state and integrations

### `project list`

`archon project list` lists every registered project in the install without collapsing duplicate remotes, and needs no server. Every row is listed as stored, and listing writes nothing. A row whose checkout cannot be used is still listed and carries `problem`, as `{ kind, message }`. `kind` is `relative_path` for a stored path that is not absolute (older versions could write one), or `missing_checkout` when nothing exists at the path. `message` says what is wrong and gives the [`project move`](#project-move) command that repairs it. The text output prints each `message` after the table. It is the operator operation `projectList`: `GET /api/project/list`, the chat tools and MCP's `operate_read` run the same one, and anyone may run it.

```bash
archon project list          # ID, KIND, NAME, KEY and PATH per project
archon project list --json   # { "ok": true, "projects": [ { id, name, kind, key, path, baseBranch, problem?: { kind, message } } ] }
```

Each row is the one [`project add`](#project-add) returns. `id` and `name` are what every command that names a project takes; `key` is the project key, which names the project's storage folder and which the hold, attention and state commands take too. It is fixed when the project is registered, so after a [rename](#project-rename) it differs from `name`. It is null (`-` in the text output) only for a project whose relative stored path has no directory name of its own, such as `.`; [`project move`](#project-move) records one. `path` is its checkout, and `baseBranch` the base branch [`project set`](#project-set) pinned, or null to follow the remote default. A refusal that names no registered project (`unknown_project`) points to this command. The list is read-only; register a project with [`project add`](#project-add), rename it with [`project rename`](#project-rename), move it with [`project move`](#project-move), change its base branch with [`project set`](#project-set), and remove it with [`project remove`](#project-remove).

### `project add`

`archon project add --path <dir>` registers a local directory, as every project must be before a run can start in it; `archon project add --url <url>` clones a repository into a managed checkout and registers it. Exactly one of the two is required. A relative `--path`, such as `.`, resolves against `--cwd` or the current directory; there is no default, so pass `--path .` for the current directory. Through `--data-file`, HTTP or chat the path must be absolute or start with `~`. A subdirectory of a git repository registers the repository root, and a linked worktree registers its repository's primary checkout when Git can name it. A directory that is not a git checkout needs `--folder`, which registers the directory itself as a [folder project](/guides/multi-repo-projects/); `--folder` on a git checkout registers it as a folder project too. `--name <name>` names a `--path` project; a clone is named `owner/repo`. `--base-branch <name>` stores the project base branch; a reachable remote must advertise it, and in a repository with no remote it must be a local branch. `POST /api/project/add` is the same operation.

Run again on a registered project with no `--name` or the name it has, it changes nothing and prints `registered: false`, even when the directory is unavailable. The exception is `--url` on a project whose managed checkout was deleted: it clones the repository into that checkout again, still prints `registered: false`, and returns only once the checkout is complete. The project keeps its ID, artifacts, logs and worktrees. It refuses, with exit 2, a missing directory that is not registered and `--folder` on a project registered as a repository (`registration_refused`), a non-git directory without `--folder` (`not_a_repository`), `--base-branch` on a folder or an already registered project, a `--name` other than the name a registered project has (rename it with `archon project rename`), a second clone of a registered remote, and a base branch the remote does not advertise or, with no remote, a base branch the repository does not have. It needs no server and works on either store.

```bash
archon project add --path .                            # register this checkout
archon project add --path ~/notes --folder             # register a non-git directory as a folder project
archon project add --url https://github.com/acme/widget
archon project add --path . --json                     # { "ok": true, "project": { "id", "name", "kind", "key", "path" }, "registered": true|false }
```

### `project rename`

`archon project rename --project <id|name> --name <name>` renames a registered project. It refuses a name another project already has, in any letter case (`name_taken`). The name is a label: only it changes. The project keeps its ID, its key (`archon project list`), its storage folder, its worktrees, and its items, runs, holds, state documents and credential defaults, for a repository and a folder project alike. A command that takes a project key still takes the same key, and JSON output still gives it. Text shows the current name, and the commands Archon prints name the project by its ID, so they still work when another project takes the freed name. `POST /api/project/rename` is the same operation.

A project registered later under the freed name gets a name and storage of its own, such as `widget-2`. When another project is renamed to the freed name, that text is the name of one project and the key of the other: a command that takes a key refuses it as ambiguous and lists both IDs.

`--repository <owner/repo>` also makes the project follow a repository its forge renamed or transferred. It takes the path the repository has now, on the same forge host, and changes two more things:

- the project's recorded remote;
- in the project's checkout, the URL and push URL of each git remote that points at the old repository. Their transport, host, port and login stay as they are, and remotes that point elsewhere are not touched.

The result adds `repository` and `remotes`, the names of the git remotes it changed. While it works, the checkout has an extra git remote, `archon-previous`, that holds the old address, so the project's runs are never refused. An interrupted command can leave it: run the same command again, which finishes the change and removes it. Without `--repository` a rename changes neither the recorded remote nor a git remote. [`archon doctor`](#doctor) reports a moved repository with the full command; see [A repository was renamed or transferred](/reference/troubleshooting/#a-repository-was-renamed-or-transferred).

**Older versions on the same database.** Upgrade every Archon process that uses the database, the CLI and the server alike, before you rename a project. An older version finds the renamed project by its ID and its new name, but still computes storage from the name:

- work it starts for the project goes to another storage folder and project key, those of the new name;
- it can register a project under the freed name in the renamed project's storage folder.

The first applies after a [`project move`](#project-move) too, when a project registered by a plain name moves to a directory with another name.

```bash
archon project rename --project widget --name widget-api --json   # { "ok": true, "project": { "id", "name" } }
archon project rename --project widget --name acme/widget --repository acme/widget   # the repository is now acme/widget
```

### `project move`

`archon project move --project <id|name> --path <path>` moves a registered project to another checkout path, keeping its ID, kind and history. The path is canonicalized as registration canonicalizes it and must exist; a relative path resolves against `--cwd`. A repository project lands on the root of the git repository the path is in, and a folder project on the path itself. It refuses a path in no git repository for a repository project (`not_a_repository`), a checkout another project holds (`path_held`), and a path that would move the project's worktrees (`storage_would_move`), which happens when either checkout's `.archon/config.yaml` keeps them inside the checkout with `worktree.path`. The project keeps its key and storage folder, also when the new directory has another name. A path the project already has changes nothing (`moved: false`). It also repairs a project an older version stored with a relative path: such a path names no checkout, so that move is never refused with `storage_would_move`, and a project that had no key gets one no other project holds. `POST /api/project/move` is the same operation.

```bash
archon project move --project widget --path ~/src/widget
archon project move --project <project-id> --path /srv/widget --json   # { "ok": true, "project": { "id", "name", "path" }, "previousPath": "...", "moved": true }
```

### `project config`

`archon project config <id|name>` shows one registered project's merged config: defaults, `~/.archon/config.yaml` and the project's own `.archon/config.yaml`, in that order of precedence. It prints the view `GET /api/codebases/{id}/config` serves, plus a `project` field with the matched project's ID and name. Secrets are removed: assistant settings are limited to their safe fields, paths are left out, and `envKeys` lists the keys of the project's `env:` block without their values. The command writes no config file, not even a missing `~/.archon/config.yaml`, and needs no server. Like every CLI command, it opens the project store, so on a fresh install it creates `~/.archon/archon.db`.

```bash
archon project config acme/widget          # YAML
archon project config <project-id> --json  # { "project": { "id", "name" }, "config": { ... }, "envKeys": [ ... ] }
```

The project is matched by ID, then by exact name; a name shared by several projects is refused with their IDs. An unknown project, an ambiguous name and an invalid config file exit 1.

### `project set`

`archon project set --project <id|name> --base-branch <name>` changes the branch a registered project's worktrees start from; `--clear-base-branch` makes the project follow its remote's default branch again. Exactly one of the two is required. It applies the checks `project add --base-branch` applies at registration and refuses, with nothing written, a folder project, an invalid branch name, and a branch the project's remote does not advertise. A project with no remote refuses a branch its checkout does not have locally; there, `--clear-base-branch` makes runs use the branch checked out in the project's checkout. A project whose remote cannot be reached, or with several remotes and none selected, accepts the branch with a warning. `worktree.baseBranch` in the project's `.archon/config.yaml` still outranks the stored branch, and `workflow run --base` overrides both for one dispatch. It needs no server and works on either store. `POST /api/project/set` is the same operation.

```bash
archon project set --project acme/widget --base-branch release
archon project set --project <project-id> --clear-base-branch --json   # { "ok": true, "project": { "id", "name" }, "baseBranch": null }
```

### `project remove`

`archon project remove --project <id|name>` removes a project: its worktrees, its registration, and its clone when Archon manages it (a repository registered from elsewhere stays on disk). `POST /api/project/remove` is the same operation. `--force` skips the holder checks and the other-checkout refusal, and removes the managed clone with anything inside it; containers and a worktree Git would refuse to remove still keep the project. So does any worktree of a project whose stored path is relative, refused with `worktree_cleanup_failed` and the [`project move`](#project-move) command that repairs it; without worktrees such a project is removed.

```bash
archon project remove --project acme/widget
archon project remove --project <project-id> --force --json   # { "ok": true, "removed": { "id", "name" } }
```

`project rename`, `project move`, `project set` and `project remove` match the project by ID, then by exact name. `--data-file <path|->` reads the operation's JSON input instead of the flags, from a file or, for `-`, from stdin: `{ "path": "<dir>", "folder": true }` or `{ "url": "<url>" }` for `project add`, `{ "project": "<id|name>", "name": "<name>" }` (and optionally `"repository": "<owner/repo>"`) for `project rename`, `{ "project": "<id|name>", "path": "<dir>" }` for `project move`, `{ "project": "<id|name>", "baseBranch": "<name>" }` or `{ "project": "<id|name>", "clearBaseBranch": true }` for `project set`, and `{ "project": "<id|name>", "force": true }` for `project remove`; see [Operator operation input](#operator-operation-input) for how its keys relate to the flags.

`--json` prints `{ ok: true, ...result }`. A refusal exits `2` and prints `{ ok: false, refusal: { code, message, ... } }`; scripts branch on `code`, never on `message`:

| `code` | Meaning |
| --- | --- |
| `not_permitted` | The caller may not register or change projects: only the operator or an admin may ([Who can use each operator operation](/reference/security/#who-can-use-each-operator-operation)). The CLI always acts as the operator, so it sees this code only from the API |
| `unknown_project` | No registered project has this ID or name |
| `project_ambiguous` | Several projects share the name; `candidates` lists each `{ id, name }`, to name one by ID |
| `not_a_repository` | `project add`: the path is in no git repository and `--folder` was not given; nothing is registered. `project move`: a repository project's new path is in no git repository |
| `path_missing` | `project move`: the path does not exist |
| `path_held` | `project move`: another project holds the checkout; remove one of them, or choose a path no project holds |
| `registration_refused` | `project add` and `project move`: registration refused the URL, the path, or the checkout there, such as a missing directory, `--folder` on a repository registration, or a second clone of a registered remote |
| `kind_detection_failed` | `project add` and `project move`: Git could not say whether the path is a repository (is git installed and the path readable?); nothing is changed |
| `name_taken` | `project rename`: another project has the name |
| `remote_held` | `project rename --repository`: another project already holds that repository; nothing is changed |
| `follow_refused` | `project rename --repository`: the project cannot follow it, and nothing is changed: a folder project, a project with no recorded remote, a checkout that is missing or whose remotes do not match the project, or a path the recorded remote cannot take. The message says which |
| `storage_would_move` | `project move`: the path would move the project's worktrees |
| `base_branch_invalid` | A folder project has no base branch, or the name is not a valid branch name |
| `base_branch_not_found` | The project's reachable remote does not advertise the branch, or, with no remote, the repository has no local branch of that name |
| `checkouts_held` | Nothing removed: a run of the project is not terminal, wherever it works; a waiting start, or open asks or waits, hold one of its worktrees; or a run works in its managed clone. `--force` removes it anyway |
| `clone_holds_other_checkouts` | Nothing removed: the managed clone holds another registered project or another project's worktree. `--force` removes the clone with them |
| `clone_path_unreadable` | Nothing removed: a path the other-checkout check must read cannot be read |
| `active_containers` | Container environments remain (clean them with `archon isolation cleanup --days 0`). Found before anything is removed, or after the worktrees were removed when one appeared during the removal |
| `active_worktrees` | Worktree environments remained at the end, after the worktrees were removed: the project changed during the removal |
| `registration_changed` | A worktree's registration changed, or another process is removing it, when the removal claimed it |
| `worktree_cleanup_failed` | Git refused to remove a worktree. Refused with nothing removed when the check finds it first: the worktree is locked, holds an initialized submodule, holds uncommitted or untracked work, or is missing from disk while Git still registers it (storage that may only be unmounted). When Git refuses a removal that check did not foresee, the message names the worktrees already removed |
| `workspace_retained` | The registration is gone but the managed clone could not be removed from disk; the message names the path |
| `input_invalid` | The input does not match the operation's schema, such as both `baseBranch` and `clearBaseBranch`, both `url` and `path`, or a relative `path` in `--data-file` input |

Exit `1` is a [usage error](#operator-operation-input) (`{ ok: false, error }`), such as a flag left out, a positional or both `--data-file` and an input flag, or a failure of Archon's own. Rename, move and removal read the database directly, so an install with `store: files` refuses `project rename`, `project move` and `project remove` with exit `1` and keeps the project.

### state

Durable, audited JSON documents. A document lives in a project or in install scope.
The command uses the selected store: files, SQLite or PostgreSQL. Values are read on demand;
the engine never injects them into prompts.

```bash
archon state get review/123
printf '{"seen":[]}' | archon state put review/123 --if-revision 0
printf '{"ops":[{"op":"append","path":"/seen","value":123}]}' | archon state patch review/123
printf '{"ops":[{"op":"set","path":"/owner","value":"b"}]}' | archon state patch review/123 --if-revision 2
archon state log review/123 --limit 100
archon state list --prefix review/
archon state list --prefix review/ --values
archon state delete review/123 --if-revision 3
archon state get notes --install --raw
archon state list --project acme/widgets   # a project's id, name or key
# inside a run: claim the document in the same write, and give it back with the outcome
printf '{"stage":"building"}' | archon state put work/7 --if-revision 4 --lease
printf '{"stage":"done"}' | archon state put work/7 --if-revision 5 --release-lease
# inside a run: write only while this run holds the lease
printf '{"ops":[{"op":"append","path":"/log","value":"built"}]}' | archon state patch work/7 --held
# inside a run: take the first document that is still claimable
printf '[{"name":"work/7","ifRevision":4},{"name":"work/9","ifRevision":2}]' | archon state claim
```

Outside a run, `--project` takes a registered project by its project id, project name or
project key, and refuses text two projects answer to. A project key no registered
project has is used as it is, which reaches the documents of a removed project or of an
unregistered directory (`@cwd/<basename>-<digest>`). Other text, such as a mistyped name, is
refused.

Every command writes JSON and names the scope it used: `{kind: "project", key}` or
`{kind: "install"}`. `get` returns `{scope, name, revision, value, lease}`; an absent document
returns revision `0` and value `null`. A deleted document returns value `null`,
`deleted: true` and its tombstone revision, which is the revision a recreating `put` must
name. `put`, `patch`, and `delete` return the scope and the new full revision. `log`
returns `{scope, name, revisions}`, newest first (use a positive `--limit` to bound the
result), including tombstones, operation, writer and timestamp. `list` returns
`{scope, documents}`: each document's name, latest revision, `updatedAt`, writer, lease and
`deleted`, ordered by name, without values. `--prefix` keeps names that start with
the given text. `list --values` reads every live document's value in one call instead:
each entry is `{name, revision, value, lease}`, and deleted documents are left out.

**Leases.** Inside a run, `put` and `patch` accept `--lease`, which takes the document's
lease for the calling run in the same write, or `--release-lease`, which gives it back. Every
revision a read returns carries `lease`: `null`, or `{runId, nodePath, takenAt, live}`.
`live` is computed when you read: a lease is live while its run is `pending`, `running`,
`paused` or `failed`, and has ended once the run is `completed` or `cancelled` (including
through `workflow abandon`) or has been deleted. A failed run keeps its leases because it
can resume. Nothing ends a lease on age or inactivity; to free a lease held by a run that
will not continue, abandon that run. A take or release while another run's lease is live
exits `3` naming the holder and writes nothing. Taking an ended lease, or one the run
already holds, succeeds. A write without a lease flag keeps the document's lease unchanged,
whoever writes it, and `delete` clears it. The lease flags are refused outside a run.

**Writing under a lease.** Inside a run, `put`, `patch` and `delete` accept `--held`. The
write is made only if the calling run holds the document's live lease; the store checks
that in the same step as the write. Otherwise it exits `3` with `reason: "lease_not_held"`
and writes nothing. A document with no lease, or with an ended one, is held by nobody.
`--held` combines with `--if-revision` and with the lease flags, so
`put --held --release-lease` records an outcome and gives the lease back only if the run
still owns it. `--held` is refused outside a run.

Every exit `3` carries a `reason` beside `error` and `code`: `revision_moved` (the
document is at another revision than `--if-revision` named), `lease_held` (a take or release against another run's live lease) or `lease_not_held`.

**Claiming one of several documents.** Inside a run, `archon state claim` reads a JSON
array of `{"name", "ifRevision"}` candidates from stdin and tries them in the order given.
It takes the lease of the first document that is still at the named revision and whose
lease is free, ended or already the run's own, and stops there. A claim adds a revision:
the lease is part of a revision, and the next conditional write must name the new number.
That revision repeats the value unchanged and `state log` shows its operation as
`{"op": "claim"}`, so the log tells a claim from a `put`, `patch` or `delete`. The output
is `{scope, claimed, skipped}`: `claimed` is that new revision, and `skipped` lists every
earlier candidate with a `reason`, named as a refused write names it:

| `reason` | Meaning | Extra field |
| --- | --- | --- |
| `missing` | No document has this name, or it was deleted | |
| `revision_moved` | The document is at another revision | `revision`: the current one |
| `lease_held` | Another run's lease is live | `holder`: `{runId, nodePath, takenAt}` |

When no candidate can be claimed, `claimed` is `null` and the command exits `2`. Order the
candidates yourself: the engine does not rank or filter them. `claim` is refused outside a
run.

An Archon binary from before `state claim` existed does not know the `claim` operation. On
a document whose revisions it reads include a claim, it exits `1` on `state get`, `log`,
`list --values` and any write. On SQLite and PostgreSQL a plain `state list` still works,
because it does not read the operation; on the files store `list` fails too. Once a store
holds a claim, use only binaries that have `state claim` on it. A source checkout and an
installed release can share one Archon home: after the first claim, the older of the two
fails on that document, so update both.

`put` requires `--if-revision`: `0` creates a new document; otherwise it replaces exactly
that revision. `delete` accepts the same optional check. `patch` applies `{ops:[...]}` from
stdin to the latest value, initially `{}`. With `--if-revision <n>` it applies only when
`n` is still the latest revision, and otherwise exits `3`. Use it whenever the change was
computed from what you read. Without it, writes to one document are serialized, so a
patch never loses a revision race; it applies to whatever an earlier write left, which
can make it invalid (for example, removing a member another patch already removed). A
revision's recorded operation includes `ifRevision` when the patch named one.
Operations are `set`, `remove`, and `append`, using RFC 6901 JSON Pointer paths. `set`
replaces a value, `remove` deletes an existing member (or array element), and `append`
adds one value to an array, creating it when missing. Missing intermediate objects are
created for `set` and `append`. Array indices must be canonical, in-range integers;
`-` is unsupported. The empty pointer addresses the entire document. Root `null` is
reserved for deletion; nested nulls are ordinary JSON values.

A text document is a JSON string value. `put --raw` stores stdin as that string
unchanged, and `get --raw` prints it without JSON encoding (exit `4` when the value is not
a string). Use plain `get` when you need the revision for a following `put`.

Names contain 1–200 lowercase letters, digits, `.`, `_`, `-`, and slash-separated segments.
Values are limited to 64 KiB of serialized UTF-8 JSON. Exit codes: `0` success, `1` usage
or storage failure, `3` revision conflict or a lease another live run holds, `4` oversized value, invalid patch or non-text
`--raw` value, `5` the CLI opened a store that does not know the calling run. Failures
return `{ok:false, error, code}` and rejected writes append no revision.

Inside a bash/script node, or the shell of an AI node's agent, `WORKFLOW_ID` and
`ARCHON_NODE_EXECUTION` resolve the run's project, and the writer is recorded as `{kind: "run", runId, nodePath}`. A run whose store
does not know it fails with exit `5` naming the opened store kind; a missing project or
node identity also fails. A node reaches only its run's project, or install scope with
`--install`; `--project` is refused inside a run. Outside a run, the current checkout
(auto-registered when needed) or registered folder resolves the project, `--project <key>`
names one directly (the workspace-relative key, such as `owner/repo` or `_folder/ops`),
and `--install` selects install scope. The writer is recorded as
`{kind: "surface", via: "cli"}`: the surface the write came through, not who made it.

`archon workflow cleanup --yes` also prunes old state revisions, keeps each live document's latest
revision, retains the latest tombstone of deleted documents, and reports how many it pruned.
See [Durable state documents](/reference/workflow-language/#durable-state-documents).

### `metrics [name]`

Aggregate the metric records nodes returned under their reserved `metrics` output key.
See the [metrics guide](/guides/metrics/) for how to emit them.

```bash
archon metrics
archon metrics factory.prs_merged --since 7d
archon metrics factory.prs_merged --since 2026-10-01 --until 2026-10-22 --json
archon metrics sdlc.tests_unprotective --subject https://github.com/acme/widgets/pull/12
archon metrics --project acme/widgets
archon metrics sdlc.pr_merge_rate --since 60d --compare 2026-10-15T09:30:00Z
archon metrics sdlc.pr_merge_rate --since 60d --by-model ship__deliver__rounds.review__code
archon metrics sdlc.issues_merged --since 30d --by-dimension route
```

The window is `[--since, --until)`. `--until` defaults to now and takes an ISO date or a
time with an offset; a date alone is UTC midnight. `--since` takes the same, or a duration in minutes, hours, days or weeks
(`40m`, `24h`, `7d`, `2w`) counted back from `--until`, and defaults to 30 days. `--subject` keeps
records about one subject. `--project <id|name|key>` keeps records from one registered
codebase. A name's definition is install-wide either way: a record another codebase
stored first still fixes it. `--compare <ISO>` takes an ISO date or a time with an offset
and splits each instrument's records by when their producing runs started: before the cut,
or at or after it. `--by-model <node>` splits them instead by the model label that ran
`<node>` in their producing runs and the runs below them, and cannot be combined with
`--compare`. `--by-dimension <key>` splits them by the value each record carries for `<key>`
in its output's `metric_dimensions`; with `--compare`, each value is compared on its own. `--by-model` and
`--by-dimension` cannot be combined.

Text output summarises each metric’s newest instrument first: name, kind and unit,
`value` for a `count` (its sum), or `mean` and `median` for a `score`, `n`, the 95% interval for a score
of at least two records, the latest record, and the instrument with the models that ran its
`instrument_node`, such as `[judge-v1 on claude/claude-opus-5-5@high]`. An indented line
gives the cost and tokens of the producing runs, with how many runs recorded no cost, no
tokens, only partial cost, or no longer exist. Other instruments follow with the same
lines, indented further. With `--compare` and no `--by-dimension`, each
entry adds the `before` and `after` cohorts with their value, `n` and interval, the delta
with its 95% interval, whether that interval excludes zero (`separated`), and how many
records were `straddling` the cut or `unattributed`, and the output ends with a line that
the comparison is observational. With `--by-model`, each entry adds one line per model label,
then `(mixed)` and `(none)`, with its value, `n`, interval, its difference from the other
model labels combined (`vs rest`, with its interval and `separated`), the requested models
it merges, and its cost, and the output ends with a line that the split is observational.
With `--by-dimension`, each entry adds a `by <key>:` line, then one line per value and
`(none)`. Each dimension row prints `value` (the mean for a score), `n`, the interval when available,
the difference from the other values when available, and cost. Only instrument summaries print a median.
With `--compare`, an indented `compare` and
`delta` line follows each value, and the output ends with both observational lines. `--json` prints one `MetricsReport` document, the same
shape `GET /api/metrics` returns, with names and instruments in sorted order. There a score's mean stays in `value`.

A record that conflicts with its name's first definition is left out and reported on
stderr as `error: metric <name> is <definition>; run <id> node <node> offered
<definition>`, where each `<definition>` is `<kind>/<unit>`, followed by
` calibrates <metric>` for a score that calibrates another metric. A stored output the record schema rejects is reported the same way when
no name is given. Exit codes: `0` success, `1` usage (including a malformed window or
`--compare`, an empty `--by-model`, a malformed `--by-dimension` key, or `--by-model` with
`--compare` or `--by-dimension`), `2` the window has existing producing runs and
none ran the `--by-model` node, with the AI node ids they did run (at most 50) on stderr
(with no existing producing run the node is not checked and the query exits `0`: a window
with no records reports none, and records whose runs were all deleted are `unattributed`),
or the window has records and none carries the `--by-dimension` key, with the keys they do
carry (at most 50) on stderr, `4` the report refused a record.

With `--project` and none of `--subject`, `--compare`, `--by-model` or `--by-dimension`, the report also
evaluates the [item metrics](/guides/metrics/#item-metrics-a-pack-declares) the project's
packs declare, over every item with a run in the same window; a positional `[name]` keeps
only that metric. Text output adds a block of their figures per pack. `--json` adds
`item_metrics`: `{ project, window, items, degraded_items, packs, errors }`, where each pack
lists its metrics' figures and `errors` names a declaration that could not be read, also
reported on stderr. `item_metrics` is null without `--project`, with one of those four
flags, and on the file store, which says so on stderr. A bad declaration does not change the
exit code.

### `tracker`

Bring the [item tracker](/guides/workflow-triggers/#show-progress-on-the-items-tracker) up to date without a running server. Needs the SQL store.

```bash
archon tracker sync [--json]
archon tracker release --project <key> [--json]
```

`tracker sync` runs one pass over every project in the `itemTracker` config: it posts the status, question, ask, ruling and result comments each item is owed. It is the same pass the server runs every 5 seconds and a CLI process that changed a run runs before it exits. With no `itemTracker` block it says nothing is tracked and exits 0. Text output prints one line per project. `--json` prints `{ ok, projects }`, one entry per project with its `project` and `outcome`:

- `scanned`: `posted` lists each comment written as `{ item, marker, bodyStored }`, where `bodyStored` says whether the forge stored the comment's body as written (`as_requested`) or rewrote it (`differently`; see [What a write reports](/reference/forge/#what-a-write-reports)), and `notPosted` each one the forge did not take as `{ item, marker, errorKind, retried }`. `retried` is true when the next pass tries the write again. What was not posted stays owed.
- `held`: another process is running the project's pass. `heldBy` (`host`, `pid`, `instance`) and `since` name it. It was asked to run one more pass, which shows what this one would have.
- `misconfigured`: the project's forge plugin check failed. `errorKind` names why, and `unsupported` the operations the plugin lacks.
- `failed`: the pass threw; `error` carries the message, and `posted` and `notPosted` what it wrote before it threw. What it did not write stays owed.

It exits 1 only when a project could not be scanned at all (`misconfigured` or `failed`), and then `ok` is false. A `held` project is not a failure.

`tracker release --project <key>` lets go of a project's pass when its holder is a process this host cannot prove gone, such as one on another host or in a container recreated under another hostname. `<key>` is the project as the `itemTracker` config names it. It is an operator operation: it takes its input as JSON with `--data-file <path|->` instead of the flag, and only the operator or an admin may run it. `--json` prints `{ project, outcome }`, where `outcome` is `released`, or `not_held` when no pass held the project; both exit 0. It refuses, exiting 2, as `owner_running` when the holder runs on this host and is still alive, and as `untracked_project` when the `itemTracker` config does not list the project. Over HTTP it is `POST /api/tracker/release`. It cannot check a holder on another host: release only after confirming that process is gone, since a holder still running its pass overlaps the next one and can post a comment twice or edit the status comment out of order. A pass held by a gone process on the same host needs no release: the next pass takes it over.

### `chat [--project <id|name|key>] <message>`

Send one message to the orchestrator, print its response and exit. Each invocation creates a new conversation, so a later call never continues it; multi-turn conversations are available in the Web UI and chat adapters.

The conversation acts on one registered project:

- `--project` names it by id, name or key. One that names no project, or a name several share, is refused with exit code 2 before the message is sent.
- Without it, the project is the registered one the current folder is in. A linked worktree belongs to its repository's project, and the chat uses that project's registered checkout and its workflows, not the worktree's.
- A folder that matches several registered projects is refused with exit code 1; name one with `--project`.
- In a folder of no registered project, the chat has none, and nothing is registered. It can still answer questions, and the reply to `/workflow run` says how to choose a project.
- `/setproject` cannot choose the project here, because each call is a new conversation. It changes nothing and says to use `--project`.

```bash
archon chat "What does the orchestrator do?"

# From a registered project's folder: start one of its workflows
archon chat "/workflow run <name>"

# From anywhere
archon chat --project <id|name|key> "/workflow run <name>"
```

Chat prints text; `--json` is not supported.

It exits 0 when the message was answered and every run it started succeeded, and 1 when handling the message failed, for example when no provider is configured or the assistant's turn ended in an error; the error is still printed as the reply. Otherwise it exits with the code of the run that ended worst. A reply that refuses or asks a question, such as which project a `/workflow run` should use, exits 0; `archon workflow run` reports a start's own status.

### `trigger`

Start workflows from deployment bindings and inspect durable resource admission; `archon trigger --help` lists the subcommands. A running server hosts the same bindings without these commands for [the install's trigger host](/guides/workflow-triggers/#the-installs-trigger-host). See [workflow triggers](/guides/workflow-triggers/) for configuration, capacity, overlap policy and recovery.

`trigger fire --input <name>=<value>` sets one event input from the command line; repeat it per input. It speaks the grammar `workflow run --input` does: the split is on the first `=`, and the value is text, so a number or an object still goes in the `--inputs <file>` JSON. Like `--inputs`, it sets the event inputs the binding maps onto its workflow, not the workflow's declared inputs. The two flags combine, but a name given by both is refused, naming the input; so is a malformed assignment, such as one without `=`. Both are refused before anything is recorded. `archon trigger fire --binding <file> --input key=issue-946 --input source=github` starts the run a file holding `{"key": "issue-946", "source": "github"}` would.
`trigger fire --binding <file>` records the start the binding file describes and drains the host it names. `--config <file>` in place of `--binding` is read as the binding file, the spelling an installed timer was written with, and the fire says so on stderr; a fire that names both means `--config` is a run config layer. `--config <file>` runs the starts this fire creates on that [run config layer](#per-run-config-files), outranking the config the item carries, and records it as the item's, as `workflow run --config` does; `--model <tier|@alias>=<spec>`, repeatable, rebinds a tier or an alias for them. Both are read before anything is recorded, so a bad path or a malformed mapping fails the fire rather than the start it would have recorded later, and both are stored with the start: `trigger inspect` shows them, and `trigger execute`, or a retry of that start, uses them without repeating the flags. A fire with neither behaves as before, taking the config the item carries, else the binding's `launch.configSource`.


`trigger fire` refuses a file with `on.runEnded.checkout` or `on.asksSettled.checkout`: a fire has no ended or asking run to take the checkout from, and the stage must never start on the base branch. The message names `workflow run --adopt`, which starts the stage on a run's checkout by hand; for an asks-settled file it names the run to adopt as the one that holds the checkout, `metadata.asks_checkout.handoff.runId` of the asking run (after a read-only asking stage, the run it was given), and lists the inputs the file maps, which adoption does not carry and must be passed with `--input`. When an answer settles a set and a bound stage does not start, `workflow answer` prints the `--adopt` command with that run filled in, or says to run the asking workflow again when no checkout is left.

When a binding fails launch preparation, `trigger fire` exits nonzero and prints the refusal (with `--json`, in `error`), with the [`trigger retry`](#trigger) command that starts it again once the cause is fixed; a start refused at admission, such as at its start limit, prints that command on stderr beside the receipt, with `--grant` for a start limit. The stored receipt keeps the failed stage as its error, for example `launch_preparation_failed`, and its refusal records what failed as `problem`, with remote addresses and every secret Archon knows masked; `trigger retry`, `workflow restart` and attention show it with the stage. When a run's end or its settled asks caused the refused start, the item is also listed as [`stopped`](/guides/workflow-triggers/#when-nothing-follows-a-run) on that run, with the refusal. When another process is already preparing the fired binding, `trigger fire` waits for it and reports that preparation's outcome with the same exit code; the refusal itself is printed by that process. If the binding is still preparing after a minute, `trigger fire` exits 0 and prints it with `"status": "preparing"` and that process's `ownerId`, and stderr names `trigger recover-preparation` for when that process has stopped. A binding refused for its [pack's forge needs](/reference/workflow-language/#pack-forge-needs) also stores `forgeRefusal`: `{ pack, failures }`, each failure `{ remote, reason, message, unsupported, remedy }`, with the remote named, never its URL; it is null for every other failure. A worktree start without a named `branch` that is already known to fail is refused here too, before it takes a slot: a project with several remotes and no `origin` or `worktree.remote`, or a project with no remote whose base branch is missing or has no commit. With a remote, the base is fetched when the run starts, and the item's landing branch can replace it then, so a base the remote lacks is admitted and fails on its run. For each admitted or queued start, `trigger fire` prints a note on stderr naming the run or request to watch and saying its checkout is still to be prepared. `trigger whoami` prints the Archon user ID of your CLI identity, for a binding's `runAsUserId`, and `triggerHost`: [the install's trigger host](/guides/workflow-triggers/#the-installs-trigger-host) as `{ hostId, adoptedHostIds, fileHostIds, from }`, `from` being `trigger-host.json` or `ARCHON_TRIGGER_HOST`.

`trigger retry --receipt <receipt-id> [--binding <binding-id>]` starts a refused start again once its cause is fixed, from the start the refusal recorded; `--data-file <path|->` takes `{ "receipt": "<id>", "binding": "<id>" }` instead. `POST /api/trigger/retry` is the same operation over HTTP. It retries the receipt's one refused binding, or the one `--binding` names; a receipt that refused several is refused as `binding_required`, listing them, and one that refused none, or a binding that was not refused, as `not_refused`. Any refused start that recorded its start can be retried, whatever its source: a fire, a schedule, a webhook, a label, a run's end or failure, or settled asks, refused at the hand-off, in preparation or at its [start limit](/guides/workflow-triggers/#limit-how-often-a-stage-starts-on-an-item). A start refused before it was recorded records none, so it is refused as `not_retryable`: an event a source rejected while mapping it or whose wake did not resolve (`rejected_by_source`), and a run's end, failure or settled asks whose binding maps an input that names nothing (`inputs_unmapped`), since mapping the same recorded facts again refuses again. Its message names what starts it instead. For `rejected_by_source`, that is fixing what the refusal names, and bringing the event back through the source, which evaluates the binding again: redeliver the GitHub delivery, resend the Standard Webhooks message under its id, or remove and add an observed label again. For `inputs_unmapped`, fix what the refusal names, then start the stage by hand or run the causing workflow again. Its inputs always come from the recorded start and the binding's mapping, never from the command line.

A start no run caused (a fire, a schedule, a webhook or a label) is accepted again exactly as it was recorded: the same binding revision, run-as user, resource, limit and inputs, judged again by admission and preparation. It reads no trigger file, so a fix to the binding since the refusal is not in it: the result says so with `snapshot: true` and the `bindingRevision` it ran, and to run the binding's current definition, fire the binding again. A start a run's end, failure or settled asks caused is rebuilt from the trigger file that registers it, which must be unchanged since the refusal (its revision is the one the refusal recorded); a removed or changed file is refused as `not_retryable`. It starts on the item it was for (for a linked start, the linked item). Such a start refused after its inputs mapped (a checkout that could not be handed on, or a refusal in preparation) keeps the inputs it mapped then, so an answer given on the item since is no part of it. One refused because its linked item held no such link yet (`link_refused`), or by an Archon before this release that recorded no inputs, is mapped again from the recorded cause through the binding's own mapping. One that recorded no checkout hand-off reads the source run's checkout again; for settled asks, a hand-off it now finds is recorded on the asking run's `asks_checkout`, where execution checks it.

The retry is a new receipt whose `retries` names the refused one, which keeps its refusal; the retried refusal leaves the causing run's [stop](/guides/workflow-triggers/#when-nothing-follows-a-run) and attention. Each refused binding is retried once: a second or concurrent retry is a replay, `replay: true`, and starts nothing again. So is a retry of a refused [restart](#workflow-restart) while another restart of its run is open: `receiptId` is that one's. The CLI prepares only the retry's own start, not other work on its host, then reports where it stands: `{ receiptId, retries, bindingId, replay, granted, bindingRevision, snapshot, start }`, with `start` as an answer's `starts` entry; a start it queues is admitted by the host's next drain, and over HTTP the server's trigger host prepares it on its next drain. When the cause remains, the retry is refused again with the current reason, `refused_again`, naming the retry's own receipt, and exits `2`; its `reason` says the recorded refusal and its fix in words, and `refusal` carries it as the binding recorded it (`reason`, with `fileSetting`, `limit`, `checkoutHeld` or `binding` where they apply). Retry that receipt once the cause is fixed; for a start refused at its limit again, the message names that retry with `--grant`. When the retry's own stored binding does not read, it is refused `start_unreadable`, naming its receipt and what to repair; a repaired one is prepared by its host's next drain. When a fault stopped the retry's preparation, it is refused `start_not_prepared` and [waits to be tried again](#a-start-that-was-not-prepared). A retry of a start a run caused that waits, pending or queued, while its trigger file changes or is removed is refused when it is prepared, rather than rebuilt from the changed file or run without one as an ordinary waiting start is. Every refusal exits `2` as `{ ok: false, refusal: { code, message, ... } }`; only the operator side or an admin may retry (`not_permitted`). `workflow attention` offers the command on each refused start that recorded its start (`retryable`), and says why it does not apply to one refused while mapping. A start refused at its start limit is refused there again by a plain retry, so attention offers `--grant` for it instead.

`trigger retry --receipt <receipt-id> --binding <binding-id> --grant` (`"grant": true` over HTTP, MCP and chat) is an admin's grant of one more start past the [start limit](/guides/workflow-triggers/#limit-how-often-a-stage-starts-on-an-item) that refused the start. It is accepted only for a refusal at a start limit that still stops its item: no step it did not see has started there, and nothing on the item holds it (a live or queued run of its workflow, an open ask or wait, an item it depends on that is open or has a live step) and no end holds. Anything else is refused as `not_grantable`, with why, and nothing is written. The retry and the grant are written together, the grant naming who granted it, and a refusal is granted once: a second grant of a refusal already retried is `not_grantable`. Admission lets the retry past the used limit only while the refusal it retries still stops the item, and the item's `startLimits` then count it as granted and used. A grant whose retry was refused before admission used it stays with the refusal: a grant of that retry's refusal moves it there. A plain retry never carries a grant. The result says `granted: true`.

`trigger retry --ref stopped:<run-id>` finishes a hand-off that trigger files that did not read left incomplete: the files a completed run's [stop](/guides/workflow-triggers/#when-nothing-follows-a-run) lists in `handOffIncomplete` because they did not read when it completed or when its asks settled, by the ref attention lists the stop under; `--data-file` takes `{ "ref": "<ref>" }`. Once a listed file reads, it evaluates the run's end, or for an asks-settled file the asks the run left once they settled, against that file as it reads now, exactly as the hand-off would have, writes the receipts the hand-off would have written, keyed by the run, and starts what they bind through the same preparation and admission. Only the listed files are read. A binding added to a listed file since the run ended starts too. The result is `{ ref, runId, files }`: each listed file with its `status`, `handed_on` with the `starts` it made (each binding's status, and the reason of one it refused, which is then an ordinary refused start that `--receipt` retries), `replay` when it was already handed on, by a concurrent retry or the settlement of the run's asks, `still_unread` with its current `reason` and `fix`, or `waits_for_asks` while the asks it binds are open (their settlement hands the set on to it and takes it off the stop). Each file it hands on leaves `handOffIncomplete`, so it runs once per run and file. It is refused as `not_handed_on`, listing the files, when none could be handed on, and nothing starts; as `not_incomplete` when the stop lists no file; as `unknown_ref` for a ref that names no stopped run; and as `end_unreadable` when the run's recorded workflow, which the run's end is read through, can no longer be read.

`trigger withdraw --request <id> [--binding <binding-id>] [--as <name>]` withdraws a start that has not run. The id is a queued start's request, or the receipt that `workflow run` prints and `workflow status` lists for a held start. A start nobody has prepared yet, as one a hold keeps, is dropped and does not run once the hold goes. A queued one leaves its queue, so it no longer holds the starts queued behind it, and the workflow source its launch captured is removed. A refused start on no item is dropped by its receipt: it leaves `workflow attention`, nothing starts, no trigger file changes, and `trigger inspect <receipt-id>` still shows its `refusal`, with `withdrawn: true`. A retry of it is then refused as `not_refused`; start the work anew if it is wanted after all. A refused start that stops an item is not withdrawn: it is refused as `stops_item`, naming the retry and [`item end`](#item-end). `--as` says who withdraws. An unprepared or refused start records it, and `trigger inspect` shows it as the binding's `withdrawal` (`at`, `via`, `by`, `byProof`, `fromRun`); one withdrawn from its queue records nobody. `--binding` names one start of a receipt that has several to withdraw (`binding_required` lists them); `--data-file` takes `{ "request": "<id>", "binding": "<binding-id>" }`. An id that names no receipt and no request is refused as `unknown_start`, a start a process is preparing as `preparing`, and one past withdrawal, such as a refused start that was retried or that no longer stops its item, as `not_queued`, saying where it stands. For a queued start it prints whether the source was released; a request whose stored launch does not read is withdrawn all the same and reported as `unreadable_launch`, and a source it could not remove is reported as `left` with why, and the command exits 1. `trigger recover-preparation --receipt <receipt-id> --binding <binding-id> --owner <owner-id> --yes` puts a binding stuck in preparation back to pending, so its host's next drain (`trigger drain --host <host-id>`) prepares it. Run it only after confirming that the owner `trigger inspect` records has stopped: `--yes` is that confirmation, a call without it is a [usage error](#operator-operation-input), and nothing is reset unless the binding is still preparing under `--owner` (`owner_changed` otherwise). Both are operator operations, admin only: `POST /api/trigger/withdraw` and `POST /api/trigger/recover-preparation` are the same operations over HTTP, and chat offers them as tools.

`trigger add <file>` places one trigger file in `ARCHON_HOME/triggers/` under its own name, replacing a file of that name, and prints `{"added": <path>}`. It copies the file under a `.tmp` name, which the engine does not read, and renames it into place, so a run that completes meanwhile never reads part of it. It refuses a name that does not end in `.json`, because the engine would never read it, and does not check the file's contents; run `trigger check` after it. In a file a pack wrote it also records that you registered it, so [`pack bindings --apply`](#apply-a-packs-bindings) leaves it off if you remove it later.

`trigger remove <binding-id>` turns a registered binding off: it deletes the one file in `ARCHON_HOME/triggers/` whose `binding.bindingId` is exactly `<binding-id>`, whatever the file is named, and prints `{"removed": <path>}`. `trigger check` lists each file's `bindingId`; for a file `pack bindings` wrote, it is also the file name without `.json`. The id is read from the file's JSON without checking the rest, so a file that no longer validates can still be removed, and a file beside it that cannot be opened or is not JSON names no id and does not stop the removal. It refuses, removing nothing, when no file or more than one file has that id. The removal is one delete, so a run that completes meanwhile reads the whole file or does not find it; a file listed but gone by the time a run reads it counts as never listed. It cancels nothing that was admitted: an admitted start runs as before. A pending or queued start that a run's end, a run's failure or settled asks caused, on a host this install drains, is refused on its item at the next drain that prepares it; before the delete, every host the trigger files name is added to `fileHostIds` in [`trigger-host.json`](/guides/workflow-triggers/#the-installs-trigger-host), so the removed file's host stays one this install drains ([waiting starts](/guides/workflow-triggers/#check-bindings-after-an-update)). Every other start, from `trigger fire`, a schedule, a webhook or a label, or of another host, keeps the binding its receipt recorded. To bring a pack's whole set in step after a pack update, use [`pack bindings --apply`](#pack-bindings), which leaves a binding you removed off.

A trigger file may carry top-level keys this binary does not read, such as one a newer release writes; every reader ignores them, so a newer file never refuses runs on an older-or-equal binary. Keys inside `binding`, `schedule` and `on` are still checked strictly, because they change what a start does. `trigger check` lists each such file and its keys under `unknownKeys` (`[{ file, keys }]`, absent when there are none) and prints a warning per file on stderr, so a misspelled `schedule` or `on`, which leaves the binding without it, stays visible; the warning does not change the exit code. Binaries before the one that added `pack` refuse a file that has it, and every item run on the install with it, until they are upgraded.

`trigger check` lists every binding with `on` that is active: each file in `ARCHON_HOME/triggers/` with `on.runEnded`, under `runEnded`, `on.runFailed`, under `runFailed`, or `on.asksSettled`, under `asksSettled`. For each it prints the file, source, binding, host, the trigger it starts on, the workflow it starts, and its `problems`, from checking it against the workflows of the project it launches in. Those are the definitions a start of the binding reads without an item: the binding's base, else the project's default branch, as fetched now, with the launch checkout's uncommitted changes on top (`launch.discoveryCwd`, an in-place binding and a folder project read their directory as it is). A start with `launch.discoveryCwd` still takes its pack settings from the base unless it runs in place, so a base that cannot be read, or a settings file changed both locally and on the base, is a problem of that binding too. The base is fetched as the binding's run-as user, as a start fetches it: with per-user GitHub on, with that user's GitHub connection, or with no GitHub credential when they have none, never with the login of whoever runs the check. The output's `definitions` says so. A binding with a problem refuses only its own starts; no run is checked against it before it starts. For a run-ended binding, the ended workflow exists and declares that outcome and every input the binding reads from it; for a run-failed binding, the failed workflow exists and declares every input the binding reads from it, and a binding that starts that same workflow is reported as a loop; for an asks-settled binding, the asking workflow exists and declares `returns.asks` and every input the binding reads from it, and, when it declares `returns.options`, the binding's `option` is one of them or `other`. The started workflow exists and accepts the binding's inputs as a start validates them: every input in `launch.inputs` or mapped by the binding is declared, and every required input is supplied by one of them; with `launch.discoveryCwd`, it must resolve from that directory's `.archon/workflows`, as a start requires. For a run-ended binding with `checkout: "ended-run"`, or an asks-settled binding with `checkout: "asking-run"`, neither workflow may pin `worktree.enabled: false`. An entry with problems also has `fix`, the command that removes the binding: `trigger remove <binding-id>`, with the `pack bindings --apply` that brings its pack's set in step when a pack wrote it. When the base's remote could not be read, or the GitHub credential to read it could not be resolved, the binding is not what is broken: `fix` then says how to restore the read, such as the run-as user connecting GitHub, and never removes the binding or its timer. It also reports what no start is refused for: a `launch.cwd` that does not exist (the binding never starts), a run-ended binding without `linked` that starts the workflow whose end fires it (a loop), and two files that bind the same outcome, or the same settlement, to the same stage in one project with the same `linked` `kind` and `holder`, whatever `items` they name (the stage starts once per file). An asks-settled binding that starts the workflow whose asks settled is not reported: running the same work again with the answers is what the form is for, and it stops when a run leaves no asks. Under `bindings` it lists every other binding: each file in `ARCHON_HOME/triggers/` without `on`, such as one [`item order`](#item-order) starts, and the config file of each `trigger fire` timer `trigger schedule install` installed for this `ARCHON_HOME`, wherever that file is, read back from the job definitions the scheduler holds. Each entry has the file, source, binding, host, workflow, `cwd`, `schedule`, `timer` (the installed job's definition file, or null) and `problems`, checked against the same definitions: the started workflow exists and accepts the binding's inputs, a timer must supply every required input in `launch.inputs`, and a fire-only file may leave one to `trigger fire --inputs`. A timer whose config file is gone or invalid is listed with that problem and the scheduler command that removes the job by hand. An entry with problems also has `fix`: for a file in `ARCHON_HOME/triggers/`, the same one an entry with `on` has; for a readable timer config elsewhere, fixing that file or removing its timer by hand, never `trigger remove`; and for a remote that could not be read, how to restore the read. `events` holds what [`event list`](#event) shows: the event sources, each project's event bindings, the watchers and every fault. The check fails when an event file does not load, naming the file, the field and the fix; when a running watcher runs another set of files than the one configured, naming the watcher and each file that differs, after giving it up to two passes to catch up; when a running waker is of an older Archon that does not read these files; and when the install still names the old sources file (`ARCHON_WEBHOOK_SOURCES`, or a wake job's `--sources`), with `archon event move` as the fix. When a source observes, `events.wakeJob` says whether this install's [wake job](#wake-timers) reads it: `watcher` has `installed` and `registered`, or `supported: false` on a host with no scheduler Archon manages. `unwatched` is true when no registered wake job reads the sources or the executable the registered job runs no longer exists, and `fix` then names the command that installs one, or, for a job that is installed but not registered or whose executable is gone, the `remove` and then `install` commands that replace it, the `install` command carrying the installed `--interval`. When a registered job's watch has recorded a pass, `watcher.lastPass` holds it, and a failed last pass, a `lastFailure` of the running watch, or a `lastExit` of an earlier watcher adds `problem`, naming when it ran and what it failed on, such as a binding whose run-as user this install does not know. A last-pass record that exists but does not read or validate adds `problem` too, naming the file and why, rather than reading as no pass recorded. `events.wakeJob` is a report, not a problem: `archon serve` observes too, so it does not change the exit code. Under `stops` it lists, as `{ project, workflow, outcome, unless }`, each outcome of a workflow a listed binding names, ended or asking in an `on` file or started by any binding, including a fire-only file or an installed timer, after which a run on an item would [stop the item](/guides/workflow-triggers/#when-nothing-follows-a-run): it is not in the workflow's `returns.ends`, no run-ended file in that project without problems binds it to a step on the item itself (a `linked` file starts on other items, and one that starts a workflow declaring `observes: true` starts no step), and the workflow does not declare `observes: true`. Each entry has `unless`: `asks` or `waits` when the workflow declares `returns.asks` or `returns.waits`, so it stops the item only when a run leaves none, and empty otherwise; `stopsExplained` says so. `stops` is a report, not a problem. The output's `directory` is `ARCHON_HOME/triggers`; `directoryExists` is false when that directory does not exist (one that exists but cannot be read fails the check with its error), and `counts` gives the number of `on` bindings of each kind, as `{ runEnded, runFailed, asksSettled }`; fire-only files and timers are not counted. When no `on` binding is registered, stderr says so in one line, which tells a missing directory from an empty one: nothing then starts a stage when a run on an item ends, fails or has its asks settled. The command starts, registers and changes nothing, and never creates the directory; the one thing it can write is a run-as user's GitHub token, refreshed and saved when it is about to expire. Each file with `on` that does not read (not JSON, an invalid `on`, or one of two files with `on` that share a `sourceInstanceId`; a file that is not JSON may be of any form) is listed under `unread` as `{ file, reason, fix }`, where `fix` is the command that fixes it: `trigger remove <binding-id>` when the file names its id, with the `pack bindings --apply` that brings its pack's set in step when a pack wrote it, else fixing or deleting the file. Such a file starts nothing and fails no run; [`workflow attention`](#workflow-attention) lists them as one `unread_trigger_files` item. It exits nonzero when any binding has a problem, a file does not read, or the event files or their watchers fail as above. A missing directory or no `on` binding exits 0, because an install may have none on purpose; with `--require-bindings`, either case exits nonzero, for an install that relies on bindings to move its items, and that line is then the failure. A failing check prints one line on stderr that names every reason it fails, such as a binding with a problem and no `on` binding, and stdout holds only the report, `--json` or not. See [check bindings after an update](/guides/workflow-triggers/#check-bindings-after-an-update), [start a stage when a run on an item ends](/guides/workflow-triggers/#start-a-stage-when-a-run-on-an-item-ends) and [start a stage again when its asks are answered](/guides/workflow-triggers/#start-a-stage-again-when-its-asks-are-answered).

A CLI process that ends a run starts the starts its own completion wrote, each on the host its binding names, so a hand `workflow run` needs no trigger host for the next stage to start. Then it drains every host this install serves: [its trigger host](/guides/workflow-triggers/#the-installs-trigger-host), on which a hand `workflow run` or `workflow restart` records its start, the IDs it adopted, and every host its trigger files in `ARCHON_HOME/triggers` or the event bindings of its sources with `observe` have named (`fileHostIds`). A `trigger execute --host <hostId>` process also drains `<hostId>`, since a drain of that host handed it its run. So a start queued behind any run that ends on this install, hand-started or not, is admitted when it ends. A host named only by work in the database is another machine's and is left to its own drain; `workflow attention` lists each start queued there as `undrained_start`. Each [`workflow wake`](#workflow-wake) pass drains the same hosts. A drain of a host that fails leaves its starts waiting for the next drain; while any wait, `archon workflow attention` lists the host as `drain_failed` in every project's list, with the failure, which names the action when something must be acted on first, and `archon trigger drain --host <host>` to drain it again, until a drain of it does not fail. A host with a queued start whose launch does not read is listed once, as that start's `unreadable_start`, which carries the failure and names `archon trigger withdraw --request <id>` and then the drain. `archon trigger drain --host <host>` writes `{"hostId","drained","holds","startedRuns","refusedStarts"}`. `startedRuns` lists each run it handed to its own detached process, as `{runId, hostId}`: started, not finished, and empty when it started none. A drain that fails can still have started some. On a failing host it exits 1, with `drained` false and `error`, the cause it recorded. A start the drain refused, such as one whose workflow is no longer in its project, is in `refusedStarts`, as in [`hold withdraw`](#hold), and stderr names it with its reason and the command that starts it again. A refused start alone leaves `drained` true, since draining the host again does nothing for it, but the command still exits 1: that start did not run, and no later drain names it.

`trigger list` prints each receipt with `itemKey`, the item the start named or null, and `awaitingExecution`: its starts that are admitted but whose run no executor has claimed, as `{requestId, hostId, state, executor}`, read as on [`workflow runs --item`](#workflow-runs). A start reads `unowned` only when nothing can be running it: its hand-off recorded that it started nothing, or the process it was handed to is gone from this host; run it once with `trigger execute <requestId> --host <hostId>`. A start whose admitting process died before recording its hand-off reads `unknown`, as does one whose executor is still booting; check it with `trigger inspect <requestId>` before running it. Each receipt also carries `holds`: the [holds](#hold) that keep its waiting starts (a binding not yet prepared, or a queued request), each once, empty when none does. `trigger fire` adds the same `holds` to the receipt it prints, and says on stderr that the start waits until no hold keeps it. Each receipt also carries `runLimit`: the [run limit](/reference/configuration/#run-limit) (`{ limit, live }`) while one of the receipt's queued requests waits only for it (the next drain of its host would admit it on its resource), else null. `refusedBindings` lists each binding whose preparation was refused or failed and whose start was not withdrawn since, as `{bindingId, status, error, forgeRefusal, refusal, retry, retriedBy}`, where `refusal` is the typed refusal its row recorded (`reason`, with `limit` or `fileSetting` where they apply), or null when none reads, `retry` is the [`trigger retry`](#trigger) command that starts a `rejected` one again when it recorded its start and no retry has taken it on yet (with `--grant` for one refused at its start limit, which a plain retry is refused at again), or null, and `retriedBy` is the receipt that retried it, or null. A retried refusal is offered through that receipt, as attention lists it: when the retry was refused too, its own entry carries the `retry`; a start refused at its binding's [start limit](/guides/workflow-triggers/#limit-how-often-a-stage-starts-on-an-item) is `rejected` with an `error` naming the limit, the item and the starts used.

Each entry in the `bindings` of a receipt that `trigger fire` or `trigger inspect <receipt-id>` prints carries `requestId`: the id of the start request the binding has now, whatever that request's status, or `null` while it has none, as before it is prepared or after a drain sent its queued start back to be prepared again. The `error` of a `pending` binding is the fault that stopped its last preparation; it is gone once a later one gets past it.

Each receipt in `trigger list` and `trigger inspect <receipt-id>` also carries `damagedBindings`: each binding of the receipt whose stored row does not read, as `{bindingId, error}`, where `error` names the receipt, the binding and the row to repair or remove. Such a binding is never prepared or run, and is left out of `bindings`; its readable siblings read, prepare and run as if it were not there. It is empty when every binding reads. A `trigger fire` whose receipt has one drains the readable bindings' hosts first and then fails naming it, and `trigger retry --binding <id>` on it says it does not read. A queued request whose binding stops reading is not admitted: the next drain of its host takes it out of the queue (its request's own `status` reads `withdrawn`, as for every start sent back to preparation), puts the binding back to waiting for preparation, and fails naming it, as does every drain until it is repaired or removed; a repaired one is then prepared again. A `workflow run` that follows such a start, queued or not yet prepared, exits 1 with the error, `workflow wake` reports it on the line of the source that delivered it, and a redelivered event whose refused binding does not read fails instead of retrying it.

`trigger inspect <request-id>` names the start's receipt and binding as `receiptId` and `bindingId` (`null` for a start no receipt made), and `start` says where that start stands now: a `status` of `pending` (`preparing` when a process prepares it now, `problem` the fault that stopped its last preparation, or null), `queued` (with `requestId`), `admitted` (with `runId`), `withdrawn`, `skipped`, `refused` (with the reason in `refused`), `unmatched` or `unreadable`. The request's own `status` is `withdrawn` both when the start was withdrawn and when a drain sent it back to be prepared again under a new request; `sentBack` tells them apart, and is `null` when the start's binding does not read, which leaves it unknown. `run` names only the start's own run (when `start.status` is `admitted`, with `retryPendingArgv` while a directly admitted request's run is still `pending`), and is `null` while the start has no run of its own.

`trigger inspect <request-id>` carries `usageLimit` for a queued request: the provider [usage limit](/reference/configuration/#workflow-attention-and-continuation-settings) that holds the start now, as `{provider, resetAt, runId}`, where `runId` is the paused run that waits for it. It is read from the decision the next drain of the request's host makes, so it is null when something else holds the start first, such as a full resource or the [install hold](#hold), and null once `resetAt` has passed; the next drain then decides the start again in its queue order, and it stays queued if something else holds it. `blocker` is what admission recorded when the request was queued; when that blocker is another start's run (`blocker.kind` is `"run"`), `blockerRunStatus` holds its status and `blockingRun` carries its id, status, `inspectCommand`, and `recovery` advice separately from `run` (and is `null` otherwise).

Run from inside a workflow node, `trigger fire` records the calling run and node as the receipt's `sourceActor` (`{source: "archon-run", id: <run id>, display: <node path>}`); outside a run it records none. A set `WORKFLOW_ID` makes `fire` act as a call from that node: it then requires a matching `ARCHON_NODE_EXECUTION`, and refuses a run the opened store does not know before a receipt is written, so a shell left with a stale `WORKFLOW_ID` fails instead of firing. `trigger inspect <request-id>` and `workflow get <run-id> --json` always carry the requesting run, as `requestedBy` and `requested_by` (`{runId, nodePath}`, or `null` when no run asked for the start), and the plain `workflow get` view prints a `Requested by` line when there is one. The started run still acts as its binding's `runAsUserId`; the requesting run is provenance only.

#### Trigger schedules

`trigger schedule` registers a timer binding with the operating system's own scheduler, so the binding fires with no Archon process running:

```bash
archon trigger schedule install --config <timer-binding.json>
archon trigger schedule status --config <timer-binding.json>
archon trigger schedule remove --config <timer-binding.json>
```

`--config` names the binding file here, as it always has: an installed job is written with that spelling, and a reinstall compares the job definition before replacing one. `--binding` names the same file. On `trigger fire` alone, `--config` is a run config layer instead, and `--binding` is the binding file.

The job runs `archon trigger fire --config <absolute file>` every `schedule.intervalSeconds`, and once when the scheduler loads it if `schedule.runAtLoad` is true: at install and at each login. It runs as the installing user, from the binding's `launch.cwd`, with exactly two variables set: `ARCHON_HOME`, and the `PATH` of the shell that ran `install`. No other variables and no credentials are copied. The job runs `archon` by the link that outlives an upgrade, when there is one: of the directories above the binary, the outermost whose `bin/archon` resolves to the running binary itself. On Homebrew that is `<prefix>/bin/archon`, which `brew upgrade` repoints, not the versioned file the upgrade deletes. The choice does not depend on how `archon` was started, its `PATH`, or the directory it ran in. Without such a link, as for the quick installer, the job records the binary's resolved path. A source install records `bun` the same way. A job an earlier version installed names the versioned file; `status` reports it once an upgrade deletes that file, and the `remove` and `install` commands replace it, once. The job's name is `com.archon.trigger.<id>`, where the id is derived from the real path of `ARCHON_HOME`, the source instance and the binding. So `install`, `status` and `remove` under any spelling of the same home (a trailing slash, a symlink) name the same job; a home that does not exist yet is named by the real path of its nearest existing parent, so the id does not change when `install` creates it. The job records `ARCHON_HOME` resolved to an absolute path: `~` expanded, a relative path resolved against the installing shell's directory, and a trailing slash, `//` and `..` removed. A symlink stays as given. The [wake job](#wake-timers), the [merged cleanup job](#isolation-cleanup-schedule) and the [backup schedule](#home-backup-schedule) are named the same way.

A version before this one keyed the id on `ARCHON_HOME` as written, so a job it installed under a spelling that is not the home's real path has an id this version never computes, under any spelling. Remove such a job with the earlier version, under the spelling it was installed with, before upgrading. After upgrading, remove it through the scheduler and install it again: on macOS `launchctl bootout gui/$(id -u)/<label>`, then delete its plist; on Linux `systemctl --user disable --now <label>.timer`, then delete its `.timer` and `.service` and run `systemctl --user daemon-reload`; on Windows `schtasks.exe /Delete /TN \Archon\<label> /F`, then delete its `.xml` and `.cmd`. The labels start with `com.archon.trigger.`, followed by `workflow-wake-` for the wake job and `isolation-cleanup-` for the cleanup job, and `trigger check` lists such a trigger timer with its file under `timer`.

| Platform | Scheduler | Files `install` writes |
| --- | --- | --- |
| macOS | launchd, in the user's GUI domain | `~/Library/LaunchAgents/<label>.plist` |
| Linux | a systemd user timer | `<label>.timer` and `<label>.service` in `$XDG_CONFIG_HOME/systemd/user` (default `~/.config/systemd/user`) |
| Windows | Task Scheduler, task `\Archon\<label>` | `<label>.xml` (the task definition) and `<label>.cmd` (the wrapper that sets `ARCHON_HOME` and `PATH`, and the wake job's launch key) in `ARCHON_HOME\schedules` |

On every platform the job's standard output and error are appended to `ARCHON_HOME/schedules/<label>.log`. The log is never rotated, and `remove` keeps it.

- `install` is idempotent. An identical job that is loaded is left alone, and one the scheduler has not loaded is loaded. A different job under the same name, for example after `PATH` changed or an upgrade changed the rendered job, is refused with the `remove` and `install` commands to run, in that order, with the `--config` path quoted as one shell word. A macOS timer installed before the log existed is refused this way once. Under an `ARCHON_HOME` that resolves to another path to the same home, such as a symlink rather than its target, `install` names the same job but records a different `ARCHON_HOME`, so it is refused this way too, and the refusal names the `ARCHON_HOME` the job was installed with: the binding never gets a second timer. To move the job to the new path, run the `remove` and `install` commands the refusal prints, once, from that shell. Earlier releases recorded `ARCHON_HOME` as spelled, so a job one installed under a relative, trailing-slash, `//` or `..` spelling is refused this way once on the next `install`, even under the same spelling; `remove` then `install` moves it over, and a job installed with a relative `ARCHON_HOME` then opens the home it was installed from rather than one relative to its working directory. The wake and merged cleanup jobs refuse the same way.
- `remove` unloads the job and deletes only the files `install` wrote. In a timer file a pack wrote it also records that you turned the timer off, so [`pack bindings --apply`](#apply-a-packs-bindings) leaves it off. It succeeds for a job the scheduler has not loaded, and prints `{"bindingId", "schedule": "remove", "removed"}`, where `removed` is false when no job was installed.
- `status` prints `{"bindingId", "schedule": "status", "installed": false}`, or for an installed job `"installed": true` with `path` (the plist, the `.timer` unit or the task XML), `registered` (the scheduler has the job loaded), `log`, `lastRunAt` (the log's last write time, or null before the job has written to it), `intervalSeconds` (the interval the job's definition file holds, or null when the file is not one Archon wrote), `executable` (the executable the job runs, or null when its recorded command cannot be read) and `executableMissing` (true when that executable no longer exists, so the scheduler cannot start the job). A run the scheduler cannot start for any other reason writes nothing to the log either, so `lastRunAt` does not move. Read that failure from the scheduler's own record: `launchctl print gui/$(id -u)/<label>` on macOS, `systemctl --user status <label>.service` on Linux, and on Windows the task's history in Task Scheduler, which shows that `conhost.exe` started but not whether `archon` did.

`remove` and `status` need no `schedule` in the file, so a timer installed before the file lost it can still be managed.

Platform rules:

- **macOS**: the user must be logged in to a GUI session.
- **Linux**: the timer needs a reachable systemd user manager. It runs while the user has a session; `loginctl enable-linger` keeps it running without one. The service is a `Type=oneshot` unit with `KillMode=process`, so the run `trigger fire` hands to a background process survives `fire`'s exit.
- **Windows**: the task runs as the logged-on user and only while that user is logged on, so it keeps access to the Credential Manager. The task's action is `conhost.exe --headless` running the installing `archon`, which starts the wrapper on a separate desktop (`WinSta0\ArchonSchedules`), so neither the tick nor any process its run starts should show a window, and a prompt a run waits on is never seen. The windowless result is not yet confirmed on a real Windows desktop. When the launcher cannot start the wrapper, it appends a line naming the failed Windows call to the log. The task's last result in Task Scheduler is conhost's, which does not carry the launcher's or the job's exit code, so read failures from the log. A timer installed before this behaviour differs from the one `install` renders now, so `install` refuses it until it is removed. The interval must be a whole number of minutes from 1 minute to 31 days, a path or `PATH` entry, including the path of the `archon` that installs the task, must not contain a double quote, and neither `ARCHON_HOME` nor that `archon` path may contain `%`. A tick that comes while the previous tick's `trigger fire` is still going is skipped; the workflow that `fire` started is not part of the task, so a start from a later tick follows the binding's overlap policy.

On any other host, or on Linux without a reachable `systemctl --user`, `install` refuses and prints the command to schedule by hand, with its interval; see [drive the same commands from another scheduler](/guides/workflow-triggers/#drive-the-same-commands-from-another-scheduler).

To undo an install by hand: `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/<label>.plist`; `systemctl --user disable --now <label>.timer`, then delete the two unit files; or `schtasks /Delete /TN \Archon\<label> /F`, then delete the two files.

#### Items

An item is the durable thing runs are about: a key within a project, such as an issue reference. The engine gives the key no meaning and never parses it; it is 1 to 200 characters. The one reader that does is the [item tracker](/guides/workflow-triggers/#show-progress-on-the-items-tracker), and only by the key rules the deployment configures. `trigger fire --item <key>` and `workflow run --item <key>` name the item of the run they start, and that run's `item_id` points at it. The item is created the first time a start or run names it, before a queued start is admitted; naming the same key again in the same project is the same item, and the same key in another project is a different one.

A `trigger fire` from inside a run that names no item inherits that run's item, so follow-up starts stay on it; from inside a `workflow:` sub-run it inherits the item of the top-level run. Inheritance stays inside the item's project. When the binding starts its run in another project, the fire is refused before anything is recorded or started, with a message that names both projects: pass `--item <key>` to name the item in that project, or `--no-item` to start it on none. A named item is always accepted, and names the item with that key in the started run's own project. `--no-item` starts the run on no item, from inside a run or outside one; it cannot be combined with `--item`. `--priority` gives the start's item [priority](#item) in the same write that records the fire, once, so the start queues ahead of ordinary ones. It registers the start's checkout first when it is not yet a project, as preparation would. Nothing applies it again later: an `item priority-withdraw` made after the fire holds, and a replay of a recorded delivery gives nothing. A new fire with no item is refused with `--priority` before anything is recorded. A [script](/guides/script-nodes/#the-script-api) passes the same choice as `trigger.fire`'s `item` option.

A binding can also [map its item from its event](/guides/workflow-triggers/#put-a-start-on-the-item-its-event-names): a field of the fire's `--inputs` or `--input`, or of a webhook event, with an optional fixed prefix. A fire's item is chosen in this order: `--item`, then the binding's mapping, then the calling run's item. A binding that maps its item never inherits one, and a fire whose inputs lack the mapped field is refused before anything is recorded, naming the binding and the field.

A continuation started with `--adopt <run-id>` or `--supersedes <run-id>` and no `--item` belongs to the item of the run it continues, so a fix round or a rerun stays in the item's history. `--item <key>` names another item instead, and a continuation of a run with no item has none. `--supersedes` can name a run of another project by its full id; that run's item cannot be inherited, so the continuation is refused before it starts unless it passes `--item`. The same holds when the continuation has no registered project. A continuation of a run with no item starts in every case. [`workflow restart`](#workflow-restart) takes no `--item`: the new run is on the item of the run it restarts.

An item records its [run config](#per-run-config-files): the config a fresh start on it runs on when the start names none. It is a fact about the item, like its landing branch, and nothing changes it by itself. A start that names a config records it on the item: `workflow run --item <key>` (or inheriting the item through `--supersedes`) with `--config` or `--config-from-run`, `runStart` (the console, `POST /api/run/start`, chat) on an item with `config` or `configFromRun`, and `trigger fire --config` for the starts it creates. A binding start (`trigger fire`, a run-ended or an asks-settled binding) on an item that records none applies the binding's `launch.configSource` and records it, so editing that file later changes no item already in flight. [`workflow config`](#workflow-config) sets it for one item, or for every open item of a project, without starting anything. A start that names no config runs on the item's, and a run keeps the config it started with: a running, paused or resumed run never changes config, and a start already queued keeps the launch it was sealed with. A [restart](#workflow-restart) runs on the config of the run it restarts and leaves the item's as it is. With no record, a start runs on the binding's `configSource` or else the install's config. That item is the one in the project the run starts in, so `workflow run --project <name> --item <key>` reads the item in the selected project, the one the run is written onto. An `--adopt` start inherits the adopted run's AI configuration instead, and records nothing. A run started on the item's config records where it came from: its `metadata.run_config.source.label` reads `item <key> (<label>)`. A `--config` file with no keys returns the item to the install's config. When the item's record cannot be read, a start that names no config is refused: a binding start is rejected as `run_configuration_failed`, and `workflow run` exits with an error naming the item; set the config again with `workflow config`. A binding start in a project not registered yet records nothing until the project is; its next start records the binding's config. A start on no item records nothing. Items started before this record existed carry, from the upgrade, the config their latest run was started with.

A run started with no item, and no run to inherit one from, has none. One item is worked by at most one run of a workflow at a time: a start of a workflow on an item waits, or is skipped or refused, while another run of that workflow on the item is not terminal. See [one run of a workflow per item](/guides/workflow-triggers/#one-run-of-a-workflow-per-item). `archon workflow runs --item <key>` reads an item: its runs, open questions, and answers with rulings. Each run carries its `cause`: the run whose end started it, the run whose asks settling started it, the run and node that fired it, the trigger source that started it, or `null` for a start by hand, and `hasResult`: whether it completed with a readable `returns:` value, which `archon workflow get <id> --json` shows at `terminal_record.returns.value` and [`workflow result`](#workflow-result) reads and a later run on the item reads through a [`result_of` input](/reference/workflow-language/#reading-an-earlier-runs-result), and `resultCommit`: the commit that result holds at, which an [`at: checkout`](/reference/workflow-language/#the-result-that-holds-at-this-runs-commit) input matches, or `null`, and `changeSize`: `{ base, commit, files, added, removed }`, the change's own diff from `base` to `commit`, the clean commit a completed or failed run ended on, with renames detected. `base` is the merge base of `commit` with the run's landing branch (`$BASE_BRANCH`), read at its remote-tracking ref when the project has a remote and at the local branch otherwise, as a worktree is cut from it. The size is what a pull request to that branch shows: a merge of the landing branch into the change adds nothing, a branch merged into the change counts as part of it, and a run cut with `--from` counts everything the change carries over the landing branch. The ref is read as last fetched, and the measure fetches nothing: every fetch Archon makes updates it, as does `git fetch <remote> <branch>` in a clone that fetches that branch, but landing commits merged from a fetch that left it behind (a fetch by URL) count as the change's own. It is measured once when the run ends, whether or not the workflow declares `returns:`, and kept on the run's row; sizes recorded by older Archon versions measured from the commit the work was cut from and stay as recorded. `changeSize` is `null`, never zero, when the checkout ended dirty or on no commit, when the run resolved no landing branch, when several remotes and no `worktree.remote` leave the remote ambiguous, when the landing branch's ref is missing, when it shares no commit with the change, and on runs that ended before sizes were recorded. The run logs the reason as `workflow.change_size_unavailable`. The text output prints it on a `change:` line. With `--json`, a run a [`checkout: pr-head`](/guides/workflow-triggers/#start-on-a-pull-requests-head) binding started carries `prHead`: `{ pr, commit, ref }`, the pull request and the head commit it checked out as the forge reported them when the start was prepared, unchanged when the head moves later; it is `null` for any other start. A run whose end a trigger file that did not read may have bound carries `handOffIncomplete`: each such file with its `file`, `reason` and `fix`. A run whose end caused a start its [stop](/guides/workflow-triggers/#when-nothing-follows-a-run) records as refused carries `stopRecord`: `limit` for a start refused at its start limit and `refused` for each start refused before launch, each in the same shape as on the `stopped` attention item. Both are the run's record: they stay on the run while an open ask or wait holds its stop back and after a later step moves the item on, such as a stage started by hand. An accepted `archon trigger retry` of a refusal, `--grant` included, takes it off the record. Whether a refusal still stops the item is the `stopped` question attention lists, with its retry or grant. The text prints them under the run, under `Its next stage was refused:` (or `Its next stage may not have started:` when only a trigger file did not read): a limit with `archon trigger inspect <receipt-id>` and its `archon trigger retry --receipt <receipt-id> --binding <binding-id> --grant` line (for an older stop that names no receipt, the asks-settled grant or a start by hand), and each start refused before launch with its fix and the retry or route its refusal recorded, as `workflow get` does. `GET /api/items?project=<project>&key=<key>` is the same read over HTTP. `workflow wait` also accepts `--item <key>`, and `cancel` and `abandon` accept `--project <project> --item <key>`; none of them chooses between an item's runs: `wait` reports every run that settled, and `cancel` and `abandon` refuse when more than one run applies unless `--all` is passed.

`archon workflow items` reads every item of the project that had a run in a window, a page at a time ([`workflow items`](#workflow-items)).

The merge of an item's change is the one fact about it that comes from outside the engine. The caller that saw the forge report it records it once with [`item merge-record`](#item-merge-record), and every read of the item carries it as `merged`. A merge a run on the item makes through `archon forge pr.merge` is recorded by itself, with its landing branch, when the forge plugin reports the merge time.

A ruling is a decision recorded on the item without a question having been asked ([`ruling record`](#ruling)). It is a fact about the item, like an answer, and needs no run: recording one on a key nothing has named writes the item. Withdrawing a ruling keeps the record and marks it withdrawn. A workflow reads its item's answers and rulings through `archon:script` [`item()`](/reference/workflow-language/#reading-the-item-a-run-belongs-to); the engine passes them to no node on its own.

The branch an item's change lands on is a fact of the item too, recorded with [`landing record`](#landing). Every fresh run on the item, and on an item `part_of` it that records none, is cut from that branch and proposes against it.

A link is a directed relation from one item to another: `depends_on`, `part_of` or `duplicate_of` ([`link record`](#link)). Only accepted links are recorded. Both items' reads show it, with its direction. Ending a link keeps the record with who ended it and when. The engine acts on a link only as [`link`](#link) describes. Otherwise what a link means for an item is for a reading node to judge.

Items need the database store and a registered project. With `store: files`, or in a directory with no project, naming, reading or listing an item fails; it is never read as empty.

### `credential`

Choose the stored AI credential the install, or one project, spends for a vendor, and list the stored credentials with every default. Store and remove credentials with [`archon ai`](#ai).

```bash
archon credential use --vendor anthropic --name work                          # the install's default
archon credential use --vendor anthropic --name client --project client-repo  # one project's
archon credential use --vendor anthropic --clear [--project <p>]              # clear one
archon credential list                                                        # credentials and defaults
```

Each is an operator operation: the CLI, `POST /api/credential/use` and `GET /api/credential/list` ([API](/reference/api/#ai-provider-credentials)) and the chat tools run the same one, with the same results and refusals. `use` is admin only; `list` is open to anyone who reaches the install and never shows a secret.

| Flag | Effect |
| --- | --- |
| `--vendor <vendor>` | The AI vendor, such as `anthropic` or `openai`; legacy ids normalize |
| `--name <name>` | The stored credential the scope spends for the vendor |
| `--project <id\|name\|key>` | The registered project whose default this is, by project id, project name or project key. Without it, the install's |
| `--clear` | Clear the default instead of setting one |
| `--data-file <path\|->` | Instead of the flags: the input as JSON, from a file or stdin |
| `--json` | `use` gives `{ vendor, projectKey, default, previous }`; `list` gives `{ credentials, defaults }`, each default `{ vendor, projectKey, projectName, name, setBy, setAt, missing }` |

For each vendor a run needs, at its start and every resume, it spends its project's default; a project without one spends the install's. A default whose credential was removed refuses the run (`missing: true` in `list`); a project's default never falls back to the install's. With stored credentials for a vendor and no default anywhere, the run refuses; with nothing stored for the vendor, the provider uses its own login. Chat turns and titles follow the same rule. See [Which credential a run spends](/getting-started/ai-assistants/#which-credential-a-run-spends).

A refusal exits 2: `unknown_vendor`, `unknown_credential` (no credential is stored under `--name`), `unknown_project`, `project_ambiguous`, `input_invalid` (both `--name` and `--clear`), and, over HTTP, `not_permitted`. A call with neither `--name` nor `--clear` is a [usage error](#operator-operation-input) instead, exit 1. `--chat-project-id` does not apply: a default's scope is its `--project`.

### `event`

The install's [event sources and bindings](/guides/workflow-triggers/#change-event-sources-and-bindings): what starts work when a label is added, an issue opens, a check settles or a webhook arrives. Each is a JSON file in `ARCHON_HOME/events/`, which you can also edit by hand.

```bash
archon event list [--project <id|name|key>] [--json]
archon event add <file> [--source <id>] [--label <name>] [--labellers <login,...>]
archon event set <binding-id> [--source <id>] [--label <name> | --no-label] [--labellers <login,...> | --no-labellers]
archon event remove <binding-id> [--source <id>]
archon event source add <file>
archon event source set <id> [--every <seconds> | --no-observe] [--config <file>]
archon event source remove <id>
archon event move [--from <file>] [--dry-run]
```

`event list` shows the sources, then each project's bindings: the workflow each starts, on which event and repository, which labels a read starts it on and who may add each, whether a watcher reads it or a signed delivery starts it, when it was last read and last failed, what you set, and why one does not load. It also lists the fire-only bindings in `ARCHON_HOME/triggers/` with the `trigger fire` command that starts each, and the watchers that run. The labels are as the binding runs, with the pack's part and your settings together; a label binding that no read serves, such as one for a removed label, shows its reason instead. A binding whose plugin does not say what it is shows as `not described`. One that does not load names the running watchers that still run an earlier version, if any. Nothing says which project such bindings serve, so `--project` lists them too, under their own heading. `GET /api/event/list` and chat's `eventList` tool return the same list; no surface but the CLI changes a source or binding, because a source names a module that Archon runs.

`event add` registers a binding file, such as one [`pack bindings`](#pack-bindings) wrote, and records that in a pack's file, as [`trigger add`](#trigger) does. It goes to the source `--source` names, or else the one the file names, the one that already has the binding, the one with the same pack's other bindings for the repository, or the only source. `--source github` adds the default GitHub source when the install has no source of that name. For a pack's bindings, [`pack bindings --apply`](#pack-bindings) does this for every binding it registers. A binding already registered takes the new `binding` and `pack` and keeps its settings. `event add` refuses while the install still names an old sources file that has not been moved, since that file may hold the same binding: run `archon event move` first. `event set` changes the settings alone: `--label` replaces the label the binding starts on, and `--labellers` limits who starts it by adding the label. `--no-label` and `--no-labellers` drop them.

`event source set --every` sets how often the source is polled, at least 15 seconds, and `--config` replaces the plugin's own config from a JSON file. `event source remove` refuses while a binding still names the source.

Every edit is checked with the source's plugin first; a refused one names the field and changes nothing. A running watcher uses the change on its next pass, with no restart. Removing a binding cancels nothing it already started.

`event move` carries the sources file an earlier Archon read (`ARCHON_WEBHOOK_SOURCES`) into these files, once. See [Upgrading to 0.21](/upgrading/0-21/).

### `hold`

Hold new work on the install, one project or one item, let a project or item through a broader hold, and withdraw either. A hold is a row in the install's database, so every process that uses that database sees it, and it stays set through restarts. Nothing withdraws it on a timer.

```bash
archon hold set --install                         # no new run starts on the install
archon hold set --project archon                  # none in one project
archon hold set --project archon --item WO-12     # none on an item, or on any item part_of it
archon hold allow --project sasha                 # sasha starts despite the install hold
archon hold withdraw --install | --project <p> [--item <k>] [--set-id <id>]  # remove what that scope has set
archon hold withdraw --run <run-id>               # release an ended run the engine held
archon hold list                                  # every hold, with its set id, and every allow
```

Each is an operator operation: the CLI, `POST /api/hold/set`, `/allow`, `/withdraw` and `GET /api/hold/list` ([API](/reference/api/#attention-queue)) run the same one, with the same results and refusals.

| Flag | Effect |
| --- | --- |
| `--project <id\|name\|key>` | The registered project to hold, allow or withdraw, by its project id, its project name or its project key. `set` and `withdraw` take it or `--install`, one of the two; `allow` requires it, since nothing is broader than the install |
| `--install` | `set` and `withdraw` only: the whole install, every new run on it, instead of `--project`. The install is never the default of a missing `--project` |
| `--item <key>` | With `--project`: the item in that project. Its hold covers every item `part_of` it through active links, at any depth, as [priority](#item) is inherited. An item nothing has named yet is written by `set` or `allow`, so a work order can be held before its members have runs |
| `--run <run-id>` | `withdraw` only: the [run hold](#run-holds) on an ended run, by its full id |
| `--reason <text>` | Why, recorded with a `set` or `allow` and shown wherever the hold is read |
| `--set-id <id>` | `withdraw` only: withdraw the scope's hold only while its set id is this one: the `setId` that `hold list` and `hold set --json` show for the set in place. A hold withdrawn or set again since then is left as it is and refused as `nothing_to_withdraw` |
| `--data-file <path\|->` | Instead of the flags: `{ project?, item?, install?, untilItem?, untilPullRequest?, reason? }` as JSON (`{ project?, item?, install?, run?, setId? }` for `withdraw`), from a file or stdin |
| `--as <name>` | The name a `set` or `allow` records as who set it |
| `--json` | `{ ok: true, ... }` with the result beside `ok`: `set` gives `{ hold, alreadySet }`; `allow` gives `{ allows, alreadySet, stillHeld, waitingHosts, drainedHosts, refusedStarts, failures, undrainedHosts }`; `withdraw` gives `{ withdrawn: "hold", hold, setByOther, allows, ... }` or `{ withdrawn: "allow", allows, ... }`, each with `stillHeld`, `waitingHosts`, `drainedHosts`, `refusedStarts`, `failures` and `undrainedHosts`; `list` gives `{ holds, allows }`. Every hold, wherever it appears, carries `setId`, which names that set of it (null for an install hold an older version set); `hold list` without `--json` prints it as `set <id>` |

A refusal exits 2 and, with `--json`, prints `{ ok: false, refusal: { code, message, ... } }`: `unknown_project` (no registered project matches `--project`), `project_ambiguous` (text two projects answer to, as a name or as a project key, as every item operation refuses it; `candidates` lists each `{ id, name }`, to name one by ID), `allowed`, `held` and `not_held` (below), `nothing_to_withdraw` (the scope has no hold or allow of its own, or with `--set-id`, its hold is not that set), and `input_invalid` (more than one of `--project`, `--install` and `--run`, an `--item` with `--install` or `--run`, an item key over 200 characters, or a `--data-file` key it does not take). Without `--json` a refusal prints `Error: <message>`. A call that names no scope, or an `--item` without its `--project`, is a [usage error](#operator-operation-input) instead, exit 1. `not_permitted` is refused only over HTTP, to a caller who is neither the operator nor an admin. `--chat-project-id` does not apply: a hold's scope is its `--project` and `--item`, or `--install`.

Each hold is `{ id, target, setBy, setAt, reason, setId, until }`: `target` is `{ scope: "install" }`, `{ scope: "project", projectKey, project }`, `{ scope: "item", item, project }` or `{ scope: "run", runId }`, where `project` is the registered project the key belongs to now, as `{ id, name }`, or null when none has it. `setBy` is the name `--as` declares, else `cli`; over HTTP it is the caller's user id, or `api` for the operator. The install hold's `id` is `install`. `setId` names the set in place, and `hold withdraw --set-id` takes it to withdraw only that set; it is null for an install hold an older version set. Setting a hold again keeps the first one and says who set it.

#### Run holds

The engine sets a run hold, never an operator, when a run ends and it cannot confirm that
the processes its host `bash:` and `script:` nodes started are gone. When a run completes,
fails or is cancelled, its executor stops each process tree a node left running (a
background job, a detached command) and waits for it to exit. A tree it cannot confirm gone
(a process that survives the kill, or one outside the node's process group that still holds
its output) holds the run before its end is recorded. A node that ends the run, such as
`cancel:`, ends it only once the nodes beside it have stopped. A sub-run works on the resource slots of the run that started it, so a run whose
sub-run is held when it ends is held too. The same holds when a node was killed by its timeout or a cancel,
when a CLI run is ended by Ctrl-C or SIGTERM, and when cancel or abandon stops a run's owner
and cannot confirm what it left. A process that leaves the group and also closes the node's
output is not seen. A run whose trees are confirmed gone gets no hold.

On Windows a process a node left behind cannot be stopped once the node's own process has
exited. The executor waits up to five seconds for it to leave the process table, and holds the
run when the table still shows one or cannot be read. A process whose own parent exited before
the node ended is not seen there. A detached run on Windows is not held for what its nodes left: it runs in a Job
Object that ends those processes when the run's process exits.

A held run keeps the resource slots it was admitted to and its checkout occupied, in the
SQL stores and the file store alike: a start that needs that slot or checkout stays queued
behind the run, and `trigger drain` does not admit it. A start on another resource or
checkout is not affected, nor are the item rule and the run limit. The run also keeps its row,
its scratch and its recorded images: `workflow cleanup` and run-file retention pass it over
until the hold is withdrawn. The hold's `reason` names
the run, its checkout and each process tree that was not confirmed, and `setBy` is `engine`.
The hold is stored, so it survives restarts and is read by every process on the install:
`hold list`, `workflow attention` and `GET /api/hold/list` show it.

Stop those processes yourself (for example, find them with `lsof` on the checkout), then
run `archon hold withdraw --run <run-id>`. The withdrawal drains, as any withdrawal does, so
the start that waited for the slot or checkout starts. A run hold takes no `hold set` or
`hold allow`. An Archon version older than run holds does not read them: its admission can
free the held run's slots, though not its checkout.

**Which holds keep a start.** A start's chain is the install, its project, its item and every item that item is `part_of`. Every hold on that chain keeps the start, unless an allow on the chain excepts that hold. A start two holds keep stays held until neither does.

**Allows.** `hold allow --project <p>` or `--project <p> --item <k>` excepts that scope from every broader hold that keeps it now: each allow is `{ target, setBy, setAt, reason, excepts }`, one per hold it excepts. It ends with the hold it excepts: withdrawing that hold removes it, and a hold set later, the install hold set again included, covers the scope again. An allow is refused (`not_held`) when no broader hold keeps the scope, and `--project` is required, since nothing is broader than the install. A scope is held or allowed, not both: `allow` on a held scope is refused (`held`), and `set` on an allowed scope is refused (`allowed`); withdraw it first.

While a hold keeps a start:

- A timer, a webhook or poll, a `trigger fire`, a run that ends with a [run-ended](/guides/workflow-triggers/#start-a-stage-when-a-run-on-an-item-ends) hand-off it owes, and an [asks-settled](/guides/workflow-triggers/#start-a-stage-again-when-its-asks-are-answered) hand-off still record their receipt, but the binding is not prepared: it stays pending and nothing is admitted, queued or skipped. The binding's project is the project its checkout is registered as, and its item the item its key names there. A checkout no registered project matches is prepared, and admission then decides it against the holds of the project preparation registered.
- A request already queued for capacity is not admitted and keeps its place, but it is out of the queue while it is held: starts behind it on the same resource and host, in a project no hold keeps, are admitted past it. `trigger drain` drains what no hold keeps, and `holds` in [its output](#trigger) lists the holds set.
- A start through `runStart` (`workflow run`, the console, chat's `/workflow` or `POST /api/run/start`) records its receipt and stays unprepared, as the starts above do; it answers `pending`, `workflow run` keeps following it until no hold keeps it, and chat says the start is recorded but not prepared yet, that a hold may keep it, and names the `archon trigger inspect` command for its receipt.

Runs already running or paused are not touched: they finish, pause, resume and take answers as usual. A run admitted before the hold, and a `workflow:` child of a running run, still start and take their resource slot. A failed run starts its work again, so its resume is held: `workflow resume`, the API and chat refuse it (`held`, HTTP 409, with the `holds` that keep it), and it stays `failed` until no hold keeps it. A due scheduled retry of a failed run waits the same way: `workflow wake` reports it `not-accepted` and tries again on later passes. A failed `workflow:` child resumes under a hold, through its parent or by its own id.

`hold withdraw` removes what the scope has set: its hold, with the allows that except it, or its allows. Without `--set-id` it removes the scope's hold whoever set it; `setByOther` is then true when the hold was set under another name than the one this withdrawal records (`--as` is not taken here, so on the CLI that name is `cli`), and the text says who set it. `hold set` prints the `withdraw` command with its `--set-id`, which removes only that set. `stillHeld` lists each waiting start the withdrawal (or an allow) took a hold from that another hold still keeps, each with its `holds`, and `waitingHosts` each host that has a start no hold keeps. A withdrawal or an allow then drains every host this install serves ([its trigger host](/guides/workflow-triggers/#the-installs-trigger-host), the IDs it adopted and `fileHostIds`), as [`trigger drain`](#trigger) and `capacity set` do: each held binding no other hold keeps is prepared in arrival order (its workflow source and run configuration are captured now, not when it fired) and then admitted, queued or skipped by its binding's `overlap`, so an `overlap: skip` start is skipped only for capacity, its item or its checkout, never for a hold. Each start is admitted at most once. A server hosting triggers picks the rest up on its next pass. `drainedHosts` names each host whose drain ran, and the text says "Drained" only for those. A waiting host the drain neither drained nor failed is in `undrainedHosts`: no trigger file on this install names it, so it is another machine's; the text names it, and that host's own drain starts its work. A host whose drain fails is listed in `failures`, not in `drainedHosts`; the text output names it with the `archon trigger drain --host` command to retry, and with `--json` it is only in `failures`. A start the drain refused, such as one whose workflow is no longer in its project, is in `refusedStarts`, not in `failures`: its host drained, and another drain starts nothing. Each entry has the fields of attention's [refused start](/getting-started/operate/), `receiptId` and `bindingId` among them, and `lines`, the text attention shows for it: what was refused and why, the fix, and the command that starts it again (`archon trigger retry --receipt <id> --binding <id>` when it can be retried). The text output prints those lines. The withdrawal stands and the command exits 0. Over HTTP the server drains its own trigger host at once, the same way.

Holds are read wherever an operator looks: `hold list`, [`workflow status`](#workflow-status), the [item read](#workflow-runs) (`holds`), [`workflow attention`](#workflow-attention) (`holds` and `allows` beside its items), `trigger list` and `trigger fire` (`holds`), and `GET /api/hold/list`, the HTTP form of `hold list`.

Holds need the database store; with `store: files` setting one is refused. A binary older than the install hold does not read it and admits as before. A binary older than project and item holds honours the install hold but not the others, and admits past them, so every process on the install must run a version that knows them.

### `capacity`

See and change how many runs each [resource](/guides/workflow-triggers/#choose-a-resource-capacity-and-overlap-policy) admits at once.

```bash
archon capacity list [--resource <name>] [--json]
archon capacity set --resource <name> --limit <n> [--json]
archon capacity release --attempt <attempt-id> [--json]
```

Each takes its whole input as JSON with `--data-file <path|->` instead of the flags.

`capacity list` prints one line per resource: how many runs hold it of its limit, where the limit comes from, and how many starts are queued on it. When paused runs wait for it, the line counts them too, and a line for each follows, in the order they go:

```text
plan: 0 of 1 held (install config), 2 paused waiting to continue, 1 queued
  run <run-id> (plan) waits to continue, first refused 2026-12-28T21:39:22.000Z
  run <run-id> (plan) waits to continue, first refused 2026-12-28T21:39:24.000Z
```

`--json` prints `{ resources }`, each `{ resource, limit, source, holders, waiters, queued }`: `source` is `install_config` when [`concurrency.resources.<resource>`](/reference/configuration/#resource-capacity) sets the limit, and `start` when it is the slot's recorded fallback, from its starts (what a binding start last declared, or 1 for a new slot). `holders` are the live runs holding a slot, oldest first, each `{ runId, workflowName }`. `waiters` are the paused runs that gave back their slot, were ready to continue and found no room, each `{ runId, workflowName, since }`, in the order they go, by `since`, the time of the first refusal. A waiting run holds no slot now, but counts against the limit like a holder and goes ahead of every start in `queued`, so a resource with free slots can still refuse work. It moves only when something continues it: a server, [`workflow wake`](#workflow-wake) or the `workflow run` that follows it. `queued` are the starts a drain considers, in the order it admits them, each `{ requestId, hostId, workflowName }`. A start a [hold](#hold) keeps is out of the queue while it is held, so it is not in `queued`. A resource the install config names that no start has used yet is listed with its number and nothing held. This is the read admission makes; provider caps are `ai capacity`'s.

`capacity set` writes `concurrency.resources.<resource>` in the install config, the one place the number lives, keeping the rest of the file and its comments, and then drains every host this install serves, as `hold withdraw` does. A start queued on the resource that now fits starts at once, with no run ending first. Lowering the number ends nothing: running and paused runs keep their slots, and admission only admits less until the holders fall under it. `--json` prints `{ resource, limit, previous, drainedHosts, refusedStarts, failures, slot, undrainedHosts }`: `previous` is the number it replaced (null when none was set), and `slot` is the resource read after the drain (null for a resource no start has used yet). `undrainedHosts` names each host with a start still in `slot.queued` that the set neither drained nor failed to drain (empty when `slot` is null); its starts wait for that host's own drain: a server drains its host, and a watch the hosts its install serves, on every pass (every 5 seconds). A host whose drain failed is named with the `trigger drain --host` command to retry, and a start the drain refused (`refusedStarts`, as in [`hold withdraw`](#hold)) with the command that starts it again; the number is set either way, and the command exits 0.

A `--limit` that is not a whole number (`--limit 2.5`, `--limit 0x10`) is a usage error naming the flag, and exits 1. A name that is not a resource name (`provider:` names are reserved for provider caps) or a limit that is not positive (`--limit 0`, or any bad limit in `--data-file`) is refused as `input_invalid`, and an install config that reads but cannot take the change (a write is checked against the whole file, a provider cap naming no registered provider included) as `config_refused`; either way nothing is written, and the command exits 2. A config file that does not read at all fails the command before it runs, with exit 1 and the file's error, as it fails every command. Over HTTP the same operations are `GET /api/capacity/list` and `POST /api/capacity/set`, where only the operator or an admin may set a number, and a file that does not read is refused as `config_refused`. The console's pack setup page shows the same read for the pack's resources and the install's others, with a control that sets the number.

`capacity release` frees one provider attempt's [`concurrency.providers`](/reference/configuration/#provider-concurrency-caps) slot when its owner is a process this host cannot prove gone, such as one on another host or in a container recreated under another hostname. `archon ai capacity` lists the attempts and their ids. Only the operator or an admin may release one. `--json` prints `{ attempt }`. It refuses, exiting 2, as `owner_running` when the owner runs on this host and is still alive (nothing is released), and as `unknown_attempt` when no attempt by that id holds capacity. It cannot check an owner on another host: release only after confirming that process is gone. An attempt whose owner on this host is gone needs no release: the next admission on the slot frees it. Over HTTP it is `POST /api/capacity/release`. It needs the SQL store.

### `pack graph`

Show how a pack's stages connect in this install: each stage with the outcomes it can end with and its nodes, and every arrow between them: [run-ended](/guides/workflow-triggers/#start-a-stage-when-a-run-on-an-item-ends) and [asks-settled](/guides/workflow-triggers/#start-a-stage-again-when-its-asks-are-answered).

```bash
archon pack graph <pack> [--cwd <checkout>] [--workflow-source <dir>] [--json]
```

- Stages are listed in the order work flows through them, which the pack declares nowhere else: along the outcome arrows that start work on the ended run's own item, from the stages its timer, event and fire bindings start, then from each stage no arrow leads to, then from each one only an answer leads to; then along the linked arrows, which start work on other items, out of the stages placed; then from any stage still unplaced. Workflows of the pack that only other workflows include or call come last. `--json` gives each stage its `name` and `workflow`, its name within the pack, which a run of the stage records as `pack.workflow`; `entry`, true when a timer, event or fire binding starts it; `inFlow`, true when it is an entry or an arrow leads to or from it, false for a workflow no item stands at; and `roles`, each `@alias` its nodes' `model:` lists name with the tier or model the list falls back to, unresolved. `entries` lists each timer, event or fire binding the pack declares with the stage it starts. `settings` lists each setting the pack declares with its `description`, `type`, `default` and the `value` a run started now would take from the project (null when it sets none), and `settingsFile` is the project's settings file for the pack as a path within the project, with `problems`, and `read`, false when the values could not be read. Settings are read [as a run in a worktree reads them](/reference/workflow-language/#pack-settings), from the base branch as fetched now with the checkout's uncommitted files on top; when that base cannot be read, or has no such pack yet, each `value` is null, `read` is false and `problems` says why. For a folder project, or a pack whose stages all run in place, they are the checkout's. `capacity` lists each resource the pack's registered arrows start work on: its `stages`, and the capacity the files `declared` (null when none does); the limit admission applies, the runs holding the resource and the starts queued on it are [`capacity list`](#capacity)'s.
- When the pack has a [document](/guides/publishing-plugins/#the-packs-document) (the manifest's `document`, else its `how-it-works.md`), `--json` carries `document` (`{ path, problems, text }`, `text` being its markdown after the frontmatter) and `groups`, how the document's frontmatter groups the stages for display: `[{ name, blurb?, kind?, stages }]`. A group may name only stages that are `inFlow`, each once, and every `inFlow` stage belongs to a group once any is declared. A stage a group should not hold is left out of it (a group left empty is dropped), and each problem, with each frontmatter key Archon does not read, is listed in `problems`. A document that does not read yields no groups. Without a document, `document` is null and `groups` is empty.
- `--json` carries `metricViews`: the [overview cards](/guides/metrics/) the pack declares in `.shared/metric-views.json` as `{ names, cards, problem }`, null for a pack that declares none. A file that does not read or validate has no cards and says why in `problem`.
- `<pack>` is discovered from `--cwd` as `pack bindings` discovers it, and the arrows are those of that checkout's project. With `--workflow-source`, the pack is discovered from there instead, as a binding's `launch.discoveryCwd` discovers it, including [a pack's own folder](#a-pack-folder-as-the-source); the arrows are still those of `--cwd`'s project.
- The output starts with the copy of the pack it read and that copy's directory, then every other copy of the same pack in reach under another name, such as the installed `<owner>.<name>` beside a local `<name>`, with the name that reads it. For an installed copy found under `--workflow-source`, the hint says to drop the flag: a binding discovered from that source refuses an installed workflow. `--json` has them as `loaded` and `otherCopies`, each `{ source, key, dir }`.
- Each active arrow is checked as a run is checked before it starts. A file that check refuses is shown as `[active, refused: <problem>]`: every run of its source stage on an item is refused until the file is fixed. A file whose `launch.cwd` no longer exists is shown refused too, because the end of a run never starts it.
- A declared binding that names a workflow which did not load as a stage is shown with that problem after its arrow, and the load error is listed with the other workflows that failed to load.
- An arrow from a run-ended binding prints as `<stage>:<outcome> -> <stage>`, and one from an asks-settled binding as `<stage>:asks(<settled>) -> <stage>`; in `--json` its `from` is `{ stage, settled }` in place of `{ stage, outcome }`. A linked arrow adds `linked <kind> <holder>`, then `, items <pointer>` when it names its items and `, <input> from entry <pointer>` for each input read from the started item's own entry; in `--json` that is the arrow's `linked` with its `entries`, `null` for an arrow that starts on the ended run's own item.
- An arrow the pack declares as a [`run_ended:` or `asks_settled:` binding](/reference/workflow-language/#pack-bindings) is `active` when a trigger file in `ARCHON_HOME/triggers/` launches it in this project, and declared and inactive when none does. A trigger file the pack does not declare is an active arrow with `declared: null`.
- Each outcome value has `startsNothing` when no active arrow without problems leaves it, `ends` when the stage lists it in [`returns.ends`](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs), and `stops` when a run on an item that ends in it and leaves no ask or wait would stop the item: no such arrow starts a step on the item itself (a `linked` arrow starts on other items, and an arrow to a stage that declares `observes: true` starts no step), it does not end the item, and its stage does not declare `observes`. Each stage has `observes` when it declares `observes: true`. The text output lists, under `Outcomes that start no step`, the values that start nothing and do not end the item and those that stop it, marking `(item stops)` each that stops it, which `workflow attention` then lists, or `(item stops unless it asks or waits)` on a stage that declares `asks` or `waits`.
- `--json` prints the read, the same shape as [`GET /api/packs/{pack}/graph`](/reference/api/#workflows). The guide shows [the shape and how to draw an item's path with it](/guides/workflow-triggers/#see-how-a-packs-stages-connect).

Workflows that failed to load are listed after the graph, because a stage among them is missing from it. Trigger files with `on` that do not read and may be about the pack are listed after that, each with why and the command that fixes it (`unreadTriggerFiles` in `--json`), because an arrow among them is missing; they fail neither the command nor any run. With `store: files`, any run-ended or asks-settled file in the triggers directory is refused, as `trigger check` refuses it.

### `pack bindings`

Write the [trigger bindings a pack declares](/reference/workflow-language/#pack-bindings) as files for one repository. Without `--apply` the command registers and schedules nothing; it prints what registers each file. With `--apply` it also registers them and brings everything the pack has for that repository in step: `ARCHON_HOME/triggers/` holds exactly its run-ended, asks-settled and fire-only files, the install's [event files](#event) those of its event bindings you run, `--out` loses the files of bindings it dropped, and installed timers follow its timer bindings.

```bash
archon pack bindings <pack> \
  --repo <host>/<owner>/<name> \
  [--host <host-id>] [--run-as <user-id>] [--cwd <checkout>] [--out <dir>] \
  [--config <file>] [--workflow-source <dir>] \
  [--only <id,...>] [--labellers <login,...>] [--force] \
  [--apply [--source <id>] [--schedule] [--dry-run]]
```

Only `--repo` is required. `--host`, `--run-as`, `--cwd` and `--out` each have a default on one machine, and the command prints every value it chose, one line per defaulted flag (`--json` carries them as `defaulted`, keyed `host`, `runAs`, `cwd` and `out`, each `{ "value", "from" }`). A flag you pass always wins.

- `<pack>` is the pack's folder name (`sdlc-reference`), or `<owner>.<name>` for an installed pack. It is discovered from `--cwd` as a run there would find it, so a project's copy of a pack wins over the bundled one. With `--workflow-source`, it is discovered from there instead, including [a pack's own folder](#a-pack-folder-as-the-source). The output names the copy it read and any other copy in reach, as `pack graph` does; `--json` carries them as `loaded` and `otherCopies`.
- `--repo` is the repository the bindings act on, such as `github.com/acme/widgets`.
- `--host` is the execution host the starts are assigned to: the server's trigger host, or the host you pass to `trigger drain`. The default is [the install's trigger host](/guides/workflow-triggers/#the-installs-trigger-host): `ARCHON_TRIGGER_HOST` when this install sets it (in the environment or `~/.archon/.env`), and otherwise the host kept in `ARCHON_HOME/trigger-host.json`, written on first use. The server, the install's own starts and every drain read the same host, so a server started with no setting runs the starts these bindings write, and they share one queue per resource with hand starts. A host ID is a label each binding carries: `trigger fire` drains the host its file names, and a run end drains every host this install serves.
- `--run-as` is the Archon user the runs act as. The default is your user, the one `archon trigger whoami` prints, created on first use. Under `--dry-run` there is no default: pass it. The command does not check that an explicit user exists; `trigger schedule install` and a webhook delivery do.
- `--cwd` is the checkout the runs launch in. It is written as an absolute path. The default is the root of the git checkout around the current directory when one of its remotes is `--repo`; otherwise the command refuses and asks for `--cwd`.
- `--config` is the default [run config](#per-run-config-files) of the written bindings' starts, written as `launch.configSource`. It is how model aliases reach a start without the pack naming a model. The file is loaded once before anything is written, so a bad path fails here. An item records the config its first binding start applied, and a start on an item that records a config runs on that one instead, so editing this file does not change items already in flight; [`workflow config`](#workflow-config) changes the config of one item or every open item of a project (see [Items](#items)).
- `--workflow-source` is the directory the pack's workflows are discovered from when the pack does not live in the checkout, written as `launch.discoveryCwd`, as `workflow try --source` uses it. When its workflow does not resolve from `<dir>/.archon/workflows`, every start of the binding is refused, whatever starts it; a bundled, global or installed workflow of the same name never runs in its place. `archon trigger check` reports such a binding once its file is in the triggers directory or an installed timer fires it. From a pack folder, given as `--workflow-source` or kept under `.archon/workflows`, only the workflows its `archon-plugin.json` lists under `entrypoints` can be bound, as on an installed copy. When `<pack>` names an installed copy (`<owner>.<name>`) and `--workflow-source` is that pack's own folder (its manifest names `<name>`, and `<owner>` when it declares an owner, compared without regard to case), the command writes nothing and refuses once: it names the folder's key (`<name>`) to bind the folder's copy, and says to drop the flag to bind the installed copy. The folder is recognised by its manifest, so this holds when its workflows fail to load, and the refusal lists the load errors.
- `--out` is where the files go. The default is `<archon home>/bindings/<owner>/<name>` (`~/.archon/bindings/acme/widgets`), never the repository: the files name this machine's paths and user. Each is named `<pack>-<owner>-<name>-<binding id>-<digest>.json`, where the digest is of the pack, repository host and path, and binding ID, so two packs or repositories never share a name. That name without `.json` is its binding ID and its `sourceInstanceId`. The live triggers directory (`ARCHON_HOME/triggers`) is refused as `--out`, because files written there are active at once; use `--apply` or `archon trigger add` to register trigger files instead.
- `--only` writes the listed bindings. A binding whose input names another binding's file needs that binding listed too, or its file already in `--out`.
- `--labellers` limits who may start work on this install by adding a label. It sets `labellers` in the `settings` of every `label.changed` event binding written, including a label wake, which applies beside the pack's own predicates, so the binding starts only when one of those forge logins added the label. Logins compare without regard to case. A label anyone else adds starts nothing: an observed add leaves no receipt, so there is no run and no item. The list is this install's own, not the repository's; another install that runs the same pack has its own. With `--apply` it is set on the registered bindings and every later apply keeps it, so pass the flag once. [`event set --labellers`](#event) changes it on one binding. A label binding a pack update adds takes the list the pack's other label bindings for the repository have; when those lists differ, the apply refuses and asks. When none has one, the output says that anyone who can label may start it. The command prints which bindings it set, and `--json` gives each such `written` entry `labellers`. A pack's own `label.actor.login` predicate still applies, so such a binding starts only for logins both admit. It refuses, writing nothing, when no binding written is started by a label.
- `--source`, with `--apply` only, names the [event source](#event) for the pack's event bindings the install does not have yet. A binding it has stays with its source. You need it only when the apply cannot tell (see [event bindings](#apply-a-packs-bindings) below).
- `--force` replaces existing files. With `--apply`, it also takes over a hand-written file or event binding where the pack writes one, and never one of the pack's own that you edited (see below). Without it, one existing file refuses the whole set and nothing is written. Replacing a file whose `launch.configSource` differs from the one being written prints a warning naming both values, because the file it replaces is the only record of the config that lane was started on: a regeneration that omits `--config` silently puts those starts back on the install's config, and one that names another file moves them. Rewriting the same config says nothing.

A timer binding is written as a complete `trigger fire --binding` file. A fire-only binding is the same file without `schedule`, with the binding's `item` mapping when it declares one; the command lists it under its own heading with the `trigger fire` command that starts it, and `trigger schedule install` refuses it. It is registered in the triggers directory (by `--apply`, or `trigger add`), where [`event list`](#event) shows the command that fires it, and [`item order`](#item-order) finds one that declares `order`. Nothing starts it by itself. An event binding, with its `item` mapping and its `wake` (the waiting workflow, the wait, `about` as `{ "field" }`, the `{ wait: true }` input's name as `input`, the inputs it reads from the waiting run and its item, `{ input: <name> }` and `{ item: answers }`, as `inputs`, and its `checkout`), is written as a file `{ "version": 1, "pack", "settings", "binding" }`, with `settings` only when `--labellers` is passed. `--apply` registers it; without it the command prints the [`event add`](#event) that does. The plugin accepts `github.com` repositories, so the command refuses to write an event binding for another host. A wake binding that reads `{ input: <name> }` is refused, naming the binding and the input, when `wake.workflow` does not declare `<name>`. A [run-ended binding](/guides/workflow-triggers/#start-a-stage-when-a-run-on-an-item-ends) is written as one trigger file per outcome it declares, named `<pack>-<owner>-<name>-<binding id>-<outcome>-<digest>.json`. The command prints the `trigger add` that registers each and runs none of them: the engine reads `ARCHON_HOME/triggers/` at every completion, so a file added there is active at once, `archon trigger check` lists it, and deleting it turns it off. So that a written file does not refuse its own starts, every run-ended file is checked as `trigger check` checks it (the ended workflow declares the outcome and every input read from it, the started workflow accepts the inputs mapped to it and the binding's `launch.inputs` as a start would, `launch.cwd` exists, and the binding does not start the workflow whose end fires it unless it is `linked`) before any file is written. A duplicate of a file already in the triggers directory, or of one in another checkout of the same project, is left to `trigger check`, which reads the install's projects, and the command refuses run-ended bindings on `store: files`. An [asks-settled binding](/guides/workflow-triggers/#start-a-stage-again-when-its-asks-are-answered) is written as one trigger file per `option` it lists, named with the option as a run-ended file is with its outcome, or as one file when it lists none. They are registered and checked the same way before any file is written: the asking workflow declares `returns.asks` and every input read from it (and each listed option, when it declares `returns.options`), the started workflow accepts the inputs mapped to it, including `{ answers: true }` and `{ item: answers }` ones, and its `launch.inputs`, `launch.cwd` exists, and no two files would both start when one option is chosen. A run-ended binding's `linked` is written into the file's `on.runEnded`. A `checkout` on either form is written into the file's `on`, and with it neither workflow may pin `worktree.enabled: false`. Every file is checked against the schema of the loader that will read it before any is written. `--json` prints `{"pack", "defaulted", "written": [{"id", "kind", "path"}]}`, where `kind` is `timer`, `event`, `fire`, `run_ended` or `asks_settled`, a `run_ended` entry also has its `outcome`, an `asks_settled` entry that names an option has its `option`, and a binding `--labellers` limited has its `labellers`.

Every file the command writes, of every kind, records where it came from under a top-level `pack`: `key`, the pack key as given; `repository`, `--repo`; `binding`, the pack's binding id; `version`, the installed copy's commit, absent for a pack read from a folder; `digest`, of what the pack generated in the file, by which an apply knows a file you edited; and `applied`, on an event file an apply wrote, by which the next one knows what the pack offered. The engine starts nothing from it by itself; [`item order`](#item-order) reads `repository` to find the binding that takes orders for one. Keys inside it that a binary does not know are dropped.

#### Apply a pack's bindings

`--apply` registers the pack's set for `--repo`, except what you turned off, and unregisters what the pack dropped, so a pack update needs one command and no file is edited by hand. Run it once for each repository:

```bash
archon pack bindings <pack> --repo <host>/<owner>/<name> [...] --apply [--source <id>] [--schedule] [--dry-run]
```

It compares `--out` with every file the pack produces, `ARCHON_HOME/triggers/` with its run-ended, asks-settled and fire-only files, and `ARCHON_HOME/events/bindings/` with its event bindings. A file belongs to this apply only when its `pack` names the same pack key and repository; its name never decides it. A pack that now declares no bindings applies as an empty set, which retires all of them; without `--apply` such a pack is refused. For each folder it prints one line per change and a count, with `(out)` marking `--out` and `(events)` the event bindings, which are named by binding id. In `--out` it writes only the files it adds, replaces, takes over or rewrites, each renamed into place so a timer's tick reads the old file or the whole new one; an unchanged file is left as it is:

- **add**: no file has that name yet, and you did not turn the binding off.
- **replace**: this pack's file for the repository holds something else, and nobody edited it. One that differs only in `pack.version` is left alone and counted as unchanged.
- **keep**: this pack's file for the repository that someone edited, where the pack now writes something else or dropped the binding. The apply leaves it as it is, also with `--force`, applies everything else, and prints the file with how to keep the edit (do nothing) and the command that drops it.
- **remove**: this pack's file for the repository that the pack no longer produces, such as a dropped binding or outcome, of any kind in `--out`.
- **take over**: a file without `pack` where the pack writes one, replaced only with `--force`. An event binding keeps its settings.
- **rewrite**: a file that already holds what the pack writes, where only what is recorded beside it changes, marked `(same binding)`. That is a trigger file or event binding without `pack`, such as one from before files carried `pack` or one [`event move`](#event) carried over; a file from before they carried `digest`; or one whose labellers `--labellers` changes.

A file is edited when what the pack generated in it no longer matches its `digest`. The settings of an event binding are yours, so changing them is no edit. A registered file written before files carried `digest` counts as edited when it differs from the pack's copy in `--out`, or has none there; a file in `--out` without one is replaced, and its line says that there is no record of an edit.

A file without `pack` is written by hand and is never removed. One where the pack writes, in any of the folders, refuses the apply unless `--force` is given, except one whose content equals the pack's (**rewrite** above). A refusal of one that differs names the fields. A file of another pack or repository there always refuses it. A refusal names each file, lists the rewrites it holds back, and writes nothing. Files are added and replaced through [`trigger add`](#trigger)'s rename, then removed, so a run that ends during the apply may see an old file beside a new one but never neither; removing a file cancels no start it already made. `--only` is refused with `--apply`, because the bindings it leaves out would read as dropped. A project whose bindings you keep unregistered simply gets no apply, since an apply covers one repository.

Which of the pack's bindings run is your choice, whatever starts them:

- **One you turned off stays off**, also with `--schedule`, and when the pack changes it or renames or adds an outcome of it. The output lists it as **left out**, with the command that brings back that one after the apply. Later applies then keep it up to date.

  | Binding | Turn it off | Bring it back |
  | --- | --- | --- |
  | run-ended, asks-settled, fire-only | `archon trigger remove <binding-id>` | `archon trigger add <file>` |
  | timer | `archon trigger schedule remove --config <file>` | `archon trigger schedule install --config <file>` |
  | event | `archon event remove <binding-id>` | `archon event add <file>`, with the labellers the line shows |

- **One this version of the pack gained is added**, and its line says `(new in the pack)`. A timer is only listed, until you schedule it.

The record is the binding's own file in `--out`. An apply marks each trigger and event binding it offers there. Your own commands mark the file you give them: `trigger add` and `event add` when they register it, and `trigger schedule remove`. So give them the file in `--out`, not a copy, and leave those files there: a binding whose file you delete reads as new. The first apply registers one you never registered, except an event binding when you registered others by hand (see below). An apply with another `--out` has no record of what you turned off. If you edited an event binding's file before the first apply, that binding stays out and its command registers your version. A timer job removed with the scheduler's own tools is not recorded.

Release 0.21 marked only event bindings, and only in an apply; older ones marked none. When an apply marked an event binding's file, the first apply after them leaves out each run-ended or asks-settled binding whose file is in `--out` and which is not registered. Otherwise one you removed before that apply is added once more, as is a fire-only binding, and a timer you unscheduled is listed as new: turn off again what you do not want.

Event bindings are matched by binding id, and registered as [`event add`](#event) registers them:

- **On an install no apply has recorded an event binding on**, such as one that added its bindings by hand, nothing says what the pack had before. One that has none of the pack's event bindings gets all of them. One that runs some keeps those and gets no others.
- **Settings stay.** The label, the labellers and the source's interval are yours: set them once with `event set` and `event source set`, and every apply keeps them.
- **The source.** A binding the install has stays with its source. A new one goes to the source `--source` names, or else the one that has the pack's other bindings for the repository, or the only source that can take it. When the install has none and a binding is added, the apply adds one: `github`, the bundled `archon:github` plugin polled every 60 seconds, without a webhook. One source serves every repository. When several sources could take the binding, or one runs a plugin named by path, which may already read the repository, the apply refuses, lists them and asks for `--source`. An existing source is never changed.
- **Never twice.** A binding id that two sources have refuses the apply, with the command that removes each. So does an old sources file the install still names and has not moved, since it may hold the same bindings: run [`event move`](#event) first.
- **A binding without `pack`** that equals the pack's `--out` copy counts as the pack's, so the apply updates or removes it. One the pack dropped that differs stays registered and is named with the command that removes it.
- Every binding the apply writes is first checked with its source's plugin, also in a dry run.

A running server or wake watcher uses the bindings on its next pass. [`archon trigger check`](#trigger) says whether one does.

The apply then brings the installed timers in step, by the same rule:

- **unschedule**: an installed timer whose file is this pack's for the repository, wherever that file is and whatever it is named, but whose binding, by the binding id in its `pack`, is no longer one of the pack's timer bindings: the binding was dropped, renamed or turned fire-only. A dropped timer whose file you edited keeps its job with its file. Installed timers are found as [`trigger check`](#trigger) finds them, from the scheduler's job definitions, and removed by the job they list. The job is removed before its file, and removing it cancels no start it already made. A timer whose file has no `pack`, or another pack's or repository's, is never unscheduled.
- **reschedule**: an installed timer of one of the pack's timer bindings whose job definition records another interval than the binding declares, or than its file when you edited it, or that fires another file than the binding's own in `--out`; its job is replaced by one firing the binding's own file. When the replacement fails at any step after the old job starts being removed, the old job's files are put back, unloaded, and the apply stops: running it again finds the job and replaces it. The interval is read from the scheduler's definition, so a file another command rewrote, such as `pack bindings --force`, is still caught. A timer whose file changed otherwise keeps its schedule, because its job reads the file at each tick. A job that differs only in `PATH`, `ARCHON_HOME`'s spelling or the executable is left for you to reinstall, as `trigger schedule install` says.
- **schedule**: a timer binding no installed job fires and you did not turn off. With `--schedule` the apply installs it as `trigger schedule install` does; without it the line prints that command instead.

Every timer the apply would install, rescheduled or new under `--schedule`, is first checked as its install checks it: its run-as user is one this install knows, and this host's scheduler can express it, such as an interval in whole minutes for Task Scheduler. A refusal names it before anything is written, so a working timer is never removed for a replacement that would fail. A dry run opens no user store, so it leaves the run-as user unchecked and says so, in the plan and as `runAsUser` in `unchecked`.

`--dry-run` prints the whole plan, schedules included, and writes, installs and removes nothing; it needs `--run-as`, because choosing your user can create it, and opens no database. So it skips the run-ended and asks-settled checks against the install's projects, which the apply runs before it writes anything, and says so in the plan and as `runChecks` in `unchecked`. A file-store install (`store: files`) refuses run-ended and asks-settled bindings, and a dry run refuses them with the apply's message: that decision reads only `config.yaml`. It is refused without `--apply`, and so are `--schedule` and `--source`. With `--json`, the output adds `applied`: `{ dryRun, directory, added, replaced, takenOver, rewritten, removed, unchanged }`, each a list of file names in the triggers directory, `edited: [{ name, file, dropped, keep, drop }]`, the files it kept, `new`, those of `added` the pack gained, and `left: [{ name, file, register }]`, the bindings left out, each with the command that brings it back once the apply has run. `out` and `events` hold the same lists, each with its `directory`, but `out` has no `new` or `left`. Those of `events` name binding ids, and it adds `sources: [{ id, file, created, everySeconds }]` and `open` (new label bindings no labellers limit). An entry of its `left` for a label binding has `labellers`, who alone may start it then, or null for anyone; and one `{ name, file, remove }` is a binding the pack dropped that was written by hand and stays registered. Beside them are `timers: { unscheduled, rescheduled, scheduled, notScheduled, left }` (config paths, and `left` as above) and `unchecked`, the checks the plan left out (`runAsUser`, `runChecks`), empty for an apply; under `--dry-run`, `written` is empty, and it never lists a file the apply kept. An apply covers one `--out`: applying the same pack and repository to a second `--out` unschedules the timers of the first.

An event file the pack wrote before event files carried `pack` holds the plugin binding alone. When that binding equals the one the pack writes at its path, the apply rewrites it (see **rewrite** above). When it differs, the apply refuses and names the differing fields, such as `resource` or `launch.inputs.stage`, so you can tell a hand edit from drift: bring them back to the pack's values, or pass `--force` to replace the file. Trigger files written before `pack` existed have none and count as hand-written: `--apply --force` takes them over. An old file of a binding the pack dropped is not recognised; delete it by hand, with `trigger remove <binding-id>` in the triggers directory.

A machine-local difference, such as running more check runs at once on a larger machine, belongs in the install config, not in an edited trigger file: [`concurrency.resources.<resource>`](/reference/configuration/#resource-capacity) wins over the capacity a binding declares, at every admission. `pack graph` shows each resource's slot name. A resource name there that nothing uses is not reported.

```bash
# In a checkout of acme/widgets: every other value is defaulted and printed
archon pack bindings sdlc-reference --repo github.com/acme/widgets

# Every value named, for a host and checkout other than this one
archon pack bindings sdlc-reference --repo github.com/acme/widgets --host build-host-1 \
  --run-as 2a568f73-e217-40ca-b17d-a784d19fd43a --cwd /srv/archon/widgets --out /srv/archon/bindings

# For a pack that declares a timer: the timer file's path, as the command printed it
archon trigger fire --binding <file>
archon trigger schedule install --binding <file>
```

### `forge`

`archon forge <operation> --data <json>` runs one forge operation through the installed forge plugin; `archon forge --help` lists the operations, and `archon forge <operation> --help` prints that operation's request fields and one or more template `--data` values. Reads return structured observations. Writes report whether they were applied and verified, refused, applied but unverified, or left with an unknown outcome. Pass a request that carries authored text with `--data-file <path>`, or `--data-file -` to read it from stdin, so it stays out of argv. Called from a workflow node, a call the forge refused as `rate_limited` without applying anything is waited out and sent once more, so the command can block for up to 65 minutes; any other call answers the refusal, with `retryAt` when the forge reported one, at once. See [Temporary failures and read retries](/reference/forge/#temporary-failures-and-read-retries). `archon forge metadata --data '{"host":"github.com"}' --json` inspects the selected plugin's capabilities without credentials or a forge operation.

`archon forge check --data '{"host":"github.com","operations":["pr.view","pr.merge"]}' --json` answers, before a workflow spends on agents, whether a plugin serves the host, supports every named operation and has a credential. Pass `remote` (a git remote URL) instead of `host` to select the plugin a `resolve` of that remote would, or `repo` (`{"host":…,"path":…}`) to name a repository. A `host` check runs no forge operation; a `remote` or `repo` check whose plugin advertises `pr.view` also makes one read with the credential, a `pr.view` by head that needs pull-request read on the repository, and refuses `authorization` for a credential the forge rejects or that lacks that permission and `not_found` for a repository it cannot see. It exits 1 with a typed reason and, for a reason the operator fixes, a `remedy`. The engine runs it at the start of every run of a pack that declares forge needs. An operation refused as `no_credential` carries the same `remedy` as the check. See [Check forge access before a run spends](/reference/forge/#check-forge-access-before-a-run-spends).

A Bun `script:` node calls these operations through `forge(op, request)` from the `archon:script` module; see [`script types`](#script-types).

See [Forge operations](/reference/forge/) for request shapes, plugin configuration, credentials and audit behavior. The bundled SDLC reference pack reaches the forge only through a plugin that implements every operation it needs. See [Use the forge path in the SDLC reference pack](/reference/forge/#use-the-forge-path-in-the-sdlc-reference-pack).

## Global options

These flags apply to every command, except `--json`, which only a command whose usage shows `[--json]` takes, and `--chat-project-id`, which the `workflow` commands that look up a run or a project take. Command-specific flags are described under their command and in `archon <command> --help`. A command refuses any flag it does not read, before it starts anything: it exits 1 naming the flag, and the flag you probably meant when there is one (`--input` for `--inputs` on `workflow run`).

| Option | Effect |
|--------|--------|
| `--cwd <path>` | Run as if started in this directory (default: the current directory) |
| `--quiet`, `-q` | Log warnings and errors only. This is already the default for every command except `archon serve`; on `workflow run` it also hides progress lines |
| `--verbose`, `-v` | Show debug-level logs on stderr (on stdout for `archon serve`) |
| `--json` | Print one machine-readable JSON document and no logs, on a command whose usage shows `[--json]` |
| `--chat-project-id <id>` | Confine run management to one registered project; see below |
| `--help`, `-h` | Show help, scoped to the command and subcommand you name |
| `--version`, `-V` | Show version information (`-v` also works when it is the only argument) |

`--chat-project-id <registered-project-id>` scopes every run lookup to that project, for example `archon workflow get <run-id> --chat-project-id <id> --json`. A chat assistant without native run tools receives it in its CLI instructions. Every full ID or prefix must match exactly one run in the project before the command reads or changes it; use `/setproject` to change projects. An operator operation, such as `workflow run` or `workflow resume`, refuses the flag: it names its run or project in its own input. Run lists, status, open work and attention list, count and watch use the project, subject to each command's directory check, and reject `--all` or an attention `--project` naming another project. An empty or unregistered scope fails instead of falling back to install-wide queries. The scope comes only from the argument, so the working directory and Archon env files cannot change, clear or supply it; `ARCHON_WORKFLOW_CODEBASE_ID` no longer selects a project. Without the argument, full run IDs keep their install-wide operator behavior and short prefixes resolve from the current project. It scopes run lookup, not process permissions.

### Operator operation input

An operator operation's command (those whose help lists `--data-file`) takes its input either as flags or as JSON with `--data-file <path|->`, from a file or, for `-`, from stdin, never both. The JSON needs no shell quoting. Its keys are the operation's camelCase input names, and each input flag is its key's kebab-case spelling: `baseBranch` is `--base-branch`. A key in its flag spelling is not accepted: it is refused `input_invalid`, exit 2, with a message naming the input key it means.

A command that does not do what was asked says which of two things happened:

| Exit | With `--json` | Meaning |
| --- | --- | --- |
| `1` | `{ "ok": false, "error": "<message>" }` | A usage error: the command line cannot be read as the operation's input, and nothing ran. A failure of Archon's own exits `1` too |
| `2` | `{ "ok": false, "refusal": { "code", "message", ... } }` | The operation refused the call; `code` says why, `input_invalid` for a value its input does not allow |

Without `--json` the message goes to stderr. The usage errors are:

- A flag the call needs is left out, or the rest of a choice it began: `workflow resume --item <key>` without `--project`. The message names the missing flags and ends with the command's usage line, and it comes before any refusal of a malformed value in the same call.
- Input flags and `--data-file` together.
- A file that cannot be read, a `--data-file` that is not JSON, or a document flag's file that is not YAML or JSON.
- A `key=value` flag without `=`, or with a key given twice.
- An integer flag that is not a whole number.
- A flag or a positional the command does not take.

`--data-file` JSON has keys, not flags, so a key missing from it is refused as `input_invalid`, exit `2`.

### Logs

A command's stdout carries only its output, so `archon workflow list --full > out.txt`
captures the listing and nothing else. Engine logs go to stderr, and by default only
warnings and errors appear. `--verbose` (or `LOG_LEVEL=debug`) adds debug logs, still on
stderr. `--json` and `workflow logs` print no logs at all, except the `env.cwd_keys_stripped` record: it is written while env loads, before options apply, so `LOG_LEVEL=debug` still puts it on stderr.

`archon serve` is the exception: its logs are its output, so it logs at `info` (or debug with `--verbose`) on stdout,
as the server does when started directly.

Every log line is masked before it is written: a GitHub token Archon minted or selected (an App
installation token, a per-user token, the token a forge operation uses), a
[stored AI credential](/reference/security/#secrets-handling) Archon has read, and the value of every
environment key of the Archon process named like a secret (ending in `TOKEN`, `KEY`, `SECRET`,
`PASSWORD` or `CREDENTIAL`, and `DATABASE_URL`, `AWS_BEARER_TOKEN_BEDROCK` and
`ANTHROPIC_CUSTOM_HEADERS`, with each header's value) show as `[REDACTED]`. Values shorter than 8 characters are not
masked this way, and neither are workflow inputs (`INPUTS_*`), which
[are not for secrets](/reference/workflow-language/#running-a-workflow-that-declares-inputs). The
credentials in a URL are masked as in operator-facing text: `https://token@host/path` shows
as `https://***@host/path`, and a URL's query as `?***`.

Workflow definition problems, such as deprecated or unknown keys, are reported by
`archon validate workflows`, inline under the workflow in `workflow list`, and on stderr
before `workflow run` starts. A file that fails to load is listed with its error by
`workflow list` and `validate workflows`, and `workflow run` names the error. These problems
are logged only at debug, not for every workflow a command happens to discover. An invalid
value for an optional workflow field (for example a malformed `tags:` block) is dropped with
a warning log, because no other report names it.

## Working directory

The CLI starts from `--cwd`, or the current directory. A subdirectory such as `/repo/packages/cli` resolves to the nearest git repository root, `/repo`. A nested repository resolves as its own codebase; register it with [`project add`](#project-add). Linked worktrees resolve to their registered source codebase: a first registration from a linked worktree records the repository's primary checkout, so every worktree of that repository, including ones created later, resolves to the same project while the run still executes in the worktree it was started from. Registration, and its preview, read the primary checkout's settings, such as `worktree.remote`, as worktree creation for the project does; an in-place `--no-worktree` run can resolve its remote and base branch from its own checkout. When Git cannot name the primary checkout, as for a worktree whose repository was created with `--separate-git-dir`, the worktree's own path is recorded. A project an older version registered at a linked worktree still serves that worktree's siblings, through their shared Git directory, while the registered worktree exists. Once it is removed, Git keeps no link from the row to the repository, so registration matches it by remote: a registered checkout that cannot be found at its path and owns any remote of this checkout, selected or not, refuses registration. A deleted checkout and one on an unmounted volume look the same, so the refusal names every way out: mount the volume and retry; [`project move`](#project-move) to a checkout that stays, normally the primary checkout, when it is this project; or `/remove-project` when it is another project that shares a remote, such as a fork's upstream. With the file store (`store: files`) neither is available: restore a checkout of that project at the registered path instead. A path that cannot be read for another reason is treated as a live checkout. A removed row with no recorded remote cannot be matched, and a repository with no remote registers a second project. Ordinary subdirectories of registered folder projects continue to resolve to the registered folder. An exact folder registration wins over git detection. `project add --folder` retains the supplied directory rather than selecting a surrounding git root. Linked Git worktrees do not inherit a folder registration from the primary checkout. Listing commands do not register projects.

Registering a second clone of an already-registered remote is refused with the registered project's path; use worktrees (`--branch`) for parallel checkouts.

`workflow run` and `workflow try` do not resolve a project from the working directory: `--project` names it, and the run works in that project's registered checkout, including its workflow source, `.archon/config.yaml`, remote and worktree configuration. `--no-worktree` runs in that checkout too, not in the directory the command runs in. To run a workflow from another checkout as it is, use [`workflow try --source`](#workflow-try). An unknown or ambiguous project is refused before anything is recorded:

```bash
archon project list
archon workflow run --workflow investigate --project owner/repo --message "Investigate the failing build"
```

A new project whose name or storage folder is already taken by a different path registers under the first free suffixed name, such as `_local/api-2` or `my-app-2` for a folder project. This also applies to `project add`, by path or by URL. Existing project names and storage stay unchanged, so projects that an older version registered into one storage folder keep sharing it.

When using `--branch`, workflows run inside the worktree directory.

> **Commands and workflows load from the project's checkout at runtime.** A CLI run reads the registered checkout directly from disk, including uncommitted changes, and `workflow dry-run` the directory it runs in. The server uses the registered project's saved checkout path, including an existing local checkout or a subdirectory of it. A new webhook registration creates a managed clone at `~/.archon/workspaces/owner/repo/source/`, or at a suffixed path such as `owner/repo-2/source/` when that project name is taken; commit and push edits from another checkout so that clone can receive them when it syncs. Existing-registration webhook readiness skips sync to preserve local changes. Worktree runs use files in their worktree.

Legacy registrations with a relative stored project path fail with a project-named
error. Repair it by moving the project to its checkout:
`archon project move --project "project-name" --path /absolute/path/to/project`
(or `projectMove` from chat or the API); changing the CLI's working directory does
not repair the stored path. Commands that name another project are not affected.
A successful repair preserves the existing project's identity and history. See
[Stored project path is relative](/reference/troubleshooting/#stored-project-path-is-relative)
for recovery details.

## Environment

On startup, the CLI:

1. Removes from `process.env` every key named in `<cwd>/.env`, `.env.local`, `.env.development` and `.env.production`, whatever its value or source (shell exports and direnv included), except the install-only keys and the [telemetry variables](/reference/configuration/#telemetry), which have their own rule, plus nested Claude Code session markers. It prints nothing about it; `archon doctor` names the stripped keys, and `LOG_LEVEL=debug` shows an `env.cwd_keys_stripped` record on every command that loads its env. This keeps project API keys from overriding subscription auth, which would bill the API, and from overriding Archon's own environment.
2. Loads `~/.archon/.env` (home scope) with `override: true`.
3. Loads `<cwd>/.archon/.env` (project scope), which overrides home scope except for `GH_CONFIG_DIR`, inherited workflow identity, and telemetry values that would turn [telemetry](/reference/configuration/#telemetry) on or change where it goes. The CLI keeps the home-scope `GH_CONFIG_DIR`, including its absence; inside a workflow, and in the start-time forge check of a pack that declares `forge:`, an inherited login directory takes precedence over both files. See [forge configuration](/reference/forge/#plugin-configuration). Steps 2 and 3 print `[archon] loaded N keys …` only when `ARCHON_VERBOSE_BOOT=1` or `LOG_LEVEL` is `debug` or `trace`.

A detached run's child process restores Archon's install-context keys (`TOKEN_ENCRYPTION_KEY`, `ARCHON_HOME`, `ARCHON_INSTALL_HOME`, `ARCHON_DOCKER`, `WORKSPACE_PATH`, `HOME` and `USERPROFILE`) from the trusted detached config, never from the project `.env`.

`<cwd>/.env` is never loaded; it belongs to the target project. Put install credentials such as `GH_TOKEN` in `~/.archon/.env`, which passes through to AI subprocesses. See [target repo env isolation](/reference/security/#target-repo-env-isolation) and [`.env` file locations](/reference/configuration/#env-file-locations).

## Database

Without `DATABASE_URL`, the CLI uses SQLite at `~/.archon/archon.db`, created on first run. With `DATABASE_URL` it uses PostgreSQL. See [Database](/reference/database/).
