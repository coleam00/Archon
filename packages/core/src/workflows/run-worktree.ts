import { toRepoPath, toWorktreePath, verifyWorktreeOwnership } from '@archon/git';
import type { IsolationEnvironmentRow } from '@archon/isolation';
import { missingResumeCheckout } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { Codebase } from '../schemas/codebase';
import type { WorkflowHost } from './host-store';

/**
 * The active environment record of the checkout `run` resumes in, if it has one. Throws
 * `GitFailure` when that checkout is a worktree which git no longer ties to the project's
 * repository, as after the project's folder moved: nodes would run where git commands fail,
 * or in another clone's worktree.
 *
 * Reads only. A resumed run keeps its own worktree and adopts nothing, and the checkout lease
 * already orders a resume against a removal. A directory that is gone is left to the engine,
 * which refuses it with `checkout_missing`.
 */
export async function verifyRunWorktree(
  isolation: Pick<WorkflowHost['records']['isolation'], 'listByCodebase'>,
  run: WorkflowRun,
  codebase: Pick<Codebase, 'id' | 'default_cwd'>
): Promise<IsolationEnvironmentRow | undefined> {
  if (missingResumeCheckout(run)) return undefined;
  const environments = await isolation.listByCodebase(codebase.id);
  const environment = environments.find(env => env.working_path === run.working_path);
  if (environment?.provider === 'worktree')
    await verifyWorktreeOwnership(
      toWorktreePath(environment.working_path),
      toRepoPath(codebase.default_cwd)
    );
  return environment;
}
