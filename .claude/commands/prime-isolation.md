---
description: Prime agent with Archon isolation system and git operations context
---

# Prime Isolation: Worktree Isolation and Git Ops Orientation

## Objective

Orient on where a run gets its checkout (`packages/core/src/workflows/`), the isolation system
(`packages/isolation/`) and low-level git operations (`packages/git/`) before working on
worktree lifecycle, branch management, or error handling.

## Process

### 1. Understand the Package Structures

!`ls packages/isolation/src/`
!`ls packages/git/src/`

### 2. Understand Branded Git Types

Read `packages/git/src/types.ts`: branded types (`RepoPath`, `BranchName`, `WorktreePath`)
and their constructors `toRepoPath`, `toBranchName` and `toWorktreePath`, which prevent
mix-ups between plain strings and typed git paths.

### 3. Understand Low-Level Git Operations

Skim the exports of `packages/git/src/worktree.ts`: `listWorktrees`, `worktreeExists`,
`findWorktreeByBranch`, `worktreeRemovalBlocker` and `removeWorktree`.

Skim the exports of `packages/git/src/branch.ts`: `getDefaultBranch`, `isBranchMerged` and
`hasUncommittedChanges`.

Read `packages/git/src/exec.ts` for `execFileAsync`. Always use it (not `exec`) for git
commands, to avoid shell injection.

### 4. Understand Where a Run Gets Its Checkout

Read the header of `packages/core/src/workflows/resource-start-lanes.ts`. A start works in one
lane: in place, in a container (a folder project), in a worktree of its own (cut fresh, an
explicit branch's reusable checkout, or a pull request's head: `pr_head`), or in the checkout
another run handed it (`checkout_handoff`). Preparation picks the lane and admission keys it;
this file lays it out when the run starts. Then read:
- `bindingIsolation`: a binding start's checkout. A conversation's bound worktree is reused
  through `conversationWorktree`.
- `handoffIsolation`: the lane of a start on another run's checkout.
- `assertLaneStartable`: the checks a lane must pass before it takes a slot.

Read `packages/workflows/src/checkout-rule.ts` for `holdsCheckout` and `decideCheckout`: a run
holds its checkout from admission until it ends (the "Checkout rule" flow in
`.archon/architecture.md`).

### 5. Understand Creating a Worktree

Read `packages/core/src/workflows/registered-worktree.ts`. `createRegisteredWorktree` is the
one recipe every launch path uses: the provider's `create`, then `registerWorktree` (from
`packages/isolation/src/store.ts`), with a provider failure rethrown as a classified message.

Skim `packages/core/src/workflows/child-isolation-resolver.ts`: `createCodebaseChildResolver`
builds the `ChildIsolationResolver` that gives each `workflow:` child with
`isolation: 'worktree'` its own worktree through `createRegisteredWorktree`.

### 6. Understand Error Classification

Read `packages/isolation/src/errors.ts` in full. Failures carry a typed kind set where they
are thrown (`failureKind` follows the `cause` chain), and `classifyIsolationError()` maps that
kind (permission denied, no space, timeout, not a git repo, Docker unreachable, ...) to a
user-friendly message. Every failure gets one: a typed kind its own message, anything else the
generic one. `createRegisteredWorktree` rethrows it with the original error on `cause`.

### 7. Understand the Worktree Provider

Read the `IIsolationProvider` interface in `packages/isolation/src/types.ts`, then
`packages/isolation/src/providers/worktree.ts`: `WorktreeProvider` implements it (`create`,
`destroy` and `healthCheck`), with its steps in
`packages/isolation/src/providers/worktree/`.

### 8. Understand the Factory and the Store

Read `packages/isolation/src/factory.ts`: `configureIsolation()`, `getIsolationProvider()` and
`checkWorktreeStartable()`, called from `packages/core/src/workflows/` (starts) and
`packages/core/src/services/cleanup/` (removal).

Read `packages/isolation/src/store.ts`: the `IIsolationStore` interface (database abstraction
for the isolation_environments table) and `registerWorktree`.

### 9. Check Recent Isolation/Git Activity

!`git log -8 --oneline -- packages/isolation/ packages/git/ packages/core/src/workflows/resource-start-lanes.ts`

## Output

Summarize (under 250 words):

### Lanes
- The lanes in `resource-start-lanes.ts`, and that preparation picks the lane and admission keys it
- How a conversation's bound worktree is reused (`bindingIsolation`)
- The checkout rule: `holdsCheckout` and `decideCheckout`

### Worktree Lifecycle
- Creation: `createRegisteredWorktree` → provider `create` → `registerWorktree`
- Removal: through the checkout lease in `packages/isolation/src/checkout-lease.ts`, so a held
  checkout is kept; `worktreeRemovalBlocker` respects uncommitted changes
- NEVER run `git clean -fd`

### Error Handling Pattern
```typescript
try {
  env = await provider.create(request, setupExecutor);
} catch (err) {
  const error = err instanceof Error ? err : new Error(String(err));
  throw new Error(classifyIsolationError(error), { cause: error });
}
```

### Branded Types Usage
- Always use `toRepoPath()`, `toBranchName()`, `toWorktreePath()`: never cast plain strings
- Prevents mixing repo paths and worktree paths at compile time

### Recent Changes
