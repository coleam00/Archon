// @archon-test-isolated
// @archon-test-postgres
/**
 * `TIMESTAMP` columns without a time zone read as the instant they were written, whatever zones
 * the database and this process are in.
 * Opt-in via ARCHON_TEST_PG_URL, which only reaches the server: the test creates and drops
 * its own scratch database.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Pool } from 'pg';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { getConversationById } from './conversations';
import { addMessage } from './messages';
import { deactivateSession, transitionSession } from './sessions';

const baseUrl = process.env.ARCHON_TEST_PG_URL;
const inherited = { DATABASE_URL: process.env.DATABASE_URL, TZ: process.env.TZ };
const scratchName = `archon_zoneless_${crypto.randomUUID().replaceAll('-', '')}`;
let admin: Pool;

describe.skipIf(!baseUrl)('times without a zone on PostgreSQL', () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: baseUrl });
    await admin.query(`CREATE DATABASE "${scratchName}"`);
    const url = new URL(baseUrl!);
    url.pathname = `/${scratchName}`;
    process.env.DATABASE_URL = url.toString();
  }, 120000);

  afterEach(closeDatabase);

  afterAll(async () => {
    for (const [name, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await admin.query(`DROP DATABASE IF EXISTS "${scratchName}" WITH (FORCE)`);
    await admin.end();
  }, 120000);

  async function openIn(databaseZone: string, processZone: string): Promise<void> {
    await admin.query(`ALTER DATABASE "${scratchName}" SET timezone TO '${databaseZone}'`);
    process.env.TZ = processZone;
    resetDatabase();
    await getDatabase().query('SELECT 1');
  }

  async function insertRow(sql: string): Promise<string> {
    const { rows } = await getDatabase().query<{ id: string }>(sql, [crypto.randomUUID()]);
    return rows[0].id;
  }

  async function readRow(table: string, id: string): Promise<Record<string, Date>> {
    const { rows } = await getDatabase().query<Record<string, Date>>(
      `SELECT * FROM ${table} WHERE id = $1`,
      [id]
    );
    return rows[0];
  }

  test.each([
    ['UTC', 'Europe/Helsinki'],
    ['Europe/Helsinki', 'UTC'],
  ])(
    'a database in %s and Archon in %s agree on the time',
    async (databaseZone, processZone) => {
      await openIn(databaseZone, processZone);

      const id = await insertRow(
        `INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id)
         VALUES ('test', $1) RETURNING id`
      );
      const message = await addMessage(id, 'user', 'Hello');
      const started = await transitionSession(id, 'first-message', { ai_assistant_type: 'claude' });
      await deactivateSession(started.id, 'reset-requested');
      const codebaseId = await insertRow(
        "INSERT INTO remote_agent_codebases (name, default_cwd) VALUES ($1, '/tmp/p') RETURNING id"
      );

      const conversation = await getConversationById(id);
      const codebase = await readRow('remote_agent_codebases', codebaseId);
      const session = await readRow('remote_agent_sessions', started.id);
      const now = Date.now();
      const times = {
        message: message.created_at,
        conversationCreated: conversation!.created_at,
        conversationUpdated: conversation!.updated_at,
        codebaseCreated: codebase.created_at,
        codebaseUpdated: codebase.updated_at,
        sessionStarted: session.started_at,
        sessionEnded: session.ended_at,
        // This column has a time zone.
        conversationActive: conversation!.last_activity_at!,
      };
      const wrong = Object.entries(times).filter(
        ([, time]) => !(Math.abs(new Date(time).getTime() - now) < 60_000)
      );
      expect(wrong).toEqual([]);
    },
    120000
  );

  test('rows stored in a local zone read in that zone, in winter and in summer', async () => {
    await openIn('Europe/Helsinki', 'UTC');
    const { rows } = await getDatabase().query<{ created_at: Date; updated_at: Date }>(
      `INSERT INTO remote_agent_codebases (name, default_cwd, created_at, updated_at)
       VALUES ('old', '/tmp/old', '2026-01-15 12:00:00', '2026-07-15 12:00:00')
       RETURNING created_at, updated_at`
    );
    expect(rows[0].created_at.toISOString()).toBe('2026-01-15T10:00:00.000Z');
    expect(rows[0].updated_at.toISOString()).toBe('2026-07-15T09:00:00.000Z');
  }, 120000);

  // PostgreSQL reports `2` as the POSIX string `<+02>-02`.
  test.each(['+02:00', '2'])(
    'a session zone without a name (%s) is refused',
    async zone => {
      await expect(openIn(zone, 'UTC')).rejects.toThrow();
    },
    120000
  );
});
