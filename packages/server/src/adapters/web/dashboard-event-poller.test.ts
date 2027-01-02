import { describe, test, expect, mock, beforeEach, spyOn } from 'bun:test';
import { TERMINAL_RUN_EVENT_TYPE } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import type { WorkflowEmitterEvent } from '@archon/workflows/event-emitter';
import {
  WORKFLOW_EVENT_TYPES,
  type WorkflowEventCursor,
  type WorkflowEventPage,
} from '@archon/workflows/store';

const mockLog = {
  error: mock((_obj: object, _msg: string) => undefined),
  warn: mock((_obj: object, _msg: string) => undefined),
  info: mock((_obj: object, _msg: string) => undefined),
  debug: mock((_obj: object, _msg: string) => undefined),
};
const realPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({ ...realPaths, createLogger: () => mockLog }));

const { DashboardEventPoller, wakeOnLocalEvents } = await import('./dashboard-event-poller');
const { DASHBOARD_SOURCE_EVENT_TYPES, mapWorkflowEvent, mapWorkflowEventRow } = await import(
  './workflow-bridge'
);
import type { DashboardEventFeed, DashboardTransport } from './dashboard-event-poller';
import { DASHBOARD_STREAM, SSETransport } from './transport';

function row(over: Partial<WorkflowEventRow>): WorkflowEventRow {
  return {
    id: 'e1',
    workflow_run_id: 'r1',
    event_type: 'node_completed',
    step_index: null,
    step_name: 'build',
    data: {},
    created_at: new Date().toISOString(),
    ...over,
  };
}

interface FakeTransport extends DashboardTransport {
  emitted: Array<{ conv: string; event: string }>;
}
function makeTransport(): FakeTransport {
  const transport: FakeTransport = {
    emitted: [],
    emitWorkflowEvent: (conv, event) => transport.emitted.push({ conv, event }),
  };
  return transport;
}

const cursorAt = (order: number): WorkflowEventCursor =>
  `test:${String(order)}` as WorkflowEventCursor;
const orderOf = (cursor: WorkflowEventCursor): number => Number(cursor.slice('test:'.length));

/**
 * An in-memory commit-ordered feed with the SQL store's paging contract: a page
 * scans `limit` rows, filters by type afterwards, and `next` covers every scanned row.
 */
function makeFeed(): DashboardEventFeed & {
  rows: WorkflowEventRow[];
  write(...rows: WorkflowEventRow[]): void;
  reads: number;
  requestedTypes: unknown[];
} {
  const feed = {
    rows: [] as WorkflowEventRow[],
    reads: 0,
    requestedTypes: [] as unknown[],
    write(...rows: WorkflowEventRow[]): void {
      feed.rows.push(...rows);
    },
    getWorkflowEventHead: async (): Promise<WorkflowEventCursor> => cursorAt(feed.rows.length),
    readWorkflowEventsAfter: async (
      after: WorkflowEventCursor,
      { limit, eventTypes }: Parameters<DashboardEventFeed['readWorkflowEventsAfter']>[1]
    ): Promise<WorkflowEventPage> => {
      feed.reads += 1;
      feed.requestedTypes.push(eventTypes);
      const from = orderOf(after);
      const scanned = feed.rows.slice(from, from + limit).map((event, i) => ({
        cursor: cursorAt(from + i + 1),
        event,
      }));
      return {
        events: scanned.filter(
          ({ event }) => eventTypes === undefined || eventTypes.some(t => t === event.event_type)
        ),
        next: scanned.at(-1)?.cursor ?? after,
      };
    },
  };
  return feed;
}

const emittedIds = (t: FakeTransport): string[] =>
  t.emitted.map(({ event }) => (JSON.parse(event) as { runId: string }).runId);

describe('mapWorkflowEventRow', () => {
  test('retains replay frame bytes for workflow and node events', () => {
    const clock = spyOn(Date, 'now').mockReturnValue(1000);
    const cases: [Partial<WorkflowEventRow>, string][] = [
      [
        { event_type: 'workflow_failed', data: { workflowName: 'build', error: 'oops' } },
        '{"type":"workflow_status","runId":"r1","workflowName":"build","status":"failed","error":"oops","timestamp":1000}',
      ],
      [
        {
          event_type: 'node_skipped',
          data: { reason: 'trigger_rule', cause: { kind: 'upstream_failed', origin: 'check' } },
        },
        '{"type":"dag_node","runId":"r1","nodeId":"build","name":"build","status":"skipped","reason":"trigger_rule","cause":{"kind":"upstream_failed","origin":"check"},"timestamp":1000}',
      ],
    ];
    try {
      for (const [input, expected] of cases) expect(mapWorkflowEventRow(row(input))).toBe(expected);
    } finally {
      clock.mockRestore();
    }
  });

  test.each(Object.entries(TERMINAL_RUN_EVENT_TYPE))(
    'polls and projects the terminal status %s',
    (status, eventType) => {
      expect(WORKFLOW_EVENT_TYPES).toContain(eventType);
      expect(DASHBOARD_SOURCE_EVENT_TYPES).toContain(eventType);
      const mapped = mapWorkflowEventRow(row({ event_type: eventType }));
      expect(JSON.parse(mapped ?? '{}')).toMatchObject({ type: 'workflow_status', status });
    }
  );

  test.each([...WORKFLOW_EVENT_TYPES])(
    'source membership matches row mapping for %s',
    eventType => {
      expect(DASHBOARD_SOURCE_EVENT_TYPES.includes(eventType)).toBe(
        mapWorkflowEventRow(row({ event_type: eventType, data: { iteration: 1 } })) !== null
      );
    }
  );

  test('a scheduled retry triggers a node refetch', () => {
    expect(DASHBOARD_SOURCE_EVENT_TYPES).toContain('node_retry_scheduled');
    const mapped = mapWorkflowEventRow(row({ event_type: 'node_retry_scheduled' }));
    expect(JSON.parse(mapped ?? '{}')).toMatchObject({ type: 'dag_node', nodeId: 'build' });
  });

  test('workflow_started → workflow_status running', () => {
    const out = mapWorkflowEventRow(
      row({ event_type: 'workflow_started', data: { workflow_name: 'wf' } })
    );
    expect(out).not.toBeNull();
    expect(JSON.parse(out as string)).toMatchObject({
      type: 'workflow_status',
      runId: 'r1',
      status: 'running',
      workflowName: 'wf',
    });
  });

  test('workflow_failed carries the error field', () => {
    const e = JSON.parse(
      mapWorkflowEventRow(
        row({ event_type: 'workflow_failed', data: { error: 'kaboom' } })
      ) as string
    );
    expect(e).toMatchObject({ type: 'workflow_status', status: 'failed', error: 'kaboom' });
  });

  test('node_completed → dag_node completed (keyed by step_name)', () => {
    const e = JSON.parse(
      mapWorkflowEventRow(row({ event_type: 'node_completed', step_name: 'build' })) as string
    );
    expect(e).toMatchObject({
      type: 'dag_node',
      runId: 'r1',
      nodeId: 'build',
      status: 'completed',
    });
  });

  test('node_failed carries the error field', () => {
    const e = JSON.parse(
      mapWorkflowEventRow(
        row({ event_type: 'node_failed', step_name: 'build', data: { error: 'boom' } })
      ) as string
    );
    expect(e).toMatchObject({ type: 'dag_node', status: 'failed', error: 'boom' });
  });

  test('node_skipped carries its persisted reason and validated cause', () => {
    const e = JSON.parse(
      mapWorkflowEventRow(
        row({
          event_type: 'node_skipped',
          step_name: 'publish',
          data: {
            reason: 'trigger_rule',
            cause: { kind: 'upstream_failed', origin: 'validate' },
          },
        })
      ) as string
    );
    expect(e).toMatchObject({
      type: 'dag_node',
      status: 'skipped',
      reason: 'trigger_rule',
      cause: { kind: 'upstream_failed', origin: 'validate' },
    });
  });

  test('node_skipped carries a timeout reason and cause', () => {
    const e = JSON.parse(
      mapWorkflowEventRow(
        row({
          event_type: 'node_skipped',
          step_name: 'ci-note',
          data: { reason: 'timeout', cause: { kind: 'timeout' } },
        })
      ) as string
    );
    expect(e).toMatchObject({
      type: 'dag_node',
      status: 'skipped',
      reason: 'timeout',
      cause: { kind: 'timeout' },
    });
  });

  test('omits a cause for legacy, malformed, and prior-success skip rows', () => {
    const rows = [
      row({ event_type: 'node_skipped', data: { reason: 'trigger_rule' } }),
      row({
        event_type: 'node_skipped',
        data: { reason: 'trigger_rule', cause: { kind: 'upstream_failed' } },
      }),
      row({ event_type: 'node_skipped_prior_success' }),
    ];

    for (const persisted of rows) {
      expect(JSON.parse(mapWorkflowEventRow(persisted) as string)).not.toHaveProperty('cause');
    }
  });

  test('obsolete step transitions are not interpreted or polled', () => {
    for (const eventType of ['step_started', 'step_completed', 'step_failed']) {
      expect(mapWorkflowEventRow(row({ event_type: eventType, step_name: 'plan' }))).toBeNull();
      expect(DASHBOARD_SOURCE_EVENT_TYPES).not.toContain(eventType);
    }
  });

  test.each([
    {
      live: { type: 'loop_iteration_started', iteration: 2, maxIterations: 5 },
      data: { iteration: 2, maxIterations: 5, nodeId: 'impl' },
      expected: { status: 'running', iteration: 2, total: 5 },
    },
    {
      live: {
        type: 'loop_iteration_completed',
        iteration: 2,
        duration: 40,
        completionDetected: false,
      },
      data: {
        iteration: 2,
        duration_ms: 40,
        completionDetected: false,
        nodeId: 'impl',
        session_id: 's1',
      },
      expected: { status: 'completed', iteration: 2, duration: 40 },
    },
    {
      live: { type: 'loop_iteration_failed', iteration: 2, error: 'boom' },
      data: { iteration: 2, error: 'boom', duration_ms: 40, nodeId: 'impl' },
      expected: { status: 'failed', iteration: 2, error: 'boom' },
    },
  ] as const)('$live.type is the same message on both streams', ({ live, data, expected }) => {
    const clock = spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const stored = mapWorkflowEventRow(row({ event_type: live.type, step_name: 'impl', data }));
      expect(JSON.parse(stored ?? '{}')).toMatchObject({
        type: 'workflow_step',
        runId: 'r1',
        nodeId: 'impl',
        ...expected,
      });
      expect(stored).toBe(mapWorkflowEvent({ ...live, runId: 'r1', nodeId: 'impl' }));
    } finally {
      clock.mockRestore();
    }
  });

  test('the time of an iteration an older version recorded still shows', () => {
    const data = { iteration: 2, duration: 40, completionDetected: true, nodeId: 'impl' };
    const mapped = mapWorkflowEventRow(
      row({ event_type: 'loop_iteration_completed', step_name: 'impl', data })
    );
    expect(JSON.parse(mapped ?? '{}')).toMatchObject({ status: 'completed', duration: 40 });
  });

  test('an iteration of a nested loop names its node as that dag_node does', () => {
    const nested = { step_name: 'outer.inner', data: { iteration: 1, nodeId: 'inner' } };
    for (const event_type of ['node_started', 'loop_iteration_started']) {
      const mapped = mapWorkflowEventRow(row({ ...nested, event_type }));
      expect(JSON.parse(mapped ?? '{}')).toMatchObject({ nodeId: 'outer.inner' });
    }
  });

  test.each([
    ['node_suspended', { suspend_point: 'child_workflow' }],
    ['node_suspended', { suspend_point: 'fan_out' }],
    ['writeback_requested', { total_count: 1 }],
  ])('%s %o pauses its run → workflow_status paused', (eventType, data) => {
    const e = JSON.parse(
      mapWorkflowEventRow(row({ workflow_run_id: 'parent', event_type: eventType, data })) as string
    );
    expect(e).toMatchObject({ type: 'workflow_status', runId: 'parent', status: 'paused' });
  });

  test('node_skipped_prior_success → dag_node completed (hit on every resume)', () => {
    const e = JSON.parse(
      mapWorkflowEventRow(
        row({ event_type: 'node_skipped_prior_success', step_name: 'plan' })
      ) as string
    );
    expect(e).toMatchObject({ type: 'dag_node', status: 'completed', nodeId: 'plan' });
    expect(e).not.toHaveProperty('reason');
    expect(e).not.toHaveProperty('cause');
  });

  test('high-frequency / internal events are skipped (null)', () => {
    expect(mapWorkflowEventRow(row({ event_type: 'provider_event' }))).toBeNull();
    expect(mapWorkflowEventRow(row({ event_type: 'tool_completed' }))).toBeNull();
    expect(mapWorkflowEventRow(row({ event_type: 'node_session_resumed' }))).toBeNull();
    expect(mapWorkflowEventRow(row({ event_type: 'workflow_artifact' }))).toBeNull();
  });
});

describe('DashboardEventPoller', () => {
  beforeEach(() => {
    mockLog.error.mockClear();
    mockLog.warn.mockClear();
  });

  test.each(['node_started', 'node_completed', 'node_failed', 'node_skipped'])(
    'a malformed %s row does not block later runs or replay on the next drain',
    async eventType => {
      const feed = makeFeed();
      const t = makeTransport();
      const poller = new DashboardEventPoller(feed);
      await poller.start(t, 1e9);
      const malformed = row({
        id: 'bad-event',
        workflow_run_id: 'bad-run',
        event_type: eventType,
        data: { node: { id: 'build', kind: 'exec', runtime: 'sh' } },
      });
      try {
        expect(() => mapWorkflowEventRow(malformed)).toThrow('metadata is incomplete');
        feed.write(
          malformed,
          row({ workflow_run_id: 'healthy-run', event_type: 'workflow_completed' })
        );
        await poller.drainNow();
        expect(emittedIds(t)).toEqual(['healthy-run']);

        feed.write(row({ workflow_run_id: 'next-run', event_type: 'workflow_started' }));
        await poller.drainNow();
        expect(emittedIds(t)).toEqual(['healthy-run', 'next-run']);
        expect(mockLog.warn).toHaveBeenCalledTimes(1);
        expect(mockLog.warn.mock.calls[0]).toEqual([
          {
            err: expect.any(Error),
            eventId: 'bad-event',
            runId: 'bad-run',
            eventType,
          },
          'dashboard_poller.row_mapping_failed',
        ]);
        expect(mockLog.error).not.toHaveBeenCalled();
      } finally {
        poller.stop();
      }
    }
  );

  test('emits events written after start once, in commit order, and never replays history', async () => {
    const feed = makeFeed();
    feed.write(row({ workflow_run_id: 'before-start', event_type: 'workflow_started' }));
    const t = makeTransport();
    const poller = new DashboardEventPoller(feed);
    await poller.start(t, 1e9);

    feed.write(
      row({ workflow_run_id: 'r1', event_type: 'workflow_started' }),
      row({ workflow_run_id: 'r1', event_type: 'provider_event' }),
      row({ workflow_run_id: 'r2', event_type: 'node_started' })
    );
    await poller.drainNow();
    feed.write(row({ workflow_run_id: 'r3', event_type: 'workflow_completed' }));
    await poller.drainNow();
    await poller.drainNow();
    poller.stop();

    expect(t.emitted.every(({ conv }) => conv === '__dashboard__')).toBe(true);
    expect(emittedIds(t)).toEqual(['r1', 'r2', 'r3']);
    expect(feed.requestedTypes.length).toBeGreaterThan(0);
    expect(feed.requestedTypes.every(types => types === DASHBOARD_SOURCE_EVENT_TYPES)).toBe(true);
  });

  test('a loop of three iterations ends its node once, after the last iteration', async () => {
    const feed = makeFeed();
    const t = makeTransport();
    const poller = new DashboardEventPoller(feed);
    await poller.start(t, 1e9);
    const impl = (event_type: string, data: Record<string, unknown> = {}): WorkflowEventRow =>
      row({ step_name: 'impl', event_type, data });

    feed.write(
      impl('node_started'),
      ...[1, 2, 3].flatMap(iteration => [
        impl('loop_iteration_started', { iteration, maxIterations: 3 }),
        impl('loop_iteration_completed', { iteration, duration: 5 }),
      ]),
      impl('node_completed')
    );
    await poller.drainNow();
    poller.stop();

    const frames = t.emitted.map(({ event }) => {
      const { type, nodeId, status, iteration } = JSON.parse(event) as Record<string, unknown>;
      return [type, nodeId, status, iteration];
    });
    expect(frames).toEqual([
      ['dag_node', 'impl', 'running', undefined],
      ['workflow_step', 'impl', 'running', 1],
      ['workflow_step', 'impl', 'completed', 1],
      ['workflow_step', 'impl', 'running', 2],
      ['workflow_step', 'impl', 'completed', 2],
      ['workflow_step', 'impl', 'running', 3],
      ['workflow_step', 'impl', 'completed', 3],
      ['dag_node', 'impl', 'completed', undefined],
    ]);
  });

  test('a page of only filtered-out rows does not end the drain', async () => {
    const feed = makeFeed();
    const t = makeTransport();
    const poller = new DashboardEventPoller(feed);
    await poller.start(t, 1e9);

    feed.write(
      ...Array.from({ length: 500 }, () => row({ event_type: 'provider_event' })),
      row({ workflow_run_id: 'after-filtered-page', event_type: 'workflow_completed' })
    );
    await poller.drainNow();
    poller.stop();

    expect(emittedIds(t)).toEqual(['after-filtered-page']);
  });

  test('a row recorded while no dashboard is connected reaches the client that reconnects', async () => {
    const feed = makeFeed();
    const transport = new SSETransport();
    const poller = new DashboardEventPoller(feed);
    await poller.start(transport, 1e9);
    const received: string[] = [];
    try {
      feed.write(
        row({
          workflow_run_id: 'while-away',
          event_type: 'loop_iteration_started',
          data: { iteration: 1 },
        })
      );
      await poller.drainNow();
      transport.registerStream(DASHBOARD_STREAM, {
        closed: false,
        close: async () => {},
        writeSSE: async ({ data }) => {
          received.push((JSON.parse(data) as { runId: string }).runId);
        },
      });
      await Bun.sleep(0);
    } finally {
      poller.stop();
      transport.stop();
    }

    expect(received).toEqual(['while-away']);
  });

  test('a failed head read at start does not fail startup or replay history', async () => {
    const feed = makeFeed();
    feed.write(row({ workflow_run_id: 'before-start', event_type: 'workflow_started' }));
    const head = feed.getWorkflowEventHead;
    feed.getWorkflowEventHead = () => Promise.reject(new Error('store down'));
    const t = makeTransport();
    const poller = new DashboardEventPoller(feed);
    await poller.start(t, 1e9);
    expect(mockLog.warn).toHaveBeenCalledTimes(1);

    feed.getWorkflowEventHead = head;
    await poller.drainNow();
    feed.write(row({ workflow_run_id: 'live', event_type: 'workflow_started' }));
    await poller.drainNow();
    poller.stop();

    expect(emittedIds(t)).toEqual(['live']);
  });

  test('coalesces a burst of drainNow calls into one trailing drain', async () => {
    const feed = makeFeed();
    const t = makeTransport();
    const poller = new DashboardEventPoller(feed);
    await poller.start(t, 1e9);

    const read = feed.readWorkflowEventsAfter;
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    let blocked = false;
    feed.readWorkflowEventsAfter = async (...args) => {
      if (!blocked) {
        blocked = true;
        await released;
      }
      return read(...args);
    };

    const burst = [poller.drainNow(), poller.drainNow(), poller.drainNow()];
    release();
    await Promise.all(burst);
    poller.stop();

    // An empty feed takes one read per pass: the initial pass + ONE trailing pass.
    expect(feed.reads).toBe(2);
  });
});

describe('wakeOnLocalEvents', () => {
  test('wakes one drain per lifecycle event on the next tick, none for provider events or after unsubscribe', async () => {
    let listener: ((event: WorkflowEmitterEvent) => void) | undefined;
    const emitter = {
      subscribe: (l: (event: WorkflowEmitterEvent) => void): (() => void) => {
        listener = l;
        return () => {
          listener = undefined;
        };
      },
    };
    let drains = 0;
    const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
    const emit = (event: WorkflowEmitterEvent): void => listener?.(event);
    const stop = wakeOnLocalEvents({ drainNow: async () => void (drains += 1) }, emitter);

    emit({ type: 'node_started', runId: 'r1', nodeId: 'build', nodeName: 'build' });
    expect(drains).toBe(0);
    await tick();
    expect(drains).toBe(1);

    emit({
      type: 'provider_event',
      runId: 'r1',
      stepName: 'build',
      attemptId: 'a1',
      seq: 1,
      observedAt: '2026-12-08T00:00:00.000Z',
      event: { type: 'tool_call_update', toolCallId: 'call-1', status: 'completed' },
    });
    await tick();
    expect(drains).toBe(1);

    stop();
    emit({ type: 'node_started', runId: 'r1', nodeId: 'build', nodeName: 'build' });
    await tick();
    expect(drains).toBe(1);
  });
});
