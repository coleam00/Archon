import { GitFailure, toRepoPath, toWorktreePath, verifyWorktreeOwnership } from '@archon/git';
import type { IsolationEnvironmentRow } from '@archon/isolation';
import { shellWord } from '@archon/paths/shell-word';
import { isResumeCheckoutMissing } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { Codebase } from '../schemas/codebase';
import type { WorkflowHost } from './host-store';

type RunProject = Pick<Codebase, 'id' | 'default_cwd'>;

/**
 * A resume refused a run because git does not link its worktree to the project's repository.
 * Nothing was written. The link can be repaired, so the message says how; git's own text is its
 * evidence. It names no resume or abandon command: each surface offers those beside it.
 */
export class ResumeCheckoutUnlinkedError extends Error {
  constructor(run: WorkflowRun, worktree: string, project: RunProject, failure: GitFailure) {
    const repair =
      failure.kind === 'different_clone'
        ? `Point the project back at the clone that owns the worktree with \`archon project move --project ${project.id} --path <that clone>\``
        : `If the project's folder moved, point the project at the new folder with \`archon project move --project ${project.id} --path <new folder>\`, if that is not done yet, and run \`git worktree repair ${shellWord(worktree)}\` in it`;
    super(
      `Run ${run.id} cannot resume: git does not link its worktree at ${worktree} to the project's repository at ${project.default_cwd}. It stays ${run.status}. ` +
        `${repair}, then resume the run, or abandon it. Git reported: ${failure.message}`,
      { cause: failure }
    );
    this.name = 'ResumeCheckoutUnlinkedError';
  }
}

/**
 * A resume stopped because nobody could tell whether the run's worktree is the project's, as
 * when git timed out. Nothing was written and nothing needs repair: a later resume asks again.
 */
export class ResumeCheckoutUnverifiedError extends Error {
  constructor(run: WorkflowRun, worktree: string, project: RunProject, failure: GitFailure) {
    super(
      `Run ${run.id} was not resumed: whether its worktree at ${worktree} belongs to the project's repository at ${project.default_cwd} could not be checked. It stays ${run.status}; resume it again. The check failed with: ${failure.message}`,
      { cause: failure }
    );
    this.name = 'ResumeCheckoutUnverifiedError';
  }
}

/**
 * The active environment record of the checkout `run` resumes in, if it has one. Throws
 * `ResumeCheckoutUnlinkedError` when that checkout is a worktree which git does not link to the
 * project's repository, as after the project's folder moved: nodes would run where git commands
 * fail, or in another clone's worktree. Throws `ResumeCheckoutUnverifiedError` when that could
 * not be found out.
 *
 * Reads only. A resumed run keeps its own worktree and adopts nothing, and the checkout lease
 * already orders a resume against a removal. A directory that is gone is left to the engine,
 * which refuses it with `checkout_missing`.
 */
export async function verifyRunWorktree(
  isolation: Pick<WorkflowHost['records']['isolation'], 'listByCodebase'>,
  run: WorkflowRun,
  project: RunProject
): Promise<IsolationEnvironmentRow | undefined> {
  if (isResumeCheckoutMissing(run)) return undefined;
  const environments = await isolation.listByCodebase(project.id);
  const environment = environments.find(env => env.working_path === run.working_path);
  if (environment?.provider !== 'worktree') return environment;
  const worktree = toWorktreePath(environment.working_path);
  try {
    await verifyWorktreeOwnership(worktree, toRepoPath(project.default_cwd));
  } catch (error) {
    if (!(error instanceof GitFailure)) throw error;
    throw error.kind === 'ownership_unverified'
      ? new ResumeCheckoutUnverifiedError(run, worktree, project, error)
      : new ResumeCheckoutUnlinkedError(run, worktree, project, error);
  }
  return environment;
}
