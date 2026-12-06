import { expect, test } from 'bun:test';
import { decideHostStarts } from './host-start-decision';
import type { QueuedStart, ResourceSlotOccupancy } from './resource-start-store';
import type { PreparedWorkflowLaunch } from './schemas/resource-start';

let position = 0;

function start(
  id: string,
  execution: Partial<PreparedWorkflowLaunch['execution']> = {},
  itemId: string | null = null
): QueuedStart {
  return {
    id,
    hostId: 'host',
    itemId,
    position: ++position,
    launch: {
      version: 2,
      run: { id, workflow_name: 'test', codebase_id: 'codebase', user_message: '', metadata: {} },
      execution: {
        cwd: `/own/${id}`,
        conversationId: id,
        isolation: { kind: 'in-place' },
        ...execution,
      },
    },
  };
}

const slot = (
  queue: QueuedStart[],
  reusableCheckouts: ResourceSlotOccupancy['reusableCheckouts'] = []
): ResourceSlotOccupancy => ({
  capacity: 5,
  reusableCheckouts,
  holders: [],
  waiters: [],
  queue,
  heldCheckouts: new Map(),
  foreignHeldCheckouts: new Map(),
  heldItems: new Map(),
  priorityItems: new Set(),
});

const reusable = [{ codebaseId: 'codebase', branch: 'feature', workingPath: '/shared' }];

/** Decide b1, a1, a2 queued in that order, b1 on `b` and the a-starts on `a`. */
const decide = (b1: QueuedStart, a1: QueuedStart, a2: QueuedStart, room: number) =>
  decideHostStarts({
    hostId: 'host',
    slots: new Map([
      ['b', slot([b1], reusable)],
      ['a', slot([a1, a2], reusable)],
    ]),
    order: ['b1', 'a1', 'a2'],
    room,
  }).map(v => [v.start.id, v.verdict === 'admit' ? 'admit' : v.by]);

test("an admit holds its checkout on the host's other resources, so the room passes the start it blocks", () => {
  const shared = { cwd: '/shared' };
  expect(decide(start('b1', shared), start('a1', shared), start('a2'), 2)).toEqual([
    ['b1', 'admit'],
    ['a1', 'resource'],
    ['a2', 'admit'],
  ]);
  expect(decide(start('b1', shared), start('a1', shared), start('a2'), 1)).toEqual([
    ['b1', 'admit'],
    ['a1', 'resource'],
    ['a2', 'run-limit'],
  ]);
});

test('a checkout an admit holds through a reusable branch alias holds the other resource too', () => {
  const branch = { isolation: { kind: 'worktree' as const, branch: 'feature' } };
  expect(decide(start('b1', { cwd: '/shared' }), start('a1', branch), start('a2'), 2)).toEqual([
    ['b1', 'admit'],
    ['a1', 'resource'],
    ['a2', 'admit'],
  ]);
});

test("an admit holds its item on the host's other resources", () => {
  expect(decide(start('b1', {}, 'item'), start('a1', {}, 'item'), start('a2'), 2)).toEqual([
    ['b1', 'admit'],
    ['a1', 'resource'],
    ['a2', 'admit'],
  ]);
});

test('a queued resume takes capacity only from the starts queued behind its place', () => {
  const [before, after] = [start('before'), start('after')];
  const waiter = {
    id: 'resumed',
    since: '2026-01-01T00:00:00.000Z',
    queuedAfter: before.position,
    itemId: null,
  };
  const verdicts = decideHostStarts({
    hostId: 'host',
    slots: new Map([['a', { ...slot([before, after]), capacity: 2, waiters: [waiter] }]]),
    order: ['before', 'after'],
    room: Infinity,
  }).map(v => [v.start.id, v.verdict === 'admit' ? 'admit' : v.by]);
  // Two slots: the earlier start and the queued resume take them; the later start waits.
  expect(verdicts).toEqual([
    ['before', 'admit'],
    ['after', 'resource'],
  ]);
});
