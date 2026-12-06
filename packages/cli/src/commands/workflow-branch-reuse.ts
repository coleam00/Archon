import { getIsolationProvider, refuseUnappliedStartPoint } from '@archon/isolation';
import type { IIsolationStore, IsolationEnvironmentRow } from '@archon/isolation';
import * as git from '@archon/git';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { Codebase } from '@archon/core/schemas/codebase';
import type { WorkflowRunOptions } from './workflow-shared';

/**
 * The healthy registered worktree a `--branch` run reuses, or undefined when there is none
 * and the run cuts one. Refuses one the checkout lease says is promised to another start
 * (a start handed it, or an ended run's open asks or waits), one on another branch, or one
 * whose history lacks `--from`. Only reads: a detached launcher calls it before the fork,
 * and the child calls it again against the live checkout, both before the run exists. The
 * promised start itself never comes here: a hand-off continues its lane's checkout.
 */
export async function reusedBranchWorktree(
  isolation: Pick<IIsolationStore, 'readCheckoutHolder'>,
  existingEnv: IsolationEnvironmentRow | null | undefined,
  codebase: Codebase,
  branch: string,
  fromBranch: string | undefined
): Promise<IsolationEnvironmentRow | undefined> {
  if (!existingEnv || !(await getIsolationProvider().healthCheck(existingEnv.working_path))) {
    return undefined;
  }
  const holder = await isolation.readCheckoutHolder(existingEnv.id);
  if (holder?.reason === 'pending_handoff') {
    throw new Error(
      `Cannot reuse worktree at '${existingEnv.working_path}': ${holder.display}. ` +
        'Start on another branch, or once that hand-off is done.'
    );
  }
  const worktreePath = git.toWorktreePath(existingEnv.working_path);
  const actualBranch = await git.getCurrentBranchStrict(worktreePath);
  if (actualBranch !== branch) {
    throw new Error(
      `Cannot reuse worktree at '${existingEnv.working_path}': expected branch ` +
        `'${branch}', found '${actualBranch ?? 'detached HEAD'}'.`
    );
  }
  const startPoint = fromBranch?.trim();
  if (startPoint) {
    await refuseUnappliedStartPoint(
      git.toRepoPath(codebase.default_cwd),
      worktreePath,
      branch,
      startPoint
    );
  }
  return existingEnv;
}

/**
 * The worktree-reuse refusals a detached child makes, read before the fork so a --json
 * caller gets them as the result (#5783). The caller calls it only for a launch that
 * isolates in a git project, as the child's worktree step does.
 */
export async function refuseUnreusableBranchWorktree(
  host: WorkflowHost,
  codebase: Codebase | null,
  options: Pick<WorkflowRunOptions, 'branchName' | 'fromBranch'>
): Promise<void> {
  if (!codebase || !options.branchName) return;
  await reusedBranchWorktree(
    host.records.isolation,
    await host.records.isolation.findActiveByWorkflow(codebase.id, 'task', options.branchName),
    codebase,
    options.branchName,
    options.fromBranch
  );
}
