import type { WorkflowDeps } from '@archon/workflows/deps';
import { searchLeftovers, type LeftoverStore } from '../leftover-processes';
import { createRunResourceRelease } from './run-verification-images';

/**
 * What a host does at every run end (`WorkflowDeps.releaseRunResources`): look for processes
 * ended runs left, then release the run's recorded images. The search goes first, since it never
 * throws and a Docker failure does.
 */
export function createRunEndRelease(
  store: LeftoverStore & Parameters<typeof createRunResourceRelease>[0]
): NonNullable<WorkflowDeps['releaseRunResources']> {
  const releaseImages = createRunResourceRelease(store);
  return async (runId, releaseVerificationImages) => {
    await searchLeftovers(store);
    return releaseImages(runId, releaseVerificationImages);
  };
}
