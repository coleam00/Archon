// @archon-test-isolated
import { describe, expect, test } from 'bun:test';
import { useScratchHomeDatabase } from '../test/scratch-home-database';
import { getDatabase } from './connection';
import { addMessage, getRecentWorkflowResultMessages, listMessages } from './messages';

// Order, custom limits and timestamps are in messages.order.integration.test.ts.
useScratchHomeDatabase();

async function insertConversation(): Promise<string> {
  const { rows } = await getDatabase().query<{ id: string }>(
    `INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id)
     VALUES ('test', $1) RETURNING id`,
    [crypto.randomUUID()]
  );
  return rows[0].id;
}

const workflowResult = { workflowName: 'plan', runId: 'run-1' };

describe('messages', () => {
  describe('addMessage', () => {
    test("stores a user's message, with the user, that reads back as it was returned", async () => {
      const conversation = await insertConversation();
      await getDatabase().query(`INSERT INTO remote_agent_users (id) VALUES ('alice')`);

      const added = await addMessage(conversation, 'user', 'Hello, world!', undefined, 'alice');

      expect(added).toMatchObject({
        conversation_id: conversation,
        role: 'user',
        content: 'Hello, world!',
        metadata: '{}',
        user_id: 'alice',
      });
      expect(await listMessages(conversation)).toEqual([added]);
    });

    test('stores an assistant message with its metadata and no user', async () => {
      const conversation = await insertConversation();
      const metadata = { toolCalls: [{ name: 'read' }], error: null };

      await addMessage(conversation, 'assistant', 'Done.', metadata);

      const [stored] = await listMessages(conversation);
      expect(stored).toMatchObject({ role: 'assistant', content: 'Done.', user_id: null });
      expect(JSON.parse(stored.metadata)).toEqual(metadata);
    });

    test('reports an insert that stored nothing', async () => {
      const conversation = await insertConversation();
      await getDatabase().query(
        `CREATE TRIGGER ignore_messages BEFORE INSERT ON remote_agent_messages
         BEGIN SELECT RAISE(IGNORE); END`
      );

      await expect(addMessage(conversation, 'user', 'Hello')).rejects.toThrow(
        `Failed to persist message: INSERT returned no rows (conversation: ${conversation})`
      );
    });

    test('reports an insert the database refuses', async () => {
      await expect(addMessage('unknown', 'user', 'Hello')).rejects.toThrow('FOREIGN KEY');
    });
  });

  describe('listMessages', () => {
    test('returns the newest 200 messages of that conversation, oldest first', async () => {
      const conversation = await insertConversation();
      await getDatabase().query(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 201)
         INSERT INTO remote_agent_messages (conversation_id, role, content, created_at)
         SELECT $1, 'user', CAST(i AS TEXT), datetime('2026-01-01', '+' || i || ' seconds') FROM n`,
        [conversation]
      );
      await addMessage(await insertConversation(), 'user', 'elsewhere');

      const listed = await listMessages(conversation);

      expect(listed.map(message => message.content)).toEqual(
        Array.from({ length: 200 }, (_, i) => String(i + 2))
      );
    });
  });

  describe('getRecentWorkflowResultMessages', () => {
    test('returns the workflow results of that conversation, newest first', async () => {
      const conversation = await insertConversation();
      const first = await addMessage(conversation, 'assistant', 'first', { workflowResult });
      const second = await addMessage(conversation, 'assistant', 'second', { workflowResult });
      await addMessage(conversation, 'user', 'plain');
      await addMessage(conversation, 'assistant', 'other metadata', { toolCalls: [] });
      await addMessage(conversation, 'assistant', 'null result', { workflowResult: null });
      await addMessage(await insertConversation(), 'assistant', 'elsewhere', { workflowResult });

      const results = await getRecentWorkflowResultMessages(conversation);

      expect(results.map(({ id, content }) => ({ id, content }))).toEqual([
        { id: second.id, content: 'second' },
        { id: first.id, content: 'first' },
      ]);
      expect(JSON.parse(results[0].metadata)).toEqual({ workflowResult });
    });

    test('returns the newest three by default', async () => {
      const conversation = await insertConversation();
      for (const content of ['1', '2', '3', '4']) {
        await addMessage(conversation, 'assistant', content, { workflowResult });
      }

      const results = await getRecentWorkflowResultMessages(conversation);

      expect(results.map(message => message.content)).toEqual(['4', '3', '2']);
    });

    test('returns an empty list when the query fails', async () => {
      const conversation = await insertConversation();
      await addMessage(conversation, 'assistant', 'result', { workflowResult });
      await getDatabase().query('DROP TABLE remote_agent_messages');

      expect(await getRecentWorkflowResultMessages(conversation)).toEqual([]);
    });
  });
});
