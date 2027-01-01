/**
 * The setup lock: how a worktree this provider is creating stays marked as
 * unfinished, and how an attempt that fails removes only the checkout it holds.
 */

import { GIT_TREE_TIMEOUT_MS } from '@archon/git/git-timeouts';
import { runWorktreeCommand } from '@archon/git/worktree-command';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalPath } from '@archon/paths/canonical-path';
import { shellWord } from '@archon/paths/shell-word';

import {
  execFileAsync,
  GitFailure,
  addSafeDirectory,
  getGitCheckoutIdentity,
  readIndexHiding,
  readWorktreeLock,
  readWorktreeRegistration,
  toRepoPath,
  toWorktreePath,
  unlockWorktree,
  unlockWorktreeCommand,
} from '@archon/git';
import type { RepoPath } from '@archon/git';
import { IsolationFailure, recordCleanupFailure } from '../../errors';
import {
  RELEASE_LOCK_REASON,
  SAFE_DIRECTORY_MARKER,
  SETUP_LOCK_PREFIX,
  getLog,
  pathExists,
  setupAttemptOf,
} from './shared';

/**
 * `git worktree add`, or the `git branch` that makes its new branch, itself failed, as
 * opposed to the checks and cleanup around it.
 */
export class WorktreeAddError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
  }
}

/**
 * Add a worktree that is already marked as unfinished.
 *
 * `--lock` is what makes the marker atomic: git writes the reason before it
 * populates the checkout, so the directory never exists unlocked. Taking the
 * lock as a separate `git worktree lock` afterwards leaves a window in which
 * another `create()` finds a checkout that looks ready and adopts it — the
 * race git documents `--lock` as closing, and the one #3448 is about. Every
 * `git worktree add` this provider issues goes through here so no creation
 * path can reopen it.
 *
 * `checkout` is the existing branch or the commit the worktree checks out.
 */
export async function addLockedWorktree(
  repoPath: string,
  worktreePath: string,
  setupLockReason: string,
  checkout: string
): Promise<void> {
  // Before the add: git's post-checkout hook runs in the new checkout without GIT_DIR.
  // Under the canonical path (`canonicalPath`), the form destroy removes it by.
  const addedSafeDirectory = await addSafeDirectory(
    toRepoPath(await canonicalPath(worktreePath)),
    toRepoPath(repoPath)
  );
  const hookExists = await postCheckoutHookExists(repoPath);
  const refusal = await rollBackOnFailure(
    toRepoPath(repoPath),
    worktreePath,
    setupLockReason,
    async () => {
      try {
        await runWorktreeCommand(repoPath, {
          run: 'add',
          path: worktreePath,
          checkout,
          lockReason: setupLockReason,
        });
      } catch (error) {
        const addError = asAddError(error);
        const refused = await registeredPathFailure(
          repoPath,
          worktreePath,
          setupLockReason,
          addError
        );
        // Returned, not thrown: git created nothing, so there is nothing to roll back.
        if (refused) return refused;
        throw addError;
      }
      if (addedSafeDirectory) await markSafeDirectoryGrant(worktreePath);
      return undefined;
    },
    { allowMissingIndex: !hookExists }
  );
  if (refusal) throw refusal;
}

/**
 * The refusal to report when a failed add met a path that is registered while nothing is
 * there. Git makes that refusal itself; this names it and the way out. Nothing is cleared
 * here, because the directory may be on a disk that is not mounted. A locked entry gets no
 * command: another start may be creating the worktree, and the lock cannot say whether its
 * holder is still alive.
 */
async function registeredPathFailure(
  repoPath: string,
  worktreePath: string,
  setupLockReason: string,
  addError: WorktreeAddError
): Promise<IsolationFailure | undefined> {
  let lockReason: string | null;
  try {
    if (await pathExists(worktreePath)) return undefined;
    const registration = await readWorktreeRegistration(toRepoPath(repoPath), worktreePath);
    // This attempt's own lock means its add got as far as registering, then failed.
    if (registration === null || registration.lockReason === setupLockReason) return undefined;
    lockReason = registration.lockReason;
  } catch (err) {
    getLog().warn({ repoPath, worktreePath, err }, 'worktree.registration_inspection_failed');
    return undefined;
  }
  const missing = `The worktree directory ${worktreePath} is missing, but Git still lists the worktree`;
  // An empty reason is a lock taken without one, so only null means unlocked.
  const message =
    lockReason === null
      ? `${missing}. If it is on a disk that is not mounted, mount the disk and retry. Only if the ` +
        'directory is gone for good, clear this one entry, which keeps the branch and its commits, ' +
        `then retry: \`git -C ${shellWord(repoPath)} worktree remove ${shellWord(worktreePath)}\``
      : `${missing}, and the entry is locked (${lockReason || 'no reason given'}). Another start or ` +
        'a removal may still be using it, or someone locked it to protect a directory on a disk ' +
        'that is not always mounted. Find out who holds the lock before you change the entry.';
  return new IsolationFailure('worktree_registered', message, addError);
}

export function asAddError(error: unknown): WorktreeAddError {
  if (error instanceof WorktreeAddError) return error;
  return new WorktreeAddError(error instanceof Error ? error : new Error(String(error)));
}

/**
 * Record in the checkout's Git directory that Archon added its global safe.directory
 * entry, so destroying the checkout removes that entry and no other.
 */
export async function markSafeDirectoryGrant(worktreePath: string): Promise<void> {
  const { gitDir } = await getGitCheckoutIdentity(worktreePath);
  await writeFile(join(gitDir, SAFE_DIRECTORY_MARKER), '');
}

export async function postCheckoutHookExists(repoPath: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repoPath, 'hook', 'list', '-z', 'post-checkout'], {
      timeout: GIT_TREE_TIMEOUT_MS,
    });
    // Successful selection means at least one hook. Unexpected output still fails safe.
    return true;
  } catch (error) {
    if (!(error instanceof GitFailure) || error.code !== 1 || error.stdout) {
      getLog().warn({ repoPath, err: error }, 'worktree.hook_probe_inconclusive');
      return true;
    }
    // No selected hooks exits 1. Older Git exits 129 for the unknown subcommand,
    // which the inconclusive-probe branch above already handles as unsafe. Git for
    // Windows finds a `.exe` hook itself, so that suffix needs no check of its own.
    // Confirm the legacy hook path before allowing the missing-index shortcut.
  }

  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', repoPath, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/post-checkout'],
      { timeout: GIT_TREE_TIMEOUT_MS }
    );
    return await pathExists(stdout.trim());
  } catch (error) {
    getLog().warn({ repoPath, err: error }, 'worktree.hook_probe_inconclusive');
    return true;
  }
}

/**
 * Drop the setup lock now that the checkout is usable.
 *
 * A worktree that stays locked serves this run fine, but a later run refuses
 * to adopt it and ordinary cleanup cannot remove it, so the failure is
 * reported with the command that clears it instead of left to surprise the
 * next run.
 */
export async function releaseSetupLock(
  repoPath: RepoPath,
  worktreePath: string
): Promise<string | null> {
  const path = toWorktreePath(worktreePath);
  try {
    await unlockWorktree(repoPath, path);
    return null;
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    getLog().error({ repoPath, worktreePath, err }, 'isolation.setup_lock_release_failed');
    return (
      "This run's worktree is still locked: a later run will refuse it and cleanup will keep it. " +
      `Unlock it: \`${unlockWorktreeCommand(path)}\``
    );
  }
}

/**
 * Refuse a worktree that still carries Archon's setup or release lock.
 *
 * A release lock means an abandoned run's checkout is being removed.
 *
 * The setup marker means one of two things, and neither is adoptable: another
 * process is setting this checkout up right now and may yet roll it back, or a
 * setup died before finishing and left a checkout with no submodules, no git
 * identity, and none of the configured files. The lock cannot tell the two apart,
 * so the refusal says whose lock it is, with the same wording as a rollback that
 * kept the path, and never advises removal: the checkout may be another start's
 * live one. The bare marker, with no attempt id, is what v0.11.0 and v0.11.1 wrote.
 */
export async function refuseUnfinishedWorktree(worktreePath: string): Promise<void> {
  const lock = await readWorktreeLock(toWorktreePath(worktreePath));
  if (lock?.reason === RELEASE_LOCK_REASON) {
    throw new IsolationFailure(
      'adoption_refused',
      `Cannot adopt the worktree at ${worktreePath}: an abandoned run is removing it. Retry once the removal finishes.`
    );
  }
  if (lock?.reason !== SETUP_LOCK_PREFIX && setupAttemptOf(lock?.reason) === null) {
    return;
  }
  getLog().warn({ worktreePath }, 'worktree.adoption_refused_setup_unfinished');
  throw new IsolationFailure(
    'setup_unfinished',
    `Cannot adopt the existing worktree: its setup did not finish. ${keptCheckoutNotice(
      worktreePath,
      lockedByAnother(lock?.reason, 'its setup lock names no setup attempt'),
      'Retry once that start has ended. If it stopped partway, find what became of it ' +
        'before changing the workspace.'
    )}`
  );
}

/**
 * Preserve a creation error while rolling back only the checkout identified
 * by this attempt's lock. Git can create it even when add reports failure.
 */
export async function rollBackOnFailure<T>(
  repoPath: RepoPath,
  worktreePath: string,
  setupLockReason: string,
  step: () => Promise<T>,
  options: { allowMissingIndex?: boolean } = {}
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    const setupError = error instanceof Error ? error : new Error(String(error));
    await rollBackIncompleteWorktree(
      repoPath,
      worktreePath,
      setupLockReason,
      setupError,
      options.allowMissingIndex === true
    );
    throw setupError;
  }
}

/**
 * Remove a worktree this call created but could not finish setting up.
 *
 * A cleanup that does not finish is recorded on the setup error rather than
 * replacing it: the operator needs the original cause and needs to know a
 * checkout was left behind.
 */
async function rollBackIncompleteWorktree(
  repoPath: RepoPath,
  worktreePath: string,
  setupLockReason: string,
  setupError: Error,
  allowMissingIndex: boolean
): Promise<void> {
  getLog().warn(
    { repoPath, worktreePath, err: setupError },
    'isolation.incomplete_worktree_rollback_started'
  );

  const kept = await removeIncompleteWorktree(
    repoPath,
    worktreePath,
    setupLockReason,
    allowMissingIndex
  );
  if (!kept) {
    getLog().info({ repoPath, worktreePath }, 'isolation.incomplete_worktree_rolled_back');
    return;
  }

  getLog().error({ repoPath, worktreePath, kept }, 'isolation.incomplete_worktree_rollback_failed');
  recordCleanupFailure(setupError, keptCheckoutNotice(worktreePath, kept));
}

/**
 * Why a path was left in place, by who the path belongs to. Only `this_attempt`
 * is proven to be this call's own remains; telling an operator to remove anything else
 * would point them at a checkout another run may be using. A rollback that kept the path
 * and an adoption that refused it both report through `keptCheckoutNotice`.
 */
type KeptCheckout =
  | { owner: 'this_attempt'; reason: string }
  /** The path carries another start's setup lock: that start is creating it, or died doing so. */
  | { owner: 'other_setup'; attemptId: string }
  | { owner: 'unproven'; reason: string };

function keptCheckoutNotice(
  worktreePath: string,
  kept: KeptCheckout,
  /** What the caller does about another start's lock; a rollback starts again under a new name. */
  afterOtherSetup = 'Start this run again.'
): string {
  switch (kept.owner) {
    case 'this_attempt':
      return (
        `The incomplete workspace at ${worktreePath} was left behind (${kept.reason}); remove it ` +
        'after inspecting it and preserving any changes before retrying.'
      );
    case 'other_setup':
      return (
        `The workspace at ${worktreePath} carries the setup lock of another start (setup ` +
        `attempt ${kept.attemptId}, the id in that worktree's Git lock), which is either still ` +
        "creating it or stopped partway. It is not this start's, and this start left it " +
        `untouched. ${afterOtherSetup}`
      );
    case 'unproven':
      return (
        `The workspace at ${worktreePath} was left in place (${kept.reason}). This start ` +
        'cannot prove the workspace is its own, so another run may be using it: find the run ' +
        'that owns it before changing it.'
      );
  }
}

/** Whose a path is when its lock is not this attempt's: another start's setup, or unknown. */
function lockedByAnother(lockReason: string | null | undefined, otherwise: string): KeptCheckout {
  const attemptId = setupAttemptOf(lockReason);
  return attemptId === null
    ? { owner: 'unproven', reason: otherwise }
    : { owner: 'other_setup', attemptId };
}

/**
 * Remove the checkout this attempt's lock still proves it owns. Returns why it
 * was kept and whose it is, or null once it is gone. Double force is required to remove a
 * locked worktree, and ownership alone does not authorize discarding changes
 * made by hooks or another writer.
 */
async function removeIncompleteWorktree(
  repoPath: RepoPath,
  worktreePath: string,
  setupLockReason: string,
  allowMissingIndex: boolean
): Promise<KeptCheckout | null> {
  try {
    if (!(await pathExists(worktreePath))) {
      return await removeMissingCheckout(repoPath, worktreePath, setupLockReason);
    }
    return await removeLockedCheckout(repoPath, worktreePath, setupLockReason, allowMissingIndex);
  } catch (error) {
    return lockUnreadable(error);
  }
}

/** Ownership could not be read, so nothing proves whose checkout remains. */
function lockUnreadable(error: unknown): KeptCheckout {
  return { owner: 'unproven', reason: error instanceof Error ? error.message : String(error) };
}

/** Stops a removal before git runs, when the checks right before it say to keep the path. */
class KeepCheckout extends Error {
  constructor(readonly kept: KeptCheckout) {
    super('the checkout is kept');
  }
}

async function removeMissingCheckout(
  repoPath: RepoPath,
  worktreePath: string,
  setupLockReason: string
): Promise<KeptCheckout | null> {
  const registration = await readWorktreeRegistration(repoPath, worktreePath);
  if (registration === null) return null;
  // Git refuses to add over a locked registration, so its lock still proves ownership.
  if (registration.lockReason !== setupLockReason) {
    return lockedByAnother(
      registration.lockReason,
      'the checkout directory is missing and its registration is not owned by this attempt'
    );
  }
  return ownRemains(async () => {
    // No checks to repeat: the directory is gone, and no other start can hold this lock.
    await runWorktreeCommand(repoPath, { run: 'remove', path: worktreePath, force: 'locked' });
    return (await readWorktreeRegistration(repoPath, worktreePath)) === null
      ? null
      : 'Git left the missing checkout registered';
  });
}

/**
 * Run a removal step on a checkout this attempt's lock proves its own. A step that finds
 * the proof gone throws `KeepCheckout`, which says whose the path is.
 */
async function ownRemains(step: () => Promise<string | null>): Promise<KeptCheckout | null> {
  let reason: string | null;
  try {
    reason = await step();
  } catch (error) {
    if (error instanceof KeepCheckout) return error.kept;
    reason = error instanceof Error ? error.message : String(error);
  }
  return reason === null ? null : { owner: 'this_attempt', reason };
}

async function removeLockedCheckout(
  repoPath: RepoPath,
  worktreePath: string,
  setupLockReason: string,
  allowMissingIndex: boolean
): Promise<KeptCheckout | null> {
  return ownRemains(async () => {
    await runWorktreeCommand(repoPath, {
      run: 'remove',
      path: worktreePath,
      force: async () => {
        const kept = await reasonToKeep(worktreePath, setupLockReason, allowMissingIndex);
        if (kept) throw new KeepCheckout(kept);
        return 'locked';
      },
    });
    if (await pathExists(worktreePath)) {
      return 'Git removed the worktree registration but a path remains on disk';
    }
    return (await readWorktreeRegistration(repoPath, worktreePath)) === null
      ? null
      : 'Git left the checkout registered';
  });
}

/** Why a present checkout must not be removed and whose it is, or null when it may go. */
async function reasonToKeep(
  worktreePath: string,
  setupLockReason: string,
  allowMissingIndex: boolean
): Promise<KeptCheckout | null> {
  try {
    const lock = await readWorktreeLock(toWorktreePath(worktreePath));
    if (lock?.reason !== setupLockReason) {
      return lock === null
        ? { owner: 'unproven', reason: 'the setup lock this start took is gone' }
        : lockedByAnother(lock.reason, `the checkout is locked by something else: ${lock.reason}`);
    }
    let changes: string | null;
    try {
      changes = await findUnsafeContent(worktreePath, allowMissingIndex);
    } catch (error) {
      changes = error instanceof Error ? error.message : String(error);
    }
    // Read again before deciding either way: the content check takes time, and remains
    // are this attempt's own only while its lock is still the one on the path.
    const currentLock = await readWorktreeLock(toWorktreePath(worktreePath));
    if (currentLock?.reason !== setupLockReason) {
      return lockedByAnother(currentLock?.reason, 'the setup lock changed during cleanup');
    }
    return changes ? { owner: 'this_attempt', reason: changes } : null;
  } catch (error) {
    return lockUnreadable(error);
  }
}

/** Enough for a checkout's full `status` output: tens of MB at worst. */
const SCAN_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Why the checkout may hold work that a forced removal would discard, or null.
 * Stays strict about `worktree.copyFiles` copies, unlike merged cleanup: the setup
 * being rolled back may have failed before it recorded them.
 */
export async function findUnsafeContent(
  worktreePath: string,
  allowMissingIndex = false
): Promise<string | null> {
  // Only an interrupted `git worktree add` with no post-checkout hook may skip the
  // content scan. A hook or later setup command can remove the index after writing work.
  if (allowMissingIndex && !(await hasCheckoutIndex(worktreePath))) return null;
  const { stdout } = await execFileAsync(
    'git',
    [
      '-C',
      worktreePath,
      'status',
      '--porcelain',
      '-z',
      '--untracked-files=all',
      '--ignored',
      '--ignore-submodules=none',
    ],
    { timeout: GIT_TREE_TIMEOUT_MS, maxBuffer: SCAN_MAX_BUFFER }
  );
  if (stdout.split('\0').some(isUnsafeStatusEntry)) return CHANGES_REASON;
  // Parent status omits ignored/uninitialized submodule contents and index-hidden edits.
  // Preserve these checkouts rather than double-force past Git's remaining safeguards.
  const hiding = await readIndexHiding(toWorktreePath(worktreePath));
  return hiding.submodule || hiding.flaggedFile ? INDEX_HIDDEN_CHANGES_REASON : null;
}

const CHANGES_REASON =
  'the checkout contains changes; inspect and preserve them before removing it';
const INDEX_HIDDEN_CHANGES_REASON =
  'the checkout has submodules or index flags that can hide changes; inspect and preserve them before removing it';

/** Whether the checkout's first population finished and wrote its index. */
async function hasCheckoutIndex(worktreePath: string): Promise<boolean> {
  const { gitDir } = await getGitCheckoutIdentity(toWorktreePath(worktreePath));
  return pathExists(join(gitDir, 'index'));
}

/**
 * Whether a `git status --porcelain -z` record holds work a forced removal would discard.
 * A missing tracked path (` D`) holds none: its content is still in HEAD.
 */
export function isUnsafeStatusEntry(entry: string): boolean {
  return entry.length > 0 && !entry.startsWith(' D ');
}
