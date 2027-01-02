# Isolation & Worktree System Guide

> **Purpose**: Complete reference for how Archon creates, manages, and cleans up git worktrees for parallel development.
> **When to use**: Working on worktree lifecycle, debugging isolation issues, understanding where a start works.
> **Size**: ~350 lines — use a scout sub-agent to check relevance before loading.

---

## Branded Types (`packages/git/src/types.ts`)

Three branded string types prevent mixing up paths at compile time:

| Type | Factory | Rejects |
|------|---------|---------|
| `RepoPath` | `toRepoPath(s)` | empty string |
| `BranchName` | `toBranchName(s)` | empty string |
| `WorktreePath` | `toWorktreePath(s)` | empty string |

All factories throw `Error` on empty input. Always use these — never pass raw strings where branded types are expected.

---

## Isolation Request (`packages/isolation/src/types.ts`)

There is one request type, `IsolationRequest`. The start lanes (`packages/core/src/workflows/resource-start-lanes.ts`) and child runs (`child-isolation-resolver.ts`) build it, and both create the worktree through `createRegisteredWorktree` (`registered-worktree.ts`).

The branch is the one `taskBranch` names. With none named, it is `archon/task-{slug of the identifier}`, where a slug over 50 characters is cut and ends in a digest (`generatedTaskBranch`).

`createRegisteredWorktree` records every new worktree with `workflow_type` `task`. Records from older versions may carry `issue`, `pr`, `review` or `thread` (`ISOLATION_WORKFLOW_TYPES`); they are still read and cleaned up.

---

## Where a start works (`packages/core/src/workflows/resource-start-lanes.ts`)

The drain decides a start's lane when it prepares the start, and lays it out when the admitted run starts.

### Preparation: `bindingIsolation`
1. A hand-off (`checkoutFrom`) or a pull request (`checkoutPr`, the `pr_head` lane) wins; neither reaches this step.
2. `resolveBindingIsolation` reconciles the requested lane (`default`, `in-place`, `worktree` with a branch, a cut point or a base) with the workflow's `worktree.enabled` pin and the project kind (a folder project runs in place or in a container).
3. A `default` start that names a conversation and resolved to a fresh worktree works in the conversation's bound worktree instead (`conversationWorktree`): the conversation must be on this project and its `isolation_env_id` an active, healthy worktree with a branch. The lane becomes `worktree` on that branch, so admission keys it by branch and two starts never work in it at once.

### Execution: `executionLane`
- A named branch reuses the healthy active worktree on it, whichever start created it (`reusableBranchWorktree` → `findActiveByBranchName`), after refusing one promised to another start or whose HEAD is not that branch.
- Otherwise `createRegisteredWorktree` cuts one; it registers through `registerWorktree`, which rolls back a failed insert and keeps an adopted worktree on disk.
- After the lane is laid out, a worktree run whose start named a conversation (only such a run has `conversation_id`) binds its checkout to that conversation (`bindConversationCheckout`, guarded by project; a web run's hidden worker is not bound, so completion releases its worktree as any run's), which is what step 3 reads next time. A checkout a conversation is bound to is the conversation's: neither run completion (`assessCompletedRunWorktree`, and `assessChildWorktrees` for the children of a completing run) nor the on-remote sweep (`checkOnRemoteRemoval`) removes it (`isConversationCheckout`); conversation cleanup and the merged and stale sweeps still do.

---

## Worktree Creation Flow (`packages/isolation/src/providers/worktree/create.ts`)

`WorktreeProvider.create(request)` delegates to `createWorktreeEnvironment()`:

**1. Generate names + check adoption**
- `generateBranchName(request)` → the branch the request names, or one made from its identifier
- `getWorktreePath(request, branchName)` → filesystem path
- `findExisting()` → checks if path already exists or, for a task that continues an existing branch, whether any worktree has that branch checked out

**2. Sync workspace**
- Calls `syncWorkspace` for a clone Archon manages and `fetchBaseBranch` for any other repository, both in `packages/git/src/repo.ts`
- Runs `git fetch origin <branch>` (60s timeout)
- `syncWorkspace` then fast-forwards the clone when it is clean, on that branch and only behind; otherwise leaves it, and the run says what work it holds
- With no base named, uses the default branch the remote advertises as its `HEAD` (`getDefaultBranch`)

**3. Create worktree**
- A task that continues an existing local branch checks it out as it is, with no fetch or sync (step 2 is skipped)
- A new branch: `git branch --no-track <branch> <start commit>`, then `git worktree add --lock <path> <branch>`. The start is the request's `fromBranch`, else its `startCommit`, else the base on the remote. A branch that already exists, here or on the remote, is checked out at its head instead
- A task with `prHead` first fetches the pull request's head when it is not here (`fetchPrHead`), cuts its branch there, and is left detached at the head
- Before creation: `cleanOrphanDirectoryIfExists()` removes stale non-worktree directories

**4. Copy and link configured files** (`worktree/setup.ts`, which also sets up a read-only step's throwaway copy of the run's checkout through `setUpWorktreeCopy`)
- Copies only the paths listed in `.archon/config.yaml` `worktree.copyFiles` (`worktree-copy.ts`); nothing is copied by default
- Entries are plain paths: source and destination are identical, no rename syntax
- Then symlinks each `worktree.linkFiles` path (the repo list, else the global one; merged in core `loadWorktreeConfig`) to the canonical repo (`worktree-link.ts`), creating a missing source as a directory, leaving an existing destination alone, and removing a link `git check-ignore` does not ignore. The run reports each entry left out, and each failed or refused copy, as a start notice (`setup-warnings.ts`). On Windows, creation refuses a non-empty `linkFiles` before any git work (`assertLinkFilesSupported`): a junction is a real directory to git, so removing or cleaning the worktree would delete the canonical content
- Path traversal blocked for both (security check via `isPathWithinRoot()`)
- `worktree.postCreate` runs after both

---

## Worktree Path Layout

`getWorktreeBase()` in `packages/git/src/worktree.ts:29`:

- **Project-scoped** (repo under `~/.archon/workspaces/owner/repo/`):
  - Base: `~/.archon/workspaces/owner/repo/worktrees/`
  - Path: `<base>/<branchName>`

- **Legacy global** (repo elsewhere):
  - Base: `~/.archon/worktrees/`
  - Path: `<base>/owner/repo/<branchName>`

---

## Worktree Cleanup Flow

### `removeEnvironment()` (`packages/core/src/services/cleanup/remove-environment.ts`)

1. Fetch DB row. If `status === 'destroyed'` → return (idempotent)
2. Get `canonicalRepoPath` from codebase record
3. Check `worktreeExists()` for the path
4. If exists and `force` is false → check `hasUncommittedChanges()` (fail-safe: returns `true` on unexpected errors). If changes exist → skip removal
5. Call `provider.destroy(path, options)`

### `WorktreeProvider.destroy()` (`providers/worktree/destroy.ts`)

Returns `DestroyResult` tracking partial failures:

1. If path already gone → `worktreeRemoved: true`
2. If path exists → `git worktree remove [--force] path`
3. If directory persists after git removal (untracked files) → `rm -rf`
4. If `branchName` provided → `git branch -D branchName`
5. If `deleteRemoteBranch: true` → `git push origin --delete branchName`

---

## Error Classification (`packages/isolation/src/errors.ts`)

Isolation failures carry a typed kind set where they are thrown; message text never decides a kind. `IsolationFailure` and `GitFailure` carry a `kind`, `ConfiguredBaseBranchNotFoundError` is its own class, and filesystem errno (`EACCES`/`EPERM`, `ENOSPC`, `ETIMEDOUT`) maps directly. `failureKind()` follows the `cause` chain, so a wrapped failure keeps its kind.

`classifyIsolationError(err)` turns the kind into the user message, for example `permission_denied`, `timeout`, `no_space`, `not_repository`, `docker_unreachable` and `runner_image_missing`. Kinds without a static message (`branch_exists`, `configured_branch_missing`, ...) show the error's own message, which names the branch or path.

Every failure gets a message; anything unclassified reads `Could not create isolated workspace (...)`. `createRegisteredWorktree` (`packages/core/src/workflows/registered-worktree.ts`) rethrows a provider failure with that message and keeps the original error, with its operation, stderr and exit code, on `cause`.

---

## The Adoption Pattern

Two entry points for reusing a worktree that already exists:

**Path-based adoption** (inside `WorktreeProvider.create()`):
- Before any git operations, checks if the expected worktree path already exists
- For a task that continues an existing branch, also looks for that exact branch among the worktrees git lists (`findRegisteredWorktree`)
- Returns adopted environment with `metadata: { adopted: true }`

**Named-branch reuse** (in the start drain's `reusableBranchWorktree`):
- Finds the registered worktree on the branch and records the adoption (`recordWorktreeAdoption`)

---

## Port Allocation (`packages/core/src/utils/port-allocation.ts`)

`getPort()`:
1. If `PORT` env var set → use it
2. If CWD is a worktree → MD5(cwd), `readUInt16BE(0) % 900 + 100` → port = `3090 + offset` (range: 3190-4089)
3. If not a worktree → `3090`

Same worktree always gets the same port (deterministic hash).

---

## Stale Environment Detection

`services/cleanup/stale-verdict.ts` decides whether age may remove a worktree, for the scheduled sweep and for `archon isolation cleanup --days <n>` (`cleanupStaleWorktree` in `operations/isolation-operations.ts`):
1. `judgeSweptBranch()` resolves the merge remote, fetches it once per sweep and judges the branch (see "How cleanup decides a branch is merged"). No merge remote → kept
2. `judgeStaleness(env, verdict, staleDays)`: open PR, failed PR lookup, or unverifiable merge state → kept
3. Last commit (`getLastCommitDate()`) or `env.created_at` newer than the threshold → not stale

The schedule's threshold is 14 days by default (`STALE_THRESHOLD_DAYS`). `--days` takes its candidates from `findStaleEnvironments()`, which also leaves out worktrees with recent conversation activity, and never removes a merged worktree before it is old.

---

## Scheduled Cleanup

`runScheduledCleanup()` runs on startup + every 6 hours:

For each active environment:
1. Filesystem gone → removed only when no live run or pending handoff holds it and a branch the environment created has no unpushed commits; a failed run's environment goes on to the merged and stale checks (`sweepMissingPath` in `packages/core/src/services/cleanup/scheduled-sweep.ts`)
2. Merged (see "How cleanup decides a branch is merged") → remove (if no uncommitted changes, no workflow run can still claim it)
3. Open PR, failed PR lookup, or unverifiable merge state → kept and reported
4. Otherwise stale (14+ days, and the creating platform's policy does not retain workspaces) → remove (same checks)

After environment cleanup: `sessionDb.deleteOldSessions(30)` (session retention).

---

## Merged Cleanup

`cleanupMergedWorktrees()` in `services/cleanup/merged-sweep.ts` runs from `archon isolation cleanup --merged`. For each environment:
- Judge the merge (below). It acts on a `merged` verdict, or on `pr-closed` when the CLI passes `--include-closed`
- Skip if uncommitted changes, a running, pending or paused run, or a start that was handed the checkout and still waits. A failed run does not block: the qualifying verdict releases its lock
- Remove with `deleteRemoteBranch: true`

### How cleanup decides a branch is merged

`judgeBranchForRemoval()` in `services/cleanup/merge-verdict.ts` is the shared decision for both cleanups by age (through `judgeSweptBranch()`), the merged cleanup above and `archon isolation complete` (`completion-checks.ts`). It fetches the remote, then asks the Git half in `git-landing.ts`, which `/status` also uses. `landingBases()` picks the bases: the one the worktree was cut from, then the project's. Each is the commit that the remote advertises now, fetched when the clone lacks it, and not the tracking ref. A base that the remote no longer advertises, or that cannot be fetched, is left out as proof, and the reason names it. `/status` reads no remote and uses the tracking refs. `landedByCommits()` checks ancestry and `git cherry` patch equivalence, and one base must cover both the worktree HEAD and local branch ref where they exist.

Only when no merged PR exists does `landedByContent()` ask whether merging the branch into a base would change nothing (`readContentLanding` in `packages/git/src/content-landing.ts`, Git 2.38 or newer), which sees a squash of several commits.

An open PR, or a PR lookup that could not run, keeps the worktree even when Git proves integration (`readBranchPrEvidence`). Every remote is asked through the forge plugin that serves its host, by the reader the host sets (`services/branch-pull-requests.ts`, implemented in `packages/adapters/src/pull-request-reader.ts`). With no plugin for the host only Git decides, except on a GitHub host, where the worktree is kept and the reason says how to install or map the plugin.

The reader asks for the open PR of the local branch name, then for the PRs that contain each existing local tip (`pr.of-commit`), which also finds PRs published under a different branch name, then for the newest PR of the branch in any state. A plugin without `pr.of-commit` is asked only the first, so there Git alone proves a merge. One **MERGED PR** must cover every existing local tip: each tip must equal or be an ancestor of that same PR head (`isRevCoveredBy` fetches a missing head). Manual `--include-closed` also accepts a closed but unmerged PR with the same coverage check; scheduled cleanup does not opt in.

A tip past the proving PR head stays: run branch names get reused, and a detached HEAD can hold commits no ref protects. A base inspection or candidate comparison error immediately stops judgment for that environment, retains the worktree, and is reported. Cleanup does not try PR evidence after a base inspection error or later candidates after a comparison error. A failed PR lookup (`UNAVAILABLE`) retains and reports it; it never counts as merged.

---

## Key Files

| Component | File |
|-----------|------|
| Branded types | `packages/git/src/types.ts` |
| `execFileAsync` wrapper | `packages/git/src/exec.ts` |
| Low-level worktree ops | `packages/git/src/worktree.ts` |
| Branch ops | `packages/git/src/branch.ts` |
| Repo ops (sync, clone) | `packages/git/src/repo.ts` |
| Isolation request type | `packages/isolation/src/types.ts` |
| `IIsolationStore` interface | `packages/isolation/src/store.ts` |
| Factory / singleton | `packages/isolation/src/factory.ts` |
| Start lanes | `packages/core/src/workflows/resource-start-lanes.ts` |
| `WorktreeProvider` | `packages/isolation/src/providers/worktree.ts` |
| File copy utilities | `packages/isolation/src/worktree-copy.ts` |
| Error classification | `packages/isolation/src/errors.ts` |
| Cleanup service | `packages/core/src/services/cleanup-service.ts` (scheduled and stale sweeps, configuration), `packages/core/src/services/cleanup/` (one module per job) |
| Port allocation | `packages/core/src/utils/port-allocation.ts` |
