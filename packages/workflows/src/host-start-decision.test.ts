import { expect, test } from 'bun:test';
import { NO_STORED_CREDENTIALS, type UsageLimits } from './provider-usage-limits';
import {
  decideHostStarts,
  drainDecision,
  itemsLimitedStarts,
  runHeldStarts,
} from './host-start-decision';
import type { QueuedStart, ResourceSlotOccupancy } from './resource-start-store';
import { type PreparedWorkflowLaunch } from './schemas/resource-start';
import { START_PROVIDERS_METADATA_KEY } from './schemas/prepared-launch';
import { queueRankNumber, type QueueRank } from './schemas/resource-slot';

const NO_USAGE_LIMITS: UsageLimits = { limits: [], choices: NO_STORED_CREDENTIALS };

function start(
  id: string,
  execution: Partial<PreparedWorkflowLaunch['execution']> = {},
  itemId: string | null = null
): QueuedStart {
  return {
    id,
    hostId: 'host',
    itemId,
    rank: queueRankNumber('new'),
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
  usageLimits: NO_USAGE_LIMITS,
});

const reusable = [{ codebaseId: 'codebase', branch: 'feature', workingPath: '/shared' }];

/** Decide b1, a1, a2 queued in that order, b1 on `b` and the a-starts on `a`. */
const decide = (b1: QueuedStart, a1: QueuedStart, a2: QueuedStart, limit: number) =>
  decideHostStarts({
    hostId: 'host',
    slots: new Map([
      ['b', slot([b1], reusable)],
      ['a', slot([a1, a2], reusable)],
    ]),
    order: ['b1', 'a1', 'a2'],
    runLimit: { limit, trees: [] },
  }).map(v => [v.start.id, v.verdict === 'held' && v.by === 'run' ? v.holds : v.verdict]);

test("an admit holds its checkout on the host's other resources, so the run limit's place passes the start it blocks", () => {
  const shared = { cwd: '/shared' };
  expect(decide(start('b1', shared), start('a1', shared), start('a2'), 2)).toEqual([
    ['b1', 'admit'],
    ['a1', 'checkout'],
    ['a2', 'admit'],
  ]);
  expect(decide(start('b1', shared), start('a1', shared), start('a2'), 1)).toEqual([
    ['b1', 'admit'],
    ['a1', 'checkout'],
    ['a2', 'run-limit'],
  ]);
});

test('a checkout an admit holds through a reusable branch alias holds the other resource too', () => {
  const branch = { isolation: { kind: 'worktree' as const, branch: 'feature' } };
  expect(decide(start('b1', { cwd: '/shared' }), start('a1', branch), start('a2'), 2)).toEqual([
    ['b1', 'admit'],
    ['a1', 'checkout'],
    ['a2', 'admit'],
  ]);
});

test("an admit holds its item on the host's other resources", () => {
  expect(decide(start('b1', {}, 'item'), start('a1', {}, 'item'), start('a2'), 2)).toEqual([
    ['b1', 'admit'],
    ['a1', 'item'],
    ['a2', 'admit'],
  ]);
});

test('a start whose provider waits for a usage limit keeps its place and the next one is admitted', () => {
  const on = (id: string, provider: string): QueuedStart => {
    const queued = start(id);
    queued.launch.run.metadata[START_PROVIDERS_METADATA_KEY] = [provider];
    return queued;
  };
  const limited = {
    ...slot([on('a1', 'claude'), on('a2', 'codex')]),
    usageLimits: {
      limits: [
        {
          provider: 'claude',
          runId: 'paused',
          codebaseId: null,
          resumeAt: '2026-12-08T15:00:00.000Z',
        },
      ],
      choices: NO_STORED_CREDENTIALS,
    },
  };
  expect(
    decideHostStarts({
      hostId: 'host',
      slots: new Map([['a', limited]]),
      order: ['a1', 'a2'],
      runLimit: { limit: 1, trees: [] },
    }).map(v => [v.start.id, v.verdict === 'admit' ? 'admit' : v.by])
  ).toEqual([
    ['a1', 'usage-limit'],
    ['a2', 'admit'],
  ]);
});

test('a start held on a full slot names every run whose end it waits for', () => {
  const heldOn = (overrides: Partial<ResourceSlotOccupancy>) =>
    runHeldStarts(drainDecision({ ...slot([start('a1')]), ...overrides }, 'host', 'a'));
  const [one, two] = [{ id: 'one' }, { id: 'two' }];
  const waiter = { id: 'waiter', since: '2026-12-08T15:00:00.000Z' };
  expect(heldOn({ capacity: 2, holders: [one, two] })).toEqual([
    { requestId: 'a1', resource: 'a', holds: 'slot', runs: ['one', 'two'] },
  ]);
  // The waiter cannot go on before a holder ends either, so only the holders are waited for.
  expect(heldOn({ capacity: 1, holders: [one], waiters: [waiter] })).toMatchObject([
    { runs: ['one'] },
  ]);
  expect(heldOn({ capacity: 2, holders: [one], waiters: [waiter] })).toMatchObject([
    { runs: ['one', 'waiter'] },
  ]);
  expect(heldOn({ capacity: 2, holders: [one] })).toEqual([]);
});

test('a start held for a checkout or an item names the one run that holds it', () => {
  const heldBehind = (b1: QueuedStart, a1: QueuedStart) =>
    runHeldStarts(
      decideHostStarts({
        hostId: 'host',
        slots: new Map([
          ['b', slot([b1])],
          ['a', slot([a1])],
        ]),
        order: ['b1', 'a1'],
      })
    );
  const shared = { cwd: '/shared' };
  expect(heldBehind(start('b1', shared), start('a1', shared))).toEqual([
    { requestId: 'a1', resource: 'a', holds: 'checkout', runs: ['b1'] },
  ]);
  expect(heldBehind(start('b1', {}, 'item'), start('a1', {}, 'item'))).toEqual([
    { requestId: 'a1', resource: 'a', holds: 'item', runs: ['b1'] },
  ]);
});

test('a start the run limit holds names every run tree and earlier admit that fills it', () => {
  const heldUnder = (limit: number, trees: string[]) =>
    runHeldStarts(
      decideHostStarts({
        hostId: 'host',
        slots: new Map([['a', slot([start('a1'), start('a2')])]]),
        order: ['a1', 'a2'],
        runLimit: { limit, trees },
      })
    ).map(({ requestId, holds, runs }) => [requestId, holds, runs]);
  expect(heldUnder(1, ['outer'])).toEqual([
    ['a1', 'run-limit', ['outer']],
    ['a2', 'run-limit', ['outer']],
  ]);
  // The drain admits a1 first, so a2 waits for it too.
  expect(heldUnder(2, ['outer'])).toEqual([['a2', 'run-limit', ['outer', 'a1']]]);
  // A limit lowered below what runs waits for all of it.
  expect(heldUnder(1, ['outer', 'other'])).toMatchObject([
    ['a1', 'run-limit', ['outer', 'other']],
    ['a2', 'run-limit', ['outer', 'other']],
  ]);
});

test('the walk counts the items it admits against the items limit, each item once', () => {
  const on = (id: string, itemId: string, workflow: string, rank: QueueRank = 'new') => {
    const queued = { ...start(id, {}, itemId), rank: queueRankNumber(rank) };
    queued.launch.run.workflow_name = workflow;
    return queued;
  };
  const queue = [
    on('urgent', 'u', 'build', 'priority'),
    on('a-build', 'a', 'build'),
    on('a-docs', 'a', 'docs'),
    on('b-build', 'b', 'build'),
  ];
  const verdicts = (limit: number) =>
    drainDecision({ ...slot(queue), itemsInWork: { limit, items: new Map() } }, 'host', 'a');
  const admitted = (limit: number) =>
    verdicts(limit).flatMap(v => (v.verdict === 'admit' ? [v.start.id] : []));
  expect(admitted(3)).toEqual(['urgent', 'a-build', 'a-docs', 'b-build']);
  expect(admitted(2)).toEqual(['urgent', 'a-build', 'a-docs']);
  expect(admitted(1)).toEqual(['urgent']);
  expect(itemsLimitedStarts(verdicts(2))).toEqual([
    { requestId: 'b-build', resource: 'a', limit: 2, inWork: 2 },
  ]);
  expect(runHeldStarts(verdicts(2))).toMatchObject([
    { requestId: 'b-build', holds: 'items-limit', runs: ['urgent', 'a-docs'] },
  ]);
});
