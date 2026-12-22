/**
 * Which tables a converged PostgreSQL store has, and which ones a store has now.
 *
 * The expected set is the CREATE TABLE and DROP TABLE names of the bundled DDL that
 * PostgresAdapter executes, in source order. This reads our own migration file, not
 * prose. Sequences are not tables, so `remote_agent_attention_sequence` (a table on
 * SQLite, a sequence on PostgreSQL) is not in it.
 *
 * PostgresAdapter imports this to decide whether to converge, so it must not import an
 * adapter.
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
