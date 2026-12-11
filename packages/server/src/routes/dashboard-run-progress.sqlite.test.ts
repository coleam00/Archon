// @archon-test-isolated
/**
 * The run list's progress read against a real SQLite database, where a stored event row
 * can hold text that is not JSON. A damaged node row is the engine reader's to judge
 * (`readNodeRow`): its node shows as failed, its outcome unknown. A damaged message costs
 * only that run's last message, and the other active runs are served theirs.
 */
import { afterAll, expect, mock, test } from 'bun:test';
import { setLogSink } from '@archon/paths';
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

// Event data can hold what a person or an agent wrote; a damaged row must not copy it into logs.
const MARKER = 'SCRATCH_PRIVATE_MARKER';

test('a run with damaged event data shows what can be read, and logs none of its text', async () => {
  const logLines: string[] = [];
  setLogSink(line => logLines.push(line));
  afterAll(() => {
    setLogSink(undefined);
  });
  // A node record that is not JSON: its node's outcome is unknown.
  await seedRunningRun('damaged-node');
  await seedEvent('damaged-node', 'node_started', 'plan', `{"note": ${MARKER}}`);
  // A provider event that is not JSON: only the run's last message cannot be read.
  await seedRunningRun('damaged-message');
  await seedEvent('damaged-message', 'node_started', 'plan', '{}');
  await seedEvent('damaged-message', 'provider_event', 'plan', `{"text": ${MARKER}}`);
  await seedRunningRun('healthy');
  await seedEvent('healthy', 'node_started', 'plan', '{}');
  await seedEvent('healthy', 'provider_event', 'plan', message('Reading the plan.'));

  const { runs } = await listDashboardRuns();
  const progress = await readDashboardRunProgress(runs);

  expect(progress.get('damaged-node')).toMatchObject({
    steps: [
      { node_id: 'plan', state: 'failed' },
      { node_id: 'build', state: 'pending' },
    ],
  });
  const steps = [
    { node_id: 'plan', state: 'running' },
    { node_id: 'build', state: 'pending' },
  ];
  expect(progress.get('damaged-message')).toMatchObject({ steps, last_message: null });
  expect(progress.get('healthy')).toMatchObject({
    steps,
    last_message: { node_id: 'plan', text: 'Reading the plan.' },
  });

  // Each damaged run is logged by id, and no line carries the damaged rows' text.
  const logged = logLines.join('');
  expect(logged).toContain('damaged-node');
  expect(logged).toContain('damaged-message');
  expect(logLines.filter(line => line.includes(MARKER))).toEqual([]);
});
