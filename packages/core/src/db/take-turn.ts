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
