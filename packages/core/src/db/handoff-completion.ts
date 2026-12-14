/**
 * The write behind `IHandOffStore.completeHandOff`: a retry of a completed run's
 * incomplete hand-off (`retry-handoff.ts` in core's workflows). It writes what the files
 * that did not read at completion start now, with the same inserts the completing write
 * uses, and takes each file it handed on off the run's stop, in one transaction.
 *
 * Once per run and file: the run's row is locked first, and a file its stop no longer lists
 * was handed on by another retry, which this one replays. So is a file whose every delivery
 * is already recorded: a settlement read it once fixed (one by a binary that did not yet take
 * it off the stop).
 */
import type { HandOffCompleted, HandOffCompletion } from '@archon/workflows/resource-start-store';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { getDatabase } from './connection';
import { changeHandOffIncomplete, lockRunStop, recordRefusedHandoffStops } from './item-stops';
import { insertLinkedStarts } from './linked-starts';
import type { TransactionQuery as Query } from './resource-slots';
import { insertCausedStarts } from './start-receipt-writes';

export async function completeHandOff(input: HandOffCompletion): Promise<HandOffCompleted> {
  return getDatabase().withTransaction(async query => {
    const locked = await lockRunStop(query, input.runId);
    const listed = new Set((locked?.stop?.handOffIncomplete ?? []).map(entry => entry.file));
    const completed: HandOffCompleted = { handedOn: [], replayed: [] };
    for (const { file, receipts, linked } of input.files) {
      const fresh = listed.has(file) ? await unrecorded(query, receipts) : [];
      // Not listed: another retry handed it on. Every delivery recorded: a settlement did.
      if (!listed.has(file) || (receipts.length > 0 && fresh.length === 0)) {
        completed.replayed.push(file);
        continue;
      }
      const written = await insertCausedStarts(query, fresh);
      written.push(...(await insertLinkedStarts(query, linked)));
      completed.handedOn.push({ file, written });
    }
    // A binding refused here is an ordinary refused start on this run's stop.
    await recordRefusedHandoffStops(
      query,
      completed.handedOn.flatMap(({ written }) => written)
    );
    await changeHandOffIncomplete(
      query,
      input.runId,
      new Set(input.files.map(({ file }) => file).filter(file => listed.has(file)))
    );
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
