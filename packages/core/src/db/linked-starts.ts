/**
 * Linked run-ended starts, resolved inside the transaction that completes the run. A
 * binding with `on.runEnded.linked` starts its stage on the items the ended run's item is
 * linked to (the holders), so which items those are is read after the completing write
 * and before its commit: read earlier, a link ended meanwhile would still start a stage.
 *
 * Without `linked.items` every holder starts. With it, the ended run named the items, and
 * each named item starts only when it is a holder; one that is not gets the refusal the
 * engine built for it, on the ended run's item.
 *
 * The link rows read here are share-locked on PostgreSQL, so an end of one of them
 * (`withdrawItemLink`) waits until this completion commits: the links that count are the links
 * active when the run completed. SQLite already serializes writers.
 */
import { randomUUID } from 'node:crypto';
import type {
  LinkedRunEndedStart,
  SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import { getDatabaseType } from './connection';
import type { TransactionQuery } from './resource-slots';
import { insertStartReceipt } from './start-receipt-writes';

interface Holder {
  id: string;
  key: string;
}

/** The items holding an active link of the start's kind to the ended run's item. */
async function holdersOf(query: TransactionQuery, start: LinkedRunEndedStart): Promise<Holder[]> {
  const [holder, member] =
    start.link.holder === 'to' ? ['to_item_id', 'from_item_id'] : ['from_item_id', 'to_item_id'];
  const lock = getDatabaseType() === 'postgresql' ? ' FOR SHARE OF l' : '';
  const found = await query<Holder>(
    `SELECT i.id, i.key FROM remote_agent_item_links l
     JOIN remote_agent_items i ON i.id = l.${holder}
     WHERE l.${member} = $1 AND l.kind = $2 AND l.ended_at IS NULL
     ORDER BY i.id${lock}`,
    [start.endedItemId, start.link.kind]
  );
  return found.rows.map(row => ({ id: String(row.id), key: row.key }));
}

/**
 * Write the receipts `starts` cause, inside the completing transaction and after its
 * write, and return the ones written (a replay writes nothing): one per started holder,
 * the engine's receipt for the ended run on the holder's key, keyed by the ended run and
 * the holder, and one refusal per named item that is not a holder, keyed by the ended run
 * and the named key. The ended run stays the receipt's source actor, so the started run's
 * cause names it.
 */
export async function insertLinkedStarts(
  query: TransactionQuery,
  starts: readonly LinkedRunEndedStart[]
): Promise<SourceReceiptAcceptance[]> {
  const written: SourceReceiptAcceptance[] = [];
  const write = async (receipt: SourceReceiptAcceptance): Promise<void> => {
    if (!(await insertStartReceipt(query, receipt)).replay) written.push(receipt);
  };
  for (const start of starts) {
    const holders = await holdersOf(query, start);
    if ('acceptance' in start) {
      for (const holder of holders) await write(onHolder(start, start.acceptance, holder));
      continue;
    }
    const byKey = new Map(holders.map(holder => [holder.key, holder]));
    for (const named of start.named) {
      const holder = byKey.get(named.key);
      await write(holder ? onHolder(start, named.acceptance, holder) : named.unlinked);
    }
  }
  return written;
}

function onHolder(
  start: LinkedRunEndedStart,
  acceptance: SourceReceiptAcceptance,
  holder: Holder
): SourceReceiptAcceptance {
  return {
    ...acceptance,
    receipt: {
      ...acceptance.receipt,
      id: randomUUID(),
      itemKey: holder.key,
      deliveryId: `${start.endedRunId}:${holder.id}`,
    },
  };
}
