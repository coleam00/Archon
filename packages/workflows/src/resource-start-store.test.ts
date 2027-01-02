import { setLogSink } from '@archon/paths';
import { NO_STORED_CREDENTIALS, type UsageLimits } from './provider-usage-limits';
import { expect, test } from 'bun:test';
import { heldCheckouts, type ResourceSlotOccupancy } from './resource-start-store';
import { drainableStarts } from './host-start-decision';
import { decideStart, storedBlocker, type ResumeFacts } from './start-admission';
import type { PreparedWorkflowLaunch } from './schemas/resource-start';
import { itemHoldKey } from './item-hold';
import { queueRankNumber } from './schemas/resource-slot';

const NEW = queueRankNumber('new');

const NO_USAGE_LIMITS: UsageLimits = { limits: [], choices: NO_STORED_CREDENTIALS };

function launch(guard = true, branch?: string): PreparedWorkflowLaunch {
  return {
    version: 2,
    run: {
      id: crypto.randomUUID(),
      workflow_name: 'test',
      codebase_id: 'codebase',
      user_message: '',
      metadata: { admission_checkout_guard: guard },
    },
    execution: {
      cwd: '/shared',
      conversationId: 'conversation',
      isolation: branch ? { kind: 'worktree', branch } : { kind: 'in-place' },
    },
  };
}
/** The blocker a new start request stores (`decideStart` on its resource alone). */
const newStartBlocker = (
  slot: ResourceSlotOccupancy,
  launch: PreparedWorkflowLaunch,
  hostId: string,
  itemId: string | null,
  rank = NEW
) => storedBlocker(decideStart({ resource: { slot, launch, hostId, itemId, rank } }));
/** The blocker a failed or paused run's resume is refused for (`decideStart` on its slot). */
const resumeBlocker = (slot: ResourceSlotOccupancy, run: ResumeFacts['run']) =>
  storedBlocker(decideStart({ resume: { slot, run } }));
const slot = (): ResourceSlotOccupancy => ({
  capacity: 3,
  reusableCheckouts: [],
  holders: [],
  waiters: [],
  queue: [],
  heldCheckouts: new Map(),
  foreignHeldCheckouts: new Map(),
  heldItems: new Map(),
  usageLimits: NO_USAGE_LIMITS,
});
test('local checkout occupancy takes precedence, including for read-only starts', () => {
  const guarded = launch(),
    readonly = launch(false);
  const local = heldCheckouts([{ id: 'local', launch: guarded }]);
  const foreign = heldCheckouts([{ id: 'foreign', working_path: '/shared' }], []);
  for (const incoming of [guarded, readonly])
    expect(
      newStartBlocker(
        { ...slot(), heldCheckouts: local, foreignHeldCheckouts: foreign },
        incoming,
        'host',
        null
      )
    ).toEqual({ kind: 'run', id: 'local' });
  expect(
    newStartBlocker({ ...slot(), foreignHeldCheckouts: foreign }, readonly, 'host', null)
  ).toBeNull();
});
test('foreign observations retain the first holder and match registration workflow identity at its path', () => {
  const foreign = heldCheckouts(
    [
      { id: 'oldest', working_path: '/shared' },
      { id: 'later', working_path: '/shared' },
    ],
    [
      { codebaseId: 'codebase', branch: 'reusable', workingPath: '/shared' },
      { codebaseId: 'codebase', branch: 'elsewhere', workingPath: '/different' },
    ]
  );
  for (const incoming of [launch(), launch(true, 'reusable')])
    expect(
      newStartBlocker({ ...slot(), foreignHeldCheckouts: foreign }, incoming, 'host', null)
    ).toEqual({
      kind: 'run',
      id: 'oldest',
    });
  expect(
    newStartBlocker(
      { ...slot(), foreignHeldCheckouts: foreign },
      launch(true, 'elsewhere'),
      'host',
      null
    )
  ).toBeNull();
});
test('a read-only holder holds only against starts that may mutate, and an older one that may mutate holds against all', () => {
  const holders = heldCheckouts([
    { id: 'reader', launch: launch(false) },
    { id: 'writer', launch: launch() },
  ]);
  expect(newStartBlocker({ ...slot(), heldCheckouts: holders }, launch(), 'host', null)).toEqual({
    kind: 'run',
    id: 'reader',
  });
  expect(
    newStartBlocker({ ...slot(), heldCheckouts: holders }, launch(false), 'host', null)
  ).toEqual({ kind: 'run', id: 'writer' });
  const reader = heldCheckouts([{ id: 'reader', launch: launch(false) }]);
  expect(newStartBlocker({ ...slot(), heldCheckouts: reader }, launch(), 'host', null)).toEqual({
    kind: 'run',
    id: 'reader',
  });
  expect(
    newStartBlocker({ ...slot(), heldCheckouts: reader }, launch(false), 'host', null)
  ).toBeNull();
});
test('drains admit read-only starts together, hold a start that may mutate behind them, and pass over other hosts', () => {
  const readonly = launch(false),
    guarded = launch();
  const start = (id: string, launch: PreparedWorkflowLaunch, hostId = 'host') => ({
    id,
    launch,
    hostId,
    itemId: null,
    rank: NEW,
  });
  const queue = [start('readonly', readonly), start('guarded', guarded), start('second', readonly)];
  expect(drainableStarts({ ...slot(), queue }, 'host').map(start => start.id)).toEqual([
    'readonly',
    'second',
  ]);
  // Readers share the checkout, not the slot: one unit admits only the first.
  expect(drainableStarts({ ...slot(), capacity: 1, queue }, 'host').map(start => start.id)).toEqual(
    ['readonly']
  );
  // A foreign holder holds only the start that may mutate.
  const occupied = {
    ...slot(),
    foreignHeldCheckouts: heldCheckouts([{ id: 'foreign', working_path: '/shared' }], []),
    queue,
  };
  expect(drainableStarts(occupied, 'host').map(start => start.id)).toEqual(['readonly', 'second']);
  // Another host's start waits only for its own drain and blocks this one.
  expect(
    drainableStarts(
      { ...slot(), queue: [start('other-host', guarded, 'other'), start('ours', readonly)] },
      'host'
    ).map(start => start.id)
  ).toEqual(['ours']);
});

test('a free slot goes to a new start before an older start of another host, never of its own', () => {
  const queue = [{ id: 'older', hostId: 'other', launch: launch(false), itemId: null, rank: NEW }];
  const free = { ...slot(), capacity: 1, queue };
  // A hand start shares a host with no queued request, so it takes the free slot.
  expect(newStartBlocker(free, launch(false), 'direct-start', null)).toBeNull();
  expect(newStartBlocker(free, launch(false), 'other', null)).toEqual({
    kind: 'request',
    id: 'older',
  });
  // Waiting for a slot, order holds: a full slot blocks the new start whatever the host.
  const full = { ...free, holders: [{ id: 'holder' }] };
  expect(newStartBlocker(full, launch(false), 'direct-start', null)).toEqual({
    kind: 'run',
    id: 'holder',
  });
});

test('a new start passes the queued starts of its host behind its rank, never one of its own rank or a held slot', () => {
  const queued = (rank: number) => ({
    id: String(rank),
    hostId: 'host',
    launch: launch(false),
    itemId: null,
    rank,
  });
  const behind = (rank: number, queue: number[], holders: { id: string }[] = []) =>
    newStartBlocker(
      { ...slot(), capacity: 1, holders, queue: queue.map(queued) },
      launch(false),
      'host',
      null,
      rank
    );
  const underway = queueRankNumber('underway');
  const request = (rank: number) => ({ kind: 'request' as const, id: String(rank) });
  // Below `underway`, a rank is a position in the priority list.
  expect(behind(2, [3, underway, NEW])).toBeNull();
  expect(behind(2, [1, 3])).toEqual(request(1));
  expect(behind(underway, [NEW])).toBeNull();
  for (const rank of [1, underway, NEW]) expect(behind(rank, [rank])).toEqual(request(rank));
  expect(behind(underway, [1, NEW])).toEqual(request(1));
  expect(behind(NEW, [underway])).toEqual(request(underway));
  expect(behind(1, [NEW], [{ id: 'holder' }])).toEqual({ kind: 'run', id: 'holder' });
});

test('failed resume ignores foreign-blocked promises but yields to runnable read-only ones', () => {
  const foreign = heldCheckouts([{ id: 'foreign', working_path: '/shared' }], []);
  const queue = [{ id: 'queued', hostId: 'host', launch: launch(), itemId: null, rank: NEW }];
  const failed = { id: 'failed', metadata: {}, status: 'failed' as const };
  expect(resumeBlocker({ ...slot(), foreignHeldCheckouts: foreign, queue }, failed)).toBeNull();
  queue[0]!.launch = launch(false);
  expect(resumeBlocker({ ...slot(), foreignHeldCheckouts: foreign, queue }, failed)).toEqual({
    kind: 'request',
    id: 'queued',
  });
});

for (const guard of ['false', null]) {
  test(`malformed guard ${String(guard)} is rejected before all new start decisions and passed over in stored queues`, () => {
    const malformed = launch();
    malformed.run.metadata.admission_checkout_guard = guard;
    const valid = launch();
    const queue = [malformed, valid].map(launch => ({
      id: launch.run.id,
      hostId: 'host',
      launch,
      itemId: null,
      rank: NEW,
    }));
    const logs: string[] = [];
    setLogSink(line => logs.push(line));
    try {
      const corruptHolder = {
        ...slot(),
        heldCheckouts: heldCheckouts([{ id: 'local', launch: malformed }]),
      };
      for (const occupied of [slot(), corruptHolder])
        expect(() => newStartBlocker(occupied, malformed, 'host', null)).toThrow(
          'expected a boolean'
        );
      // A holder whose declaration is corrupt keeps holding, also against a read-only start.
      expect(newStartBlocker(corruptHolder, launch(false), 'host', null)).toEqual({
        kind: 'run',
        id: 'local',
      });
      expect(drainableStarts({ ...slot(), queue }, 'host')).toEqual([queue[1]!]);
      expect(newStartBlocker({ ...slot(), queue }, launch(), 'host', null)).toEqual({
        kind: 'request',
        id: valid.run.id,
      });
      expect(
        resumeBlocker({ ...slot(), queue }, { id: 'failed', metadata: {}, status: 'failed' })
      ).toEqual({ kind: 'request', id: valid.run.id });
      const entries = logs.map(line => JSON.parse(line));
      expect(entries).toHaveLength(4);
      expect(entries[0]).toMatchObject({
        level: 50,
        runId: 'local',
        msg: 'resource_start.invalid_holder_guard',
      });
      for (const entry of entries.slice(1))
        expect(entry).toMatchObject({
          level: 50,
          requestId: malformed.run.id,
          msg: 'resource_start.invalid_queued_admission_metadata',
        });
      for (const entry of entries) expect(entry.err.message).toContain('expected a boolean');
    } finally {
      setLogSink(undefined);
    }
  });
}

test('local holders project registered path and branch aliases before and after claiming', () => {
  for (const working_path of [undefined, '/shared']) {
    for (const heldLaunch of [launch(), launch(true, 'reusable')]) {
      const local = heldCheckouts(
        [{ id: 'local', working_path, launch: heldLaunch }],
        [{ codebaseId: 'codebase', branch: 'reusable', workingPath: '/shared' }]
      );
      for (const guard of [true, false]) {
        for (const incoming of [launch(guard), launch(guard, 'reusable')])
          expect(
            newStartBlocker({ ...slot(), heldCheckouts: local }, incoming, 'host', null)
          ).toEqual({
            kind: 'run',
            id: 'local',
          });
      }
    }
  }
});

test('drains reserve registered aliases in both orders, including read-only and independent lanes', () => {
  for (const guard of [true, false]) {
    for (const branchFirst of [false, true]) {
      const path = launch(guard);
      const branch = launch(guard, 'reusable');
      const ordered = branchFirst ? [branch, path] : [path, branch];
      const independent = launch(guard);
      independent.execution.isolation = { kind: 'worktree' };
      const different = launch(guard, 'different');
      const queue = [...ordered, independent, different].map(launch => ({
        id: launch.run.id,
        hostId: 'host',
        itemId: null,
        rank: NEW,
        launch,
      }));
      expect(
        drainableStarts(
          {
            ...slot(),
            capacity: queue.length,
            reusableCheckouts: [
              { codebaseId: 'codebase', branch: 'reusable', workingPath: '/shared' },
            ],
            queue,
          },
          'host'
        ).map(start => start.id)
      ).toEqual(
        // Read-only starts share a checkout; one that may mutate holds it against the rest.
        guard
          ? [ordered[0]!.run.id, independent.run.id, different.run.id]
          : queue.map(start => start.id)
      );
    }
  }
});

test('unknown foreign checkout identity only blocks guarded shared checkouts', () => {
  const readOnly = launch(false);
  const branchless = launch();
  branchless.execution.isolation = { kind: 'worktree' };
  const occupied = { ...slot(), unknownForeignCheckoutHolder: 'unknown' };
  expect(
    newStartBlocker(
      {
        ...occupied,
        foreignHeldCheckouts: heldCheckouts([{ id: 'known', working_path: '/shared' }]),
      },
      launch(),
      'host',
      null
    )
  ).toEqual({ kind: 'run', id: 'known' });
  for (const incoming of [launch(), launch(true, 'explicit')])
    expect(newStartBlocker(occupied, incoming, 'host', null)).toEqual({
      kind: 'run',
      id: 'unknown',
    });
  for (const incoming of [readOnly, branchless])
    expect(newStartBlocker(occupied, incoming, 'host', null)).toBeNull();
  const guarded = launch();
  const queue = [guarded, readOnly, branchless].map(launch => ({
    id: launch.run.id,
    hostId: 'host',
    itemId: null,
    rank: NEW,
    launch,
  }));
  expect(drainableStarts({ ...occupied, queue }, 'host')).toEqual(queue.slice(1));
  const failed = { id: 'failed', metadata: {}, status: 'failed' as const };
  expect(resumeBlocker({ ...occupied, queue: queue.slice(0, 1) }, failed)).toBeNull();
  expect(resumeBlocker({ ...occupied, queue }, failed)).toEqual({
    kind: 'request',
    id: readOnly.run.id,
  });
  expect(newStartBlocker({ ...occupied, queue }, branchless, 'host', null)).toEqual({
    kind: 'request',
    id: readOnly.run.id,
  });
});

test('an item held for a workflow blocks its starts whatever the capacity, and a drain admits one per item', () => {
  const onItem = (id: string, itemId: string | null, workflow = 'test') => {
    const start = launch(false);
    start.run.workflow_name = workflow;
    // A worktree lane without a branch has a checkout of its own, so only the item rule applies.
    start.execution.isolation = { kind: 'worktree' };
    return {
      id,
      hostId: 'host',
      launch: { ...start, run: { ...start.run, id } },
      itemId,
      rank: NEW,
    };
  };
  const held = new Map([[itemHoldKey('test', 'k1'), 'holder']]);
  // A new start on a held item is blocked by the holding run even with free slots.
  expect(
    newStartBlocker({ ...slot(), heldItems: held }, onItem('new', 'k1').launch, 'host', 'k1')
  ).toEqual({ kind: 'run', id: 'holder' });
  expect(
    newStartBlocker({ ...slot(), heldItems: held }, onItem('new', 'k2').launch, 'host', 'k2')
  ).toBeNull();
  // The held start keeps its place and does not stall the queue behind it; two queued
  // starts on one free item admit only the first.
  const queue = [
    onItem('held', 'k1'),
    onItem('first-k3', 'k3'),
    onItem('second-k3', 'k3'),
    onItem('other-workflow', 'k1', 'review'),
    onItem('no-item', null),
  ];
  expect(
    drainableStarts({ ...slot(), capacity: 10, heldItems: held, queue }, 'host').map(
      start => start.id
    )
  ).toEqual(['first-k3', 'other-workflow', 'no-item']);
});

test('two read-only copies of one handed-off commit hold no checkout of each other', () => {
  const copy = (): PreparedWorkflowLaunch => {
    const base = launch(false);
    return {
      ...base,
      execution: { ...base.execution, isolation: { kind: 'worktree', fromBranch: 'c'.repeat(40) } },
    };
  };
  const held = heldCheckouts([{ id: 'first-check', launch: copy() }]);
  expect(newStartBlocker({ ...slot(), heldCheckouts: held }, copy(), 'host', null)).toBeNull();
});
