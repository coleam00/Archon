import type { IDatabase } from '../db/adapters/types';

/**
 * Resolve once `count` sessions on this PostgreSQL test database wait on a lock. Call it outside
 * the transaction that holds the lock: a transaction reads one `pg_stat_activity` snapshot.
 */
export async function lockWaiters(db: IDatabase, count: number): Promise<void> {
  for (let tries = 0; tries < 200; tries++) {
    const waiting = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`
    );
    if ((waiting.rows[0]?.n ?? 0) >= count) return;
    await Bun.sleep(25);
  }
  throw new Error(`Expected ${String(count)} sessions waiting on a lock`);
}
