/**
 * The one writer of a host's drain outcome (`IResourceStartStore.recordHostDrain`), which
 * attention reads to list a `drain_failed` item while starts wait on a host whose
 * last drain failed. Every drain of a host records through `drainResourceStartHost`; the
 * run-end hand-off to an installed engine records here too when it cannot start that drain.
 */
import type { IResourceStartStore } from '@archon/workflows/resource-start-store';
import { storedProblem } from '@archon/workflows/schemas/binding-refusal';
import { drainFailureReasons } from '../operations/queued-start-drain';

/**
 * The cause a failed drain of a host records, from the error it threw: worded as an operation
 * reports a drain failure (`drainFailureReasons`), redacted, then cut to what a refusal
 * stores. A drain records it without the starts it refused (`drainFault`), which
 * `archon trigger drain` reports apart from this cause.
 */
export function hostDrainCause(error: unknown): string {
  return storedProblem(drainFailureReasons([error]));
}

/**
 * Record how host `hostId`'s drain ended: `failure` with the error it threw, or null when it
 * succeeded, with its cause as {@link hostDrainCause} words it.
 */
export async function recordHostDrain(
  store: Pick<IResourceStartStore, 'recordHostDrain'>,
  hostId: string,
  failure: { error: unknown } | null
): Promise<void> {
  await store.recordHostDrain({
    hostId,
    failure: failure === null ? null : { cause: hostDrainCause(failure.error) },
  });
}
