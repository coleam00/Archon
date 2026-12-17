/**
 * Retry the removal of an ended run's managed container: the operator's action on a
 * `container_leaked` attention item, which the engine raises when its own removal still
 * failed after its retries. It removes the container through the same reclaim abandon and
 * cancel use (`reclaimContainerEnv`), so a removal has one path, and a successful one marks
 * the environment destroyed, which closes the item.
 *
 * It acts only on an environment that carries a recorded removal failure. That failure is
 * written only after an owner (the engine at the run's end, abandon, cancel, isolation
 * cleanup) already decided to remove the container, so retrying it never decides anything
 * new: an overlay that was kept on purpose, such as an unresolved write-back's, records no
 * failure and is refused.
 */
import { readContainerTeardownFailure } from '@archon/isolation/container-metadata';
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
  /** Its container is kept on purpose: no removal of it has failed. */
  | 'not_leaked'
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
  const env = await ctx.hostStore.isolation.getById(envId);
  if (env?.status !== 'active')
    throw new ReleaseContainerRefusedError(
      'no_container',
      `The container of run ${runId} (environment ${envId}) is already removed.`
    );
  if (readContainerTeardownFailure(env) === undefined)
    throw new ReleaseContainerRefusedError(
      'not_leaked',
      `The container of run ${runId} (environment ${envId}) was not left behind by a failed removal; ` +
        'it is kept on purpose, as the run says.'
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
