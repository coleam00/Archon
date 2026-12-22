/**
 * Which of the engine's tables a store lacks — a diagnostic read for `archon doctor`.
 *
 * The expected set is derived from the same code each adapter converges with, so a new
 * table needs no second list:
 * - SQLite: a throwaway `:memory:` SqliteAdapter runs the real convergence
 *   (createSchema plus migrateColumns) and its catalog is read back.
 * - PostgreSQL: `postgresTables`, the set PostgresAdapter requires before it skips convergence.
 */
import { SqliteAdapter } from './adapters/sqlite';
import type { IDatabase } from './adapters/types';
import { POSTGRES_PRESENT_TABLES_SQL, postgresTables } from './postgres-tables';

async function catalogTables(db: IDatabase): Promise<string[]> {
  const sql =
    db.dialect === 'sqlite'
      ? "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
      : POSTGRES_PRESENT_TABLES_SQL;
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
