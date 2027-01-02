import { tellOperator } from '@archon/paths/operator-warning';
import { getDatabase, getDatabaseType, getSchemaVersion, pool } from '../db/connection';
import { findMissingTables, missingTablesMessage } from '../db/schema-tables';
import type { SchemaVersionInfo } from '../db/schema-version';
import { doctorLog } from './check';
import type { CheckResult } from './report';

export interface DatabaseDeps {
  pool: { query: (sql: string) => Promise<unknown> };
  getDatabaseType: () => string;
  getSchemaVersion: () => Promise<SchemaVersionInfo | null>;
  getMissingTables: () => Promise<string[]>;
  /** What those tables missing from the open store means, and what to do about it. */
  describeMissingTables: (tables: readonly string[]) => string;
}

/**
 * Render the schema vintage (#2316) for the Database check. A bug report that can
 * state which build created the database — and which last wrote to it — is the whole
 * point, so an unknown or unrecorded vintage is reported as such rather than hidden.
 */
function describeSchemaVersion(info: SchemaVersionInfo | null): string {
  if (!info) return 'schema vintage not recorded';
  const created = info.createdAppVersion ?? '<unknown — predates version tracking>';
  return `schema created by ${created}, last applied by ${info.appVersion}`;
}

export async function checkDatabase(
  // Injected so tests can drive every branch without a database.
  deps: DatabaseDeps = installDatabaseDeps
): Promise<CheckResult> {
  const label = 'Database';
  try {
    const dbType = deps.getDatabaseType();
    await deps.pool.query('SELECT 1');

    // The vintage is diagnostic metadata: a failure to read it must not turn a
    // reachable database into a failed check. Degrade the message instead.
    let schemaInfo: SchemaVersionInfo | null = null;
    try {
      schemaInfo = await deps.getSchemaVersion();
    } catch (err) {
      doctorLog().warn({ err }, 'doctor.schema_version_read_failed');
      tellOperator(`The database's schema version could not be read: ${(err as Error).message}`);
    }

    const reachable = `reachable (${dbType}); ${describeSchemaVersion(schemaInfo)}`;

    // Like the vintage, a failed catalog read degrades the message, not the status;
    // the note is fixed text so no error detail (or connection string) is echoed.
    let missing: string[];
    try {
      missing = await deps.getMissingTables();
    } catch (err) {
      doctorLog().warn({ err }, 'doctor.missing_tables_read_failed');
      tellOperator(`The database's tables could not be checked: ${(err as Error).message}`);
      return { label, status: 'pass', message: `${reachable}; table check could not run` };
    }
    if (missing.length === 0) return { label, status: 'pass', message: reachable };
    return {
      label,
      status: 'fail',
      message: `${reachable}. ${deps.describeMissingTables(missing)}`,
    };
  } catch (err) {
    doctorLog().error({ err }, 'doctor.db_query_failed');
    return { label, status: 'fail', message: `not reachable: ${(err as Error).message}` };
  }
}

const installDatabaseDeps: DatabaseDeps = {
  pool,
  getDatabaseType,
  getSchemaVersion,
  getMissingTables: () => findMissingTables(getDatabase()),
  describeMissingTables: tables => missingTablesMessage(getDatabase().dialect, tables),
};
