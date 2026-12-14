/**
 * The write behind `IHandOffStore.completeHandOff`: a retry of a completed run's
 * incomplete hand-off (`retry-handoff.ts` in core's workflows). It writes what the files
 * that did not read at completion start now, with the same inserts the completing write
 * uses, and takes each file it handed on off the run's stop, in one transaction.
 *
 * Once per run and file: the run's row is locked first, and a file its stop no longer lists
 * was handed on by another retry, which this one replays.
 */
import type { HandOffCompleted, HandOffCompletion } from '@archon/workflows/resource-start-store';
import { itemStoppedMetadata } from '@archon/workflows/schemas/run-metadata';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { getDatabase } from './connection';
import { changeRunStop, lockRunStop, recordRefusedHandoffStops } from './item-stops';
import { insertLinkedStarts } from './linked-starts';
import type { TransactionQuery as Query } from './resource-slots';
import { insertCausedStarts } from './start-receipt-writes';

export async function completeHandOff(input: HandOffCompletion): Promise<HandOffCompleted> {
  return getDatabase().withTransaction(async query => {
    const locked = await lockRunStop(query, input.runId);
    const listed = new Set((locked?.stop?.handOffIncomplete ?? []).map(entry => entry.file));
    const completed: HandOffCompleted = { handedOn: [], replayed: [] };
    for (const { file, receipts, linked } of input.files) {
      if (!listed.has(file)) {
        completed.replayed.push(file);
        continue;
      }
      const written = await insertCausedStarts(query, await unrecorded(query, receipts));
      written.push(...(await insertLinkedStarts(query, linked)));
      completed.handedOn.push({ file, written });
    }
    // A binding refused here is an ordinary refused start on this run's stop.
    await recordRefusedHandoffStops(
      query,
      completed.handedOn.flatMap(({ written }) => written)
    );
    const handedOn = new Set(completed.handedOn.map(({ file }) => file));
    if (handedOn.size > 0)
      await changeRunStop(query, input.runId, stop => {
        if (stop === undefined) return undefined;
        const { summary, handOffIncomplete = [], ...rest } = stop;
        const kept = handOffIncomplete.filter(entry => !handedOn.has(entry.file));
        return itemStoppedMetadata(summary, {
          ...rest,
          ...(kept.length > 0 ? { handOffIncomplete: kept } : {}),
        });
      });
    return completed;
  });
}

/**
 * The receipts whose delivery is not yet recorded. A settlement reads the files fresh, so it
 * may have handed on an asks-settled file fixed before the asks settled; that delivery stands,
 * and writing it again could only replay it or conflict on its content.
 */
async function unrecorded(
  query: Query,
  receipts: readonly SourceReceiptAcceptance[]
): Promise<SourceReceiptAcceptance[]> {
  const fresh: SourceReceiptAcceptance[] = [];
  for (const acceptance of receipts) {
    const { sourceInstanceId, deliveryId } = acceptance.receipt;
    const found = await query(
      'SELECT 1 FROM remote_agent_start_receipts WHERE source_instance_id = $1 AND delivery_id = $2',
      [sourceInstanceId, deliveryId]
    );
    if (found.rows.length === 0) fresh.push(acceptance);
  }
  return fresh;
}
