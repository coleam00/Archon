import { createLogger } from '@archon/paths';
import { observeLostOwners } from '@archon/workflows/owner-observation';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { readResourceStartReceiptId } from '@archon/workflows/schemas/resource-start';
import {
  START_EXECUTOR_METADATA_KEY,
  UNOWNED_REDISPATCH_METADATA_KEY,
} from '@archon/workflows/schemas/run-metadata';
import { hostOwnerObserver } from '../operations/attention-queue';
import type { ResourceStartDrainFailure } from './resource-start-drain-error';
import type { ResourceStartHost } from './resource-start-host';

export { UNOWNED_REDISPATCH_METADATA_KEY };

const log = createLogger('workflow-resource-starts');

/**
 * Re-dispatch pending admitted starts on this host that `observeLostOwners` proves `unowned`
 * (`hand_off_failed`, or a recorded local process that is gone). Each start is automatically
 * handed over at most once via an atomic compare-and-claim on `(pending, !unowned_redispatched,
 * start_executor === observedProof)`. After that, its `start_executor` record is left intact
 * so attention keeps listing it as `owner_lost` with `trigger execute`. Unknown starts are
 * never touched.
 */
export async function redispatchUnownedStarts(
  host: ResourceStartHost,
  failures: ResourceStartDrainFailure[],
  startAdmitted: (requestId: string, receiptId?: string) => Promise<void>
): Promise<void> {
  const { store } = host.deps;
  const observer = hostOwnerObserver(store);
  const runs = await observer.runs();
  for (const entry of runs) {
    if (isAttentionDegraded(entry)) continue;
    if (entry.status !== 'pending' || entry.parent_run_id !== null) continue;
    let lost: Awaited<ReturnType<typeof observeLostOwners>>[number];
    try {
      [lost] = await observeLostOwners(observer, [entry]);
    } catch (error) {
      failures.push({ receiptId: readResourceStartReceiptId(entry.metadata) ?? entry.id, error });
      continue;
    }
    if (lost?.start?.hostId !== host.hostId) continue;
    if (entry.metadata[UNOWNED_REDISPATCH_METADATA_KEY] === true) continue;
    const observedProof = entry.metadata[START_EXECUTOR_METADATA_KEY];
    const claimed = await store.claimUnownedStartForRedispatch(lost.start.requestId, observedProof);
    if (!claimed) continue;
    const receiptId = readResourceStartReceiptId(entry.metadata);
    log.info(
      { requestId: lost.start.requestId, hostId: host.hostId, ...(receiptId ? { receiptId } : {}) },
      'resource_start.unowned_redispatched'
    );
    await startAdmitted(lost.start.requestId, receiptId);
  }
}
