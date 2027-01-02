import { expect, test } from 'bun:test';
import { itemWaitsOn, type ItemWaitsOn } from './item-list';
import type { ItemStanding } from './item-standing';
import type { WorkflowItem, WorkflowRun } from './schemas/workflow-run';

const AT = '2026-12-01T10:00:00.000Z';
const LATER = '2026-12-01T12:00:00.000Z';
const base: WorkflowItem = { id: 'item-base', projectKey: 'acme/web', key: 'base' };

function run(status: WorkflowRun['status'], metadata: Record<string, unknown> = {}): WorkflowRun {
  return {
    origin: null,
    id: 'run-1',
    workflow_name: 'build',
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: null,
    status,
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata,
    active_phase_started_at: null,
    started_at: new Date(AT),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: 'item-1',
  };
}

type Placed = Parameters<typeof itemWaitsOn>[0];
function placed(
  state: ItemStanding['state'],
  at: WorkflowRun | undefined,
  facts: Partial<Placed['facts']> = {}
): Placed {
  return {
    standing: { runId: at?.id ?? null, state, pack: null },
    run: at,
    own: { values: at === undefined ? [] : [at], degraded: [] },
    facts: {
      questions: [],
      waits: [],
      dependsOn: [],
      queued: [],
      held: [],
      preparing: [],
      holds: [],
      ended: null,
      degraded: [],
      ...facts,
    },
  };
}

const node = { owner: 'node', nodeId: 'wait', pauseId: 'p1', waitingSince: AT };

const NO_LIMITS = { runLimit: null, itemsLimited: [] };

test.each<[string, WorkflowRun, ItemWaitsOn]>([
  [
    'a paused run at a timer',
    run('paused', { wait: { ...node, kind: 'time', resumeAt: LATER } }),
    { on: 'time', runId: 'run-1', until: LATER },
  ],
  [
    'a paused run at an event',
    run('paused', { wait: { ...node, kind: 'event', event: 'deployed', resumeAt: LATER } }),
    { on: 'signal', runId: 'run-1', event: 'deployed', ref: expect.any(String), until: LATER },
  ],
  [
    'a paused run on its sub-runs',
    run('paused', { wait: { ...node, kind: 'children', childRunIds: ['c1', 'c2'] } }),
    { on: 'sub_runs', runId: 'run-1', count: 2 },
  ],
  [
    'a failed run with a resume scheduled',
    run('failed', {
      scheduled_resume: {
        reason: 'quota',
        resumeAt: LATER,
        deadlineAt: LATER,
        attempt: 1,
        maxAttempts: 3,
      },
    }),
    { on: 'time', runId: 'run-1', until: LATER },
  ],
  [
    'an admitted run that has not begun',
    run('pending', { start_wait: { kind: 'checkout', since: AT } }),
    { on: 'start', state: 'admitted', id: 'run-1', workflow: 'build', waitsFor: 'checkout' },
  ],
])('%s says what it waits on though attention lists nothing', (_name, at, expected) => {
  expect(itemWaitsOn(placed('waiting', at), NO_LIMITS)).toEqual([expected]);
});

test('a queued start names the run limit and the hold that keep it', () => {
  const queued = {
    requestId: 'start-1',
    workflow: 'review',
    role: 'step' as const,
    resource: 'review',
    hostId: 'host',
    queuedAt: AT,
    ahead: 2,
    blockedBy: null,
  };
  const hold = {
    id: 'install',
    target: { scope: 'install' as const },
    setBy: 'ops',
    setAt: AT,
    reason: null,
    setId: null,
    until: null,
  };
  expect(
    itemWaitsOn(placed('queued', undefined, { queued: [queued], holds: [hold] }), {
      runLimit: { limit: 1, live: 1, waiting: ['start-1'] },
      itemsLimited: [],
    })
  ).toEqual([
    {
      on: 'start',
      state: 'queued',
      id: 'start-1',
      workflow: 'review',
      ahead: 2,
      waitsFor: 'run_limit',
    },
    { on: 'hold', id: 'install', target: { scope: 'install' }, until: null },
  ]);
  // With no start waiting, the hold keeps nothing on the item.
  expect(itemWaitsOn(placed('running', run('running'), { holds: [hold] }), NO_LIMITS)).toEqual([]);
});

test('an open dependency is what a waiting item waits on, and nothing a running one does', () => {
  const dependsOn = [{ item: base, state: 'open' as const }];
  expect(itemWaitsOn(placed('waiting', run('completed'), { dependsOn }), NO_LIMITS)).toEqual([
    { on: 'item', item: base },
  ]);
  expect(itemWaitsOn(placed('running', run('running'), { dependsOn }), NO_LIMITS)).toEqual([]);
});
