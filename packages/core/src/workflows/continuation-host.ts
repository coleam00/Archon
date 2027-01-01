import type { WorkflowHost } from './host-store';
import { createCodebaseChildResolver } from './child-isolation-resolver';
import { getArchonWorkspacesPath } from '@archon/paths';
import type { WorkflowResumeOptions } from '@archon/workflows/engine-port';
import type { ResumeRequestCursor } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import {
  resumeRunContinuation,
  type ContinuationAdmission,
  type ContinuationContext,
  type ResolveProject,
} from './continuation-resume';
import { resumeRefusalOf } from '../operations/workflow/resume-refusal';
import { ResumeCheckoutUnlinkedError, verifyRunWorktree } from './run-worktree';

/**
 * Resume a run with the host's records: its codebase and child-worktree isolation. A run whose
 * worktree git does not link to the project's repository is refused.
 */
export async function resumeWorkflowContinuation(
  host: Pick<WorkflowHost, 'deps' | 'records' | 'engine'>,
  runId: string,
  resolveContext: (run: WorkflowRun) => Promise<ContinuationContext>,
  cursor?: ResumeRequestCursor,
  actorUserId?: string,
  executionOptions: Pick<WorkflowResumeOptions, 'deferScratchCleanup'> = {}
): Promise<ContinuationAdmission> {
  const resolveProject: ResolveProject = async (run, resumer) => {
    const codebase = run.codebase_id
      ? await host.records.codebases.getCodebase(run.codebase_id)
      : null;
    if (codebase) {
      try {
        await verifyRunWorktree(host.records.isolation, run, codebase);
      } catch (error) {
        if (!(error instanceof ResumeCheckoutUnlinkedError)) throw error;
        return { kind: 'refused', refusal: resumeRefusalOf(error), error };
      }
    }
    const baseBranch = codebase?.default_branch?.trim() || undefined;
    return {
      kind: 'ready',
      sourceCwd: codebase?.default_cwd ?? getArchonWorkspacesPath(),
      options: {
        codebaseId: run.codebase_id ?? undefined,
        baseBranch,
        resolveChildIsolation: codebase
          ? createCodebaseChildResolver(
              host.records.isolation,
              codebase,
              {
                baseBranch,
                createdByPlatform: resumer.platform.getPlatformType(),
                createdByUserId: resumer.userId,
              },
              host.deps
            )
          : undefined,
      },
    };
  };
  return resumeRunContinuation(host, runId, resolveContext, cursor, {
    ...executionOptions,
    actorUserId,
    resolveProject,
  });
}
