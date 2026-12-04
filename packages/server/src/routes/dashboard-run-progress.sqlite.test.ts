// @archon-test-isolated
/**
 * The run list's progress read against a real SQLite database, where a stored event row
 * can hold text that is not JSON. A damaged run must cost only its own progress: the
 * other active runs on the same page are still served theirs.
 */
import { afterAll, expect, mock, test } from 'bun:test';
import { RUN_GRAPH_METADATA_KEY } from '@archon/workflows/schemas/terminal-record';

const { SqliteAdapter, sqliteDialect } = await import('@archon/core/db/adapters/sqlite');
const db = new SqliteAdapter(':memory:');
// Read before the mock replaces it: only the pool and dialect are rerouted, the rest stays real.
const realConnection = await import('@archon/core/db/connection');
mock.module('@archon/core/db/connection', () => ({
  ...realConnection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));
afterAll(() => db.close());

const { listDashboardRuns } = await import('@archon/core/db/workflow-run-lists');
const { readDashboardRunProgress } = await import('./dashboard-run-progress');

async function seedRunningRun(id: string): Promise<void> {
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ($1, 'test', $1)`,
    [`conversation-${id}`]
  );
  await db.query(
    `INSERT INTO remote_agent_workflow_runs
       (id, workflow_name, conversation_id, user_message, status, metadata)
     VALUES ($1, 'wf', $2, '', 'running', $3)`,
    [
      id,
      `conversation-${id}`,
      JSON.stringify({ [RUN_GRAPH_METADATA_KEY]: { node_ids: ['plan', 'build'] } }),
    ]
  );
}

/** Stores `data` exactly as given, so a test can store text that is not JSON. */
async function seedEvent(
  runId: string,
  eventType: string,
  stepName: string,
  data: string
): Promise<void> {
  await db.query(
    `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, step_name, data)
     VALUES ($1, $2, $3, $4, $5)`,
    [crypto.randomUUID(), runId, eventType, stepName, data]
  );
}

const message = (text: string): string =>
  JSON.stringify({
    attemptId: 'a',
    seq: 0,
    observedAt: '2026-12-04T10:00:00.000Z',
    event: { type: 'agent_message_chunk', text },
  });

test('a run with damaged event data loses only its own progress', async () => {
  // A node record that is not JSON: the run's steps cannot be read.
  await seedRunningRun('damaged-node');
  await seedEvent('damaged-node', 'node_started', 'plan', '{"node": ');
  // A provider event that is not JSON: only the run's last message cannot be read.
  await seedRunningRun('damaged-message');
  await seedEvent('damaged-message', 'node_started', 'plan', '{}');
  await seedEvent('damaged-message', 'provider_event', 'plan', 'not json');
  await seedRunningRun('healthy');
  await seedEvent('healthy', 'node_started', 'plan', '{}');
  await seedEvent('healthy', 'provider_event', 'plan', message('Reading the plan.'));

  const { runs } = await listDashboardRuns();
  const progress = await readDashboardRunProgress(runs);

  expect(progress.get('damaged-node')).toBeNull();
  const steps = [
    { node_id: 'plan', state: 'running' },
    { node_id: 'build', state: 'pending' },
  ];
  expect(progress.get('damaged-message')).toMatchObject({ steps, last_message: null });
  expect(progress.get('healthy')).toMatchObject({
    steps,
    last_message: { node_id: 'plan', text: 'Reading the plan.' },
  });
});
