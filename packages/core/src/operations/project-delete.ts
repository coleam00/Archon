/**
 * Deleting a project: the one operation the HTTP API and chat `/remove-project` share.
 * Its worktrees go through the checkout lease before the row goes, so no directory is
 * left behind with nothing pointing at it, and a held one keeps the project.
 */
import { rm, stat } from 'fs/promises';
import { normalize } from 'path';
import {
  type CheckoutHolder,
  type IsolationEnvironmentRow,
  WorktreeRegistrationChangedError,
} from '@archon/isolation/types';
import { isWorktreeRegistered, removeWorktree, toRepoPath, toWorktreePath } from '@archon/git';
import { createLogger, isInsideArchonWorkspaces } from '@archon/paths';
import * as codebaseDb from '../db/codebases';
import * as isolationDb from '../db/isolation-environments';
import { readCheckoutHolders } from '../db/isolation-env-users';
import { ActiveContainerEnvironmentsError } from '../db/codebase-delete-error';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('operations.project-delete');
  return cachedLog;
}

/** The project is kept: something holds one or more of its worktrees. */
export class ProjectCheckoutsHeldError extends Error {
  constructor(readonly held: readonly { envId: string; holder: CheckoutHolder }[]) {
    super(
      `Project kept: ${held.map(({ envId, holder }) => `worktree ${envId}: ${holder.display}`).join('; ')}. ` +
        'Wait for that work to finish or release it, or delete with force to remove the worktrees anyway.'
    );
    this.name = 'ProjectCheckoutsHeldError';
  }
}

/** A worktree could not be removed; the project and that worktree's record are kept. */
export class ProjectWorktreeCleanupError extends Error {
  constructor(envId: string, cause: unknown) {
    super(
      `Failed to clean up worktree ${envId}. Project kept; resolve the cleanup failure and retry deletion.`,
      { cause }
    );
    this.name = 'ProjectWorktreeCleanupError';
  }
}

/** The registration is gone, but the managed clone under the Archon workspaces stayed. */
export class ProjectWorkspaceRetainedError extends Error {
  constructor(
    readonly path: string,
    cause: unknown
  ) {
    super(
      `Project registration deleted, but workspace removal failed at ${path}. Remove this directory manually after resolving the filesystem error.`,
      { cause }
    );
    this.name = 'ProjectWorkspaceRetainedError';
  }
}

/**
 * Delete a project. Refuses, before removing anything, while active containers remain
 * (ActiveContainerEnvironmentsError) or while a run, a waiting start, or open asks or
 * waits hold any of its worktrees (ProjectCheckoutsHeldError). Then removes each worktree
 * through the checkout lease, deletes the row, and removes the managed clone when the
 * project lives under the Archon workspaces. `force` skips the holder reads and nothing
 * else: a worktree Git refuses to remove still keeps the project.
 */
export async function deleteProject(
  codebase: { id: string; default_cwd: string },
  options: { force?: boolean } = {}
): Promise<void> {
  const environments = await isolationDb.listByCodebase(codebase.id);
  const containers = environments.filter(env => env.provider === 'container');
  if (containers.length > 0) {
    throw new ActiveContainerEnvironmentsError(containers.map(env => env.id));
  }
  const worktrees = environments.filter(env => env.provider === 'worktree');
  if (!options.force) {
    const held = [];
    for (const env of worktrees) {
      const { holder } = await readCheckoutHolders(env.id);
      if (holder) held.push({ envId: env.id, holder });
    }
    if (held.length > 0) throw new ProjectCheckoutsHeldError(held);
  }
  for (const env of worktrees) await removeProjectWorktree(codebase, env, options.force === true);

  await codebaseDb.deleteCodebase(codebase.id, { requireWorktreeCleanup: true });
  await removeManagedWorkspace(codebase.default_cwd);
}

async function removeProjectWorktree(
  codebase: { default_cwd: string },
  env: IsolationEnvironmentRow,
  force: boolean
): Promise<void> {
  const repo = toRepoPath(codebase.default_cwd);
  let removal;
  try {
    removal = await isolationDb.withCheckoutRemoval(
      env,
      force ? { force: true } : {},
      async markDestroyed => {
        const exists = await stat(env.working_path).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
            throw error;
          }
        );
        if (exists) await removeWorktree(repo, toWorktreePath(env.working_path));
        if (await isWorktreeRegistered(repo, env.working_path)) {
          throw new Error('Checkout is still registered with Git');
        }
        await markDestroyed();
      }
    );
  } catch (error) {
    if (error instanceof WorktreeRegistrationChangedError) throw error;
    getLog().warn({ err: error, path: env.working_path }, 'project.worktree_remove_failed');
    throw new ProjectWorktreeCleanupError(env.id, error);
  }
  // Something started holding it after the read above.
  if (removal.kind === 'held') {
    throw new ProjectCheckoutsHeldError([{ envId: env.id, holder: removal.holder }]);
  }
  getLog().info({ path: env.working_path }, 'project.worktree_removed');
}

/** Removes the project's clone only when Archon manages it (it lives under the workspaces). */
async function removeManagedWorkspace(cwd: string): Promise<void> {
  const path = normalize(cwd);
  if (!isInsideArchonWorkspaces(path)) {
    getLog().info({ path: cwd }, 'project.external_repo_skip_deletion');
    return;
  }
  try {
    await rm(path, { recursive: true, force: true });
    getLog().info({ path }, 'project.workspace_removed');
  } catch (error) {
    getLog().warn({ err: error, path: cwd }, 'project.workspace_remove_failed');
    throw new ProjectWorkspaceRetainedError(path, error);
  }
}
