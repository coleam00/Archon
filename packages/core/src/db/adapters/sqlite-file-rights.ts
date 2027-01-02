import { tellOperator } from '@archon/paths/operator-warning';
import { chmodSync, closeSync, fchmodSync, openSync, realpathSync, statSync } from 'node:fs';
import { createLogger } from '@archon/paths';

/** Every right of the group and of others. */
const NOT_OWNER = 0o077;

/**
 * Leaves the database readable and writable by its owner only, since it holds project secrets.
 * Called before SQLite opens it: a new file is created closed, and SQLite gives the files it
 * keeps beside the database the rights the database has. Those of an existing install are closed
 * too. A file that cannot be changed, such as one another user owns, stays usable and is reported.
 * Windows keeps rights in the folder, so nothing is done there.
 */
export function restrictToOwner(dbPath: string): void {
  if (process.platform === 'win32' || dbPath === ':memory:') return;
  createClosed(dbPath);
  // SQLite keeps its files beside the file a symlink leads to.
  const file = statSync(dbPath, { throwIfNoEntry: false }) ? realpathSync(dbPath) : dbPath;
  for (const path of [file, `${file}-wal`, `${file}-shm`]) {
    const mode = statSync(path, { throwIfNoEntry: false })?.mode;
    if (mode === undefined || (mode & NOT_OWNER) === 0) continue;
    try {
      chmodSync(path, mode & 0o700);
    } catch (err) {
      createLogger('db.sqlite').warn({ path, err }, 'db.sqlite_file_rights_not_restricted');
      tellOperator(
        `Other users of this machine may read the database: the rights of ${path} could not be restricted: ${(err as Error).message}`
      );
    }
  }
}

/** Creates an absent database file with its rights already closed, so it is never open in between. */
function createClosed(dbPath: string): void {
  try {
    const fd = openSync(dbPath, 'ax', 0o600);
    fchmodSync(fd, 0o600); // the umask may have taken the owner's own rights
    closeSync(fd);
  } catch (err) {
    // It exists, or another process was first. Anything else is SQLite's to report when it opens.
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST')
      createLogger('db.sqlite').debug({ path: dbPath, err }, 'db.sqlite_file_not_created');
  }
}
