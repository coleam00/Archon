/**
 * Which tables a converged PostgreSQL store has, which ones a store has now, and what it means
 * when a store lost some.
 *
 * The expected set is the CREATE TABLE and DROP TABLE names of the bundled DDL that
 * PostgresAdapter executes, in source order. This reads our own migration file, not
 * prose. Sequences are not tables, so `remote_agent_attention_sequence` (a table on
 * SQLite, a sequence on PostgreSQL) is not in it.
 *
 * PostgresAdapter imports this, so it must not import an adapter.
 */
import { getSchemaSQL } from './bundled-schema';
import { stripSqlComments } from './sql-text';

const TABLE_DDL = /\b(CREATE|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?"?([a-z0-9_]+)"?/gi;

export function postgresTables(): string[] {
  const tables = new Set<string>();
  for (const [, verb, name] of stripSqlComments(getSchemaSQL()).matchAll(TABLE_DDL)) {
    // A later DROP removes a table the migration once created (or never did).
    if (verb.toUpperCase() === 'CREATE') tables.add(name.toLowerCase());
    else tables.delete(name.toLowerCase());
  }
  return [...tables];
}

/**
 * The tables present in a store. `pg_tables`, unlike information_schema.tables, also lists
 * tables the role lacks privileges on. Convergence uses unqualified names, so they live in
 * current_schema().
 */
export const POSTGRES_PRESENT_TABLES_SQL =
  'SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema()';

/**
 * A PostgreSQL store that completed this build's schema lacks some of its tables. Its message
 * is the one text for that loss: a query that needs a lost table fails with it, and
 * `archon doctor` prints it, with `fixes` as what to do about it.
 */
export class EngineTablesLostError extends Error {
  readonly fixes: readonly string[];

  constructor(tables: readonly string[], options?: ErrorOptions) {
    const fix =
      'Restore the database from a backup, or run `archon home recreate-tables` to recreate them empty.';
    super(
      `The database has lost ${tables.length} engine table(s): ${tables.join(', ')}. Their rows ` +
        `are gone from it, and starting Archon does not recreate them. ${fix}`,
      options
    );
    this.name = 'EngineTablesLostError';
    this.fixes = [fix];
  }
}
