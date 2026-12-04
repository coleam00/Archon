---
title: CLI Reference
description: One card per Archon command, with its synopsis, flags, examples, and the output and exit codes scripts rely on.
category: reference
area: cli
audience: [user]
status: current
sidebar:
  order: 3
---

This page has one card per command: what it does, its synopsis, flags and an example. `archon <command> --help` prints the same flags. Flags every command takes are under [Global options](#global-options).

## Before you start

Install Archon and add a provider; see the [Quickstart](/getting-started/quick-start/). From a source checkout, run `bun link` inside `packages/cli` to put `archon` on your PATH; see [Installation](/getting-started/installation/#from-source).

Most `workflow` subcommands, `validate` and `complete` need a git repository (a subdirectory resolves to its root) or a registered [folder project](/guides/multi-repo-projects/); see [Working directory](#working-directory). `setup --scope project` needs a git repository. Other commands, and these `workflow` forms, run anywhere:

- `attention`, `notice`, `test`, `types`, `wake`, `signal`
- `cleanup --retention` and `cleanup --orphans`
- `get`, `logs`, `artifacts` and `wait` given a full run id
- the `--item-of` forms of `runs`, `link`, `merged`, `landing`, `change`, `title` and `priority`, and `result --project-of`

## Setup and maintenance

### `setup`

Interactive wizard for credentials, providers and the default assistant. It merges into one Archon-owned env file, backing it up first, and never writes the project's `<cwd>/.env`.

```bash
archon setup [--scope home|project] [--providers <ids>] [--force] [--spawn]
```

| Flag | Meaning |
| --- | --- |
| `--scope home\|project` | `home` (default) writes `~/.archon/.env`. `project` writes `<repo-root>/.archon/.env`, which overrides home scope, and needs a git repository. |
| `--providers <ids>` | Comma-separated maintained providers (`claude`, `codex`, `pi`) to add, skipping the question. An empty value selects none. Overrides `ARCHON_PROVIDERS`. |
| `--force` | Replace the target file instead of merging. A backup is still written. |
| `--spawn` | Open the wizard in a new terminal window. |

```bash
archon setup --providers claude,codex
```

- Setup never picks a provider for you. Selecting none installs nothing.
- GitHub takes a personal access token or a [GitHub App](/adapters/github-app-setup/). Conflicting GitHub credentials in the other scope stop setup, naming that file.
- The default assistant and chat model go to `~/.archon/config.yaml`, as [`archon ai default`](#ai) writes them.

### `doctor`

Check the install: providers, the default assistant's login, connected AI credentials, the database, workspace, workflow files, GitHub App configuration and adapter tokens.

```bash
archon doctor
```

Exit codes: 0 when every check passes or is skipped, 1 when any check fails. A warning does not change the exit code.

- A workflow that needs a default provider when none is set fails, naming `archon ai default <provider>`. A stale maintained plugin fails, naming the reinstall command.
- Doctor does not check forge access; [`archon forge check`](/reference/forge/#check-forge-access-before-a-run-spends) does.

### `home status`

Show the Archon home's disk use per project and kind of file, and what the next [run-file retention](/reference/configuration/#run-file-retention) pass frees. Read-only; safe on a live install.

```bash
archon home status [--json]
```

Exit codes: 0 for a complete report; 1 when a path could not be read (those rows print as incomplete) or the store cannot be opened.

- Each project row (`source`, `artifacts`, `logs`, `worktrees`, `other`) splits into `held`, `eligible` (what retention frees), `orphan` (files of runs with no row) and `recent` (unrecorded files from the last 6 hours).
- Worktrees are never eligible; [`isolation cleanup`](#isolation-cleanup-days) owns them. With PostgreSQL or `retention.days: false`, nothing is eligible. The database file never shrinks; see [reclaiming space](/reference/database/#reclaiming-space).
- `archon workflow cleanup --retention --yes` frees the eligible bytes.

### `provider add`

Add or replace maintained providers from the matching Archon release. It connects your agent CLI or SDK; it does not install it.

```bash
archon provider add <id...>
```

```bash
archon provider add claude codex pi
```

- Accepts only `claude`, `codex` and `pi`, pinned to the CLI's version and checksum-verified. Run it again after upgrading Archon.
- Source checkouts and Docker run these providers from source and refuse this command.
- Remove one with `archon plugin remove coleam00/Archon/plugins/provider-<id>`.

### `plugin`

Add and manage plugins published on GitHub: forge, provider and chat plugins, and workflow packs. A plugin id is `owner/repo[/path]`, the directory holding its `archon-plugin.json`. A version is a tag.

```bash
archon plugin add <owner/repo[/path][@tag]>
archon plugin update <id>[@tag]
archon plugin remove <id>
archon plugin copy <id>
archon plugin list
```

| Verb | Does |
| --- | --- |
| `add` | Install. Without `@tag`, a workflow pack installs the default branch head, other plugins their latest release. Refuses an installed plugin. |
| `update` | Reinstall at a tag or the latest, and write a fresh receipt. Also repairs a broken receipt. |
| `remove` | Delete the receipt and the files it installed. |
| `copy` | Copy an installed workflow pack to `.archon/workflows/<name>/`, refusing when it exists. The copy is yours; `update` and `remove` skip it. |
| `list` | One row per receipt: id, kind, tag, commit, Archon range, and a forge plugin's executable. |

`install` is a deprecated alias.

```bash
archon plugin add coleam00/Archon/plugins/forge-github
```

- Every check, including `compatibility.archon`, runs before installed files change.
- `add` refuses while any receipt is unusable; run `update <id>` or `remove <id>` on it first.
- A workflow pack installs whole at one commit. A symlink, submodule, escaping path, missing entrypoint, or another installed pack with the same owner and name refuses it. Private repositories cannot be installed. Entrypoints run as `owner/plugin:entrypoint`; see [Installed workflow packs](/guides/global-workflows/#installed-workflow-packs).
- Provider plugins register on the next CLI invocation, chat plugins on the next server restart; see [publishing plugins](/guides/publishing-plugins/#provider-plugins) and [Forge operations](/reference/forge/#install-the-github-plugin).

### `skill add [path]`

Install the bundled `archon-cli` skill into `.claude/skills/archon-cli/` and `.agents/skills/archon-cli/` of the current directory or `path`. It overwrites both so they match the binary, and removes the retired `archon` and `manage-run` skill folders. `archon setup` also runs it.

```bash
archon skill add [path] [--pack <id>]
```

| Flag | Meaning |
| --- | --- |
| `--pack <id>` | Install the skill an installed workflow pack ships instead, under the name its manifest declares. |

```bash
archon skill add --pack acme/tools/packs/review-kit
```

`install` is a deprecated alias for `add`.

With `--pack`, it copies the folder the pack's manifest names (`"skill": { "name": "review-kit", "path": "skill" }`) into both skill roots, marked with a `.archon-pack` file; a rerun replaces both whole. It exits 1 and writes nothing when the pack is not an installed workflow pack, declares no skill or no `SKILL.md`, clashes with another pack's skill name, finds a destination folder it did not install, or another `archon plugin` command holds the lock. A pack skill is for your own agent; it does not change which skills a workflow node gets.

### `serve`

Start the web UI server in the foreground.

```bash
archon serve [--port <port>] [--download-only]
```

| Flag | Meaning |
| --- | --- |
| `--port <port>` | Port to bind, 1 to 65535. Default 3090. |
| `--download-only` | Download the server and web UI without starting it. Binary installs only. |

- A binary install downloads and checksum-verifies the server and web UI on first run, caching them under `~/.archon/`. A failed download exits 1; retry with `--download-only`.
- A source checkout serves `packages/web/dist`. Run `bun run build:web` first; a missing build stops the command.
- The server starts [trigger bindings](/guides/workflow-triggers/) for `ARCHON_TRIGGER_HOST`, or the machine's host name, the default [`pack bindings`](#pack-bindings) writes. Set it when the host name is unstable or machines share a database.

### `version`

Show version, platform, build type, database and Archon commit (omitted when unknown). `--version` and `-V` do the same.

```bash
archon version
```

### `telemetry`

```bash
archon telemetry status | reset | no-match
```

| Subcommand | Does |
| --- | --- |
| `status` | Show whether anonymous telemetry is on, the opt-out reason, the install UUID and the PostHog host. Confirms an opt-out such as `DO_NOT_TRACK=1`. |
| `reset` | Rotate the anonymous install UUID in `ARCHON_HOME/telemetry-id`. Exits 1 when the file cannot be written. |
| `no-match` | Record an agent's decision that the user asked for work and no workflow fits. Respects opt-out and launches nothing. |

## Workflows

### `workflow list [name]`

List the workflows available in the project, or show one by name. Discovery covers `.archon/workflows/`, `~/.archon/workflows/` and bundled defaults; see [Global Workflows](/guides/global-workflows/).

```bash
archon workflow list [name] [--full] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--full` | Return exact descriptions instead of the 160-character preview. |

```bash
archon workflow list archon-review --full --json
```

- `name` resolves as a run does ([Workflow name matching](#workflow-name-matching)); without an exact match it fails with suggestions, exit 1.
- `--json` prints `{ "workflows": [...], "errors": [...] }`, or `{ "ok": false, "error", "errors" }` on a failed lookup. When `descriptionTruncated` is `true`, fetch the full description before choosing. `parseWarnings` lists [unknown or deprecated keys](/reference/workflow-language/#unknown-keys-are-reported-not-rejected).

### `workflow test`

Replay the dry-run fixtures declared beside a workflow, in `fixtures/<name>.stubs.yaml`. It never creates a run or contacts a provider. [Build your first workflow](/getting-started/first-workflow/#keep-the-routes-as-fixtures) shows how to write fixtures.

```bash
archon workflow test [<name>|<folder>|<path>] [--json]
```

```bash
archon workflow test                                   # every fixture in the repository
archon workflow test proactive-issue-investigation     # one workflow
archon workflow test .archon/workflows/examples        # a folder or pack
```

Exit codes: 0 when every fixture passes, or none are declared; 1 when a fixture fails, a workflow does not load, or a named target has no fixtures.

A relative path resolves from the invoking directory before the repository root. Every fixture key other than `fixture` and `exec-code` is a node stub, as `workflow run --dry-run --stubs` takes.

| Key | Meaning |
| --- | --- |
| `fixture.expect` | `completed` (default), `failed`, `paused` or `cancelled` |
| `fixture.authored` | Expected authored outcome: `succeeded`, `failed`, or a named outcome's value |
| `fixture.fail-node` | Required with `expect: failed`: a node id, or the exact list of failed nodes |
| `fixture.reached` | Nodes that must complete or be stubbed |
| `fixture.inputs` | Values for the workflow's declared inputs |
| `fixture.resolved-text-contains` | Map of node id to text that must appear in its resolved text |
| `fixture.iteration-stubs` | Map of node id to outputs chosen by loop iteration; the last entry repeats |
| `exec-code` | `true` runs unstubbed `bash:`/`script:` bodies and loop `until_bash` probes in a scratch worktree of `HEAD` |

- `iteration-stubs` selects by the innermost loop's iteration; see [dry-run loop fixtures](/guides/loop-nodes/#dry-run-loop-fixtures).
- The scratch worktree is not a sandbox. Executable fixtures get the environment of [executable dry runs](#deterministic-dry-run).
- A failed fixture prints a per-node `trace:`.
- `--json` prints `{ results, passed, failed, errors }`. A result may carry `nodeFailures: [{ nodeId, reason }]`, `failureReason`, and, when failed, `trace: [{ nodeId, nodeType, state, iteration?, reason? }]`.

### `workflow types`

Generate TypeScript from the nodes' [`output_format`](/reference/workflow-language/#typescript-for-output_format): each node's output type (`NodeOutput<'<workflow>', '<node>'>`) and every `enum`'s values (`OUTPUT_ENUMS`).

```bash
archon workflow types <name|folder|path> [--out <file>] [--check] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--out <file>` | The file to write, relative to the invoking directory. Required for a single workflow; a pack defaults to `<pack>/.shared/outputs.generated.ts`. |
| `--check` | Write nothing; exit 1 naming the file when it is missing or stale. CRLF line endings count as LF. |

```bash
archon workflow types my-pack --check
archon workflow types .archon/workflows/examples/proactive-issue-investigation.yaml --out src/investigation.gen.ts
```

- A name resolves only in the project's `.archon/workflows/`; bundled, global and installed workflows are not targets. A file path can be anywhere.
- It exits 1 without writing when a workflow does not load, no node declares `output_format`, or a schema uses an unsupported keyword (the error names workflow, node and keyword).
- `--json` prints `{ ok, path, status, workflows, nodes }`; `status` is `written`, `unchanged`, `current` or `stale`.

### `script types`

Print the TypeScript declaration of `archon:script`, the module Archon provides to every Bun `script:` node, so an editor or `tsc` checks a pack's scripts with no `node_modules`. See [The script API](/guides/script-nodes/#the-script-api).

```bash
archon script types [--out <file>] [--check] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--out <file>` | Write to this file, relative to the invoking directory, instead of stdout. |
| `--check` | Write nothing; exit 1 naming the file when it is missing or stale. Needs `--out`. |

```bash
archon script types --out types/archon-script.d.ts
```

`--json` (needs `--out`) prints `{ ok, path, status }`; `status` is `written`, `unchanged`, `current` or `stale`. The declaration matches the Archon that wrote it: write it again after an upgrade.

### `script preload`

Write the preload file that provides `archon:script`, so a workflow script or its tests run outside a run.

```bash
archon script preload --out <file> [--check] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--out <file>` | The file to write, relative to the invoking directory. Required. |
| `--check` | Write nothing; exit 1 naming the file when it is missing or stale. |

```bash
archon script preload --out test/archon-script.preload.ts
bun --preload ./test/archon-script.preload.ts scripts/triage.ts
```

`--json` prints `{ ok, path, status }`, as `script types` does. The file uses LF line endings and matches the Archon that wrote it: write it again after an upgrade.


### `workflow run <name> [message]`

Start a workflow run. The optional message reaches the workflow as `$ARGUMENTS`. With no name, `--supersedes <run-id>` starts that run again from its record.

```bash
archon workflow run <name> [message] [--item <key>] [--input <name>=<value>]... [--json]
archon workflow run --supersedes <run-id>
```

| Flag | Meaning |
| --- | --- |
| `--item <key>` | The [item](#items) this fresh run belongs to. Without it, `--adopt` and `--supersedes` runs belong to the item of the run they continue. |
| `--input <name>=<value>` | Supply one declared input. Repeat per input. Splits on the first `=`; `name=` is an empty string. |
| `--input-file <name>=<path>` | Supply one declared input from a file's exact contents. Relative paths resolve from `--cwd`. Use it for large values (Linux caps one argument at 128 KiB). |
| `--branch`, `-b <name>` | Run in a worktree on this branch, reusing an existing one. See [Where the run executes](#where-the-run-executes). |
| `--from`, `--from-branch <ref>` | Start point for a new worktree. Does not change the PR target. |
| `--base <branch>` | Base for this run: both the worktree start point and the PR target (`$BASE_BRANCH`). The branch must exist on the remote. See [Base branch precedence](#base-branch-precedence). |
| `--base-branch <name>` | Set the project's base branch when this run registers the project. Omit to follow the remote default. |
| `--no-worktree` | Run in the live checkout, without isolation. |
| `--folder` | Register the directory, git or not, as a folder project and run in place. |
| `--container` | Run a folder project in an overlay-isolated Docker container. See [Container isolation](/guides/container-isolation/). |
| `--project <id\|name>` | Bind the run to a registered repository (see `archon project list`). Folder projects are not supported. |
| `--workflow-source <path>` | Read the workflow, its commands and scripts from this checkout root or pack folder instead of `--cwd`. See [Running a workflow from another checkout](#running-a-workflow-from-another-checkout). |
| `--model <name>=<spec>` | Rebind `small`, `medium`, `large` or an `@alias` for this run. Repeat per binding. A prefix such as `codex/` picks the agent; another `vendor/model` picks Pi. |
| `--config <path>` | Load a sparse YAML config layer for this run. See [Per-run config files](#per-run-config-files). |
| `--config-from-run <run-id>` | Use the config layer another run started with. Exclusive with `--config`. |
| `--adopt <run-id>` | Start in a terminal run's exact worktree or branch. See [Continuing an existing estate](#continuing-an-existing-estate). |
| `--supersedes <run-id>` | Record that this run replaces a terminal run, in a fresh estate. Named the same workflow, it starts from that run's recorded inputs; each `--input` replaces the one it names. |
| `--detach` | Start in a background child and return once the run exists. |
| `--no-wait` | Refuse instead of waiting as `pending` for a full `resource:`, another run of the workflow on the same item, the [install hold](#hold), or the [run limit](/reference/configuration/#run-limit). |
| `--conversation-id <id>` | Correlation id for the run's messages. Creates no conversation. |
| `--dry-run`, `--stubs`, `--stubs-init`, `--default-stubs`, `--exec-code`, `--pause-at-gates` | Simulate the run. See [Deterministic dry-run](#deterministic-dry-run). |

```bash
archon workflow run archon-triage --item issue-42 --input issue=42
archon workflow run archon-plan --cwd /path/to/repo --item issue-42 --input issue=42 \
  --model large=openai/gpt-5.6
archon workflow run archon-plan --item issue-42 --input issue=42 \
  --config ./config.minimax.yaml --model large=openai/gpt-5.6
archon workflow run archon-land --item issue-42 --input issue=42 --branch feature-auth
archon workflow run archon-triage --item issue-42 --input issue=42 --detach --json
```

Refusals you will hit, all before any worktree or AI cost:

- A missing required input, an undeclared input name, an unreadable `--input-file`, or one name given by both `--input` and `--input-file`.
- `--branch`, `--from` or `--base` with `--no-worktree`, `--folder`, or a workflow that pins `worktree.enabled: false`. `--no-worktree` with a workflow that pins `worktree.enabled: true`.
- `--adopt` with `--branch`, `--from`, `--base` or `--no-worktree`: adoption picks its own checkout.
- `--project` with `--folder`, `--base-branch` or `--dry-run`. `--base-branch` with `--adopt`, `--supersedes` or `--dry-run`.
- `--workflow-source` with `--container`.
- The nameless `--supersedes` form with `--input`, `--input-file`, `--workflow-source`, `--adopt`, `--from`, `--from-branch` or `--detach`. Name the workflow to pass them.
- Continuations (`resume`, `approve`, `reject`, `respond`, `answer`) refuse `--input`, `--input-file`, `--model` and `--base`: a run keeps what it started with.

**Output.**

- Progress goes to stderr; `--quiet` hides it. Warnings about [unknown YAML keys](/reference/workflow-language/#unknown-keys-are-reported-not-rejected) go to stderr even under `--json`.
- The start output names the run's JSONL transcript path; read it with [`workflow logs`](#workflow-logs).
- A finished foreground run prints its recorded cost and tokens, labelled `Usage (recorded totals; completeness unknown)`. A value the provider did not report prints `unknown`.
- A start this run's end caused that was refused prints under `Next stage not started:`. The item is then [stopped](/guides/workflow-triggers/#when-nothing-follows-a-run).

**JSON.** Only `--detach --json` and `--dry-run --json` print one parseable document; a foreground `run --json` still prints progress to stdout. The detach acknowledgement is `{ ok, action: "run", detached, runId, workflow, branch, conversationId, transcriptPath, logPath }`.

**Handoff.** If another process takes ownership before the command returns, it prints `Workflow execution handed off. Observed status: <status>.` and no usage. Exit 0 then means it did not see `failed` or `cancelled`, not that the run completed. Use [`workflow wait`](#workflow-wait) and [`workflow get`](#workflow-get).

**Detach.** Refusals decidable at launch are the command's result, for example a workflow that declares `returns.asks` or an unsupplied [`result_of` input](/reference/workflow-language/#reading-an-earlier-runs-result) started without `--item`. Failures the child meets later are recorded on the run; read them with `workflow get <run-id>`.

Exit codes: 0 completed, paused, or handed off without an observed failure; 1 refused or failed.

#### Where the run executes

By default a run:

- creates a worktree on a generated branch, `archon/task-<workflow>-<run id>`;
- registers the codebase on first use in a git repository;
- reads its workflows, commands, scripts and `.archon/config.yaml` from the base branch as fetched now, with the launch checkout's uncommitted and gitignored files on top, and cuts the worktree from that commit. A file changed both locally and on the base branch refuses the run. See [Where a run reads `.archon/config.yaml`](/reference/configuration/#where-a-run-reads-archonconfigyaml).

With `--branch <name>`:

- Archon reuses a healthy worktree registered for that project and branch, else a usable checkout at the target path (`~/.archon/workspaces/<owner>/<repo>/worktrees/<name>/`, or `worktree.path`). It does not advance a reused checkout. A checkout on another branch or a detached HEAD is refused.
- If another path holds the branch, the run fails with `branch_checked_out`, naming the holder. Check that no live run needs it, then `git -C <holder-path> switch --detach` or remove it.
- An existing branch is checked out at its head, never reset to the base. A local branch that diverged from its remote is refused. To start fresh, delete the branch or pick another name.
- `--from` on a new worktree is refused when the branch already exists. On a reused worktree, `--from` must already be in its history, or the run is refused and nothing changes.
- A worktree created for a named branch is kept when the run ends; [`isolation cleanup --merged`](#isolation-cleanup-days) removes it.

#### Per-run config files

A run config is a sparse YAML file you pass with `--config` for one fresh run. It does not change `.archon/config.yaml`. Its values override persistent config and user AI preferences; each `--model` flag then replaces only the binding it names.

```yaml
# config.minimax.yaml
tiers:
  large: { provider: pi, model: minimax/MiniMax-M3 }
env:
  BENCH_MODE: "1"
```

A run records its resolved AI configuration at start. Resume and continuation reuse that record even after config changes; credentials are checked fresh. `--detach` seals the layer before the child starts, so later edits do not affect that launch. A fresh start on an item with neither `--config` nor `--config-from-run` uses the config the item's latest run started with. `--adopt` inherits the adopted run's AI record and refuses `--model` and AI keys in `--config`. See [Run-scoped configuration](/reference/configuration/#run-scoped-configuration) for the supported keys.

#### Running a workflow from another checkout

`--cwd` is what the run acts on. `--workflow-source` is where the workflow is read from. Use it to run an uncommitted workflow against another checkout:

```bash
archon workflow run archon-build \
  --workflow-source ~/dev/archon \
  --cwd ~/checkouts/archon-target \
  --item issue-42 --input issue=42
```

- `<path>` is a directory containing `.archon/`, or [a pack folder](#a-pack-folder-as-the-source). It is read as it is, not from a base branch.
- The named workflow must resolve from `<path>/.archon/workflows`, or the run is refused. Archon never runs a bundled, global or installed workflow of the same name in its place. Commands, scripts and children may still resolve from home or bundled sources.
- `.archon/config.yaml` still comes from `--cwd`.
- Fresh runs only. Every run freezes its workflow source at start, so a resume runs what it began with and needs no source path. Start a new run to pick up edits.

For where the frozen capture lives, see [A run's files on disk](/reference/database/#a-runs-files-on-disk).

#### A pack folder as the source

When `--workflow-source` points at a directory whose `archon-plugin.json` has `"kind": "workflow-pack"`, Archon reads it as a project pack named by the manifest `name`, as if it sat at `.archon/workflows/<name>/`:

```bash
archon workflow run review --workflow-source ~/dev/review-kit --cwd ~/checkouts/widgets "review the change"
```

- Workflows run by their YAML `name:`. An installed copy of the same pack keeps its qualified name and is not changed; the run prints which copy it loaded.
- [Pack settings](/reference/workflow-language/#pack-settings) come from `.archon/packs/<name>.yaml`, or `.archon/packs/<owner>.<name>.yaml` when the manifest declares `owner`.
- A folder that also holds `.archon/workflows/<name>/`, or has an invalid manifest, reports a load error for that pack.

#### Deterministic dry-run

`--dry-run` simulates DAG routing, joins, loops, `when:`, output fields and variable substitution in memory. It creates no run, worktree, session or provider request. It reads definitions as a real start does and refuses what a start refuses. Inputs resolve as in a real run. It validates engine wiring, not model reasoning.

| Flag | Meaning |
| --- | --- |
| `--stubs <path>` | YAML map of node id to output. Relative to `--cwd`. |
| `--stubs-init <path>` | Write a stub scaffold for the expanded workflow and exit. Refuses to overwrite. Not with `--stubs` or `--default-stubs`. |
| `--default-stubs` | Fill reachable AI, bash and script nodes you did not stub with schema-valid placeholders. |
| `--exec-code` | Run trusted unstubbed `bash:`/`script:` bodies and `until_bash` probes locally. Off by default; can cause side effects. |
| `--pause-at-gates` | Stop at deprecated `approval:` gates instead of auto-approving them. |

`archon-triage` has one node, `triage`. Its stub must match the node's `output_format` plus the `asks` field the engine adds:

```bash
cat > stubs.yaml <<'YAML'
triage:
  outcome: plan
  summary: Needs a plan; the export job times out on large tables.
  report: /tmp/triage.md
  asks: []
YAML

archon workflow run archon-triage --cwd /path/to/repo \
  --dry-run --stubs stubs.yaml --input issue=42

# One JSON document, safe to pipe
archon workflow run archon-triage --cwd /path/to/repo \
  --dry-run --stubs stubs.yaml --input issue=42 --json | jq '.outcome, .completedOutcome'
```

For a larger workflow, generate the scaffold and edit the values that drive the path you want:

```bash
archon workflow run archon-review --cwd /path/to/repo --input issue=42 \
  --dry-run --stubs-init stubs.yaml     # nodes: code, tests, verdict
archon workflow run archon-review --cwd /path/to/repo --input issue=42 \
  --dry-run --stubs stubs.yaml
```

Rules:

- Coverage is strict. A reachable AI, bash or script node without a stub fails and is listed in `missingStubs`, unless it is a `trigger_rule: all_done` join (listed in `toleratedMissingStubs` too).
- A string stub is output text; with `output_format` it must be one JSON document. Objects, arrays, numbers, booleans and `null` are structured output.
- Included nodes use flattened ids, `<include-id>__<node-id>`. Loop body nodes keep bare ids.
- The scaffold omits runtime `workflow:` nodes. Each reached one needs an authored stub; a `fan_out:` needs an array with one result per item. `--default-stubs` never fills these. `include:` with `fan_out:` is unsupported.
- An [attention wait](/reference/workflow-language/#attention-waits) pauses the simulation unless a stub answers it, for example `review: { decision: approve, text: "" }`.
- Stubs for unknown or unreachable nodes are listed in `unusedStubs`.
- `--exec-code` gives bodies a throwaway `$ARTIFACTS_DIR` and `$STATE_DIR` under `~/.archon/temp/`.
- Refuses `--branch`, `--from`, `--base`, `--no-worktree`, `--folder`, `--container` and `--detach`.

**Result.** The trace lists each node as completed, stubbed, skipped, failed or paused, and for AI nodes the provider and model with where each came from (`resolution` in JSON). `outcome` is the simulation result (`completed`, `failed`, `paused`, `cancelled`). `completedOutcome` is the outcome the run would complete with, set only from a stub or executed output, never a placeholder. `authoredOutcome` carries only the boolean form. `--stubs-init --json` prints `{ workflow, stubsPath, nodeCount }`.

Exit codes: 1 when the simulation fails or a flag is refused, else 0.

For fixture-based tests, see [`workflow test`](#workflow-test).

#### Base branch precedence

"Base branch" is both the worktree start point and the PR target (`$BASE_BRANCH`). Highest first:

| Precedence | Source | Scope |
| --- | --- | --- |
| 1 | `--base <branch>` | one run |
| 2 | The item's [landing branch](#workflow-landing), else that of the nearest item it is `part_of` | every fresh run on the item |
| 3 | `worktree.baseBranch` in `.archon/config.yaml` | the repo |
| 4 | The registered codebase's stored default branch | the repo |
| 5 | The remote's live HEAD; with no remote, the checked-out branch | the repo |

- Archon never guesses `main`. Level 5 needs a reachable remote with a known HEAD. A detached HEAD with no level set is refused. A landing branch needs a remote.
- `--from` overrides only the start point, so `--from origin/release/2.0 --base dev` branches off `release/2.0` and opens the PR against `dev`. `--from` goes to `git worktree add` verbatim; pass a remote ref when the local copy may be stale.
- `--base` and a landing branch are refused where no worktree is cut: `--no-worktree`, folder projects, and workflows pinning `worktree.enabled: false`.
- A reused worktree keeps its start point; `--base` then changes only the PR target, with a warning.
- A continuation keeps the base it started with and refuses `--base`.
- An isolated child (`isolation: worktree`) resolves its own base from levels 3 to 5. A shared-checkout child inherits the parent's `$BASE_BRANCH`. See [Choosing the child's checkout](/reference/workflow-language/#choosing-the-childs-checkout-with-isolation).

To clear a stale stored branch, see [Troubleshooting](/reference/troubleshooting/#project-base-branch-points-at-an-old-local-branch).

#### Continuing an existing estate

To keep working on an existing branch or pull request, pass `--adopt <run-id>`. Archon reuses the prior run's worktree as it is, or a checkout already holding its branch, or creates one on that exact local branch. It does not fetch or reset; update the branch first if the remote moved. The new run gets `$ADOPTED_RUN_DIR` and inherits the prior run's AI config.

`--adopt` and `--supersedes` accept a unique run-id prefix within the launch project. An ambiguous prefix fails with the candidates.

#### Workflow name matching

Workflow names are exact and case-sensitive: `archon-review`, not `review` or `Archon-Review`. Installed names such as `owner/plugin:entrypoint` match exactly too. On a miss, the error suggests close names without picking one.

### `workflow status`

Show the current project's active runs (running and paused). Use `workflow runs` for every status.

```bash
archon workflow status [--all] [--lost] [--verbose] [--events] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--all` | Active runs across the install. Refused under [`--chat-project-id`](#global-options). |
| `--lost` | Only runs whose owner reads `unreachable`. `--all --lost` is the install-wide check after a crash. |
| `--verbose` | Add a per-node summary for each run. |
| `--events` | With `--json --verbose`: raw event rows instead of node summaries. |

```bash
archon workflow status --all --lost
```

Each run shows its latest [notice](#workflow-notice) (`notice` in JSON), `active_nodes` (started, not yet finished), and:

- for a `running` run, its `owner`: `reachable`, `unreachable` or `unknown`. An owner on another host is `unknown`. A hung process also reads `unreachable`, so check before [`workflow abandon`](#workflow-abandon);
- tool calls overdue past the [attention threshold](/reference/configuration/#workflow-attention-and-continuation-settings) (default 30 minutes), as `attention` in JSON.

While the [install hold](#hold) is set, the output starts with who set it and lists held starts. JSON always carries `hold` (`{ setBy, setAt }` or null), `heldStarts`, `ownerFilter` (`"unreachable"` with `--lost`, else null) and `scopeFallback`.

From an unregistered git checkout, it shows install-wide runs and says so (`scopeFallback: true`). An unregistered non-git directory is refused.

### `workflow runs`

List recent runs of every status for the current project.

```bash
archon workflow runs [--all] [--status <status>] [--limit <n>] [--open] [--throughput] [--verbose] [--json]
archon workflow runs --item <key> [--json]
archon workflow runs --item-of <run-id> [--json]
```

| Flag | Meaning |
| --- | --- |
| `--all` | List across all projects. |
| `--status <status>` | One of `pending`, `running`, `completed`, `failed`, `cancelled`, `paused`. |
| `--limit <n>` | Rows to show. Default 20. |
| `--open` | The open-work inbox: failed runs no later run adopted or superseded, leaving out items whose [end](#workflow-end) holds. Not with `--status`. |
| `--throughput` | Add output tokens per second per run, and an aggregate by provider and model across the listed runs only. |
| `--verbose` | With `--json`: add each run's `nodes` and `attention`. |
| `--item <key>` | Read one [item](#items) in this project instead of listing. Ignores the other filters. |
| `--item-of <run-id>` | Read the item a run belongs to (its top-level run's item), from any directory. Not with `--item`. |

```bash
archon workflow runs --open
archon workflow runs --item issue-42
archon workflow runs --status failed --limit 50 --json
```

- Rows show 8-character run ids. Commands that take a `<run-id>` accept a unique prefix from the project directory; use the full id for runs of other projects.
- A run on an item shows the item key; JSON adds `item: { project, key }`. A `workflow:` sub-run shows none.
- JSON rows carry `active_nodes` as in `workflow status`.
- `--json --verbose` adds `nodes` (every declared node in order, `pending` until reached) and `attention`: null, or an object whose `kind` is `terminal`, `awaiting_response`, `attention`, `usage_limit`, `blocked_on_child`, `blocked_on_children`, `stalled_tool_calls` or `unreadable`.
- From an unregistered git checkout, it lists install-wide runs and says so (`scopeFallback: true`). A run launched with `--project` from a separate clone does not show from that clone; use `workflow get <full-run-id>`.
- An unsupported stored status fails the whole list with the run id rather than dropping the row.
- `--json` errors print `{ "ok": false, "error" }`, exit 1.

**`--item` read.** Prints what is recorded on the item:

- its merge, work order state, dependencies, landing branch and priority;
- its runs, starts waiting to start (request id, place in queue, what will admit them), refused starts and start limits;
- its [links](#workflow-link), open questions and asks, and the answers and [rulings](#workflow-rule) given. A sub-run is not listed; its questions name its own run id.

An unknown key exits 1 with `{ "ok": false, "error": "not_found", "item", "refused" }`; `refused` lists starts refused before any start made the item. `--item-of` exits 1 for a run on no item, and backs the `archon:script` [`item()`](/reference/workflow-language/#reading-the-item-a-run-belongs-to) export. For what an item is, see [Items, stages and bindings](/guides/items-and-stages/#an-item).

<details><summary>JSON output of <code>--item</code></summary>

`{ item, standing, runs, queued, skipped, hold, held, runLimit, startLimits, waits, questions, answers, links, merged, landing, priority, ended, workOrder, dependsOn, degraded }`

- `standing` is `{ runId, state, pack }`, derived on each read; `state` is one of `running`, `waiting`, `queued`, `done`, `resting`, `failed`, `stopped`.
- Each run carries `awaitingExecution`: null, or `{ requestId, hostId, state, executor }`. At `state: "unowned"` nothing is running the start; run it once with `archon trigger execute <requestId> --host <hostId>`.
- A queued start's `blockedBy` names an unreadable request ahead of it; withdraw it with `archon trigger withdraw <request-id>`.
- `questions` are attention items as `workflow attention --json` lists them. `answers` have `kind` `attention`, `gate`, `ruling`, `ask` or `asks_settled`.
- `degraded` lists parts that could not be read, each with a `reason` such as `run_unreadable` or `landing_unresolved`. The rest still reads.

</details>

### `workflow get`

Show one run by id, whatever its status.

```bash
archon workflow get <run-id> [--verbose] [--throughput] [--json [--verbose [--events]]]
```

| Flag | Meaning |
| --- | --- |
| `--verbose` | Add the per-node summary, session ids and, for a run that looped, a `Rounds:` block. With `--json`: a `nodes` array and `loop_rounds`. |
| `--throughput` | Add effective output throughput (output tokens per second of agent execution) per agent attempt, per model and for the run. |
| `--events` | With `--json --verbose`: return raw `events` rows instead of `nodes`. |

```bash
archon workflow get 3f2a --json --verbose
```

`<run-id>` may be a short prefix from `workflow runs` inside the project; a full id works anywhere.

Exit codes: 0 found, 1 not found (`error: "not_found"`) or the run's events could not be read (`error: "workflow_events_unavailable"`).

The output reports three separate facts:

- **Status**: `pending`, `running`, `paused`, `completed`, `failed` or `cancelled`. It decides resume, cancel, filters and the exit code of a foreground `workflow run`.
- **Outcome**: what a completed run declared through `returns.outcome`. JSON field `completed_outcome` (null when none). `completed` with outcome `failed` means the run finished but judged the work unsuccessful.
- **Reason**: up to two lines on why an ended run needs a look: the failed outcome's text, or the first failed node's error, prefixed with its failure kind, as in `(schema_unmet) ...`. Printed as `Reason:`, JSON `reason`; omitted when empty.

The text view also shows:

- `Start:` the checkout the run started from (JSON `checkout_baseline`).
- `Transcript:` the JSONL transcript path (JSON `transcript_path`, null when it cannot be resolved).
- For a paused gate, each decision with the exact `archon workflow respond <run-id> <decision> [text]` command. JSON: `metadata.approval.decisions`. Once answered, `answeredVia` and `answeredAt` record the surface and time.
- `Stopped:` when Ctrl-C or a signal ended a foreground run. The run stays `failed`, which [`workflow resume`](#workflow-resume) accepts. JSON: `metadata.stop_reason` with `reason` and `signal`.
- `Fan-out work:` unfinished children of a [fan-out node](/reference/workflow-language/#a-completed-fan-out-node-is-not-completed-child-work).
- `Next stage not started:` a start the run's end caused that was refused.

Every JSON shape carries `terminal_record`, written with the terminal status: node states, skip causes, the `returns:` value and an artifact manifest. It is `null` for active runs and old runs without one.

<details><summary>Terminal record fields</summary>

`result_commit` on a completed run is `{ "held": true, "commit": "<sha>" }` when the checkout stayed clean at one commit from the `returns:` node to completion, else `{ "held": false, "reason" }`. See [the result that holds at this run's commit](/reference/workflow-language/#the-result-that-holds-at-this-runs-commit).

`worktree_disposition` appears when the run created its own worktree. `{ "disposition": "release" }` means the checkout was clean and fully pushed, so the engine removed it and kept the branches. Otherwise it is `retained` with a `reason`: `resumable` or `cancelled` (`workflow abandon` releases it), `workspace_retained`, `in_use`, `uncommitted_changes`, `unpushed_commits`, `published_branch` (older versions) or `check_failed`. `detail` adds the blocking run, commit count or error.

The artifact manifest records paths, sizes and metadata at termination, not contents. It skips `node_modules` and `.git` and stops after 10,000 entries; `limitations` lists each gap.

`leave_behind.artifactFiles` lists up to 200 files, excluding the engine's `$ARTIFACTS_DIR/.archon/` child; [`workflow artifacts`](#workflow-artifacts) lists all.

</details>

<details><summary>Verbose JSON: nodes and loop rounds</summary>

`nodes` lists each node once, in event order: `nodeId`, `state` and, when recorded, `startedAt`, `durationMs`, `failureKind`, `error`, `exitCode`, `output`, `outputTruncated`, `outputPreview`, `sessionIds` and `execution` (attempt, provider, model). A failed node keeps the last 2,000 characters of stdout. Continue a node's session in its provider, for example `claude --resume <id>`, from the node's working directory.

`loop_rounds` has one entry per `loop_group` round: its `loop_group_path` and the body nodes it reached, with state, error, timing and output.

</details>

<details><summary>Throughput</summary>

Throughput is output tokens divided by execution seconds, not model decode speed. Failed attempts count; waits and approval pauses do not. Attempts without provider-reported tokens or a usable duration are excluded and counted, and `loop:` nodes are never measured (`loopNodesNotMeasured`). JSON adds a top-level `throughput` object with `nodes` and `summary`.

</details>

### `workflow artifacts`

List the files a run left in `$ARTIFACTS_DIR`, or print one. No server needed.

```bash
archon workflow artifacts <run-id> [path] [--json]
```

```bash
archon workflow artifacts 3f2a review/report.md
```

`<run-id>` resolves as in [`workflow get`](#workflow-get).

- Without a path: lists every file, uncapped. Files under the engine's `.archon` child are counted, not listed. JSON: `{ runId, artifactsDir, files, internalFiles, unreadable }`.
- With a path: writes the file's exact bytes to stdout. JSON: `{ runId, path, content }`, UTF-8 only; read a binary file without `--json`.

Exit codes: 0 success (an empty list means the run wrote nothing), 1 when the run's output location cannot be resolved, or the path is missing, is a directory, or resolves outside the run's artifacts. Under `--json` a failure is `{ ok: false, runId, error }`.

### `workflow logs`

Print a run's JSONL transcript, or follow it until the run ends. Stopping the follower never changes the run.

```bash
archon workflow logs <run-id> [--follow] [--format jsonl|text]
```

| Flag | Meaning |
| --- | --- |
| `--follow` | Wait for the file, stream appended rows, and exit once the run is `completed`, `failed` or `cancelled`. Stays attached across gates and resumes. |
| `--format <jsonl\|text>` | `jsonl` (default) prints the transcript exactly. `text` renders workflow and node events, gate decisions, subprocess output and indented provider activity for a person. |

```bash
archon workflow logs 3f2a --follow --format text
```

In `jsonl` mode stdout is the transcript alone, one event per line; new fields may appear. Provider activity arrives as `provider_event` lines with the provider's event unchanged under `event`. `--json` is refused.

Exit codes: 0 success, 1 when the transcript is missing or empty (for a live run, use `--follow`), when a followed run ended without content, or when the file shrinks.

Transcripts contain prompts, tool inputs and subprocess output; protect them like the run's data.

### `workflow wait`

Block until a run needs attention, then print what it needs. A run needs attention when it ended, awaits a gate response or an answer, has an overdue tool call, or lost its execution owner. Use it after `workflow run --detach --json` instead of polling `workflow get`.

```bash
archon workflow wait <run-id> | --item <key> [--timeout <seconds>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--item <key>` | Wait on every live run of the [item](#items), and on runs that start on it during the wait. Returns when the first reports, naming each run that did. |
| `--timeout <seconds>` | Give up after this many seconds. There is no default timeout. |

```bash
archon workflow wait 3f2a --json --timeout 900
```

Exit codes describe the command, not the run:

| Exit | Meaning |
| --- | --- |
| `0` | The run reported: it ended (any status), awaits an answer, has an overdue tool call, or lost its owner. The status is on stdout. |
| `3` | The timeout passed with the run still live (`result: "deadline"`). |
| `1` | The wait failed: unknown run, unreachable database, output failure, or `--item` with no live run (`reason: "no_run"`). |

JSON is one document, `{ ok, action: "wait", runId, result, ... }`. `result` is `attention`, `owner_lost` or `deadline`; the last two carry `observedStatus`. With `--item`, `{ ok, action, item, results }` holds one such result per run. `attention.kind` is one of:

- `terminal`: the run ended; `status` says how.
- `awaiting_response`: a gate waits for a decision. Answer the run in `respondTo.runId`, which may be a child of the run you waited on.
- `attention`: a `wait: attention` needs an answer. Carries `message`, `form`, `options`, `recommendation` and `occurrence`. Answer with [`workflow answer`](#workflow-answer).
- `stalled_tool_calls`: a tool call is overdue while the run is still `running`. `calls` names node, provider, tool and `stalledForMs`. Inspect with `workflow logs` or request recovery with [`workflow end-turn`](#workflow-end-turn).
- `usage_limit`: a node hit a provider usage or rate limit. The run continues on its own at `resumeAt`.
- `unreadable`: the run is paused but cannot describe itself; `detail` says why.

Pass `attention.occurrence` back with `--occurrence` when answering, so the answer is refused if the run has moved to another pause.

`owner_lost`: the run's owner on this host and user is gone while the run is not terminal. Archon changes nothing; after checking its work stopped, run `archon workflow abandon <run-id>`. An owner on another host or user cannot be checked: the wait reports `"ownerLiveness": "unknown"` and keeps watching.

Once attached, the wait writes one line to stderr (JSON: `"result": "waiting"`). An answered gate awaiting continuation and a `wait:` node whose timer has not fired do not wake a waiter.

### `workflow attention`

List, count, stream or read the [attention queue](/getting-started/operate/#find-the-runs-that-need-you): paused runs and items that need an answer or a look. Read-only.

```bash
archon workflow attention [<run-id>|ask:<id>] [--project <id|name|key> | --all] [--label k=v]...
  [--sort age|label:<key>] [--count-by project|label:<key>|answerer [--since <window>]]
  [--notices --since <window>] [--watch [--notices | --protocol [--after <cursor>]]] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--project <id\|name\|key>` | Scope to another project. Copy a key from `items[].project.key`. |
| `--all` | The whole install. Default scope is the current project. |
| `--label <k=v>` | Exact label match; repeat to require several. |
| `--sort age\|label:<key>` | Oldest first (default), or by a label's value as a string. |
| `--count-by project\|label:<key>\|answerer` | Print counts instead of items. `answerer` needs `--since`. |
| `--since <window>` | `40m`, `24h`, `7d`, `2w` or ISO. With `--count-by`: count attention waits opened since then, answered or not, and how many followed a recommendation. With `--notices`: list notices. |
| `--watch` | Stream what needs someone until stopped: open items first, then changes. |
| `--notices` | With `--watch`: also runs that completed, were cancelled or resumed, and [notices](#workflow-notice). With `--since`: list the window's notices, or count them with `--count-by project\|label:<key>`. |
| `--protocol` | With `--watch`: the full sync protocol for a program that keeps its own open set. |
| `--after <cursor>` | With `--watch --protocol`: replay events after an earlier line's `cursor`. |

```bash
archon workflow attention --json --all --count-by label:class
archon workflow attention --watch --json --label stage=merge
```

Items by `kind`: `attention` and `awaiting_response` take answers; `usage_limit` continues on its own; `unreadable` needs inspection; `stopped` is an item whose last step ended with nothing following, closed by a new step, [`workflow end`](#workflow-end) or [`workflow merged`](#workflow-merged); `no_waker` reports due continuations no waker is taking. See [Queue items](/getting-started/operate/#queue-items).

- With a run id: `{ ok, action, runId, item }`, `item` null when the run needs nothing. For a parent blocked on sub-runs, the item of the child holding the pause.
- With `ask:<id>`: the open ask a completed run left, or null once it closed.
- A list: `{ ok, action: "attention", scope, items }`, or `counts` with `--count-by`.
- An optional `degraded` array names runs that could not be read; the rest still list.

`--watch` writes a line only when someone must act, and when such an item closes. Every JSON line carries `needs`: `answer`, `look` or `nothing`. There is no heartbeat; read it unfiltered. See [Stream the queue](/getting-started/operate/#stream-the-queue) and, for `--protocol` line shapes, [The full protocol for programs](/getting-started/operate/#the-full-protocol-for-programs).

Exit codes: 0 success, or a watch stopped by a signal or closed stdout; 1 not found (`error: "not_found"`), refused flags or a failed write; 4 when the watch's cursor cannot be read (`{"type":"error","error":"cursor_invalid"}`; rerun without `--after`).

Refused: `--watch` with a run id, `--sort`, `--count-by` or `--since`; `--notices` with `--protocol`; a run id with scope, `--sort` or `--count-by`.

HTTP: `GET /api/runs/attention`, install-wide unless `project` is given.

### `workflow notice`

From inside a workflow node, say what the run did, for whoever watches with `--notices`. The run does not pause and nobody answers. See [Notices](/getting-started/operate/#notices-what-the-work-did).

```bash
archon workflow notice <text> [--label k=v]... [--json]
```

| Flag | Meaning |
| --- | --- |
| `--label <k=v>` | A label readers filter and count by. Repeatable, at most 16, values at most 200 characters. |

```bash
archon workflow notice "Merged pull request 7 into dev" --label kind=merged --label pr=7
```

The text is one line of at most 300 characters. A run may emit 50 notices. Put the text after `--` when it may start with a dash. JSON: `{ ok, action: "notice", runId, count, limit }`.

Exits 1 without recording when called outside a workflow node (it reads `WORKFLOW_ID` and `ARCHON_NODE_EXECUTION`), or with `reason` `invalid` (text or labels out of bounds), `run_limit` or `run_not_running`.

### `workflow rule`

Record a ruling on an [item](/guides/items-and-stages/#an-item): a decision made without a question, such as "leave the chat readers for a follow-up". Later item reads show it beside the answers, and a run reads it through [`item()`](/reference/workflow-language/#reading-the-item-a-run-belongs-to). The engine never interprets the text.

```bash
archon workflow rule --item <key> [--as <name>] [--json] -- <text>
archon workflow rule --withdraw <ruling-id> [--as <name>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--item <key>` | The item, in the working directory's project. An unknown key creates the item. |
| `--withdraw <ruling-id>` | Withdraw a ruling. It stays in reads, marked `withdrawn`. |
| `--as <name>` | The name you declare; recorded, never checked. |

```bash
archon workflow rule --item issue-42 --as triage-agent -- "Leave the chat readers for a follow-up"
```

Prints the ruling's id. From inside a node, the ruling records the node's run as `fromRun`. Exits 1 for blank text, a directory with no registered project, `not_found`, `already_withdrawn`, or `outside_project` (under `--chat-project-id`). Needs the database store. HTTP: `POST /api/items/rulings`.

### `workflow end`

End an [item](/guides/items-and-stages/#an-item): nothing more will happen on it, such as a duplicate or work done elsewhere. Its stop leaves [`workflow attention`](#workflow-attention), and [`runs --item`](#workflow-runs) shows who ended it and why. A workflow ends an item itself when a run completes with an outcome listed in [`returns.ends`](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs).

```bash
archon workflow end --item <key> [--as <name>] [--json] -- <reason>
```

| Flag | Meaning |
| --- | --- |
| `--item <key>` | The item to end, in the working directory's project. An unknown key is refused. |
| `--as <name>` | Who ends it, recorded unchecked. Defaults to `ARCHON_USER_ID`, then `$USER`; with none, refused. |

```bash
archon workflow end --item issue-42 --as triage-agent -- "Folded into issue-40"
```

The end changes no run. A new or queued step on the item, or a [resume](#workflow-resume) of one, reopens it; a run of an `observes: true` workflow does not.

Refused with exit 1 while something on the item is active or waiting. `error` names the first blocker, and JSON adds `blocker` and `message`:

- `run`: a step, or a run below one, is pending, running or paused.
- `queued_start`: a queued start of a step.
- `open_ask` or `open_wait`: an unanswered question.

Also exits 1 for `unattributed`, `not_found` and a directory with no registered project. Needs the database store. HTTP: `POST /api/items/ends`.

### `workflow link`

Record a directed link between two [items](/guides/items-and-stages/#an-item) of the current project, or end one. An active `depends_on` keeps an item's completed stop out of [`workflow attention`](#workflow-attention) ([details](/guides/workflow-triggers/#when-nothing-follows-a-run)); a trigger can [start a stage when linked items end](/guides/workflow-triggers/#start-a-stage-on-an-item-when-the-items-it-links-to-end). An active `part_of` lends the whole's [landing branch](#workflow-landing) and makes the whole a work order, done once every member has merged or ended.

```bash
archon workflow link --item <key> --kind <kind> --to <key> [--as <name>] [--json]
archon workflow link --item-of <run-id> --kind <kind> --to <key>|--from <key> [--as <name>] [--json]
archon workflow link --end <link-id> [--as <name>] [--json]
```

| Kind | Read `--item` to `--to` |
| --- | --- |
| `depends_on` | `--item` waits for `--to`. |
| `part_of` | `--item` is a piece of `--to`. |
| `duplicate_of` | `--item` goes away; `--to` stays. |

| Flag | Meaning |
| --- | --- |
| `--item <key>` | The item the link is from, in the working directory's project. |
| `--item-of <run-id>` | Use the run's item (its root run's, for a child) in that item's project, from any directory. Link it `--to` another item, or `--from` another item to it. |
| `--kind <kind>` | `depends_on`, `part_of` or `duplicate_of`. |
| `--to <key>` / `--from <key>` | The other item, in the same project. An unknown key creates the item. |
| `--end <link-id>` | End a link. It stays in both items' reads, marked `ended`. |
| `--as <name>` | The name you declare; recorded, never checked. |

```bash
archon workflow link --item issue-42 --kind depends_on --to issue-17
```

Prints the link's id. Recording an active link again prints `already recorded` (`created: false`). JSON: `{ id, kind, from, to, at, via, by, fromRun, ended, created }`. Exits 1 for `unknown_kind`, `self_link`, `not_found`, `already_ended`, `outside_project` (under `--chat-project-id`), `no_item` (the `--item-of` run is on no item) or a directory with no registered project. Needs the database store.

### `workflow items`

Read the current project's items with a run started in a window, a page at a time. Each item is read as [`workflow runs --item`](#workflow-runs) reads it. For what an item is, see [Items, stages and bindings](/guides/items-and-stages/#an-item).

```bash
archon workflow items [--since <window>] [--until <ISO>] [--limit <n>] [--json]
archon workflow items --after <cursor> [--limit <n>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--since <40m\|7d\|24h\|2w\|ISO>` | Window start. Default: 30 days before `--until`. |
| `--until <ISO>` | Window end, exclusive. Default: now. |
| `--limit <n>` | Items per page, 1 to 100. Default 20. |
| `--after <cursor>` | The next page. The cursor fixes project and window, so no `--since` or `--until`. |

An item is in the window when one of its own runs (not a sub-run) started in it. `--json` prints `{ window: { since, until }, items, next }`; each item is the `runs --item --json` document, and `next` is null on the last page. Exit 1 for no registered project, a malformed window or limit, or a foreign cursor. Needs the database store. Same page as the `archon:script` [`items()`](/reference/workflow-language/#reading-a-projects-items-over-a-window) export and `GET /api/items/window`.

### `workflow result`

Read a run's returned result, only if it shares a project with the run `--project-of` names. To read any run, use [`workflow get`](#workflow-get).

```bash
archon workflow result <run-id> --project-of <run-id> [--json]
```

| Flag | Meaning |
| --- | --- |
| `--project-of <run-id>` | Required. The run whose project bounds the read. |

Both ids must be full. `--json` prints `{ id, workflow, pack, status, outcome, startedAt, completedAt, result }`, where `result` is `{ kind: 'result', value }` or `{ kind: 'none', reason }`. Exit 1 with `{ ok: false, runId, error }`: `not_found`, `no_project` or `other_project`. Backs the `archon:script` [`runResult()`](/reference/workflow-language/#reading-another-runs-result) export.

### `workflow merged`

Record that an item's change merged, as the forge reported it. Rarely needed: `archon forge pr.merge` records it, and an item with a [change](#workflow-change) on record is checked when its runs end.

```bash
archon workflow merged --item <key> | --item-of <run-id> --change <ref> --at <ISO> [--commit <sha>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--item <key>` | The item, in this directory's project. |
| `--item-of <run-id>` | Instead of `--item`: that run's item (its root run's, for a sub-run), in its own project. |
| `--change <ref>` | The change, such as a pull request URL. 1 to 2048 characters. |
| `--at <ISO>` | When it merged, with an offset. |
| `--commit <sha>` | The merge commit, full lowercase hash. |

```bash
archon workflow merged --item issue-42 --change https://github.com/acme/web/pull/12 --at 2026-11-02T10:00:00Z
```

The first record wins; a second prints `recorded: false`. A merged item drops out of [`workflow attention`](#workflow-attention)'s stopped list. `--json` prints `{ merge, recorded }`. Exit 1 with `error` `not_found` (a merge never creates an item), `no_item` (the `--item-of` run has no item), or a message. Needs the database store.

### `workflow title`

Set an item's title. Every read of the item shows it beside the key.

```bash
archon workflow title --item <key> | --item-of <run-id> --text <title> [--json]
```

| Flag | Meaning |
| --- | --- |
| `--item <key>` | The item, in this directory's project. A new key creates it. |
| `--item-of <run-id>` | Instead of `--item`: that run's item. |
| `--text <title>` | 1 to 300 characters after trimming. |

Setting it again replaces it. `--json` prints `{ id, projectKey, key, title }`. Needs the database store.

### `workflow landing`

Record the branch an item's change lands on. Fresh runs on the item, and on items [`part_of`](#workflow-link) it with no branch of their own, are cut from it and propose against it. See [Land an item's runs on its own branch](/guides/workflow-triggers/#land-an-items-runs-on-its-own-branch).

```bash
archon workflow landing --item <key> | --item-of <run-id> --branch <name> [--from <start-point>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--item <key>` | The item, in this directory's project. A new key creates it. |
| `--item-of <run-id>` | Instead of `--item`: that run's item. |
| `--branch <name>` | The branch. Must be a valid branch name. |
| `--from <start-point>` | First create the branch on the project's remote from this commit or branch, such as `origin/main`. Alias `--from-branch`. |

```bash
archon workflow landing --item WO-12 --branch feat/checkout-redesign --from origin/main
```

- Recording again replaces it; a started run keeps its base.
- Without `--from` nothing checks the remote. A run whose landing branch is missing on the remote refuses to start and prints the `--from` command that creates it.
- With `--from`, an existing branch is left as is. A failed create records nothing. A folder project, a project with no remote, and `store: files` are refused before any push.
- Precedence: `--base`, the item's landing, the nearest `part_of` item's landing, then [Base branch precedence](#base-branch-precedence). Two `part_of` items at the same distance with different branches refuse the run.

`--json` prints `{ branch, recordedAt, fromRun }`, plus with `--from` `create`: `{ remote, status: "created", commit }` or `{ remote, status: "exists" }`. Needs the database store.

### `workflow change`

Record the change proposed for an item, such as its pull request URL. When a run on the item ends and no merge is on record, Archon asks the forge whether the change merged and records it, so merges made with `gh`, the web UI or a merge queue are caught.

```bash
archon workflow change --item <key> | --item-of <run-id> --change <ref> [--json]
```

| Flag | Meaning |
| --- | --- |
| `--item <key>` | The item, in this directory's project. A new key creates it. |
| `--item-of <run-id>` | Instead of `--item`: that run's item. |
| `--change <ref>` | The change. 1 to 2048 characters. |

- Recording again replaces it. [`archon forge pr.create`](/reference/forge/#workflow-host-integration-and-audit) records it on its own.
- The check uses the run's credentials. It is skipped for a paused run and for one ended by `reject`, `abandon` or `cancel` with no executor left; the next run end checks again.
- A change the forge cannot report as a merged pull request records nothing; an unreadable one leaves an `item_merge_observed` event with `outcome: "unobserved"`.

`--json` prints `{ change, recordedAt, fromRun }`. Needs the database store.

### `workflow priority`

Give an item priority. Its queued starts, and those of items `part_of` it at any depth, go ahead of ordinary queued starts on the same resource and host at the next drain. Priority never takes a slot a run already holds.

```bash
archon workflow priority --item <key> | --item-of <run-id> [--clear] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--item <key>` | The item, in this directory's project. A new key creates it. |
| `--item-of <run-id>` | Instead of `--item`: that run's item. |
| `--clear` | Remove the item's own priority. Inherited priority stays; the output names its source. |

```bash
archon workflow priority --item WO-12   # WO-12 and every item part_of it
```

`--json` prints `{ priority }`, null when none. [`trigger fire --priority`](#items) sets it during a fire. Needs the database store.

### `workflow attention label`

Set or remove labels on the attention wait a run is paused at, without answering it.

```bash
archon workflow attention label <run-id> --occurrence <id> [--set k=v]... [--unset k]... [--json]
```

| Flag | Meaning |
| --- | --- |
| `--occurrence <id>` | Required. Refuse unless the run is still paused here. |
| `--set <k=v>` | Set a label. Repeatable. |
| `--unset <k>` | Remove a label. Repeatable. |

Refused for a gate, an answered wait, or a run that moved on. Who may label is who may answer. `--json` prints `{ ok, action: "attention_label", runId, occurrence, revision, labels }`.

### `workflow respond`

Resolve a paused gate with one of its decisions, or accept an attention wait's recommendation.

```bash
archon workflow respond <run-id> <decision> [text] [--occurrence <id>] [--as <name>] [--detach] [--json]
archon workflow respond <run-id> --recommended --occurrence <id> [--text <text>] [--as <name>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--text <text>` | The text, instead of positional words. |
| `--recommended` | Instead of `<decision>`: the option the wait recommends. Needs `--occurrence`; no `--detach`. |
| `--occurrence <id>` | Refuse unless the run is still paused here. |
| `--as <name>` | Declared answerer. See [`workflow answer`](#workflow-answer). |
| `--detach` | See [Detached control verbs](#detached-control-verbs). |

When the gate declares `approval.decisions`, only those ids are accepted; otherwise use `approve` or `reject`. Continuation works as for [`approve`](#workflow-approve).

### `workflow answer`

Answer a paused [attention wait](/reference/workflow-language/#attention-waits) in the form it declares. See [Answering](/guides/approval-nodes/#answering).

```bash
archon workflow answer <run-id> --occurrence <id> [--choose <id>... | --recommended] [--text <text>] [--as <name>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--occurrence <id>` | Required. From `workflow wait --json` or `workflow get`. |
| `--choose <id>` | A declared option. Repeat for `multi_select`; omit for `message`. |
| `--recommended` | Instead of `--choose`: the recommended option. Refused with no recommendation, or for `message` and `multi_select`. |
| `--text <text>` | Free text recorded with the answer. |
| `--as <name>` | The name the answerer declares, up to 64 characters. Never checked; refused at a gate. |

```bash
archon workflow answer <run-id> --occurrence <id> --choose reject --text "Not yet"
archon workflow answer <run-id> --occurrence <id> --choose lint --choose test
```

- A wrong option or option count is refused; the run stays paused. In the `approval` form, `reject` does not cancel the run.
- The next node reads `$<wait-id>.output`. Run inside a node, the answer also records `fromRun`, which is attribution, not proof.
- Human mode continues the run unless a waker claims it first. `--json` records the answer and returns `{ ok, runId, action: "answer", answer, workflowName, resumable }` without continuing.
- `approve`, `reject` and `respond <option>` are shorthand: each chooses the option of the same id, and `approve [text]` answers a `message` wait.

#### Answering by ref

`--ref <ref>` answers the item [`workflow attention`](#workflow-attention) lists under that ref. It is the only way to answer an [ask](/reference/workflow-language/#asks-decisions-a-run-leaves-on-its-item) a completed run left. `--withdraw <ref>` closes an ask unanswered, or with `wait:<run-id>` the [waits](/reference/workflow-language/#waits-what-an-item-waits-for-outside-archon) that run left open.

```bash
archon workflow answer --ref <ref> [--choose <id>... | --recommended] [--text <text>] [--as <name>] [--json]
archon workflow answer --withdraw <ref> [--as <name>] [--json]
```

```bash
archon workflow answer --ref ask:<id> --choose other --text "Split it"
```

- An ask is a `select` question with an extra `other` option.
- The run's starter, an admin or the operator may answer it.
- Repeating the same answer or withdrawal changes nothing. A different answer to an answered ask is refused.
- Closing a run's last open ask starts each matching [asks-settled binding](/guides/workflow-triggers/#start-a-stage-again-when-its-asks-are-answered); see [Who prepares the start](/guides/workflow-triggers/#who-prepares-the-start).

<details><summary>JSON output</summary>

`{ ok: true, ref, action, settled?, nothingStarted?, unchanged?, waiting?, notStarted?, startsUnread? }`. `waiting` lists `{ receiptId, bindingId, hostId, servedHere }`, `notStarted` lists `{ receiptId, bindingId, reason }`. A run-held item prints `runId`, `cancelled` and `continues` instead of `settled`. A refusal exits 1 with `{ ok: false, error, message }`, `error` one of `unknown`, `closed`, `moved`, `takes_no_answer`, `already_answered`, `already_replaced`, `already_met`, `not_an_ask`, `error`.

</details>

### `workflow approve`

Approve a paused run. At an attention wait it is shorthand for [`workflow answer`](#workflow-answer). See [Approval nodes](/guides/approval-nodes/).

```bash
archon workflow approve <run-id> [comment] [--comment <text>] [--occurrence <id>] [--as <name>] [--detach] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--comment <text>` | The comment, instead of positional words. |
| `--occurrence <id>` | Refuse unless the run is still paused here. |
| `--as <name>` | Declared answerer. Refused at a gate. |
| `--detach` | See [Detached control verbs](#detached-control-verbs). |

- At a gate with `approval.decisions`, the list must contain `approve`.
- A parent "blocked on child" is refused; approve the child, whose id is at `.metadata.approval.childRunId` in `workflow get <parent-id> --json`.
- Human mode continues the run inline unless `archon serve` or [`workflow wake`](#workflow-wake) claims it first. `--json` only records; a waker or `workflow resume` continues it. Container runs need `resume`.

#### Detached control verbs

`approve`, `reject`, `respond` and `resume` take `--detach`. The command checks the run read-only, so a refusal spawns nothing, then hands the command to a background child that your shell's exit cannot interrupt.

- `resume --detach` returns once the engine accepts the resume (up to 60 seconds), not when the run ends.
- Bare `--json` records without continuing. `--detach --json` continues the run in the child and says `continues: true`:

```json
{ "ok": true, "runId": "…", "action": "approve", "detached": true, "continues": true,
  "workflowName": "my-workflow", "logPath": "~/.archon/logs/detached-run-<id>.log" }
```

### `workflow reject`

Reject a paused run. At an attention wait it is shorthand for [`workflow answer`](#workflow-answer); the run continues with `decision: reject`.

```bash
archon workflow reject <run-id> [reason] [--reason <text>] [--occurrence <id>] [--as <name>] [--detach] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--reason <text>` | The reason, instead of positional words. |
| `--occurrence <id>` | Refuse unless the run is still paused here. |
| `--as <name>` | Declared answerer. Refused at a gate. |
| `--detach` | See [Detached control verbs](#detached-control-verbs). |

At a gate with `approval.decisions`, the list must contain `reject`. A legacy gate with neither declared decisions nor `on_reject` cancels the run; see [Legacy gate behavior](/guides/approval-nodes/#legacy-gate-behavior). Otherwise it continues as [`approve`](#workflow-approve) does.

### `workflow pause`

Ask a running run to stop before its next node. Running nodes finish, then the run waits `paused`, keeping its checkout, slot and item, until you [resume](#workflow-resume) or [abandon](#workflow-abandon) it.

```bash
archon workflow pause <run-id> [--as <name>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--as <name>` | Who asked, as declared. Never checked. |

The command returns at once; the run reads `pause requested` until its owner acts. A run with no node left completes instead. Pause refuses when:

- the run is not `running`;
- it is a sub-run: pause its root;
- no live owner answers on this host, or the owner is on another host or user.

`--json` prints `{ ok: true, runId, action: "pause", state: "requested", alreadyRequested, requestedAt }`, or `{ ok: false, ... error }` with exit 1.

### `workflow resume`

Resume a failed run, a paused run, or a run its killed process left `running`, skipping completed nodes. Find the id with `archon workflow runs --item <key>`.

```bash
archon workflow resume <run-id> [--detach] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--detach` | Continue in a background child. See [Detached control verbs](#detached-control-verbs). |
| `--json` | Only check that the run is resumable; do not execute. |

For a run left `running`, resume first checks that nothing still executes it. It refuses, leaving the run unchanged, when:

- its owner, or the owner of any run above a sub-run, answers on this host (`live_owner`). Resume once that process is gone; cancelling it ends the run for good;
- its recorded owner is on another host or ran as another user (`owner_unreachable`). Resume from that host and user, or abandon the run if its process is gone.

A run with no recorded owner and nothing answering resumes. A run paused at an attention wait that needs a choice is refused (`awaiting_answer`); use [`workflow answer`](#workflow-answer).

A `cancelled` run, a run whose files retention removed, and one that failed before its checkout existed are refused with `archon workflow run --supersedes <run-id>` to start it again (`restartCommand` under `--json`). A sub-run gets no such command; resume or abandon its parent.

### `workflow cancel`

Stop a running run, or withdraw a `pending` one. See [Resume, cancel or abandon a run](/getting-started/operate/#resume-cancel-or-abandon-a-run).

```bash
archon workflow cancel <run-id> | --item <key> [--all-runs] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--item <key>` | Cancel the item's `pending` or `running` run. |
| `--all-runs` | With `--item`: cancel every match instead of refusing when several match. |

```bash
archon workflow cancel --item issue-42
```

- A pending run no process is starting is recorded `cancelled` and never starts. If a live process on this host is starting it, or answers for a run above it, cancel refuses (`starting`); cancel again once it runs. A start still `queued` has no run; use `archon trigger withdraw <request-id>`.
- Cancel sees only starters on this host. On machines that share one database, a starter on another machine is invisible, so its pending run can be recorded `cancelled` while that machine starts it.
- A run this process executes, or a sub-run with no owner of its own whose root run's owner answers, stops at its next status check.
- A run another live process owns (`--detach`, trigger-started) is stopped with its process tree, then recorded. A container run whose container cannot be confirmed is refused unchanged.
- A running run whose owner does not answer is refused (`no_owner_answered`); if its process is gone, use [`abandon`](#workflow-abandon). A foreground `workflow run` or an Archon server cannot be stopped from here; stop it there.
- Paused and failed runs cannot be cancelled; abandon them.

`cleanupWarnings` lists what cancel could not confirm, such as possible leftover background work or a failed container reclaim. Inspect processes using the checkout (`lsof`) before reusing it.

Exit codes: 0 cancelled, 1 refused. `resume` and `abandon` use the same contract. With `--all-runs`, exit 1 if any run failed.

<details><summary>JSON output</summary>

`{ ok: true, runId, action: "cancel", status: "cancelled", previousStatus, processStopped, workflowName, cleanupWarnings?, cascadeFailures?, blockedParentRunId? }`, or `{ ok: false, error }`. With `--item`: `{ ok, action: "cancel", item, results }`, or a refusal with `reason` one of `no_project`, `not_found`, `unreadable`, `no_run`, `several_runs` and `runs` to choose from.

</details>

### `workflow abandon`

Mark a run that has not completed `cancelled`, stopping a live owner on this host first, and remove the worktree Archon created for it. Abandon a `cancelled` run again to retry a worktree removal that failed.

```bash
archon workflow abandon <run-id> | --item <key> [--all-runs] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--item <key>` | Abandon the item's `pending`, `running` or `paused` run. |
| `--all-runs` | With `--item`: act on every match. |

- With no owner answering, it records `cancelled` and prints the recorded host, pid and last activity. A process on another host or user keeps running. An owner that answers but cannot be stopped refuses the abandon.
- Removal discards uncommitted work. The branch is deleted only when Archon generated and created it and it holds no commit of its own; a branch the launch named, or one with commits, is kept.
- The checkout is kept, with a reason, when another run can still claim it, when this run did not create it, when its recorded owner is on another host or user or unrecorded, or when a sub-run's owner cannot be accounted for. A failed removal is a warning; run `abandon` again to retry.
- Abandoning a parent cancels its unfinished sub-runs. Abandoning a child its parent waits on reports `blockedParentRunId`.
- It prints `archon workflow run --supersedes <run-id>` to start the run again.

`--json` adds `owner`, `restartCommand` and `releasedWorktrees[]` (with `branchDeleted`) to the [cancel](#workflow-cancel) shape.

### `workflow end-turn`

Ask a running run's owner to end the stalled tool calls its `stalled_tool_calls` advisory names. See [workflow attention settings](/reference/configuration/#workflow-attention-and-continuation-settings).

```bash
archon workflow end-turn <run-id> [--json]
```

The owner aborts a matching stall within about ten seconds; the attempt fails as `timeout` and its retry policy applies. Exit 0 means only that the request was recorded; check with `workflow wait <run-id>`. Exit 1 with `error` `not_found`, `not_running`, `nothing_stalled` or `unreadable_attention`.

### `workflow wake`

Continue due work without a server: due waits, signaled events, quota resumes and answered gates. Each pass also drains this install's trigger hosts and, for sources that declare `observe`, reads item waits and label and opened-issue bindings ([Without a webhook](/guides/workflow-triggers/#without-a-webhook)). It covers the whole install.

```bash
archon workflow wake [--watch] [--sources <file>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--watch` | Repeat passes every five seconds; on SIGINT or SIGTERM, finish running work. |
| `--sources <file>` | The `ARCHON_WEBHOOK_SOURCES` file for this process only. |
| `--json` | One document per pass. |

- A pass admits up to 25 continuations. Wakers and servers share a claim, so each runs once.
- Without a waker, a parked run stays parked, and [`workflow attention`](#workflow-attention) lists it as `no_waker`.
- Container runs are refused; resume them by hand.
- A watch exits 75 when the installed Archon changes, so its supervisor restarts it on new code.

Exit codes: 0 when nothing failed, including a full resource or [run limit](/reference/configuration/#run-limit); 1 for a refusal, failure, or failed drain or observation; 75 for an updated engine.

#### Wake timers

Install one job per install that keeps `workflow wake --watch --json` running (launchd, systemd user timer or Task Scheduler).

```bash
archon workflow wake schedule install|status|remove [--interval <seconds>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--interval <seconds>` | `install` only: delay before an exited watch restarts. Default 5; on Windows whole minutes, default 60. |

- See [Trigger schedules](#trigger-schedules) for files per platform and [Scheduling limits](/guides/workflow-triggers/#scheduling-limits) for caveats.
- The job records the executable and the shell's `PATH`. After `brew upgrade archon`, remove and install again.
- `status` prints `installed`, `registered` and the watch's `lastPass`.
- On Windows, a last-run result of `0x800710E0` means the scheduler declined a second copy, not a failure.

### `workflow signal`

Signal one event wait occurrence and try to continue the run at once.

```bash
archon workflow signal <full-run-id> --event <name> (--occurrence <id> | --resume-at <ISO>) [--data <JSON>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--event <name>` | Required. The event the run waits on. |
| `--occurrence <id>` | The wait's `metadata.wait.pauseId`. |
| `--resume-at <ISO>` | Legacy selector by deadline, for waits without a `pauseId`. |
| `--data <JSON>` | Signal payload, any JSON value. |

```bash
archon workflow signal <full-run-id> --event checks.complete --occurrence <pauseId> --data '{"conclusion":"success"}'
```

Stale, duplicate and mismatched signals are refused. A signal that lands but whose run fails to continue exits 1 and stays recorded for a later `workflow wake`.

### `workflow cleanup`

Delete old terminal runs with their artifacts, logs and frozen sources, and prune old state-document revisions.

```bash
archon workflow cleanup [days] | --orphans [--yes] | --retention [--yes]
```

| Flag | Meaning |
| --- | --- |
| `[days]` | Age of runs to delete. Default 7. |
| `--orphans` | Instead, list files of runs with no row, older than 6 hours. |
| `--retention` | Instead, run [run-file retention](/reference/configuration/#run-file-retention) once: list files and streamed event rows of runs past `retention.days`. Rows stay. |
| `--yes` | With `--orphans` or `--retention`: remove what is listed. |

- Runs with open asks or waits, or with an unfinished sub-run or successor, are kept.
- A path it cannot remove is printed and the command exits 1; a later `--orphans --yes` cleans it up.
- `--orphans` cannot see a PostgreSQL database; run it with that `DATABASE_URL` set.

See [a run's files on disk](/reference/database/#a-runs-files-on-disk).

### `workflow reset-sessions`

Delete a workflow's persisted AI sessions (`persist_session` or `context: same`) so it forgets earlier conversations.

```bash
archon workflow reset-sessions <workflow-name> (--scope <key> | --yes) [--node <id>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--scope <key>` | One scope: a conversation UUID, or `item:<item_id>`. |
| `--node <id>` | One node; `<group>.<node>` inside a `loop_group`. |
| `--yes` | Required to delete every scope. There is no prompt. |

```bash
archon workflow reset-sessions archon-build --scope item:<item_id>
```

`--json` prints `{ workflow, deleted, scope, node }`.

### `workflow event emit`

Write a workflow event to a run, usually from a loop prompt recording events such as `ralph_story_started`.

```bash
archon workflow event emit --run-id <run-id> --type <event-type> [--data <json>]
```

| Flag | Meaning |
| --- | --- |
| `--run-id <id>` | Required. Full id, or a unique prefix from the run's project. |
| `--type <event-type>` | Required. A known event type. |
| `--data <json>` | Payload. Invalid JSON is dropped with a warning. |

Node-state and `workflow.checkout_shared` events print `Event persisted` after the write; others print `Event submitted (best-effort)`. Exit 1 for a missing or invalid argument or a failed required write.

### `validate workflows [name]`

Check workflow YAML, the files it references, and the project's pack settings.

```bash
archon validate workflows [name] [--workflow-source <dir>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--workflow-source <dir>` | Validate the workflows in `<dir>` (a checkout root or [a pack's own folder](#a-pack-folder-as-the-source)), split as [`workflow run --workflow-source`](#running-a-workflow-from-another-checkout) splits them. The path resolves against the shell's directory, not `--cwd`. |

```bash
archon validate workflows
archon validate workflows archon-review --json
archon validate workflows --workflow-source ~/dev/my-pack
```

Exit codes: 0 no errors (warnings allowed), 1 errors, an unknown workflow name, or a `--workflow-source` with no workflows.

With `--workflow-source`, only the source's own workflows are reported, and `--json` adds a top-level `source`.

`--json` prints `{ results, summary: { total, valid, errors, warnings } }`. An unknown name prints `{ error, suggestions, available }`.

<details><summary>What it checks</summary>

- YAML syntax, DAG structure, command files, MCP configs, skill directories, provider compatibility, tier and alias refs.
- Static environment reads in scripts: an unprovided `INPUTS_*` read is an error when inputs are declared, others warn. See [Variables](/reference/variables/#shell-quoting-in-bash-vs-script).
- Bundled and global workflows may not use a bare `@custom` alias; end a preference list in a tier or literal model, such as `['@reviewer', medium]`.
- `pack_settings`: values in `.archon/packs/<pack>.yaml` against each workflow's pack declaration, with the rules run start uses. A [`file: true`](/reference/workflow-language/#pack-settings) setting must name an existing file or be empty.
- `stops` (warning): an outcome of a step workflow that starts no step, leaves no ask or wait, and ends nothing, so a run ending with it [stops its item](/guides/workflow-triggers/#when-nothing-follows-a-run).
- `display`: an in-flow stage, step, outcome or option with no display words warns. A `replaces` entry naming a live workflow, a workflow replaced twice, a mark whose `means` is not `returns` or `approves`, or a `display.results` pointer `output_format` does not declare is an error.
- `pack_bindings` (error): a binding naming a workflow the pack's `archon-plugin.json` does not list under `entrypoints`, or a [wake binding](/guides/workflow-triggers/#start-a-stage-when-what-an-item-waits-for-happens) reading an `{ input: <name> }` its `wake.workflow` does not declare. [`pack bindings`](#pack-bindings) refuses the same bindings.
- `pack_forge` (warning): a [forge need](/reference/workflow-language/#pack-forge-needs) no installed plugin serves.
- Beside an `archon-plugin.json`: `manifest_unknown_key` warns on an undeclared key; `manifest_skill` errors on a skill folder without `SKILL.md`.

Installed trigger files are checked by [`trigger check`](#trigger-check), not here.

</details>

### `validate commands [name]`

Check command files and scripts: the name is valid, the file resolves, and it is not empty. Scripts in `.archon/scripts/` and `~/.archon/scripts/` are checked too; a script whose runtime is not on `PATH` warns.

```bash
archon validate commands [name] [--json]
```

Exit codes: 0 no errors, 1 errors.

## Worktrees

See [Worktrees](/guides/worktrees/) for how runs get and lose worktrees. `isolation` commands act on every registered project and run from any directory.

### `isolation list`

List active worktree and container environments by project, with branch, path, platform, last activity, and any cleanup skip reason.

```bash
archon isolation list
```

It also retires the record of a worktree whose folder is gone, unless a run can still claim it. A container's `no run (orphan)` or `run lookup failed` does not make it eligible for cleanup.

### `isolation cleanup [days]`

Remove eligible worktrees inactive for `[days]` (default 7) and eligible containers created `[days]` ago or more. With `--merged`, remove worktrees whose local work Git or a pull request proves merged, regardless of age.

```bash
archon isolation cleanup [days]
archon isolation cleanup --merged [--include-closed] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--merged` | Remove worktrees whose branch ref and HEAD are covered by the base branch (ancestry or `git cherry` patch equivalence) or by one merged PR head. |
| `--include-closed` | With `--merged`: also accept a closed, unmerged PR that covers the work. |

```bash
archon isolation cleanup 14
archon isolation cleanup 0          # containers now
archon isolation cleanup --merged
```

Exit codes: 0 done (skips included), 1 any removal, image release or project sweep failed.

Cleanup keeps:

- an environment a running, pending or paused run holds, or one a start handed a worktree still waits for;
- a failed run's environment until `--merged` covers it or it has been inactive past the window, then reports `Released failed run <id> (merged|PR closed|stale)`. Resuming that run afterwards fails; start a fresh one or [`workflow abandon`](#workflow-abandon) it sooner;
- under age cleanup, any worktree whose HEAD or branch holds a commit on no remote (`<n> unpushed commit(s); remove it explicitly with archon complete <branch> --force`);
- an environment whose originating platform is no longer registered, or that lacks Archon's stored creation proof;
- local branches Archon did not create (age cleanup only);
- remote branches, always. See [Recovering remote branch cleanup](#recovering-remote-branch-cleanup).

`--merged` judges against `worktree.remote`, else `origin`, and skips a repository with neither. A failed PR lookup keeps the environment. PR evidence needs the `gh` CLI. A project whose checkout is missing is reported, not checked. Do not commit in a worktree while cleanup runs.

<details><summary>JSON output (--merged)</summary>

One document, `{ "codebases": [...] }`. Each entry has `codebaseId`, `repositoryUrl`, `path` and a `kind`:

- `swept`: `result` with `removed`, `skipped`, `warnings`, `releasedFailedRuns`, `errors`;
- `repository-gone`: `environments` with `branchName`, `workingPath`;
- `failed`: `error`.

</details>

#### Recovering remote branch cleanup

Cleanup and `complete` never delete remote branches, because they cannot prove which registration owns one. Retrying does not change that. On GitHub, turn on **Automatically delete head branches** in the repository settings. To delete one by hand, confirm with the repository owner that the branch belongs to the completed work and no one is using or publishing it.

<details><summary>Manual deletion procedure</summary>

The reported branch is the local name; the remote ref may differ. Find the completed tip in a surviving branch, the run's logs, the PR's history, or a reflog. Keep any ref you cannot identify.

1. Check for redirects. If any of these print a value, verify the real receiving repository with its owner before going on:

   ```bash
   remote='<remote>'   # worktree.remote, default origin
   git config --get-all "remote.$remote.uploadpack"
   git config --get-all "remote.$remote.receivepack"
   git config --get-all "remote.$remote.vcs"
   ```

2. List destinations with `git remote get-url --push --all <remote>`. Pin each exact URL to an alias no `insteadOf` rule can rewrite:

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

3. Check each candidate with `git merge-base --is-ancestor <completed-tip-oid> <advertised-oid>`; fetch missing commits with `git_at_endpoint fetch --no-tags -- "$endpoint" '<full-remote-ref>'`. Ancestry does not prove ownership, and the default branch is never a target.

4. Re-read the advertisement, then delete with a lease on the verified OID:

   ```bash
   remote_ref='refs/heads/<verified-remote-branch>'
   verified_oid='<verified-oid>'
   git_at_endpoint push --force-with-lease="$remote_ref:$verified_oid" -- "$endpoint" ":$remote_ref"
   ```

   The lease refuses if the tip moved, not if the same commit was republished.

</details>

### `isolation cleanup schedule`

Install a host timer that runs `isolation cleanup --merged` on an install with no server. A server already runs this sweep.

```bash
archon isolation cleanup schedule install|remove|status [--interval <seconds>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--interval <seconds>` | `install` only. Positive integer, default 21600 (6 hours). On Windows, a whole number of minutes. |

```bash
archon isolation cleanup schedule install --interval 21600
archon isolation cleanup schedule status --json
```

Exit codes: 0 done, 1 refused or failed.

- One job per install, keyed on the real path of `ARCHON_HOME`. It runs at load and every interval, never overlapping.
- It records the executable, `ARCHON_HOME`, and the shell's `PATH` (must contain `git` and `gh`). To change them, `remove` and `install` again.
- `install` refuses a file-store install; merged cleanup needs the database.
- It uses the scheduler [trigger schedules](#trigger-schedules) use and logs to `ARCHON_HOME/schedules/<label>.log`. With no supported scheduler, `install` prints the command to schedule by hand.
- `--json` prints `ok` and `action`, plus `path` and `log` for `install`, `removed` for `remove`, and `installed`, `path`, `registered`, `log`, `lastRunAt` for `status`.

See [scheduling limits](/guides/workflow-triggers/#scheduling-limits) for login, sleep and environment caveats.

### `complete <branch> [branch2 ...]`

Remove a branch's worktree and local branch after its PR merges. The remote branch stays; see [Recovering remote branch cleanup](#recovering-remote-branch-cleanup).

```bash
archon complete <branch> [branch2 ...] [--force]
```

| Flag | Meaning |
| --- | --- |
| `--force` | Skip the uncommitted-change, live-run, open-PR, and unmerged or unpushed commit checks. It can delete the only copy of commits. Ownership checks still apply. |

```bash
git fetch --prune origin    # after GitHub deleted a squash-merged branch
archon complete feature-auth
```

Exit codes: 0 every branch completed or not found, 1 any branch failed.

Without `--force`, completion refuses:

- uncommitted changes in the worktree;
- an environment a running, pending, paused or resumable failed run, or a waiting start, can claim. A failed lookup refuses too;
- an open PR on the branch;
- commits that are not pushed, or not patch-equivalent to the base branch when the remote-tracking ref is gone.

A failed open-PR lookup warns and skips only that check.

## Identity, credentials and models

### `auth github`

Connect your GitHub identity through the device flow. Workflow commits then name you as author, and PR comments and pushes use your identity.

```bash
archon auth github
```

Needs GitHub App mode (`GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`) and `TOKEN_ENCRYPTION_KEY`; a single-`GITHUB_TOKEN` install does not. Open the printed `verification_uri` and enter the `user_code`. Tokens are stored encrypted in the database. Exit 1 when per-user GitHub is off, the identity cannot be resolved, or the code expires or is denied.

Your **CLI identity** is `ARCHON_USER_ID`, else `$USER` or `$USERNAME`. `ai`, `hold` and `trigger whoami` use it too.

### `ai`

Manage your AI provider credentials and the model configuration. Setup is in [Per-user credentials and AI Settings](/getting-started/ai-assistants/#per-user-credentials-and-ai-settings); the settings are in [Configuration](/reference/configuration/).

```bash
archon ai key set <provider>            # key from stdin or a masked prompt, never argv
archon ai login <provider>              # anthropic, openai (ChatGPT/Codex) or github-copilot
archon ai list | logout <provider>      # list prints metadata, never secrets
archon ai tier set <small|medium|large> <provider> <model> | tier list | tier unset <tier>
archon ai alias set <@name> <provider> <model> | alias list | alias unset <@name>
archon ai default <provider> [<model>]  # default assistant and direct-chat model
archon ai capacity [list] | capacity release <attempt-id>
```

| Flag | Meaning |
| --- | --- |
| `--scope <install\|user>` | For `tier`, `alias`, `default`: `install` (default) writes `~/.archon/config.yaml`; `user` writes your own preferences, which override it for runs and chats you start. |
| `--effort <e>` | For `tier set`, `alias set`: the reasoning effort. |

`--json` works on `tier list`, `alias list` and `capacity`. `tier unset` returns a tier to its built-in preset, which exists only for `claude` and `codex`. The older credential ids `claude`, `codex` and `copilot` are normalized with a notice. `capacity release` frees a `concurrency.providers` slot; use it only after you verify the owner process is gone.

```bash
echo "$KEY" | archon ai key set openrouter
archon ai tier set large claude claude-opus-5-5 --effort high --scope user
```

### `user`

Manage users, roles and linked platform identities as the local operator.

```bash
archon user list
archon user role <user-id> <admin|member>
archon user link <user-id> <platform>:<platform-user-id> [--move]
```

`--move` reassigns an identity linked to another user; without it the link fails and names both users. Ids are full ids from `user list`. See [Users and roles](/reference/security/#users-and-roles).

## Projects, state and integrations

### `project list`

List every registered project. Needs no server.

```bash
archon project list [--json]   # { "projects": [ { ...row, "key" } ] }
```

`key` is what `workflow attention --project` and `state --project` accept.

### `project add`

Register a project before its first run, as a first `workflow run` would. Needs no server.

```bash
archon project add [path] [--folder] [--base-branch <name>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--folder` | Register the directory itself as a [folder project](/guides/multi-repo-projects/). |
| `--base-branch <name>` | Store the base branch. First registration of a repository only. |

A subdirectory registers its repository root. Re-running on a registered project exits 0 and changes nothing. JSON is `{ "project", "registered" }`. Exit 1 for a missing directory, a non-git directory without `--folder`, `--folder` on a repository project, a second clone of a registered remote, or a `--base-branch` the remote lacks.

### `project config`

Show one project's merged config with secrets removed. Writes nothing.

```bash
archon project config <id|name> [--json]   # { "project", "config", "envKeys" }
```

Matched by id, then exact name. `envKeys` lists `env:` keys without values. An unknown or ambiguous project, or an invalid config, exits 1.

### state

Durable, audited JSON documents in a project or install scope, read on demand. See [Durable state documents](/reference/workflow-language/#durable-state-documents).

```bash
archon state get <name> [--raw]
archon state put <name> --if-revision <n> [--raw] [--lease|--release-lease] [--held]
archon state patch <name> [--if-revision <n>] [--lease|--release-lease] [--held]
archon state delete <name> [--if-revision <n>] [--held]
archon state log <name> [--limit <n>]
archon state list [--prefix <p>] [--values]
archon state claim
```

| Flag | Meaning |
| --- | --- |
| `--install` | Use install scope. |
| `--project <key>` | Outside a run: this project key instead of the working directory's. |
| `--if-revision <n>` | Write only if the latest revision is `n`. Required on `put`; `0` creates. |
| `--raw` | `put` stores stdin as a string; `get` prints a string unencoded. |
| `--lease`, `--release-lease` | In a run: take or return the lease in the same write. |
| `--held` | In a run: write only if this run holds the live lease. |
| `--values` | `list`: return live documents with their values. |

```bash
printf '{"ops":[{"op":"append","path":"/seen","value":123}]}' | archon state patch review/123 --if-revision 1
printf '[{"name":"work/7","ifRevision":4}]' | archon state claim   # in a run
```

Exit codes: 0 ok, 1 usage or storage, 2 `claim` found nothing, 3 conflict (`reason`: `revision_moved`, `lease_held`, `lease_not_held`), 4 value over 64 KiB, bad patch or non-text `--raw`, 5 the store does not know the calling run. Failures print `{ ok: false, error, code }` and record nothing.

- Patch ops are `set`, `remove`, `append` on RFC 6901 paths. Use `--if-revision` when the patch was computed from a read.
- A lease is live while its run is `pending`, `running`, `paused` or `failed`. Nothing expires it on age; abandon the run to free it.
- Inside a node, the run's project is used and the writer is the run and node.

<details><summary>JSON output</summary>

Every result has `scope`. `get`: `{ name, revision, value, lease }`; absent is revision `0`, value `null`; deleted adds `deleted: true`. `log`: revisions newest first. `list`: `documents` with revision, `updatedAt`, writer, lease. `lease`: `null` or `{ runId, nodePath, takenAt, live }`. `claim`: `{ claimed, skipped }`, where `claimed` is the new revision or `null`, and each `skipped` has `reason` `missing`, `revision_moved` or `lease_held`. A binary older than `state claim` fails on a claimed document.

</details>

### `metrics [name]`

Aggregate the metric records nodes return. See the [metrics guide](/guides/metrics/).

```bash
archon metrics [name] [--since <dur|ISO>] [--until <ISO>] [--subject <s>] [--project <id|name|key>]
               [--compare <ISO>] [--by-model <node> | --by-dimension <key>] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--since` | Window start: ISO time or a duration (`40m`, `24h`, `7d`, `2w`). Default `30d`. |
| `--until` | Window end, exclusive. Default now. |
| `--subject <s>` | Only records about this subject. |
| `--project` | Only this project; without a split or `--subject`, also its packs' [item metrics](/guides/metrics/#item-metrics-a-pack-declares). |
| `--compare <ISO>` | Split by runs started before or after this time. |
| `--by-model <node>` | Split by the model that ran `<node>`. Not with `--compare` or `--by-dimension`. |
| `--by-dimension <key>` | Split by `metric_dimensions` value. |

```bash
archon metrics factory.prs_merged --since 7d
```

`--json` prints the `MetricsReport` `GET /api/metrics` returns. Exit codes: 0 ok, 1 usage, 2 no run in the window ran the `--by-model` node or no record has the `--by-dimension` key, 4 a record was refused. Records that conflict with their metric's first definition are skipped and named on stderr.

### `tracker`

Bring the [item tracker](/guides/workflow-triggers/#show-progress-on-the-items-tracker) up to date without a server. Needs the SQL store.

```bash
archon tracker sync [--json]
archon tracker release <project> [--json]
```

`sync` runs the server's pass once over every `itemTracker` project. JSON is `{ ok, projects }`, each with `outcome`: `scanned` (`posted`, `notPosted`), `held` by another process, `misconfigured` or `failed`. Exit 1 when any project is `misconfigured` or `failed`.

`release` frees a pass held by a process this host cannot prove gone. Exit 1 when the holder is alive on this host or the project is not tracked. Confirm the holder is gone first, or a comment can post twice.

### `chat <message>`

Send one message to the orchestrator in a new conversation and print the reply. No `--json`. To launch work from the CLI, use `archon workflow run <name> --project <owner/repo>`.

```bash
archon chat "What does the orchestrator do?"
```

### `trigger`

Start workflows from deployment bindings and inspect their admission. Every subcommand prints JSON. A running server hosts the same bindings for its host (`ARCHON_TRIGGER_HOST`, else the host name). See [workflow triggers](/guides/workflow-triggers/).

| Subcommand | What it does |
| --- | --- |
| `fire --config <file>` | Record a start and drain its host. See [`trigger fire`](#trigger-fire). |
| `drain --host <host-id>` | Prepare pending bindings and admit queued work. |
| `add <file>` | Copy a `.json` file into `ARCHON_HOME/triggers/` atomically. Run `check` after. |
| `check` | Check every binding. See [`trigger check`](#trigger-check). |
| `inspect <receipt-or-request-id>` | Disposition, blockers, `requestedBy`, recovery commands. |
| `execute <request-id> --host <host-id>` | Run an admitted request in the foreground. |
| `withdraw <queued-request-id>` | Withdraw untouched queued work. |
| `recover-preparation <receipt> <binding> --owner <id> --yes` | Reset preparation once its recorded owner has stopped. |
| `schedule <install\|status\|remove> --config <file>` | See [Trigger schedules](#trigger-schedules). |
| `whoami` | Your Archon user id, for `runAsUserId`. |
| `list [--limit <1-1000>]` | Recent receipts (default 50). |

Each `list` receipt adds `itemKey`, `hold`, `runLimit`, `refusedBindings`, and `awaitingExecution`: admitted starts no executor claimed. `state: unowned` means run `trigger execute` once; `unknown` means `trigger inspect` first.

A CLI process that ends a run starts the bindings its completion owes, then drains every host this install's trigger files name.

#### `trigger fire`

Record one start from a binding file, then admit, queue or skip it.

```bash
archon trigger fire --config <file> [--delivery-id <key>] [--inputs <file>] [--input <name>=<value>]...
                    [--item <key> | --no-item] [--priority]
```

| Flag | Meaning |
| --- | --- |
| `--delivery-id <key>` | Deduplicate within the source. Reuse with other inputs is refused. |
| `--inputs <file>` | Event inputs as a JSON object. |
| `--input <name>=<value>` | One text event input; repeatable; not also in `--inputs`. |
| `--item <key>`, `--no-item` | Name the item, or none. See [Items](#items). |
| `--priority` | Give the item [priority](#workflow-priority) once. Refused with no item. |

- A failed preparation exits nonzero with the refusal. A [forge-needs](/reference/workflow-language/#pack-forge-needs) refusal stores `forgeRefusal`.
- If another process is preparing the binding, it waits a minute, then exits 0 with `"status": "preparing"` and names `recover-preparation`.
- A file with `on.runEnded.checkout` or `on.asksSettled.checkout` is refused; the message names the `workflow run --adopt` command.
- Inside a node, the calling run and node are recorded as `sourceActor`. A stale `WORKFLOW_ID` fails instead of firing.

#### `trigger check`

Check every trigger binding and installed timer against the workflows it starts. Reads only. Exits nonzero when a binding has a problem or a file does not read. See [check bindings after an update](/guides/workflow-triggers/#check-bindings-after-an-update).

```bash
archon trigger check
```

Definitions come from the binding's base, else the default branch, plus the launch checkout's uncommitted changes. JSON fields:

- `runEnded`, `asksSettled`: files with `on`, each with `problems`. `bindings`: other files and installed timers.
- `stops`: outcomes after which a run on an item would [stop the item](/guides/workflow-triggers/#when-nothing-follows-a-run).
- `observing`, `unobservedWakes`: observed sources and their [wake job](#wake-timers).

`stops`, `observing` and `unobservedWakes` are reports and do not change the exit code. Problems include a missing workflow, an undeclared outcome, option or input, a required input nobody supplies, a missing `launch.cwd`, an unlinked binding that restarts its own workflow, two files binding the same outcome to the same stage, and a timer whose file is gone. On `store: files`, any file with `on` is refused.

#### Trigger schedules

Register a timer binding with the OS scheduler, so it fires with no Archon process running. See [Configure a native schedule](/guides/workflow-triggers/#configure-a-native-schedule).

```bash
archon trigger schedule install|status|remove --config <timer-binding.json>
```

The job runs `archon trigger fire --config <file>` every `schedule.intervalSeconds` as you, from `launch.cwd`, with only `ARCHON_HOME` and `PATH` set. Its label is `com.archon.trigger.<id>`, and output goes to `ARCHON_HOME/schedules/<label>.log`.

| Platform | Scheduler | Files |
| --- | --- | --- |
| macOS | launchd | `~/Library/LaunchAgents/<label>.plist` |
| Linux | systemd user timer | `<label>.timer`, `.service` in `~/.config/systemd/user` |
| Windows | Task Scheduler | `<label>.xml`, `.cmd` in `ARCHON_HOME\schedules` |

- `install` is idempotent. A changed job under the same label is refused with the `remove` and `install` commands to run. Without a supported scheduler it prints the command to [run by hand](/guides/workflow-triggers/#drive-the-same-commands-from-another-scheduler).
- `status` prints `installed`, `registered`, `path`, `log` and `lastRunAt`.
- `remove` deletes only what `install` wrote and keeps the log.

<details><summary>Windows rules and removing a job by hand</summary>

On Windows the task runs only while you are logged on. Its action is `conhost.exe --headless` running the installing `archon`, so read failures from the log: the task's last result is conhost's. The interval must be whole minutes from 1 minute to 31 days. No path or `PATH` entry may contain `"`, and neither `ARCHON_HOME` nor the `archon` path may contain `%`. A tick that arrives while the previous `trigger fire` still runs is skipped.

To remove a job by hand: `launchctl bootout gui/$(id -u)/<label>` and delete the plist; `systemctl --user disable --now <label>.timer`, delete both units and run `systemctl --user daemon-reload`; or `schtasks.exe /Delete /TN \Archon\<label> /F` and delete the `.xml` and `.cmd`.

</details>

#### Items

An item is the durable thing runs are about: a key of 1 to 200 characters within a project, such as an issue reference. See [Items, stages and bindings](/guides/items-and-stages/#an-item). Items need the database store and a registered project.

A fire picks its item from `--item`, then the binding's [item mapping](/guides/workflow-triggers/#put-a-start-on-the-item-its-event-names), then the calling run's item. Inheriting into another project is refused: pass `--item` or `--no-item`. `--adopt` and `--supersedes` without `--item` stay on the continued run's item.

A fresh start on an item uses the [run config](#per-run-config-files) of its latest run, unless `workflow run` passes `--config` or `--config-from-run`. If that run cannot be read, the start is refused. One run of a workflow works an item at a time.

Read and record items with [`workflow runs --item`](#workflow-runs), [`workflow items`](#workflow-items), [`workflow result`](#workflow-result), [`workflow merged`](#workflow-merged), [`workflow rule`](#workflow-rule), [`workflow landing`](#workflow-landing) and [`workflow link`](#workflow-link).

### `hold`

Hold all new work on the install, or lift the hold. It is stored in the database and stays until lifted. See [Hold all new starts](/guides/workflow-triggers/#hold-all-new-starts-on-an-install).

```bash
archon hold set [--json]    # { hold: { setBy, setAt }, alreadySet }
archon hold lift [--json]   # { lifted, drainedHosts, failures, elsewhere }
```

While held, fires and hand-offs record receipts but admit nothing, `trigger drain` drains nothing, and a hand start waits (`--no-wait` refuses it). Running and paused runs continue. `lift` drains every host the trigger files name; held work for other hosts is listed in `elsewhere`. A failed drain exits 1, but the hold is still lifted. Needs the database store.

### `pack graph`

Show a pack's stages, their outcomes and the [run-ended](/guides/workflow-triggers/#start-a-stage-when-a-run-on-an-item-ends) and [asks-settled](/guides/workflow-triggers/#start-a-stage-again-when-its-asks-are-answered) arrows between them in this install. [Items, stages and bindings](/guides/items-and-stages/#see-it-all) explains stages and bindings.

```bash
archon pack graph <pack> [--workflow-source <dir>] [--json]
```

`--workflow-source <dir>` discovers the pack there, including [a pack's own folder](#a-pack-folder-as-the-source); arrows still come from `--cwd`'s project.

- Arrows print as `<stage>:<outcome> -> <stage>` or `<stage>:asks(<settled>) -> <stage>`. An arrow is `active` when a trigger file launches it here; `[active, refused: <problem>]` marks one a run would refuse.
- `(item stops)` marks outcomes after which a run on an item stops it.
- Workflows that failed to load are listed after the graph. An invalid trigger file fails the command.

`--json` matches `GET /api/packs/{pack}/graph`; see [the shape](/guides/workflow-triggers/#see-how-a-packs-stages-connect).

### `pack bindings`

Write the [bindings a pack declares](/reference/workflow-language/#pack-bindings) as files for one repository. Registers and schedules nothing. See [Bindings connect the stages](/guides/items-and-stages/#bindings-connect-the-stages).

```bash
archon pack bindings <pack> --repo <host>/<owner>/<name> [--host <id>] [--run-as <user-id>] [--cwd <dir>]
  [--out <dir>] [--config <file>] [--workflow-source <dir>] [--only <id,...>] [--labellers <login,...>] [--force] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--repo` | Required. The repository, such as `github.com/acme/widgets`. |
| `--host <id>` | Execution host. Default `ARCHON_TRIGGER_HOST`, else the host name. |
| `--run-as <user-id>` | User the runs act as. Default yours. |
| `--cwd <dir>` | Checkout the runs launch in. Default: the `--repo` checkout you are in. |
| `--out <dir>` | Default `~/.archon/bindings/<owner>/<name>`. |
| `--config <file>` | Default [run config](#per-run-config-files); an item keeps its own. |
| `--workflow-source <dir>` | Discover the pack's workflows here. |
| `--only <id,...>` | Write only these bindings. |
| `--labellers <login,...>` | Only these logins start label bindings. |
| `--force` | Replace existing files; otherwise one existing file refuses all. |

`<pack>` is a folder name (`sdlc-reference`) or `<owner>.<name>`. Defaulted values are printed. Timer and fire bindings become `trigger fire` files, event bindings become entries for the GitHub source config, and run-ended and asks-settled bindings become trigger files, checked as `trigger check` would before any is written. `--json` prints `{ pack, defaulted, written: [{ id, kind, path }] }`.

```bash
archon pack bindings sdlc-reference --repo github.com/acme/widgets
archon trigger add <printed-file>.json && archon trigger check
```

### `forge`

Run one forge operation through the installed forge plugin. Output is JSON; exit 1 when `ok` is false. See [Forge operations](/reference/forge/); `archon forge <op> --help` shows an operation's fields.

```bash
archon forge <op> --data <json> | --data-file <path>
```

`--data-file` keeps authored text, such as a PR body, out of argv. `script:` nodes call the same operations with `forge(op, request)` ([`script types`](#script-types)).

| Operation | Does |
| --- | --- |
| `metadata` | Plugin metadata for a host, without credentials. |
| `check` | Plugin, operations and credential for a host, `remote` or `repo`; exit 1 with reason and `remedy`. See [Check forge access](/reference/forge/#check-forge-access-before-a-run-spends). |
| `resolve`, `actor.self` | Resolve a remote; the account the plugin acts as. |
| `repo.overview`, `repo.file`, `repo.labels.list`, `repo.label.ensure` | Repository facts, a file at a commit, labels. |
| `workitem.view`, `workitem.create`, `workitem.list`, `workitem.search`, `workitem.opened` | Read, create, list by label, search, list new issues. |
| `workitem.labels.set`, `workitem.label.add`, `workitem.label.remove`, `workitem.label.added` | Labels on an issue or PR. |
| `workitem.assignee.add`, `workitem.assignee.remove` | Assignees. |
| `workitem.comments`, `workitem.comment.upsert`, `workitem.close`, `workitem.edit-body` | Comments, close, body. |
| `pr.view`, `pr.files`, `pr.merge-state`, `pr.reviews`, `pr.threads` | Read a PR. |
| `pr.create`, `pr.edit-body`, `pr.ready`, `pr.draft`, `pr.close`, `pr.merge` | Change a PR, verified by reading back; `pr.merge` pins the approved head. |
| `pr.thread.reply`, `pr.thread.resolve`, `pr.review.submit` | Review threads and comment reviews. |
| `checks` (`checks.state`), `checks.commit`, `checks.logs`, `checks.rerun` | Checks on a PR or commit, logs, rerun. |
| `attachment.put`, `comment.upsert` | Store an image; write the marked PR comment. |

## Global options

These apply to every command.

| Option | Effect |
| --- | --- |
| `--cwd <path>` | Run as if started here. |
| `--quiet`, `-q` | Warnings and errors only; the default except for `serve`. Hides `workflow run` progress. |
| `--verbose`, `-v` | Debug logs. |
| `--json` | One JSON document and no logs, where supported. |
| `--chat-project-id <id>` | Workflow commands: confine run lookups and launches to one registered project; a run outside it, or an unregistered id, fails. |
| `--help`, `-h` | Help for the named command. |
| `--version`, `-V` | Version. |

### Logs

stdout carries only output; logs go to stderr, warnings and errors by default. `--verbose` or `LOG_LEVEL=debug` adds debug. `--json` and `workflow logs` print no logs, except the `env.cwd_keys_stripped` record at `LOG_LEVEL=debug`. `archon serve` logs at `info` on stdout. `archon validate workflows` reports workflow definition problems.

## Working directory

The CLI resolves `--cwd`, or the current directory, to a project: a subdirectory to its git root, a linked worktree to its source project, a registered folder (exact match wins) to itself. Listing commands never register; others register on first use, or use [`project add`](#project-add).

A second clone of a registered remote is refused. Name the project instead; see [Running a workflow from another checkout](#running-a-workflow-from-another-checkout):

```bash
archon workflow run <name> --project owner/repo --cwd /other/clone --no-worktree
```

The CLI reads workflows from disk, uncommitted changes included. A stored relative project path fails; see [Stored project path is relative](/reference/troubleshooting/#stored-project-path-is-relative).

## Environment

On startup, the CLI:

1. Removes every key named in `<cwd>/.env`, `.env.local`, `.env.development` and `.env.production`, so project keys never override Archon's auth. `archon doctor` lists them.
2. Loads `~/.archon/.env`.
3. Loads `<cwd>/.archon/.env`, which overrides it except `GH_CONFIG_DIR`.
4. Sets `CLAUDE_USE_GLOBAL_AUTH=true` when no Claude key or token is set.

Put install credentials such as `GH_TOKEN` in `~/.archon/.env`. See [target repo env isolation](/reference/security/#target-repo-env-isolation).

## Database

Without `DATABASE_URL`, the CLI uses SQLite at `~/.archon/archon.db`. With it, PostgreSQL. See [Database](/reference/database/).
