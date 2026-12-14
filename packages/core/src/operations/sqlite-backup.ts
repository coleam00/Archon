/**
 * The SQLite file work of backup and restore: the consistent copy every backup takes
 * (`archon home backup` and the pre-upgrade backup of `archon update`, which goes through the
 * same operation), and the check a restore makes that no connection has the store open.
 */
import { existsSync } from 'node:fs';
import { isSqliteBusy } from '../db/adapters/sqlite-busy';

/**
 * Copy the database at `path` to `dest` while writers go on, then check the copy. Returns
 * `PRAGMA quick_check`'s verdict on the copy: `ok`, or what it found.
 */
export async function backupSqlite(path: string, dest: string): Promise<string> {
  const { Database } = await import('bun:sqlite');
  // VACUUM INTO writes a consistent copy from one read transaction, so writers may go on.
  const source = new Database(path, { readonly: true });
  try {
    source.run('VACUUM INTO ?', [dest]);
  } finally {
    source.close();
  }
  const copy = new Database(dest, { readonly: true });
  try {
    return copy
      .query('PRAGMA quick_check')
      .values()
      .map(row => String(row[0]))
      .join('; ');
  } finally {
    copy.close();
  }
}

/**
 * Whether any connection, in this process or another, has the SQLite store at `path` open: the
 * one fact that proves a store unused whether or not its user left a record. Every Archon
 * connection opens the store in WAL mode, and a WAL connection keeps a shared lock on the file
 * for as long as it is open, so an exclusive lock taken without waiting succeeds only when none
 * is. With no `-wal` file no WAL connection is open, and the check opens nothing, since opening
 * would create one.
 *
 * The check changes neither the file nor its WAL. The last read-write connection to close
 * checkpoints the WAL into the file and deletes it (SQLite's bundled build does; Apple's keeps
 * the WAL), so the probe never closes last: it reads first in normal mode, so its WAL index is
 * the shared `-shm` and it can leave exclusive mode again, takes and drops the exclusive lock,
 * then opens a read-only connection that is still open when the probe closes. A read-only
 * connection does not checkpoint on close.
 */
export async function isSqliteStoreOpen(path: string): Promise<boolean> {
  if (!existsSync(`${path}-wal`)) return false;
  const { Database } = await import('bun:sqlite');
  const probe = new Database(path, { readwrite: true, create: false });
  let reader: InstanceType<typeof Database> | undefined;
  try {
    probe.run('PRAGMA busy_timeout = 0');
    probe.query('SELECT 1 FROM sqlite_master').get();
    probe.run('PRAGMA locking_mode = EXCLUSIVE');
    let open = false;
    try {
      probe.run('BEGIN EXCLUSIVE');
      probe.run('ROLLBACK');
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
      open = true;
    }
    probe.run('PRAGMA locking_mode = NORMAL');
    // Releases the exclusive lock, so the reader can open.
    probe.query('SELECT 1 FROM sqlite_master').get();
    reader = new Database(path, { readonly: true });
    reader.query('SELECT 1 FROM sqlite_master').get();
    return open;
  } finally {
    probe.close();
    reader?.close();
  }
}
