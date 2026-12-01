/**
 * What the database holds: its size on disk and its event rows. Plain reads: a SQLite
 * reader in WAL mode does not block writers, and a PostgreSQL count takes no lock a live
 * run waits on.
 */
import { pathBytes } from '@archon/paths/path-bytes';
import { getDatabaseType, pool } from './connection';

export async function measureDatabaseStorage(): Promise<{ bytes: number; events: number }> {
  const events = await pool.query<{ count: string | number }>(
    'SELECT COUNT(*) AS count FROM remote_agent_workflow_events'
  );
  return { bytes: await databaseBytes(), events: Number(events.rows[0]?.count ?? 0) };
}

async function databaseBytes(): Promise<number> {
  if (getDatabaseType() === 'postgresql') {
    const size = await pool.query<{ bytes: string | number }>(
      'SELECT pg_database_size(current_database()) AS bytes'
    );
    return Number(size.rows[0]?.bytes ?? 0);
  }
  // The file the open connection uses, so this measures the database it reads, and the
  // write-ahead log and index SQLite keeps beside it. An in-memory database has no file.
  const main = await pool.query<{ file: string }>(
    "SELECT file FROM pragma_database_list WHERE name = 'main'"
  );
  const path = main.rows[0]?.file;
  if (!path) return 0;
  let total = 0;
  for (const file of [path, `${path}-wal`, `${path}-shm`]) total += await pathBytes(file);
  return total;
}
