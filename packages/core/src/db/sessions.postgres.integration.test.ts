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
import type { Session } from '../types';
import {
  deactivateSession,
  deleteOldSessions,
  getActiveSession,
  transitionSession,
} from './sessions';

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

  async function startSession(): Promise<Session> {
    const { rows } = await getDatabase().query<{ id: string }>(
      `INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id)
       VALUES ('test', $1) RETURNING id`,
      [crypto.randomUUID()]
    );
    return transitionSession(rows[0].id, 'first-message', { ai_assistant_type: 'claude' });
  }

  async function age(session: Session, days: number): Promise<void> {
    await getDatabase().query(
      'UPDATE remote_agent_sessions SET ended_at = ended_at - make_interval(days => $1) WHERE id = $2',
      [days, session.id]
    );
  }

  async function endedSession(daysAgo: number): Promise<Session> {
    const session = await startSession();
    await deactivateSession(session.id, 'reset-requested');
    await age(session, daysAgo);
    return session;
  }

  /** Which of these sessions are still stored. The tests share one database. */
  async function stored(...sessions: Session[]): Promise<string[]> {
    const { rows } = await getDatabase().query<{ id: string }>(
      'SELECT id FROM remote_agent_sessions WHERE id = ANY($1)',
      [sessions.map(session => session.id)]
    );
    return rows.map(row => row.id).sort();
  }

  test('cleanup deletes only ended sessions past the age', async () => {
    const old = await endedSession(40);
    const recent = await endedSession(5);
    const running = await startSession();

    expect(await deleteOldSessions(30)).toBe(1);

    expect(await stored(old, recent, running)).toEqual([recent.id, running.id].sort());
  });

  test('cleanup deletes an old session that the active one names as its parent', async () => {
    const parent = await startSession();
    const running = await transitionSession(parent.conversation_id, 'plan-to-execute', {
      ai_assistant_type: 'claude',
    });
    await age(parent, 40);
    const unrelated = await endedSession(40);

    expect(await deleteOldSessions(30)).toBe(2);

    expect(await stored(parent, unrelated)).toEqual([]);
    expect(await getActiveSession(running.conversation_id)).toEqual({
      ...running,
      parent_session_id: null,
    });
  });
});
