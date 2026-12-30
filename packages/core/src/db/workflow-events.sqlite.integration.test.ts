// @archon-test-isolated
/**
 * Workflow event reads and writes against a REAL bun:sqlite database.
 *
 * Runs in its own `bun test` invocation (declared by @archon-test-isolated) — it mock.module's
 * ./connection with a real adapter, conflicting with other db tests' fakes.
 */
import { describe, test, expect, mock } from 'bun:test';
import type { WorkflowEventRow } from './workflow-events';
import { ResumeOutcomeUnknownError, type WorkflowEventType } from '@archon/workflows/store';
import { buildTerminalRecord, getTerminalRecord } from '@archon/workflows/terminal-record';
import {
  DAG_RESUME_EVENT_TYPES,
  foldDagResumeSnapshot,
} from '@archon/workflows/dag-resume-snapshot';
import { readRunUsageReport } from '@archon/workflows/run-usage-read';
import { readLiveUnknownOutcomes } from '@archon/workflows/unknown-outcome';
import { serializeRunUsage } from '@archon/workflows/schemas/run-usage';
import {
  finishNodeExecution,
  newNodeInvocation,
  startNodeExecution,
} from '@archon/workflows/node-execution';
import { serializeNodeStateRecord } from '@archon/workflows/node-record-serialization';

/** Every logger call and terminal report, for tests that prove row text reaches neither. */
const logCalls: unknown[][] = [];
const terminalReports: unknown[] = [];
let telemetryEnabled = false;
const record =
  (level: string) =>
  (...args: unknown[]) => {
    logCalls.push([level, ...args]);
  };
mock.module('@archon/paths', () => ({
  createLogger: () => ({
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
    trace: record('trace'),
    fatal: record('fatal'),
  }),
  // Terminal writers report telemetry; covered by workflow-terminal-telemetry tests, and
  // enabled here only where a test reads what a report carries.
  isTelemetryDisabled: () => !telemetryEnabled,
  captureWorkflowTerminal: (properties: unknown) => {
    terminalReports.push(properties);
  },
}));

/**
 * `value` as text, as the logger would write it and more: an Error's own enumerable properties
 * (the logger serializes them) and its name, message, stack and cause.
 */
function everything(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Error
      ? {
          ...item,
          name: item.name,
          message: item.message,
          stack: item.stack,
          cause: item.cause,
        }
      : item
  );
}

const { SqliteAdapter, sqliteDialect } = await import('./adapters/sqlite');
const db = new SqliteAdapter(':memory:');

mock.module('./connection', () => ({
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));

const {
  persistWorkflowEvent,
  listWorkflowEvents,
  listEventsForRuns,
  persistWorkflowEventIfRunning,
  readWorkflowEventsAfter,
  listRunNodeActivity,
  getDagResumeSnapshot,
  listUsageHistories,
  listProviderEvents,
  listAttentionNotices,
} = await import('./workflow-events');
const { cancelWorkflowRun, completeWorkflowRun, resumeWorkflowRun } = await import('./workflows');
const { findChildRuns, getWorkflowRun, getWorkflowRunsByIds } = await import(
  './workflow-run-reads'
);
const { insertTerminalWorkflowEvent, observeRunTerminalArtifacts } = await import(
  './workflow-terminal-event'
);

// workflow_events.workflow_run_id has an enforced FK (PRAGMA foreign_keys = ON) — seed parents.
await db.query(
  `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
   VALUES ('conv-1', 'web', 'conv-1-platform')`,
  []
);
await db.query(
  `INSERT INTO remote_agent_workflow_runs
     (id, workflow_name, conversation_id, user_message, status, started_at)
   VALUES ('run-1', 'wf', 'conv-1', 'msg', 'running', datetime('now'))`,
  []
);

describe('workflow events — real SQLite', () => {
  test('cancellation cannot interleave between an instance claim check and its insert', async () => {
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, workflow_name, conversation_id, user_message, status, started_at)
       VALUES ('run-claim-race', 'wf', 'conv-1', 'msg', 'running', datetime('now'))`,
      []
    );

    const originalQuery = db.query.bind(db);
    let releaseClaim!: () => void;
    const claimReleased = new Promise<void>(resolve => {
      releaseClaim = resolve;
    });
    let claimReached!: () => void;
    const claimReady = new Promise<void>(resolve => {
      claimReached = resolve;
    });
    let intercepted = false;

    db.query = async <T>(sql: string, params?: unknown[]) => {
      const oldTwoStatementRead =
        sql.includes('SELECT status FROM remote_agent_workflow_runs') &&
        params?.[0] === 'run-claim-race';
      const atomicConditionalInsert =
        sql.includes('INSERT INTO remote_agent_workflow_events') &&
        params?.[1] === 'run-claim-race';

      if (!intercepted && oldTwoStatementRead) {
        intercepted = true;
        const result = await originalQuery<T>(sql, params);
        claimReached();
        await claimReleased;
        return result;
      }
      if (!intercepted && atomicConditionalInsert) {
        intercepted = true;
        claimReached();
        await claimReleased;
      }
      return originalQuery<T>(sql, params);
    };

    try {
      const claim = persistWorkflowEventIfRunning({
        workflow_run_id: 'run-claim-race',
        event_type: 'node_started',
        step_name: 'fan-instance',
      });
      await claimReady;
      await expect(cancelWorkflowRun('run-claim-race')).resolves.toEqual({ cancelled: true });
      releaseClaim();
      await expect(claim).resolves.toEqual({ persisted: false });

      const events = await listWorkflowEvents('run-claim-race');
      expect(events.map(event => event.event_type)).toEqual(['workflow_cancelled']);
    } finally {
      db.query = originalQuery;
      releaseClaim();
    }
  });

  test('preserves insertion chronology for lifecycle events sharing a timestamp', async () => {
    await persistWorkflowEvent({
      workflow_run_id: 'run-1',
      event_type: 'node_started',
      step_name: 'build',
    });
    await persistWorkflowEvent({
      workflow_run_id: 'run-1',
      event_type: 'node_completed',
      step_name: 'build',
    });
    await db.query(
      `UPDATE remote_agent_workflow_events
       SET created_at = '2026-01-01 00:00:01'
       WHERE workflow_run_id = 'run-1' AND step_name = 'build'`,
      []
    );

    const lifecycleTypes = (rows: WorkflowEventRow[]): string[] =>
      rows.filter(row => row.step_name === 'build').map(row => row.event_type);

    const stored = await listWorkflowEvents('run-1');
    expect(lifecycleTypes(stored)).toEqual(['node_started', 'node_completed']);
  });

  test('batched resume events follow durable order across timestamp reversals and legacy rows', async () => {
    const runId = 'run-resume-event-order';
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, workflow_name, conversation_id, user_message, status)
       VALUES ($1, 'wf', 'conv-1', 'msg', 'failed')`,
      [runId]
    );
    const rows = [
      ['legacy-b', 'node_started', '2030-01-01 00:00:00'],
      ['legacy-a', 'source_released', '2030-01-01 00:00:00'],
      ['legacy-old', 'node_started', '2029-01-01 00:00:00'],
      ['release', 'source_released', '2026-01-02 00:00:00'],
      ['started', 'node_started', '2026-01-01 00:00:00'],
    ];
    for (const [id, type, timestamp] of rows) {
      await db.query(
        `INSERT INTO remote_agent_workflow_events
           (id, workflow_run_id, event_type, created_at)
         VALUES ($1, $2, $3, $4)`,
        [id, runId, type, timestamp]
      );
    }
    await db.query(
      `UPDATE remote_agent_workflow_events SET event_order = NULL
       WHERE workflow_run_id = $1 AND id IN ('legacy-a', 'legacy-b', 'legacy-old')`,
      [runId]
    );

    const events = (await listEventsForRuns([runId], ['source_released', 'node_started'])).get(
      runId
    );
    expect(events?.map(event => event.id)).toEqual([
      'legacy-old',
      'legacy-a',
      'legacy-b',
      'release',
      'started',
    ]);
    expect(events?.at(-1)?.event_type).toBe('node_started');
  });

  test('malformed data degrades to {} instead of throwing the whole batch (I2)', async () => {
    await db.query(
      `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, data, created_at)
       VALUES ('bad-evt', 'run-1', 'workflow_started', '{not json', datetime('now'))`,
      []
    );

    const rows = await readWorkflowEventsAfter('0', 100);
    const bad = rows.find(r => r.id === 'bad-evt');
    expect(bad).toBeDefined();
    expect(bad?.data).toEqual({});
  });

  test('every event read returns created_at in ISO 8601 UTC', async () => {
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, workflow_name, conversation_id, user_message, status, started_at)
       VALUES ('run-iso', 'wf', 'conv-1', 'msg', 'running', datetime('now'))`,
      []
    );
    await persistWorkflowEvent({
      workflow_run_id: 'run-iso',
      event_type: 'node_started',
      step_name: 'build',
    });
    // The column holds datetime('now') text: UTC with no zone marker.
    await db.query(
      `UPDATE remote_agent_workflow_events SET created_at = '2026-03-08 01:30:00'
        WHERE workflow_run_id = 'run-iso'`,
      []
    );
    const iso = '2026-03-08T01:30:00.000Z';

    expect((await listWorkflowEvents('run-iso')).map(e => e.created_at)).toEqual([iso]);
    for (const strict of [true, false]) {
      const batch = await listEventsForRuns(['run-iso'], ['node_started'], { strict });
      expect(batch.get('run-iso')?.map(e => e.created_at)).toEqual([iso]);
    }
    const feed = await readWorkflowEventsAfter('0', 10_000);
    expect(feed.filter(e => e.workflow_run_id === 'run-iso').map(e => e.created_at)).toEqual([iso]);
  });
});

test.each(['events', 'active nodes', 'snapshot', 'terminal record'] as const)(
  '%s follows durable lifecycle order when timestamps disagree',
  async reader => {
    const runId = `order-${reader}`;
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, workflow_name, conversation_id, user_message, status)
       VALUES ($1, 'wf', 'conv-1', 'msg', 'running')`,
      [runId]
    );
    for (const [suffix, type, timestamp] of [
      ['legacy-b', 'node_started', '2030-01-01 00:00:00'],
      ['legacy-a', 'node_completed', '2030-01-01 00:00:00'],
      ['legacy-old', 'node_started', '2029-01-01 00:00:00'],
      ['started', 'node_started', '2026-01-02 00:00:00'],
      ['completed', 'node_completed', '2026-01-01 00:00:00'],
    ]) {
      await db.query(
        `INSERT INTO remote_agent_workflow_events
           (id, workflow_run_id, event_type, step_name, data, created_at)
         VALUES ($1, $2, $3, 'build', $4, $5)`,
        [`${runId}-${suffix}`, runId, type, JSON.stringify({ node_output: suffix }), timestamp]
      );
    }
    await db.query(
      `UPDATE remote_agent_workflow_events SET event_order = NULL
       WHERE workflow_run_id = $1 AND created_at >= '2029-01-01'`,
      [runId]
    );
    switch (reader) {
      case 'events':
        expect((await listWorkflowEvents(runId)).map(row => row.id)).toEqual(
          ['legacy-old', 'legacy-a', 'legacy-b', 'started', 'completed'].map(
            suffix => `${runId}-${suffix}`
          )
        );
        break;
      case 'active nodes':
        expect((await listRunNodeActivity([runId])).get(runId)?.active).toEqual([]);
        break;
      case 'snapshot':
        expect((await getDagResumeSnapshot(runId)).completedNodeOutputs.get('build')).toEqual({
          output: 'completed',
        });
        break;
      case 'terminal record': {
        await db.query("UPDATE remote_agent_workflow_runs SET status = 'cancelled' WHERE id = $1", [
          runId,
        ]);
        await insertTerminalWorkflowEvent(
          db.query.bind(db),
          { workflow_run_id: runId, event_type: 'workflow_cancelled' },
          await observeRunTerminalArtifacts(runId)
        );
        const terminal = await db.query<WorkflowEventRow>(
          "SELECT * FROM remote_agent_workflow_events WHERE workflow_run_id = $1 AND event_type = 'workflow_cancelled'",
          [runId]
        );
        expect(getTerminalRecord('cancelled', terminal.rows)?.nodes).toEqual([
          { node_id: 'build', state: 'completed' },
        ]);
      }
    }
  }
);

test('completion records every node event committed before it without reading provider rows', async () => {
  const runId = 'terminal-full-history';
  await db.query(
    `INSERT INTO remote_agent_workflow_runs
       (id, workflow_name, conversation_id, user_message, status)
     VALUES ($1, 'wf', 'conv-1', 'msg', 'running')`,
    [runId]
  );
  const payload = 'x'.repeat(4096);
  const events: [WorkflowEventType, string, Record<string, unknown>][] = [
    ['node_started', 'build', {}],
    ['provider_event', 'build', { text: payload }],
    ['provider_event', 'build', { tool_name: 'bash', tool_input: { command: payload } }],
    ['node_completed', 'build', { node_output: 'built' }],
    ['workflow_notice', 'build', { message: 'notice' }],
    ['node_started', 'check', {}],
    ['provider_event', 'check', { text: payload }],
    ['node_deferred_usage', 'check', { cost_usd: 0.01 }],
    ['node_failed', 'check', { error: 'broke' }],
    ['node_started', 'later', {}],
    ['node_failed', 'later', { error: 'also broke' }],
  ];
  const persist = ([event_type, step_name, data]: (typeof events)[number]): Promise<void> =>
    persistWorkflowEvent({ workflow_run_id: runId, event_type, step_name, data });
  for (const event of events) await persist(event);

  // The last node event commits just before the terminal transaction begins: the record
  // must reflect it, and inside the transaction no provider row may be read.
  const withTransaction = db.withTransaction.bind(db);
  const readInside: { sql: string; rows: readonly unknown[] }[] = [];
  db.withTransaction = async (fn, options) => {
    db.withTransaction = withTransaction;
    await persist(['node_completed', 'boundary', { node_output: 'last' }]);
    return withTransaction(
      query =>
        fn(async <U>(sql: string, params?: unknown[]) => {
          const result = await query<U>(sql, params);
          readInside.push({ sql, rows: result.rows });
          return result;
        }),
      options
    );
  };
  try {
    await completeWorkflowRun(runId, { duration_ms: 1 });
  } finally {
    db.withTransaction = withTransaction;
  }

  const history = await listWorkflowEvents(runId);
  const stored = getTerminalRecord('completed', history);
  const run = await getWorkflowRun(runId);
  if (!stored || !run) throw new Error('missing terminal record');
  expect(stored.nodes).toContainEqual({ node_id: 'boundary', state: 'completed' });
  expect(stored.first_failed_node).toBe('check');
  expect(stored).toEqual(
    buildTerminalRecord({
      run,
      events: history.filter(row => row.event_type !== 'workflow_completed'),
      artifacts: stored.artifacts,
    })
  );

  const eventReads = readInside.filter(read =>
    /SELECT [^;]* FROM remote_agent_workflow_events/.test(read.sql)
  );
  expect(eventReads.length).toBeGreaterThan(0);
  // runEventsSql's use of idx_workflow_events_run_type is proven in sqlite-migrations.test.
  for (const read of eventReads)
    expect(read.rows).not.toContainEqual(expect.objectContaining({ event_type: 'provider_event' }));
});

test.each(['provider events', 'attention notices'] as const)(
  '%s places legacy rows first and sequenced rows in durable order',
  async reader => {
    const runId = `order-${reader}`;
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, workflow_name, conversation_id, user_message, status)
       VALUES ($1, 'wf', 'conv-1', 'msg', 'running')`,
      [runId]
    );
    for (const [suffix, timestamp] of [
      ['legacy-b', '2030-01-01 00:00:00'],
      ['legacy-a', '2030-01-01 00:00:00'],
      ['legacy-old', '2029-01-01 00:00:00'],
      ['first', '2026-01-02 00:00:00'],
      ['last', '2026-01-01 00:00:00'],
    ]) {
      await db.query(
        `INSERT INTO remote_agent_workflow_events
           (id, workflow_run_id, event_type, step_name, data, created_at)
         VALUES ($1, $2, $3, 'build', $4, $5)`,
        [
          `${runId}-${suffix}`,
          runId,
          reader === 'provider events' ? 'tool_called' : 'attention_notice_sent',
          JSON.stringify(
            reader === 'provider events'
              ? { tool_name: 'Bash', tool_input: {}, tool_call_id: suffix }
              : { destination: 'test', key: suffix }
          ),
          timestamp,
        ]
      );
    }
    await db.query(
      `UPDATE remote_agent_workflow_events SET event_order = NULL
       WHERE workflow_run_id = $1 AND created_at >= '2029-01-01'`,
      [runId]
    );
    const values =
      reader === 'provider events'
        ? (await listProviderEvents(runId)).map(row =>
            row.event.type === 'tool_call' ? row.event.toolCallId : undefined
          )
        : (await listAttentionNotices([runId])).map(row => row.data.key);
    expect(values).toEqual(['legacy-old', 'legacy-a', 'legacy-b', 'first', 'last']);
  }
);

test.each(['node_failed', 'node_suspended'] as const)(
  'strict batch history rejects malformed %s data while polling remains tolerant',
  async eventType => {
    const runId = `malformed-${eventType}`;
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, workflow_name, conversation_id, user_message, status)
       VALUES ($1, 'wf', 'conv-1', 'msg', 'paused')`,
      [runId]
    );
    await persistWorkflowEvent({
      workflow_run_id: runId,
      event_type: 'node_completed',
      step_name: 'valid',
      data: { type: 'agent', tokens: { input: 10, output: 100 }, duration_ms: 1000 },
    });
    expect(
      (await listEventsForRuns([runId], ['node_completed'], { strict: true })).get(runId)
    ).toHaveLength(1);
    await db.query(
      `INSERT INTO remote_agent_workflow_events
         (id, workflow_run_id, event_type, step_name, data)
       VALUES ($1, $2, $3, 'broken', '{not json')`,
      [runId, runId, eventType]
    );
    const types = ['node_completed', 'node_failed', 'node_suspended'] as const;
    await expect(listEventsForRuns([runId], types, { strict: true })).rejects.toThrow(
      `Event ${runId} of run ${runId} holds data that is not JSON`
    );
    await expect(listWorkflowEvents(runId)).rejects.toThrow();
    expect((await listEventsForRuns([runId], types)).get(runId)?.at(-1)?.data).toEqual({});
    expect((await readWorkflowEventsAfter('0', 1000)).find(row => row.id === runId)?.data).toEqual(
      {}
    );
  }
);

// An unreadable usage row through the reads each usage reader makes against the store: resume
// (getDagResumeSnapshot), compose fan-out recovery (listUsageHistories with the resume types,
// folded by the snapshot) and the usage report (`archon workflow runs`), then the automatic
// redrive claim and the terminal completion with its telemetry. A node row is a `node_failed`:
// SQLite cannot hold a `node_completed` row that is not JSON, because the metrics index
// evaluates json_extract on its data at insert. Row text reaches no log, error or report.
test.each([
  ['node_failed', 'not JSON', '{"output":"PRIVATE_OUTPUT'],
  ['node_failed', 'an invalid record', 'invalid'],
  ['node_deferred_usage', 'not JSON', '{"output":"PRIVATE_OUTPUT'],
])(
  'every usage reader gives the same partial total past a %s row that is %s',
  async (eventType, kind, text) => {
    const runId = `unreadable-${eventType}-${kind.replaceAll(' ', '-')}`;
    const build = serializeNodeStateRecord(
      finishNodeExecution(
        startNodeExecution({
          runId,
          path: 'build',
          node: { id: 'build', kind: 'agent', source: { kind: 'inline', prompt: 'p' } },
          invocation: newNodeInvocation(),
          provider: 'claude',
        }),
        { status: 'completed' },
        { costUsd: 0.25, tokens: { input: 4, output: 2 } }
      )
    );
    // A value outside its enum: the validation error quotes it.
    const data =
      text === 'invalid'
        ? JSON.stringify({ ...build.data, error: 'x', accounting: 'PRIVATE_OUTPUT' })
        : text;
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, workflow_name, conversation_id, user_message, status)
       VALUES ($1, 'wf', 'conv-1', 'msg', 'failed')`,
      [runId]
    );
    for (const [id, type, step, rowData] of [
      ['build', 'node_completed', 'build', JSON.stringify(build.data)],
      ['review', eventType, 'review', data],
    ]) {
      await db.query(
        `INSERT INTO remote_agent_workflow_events
           (id, workflow_run_id, event_type, step_name, data, created_at)
         VALUES ($1, $2, $3, $4, $5, datetime('now'))`,
        [`${runId}-${id}`, runId, type, step, rowData]
      );
    }
    logCalls.length = 0;
    terminalReports.length = 0;

    const resume = await getDagResumeSnapshot(runId);
    expect(resume).toMatchObject({ costUsd: 0.25, costPartial: true });
    // Recovery state: a node row that cannot be read leaves its node an unknown outcome, never
    // a cached success; a deferred-usage row is accounting only.
    expect(resume.completedNodeOutputs.has('review')).toBe(false);
    expect(resume.failedNodes.get('review')?.failureKind).toBe(
      eventType === 'node_deferred_usage' ? undefined : 'outcome_unknown'
    );

    const compose = await foldDagResumeSnapshot(
      (await listUsageHistories([runId], DAG_RESUME_EVENT_TYPES)).get(runId) ?? [],
      runId
    );
    expect(compose).toMatchObject({ costUsd: 0.25, costPartial: true });

    // Terminal telemetry stores the snapshot's total on the run.
    await db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
      JSON.stringify(serializeRunUsage(resume)),
      runId,
    ]);
    const [run] = await getWorkflowRunsByIds([runId]);
    const report = await readRunUsageReport(
      { listUsageHistories, getWorkflowRunsByIds, findChildRuns },
      run
    );
    expect(report.totals.usd).toBe(0.25);
    expect(report.coverage.usd.state).toBe('partial');
    expect(report.coverage.usd.gaps).toContainEqual({
      path: 'review',
      reason: 'record_unreadable',
    });
    expect(JSON.stringify(report)).not.toContain('PRIVATE_OUTPUT');

    // A deferred-usage row is accounting only, so the run is claimed by itself. A node row that
    // cannot be read leaves the node's outcome unknown: the automatic claim is refused, and an
    // operator's resume by hand takes it.
    const thrown: unknown[] = [];
    if (eventType === 'node_deferred_usage') {
      expect((await resumeWorkflowRun(runId, { kind: 'redrive' })).status).toBe('running');
    } else {
      const refused = await resumeWorkflowRun(runId, { kind: 'redrive' }).then(
        () => undefined,
        (error: unknown) => error
      );
      thrown.push(refused);
      expect(refused).toBeInstanceOf(ResumeOutcomeUnknownError);
      expect((refused as Error).message).toContain(
        "the outcome of node 'review' is unknown because its stored record could not be read"
      );
      // The pass, the source release and attention read the rule through the store as well.
      expect(await readLiveUnknownOutcomes({ listUsageHistories }, run)).toEqual([
        { path: 'review', recordUnreadable: true },
      ]);
      expect((await resumeWorkflowRun(runId)).status).toBe('running');
    }
    telemetryEnabled = true;
    try {
      await completeWorkflowRun(runId, { duration_ms: 1 });
    } finally {
      telemetryEnabled = false;
    }
    expect((await getWorkflowRun(runId))?.status).toBe('completed');
    expect(terminalReports).toHaveLength(1);
    const terminal = await db.query<WorkflowEventRow>(
      "SELECT * FROM remote_agent_workflow_events WHERE workflow_run_id = $1 AND event_type = 'workflow_completed'",
      [runId]
    );
    const nodes = getTerminalRecord('completed', terminal.rows)?.nodes;
    expect(nodes).toContainEqual({ node_id: 'build', state: 'completed' });
    // The terminal record says what the claim said: the node's outcome is unknown.
    if (eventType !== 'node_deferred_usage') {
      expect(nodes).toContainEqual(
        expect.objectContaining({
          node_id: 'review',
          state: 'failed',
          failure_kind: 'outcome_unknown',
        })
      );
      expect(terminalReports).toEqual([expect.objectContaining({ errorClass: 'outcome_unknown' })]);
    }

    expect(logCalls).toContainEqual([
      'warn',
      {
        errorName: expect.any(String),
        runId,
        stepName: 'review',
        dataLength: data.length,
      },
      'workflow.event_data_unreadable',
    ]);
    expect(everything([logCalls, terminalReports, thrown])).not.toContain('PRIVATE_OUTPUT');
  }
);
