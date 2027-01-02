/** Whose work an attention item is: what a reader follows to who started it. */
import { heldRunOf, leftByRun, type AttentionQueueItem } from './attention-queue';

/** The run, the recorded start or the queued request an item is about. */
export type WorkBehindItem =
  { runId: string } | { receiptId: string; bindingId: string } | { requestId: string };

/** Whose work `item` is, or null for an item about no one run or start. */
export function workBehind(item: AttentionQueueItem): WorkBehindItem | null {
  const held = heldRunOf(item);
  if (held !== undefined) return { runId: held.id };
  switch (item.kind) {
    case 'refused_start':
    case 'preparation_lost':
      return { receiptId: item.start.receiptId, bindingId: item.start.bindingId };
    case 'unreadable_start':
    case 'undrained_start':
    case 'usage_limited_start':
      return { requestId: item.start.requestId };
    case 'container_leaked':
      return item.leakedBy && { runId: item.leakedBy.runId };
    case 'processes_left':
      return item.found.state === 'processes' ? { runId: item.found.run.runId } : null;
    case 'ask':
    case 'overdue_wait':
    case 'stopped':
    case 'run_failed': {
      const left = leftByRun(item);
      return left === undefined ? null : { runId: left.runId };
    }
    // A run holds each of these.
    case 'usage_limit':
    case 'stalled':
    case 'unreadable':
    case 'owner_lost':
    case 'owner_elsewhere':
    case 'stopping':
    case 'unmet_hold':
    case 'drain_failed':
    case 'no_waker':
    case 'unread_trigger_files':
    case 'overdue_clock':
    case 'wake_job_failing':
    case 'event_sources':
      return null;
  }
}
