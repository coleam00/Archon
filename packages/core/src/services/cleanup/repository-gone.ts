/**
 * Releasing the worktree records of a codebase whose repository is gone. The merged sweep
 * decides that the repository is gone (checkoutExists) and calls this only on the
 * operator's explicit `releaseGone`.
 */
import { rm, stat } from 'fs/promises';
import { getWorktreeBase, toRepoPath } from '@archon/git';
import { isPathInside } from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import type { IsolationEnvironmentRow } from '@archon/isolation';
import { heldCheckoutReason, holderLogFields } from '@archon/isolation/types';
import { unknownPlatformReason, type UnknownPlatformReason } from '../../platforms/registry';
import * as isolationEnvDb from '../../db/isolation-environments';
import * as codebaseDb from '../../db/codebases';
import type { RemovalOutcome } from './remove-environment';
import { getLog } from './log';

type ReleasedDirectory = 'removed' | 'already-gone' | 'kept-outside-base';

type GoneCheckoutOutcome =
  | { kind: 'released'; directory: ReleasedDirectory }
  | Extract<RemovalOutcome, { kind: 'held' }>
  | { kind: 'refused'; reason: UnknownPlatformReason }
  | { kind: 'failed'; error: string };

/** What happened to one record of a gone repository. */
export type GoneCheckoutRelease = { branchName: string; workingPath: string } & GoneCheckoutOutcome;

/**
 * Release each worktree record of a codebase whose repository is gone, through the checkout
 * lease, and delete what is left of its directory when that lies inside the project's
 * Archon worktree base. A record something holds is kept. A record whose directory could
 * not be deleted stays active and is reported as failed.
 *
 * Nothing outside the base is deleted: the record's path is canonicalized (symlinks and
 * `..` resolved) before the containment check, and `rm` removes a symlink inside the tree
 * without following it.
 */
export async function releaseGoneCheckouts(
  codebaseId: string,
  mainRepoPath: string,
  environments: readonly IsolationEnvironmentRow[]
): Promise<GoneCheckoutRelease[]> {
  const codebase = await codebaseDb.getCodebase(codebaseId);
  if (!codebase) throw new Error(`codebase ${codebaseId} is not registered`);
  // No override: a repo-local `worktree.path` would put the base inside the gone
  // repository, and its config cannot be read any more.
  const base = await canonicalPath(getWorktreeBase(toRepoPath(mainRepoPath), codebase.name).base);
  const releases: GoneCheckoutRelease[] = [];
  for (const env of environments) {
    const record = { branchName: env.branch_name, workingPath: env.working_path };
    releases.push({ ...record, ...(await releaseGoneCheckout(env, base)) });
  }
  return releases;
}

async function releaseGoneCheckout(
  env: IsolationEnvironmentRow,
  base: string
): Promise<GoneCheckoutOutcome> {
  const refusal = unknownPlatformReason(env.created_by_platform);
  if (refusal) return { kind: 'refused', reason: refusal };
  try {
    const removal = await isolationEnvDb.withCheckoutRemoval(env, {}, async markDestroyed => {
      const directory = await removeLeftoverDirectory(env.working_path, base);
      await markDestroyed();
      return directory;
    });
    if (removal.kind === 'held') {
      getLog().info({ envId: env.id, ...holderLogFields(removal.holder) }, 'env_release_held');
      return { kind: 'held', reason: heldCheckoutReason(removal.holder) };
    }
    getLog().info(
      { envId: env.id, workingPath: env.working_path, directory: removal.result },
      'env_released_repository_gone'
    );
    return { kind: 'released', directory: removal.result };
  } catch (error) {
    const err = error as Error;
    getLog().error(
      { err, envId: env.id, workingPath: env.working_path },
      'env_release_repository_gone_failed'
    );
    return { kind: 'failed', error: err.message };
  }
}

async function removeLeftoverDirectory(
  workingPath: string,
  base: string
): Promise<ReleasedDirectory> {
  try {
    await stat(workingPath);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'already-gone';
    throw error;
  }
  const path = await canonicalPath(workingPath);
  if (!isPathInside(base, path)) return 'kept-outside-base';
  await rm(path, { recursive: true, force: true });
  return 'removed';
}
