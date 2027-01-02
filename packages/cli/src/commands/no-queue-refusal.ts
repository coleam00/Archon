import type { RunStarted, RunStartRefusal } from '@archon/core/operations/run-start-operation';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { withdrawQueuedStart } from '@archon/core/workflows/queued-launch-source';
import { readQueuedStart } from '@archon/core/workflows/waiting-start-read';
import { queuedKeptByLines } from '@archon/core/workflows/waiting-start-text';
import { withdrawnText } from './start-operation-text';

/**
 * A start `--no-queue` refuses because it queued: its request withdrawn and its captured source
 * released, as `refused`, with what kept it, read while it is queued. One admitted before the
 * withdrawal reached it stands as admitted.
 */
export async function refuseQueuedStart(
  host: WorkflowHost,
  start: RunStarted
): Promise<{ ok: true; result: RunStarted } | { ok: false; refusal: RunStartRefusal }> {
  const requestId = start.runId ?? '';
  const queued = await readQueuedStart(host.deps.store, requestId);
  const withdrawn = queued && (await withdrawQueuedStart(host.deps.store, requestId));
  if (queued === null || withdrawn === null || 'status' in withdrawn)
    return { ok: true, result: { ...start, status: 'admitted' } };
  const reason = ['--no-queue refuses to queue it.', ...queuedKeptByLines(queued)].join('\n');
  return {
    ok: false,
    refusal: {
      code: 'refused',
      message: `The start of workflow '${start.workflowName}' was refused: ${reason}\n${withdrawnText(withdrawn)}`,
      startId: start.startId,
      receiptId: start.receiptId,
      reason,
    },
  };
}
