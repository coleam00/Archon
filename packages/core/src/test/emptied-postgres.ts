import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { PostgresAdapter } from '../db/adapters/postgres';
import { endPgPool } from './end-pg-pool';

/** A scratch database for one case. `release` ends every connection the case left open. */
export interface CaseDatabase {
  url: string;
  release: () => Promise<void>;
}

const OTHER_SESSIONS_SQL = `FROM pg_stat_activity
WHERE datname = $1 AND backend_type = 'client backend' AND pid <> pg_backend_pid()`;

/**
 * Ends every other client's session on `database`, and with it its locks and open transactions.
 * A session that was already closing may be gone before it is ended, so what counts is that none
 * is left.
 */
async function endSessions(on: Client | Pool, database: string): Promise<void> {
  await on.query(`SELECT pg_terminate_backend(pid, 5000) ${OTHER_SESSIONS_SQL}`, [database]);
  const left = await on.query<{ open: number }>(
    `SELECT count(*)::int AS open ${OTHER_SESSIONS_SQL}`,
    [database]
  );
  const open = left.rows[0]?.open;
  if (open !== 0) throw new Error(`${String(open)} sessions on ${database} did not end`);
}

/**
 * Changes whenever DDL touches a column, index, constraint, function or trigger: every catalog row
 * carries the transaction that wrote it. `pg_class` rows are left out because ANALYZE rewrites them.
 */
const CATALOG_SQL = `
SELECT md5(string_agg(entry, ',' ORDER BY entry)) AS catalog FROM (
  SELECT concat_ws(':', 'column', a.attrelid, a.attnum, a.xmin) AS entry
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
    WHERE c.relnamespace = 'public'::regnamespace
  UNION ALL SELECT concat_ws(':', 'constraint', oid, xmin)
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace
  UNION ALL SELECT concat_ws(':', 'function', oid, xmin)
    FROM pg_proc WHERE pronamespace = 'public'::regnamespace
  UNION ALL SELECT concat_ws(':', 'trigger', t.oid, t.xmin)
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE c.relnamespace = 'public'::regnamespace
) entries`;

const RESET_SEQUENCES_SQL = `
SELECT setval(format('%I.%I', schemaname, sequencename)::regclass, start_value, false)
FROM pg_sequences WHERE schemaname = 'public'`;

async function readCatalog(client: Client): Promise<string | undefined> {
  return (await client.query<{ catalog: string }>(CATALOG_SQL)).rows[0]?.catalog;
}

/**
 * Reads what the database `client` is on holds right after setup, and returns the step that brings
 * it back to that. The step throws when the schema is no longer the one it read.
 */
async function emptier(client: Client, database: string): Promise<() => Promise<void>> {
  const tables = (
    await client.query<{ name: string }>(
      "SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname = 'public'"
    )
  ).rows.map(row => row.name);
  // Kept as text, so no bigint or microsecond is rounded on the way through JavaScript.
  const setupRows: { table: string; rows: string }[] = [];
  for (const table of tables) {
    const found = await client.query<{ rows: string | null }>(
      `SELECT jsonb_agg(t)::text AS rows FROM ${table} t`
    );
    const rows = found.rows[0]?.rows;
    if (rows) setupRows.push({ table, rows });
  }
  const catalog = await readCatalog(client);
  // One statement: foreign keys are checked at its end, so the order of the tables does not matter.
  // Not TRUNCATE, which is many times slower on tables this small, and not
  // `session_replication_role`, which only a superuser may set.
  const deleteAll = `WITH ${tables
    .map((table, index) => `d${String(index)} AS (DELETE FROM ${table})`)
    .join(', ')} SELECT 1`;

  return async () => {
    // First, so that no lock a case left behind can hold up the deletes.
    await endSessions(client, database);
    if ((await readCatalog(client)) !== catalog)
      throw new Error('This case changed the schema, so it must use a database of its own');
    await client.query('BEGIN');
    // Deleting events archives them, so the second pass removes what the first one wrote.
    await client.query(deleteAll);
    await client.query(deleteAll);
    for (const { table, rows } of setupRows)
      await client.query(
        `INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)`,
        [rows]
      );
    await client.query(RESET_SEQUENCES_SQL);
    await client.query('COMMIT');
  };
}

/**
 * Scratch PostgreSQL databases for the cases of one test file, on the server `baseUrl` names.
 *
 * `shared` gives a database with the schema applied and only the rows setup writes, and empties it
 * for the next case on release. Two cases never hold the same one: a database that is not released,
 * or whose release fails, is not given out again. `own` gives a new database without the schema and
 * drops it on release. `close` drops every database that is left.
 */
export function emptiedPostgres(baseUrl: string) {
  const admin = new Pool({ connectionString: baseUrl });
  const names = new Set<string>();
  const clients: Client[] = [];
  const ready: CaseDatabase[] = [];

  const create = async (): Promise<{ name: string; url: string }> => {
    const name = `archon_case_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE DATABASE "${name}"`);
    names.add(name);
    const url = new URL(baseUrl);
    url.pathname = `/${name}`;
    return { name, url: url.toString() };
  };
  const drop = async (name: string): Promise<void> => {
    // Not `WITH (FORCE)`: without superuser rights PostgreSQL 17 refuses it while autovacuum is in
    // the database. A plain drop ends autovacuum itself.
    await endSessions(admin, name);
    await admin.query(`DROP DATABASE "${name}"`);
    names.delete(name);
  };

  const createShared = async (): Promise<CaseDatabase> => {
    const { name, url } = await create();
    const setup = new PostgresAdapter(url);
    try {
      // The adapter applies the schema before its first query.
      await setup.query('SELECT 1');
    } finally {
      await setup.close();
    }
    const client = new Client({ connectionString: url });
    // Without a listener a dropped connection would end the process. Nothing is hidden: the next
    // query on this client rejects.
    client.on('error', () => undefined);
    await client.connect();
    clients.push(client);
    const empty = await emptier(client, name);
    const database: CaseDatabase = {
      url,
      release: async () => {
        await empty();
        ready.push(database);
      },
    };
    return database;
  };

  return {
    shared: async (): Promise<CaseDatabase> => ready.pop() ?? (await createShared()),
    own: async (): Promise<CaseDatabase> => {
      const { name, url } = await create();
      return { url, release: () => drop(name) };
    },
    close: async (): Promise<void> => {
      try {
        for (const client of clients) await client.end();
        for (const name of [...names]) await drop(name);
      } finally {
        await endPgPool(admin);
      }
    },
  };
}
