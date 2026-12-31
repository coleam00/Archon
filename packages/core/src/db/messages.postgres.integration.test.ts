// @archon-test-isolated
// @archon-test-postgres
/**
 * What differs from SQLite when messages are read: metadata is JSONB, and messages with the same
 * time follow their id.
 * Opt-in via ARCHON_TEST_PG_URL, which only reaches the server: the test creates and drops
 * its own scratch database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Pool } from 'pg';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { addMessage, getRecentWorkflowResultMessages, listMessages } from './messages';

const baseUrl = process.env.ARCHON_TEST_PG_URL;
const inheritedDatabaseUrl = process.env.DATABASE_URL;
const scratchName = `archon_messages_${crypto.randomUUID().replaceAll('-', '')}`;
let admin: Pool;

describe.skipIf(!baseUrl)('messages on PostgreSQL', () => {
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

  const workflowResult = { workflowName: 'plan', runId: 'run-1' };

  async function insertConversation(): Promise<string> {
    const { rows } = await getDatabase().query<{ id: string }>(
      `INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id)
       VALUES ('test', $1) RETURNING id`,
      [crypto.randomUUID()]
    );
    return rows[0].id;
  }

  async function insertMessage(
    conversation: string,
    content: string,
    second: number,
    metadata: Record<string, unknown>,
    id: string = crypto.randomUUID()
  ): Promise<void> {
    await getDatabase().query(
      `INSERT INTO remote_agent_messages (id, conversation_id, role, content, metadata, created_at)
       VALUES ($1, $2, 'assistant', $3, $4, $5)`,
      [id, conversation, content, JSON.stringify(metadata), `2026-01-01 00:00:0${String(second)}`]
    );
  }

  test("a user's message reads back with its metadata and user", async () => {
    const conversation = await insertConversation();
    const user = crypto.randomUUID();
    await getDatabase().query('INSERT INTO remote_agent_users (id) VALUES ($1)', [user]);
    const metadata = { files: [{ name: 'notes.txt', mimeType: 'text/plain', size: 5 }] };

    const added = await addMessage(conversation, 'user', 'Hello', metadata, user);

    expect(await listMessages(conversation)).toEqual([added]);
    // JSONB comes back parsed, although the row type says string.
    expect(added as unknown).toMatchObject({
      role: 'user',
      content: 'Hello',
      metadata,
      user_id: user,
    });
  });

  test('workflow results are found by their metadata, newest first and within the limit', async () => {
    const conversation = await insertConversation();
    await insertMessage(conversation, 'first', 1, { workflowResult });
    await insertMessage(conversation, 'third', 3, { workflowResult });
    await insertMessage(conversation, 'second', 2, { workflowResult });
    await insertMessage(conversation, 'plain', 4, {});
    await insertMessage(conversation, 'other metadata', 5, { toolCalls: [] });
    await insertMessage(conversation, 'null result', 6, { workflowResult: null });
    await insertMessage(await insertConversation(), 'elsewhere', 7, { workflowResult });

    const all = await getRecentWorkflowResultMessages(conversation);
    expect(all.map(message => message.content)).toEqual(['third', 'second', 'first']);
    expect(all[0].metadata as unknown).toEqual({ workflowResult });

    const newest = await getRecentWorkflowResultMessages(conversation, 2);
    expect(newest.map(message => message.content)).toEqual(['third', 'second']);
  });

  test('a limit inside messages of the same time keeps the higher ids', async () => {
    const conversation = await insertConversation();
    for (const n of ['3', '1', '2']) {
      const id = `00000000-0000-4000-8000-00000000000${n}`;
      await insertMessage(conversation, n, 1, { workflowResult }, id);
    }

    const listed = await listMessages(conversation, 2);
    expect(listed.map(message => message.content)).toEqual(['2', '3']);
    const results = await getRecentWorkflowResultMessages(conversation, 2);
    expect(results.map(message => message.content)).toEqual(['3', '2']);
  });
});
