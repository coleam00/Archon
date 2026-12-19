/**
 * Which of the engine's tables a store lacks — a diagnostic read for `archon doctor`.
 *
 * The expected set is derived from the same code each adapter converges with, so a new
 * table needs no second list:
 * - SQLite: a throwaway `:memory:` SqliteAdapter runs the real convergence
 *   (createSchema plus migrateColumns) and its catalog is read back.
 * - PostgreSQL: the CREATE TABLE and DROP TABLE names of the bundled DDL that
 *   PostgresAdapter executes, in source order. This reads our own migration file,
 *   not prose. Sequences are not tables, so `remote_agent_attention_sequence`
 *   (a table on SQLite, a sequence on PostgreSQL) is expected only on SQLite.
 */
import { SqliteAdapter } from './adapters/sqlite';
import type { IDatabase } from './adapters/types';
import { getSchemaSQL } from './bundled-schema';
import { stripSqlComments } from './sql-text';

const TABLE_DDL = /\b(CREATE|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?"?([a-z0-9_]+)"?/gi;

function postgresTables(): string[] {
  const tables = new Set<string>();
  for (const [, verb, name] of stripSqlComments(getSchemaSQL()).matchAll(TABLE_DDL)) {
    // A later DROP removes a table the migration once created (or never did).
    if (verb.toUpperCase() === 'CREATE') tables.add(name.toLowerCase());
    else tables.delete(name.toLowerCase());
  }
  return [...tables];
}

async function catalogTables(db: IDatabase): Promise<string[]> {
  // `pg_tables`, unlike information_schema.tables, also lists tables the role lacks
  // privileges on. Convergence uses unqualified names, so they live in current_schema().
  const sql =
    db.dialect === 'sqlite'
      ? "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
      : 'SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema()';
  const result = await db.query<{ name: string }>(sql);
  return result.rows.map(row => row.name);
}

/** The tables a converged store of this dialect has. */
export async function expectedTables(dialect: IDatabase['dialect']): Promise<string[]> {
  if (dialect === 'postgres') return postgresTables();
  const probe = new SqliteAdapter(':memory:');
  try {
    return await catalogTables(probe);
  } finally {
    await probe.close();
  }
}

/**
 * The expected tables `db` lacks, sorted. Read-only: it only reads `db`'s catalog and
 * runs no convergence on it. Errors propagate; the caller decides how to degrade.
 */
export async function findMissingTables(db: IDatabase): Promise<string[]> {
  const [expected, present] = await Promise.all([expectedTables(db.dialect), catalogTables(db)]);
  const have = new Set(present);
  return expected.filter(table => !have.has(table)).sort();
}
