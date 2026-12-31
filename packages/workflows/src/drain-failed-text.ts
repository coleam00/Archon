/** How a `drain_failed` queue item (`drain-failed-items.ts`) reads as text, for `attention-text.ts`. */
import type { DrainFailedQueueItem } from './attention-queue';
import { damagedReceiptText } from './drain-failed-items';
import { startText } from './start-commands';

/**
 * A host that could not start what waits there: since when its drain fails and why, when it does,
 * each start with its own reason, how many wait, and the drain to run once the cause is fixed.
 */
export function drainFailedLines({ host, starts, drainWith }: DrainFailedQueueItem): string[] {
  const documents = starts.flatMap(s => (s.kind === 'damaged_receipt' ? [s.document] : []));
  const waiting = starts.length - documents.length;
  return [
    ...(host.failedAt === null
      ? []
      : [
          `the drain of host ${host.hostId} has failed since ${host.failedAt}: ${host.cause ?? ''}`,
        ]),
    ...starts.flatMap(s =>
      s.kind === 'trigger' && s.reason !== null
        ? [`${startText(s)} (${s.workflow ?? 'an unreadable workflow'}) did not begin: ${s.reason}`]
        : []
    ),
    ...documents.map(damagedReceiptText),
    `${waiting === 0 ? '' : `${waiting === 1 ? '1 start waits' : `${String(waiting)} starts wait`} on host ${host.hostId} for the next drain or wake pass; `}once what the cause names is fixed, drain it again: ${drainWith}`,
  ];
}
