import { createLogger } from '@archon/paths';
import { observeLostOwners, type OwnerObserver } from '@archon/workflows/owner-observation';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { readResourceStartReceiptId } from '@archon/workflows/schemas/resource-start';
import { START_EXECUTOR_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { UNOWNED_REDISPATCH_METADATA_KEY } from '@archon/workflows/schemas/start-executor';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { hostOwnerObserver } from '../operations/attention-queue';
import type { ResourceStartDrainFailure } from './resource-start-drain-error';
import type { ResourceStartHost } from './resource-start-host';

const log = createLogger('workflow-resource-starts');

/**
 * Hand over again, once, each pending admitted start of this host that `observeLostOwners`
 * proves `unowned`. The claim marks the retry and keeps the `start_executor` record, so a
 * drain that dies before the hand-off leaves the start listed as `owner_lost`. Unknown starts
 * are never touched. A failure on one run is collected and the pass goes on.
 */
export async function redispatchUnownedStarts(
  host: ResourceStartHost,
  failures: ResourceStartDrainFailure[],
  startAdmitted: (requestId: string, receiptId?: string) => Promise<void>
): Promise<void> {
  const observer = hostOwnerObserver(host.deps.store);
  for (const entry of await observer.runs()) {
    if (isAttentionDegraded(entry) || !mayRedispatch(entry)) continue;
    const receiptId = readResourceStartReceiptId(entry.metadata);
    let requestId: string | null;
    try {
      requestId = await claimUnownedStart(host, observer, entry);
    } catch (error) {
      failures.push({ receiptId: receiptId ?? entry.id, error });
      continue;
    }
    if (requestId === null) continue;
    log.info(
      { requestId, hostId: host.hostId, ...(receiptId ? { receiptId } : {}) },
      'resource_start.unowned_redispatched'
    );
    await startAdmitted(requestId, receiptId);
  }
}

/** Read from the run alone, so a start that used its retry is not probed on every drain. */
function mayRedispatch(run: WorkflowRun): boolean {
  return (
    run.status === 'pending' &&
    run.parent_run_id === null &&
    run.metadata[UNOWNED_REDISPATCH_METADATA_KEY] !== true
  );
}

/** The request id of `run`'s start when this drain claimed its one retry, else null. */
async function claimUnownedStart(
  host: ResourceStartHost,
  observer: OwnerObserver,
  run: WorkflowRun
): Promise<string | null> {
  const [lost] = await observeLostOwners(observer, [run]);
  if (lost?.start?.hostId !== host.hostId) return null;
  const { requestId } = lost.start;
  const proof = run.metadata[START_EXECUTOR_METADATA_KEY];
  return (await host.deps.store.claimUnownedStartForRedispatch(requestId, proof))
    ? requestId
    : null;
}
