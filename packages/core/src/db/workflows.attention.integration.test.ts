// @archon-test-isolated
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import { heldRunOf } from '@archon/workflows/attention-queue';
import { afterAll, expect, mock, spyOn, test } from 'bun:test';
import type { WorkflowWaitContext } from '@archon/workflows/schemas/workflow-run';
import { SqliteAdapter, sqliteDialect } from './adapters/sqlite';

const db = new SqliteAdapter(':memory:');
mock.module('./connection', () => ({
  pool: { query: <T>(sql: string, values?: unknown[]) => db.query<T>(sql, values) },
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));
const workflows = await import('./workflows');
afterAll(async () => {
  await db.close();
});

test('attention rows are unpaged, include originless triggered runs and blocked parents, and exclude machine-owned pauses', async () => {
  const userId = crypto.randomUUID();
  await db.query('INSERT INTO remote_agent_users (id) VALUES ($1)', [userId]);
  const waitingSince = '2026-10-01T00:00:00.000Z';
  const wait = { owner: 'node' as const, nodeId: 'hold', waitingSince };
  const ask = (message: string, pauseId: string) => ({
    wait: { ...wait, kind: 'attention', message, pauseId },
  });
  async function paused(
    metadata: Record<string, unknown>,
    startedAt = '2026-10-01T00:00:00.000Z'
  ): Promise<string> {
    const run = await workflows.createWorkflowRun({
      workflow_name: 'triggered',
      user_message: '',
      origin: { userId },
    });
    await db.query(
      "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1, started_at = $2 WHERE id = $3",
      [JSON.stringify(metadata), startedAt, run.id]
    );
    return run.id;
  }
  const old = await paused(ask('Approve?', 'pause'));
  const action = await paused(ask('Rotate key', 'rotate'));
  const parent = await paused({
    wait: { ...wait, kind: 'children', pauseId: 'sub', childRunIds: [action] },
  });
  await paused({ wait: { ...ask('Approve?', 'answered').wait, answer: { text: 'yes' } } });
  await paused({
    wait: { ...wait, kind: 'time', pauseId: 'timer', resumeAt: '2026-10-02T00:00:00.000Z' },
  });
  await paused({
    wait: {
      ...wait,
      kind: 'event',
      pauseId: 'event',
      event: 'deploy.done',
      resumeAt: '2026-10-02T00:00:00.000Z',
    } satisfies WorkflowWaitContext,
  });
  for (let i = 0; i < 51; i++) {
    const run = await workflows.createWorkflowRun({ workflow_name: 'newer', user_message: '' });
    await db.query('UPDATE remote_agent_workflow_runs SET started_at = $1 WHERE id = $2', [
      '2026-10-12T00:00:00.000Z',
      run.id,
    ]);
  }
  expect((await workflows.listDashboardRuns()).runs.map(run => run.id)).not.toContain(old);
  const { values: attention, degraded } = splitAttentionRead(
    await workflows.listAttentionQueueRows()
  );
  expect(degraded).toEqual([]);
  expect(attention.map(run => run.id).sort()).toEqual([old, action, parent].sort());
  for (const run of attention) {
    expect(run.origin).toEqual({ userId });
    expect(run.user_id).toBe(userId);
    expect(run.conversation_id).toBeNull();
    expect(run.platform_type).toBeNull();
    expect(run.worker_platform_id).toBeNull();
  }
});

test('unreadable origins are reported beside valid pauses without changing stored data', async () => {
  const valid = await workflows.createWorkflowRun({ workflow_name: 'valid', user_message: '' });
  const bad: string[] = [];
  for (const origin of ['private-origin-sentinel-not-json', '[]']) {
    const run = await workflows.createWorkflowRun({ workflow_name: 'corrupt', user_message: '' });
    bad.push(run.id);
    await db.query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [
      origin,
      run.id,
    ]);
  }
  const ids = [valid.id, ...bad];
  for (const [index, id] of ids.entries()) {
    await db.query(
      "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1, started_at = $3 WHERE id = $2",
      [
        JSON.stringify({
          wait: {
            owner: 'node',
            nodeId: 'review',
            kind: 'attention',
            pauseId: 'review-1',
            waitingSince: '2026-10-01T00:00:00.000Z',
            message: 'Approve?',
          },
        }),
        id,
        new Date(Date.UTC(2026, 9, 2, 0, 0, ids.length - index)).toISOString(),
      ]
    );
  }
  const snapshot = async () => ({
    rows: (await db.query('SELECT * FROM remote_agent_workflow_runs ORDER BY id')).rows,
    events: (await db.query('SELECT * FROM remote_agent_workflow_events ORDER BY id')).rows,
  });
  const before = await snapshot();
  const { getLog } = await import('./workflow-run-shared');
  const log = spyOn(getLog(), 'error').mockImplementation(() => {});
  try {
    const attention = await workflows.listAttentionQueueRows();
    expect(attention).toContainEqual(expect.objectContaining({ id: valid.id }));
    for (const runId of bad) {
      expect(attention).toContainEqual({ type: 'degraded', reason: 'run_unreadable', runId });
    }
    expect(splitAttentionRead(attention).degraded.map(report => report.runId)).toEqual(bad);
    expect(JSON.stringify(attention)).not.toContain('private-origin-sentinel');
    expect(await snapshot()).toEqual(before);
  } finally {
    log.mockRestore();
    for (const id of ids)
      await db.query('DELETE FROM remote_agent_workflow_runs WHERE id = $1', [id]);
  }
});

test.each([
  {},
  { wait: { kind: 'attention' } },
  { approval: { nodeId: '', message: 'empty address' } },
  { approval: { nodeId: 'review', message: 'unknown reason', type: 'future' } },
  { approval: { nodeId: 'child', message: 'missing pointer', type: 'child_workflow' } },
  {
    wait: {
      owner: 'node',
      nodeId: 'deploy',
      kind: 'event',
      event: 'deploy.done',
      waitingSince: '2026-10-01T00:00:00.000Z',
      resumeAt: '2026-10-02T00:00:00.000Z',
    },
  },
])('unreadable paused records stay visible for repair: %j', async metadata => {
  const run = await workflows.createWorkflowRun({ workflow_name: 'repair', user_message: '' });
  await db.query(
    "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1 WHERE id = $2",
    [JSON.stringify(metadata), run.id]
  );
  try {
    expect(
      splitAttentionRead(await workflows.listAttentionQueueRows()).values.map(row => row.id)
    ).toContain(run.id);
  } finally {
    await db.query('DELETE FROM remote_agent_workflow_runs WHERE id = $1', [run.id]);
  }
});

test.each([
  { status: 'paused', nested: false },
  { status: 'running', nested: false },
  { status: 'running', nested: true },
])('batch attention contains unreadable descendants: %j', async ({ nested, status }) => {
  const { listAttentionQueue } = await import('@archon/workflows/attention-queue');
  const ids: string[] = [];
  const waitingSince = '2026-10-01T00:00:00.000Z';
  const ask = { kind: 'attention', message: 'Approve?', pauseId: 'review-1' };
  async function paused(wait: Record<string, unknown>) {
    const run = await workflows.createWorkflowRun({
      workflow_name: 'mixed-tree',
      user_message: '',
    });
    ids.push(run.id);
    await db.query(
      "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1 WHERE id = $2",
      [JSON.stringify({ wait: { owner: 'node', nodeId: 'review', waitingSince, ...wait } }), run.id]
    );
    return run;
  }
  const blocked = (childRunId: string) => ({
    kind: 'children',
    pauseId: 'sub-1',
    childRunIds: [childRunId],
  });
  const valid = await paused(ask);
  const child = await paused(ask);
  await db.query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [
    'private-origin-sentinel-not-json',
    child.id,
  ]);
  await db.query('UPDATE remote_agent_workflow_runs SET status = $1 WHERE id = $2', [
    status,
    child.id,
  ]);
  const badPaused = status === 'paused' ? child : await paused(ask);
  if (badPaused !== child) {
    await db.query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [
      'private-origin-sentinel-not-json',
      badPaused.id,
    ]);
  }
  const intermediate = nested ? await paused(blocked(child.id)) : child;
  const parent = await paused(blocked(intermediate.id));
  const missing = await paused(blocked(crypto.randomUUID()));
  const snapshot = async () => ({
    rows: (await db.query('SELECT * FROM remote_agent_workflow_runs ORDER BY id')).rows,
    events: (await db.query('SELECT * FROM remote_agent_workflow_events ORDER BY id')).rows,
  });
  const before = await snapshot();
  const { getLog } = await import('./workflow-run-shared');
  const log = spyOn(getLog(), 'error').mockImplementation(() => {});
  try {
    const result = splitAttentionRead(
      await listAttentionQueue({
        store: {
          listAttentionQueueRows: () => workflows.listAttentionQueueRows(),
          getWorkflowRun: workflows.getWorkflowRun,
          getWorkflowRunForAttention: workflows.getWorkflowRunForAttention,
          getProjectIdentity: async () => null,
          getItem: async () => null,
          getItemPriority: async () => null,
          listEventsForRuns: async () => new Map(),
          listAttentionClaims: async () => new Map(),
        },
        branchOf: async () => null,
      })
    );
    expect(result.values.map(item => heldRunOf(item)?.id)).toContain(valid.id);
    expect(result.values.find(item => heldRunOf(item)?.id === missing.id)?.kind).toBe('unreadable');
    const parents = nested ? [parent, intermediate] : [parent];
    for (const blockedParent of parents) {
      expect(result.values.map(item => heldRunOf(item)?.id)).not.toContain(blockedParent.id);
    }
    const affectedParents = status === 'paused' ? [] : parents;
    const expectedReports = [badPaused, ...affectedParents].map(run => ({
      type: 'degraded',
      reason: 'run_unreadable',
      runId: run.id,
    }));
    expect(result.degraded).toEqual(expect.arrayContaining(expectedReports));
    expect(result.degraded).toHaveLength(expectedReports.length);
    expect(JSON.stringify(result)).not.toContain('private-origin-sentinel');
    expect(await snapshot()).toEqual(before);
  } finally {
    log.mockRestore();
    for (const id of ids)
      await db.query('DELETE FROM remote_agent_workflow_runs WHERE id = $1', [id]);
  }
});

test('batch attention preserves unexpected descendant read failures', async () => {
  const { listAttentionQueue } = await import('@archon/workflows/attention-queue');
  const run = await workflows.createWorkflowRun({ workflow_name: 'parent', user_message: '' });
  await db.query(
    "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1 WHERE id = $2",
    [
      JSON.stringify({
        wait: {
          owner: 'node',
          nodeId: 'child',
          kind: 'children',
          pauseId: 'child-1',
          waitingSince: '2026-10-01T00:00:00.000Z',
          childRunIds: ['unavailable'],
        },
      }),
      run.id,
    ]
  );
  const failure = new Error('point read unavailable');
  const rows = await workflows.listAttentionQueueRows();
  const query = spyOn(db, 'query').mockRejectedValueOnce(failure);
  try {
    await expect(
      listAttentionQueue({
        store: {
          listAttentionQueueRows: async () => rows,
          getWorkflowRun: workflows.getWorkflowRun,
          getWorkflowRunForAttention: workflows.getWorkflowRunForAttention,
          getProjectIdentity: async () => null,
          getItem: async () => null,
          getItemPriority: async () => null,
          listEventsForRuns: async () => new Map(),
          listAttentionClaims: async () => new Map(),
        },
        branchOf: async () => null,
      })
    ).rejects.toBe(failure);
  } finally {
    query.mockRestore();
    await db.query('DELETE FROM remote_agent_workflow_runs WHERE id = $1', [run.id]);
  }
});

test('a row that does not read or decode fails neither the due scan nor the rest of the queue', async () => {
  const { listAttentionQueue } = await import('@archon/workflows/attention-queue');
  const { attentionQueueSource, operatorAttentionQueue } = await import(
    '../operations/attention-queue'
  );
  const { createWorkflowStore } = await import('../workflows/store-adapter');
  const paused = async (metadata: string): Promise<string> => {
    const run = await workflows.createWorkflowRun({ workflow_name: 'mixed', user_message: '' });
    await db.query(
      "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1 WHERE id = $2",
      [metadata, run.id]
    );
    return run.id;
  };
  const gate = await paused(
    JSON.stringify({
      wait: {
        owner: 'node',
        nodeId: 'review',
        kind: 'attention',
        pauseId: 'review-1',
        waitingSince: '2026-10-01T00:00:00.000Z',
        message: 'Approve?',
      },
    })
  );
  const due = await paused(
    JSON.stringify({
      wait: {
        owner: 'node',
        nodeId: 'later',
        kind: 'time',
        pauseId: 'p',
        waitingSince: '2026-10-01T00:00:00.000Z',
        resumeAt: '2026-10-02T00:00:00.000Z',
      },
    })
  );
  const broken = await paused('{ not json');
  // Due by its metadata, but its row does not decode.
  const undecodable = await paused(
    JSON.stringify({
      wait: {
        owner: 'node',
        nodeId: 'later',
        kind: 'time',
        pauseId: 'q',
        waitingSince: '2026-10-01T00:00:00.000Z',
        resumeAt: '2026-10-02T00:00:00.000Z',
      },
    })
  );
  await db.query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [
    '[]',
    undecodable,
  ]);
  const { getLog } = await import('./workflow-run-shared');
  const log = spyOn(getLog(), 'error').mockImplementation(() => {});
  try {
    const isolation = {
      findLatestByCodebaseAndWorkingPath: async () => null,
      listActive: async () => [],
    };
    const plain = attentionQueueSource(createWorkflowStore(), isolation);
    // The source the attention stream reads never carries the item.
    const served = splitAttentionRead(await listAttentionQueue(plain)).values;
    expect(served.map(item => item.kind)).not.toContain('no_waker');
    expect(served.map(item => heldRunOf(item)?.id)).toContain(gate);
    // Every operator surface adds it; no waker record exists in this home.
    const { values } = splitAttentionRead(
      await listAttentionQueue(
        operatorAttentionQueue(createWorkflowStore(), isolation, 'wakes_none')
      )
    );
    expect(values.map(item => heldRunOf(item)?.id)).toContain(gate);
    // The due scan skips the unreadable row and still finds the due wait. Earlier tests in
    // this file leave due runs of their own in the shared database.
    const noWaker = values.find(item => item.kind === 'no_waker');
    const listed = noWaker?.kind === 'no_waker' ? noWaker.continuations.map(r => r.runId) : [];
    expect(listed).toContain(due);
    expect(listed).not.toContain(broken);
    expect(listed).not.toContain(undecodable);
  } finally {
    log.mockRestore();
    for (const id of [gate, due, broken, undecodable])
      await db.query('DELETE FROM remote_agent_workflow_runs WHERE id = $1', [id]);
  }
});
