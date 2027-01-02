import { expect, test } from 'bun:test';
import { readLimitWaits, type LimitWaitList } from './limit-waits';
import type { WorkflowEventRow } from './schemas/workflow-event';
import type { WorkflowEventType } from './store/event-types';

const SINCE = '2026-12-10T00:00:00.000Z';
const UNTIL = '2026-12-17T00:00:00.000Z';
const HOUR = 3_600_000;
type Row = [type: WorkflowEventType, at: string, data?: Record<string, unknown>];
const quota = { kind: 'quota', provider: 'claude', limit_class: 'quota_exhausted' };

/** The list over runs that hold these rows, in a store without items. */
function read(runs: Record<string, Row[]>, limit = 20): Promise<LimitWaitList> {
  const rows = (runId: string): WorkflowEventRow[] =>
    (runs[runId] ?? []).map(([event_type, created_at, data = {}], order) => ({
      id: `${runId}-${String(order)}`,
      workflow_run_id: runId,
      event_type,
      step_index: null,
      step_name: null,
      data,
      created_at,
      event_order: order,
    }));
  return readLimitWaits(
    {
      listWaitStarts: async () =>
        Object.keys(runs).map(runId => ({
          runId,
          workflowName: 'build',
          codebaseId: null,
          startedAt: '',
          data: {},
        })),
      listEventsForRuns: async (ids, types) =>
        new Map(
          ids.map(id => [id, rows(id).filter(row => types.some(type => type === row.event_type))])
        ),
      getWorkflowRunItemIds: async () => [],
      getItem: async () => null,
    },
    { since: new Date(SINCE), until: new Date(UNTIL), limit },
    () => null
  );
}

test('each wait ends at the row that took its run out of the pause, and counts inside the window', async () => {
  const list = await read({
    // Two waits, with a wait of another kind between them.
    twice: [
      ['wait_started', '2026-12-11T10:00:00.000Z', quota],
      ['workflow_unpaused', '2026-12-11T12:00:00.000Z'],
      ['wait_started', '2026-12-11T13:00:00.000Z', { kind: 'time' }],
      ['workflow_unpaused', '2026-12-11T14:00:00.000Z'],
      ['wait_started', '2026-12-12T10:00:00.000Z', { ...quota, limit_class: 'rate_limited' }],
      ['workflow_unpaused', '2026-12-12T11:00:00.000Z'],
      ['workflow_completed', '2026-12-12T15:00:00.000Z'],
    ],
    // From before the provider and the class were recorded.
    cancelled: [
      ['wait_started', '2026-12-13T10:00:00.000Z', { kind: 'quota' }],
      ['workflow_cancelled', '2026-12-13T13:00:00.000Z'],
    ],
    open: [['wait_started', '2026-12-16T20:00:00.000Z', quota]],
    acrossTheStart: [
      ['wait_started', '2026-12-09T20:00:00.000Z', quota],
      ['workflow_unpaused', '2026-12-10T05:00:00.000Z'],
    ],
    before: [
      ['wait_started', '2026-12-08T10:00:00.000Z', quota],
      ['workflow_unpaused', '2026-12-09T10:00:00.000Z'],
    ],
  });
  expect(
    list.waits.map(wait => [
      wait.run.id,
      wait.startedAt,
      wait.endedAt,
      wait.waitedMs / HOUR,
      wait.provider,
      wait.limitClass,
    ])
  ).toEqual([
    ['open', '2026-12-16T20:00:00.000Z', null, 4, 'claude', 'quota_exhausted'],
    ['cancelled', '2026-12-13T10:00:00.000Z', '2026-12-13T13:00:00.000Z', 3, null, null],
    ['twice', '2026-12-12T10:00:00.000Z', '2026-12-12T11:00:00.000Z', 1, 'claude', 'rate_limited'],
    [
      'twice',
      '2026-12-11T10:00:00.000Z',
      '2026-12-11T12:00:00.000Z',
      2,
      'claude',
      'quota_exhausted',
    ],
    [
      'acrossTheStart',
      '2026-12-09T20:00:00.000Z',
      '2026-12-10T05:00:00.000Z',
      5,
      'claude',
      'quota_exhausted',
    ],
  ]);
  expect(list).toMatchObject({ total: 5, totalWaitedMs: 15 * HOUR });
});

test('the count and the total time cover the waits past the limit', async () => {
  const wait = (day: string): Row[] => [
    ['wait_started', `2026-12-${day}T10:00:00.000Z`, quota],
    ['workflow_unpaused', `2026-12-${day}T11:00:00.000Z`],
  ];
  const list = await read({ a: wait('11'), b: wait('12'), c: wait('13') }, 1);
  expect(list.waits.map(({ run }) => run.id)).toEqual(['c']);
  expect(list).toMatchObject({ total: 3, totalWaitedMs: 3 * HOUR });
});
