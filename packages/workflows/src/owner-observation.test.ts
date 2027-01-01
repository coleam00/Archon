import { afterAll, beforeEach, describe, expect, jest, test } from 'bun:test';
import { hostname } from 'node:os';
import {
  observeElsewhere,
  observeLostOwners,
  observeRunOwners,
  unfinishedSubRuns,
  waitedOnElsewhere,
} from './owner-observation';
import type { WorkflowRun } from './schemas/workflow-run';

const run = (id: string) =>
  ({ id, status: 'running', parent_run_id: null, metadata: {} }) as WorkflowRun;

describe('observeRunOwners', () => {
  beforeEach(() => jest.useFakeTimers());
  afterAll(() => jest.useRealTimers());

  test('carries each observation back to its run, whatever order they settle in', async () => {
    const seen: string[] = [];
    const owners = await observeRunOwners(
      {
        observe: async run => {
          seen.push(run.id);
          if (run.id === 'd') throw new Error('its rows do not read');
          return run.id === 'b' ? 'unreachable' : run.id === 'c' ? 'reachable' : 'unknown';
        },
      },
      ['a', 'b', 'c', 'd'].map(run)
    );
    // One that fails is not known to be gone, and does not fail the others.
    expect(owners).toEqual(['unknown', 'unreachable', 'reachable', 'unknown']);
    expect([...seen].sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  test('an observation past its deadline reads unknown, not "needs no owner" and not gone', async () => {
    const never = { runs: async () => [], observe: () => new Promise<never>(() => {}) };
    const owners = observeRunOwners(never, [run('a')]);
    const lost = observeLostOwners(never, [run('a')]);
    jest.advanceTimersByTime(5_001);
    expect(await owners).toEqual(['unknown']);
    expect(await lost).toEqual([null]);
  });
});

describe('a sub-run whose process ran on another host', () => {
  const NOW = Date.parse('2026-12-30T12:00:00.000Z');
  const ago = (minutes: number): Date => new Date(NOW - minutes * 60_000);
  const waitingOn = (id: string, childRunIds: string[], parent: string | null = null) =>
    ({
      id,
      status: 'paused',
      parent_run_id: parent,
      started_at: ago(600),
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'each',
          kind: 'children',
          pauseId: 'p',
          waitingSince: ago(60).toISOString(),
          childRunIds,
        },
      },
    }) as unknown as WorkflowRun;
  const child = (row: Partial<WorkflowRun> = {}, host = 'other-host'): WorkflowRun =>
    ({
      id: 'child',
      status: 'running',
      parent_run_id: 'parent',
      started_at: ago(600),
      active_phase_started_at: ago(300),
      last_activity_at: ago(240),
      owner_seen_at: ago(6),
      ...row,
      metadata: { execution_owner: { host, pid: 7 }, ...row.metadata },
    }) as WorkflowRun;
  const storeOf = (...rows: WorkflowRun[]) => ({
    getWorkflowRun: async (id: string) => rows.find(row => row.id === id) ?? null,
    findChildRuns: async (id: string) => rows.filter(row => row.parent_run_id === id),
  });
  const listed = (row: WorkflowRun, parent = waitingOn('parent', ['child'])) =>
    waitedOnElsewhere(storeOf(parent, row), row, NOW);

  test('is waited on once its process was not seen for a while, with what the row records', async () => {
    expect(await listed(child())).toEqual({
      owner: { host: 'other-host', pid: 7 },
      lastSeenAt: ago(6),
      lastActivityAt: ago(240),
      quiet: true,
      parentRunId: 'parent',
    });
  });

  test.each<[string, boolean, Partial<WorkflowRun>]>([
    ['seen lately, in a shell step that records no activity', false, { owner_seen_at: ago(4) }],
    // A process that has claimed the run and not said so yet.
    [
      'just resumed over an earlier process',
      false,
      { active_phase_started_at: ago(1), last_activity_at: ago(1) },
    ],
    ['on an older build, active lately', false, { owner_seen_at: null, last_activity_at: ago(29) }],
    ['on an older build, long silent', true, { owner_seen_at: null, last_activity_at: ago(31) }],
    [
      'on an older build, started lately',
      false,
      {
        owner_seen_at: undefined,
        last_activity_at: null,
        active_phase_started_at: ago(2),
      },
    ],
    [
      'asked to stop',
      false,
      { metadata: { stop_requested: { at: ago(5).toISOString(), by: null } } },
    ],
    ['pending', false, { status: 'pending' }],
  ])('%s: listed %p', async (_case, expected, row) => {
    expect((await listed(child(row))) !== null).toBe(expected);
  });

  test('is never listed for this host, nor under a parent that does not wait for it', async () => {
    expect(await listed(child({}, hostname()))).toBeNull();
    expect(await listed(child(), waitingOn('parent', ['sibling']))).toBeNull();
  });

  test('one that cannot be judged reads unreadable and leaves the others', async () => {
    const elsewhere = async (row: WorkflowRun) => {
      if (row.id === 'broken') throw new Error('unreadable parent');
      return listed(row);
    };
    const rows = [child({ id: 'broken' }), child()];
    expect(await observeElsewhere({ elsewhere }, rows, NOW)).toEqual([
      'unreadable',
      expect.objectContaining({ parentRunId: 'parent' }),
    ]);
  });

  test('a view of the parent finds every unfinished sub-run, through a sub-run that waits itself', async () => {
    const store = storeOf(
      waitingOn('parent', ['middle', 'here']),
      waitingOn('middle', ['deep'], 'parent'),
      child({ id: 'deep', parent_run_id: 'middle' }),
      child({ id: 'here' }, hostname()),
      child({ id: 'done', status: 'completed' })
    );
    const found = await unfinishedSubRuns(store, waitingOn('parent', ['middle', 'here']), NOW);
    expect(
      found.map(({ run, parentRunId, elsewhere }) => [run.id, parentRunId, elsewhere?.quiet])
    ).toEqual([
      ['middle', 'parent', undefined],
      ['deep', 'middle', true],
      ['here', 'parent', undefined],
    ]);
  });
});
