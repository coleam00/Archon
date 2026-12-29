import { createLogger } from '@archon/paths';
import { observeLostOwners } from '@archon/workflows/owner-observation';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { readResourceStartReceiptId } from '@archon/workflows/schemas/resource-start';
import { START_EXECUTOR_METADATA_KEY } from '@archon/workflows/schemas/workflow-run';
import { hostOwnerObserver } from '../operations/attention-queue';
import type { ResourceStartDrainFailure, ResourceStartHost } from './resource-start-host';

/**
 * Top-level workflow-run metadata key recording that a host drain already automatically
 * re-dispatched this admitted start once. Stored outside `start_executor` so subsequent
 * hand-off metadata writes do not erase it and older Archon versions safely ignore it.
 */
export const UNOWNED_REDISPATCH_METADATA_KEY = 'unowned_redispatched';

const log = createLogger('workflow-resource-starts');

/**
 * Re-dispatch pending admitted starts on this host that `observeLostOwners` proves `unowned`
 * (`hand_off_failed`, or a recorded local process that is gone). Each start is automatically
 * handed over at most once; after that, its `start_executor` record is left intact so
 * attention keeps listing it as `owner_lost` with `trigger execute`. Unknown starts are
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
    // Clear the stale absence proof and mark the single automatic retry atomically while
    // still pending; false means an executor claimed the run first.
    const cleared = await store.updateWorkflowRunMetadataIfPending(lost.start.requestId, {
      [START_EXECUTOR_METADATA_KEY]: null,
      [UNOWNED_REDISPATCH_METADATA_KEY]: true,
    });
    if (!cleared) continue;
    const receiptId = readResourceStartReceiptId(entry.metadata);
    log.info(
      { requestId: lost.start.requestId, hostId: host.hostId, ...(receiptId ? { receiptId } : {}) },
      'resource_start.unowned_redispatched'
    );
    await startAdmitted(lost.start.requestId, receiptId);
  }
}
