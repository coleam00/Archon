---
title: CLI Internals
description: Technical reference for the Archon CLI package — entry point flow, command routing, worktree logic, and adapter details.
category: contributing
area: cli
audience: [developer]
status: current
sidebar:
  order: 2
---

Technical reference for understanding CLI internals.

## Package Structure

```
packages/cli/
├── src/
│   ├── entry.ts            # Entry point of the compiled binary: runs one bun script step, or loads cli.ts
│   ├── cli.ts              # Entry point of a source run, and process boot (env loading, console, exit)
│   ├── run-cli.ts          # Argument parsing, project gate, routing, exit codes
│   ├── commands/
│   │   ├── workflow.ts     # workflow route module: loads each subcommand's module on first call; event emit
│   │   ├── workflow-control.ts # a resumed run's detached owner (`workflow run --internal-resume-run`)
│   │   ├── operator-operations.ts # serves every operator-table operation from its declaration (flags, JSON envelope, exit 2 on a refusal)
│   │   ├── workflow-list.ts # workflow list/test: the commands that discover workflow definitions
│   │   ├── workflow-query.ts # workflow status/get/runs/logs/wait: run reads, no definition discovery
│   │   ├── workflow-run-*.ts # a resumed run executed in-process (select, admit, launch, execute) and workflow dry-run
│   │   ├── isolation.ts    # isolation list/cleanup (list/merged-cleanup delegate to @archon/core/operations)
│   │   ├── isolation-schedule.ts # isolation cleanup schedule: the merged-cleanup OS timer, installed through triggers/native-schedule
│   │   ├── setup.ts        # setup command implementation
│   │   ├── chat.ts         # chat command implementation
│   │   ├── validate.ts     # validate command implementation
│   │   └── version.ts      # version command
│   ├── utils/
│   │   └── exit-codes.ts   # every exit code above 1 and its meaning: commands return it, --help prints it
│   └── adapters/
│       └── cli-adapter.ts  # IPlatformAdapter for stdout
└── package.json            # Defines "archon" binary
```

## Entry Point Flow

```
┌─────────────────────────────────────────────────────────────────┐
│ archon <command> [subcommand] [options] [arguments]             │
└─────────────────────────────────┬───────────────────────────────┘
                                  │
                                  ▼
┌─────────────────────────────────────────────────────────────────┐
│ strip-cwd-env-boot  (first import, side-effect)                 │
│   refuseCheckoutInstallKeys(): from source, exit 1 if a .env*   │
│   at the Archon checkout root names an install-only key.        │
│   stripCwdEnv(): deletes Bun-auto-loaded <cwd>/.env* keys from  │
│   process.env + CLAUDE_CODE_* session markers, but never the    │
│   install-only keys. A telemetry value goes only when it may    │
│   come from those files, there or in a directory above, and     │
│   does not opt out; losing one turns telemetry off.             │
│   loadArchonEnv logs env.cwd_keys_stripped at debug.            │
│   refuseAutoloadedInstallKeys(): exit 1 if Bun autoloaded       │
│   <cwd>/.env* naming an install-only key (no --no-env-file).    │
└─────────────────────────────────┬───────────────────────────────┘
                                  │
                                  ▼
┌─────────────────────────────────────────────────────────────────┐
│ loadCliEnv(cwd) — wraps loadArchonEnv with identity protection  │
│   1. ~/.archon/.env        (home scope)                         │
│   2. <cwd>/.archon/.env    (repo scope, exceptions below;       │
│      may turn telemetry off, never on or elsewhere)             │
│   Emits one [archon] loaded N keys from <path> line per file    │
│   when N > 0 and ARCHON_VERBOSE_BOOT=1 or LOG_LEVEL=debug/trace.│
└─────────────────────────────────┬───────────────────────────────┘
                                  │
                                  ▼
┌─────────────────────────────────────────────────────────────────┐
│ run-cli.ts  Parse arguments                                     │
│                 --cwd, --branch, --no-worktree, --help          │
└─────────────────────────────────┬───────────────────────────────┘
                                  │
                                  ▼
┌─────────────────────────────────────────────────────────────────┐
│ run-cli.ts  Project resolution                                  │
│                 Honor folder selection and registered folders;  │
│                 otherwise resolve the nearest Git checkout      │
└─────────────────────────────────┬───────────────────────────────┘
                                  │
                                  ▼
┌─────────────────────────────────────────────────────────────────┐
│ run-cli.ts  Route to command handler                            │
│                 switch(command) → workflow | isolation | version│
└─────────────────────────────────┬───────────────────────────────┘
                                  │
                                  ▼
┌─────────────────────────────────────────────────────────────────┐
│ run-cli.ts  Return the exit code, always closeDatabase()        │
└─────────────────────────────────────────────────────────────────┘
```

**Code:** `packages/cli/src/entry.ts` (compiled binary), `packages/cli/src/cli.ts` (boot), `packages/cli/src/run-cli.ts` (dispatch)

A compiled binary starts at `entry.ts`, which loads only the flag of its script-step mode before `cli.ts` strips the env; `check:cli-import-boundary` fails on any other static import there.

Repository env normally overrides home env. The CLI preserves the user-scope `GH_CONFIG_DIR` (including its absence), so repository env cannot redirect the stored gh login. Inside a workflow, and in the start-time forge check of a pack that declares `forge:` (the check spawns the CLI with `ARCHON_RUN_GITHUB_IDENTITY=1`), inherited GitHub identity values take precedence over both env files, including empty values that disable host credentials. See [forge plugin configuration](/reference/forge/#plugin-configuration).

**Project resolution:**

- `workflow run` and `workflow try` name their project with `--project` and resolve none from the working directory. A project is registered first with `archon project add --path <dir>`, with `--folder` for a directory that runs in place, with or without Git.
- A registered folder and its ordinary descendants resolve to the folder directory. Archon runs folder workflows in place without managing a worktree, branch or PR.
- A Git repository nested inside a registered folder retains its own repository identity. Other Git paths resolve to the nearest repository root, preserving linked-checkout ownership.
- A command that acts on the working project, run in a directory that is in no Git repository and no registered folder, exits with code 1 and names `archon project add --path <dir> --folder`.
- `workflow dry-run` and fixture tests can inspect local files without registration. On a readable registry they honor folder ownership; if lookup fails they use the proven Git root or supplied directory. `workflow list` and `validate` retain their Git-root fallback when the registry cannot open.
- `version`, `help`, `setup`, and `chat` bypass project resolution.

---

## `workflow list` Flow

```
┌──────────────────────────────────────────────────────────────────┐
│ archon workflow list [name] [--full] [--json]                    │
└──────────────────────────────┬───────────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ workflow-list.ts  workflowListCommand(cwd, { name, full, json }) │
└──────────────────────────────┬───────────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ @archon/workflows/workflow-discovery                             │
│ discoverWorkflowsWithConfig(cwd, loadConfig)                     │
│ - Loads bundled defaults                                         │
│ - Searches .archon/workflows/ recursively                        │
│ - Merges (repo overrides defaults by name)                       │
└──────────────────────────────┬───────────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ Optional name resolution; project errors remain in the result    │
│ full=false: bounded description + structured truncation state    │
│ full=true: exact authored description                            │
└──────────────────────────────┬───────────────────────────────────┘
                               │
               ┌───────────────┴───────────────┐
               │ json=true                     │ json=false
               ▼                               ▼
┌──────────────────────────┐   ┌───────────────────────────────────┐
│ JSON output to stdout    │   │ Human-readable list to stdout     │
│ descriptionTruncated     │   │ shortened descriptions carry     │
│ { workflows, errors }    │   │ the ` [truncated]` marker         │
└──────────────────────────┘   └───────────────────────────────────┘
```

**Code:** `packages/cli/src/commands/workflow-list.ts`

---

## In-process resume flow

`archon workflow run` does not execute a run in the CLI process: it records the start through
the operator table's `runStart` operation, whose host executor runs it, and follows the run's
transcript. The CLI process executes a workflow only as a resumed run's detached owner
(`workflow run --internal-resume-run <id>`, spawned by `cliContinueRun` in
`workflow-detach.ts`), and traces one for `workflow dry-run`.

```
┌─────────────────────────────────────────────────────────────────┐
│ continueResumedRun()   (workflow-control.ts)                    │
│ - runResume admits the run again in the executing process       │
└─────────────────────────────────┬───────────────────────────────┘
                                  │
                                  ▼
┌─────────────────────────────────────────────────────────────────┐
│ selectRunWorkflow()                                             │
│ - Discover from the source the run froze                        │
└─────────────────────────────────┬───────────────────────────────┘
                                  │
                                  ▼
┌─────────────────────────────────────────────────────────────────┐
│ admitRunExecution()                                             │
│ - Capability gate                                               │
└─────────────────────────────────┬───────────────────────────────┘
                                  │
                                  ▼
┌─────────────────────────────────────────────────────────────────┐
│ prepareForegroundLaunch()                                       │
│ - Destination, project, the run's checkout, AI config           │
└─────────────────────────────────┬───────────────────────────────┘
                                  │
                                  ▼
┌─────────────────────────────────────────────────────────────────┐
│ provisionWorkspace()                                            │
│ - Folder seam; a container run restarts its container once      │
│   the engine admits the resume                                  │
└─────────────────────────────────┬───────────────────────────────┘
                                  │
                                  ▼
┌─────────────────────────────────────────────────────────────────┐
│ executeOwnedRun()                                               │
│ - Signal guard, progress, engine resume, wait, teardown, result │
└─────────────────────────────────────────────────────────────────┘
```

**Code:** `executeResumedRun` in `packages/cli/src/commands/workflow-run-owned.ts`, which owns the
durable-wait loop. The phases live in `workflow-run-admission.ts`, `workflow-run-launch.ts` and
`workflow-run-execution.ts` beside it. `workflowDryRunCommand` in the same file traces a
workflow through `runDryRun` (`workflow-dry-run.ts`) and creates no run.

---

## `workflow event emit` Flow

```
┌──────────────────────────────────────────────────────────────────┐
│ archon workflow event emit --run-id <run-id> --type <type> [...] │
└──────────────────────────────┬───────────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ run-cli.ts  Validate --run-id, --type (required)                 │
│         Validate --type against WORKFLOW_EVENT_TYPES              │
│         Parse --data as JSON (warn + skip if invalid)            │
└──────────────────────────────┬───────────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ workflow.ts  workflowEventEmitCommand(..., cwd)                   │
│              Resolve an unambiguous run-id prefix                 │
│              Node state: persistWorkflowEvent(...)               │
│              Observability: createWorkflowEvent(...)             │
│              Run-ID resolution may fail                           │
└──────────────────────────────────────────────────────────────────┘
```

**Code:** `packages/cli/src/run-cli.ts` (case 'event'), `packages/cli/src/commands/workflow.ts:workflowEventEmitCommand`

**Contract:** The shared `isNodeStateEventType` predicate routes node-state events through
`persistWorkflowEvent`, which propagates storage failures. The CLI prints `Event persisted`
only after that write succeeds. Other events use `createWorkflowEvent` and retain best-effort
persistence: `Event submitted (best-effort)` does not guarantee storage. Run-ID resolution
can fail before either write.

---

## `isolation list` Flow

`isolation list`, `isolation cleanup --days <n>`, `isolation cleanup --merged` and
`isolation complete --branch <b>` are the `isolationList`, `isolationCleanupStale`,
`isolationCleanupMerged` and `isolationComplete` entries of the operator operation table
(`packages/core/src/operations/isolation-operations.ts`), routed from their declarations
like every operator operation. `--merged` is the `isolationCleanupMerged` address's mode flag: it
selects that entry and carries no input. Each run refuses a file-store install. The CLI
only prints the result (`packages/cli/src/commands/isolation-operation-text.ts`).
Completion's run is `completeBranch` (`packages/core/src/operations/isolation-complete.ts`);
its checks live in `packages/core/src/services/cleanup/completion-checks.ts`, and its removal
is `removeEnvironment`, as for the sweeps.

```text
archon isolation list → environments operation
  │
  ├─ @archon/core listEnvironments()
  │    ├─ isolationDb.listAllActiveWithCodebase()
  │    ├─ For each codebase: isolationDb.listByCodebaseWithAge()
  │    └─ Return environments grouped by codebase; read only, nothing is reconciled
  │
  ├─ Name each project with its remote masked (maskRemoteCredentials)
  │
  ├─ @archon/core listContainerEnvironments()
  │    ├─ isolationDb.listActiveContainerEnvironments()
  │    ├─ getRunByIsolationEnvId() for each container
  │    │    └─ Return matched run or null; throw on query/status errors
  │    └─ Build summaries; catch lookup errors and set runStatus: lookup-failed
  │
  └─ Return them beside the worktrees; the text names the run status, no run (orphan),
     or run lookup failed
```

**Code:** `packages/core/src/operations/isolation-operations.ts` (`isolationList`,
`listEnvironments`), `packages/core/src/services/cleanup/containers.ts`
(`listContainerEnvironments`), `packages/core/src/db/workflow-run-reads.ts`
(`getRunByIsolationEnvId`).

The container listing matches `metadata.isolation_env_id`; no match does not
establish that cleanup can remove the container. Cleanup checks wider live
ownership. A failed lookup is logged and displayed as `run lookup failed`.

---

## `isolation cleanup` Flow

```text
archon isolation cleanup --days <n> → cleanupStale operation → sweepStaleCleanup(n)
  │
  ├─ For each project: when its stored path is relative, throw the repair before touching
  │    anything; when its checkout is missing (checkoutExists), report its worktree
  │    records in repositoryGone and reconcile nothing; otherwise reconcile missing
  │    worktrees (preserve container rows). A throw stops the project, its containers
  │    included; its report keeps what it did, with the error
  │
  ├─ findStaleEnvironments(days), read after reconciliation, grouped by project
  │    └─ Filter provider = 'worktree'; none of a project whose checkout is missing
  │         └─ For each stale worktree, the same owners as the server's stale sweep:
  │              ├─ checkRemoval (stale settlement)
  │              │    ├─ Skip any with uncommitted changes
  │              │    ├─ Skip environments owned by resumable runs
  │              │    └─ Skip any with a commit no ref the remote advertises reaches
  │              │         (one fetch and ls-remote per repository, never tracking refs)
  │              ├─ removeEnvironment (removal claim, the checkout lease)
  │              │    ├─ Skip if anything holds it now (holder read inside the claim)
  │              │    ├─ Skip if uncommitted changes appeared since the check
  │              │    └─ provider.destroy; mark destroyed only after complete removal
  │              └─ Report its typed outcome: removed is cleaned, refused or held is skipped,
  │                   incomplete or a thrown check is failed; the next one still runs
  │
  └─ For each project: reapContainerEnvironments(days, project), even when no worktrees
     are stale, or its checkout is missing; a throw stops that project only, beside what it
     did, and the next one is still swept
       ├─ Skip containers owned by resumable runs
       └─ Container backend removes container and volume
            └─ Mark destroyed only after successful removal
```

**Code:** `sweepStaleCleanup` in `packages/core/src/operations/isolation-operations.ts`

---

## `isolation cleanup --merged` Flow

1. The `isolationCleanupMerged` operation's `sweepMergedCleanup` reads the codebases with an active
   worktree through `listWorktreeCodebases`, which reconciles nothing (unlike the stale
   sweep's per-project reconciliation), and calls `cleanupMergedWorktrees` for
   each codebase. A codebase whose sweep throws, or whose stored path is relative, is reported
   as `failed` and the next one is still swept; the result's `totals` are counted in core. When the
   codebase's checkout directory exists, `reconcileGhosts` first retires each unheld
   worktree whose own directory is missing. When the checkout directory does not
   exist, it returns `repository-gone` and does not sweep: without `--release-gone` it lists
   the codebase's worktree environments and keeps them (`released: false`); with it,
   `releaseGoneCheckouts` releases each record through the checkout lease and deletes its
   leftover directory only inside the project's worktree base (`released: true`). Otherwise
   it judges each environment as below.
2. `judgeBranchForRemoval` first gathers its evidence: base ancestry and patch
   equivalence, requiring coverage of both the branch ref and worktree HEAD, then the
   PR evidence from `readBranchPrEvidence`, which `archon isolation complete` also uses: the
   branch-name PR (an open one when there is one, else the newest) and the PRs associated
   with each tip (step 3). An open PR among them produces `open-pr`, and a failed lookup
   `pr-unavailable`, before Git integration or any PR can authorize removal. Then Git integration produces `merged`. A merged PR authorizes
   removal only if its head covers every existing local tip: worktree HEAD and
   recorded branch ref (`isRevCoveredBy`). With neither tip left, its state suffices.
3. `getPrsForCommit` discovers candidates from HEAD and then the branch tip, querying
   equal tips only once; the branch PR is judged first. A merged candidate must cover
   both tips by itself, and coverage is never combined across PR heads.
4. Missing candidate heads are fetched from the configured remote. A comparison
   failure immediately stops judgment for that environment, reports the error, and
   retains the worktree without trying later candidates. Lookup failure produces
   `pr-unavailable`; both failures keep the environment and prevent scheduled stale deletion.
5. Commit association lookup first requests associated PRs. A nonempty result skips
   commit inspection. If the lookup fails or returns no PRs, it queries GitHub's object
   by OID in the configured repository. After an empty association or a structured HTTP 422 rejection, an
   error-free response with an accessible repository and a null object produces
   `UNKNOWN_COMMIT`; this proves absence only in that repository. It does not
   establish absence across GitHub. Lookup errors and malformed responses stay
   `UNAVAILABLE`, even if object inspection returns null, except for that confirmed
   422 rejection. HTTP 422 alone does not prove absence. An unknown tip does not stop
   inspection of other tips or covering candidates. Without eligible proof, an unknown
   commit produces `unknown-commit`, reporting that no PR covers all local work because
   a local commit was not found in the configured repository, and preventing scheduled
   stale deletion. The
   remaining verdicts are `unmerged`, or `unjudgeable` when the branch ref is gone
   and no PR answers.
   Manual merged cleanup reports all of these. Ordinary `unmerged` can still
   proceed through the scheduled age policy and its unpushed-commit checks.
   On `unmerged` (never `unknown-commit`: a commit the repository lacks is on none
   of its refs), both sweeps first call `checkOnRemoteRemoval`
   for a run's own worktree (generated task branch, platform that does not retain
   workspaces): `checkRemoval` with the `on-remote` settlement, which every owner
   locks, lets the sweep remove it without touching the remote branch when it is
   clean and every local tip is reachable from a ref the remote advertises
   (`sweepRemoteTips`; tracking refs never count). Before the first judgment in a
   repository, the sweep fetches its remote once through the same reader, so the
   Git-integration check above reads a current base.
6. A `merged` or explicitly included `pr-closed` verdict reaches `checkRemoval`: dirty worktrees and running, pending,
   or paused owners stay. A failed run's lock may be released by this settlement.
   `provider.destroy` removes the worktree and local branch, then retires the
   registration. Every removal goes through the checkout lease (`withCheckoutRemoval`), which
   reads the checkout's holders again once its claim is committed, with the settlement's
   release of a failed run: a run, a start handed the checkout, or open asks or waits that
   will hand it on, including one that appeared after `checkRemoval`, keeps the checkout,
   and the sweep reports it as skipped.
   From the claim on, every start onto the checkout is refused by one predicate
   (`claimCheckoutReleased`), read in the transaction that moves the run: a pending run's
   claim, a failed or paused run's resume, and a cancelled fan-out child's recovery. Each
   locks the run row, then the checkout's records (`lockRunCheckout`), before it reads the
   predicate, so it and the removal claim never pass each other. Adoption refuses through
   the claim on the registration row itself. A start that names a branch (`--branch`, or a
   trigger or API launch with a branch) refuses before it creates a run when the lease says
   the worktree is promised to another start (a start handed it, or open asks or waits),
   even when a run also holds it. Remote branches are never deleted because ownership cannot be
   proved after retirement; completion and merged cleanup note one still on the remote.

Manual `includeClosed` also authorizes closed PRs whose head covers every local tip,
with a `pr-closed` verdict and `PR closed` release reason. Scheduled cleanup does not
opt in. A base inspection failure immediately stops judgment for that environment,
reports the error, and retains the worktree without trying PR evidence. The optional
`gh` CLI currently provides GitHub evidence. An unsupported remote returns `NONE` (no PR proof).
For a GitHub remote, missing `gh` or another lookup failure returns `UNAVAILABLE`,
retaining and reporting the worktree and blocking scheduled stale deletion, even
when Git has already proved integration. A failed lookup is never an empty
successful response. No pack branch naming is used.

**Code:** `packages/core/src/services/cleanup/` — `merge-verdict.ts`,
`merged-sweep.ts`, `scheduled-sweep.ts`, `run-lock.ts` and `remove-environment.ts`.
PR reads live in `packages/isolation/src/pr-state.ts`; ancestry and head fetching
live in `packages/git/src/branch.ts`.

---

## CLI Adapter

Implements `IPlatformAdapter` for terminal output.

```
┌─────────────────────────────────────────────────────────────────┐
│ CLIAdapter                                                      │
├─────────────────────────────────────────────────────────────────┤
│ sendMessage(convId, msg) → Output to stdout                     │
│ getStreamingMode()       → 'batch'                              │
│ getPlatformType()        → 'cli'                                │
│ ensureThread()           → passthrough                          │
│ start() / stop()         → no-op                                │
└─────────────────────────────────────────────────────────────────┘
```

**Code:** `packages/cli/src/adapters/cli-adapter.ts:13-47`

---

## Key Dependencies

| Function | Package | Location | Purpose |
|----------|---------|----------|---------|
| `discoverWorkflowsWithConfig(cwd, loadConfig)` | `@archon/workflows/workflow-discovery` | `workflows/src/workflow-discovery.ts` | Find and parse workflow YAML |
| `executeWorkflow(...)` | `@archon/workflows/executor` | `workflows/src/executor.ts` | Run workflow steps |
| `getIsolationProvider()` | `@archon/isolation` | `isolation/src/factory.ts` | Get WorktreeProvider singleton |
| `conversationDb.*` | `@archon/core` | `core/src/db/conversations.ts` | Conversation CRUD |
| `codebaseDb.*` | `@archon/core` | `core/src/db/codebases.ts` | Codebase CRUD |
| `isolationDb.*` | `@archon/core` | `core/src/db/isolation-environments.ts` | Worktree tracking |
| `git.*` | `@archon/git` | `packages/git/src/` | Git operations |
| `closeDatabase()` | `@archon/core` | `core/src/db/connection.ts` | Clean shutdown |

---

## Conversation ID Format

CLI conversations use ID format: `cli-{timestamp}-{random}`

The random suffix contains 16 cryptographically random bytes encoded as 32 hex characters.

Generated at: `packages/cli/src/utils/conversation-id.ts`

---

## Worktree Reuse Logic

When `--branch` is provided:

1. **Lookup:** `isolationDb.findActiveByWorkflow(codebaseId, 'task', branchName)`
2. **Health check:** `provider.healthCheck(path)` on existing
3. **Branch verification:** Read the current local branch. Refuse a different branch or detached
   HEAD, naming the requested branch, actual branch, and path without changing the checkout.
4. **Reuse:** If found, healthy, and on the requested branch (refused when `--from` is given and is not in the worktree's history)
5. **Create:** If not found or unhealthy -- passes a `taskBranch: { kind: 'new', fromBranch }`
   selection to the provider when `--from` is specified. Adoption instead passes
   `taskBranch: { kind: 'existing', branch }`, which checks out that exact local branch
   without creating a child branch or syncing it to a remote.

Worktrees stored at: `~/.archon/workspaces/<owner>/<repo>/worktrees/<branch-slug>/`

---

## Exit Codes

| Code | Meaning |
|------|---------|
| 0 | Success. |
| 1 | Error, including a usage error of an operator-table command. Human-mode diagnostics go to stderr; JSON errors emit `ok: false` with the reason on stdout. |
| 2 | A refusal of an operator-table operation (`answer`, `withdraw`, `attention --ref`, `workflow cancel`, `workflow abandon`, `workflow pause`, `workflow resume`), with `refusal.code`. |

---

## Database Connection

- Connection opened on first database call
- Always closed in `finally` block after command completes
- **Default: SQLite** at `~/.archon/archon.db` (zero setup, auto-initialized)
- **Optional: PostgreSQL** when `DATABASE_URL` is set (for cloud/advanced deployments)

**Code:** `packages/cli/src/run-cli.ts`
