// @archon-test-postgres
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PostgresAdapter } from './adapters/postgres';
import { Pool } from 'pg';
import { expectedTables, findMissingTables } from './schema-tables';

const baseUrl = process.env.ARCHON_TEST_PG_URL;

// Proves the DDL-derived expectation matches the catalog PostgreSQL really builds:
// without that, every healthy install would fail `archon doctor`.
describe.skipIf(!baseUrl)('findMissingTables on PostgreSQL', () => {
  const scratchName = `archon_schema_tables_${crypto.randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let adapter: PostgresAdapter | undefined;
  let created = false;

  beforeAll(async () => {
    if (!baseUrl) throw new Error('ARCHON_TEST_PG_URL is required');
    admin = new Pool({ connectionString: baseUrl });
    await admin.query(`CREATE DATABASE "${scratchName}"`);
    created = true;
    const url = new URL(baseUrl);
    url.pathname = `/${scratchName}`;
    adapter = new PostgresAdapter(url.toString());
  });

  afterAll(async () => {
    await adapter?.close();
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${scratchName}" WITH (FORCE)`);
    await admin?.end();
  });

  test('a converged store lacks nothing, and a dropped table is named', async () => {
    if (!adapter) throw new Error('adapter not booted');
    // The first query awaits convergence.
    await adapter.query('SELECT 1');
    // Equal, not just covered: a table convergence creates that the DDL scan misses
    // would otherwise never be expected.
    const catalog = await adapter.query<{ tablename: string }>(
      'SELECT tablename FROM pg_tables WHERE schemaname = current_schema()'
    );
    expect(catalog.rows.map(row => row.tablename).sort()).toEqual(
      (await expectedTables('postgres')).sort()
    );
    expect(await findMissingTables(adapter)).toEqual([]);

    await adapter.query('DROP TABLE remote_agent_web_push_subscriptions');
    expect(await findMissingTables(adapter)).toEqual(['remote_agent_web_push_subscriptions']);
  });
});
