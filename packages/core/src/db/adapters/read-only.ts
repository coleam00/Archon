/** A read-only open found no SQLite database: it creates none. */
export class DatabaseAbsentError extends Error {
  constructor(readonly path: string) {
    super(`No database at ${path}`);
    this.name = 'DatabaseAbsentError';
  }
}

/**
 * A database opened read-only is not at this build's schema. A normal open converges it;
 * a read-only open cannot, so it refuses rather than read tables that may have changed.
 */
export class DatabaseSchemaNotCurrentError extends Error {
  constructor(readonly database: string) {
    super(
      `The database ${database} is not at this Archon version's schema: a different version last opened it. ` +
        'This read-only command does not upgrade it. Run a command that opens the database with this version ' +
        '(for example `archon workflow runs`), or use the Archon version that last opened it.'
    );
    this.name = 'DatabaseSchemaNotCurrentError';
  }
}
