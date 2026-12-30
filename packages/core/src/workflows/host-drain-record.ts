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
 * An error as a host's drain record and a start that was not prepared store it: worded as an
 * operation reports a drain failure (`drainFailureReasons`, which reads no `cause`), redacted,
 * then cut to what a refusal stores.
 */
export function storedFault(error: unknown): string {
  return storedProblem(drainFailureReasons([error]));
}

/**
 * Record how host `hostId`'s drain ended: `failure` with the error it threw, or null when it
 * succeeded, with its cause as {@link storedFault} words it. A drain records it without the starts
 * it refused (`drainFault`), which `archon trigger drain` reports apart from this cause.
 */
export async function recordHostDrain(
  store: Pick<IResourceStartStore, 'recordHostDrain'>,
  hostId: string,
  failure: { error: unknown } | null
): Promise<void> {
  await store.recordHostDrain({
    hostId,
    failure: failure === null ? null : { cause: storedFault(failure.error) },
  });
}
