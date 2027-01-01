import type { WorkflowDeps } from '@archon/workflows/deps';
import type { IWorkflowStore } from '@archon/workflows/store';
import { tidyClone } from '@archon/git/housekeeping';
import { searchLeftovers, type LeftoverStore } from '../leftover-processes';
import { getLog } from './log';
import { createRunResourceRelease } from './run-verification-images';

type CloneStore = Pick<IWorkflowStore, 'getWorkflowRun' | 'getCodebase'>;

/**
 * What a host does at every run end (`WorkflowDeps.releaseRunResources`): look for processes
 * ended runs left, tidy up the run's clone, then release the run's recorded images. The images go
 * last: a Docker failure throws, and the other two never do.
 */
export function createRunEndRelease(
  store: LeftoverStore & CloneStore & Parameters<typeof createRunResourceRelease>[0]
): NonNullable<WorkflowDeps['releaseRunResources']> {
  const releaseImages = createRunResourceRelease(store);
  return async (runId, releaseVerificationImages) => {
    await searchLeftovers(store);
    await tidyRunClone(store, runId);
    return releaseImages(runId, releaseVerificationImages);
  };
}

/** The project's checkout names the clone: the run's own worktree may be gone by now. */
async function tidyRunClone(store: CloneStore, runId: string): Promise<void> {
  try {
    const run = await store.getWorkflowRun(runId);
    const project = run?.codebase_id ? await store.getCodebase(run.codebase_id) : null;
    const checkout = project?.default_cwd ?? run?.working_path;
    if (checkout) await tidyClone(checkout);
  } catch (err) {
    getLog().warn({ err, runId }, 'run_clone.tidy_failed');
  }
}
