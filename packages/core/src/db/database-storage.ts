/**
 * What the database holds: the files it keeps on disk, their size, its event rows by the run
 * location they belong to, and the archived copies of deleted events. Plain reads: a SQLite
 * reader in WAL mode does not block writers, and a PostgreSQL count takes no lock a live run
 * waits on.
 */
import { pathBytes } from '@archon/paths/path-bytes';
import { getDatabaseType, getSqliteDbPath, pool } from './connection';
import { deletedRunCopies } from './deleted-run-events';

/** Event rows of the runs that share one recorded location; null when the run has no row. */
export interface EventRowsByOwner {
  output_root: string | null;
  codebase_id: string | null;
  events: number;
}

export interface DatabaseStorage {
  /** The files the database keeps on disk; none for PostgreSQL, which is not in the home. */
  paths: string[];
  bytes: number;
  /** Every event row, of every type. */
  events: number;
  eventsByOwner: EventRowsByOwner[];
  /** Copies the archive keeps of events already deleted; not in `events`. */
  archivedEvents: number;
  /** Those of them that belong to deleted runs, which `sweepDeletedRunEvents` removes. */
  deletedRunEvents: number;
}

export async function measureDatabaseStorage(): Promise<DatabaseStorage> {
  const grouped = await pool.query<{
    output_root: string | null;
    codebase_id: string | null;
    events: string | number;
  }>(
    `SELECT r.output_root, r.codebase_id, COUNT(*) AS events
       FROM remote_agent_workflow_events e
       LEFT JOIN remote_agent_workflow_runs r ON r.id = e.workflow_run_id
      GROUP BY r.output_root, r.codebase_id`
  );
  const eventsByOwner = grouped.rows.map(row => ({
    output_root: row.output_root,
    codebase_id: row.codebase_id,
    events: Number(row.events),
  }));
  const events = eventsByOwner.reduce((sum, owner) => sum + owner.events, 0);
  const archive = await pool.query<{ archived: string | number; deleted: string | number }>(
    `SELECT (SELECT COUNT(*) FROM remote_agent_workflow_event_archive) AS archived,
            (SELECT COUNT(*) FROM remote_agent_workflow_event_archive
              WHERE ${deletedRunCopies()}) AS deleted`
  );
  const counts = {
    events,
    eventsByOwner,
    archivedEvents: Number(archive.rows[0]?.archived ?? 0),
    deletedRunEvents: Number(archive.rows[0]?.deleted ?? 0),
  };
  if (getDatabaseType() === 'postgresql') {
    const size = await pool.query<{ bytes: string | number }>(
      'SELECT pg_database_size(current_database()) AS bytes'
    );
    return { paths: [], bytes: Number(size.rows[0]?.bytes ?? 0), ...counts };
  }
  // The file `getDatabase` opens, as the home's paths spell it, and the write-ahead log and
  // index SQLite keeps beside it.
  const file = getSqliteDbPath();
  const paths = [file, `${file}-wal`, `${file}-shm`];
  let bytes = 0;
  for (const path of paths) bytes += await pathBytes(path);
  return { paths, bytes, ...counts };
}
