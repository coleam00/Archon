/**
 * Retry the removal of an ended run's managed container: the operator's action on a
 * `container_leaked` attention item, which the engine raises when its own removal still
 * failed after its retries. It removes the container through the same reclaim abandon and
 * cancel use (`reclaimContainerEnv`), so a removal has one path, and a successful one marks
 * the environment destroyed, which closes the item.
 */
import { hasUnresolvedWriteback } from '@archon/workflows/container-gate';
import { ISOLATION_ENV_ID_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { isTerminalRunStatus } from '@archon/workflows/schemas/run-status';
import { isContainerRun } from '@archon/workflows/schemas/workflow-run';
import type { RunActor } from '../run-authorization';
import { getLog, type OperationContext } from './context';

export type ReleaseContainerRefusal =
  /** The run has not ended: its owner removes the container when it ends. */
  | 'not_ended'
  /** The run ran in no container, or its container is already removed. */
  | 'no_container'
  /** Its write-back never resolved, so the overlay may hold the only copy of its changes. */
  | 'writeback_unresolved'
  /** The removal failed again; the failure stays on attention. */
  | 'not_released';

export class ReleaseContainerRefusedError extends Error {
  constructor(
    readonly reason: ReleaseContainerRefusal,
    message: string
  ) {
    super(message);
    this.name = 'ReleaseContainerRefusedError';
  }
}

/** Remove the container of ended run `runId`; resolves with its environment once removed. */
export async function releaseRunContainer(
  ctx: OperationContext,
  runId: string,
  actor: RunActor
): Promise<{ envId: string }> {
  const run = await ctx.getRunOrThrow(runId, 'operations.workflow_release_container_lookup_failed');
  await ctx.assertMayAct(run, actor, 'release_container');
  if (!isTerminalRunStatus(run.status))
    throw new ReleaseContainerRefusedError(
      'not_ended',
      `Run ${runId} is ${run.status}; its owner removes its container when it ends.`
    );
  const envId = run.metadata[ISOLATION_ENV_ID_METADATA_KEY];
  if (!isContainerRun(run) || typeof envId !== 'string')
    throw new ReleaseContainerRefusedError(
      'no_container',
      `Run ${runId} ran in no managed container.`
    );
  if ((await ctx.hostStore.isolation.getById(envId))?.status !== 'active')
    throw new ReleaseContainerRefusedError(
      'no_container',
      `The container of run ${runId} (environment ${envId}) is already removed.`
    );
  if (hasUnresolvedWriteback(run.metadata))
    throw new ReleaseContainerRefusedError(
      'writeback_unresolved',
      `Run ${runId}'s write-back never resolved, so its overlay may hold the only copy of its changes. ` +
        'Reconcile them as its failure says, then abandon the run, which discards the overlay.'
    );
  try {
    await ctx.reclaimContainerEnv(envId, ctx.hostStore.isolation);
  } catch (error) {
    getLog().warn({ err: error, runId, envId }, 'operations.workflow_release_container_failed');
    throw new ReleaseContainerRefusedError(
      'not_released',
      `The container of run ${runId} (environment ${envId}) could not be removed: ${(error as Error).message}`
    );
  }
  return { envId };
}
