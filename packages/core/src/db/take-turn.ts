import { getDatabaseType } from './connection';
import type { TransactionQuery } from './resource-slots';

/**
 * Make the writes decided on `key` take turns until each transaction ends: on PostgreSQL by a
 * lock, so a read after it sees what the previous holder wrote; on SQLite by the writer lock the
 * transaction already holds.
 */
export async function takeTurn(
  query: TransactionQuery,
  key: readonly [kind: string, id: string]
): Promise<void> {
  if (getDatabaseType() === 'postgresql')
    await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(key)]);
}

/**
 * The turn a retry and a withdrawal of one refused start take, each before it looks for the
 * other: a retry writes only its own receipt, never the refused row, so that row alone would let
 * both through.
 */
export async function takeRefusedStartTurn(
  query: TransactionQuery,
  refused: { receiptId: string; bindingId: string }
): Promise<void> {
  await takeTurn(query, ['refused-start', `${refused.receiptId}:${refused.bindingId}`]);
}

/**
 * Take the turn of item `itemId`. A write that ends a run on an item, or the item's failures, can
 * lock several of the item's run rows. A resume locks one, then the admission lock and the item's
 * refused starts, which those writes lock in another order. So each takes this first: before any
 * run row, any other turn and the admission lock. Two such writes on one item then wait for each
 * other whole instead of deadlocking part-way, and the later one reads what the earlier one
 * committed.
 */
export async function takeItemTurn(query: TransactionQuery, itemId: string): Promise<void> {
  await takeTurn(query, ['item-runs', itemId]);
}

/**
 * The turns (`takeItemTurn`) of the items that the runs matching the SQL predicate `runs` are on,
 * in id order. A run on no item, such as a child run, takes none. The items are read without a
 * lock: no write changes a run's `item_id`.
 */
export async function takeItemTurnsOf(
  query: TransactionQuery,
  runs: string,
  params: unknown[]
): Promise<void> {
  if (getDatabaseType() !== 'postgresql') return;
  const { rows } = await query<{ item_id: string }>(
    `SELECT DISTINCT CAST(item_id AS TEXT) AS item_id FROM remote_agent_workflow_runs
      WHERE item_id IS NOT NULL AND (${runs}) ORDER BY 1`,
    params
  );
  for (const { item_id } of rows) await takeItemTurn(query, item_id);
}
