/**
 * The pragmas a SQLite connection needs before it serves a statement. One place, so the
 * order and the reasons survive the next edit.
 */
import { Database } from 'bun:sqlite';
import { retryWhileBusySync } from './sqlite-busy';
import { restrictToOwner } from './sqlite-file-rights';

/**
 * Page cache per connection, in KiB. SQLite's own default is 2 MB (`cache_size = -2000`),
 * which a registry of a few thousand runs outgrows: one page of enriched dashboard runs
 * reads more pages than that, so every repeat of the same statement reads them from the
 * file again instead of the cache. The cache is per connection and fills only with pages
 * a process actually reads, so each process that opens the database pays for what it uses.
 */
export const PAGE_CACHE_KIB = 65_536;

/**
 * `busy_timeout` comes first: opening two CLI processes can make `journal_mode = WAL`
 * itself contend on the database header, and a timeout of zero fails that immediately.
 * The cache is sized before the schema convergence reads anything.
 */
function configureConnection(db: Database): void {
  db.run('PRAGMA busy_timeout = 5000');
  retryWhileBusySync(() => db.run('PRAGMA journal_mode = WAL'));
  db.run('PRAGMA foreign_keys = ON');
  // A negative cache_size is KiB, so the cache does not move with the page size.
  db.run(`PRAGMA cache_size = -${PAGE_CACHE_KIB}`);
}

/** Opens the database a process writes to: closed to other users, then configured. */
export function openForWriting(dbPath: string): Database {
  restrictToOwner(dbPath);
  const db = new Database(dbPath);
  configureConnection(db);
  return db;
}
