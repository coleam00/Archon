/**
 * The consistent copy of a SQLite database every backup takes: `archon home backup` and the
 * pre-upgrade backup of `archon update`, which goes through the same operation.
 */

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
