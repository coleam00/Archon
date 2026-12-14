// @archon-test-isolated
/**
 * A stored event row whose data is not JSON is read through the real SQLite adapter and the
 * real logger. Event data can hold provider output or user messages, so the warning must
 * locate the row by id and carry none of its text.
 *
 * Runs in its own process: it mock.module's ./connection with a real in-memory adapter.
 */
import { afterEach, expect, mock, test } from 'bun:test';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';

const { SqliteAdapter, sqliteDialect } = await import('./adapters/sqlite');
const db = new SqliteAdapter(':memory:');

const connection = { ...(await import('./connection')) };
mock.module('./connection', () => ({
  ...connection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));

const { readWorkflowEventsAfter } = await import('./workflow-events');

const initialLogLevel = getLogLevel();
afterEach(() => {
  setLogSink(undefined);
  setLogLevel(initialLogLevel);
});

test('a row whose data is not JSON is logged by id without any of its text', async () => {
  const marker = 'userSaid6682Secret';
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ('conv-1', 'web', 'conv-1-platform')`,
    []
  );
  await db.query(
    `INSERT INTO remote_agent_workflow_runs
       (id, workflow_name, conversation_id, user_message, status, started_at)
     VALUES ('run-6682', 'wf', 'conv-1', 'msg', 'running', datetime('now'))`,
    []
  );
  // An unquoted value: Bun's parser quotes the identifier it stopped on in its message.
  await db.query(
    `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, data, created_at)
     VALUES ('evt-6682', 'run-6682', 'workflow_started', $1, datetime('now'))`,
    [`{"text": ${marker}}`]
  );

  const lines: string[] = [];
  setLogLevel('warn');
  setLogSink(line => lines.push(line));
  const rows = await readWorkflowEventsAfter('0', 100);

  expect(rows.find(row => row.id === 'evt-6682')?.data).toEqual({});
  const warning = lines.find(line => line.includes('db.workflow_event_data_parse_failed'));
  expect(warning).toContain('run-6682');
  expect(warning).toContain('evt-6682');
  expect(lines.filter(line => line.includes(marker))).toEqual([]);
});
