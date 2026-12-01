import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Pool } from 'pg';
import { PostgresAdapter } from './adapters/postgres';
import { DatabaseSchemaNotCurrentError } from './adapters/schema-not-current';
import { endPgPool } from '../test/end-pg-pool';

const baseUrl = process.env.ARCHON_TEST_PG_URL;

describe.skipIf(!baseUrl)('PostgreSQL read-only open', () => {
  const scratchName = `archon_read_only_${crypto.randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let scratch: Pool;
  let scratchUrl: string;
  let created = false;

  async function tables(): Promise<number> {
    const result = await scratch.query<{ n: string }>(
      "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'public'"
    );
    return Number(result.rows[0]?.n);
  }

  beforeAll(async () => {
    if (!baseUrl) throw new Error('ARCHON_TEST_PG_URL is required');
    admin = new Pool({ connectionString: baseUrl });
    await admin.query(`CREATE DATABASE "${scratchName}"`);
    created = true;
    const url = new URL(baseUrl);
    url.pathname = `/${scratchName}`;
    scratchUrl = url.toString();
    scratch = new Pool({ connectionString: scratchUrl });
  });

  afterAll(async () => {
    if (scratch) await endPgPool(scratch);
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${scratchName}" WITH (FORCE)`);
    await admin?.end();
  });

  test('refuses a database without this build schema, and creates nothing in it', async () => {
    const reader = new PostgresAdapter(scratchUrl, { readOnly: true });
    try {
      await expect(reader.query('SELECT 1')).rejects.toBeInstanceOf(DatabaseSchemaNotCurrentError);
    } finally {
      await reader.close();
    }
    expect(await tables()).toBe(0);
  });

  test('reads a converged database, and the server refuses a write', async () => {
    const booted = new PostgresAdapter(scratchUrl);
    await booted.query('SELECT 1');
    await booted.close();
    const reader = new PostgresAdapter(scratchUrl, { readOnly: true });
    try {
      const rows = await reader.query<{ n: string }>(
        'SELECT COUNT(*) AS n FROM remote_agent_workflow_events'
      );
      expect(Number(rows.rows[0]?.n)).toBe(0);
      await expect(
        reader.query(
          "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES (gen_random_uuid(), 'c', '/c')"
        )
      ).rejects.toThrow(/read-only transaction/);
    } finally {
      await reader.close();
    }
  });
});
