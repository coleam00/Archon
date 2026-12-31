// @archon-test-isolated
// @archon-test-postgres
/**
 * Ending and cleaning up sessions is the session store's only dialect-specific SQL.
 * Opt-in via ARCHON_TEST_PG_URL, which only reaches the server: the test creates and drops
 * its own scratch database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Pool } from 'pg';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { deactivateSession, deleteOldSessions, transitionSession } from './sessions';

const baseUrl = process.env.ARCHON_TEST_PG_URL;
const inheritedDatabaseUrl = process.env.DATABASE_URL;
const scratchName = `archon_sessions_${crypto.randomUUID().replaceAll('-', '')}`;
let admin: Pool;

describe.skipIf(!baseUrl)('sessions on PostgreSQL', () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: baseUrl });
    await admin.query(`CREATE DATABASE "${scratchName}"`);
    const url = new URL(baseUrl!);
    url.pathname = `/${scratchName}`;
    process.env.DATABASE_URL = url.toString();
    resetDatabase();
    await getDatabase().query('SELECT 1');
  }, 120000);

  afterAll(async () => {
    await closeDatabase();
    if (inheritedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = inheritedDatabaseUrl;
    await admin.query(`DROP DATABASE IF EXISTS "${scratchName}" WITH (FORCE)`);
    await admin.end();
  }, 120000);

  async function startSession(): Promise<string> {
    const { rows } = await getDatabase().query<{ id: string }>(
      `INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id)
       VALUES ('test', $1) RETURNING id`,
      [crypto.randomUUID()]
    );
    const session = await transitionSession(rows[0].id, 'first-message', {
      ai_assistant_type: 'claude',
    });
    return session.id;
  }

  async function endedSession(daysAgo: number): Promise<string> {
    const id = await startSession();
    await deactivateSession(id, 'reset-requested');
    await getDatabase().query(
      'UPDATE remote_agent_sessions SET ended_at = ended_at - make_interval(days => $1) WHERE id = $2',
      [daysAgo, id]
    );
    return id;
  }

  test('cleanup deletes only ended sessions past the age', async () => {
    await endedSession(40);
    const recent = await endedSession(5);
    const running = await startSession();

    expect(await deleteOldSessions(30)).toBe(1);

    const { rows } = await getDatabase().query<{ id: string }>(
      'SELECT id FROM remote_agent_sessions'
    );
    expect(rows.map(row => row.id).sort()).toEqual([recent, running].sort());
  });
});
