/**
 * The one writer of a host's drain outcome (`IResourceStartStore.recordHostDrain`), which
 * attention reads to list a `drain_failed` item while starts stay queued on a host whose
 * last drain failed. Every drain of a host records through `drainResourceStartHost`; the
 * run-end hand-off to an installed engine records here too when it cannot start that drain.
 */
import type { IResourceStartStore } from '@archon/workflows/resource-start-store';
import { drainFailureReasons } from '../operations/queued-start-drain';
import { storedProblem } from './preparation-refusal';

/**
 * Record how host `hostId`'s drain ended: `failure` with the error it threw, or null when it
 * succeeded. The cause is worded as an operation reports a drain failure
 * (`drainFailureReasons`): redacted, then cut to what a refusal stores.
 */
export async function recordHostDrain(
  store: Pick<IResourceStartStore, 'recordHostDrain'>,
  hostId: string,
  failure: { error: unknown } | null
): Promise<void> {
  await store.recordHostDrain({
    hostId,
    failure:
      failure === null ? null : { cause: storedProblem(drainFailureReasons([failure.error])) },
  });
}
