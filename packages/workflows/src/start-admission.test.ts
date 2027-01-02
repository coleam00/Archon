import { expect, test } from 'bun:test';
import { NO_STORED_CREDENTIALS, type UsageLimits } from './provider-usage-limits';
import { itemHoldKey } from './item-hold';
import { observesItemMetadata } from './schemas/item-role';
import { heldCheckouts, type ResourceSlotOccupancy } from './resource-start-store';
import { type PreparedWorkflowLaunch } from './schemas/resource-start';
import { START_PROVIDERS_METADATA_KEY } from './schemas/prepared-launch';
import { queueRankNumber } from './schemas/resource-slot';
import {
  decideBindingStart,
  decideStart,
  heldRequestStatus,
  resumeRunHolder,
  storedBlocker,
  type StartFacts,
} from './start-admission';

const NO_USAGE_LIMITS: UsageLimits = { limits: [], choices: NO_STORED_CREDENTIALS };

function launch(id: string, isolation: PreparedWorkflowLaunch['execution']['isolation']) {
  const metadata: PreparedWorkflowLaunch['run']['metadata'] = { admission_checkout_guard: true };
  return {
    version: 2,
    run: {
      id,
      workflow_name: 'test',
      codebase_id: 'codebase',
      user_message: '',
      metadata,
    },
    execution: { cwd: '/shared', conversationId: 'conversation', isolation },
  } satisfies PreparedWorkflowLaunch;
}

test('a start held by every step reports them in the one order, each in turn', () => {
  const start = launch('start', { kind: 'in-place' });
  // An older request of the host on a checkout of its own, so it could run now.
  const older = { id: 'older', hostId: 'host', launch: launch('older', { kind: 'worktree' }) };
  const slot: ResourceSlotOccupancy = {
    capacity: 1,
    reusableCheckouts: [],
    holders: [{ id: 'slot-run' }],
    waiters: [],
    queue: [{ ...older, itemId: null, rank: queueRankNumber('new') }],
    heldCheckouts: heldCheckouts([{ id: 'checkout-run', launch: start }]),
    foreignHeldCheckouts: new Map(),
    heldItems: new Map([[itemHoldKey('test', 'item'), 'item-run']]),
    usageLimits: NO_USAGE_LIMITS,
  };
  const facts: StartFacts = {
    holds: [
      {
        id: 'install',
        target: { scope: 'install' },
        setBy: 'operator',
        setAt: '2026-12-08T00:00:00.000Z',
        reason: null,
        setId: 'set-1',
        until: null,
      },
    ],
    resource: {
      slot,
      launch: start,
      hostId: 'host',
      itemId: 'item',
      rank: queueRankNumber('new'),
    },
    runLimit: { limit: 1, trees: ['tree', 'newer-tree'] },
  };
  const held = () => {
    const blocker = decideStart(facts);
    return blocker && ('id' in blocker ? `${blocker.holds}:${blocker.id}` : blocker.holds);
  };

  expect(held()).toBe('hold');
  facts.holds = [];
  expect(held()).toBe('item:item-run');
  slot.heldItems = new Map();
  expect(held()).toBe('turn:older');
  slot.queue = [];
  expect(held()).toBe('checkout:checkout-run');
  slot.heldCheckouts = new Map();
  // A provider the start invokes waits for its usage limit: the full slot is reported first.
  start.run.metadata[START_PROVIDERS_METADATA_KEY] = ['claude'];
  const limit = {
    provider: 'claude',
    runId: 'limited-run',
    codebaseId: null,
    resumeAt: '2026-12-08T15:00:00.000Z',
  };
  slot.usageLimits = { limits: [limit], choices: NO_STORED_CREDENTIALS };
  expect(held()).toBe('slot:slot-run');
  // An unreadable run-limit config is thrown only when the decision reaches the limit.
  const full = facts.runLimit;
  facts.runLimit = { unreadable: new Error('bad config') };
  expect(held()).toBe('slot:slot-run');
  slot.holders = [];
  // The usage limit comes before the run limit, and stores the run that waits for it.
  expect(decideStart(facts)).toEqual({
    holds: 'usage-limit',
    usageLimit: limit,
  });
  expect(storedBlocker(decideStart(facts))).toEqual({ kind: 'run', id: 'limited-run' });
  slot.usageLimits = NO_USAGE_LIMITS;
  expect(() => decideStart(facts)).toThrow('bad config');
  facts.runLimit = full;
  expect(decideStart(facts)).toEqual({
    holds: 'run-limit',
    runLimit: { limit: 1, live: 2 },
    trees: ['tree', 'newer-tree'],
    blocker: { kind: 'run', id: 'tree' },
  });
  facts.runLimit = undefined;
  expect(decideStart(facts)).toBeNull();
});

test("a claim's or resume's facts follow the same order, the run limit last", () => {
  const slot: ResourceSlotOccupancy = {
    capacity: 1,
    reusableCheckouts: [],
    holders: [{ id: 'slot-run' }],
    waiters: [],
    queue: [],
    heldCheckouts: new Map(),
    foreignHeldCheckouts: new Map(),
    heldItems: new Map(),
    usageLimits: NO_USAGE_LIMITS,
  };
  const facts: StartFacts = {
    itemHolder: 'item-run',
    checkoutHolder: 'checkout-run',
    resume: { slot, run: { id: 'failed', status: 'failed', metadata: {} } },
    runLimit: { limit: 1, trees: ['tree', 'newer-tree'] },
  };
  const held = () => {
    const blocker = decideStart(facts);
    return blocker && ('id' in blocker ? `${blocker.holds}:${blocker.id}` : blocker.holds);
  };
  expect(held()).toBe('item:item-run');
  facts.itemHolder = undefined;
  expect(held()).toBe('checkout:checkout-run');
  facts.checkoutHolder = undefined;
  expect(held()).toBe('slot:slot-run');
  slot.holders = [];
  expect(held()).toBe('run-limit');
  facts.runLimit = undefined;
  expect(held()).toBeNull();
});

test('the run limit holds a start only for one of its own rank or ahead of it', () => {
  const slot: ResourceSlotOccupancy = {
    capacity: 1,
    reusableCheckouts: [],
    holders: [],
    waiters: [],
    queue: [],
    heldCheckouts: new Map(),
    foreignHeldCheckouts: new Map(),
    heldItems: new Map(),
    usageLimits: NO_USAGE_LIMITS,
  };
  const heldFor = (rank: number, ahead: number[]) => {
    const held = decideStart({
      resource: {
        slot,
        launch: launch('start', { kind: 'in-place' }),
        hostId: 'host',
        itemId: null,
        rank,
      },
      runLimit: {
        limit: 2,
        trees: ['tree'],
        ahead: ahead.map(other => ({ id: String(other), rank: other })),
      },
    });
    return held?.holds === 'run-limit' ? held.blocker : held;
  };

  const underway = queueRankNumber('underway');
  const fresh = queueRankNumber('new');
  const behind = (rank: number) => ({ kind: 'request' as const, id: String(rank) });
  // Below `underway`, a rank is a position in the priority list.
  expect(heldFor(2, [3, underway, fresh])).toBeNull();
  expect(heldFor(2, [1, 3])).toEqual(behind(1));
  expect(heldFor(underway, [fresh])).toBeNull();
  // Within one rank, queue order holds: the older start goes first.
  for (const rank of [1, underway, fresh]) expect(heldFor(rank, [rank])).toEqual(behind(rank));
  expect(heldFor(underway, [1, fresh])).toEqual(behind(1));
  expect(heldFor(fresh, [underway])).toEqual(behind(underway));
});

test('a waiting run is kept out by an earlier one only when that leaves it no room', () => {
  const [a, b] = ['a', 'b'].map((id, i) => ({ id, since: `2026-12-28T21:39:2${String(i)}.000Z` }));
  const holder = (capacity: number, holders: string[], waiter: { id: string; since: string }) =>
    resumeRunHolder(
      { capacity, holders: holders.map(id => ({ id })), waiters: [a, b] },
      { id: waiter.id, status: 'paused', metadata: { capacity_wait: { since: waiter.since } } }
    );
  expect(holder(1, [], b)).toEqual({ kind: 'run', id: 'a' });
  expect(holder(1, [], a)).toBeNull();
  expect(holder(2, [], b)).toBeNull();
  expect(holder(2, ['h'], b)).toEqual({ kind: 'run', id: 'a' });
  expect(holder(2, ['h'], a)).toBeNull();
  expect(holder(1, ['h'], b)).toEqual({ kind: 'run', id: 'h' });
  // It never gave its own slot back.
  expect(holder(1, ['b'], b)).toBeNull();
});

test('the items limit holds only a start that would begin one item more', () => {
  const inWork = new Map([['counted', 'counted-run']]);
  const slot: ResourceSlotOccupancy = {
    capacity: 1,
    reusableCheckouts: [],
    holders: [],
    waiters: [],
    queue: [],
    heldCheckouts: new Map(),
    foreignHeldCheckouts: new Map(),
    heldItems: new Map(),
    usageLimits: NO_USAGE_LIMITS,
    itemsInWork: { limit: 1, items: inWork },
  };
  const begin = (itemId: string | null, rank = queueRankNumber('new'), metadata = {}) => {
    const start = launch('start', { kind: 'worktree' });
    Object.assign(start.run.metadata, metadata);
    const resource = { slot, launch: start, hostId: 'host', itemId, rank };
    return decideStart({ resource });
  };
  const held = begin('other');
  expect(held).toEqual({
    holds: 'items-limit',
    itemsLimit: { limit: 1, inWork: 1 },
    runs: ['counted-run'],
  });
  expect(storedBlocker(held)).toEqual({ kind: 'run', id: 'counted-run' });

  expect(begin('other', 1)).toBeNull();
  expect(begin('other', queueRankNumber('underway'))).toBeNull();
  expect(begin('counted')).toBeNull();
  expect(begin(null)).toBeNull();
  expect(begin('other', undefined, observesItemMetadata({ observes: true }))).toBeNull();

  // Held at the head of the queue, it keeps back neither a later start nor a failed run's resume.
  slot.queue = [
    {
      id: 'waiting',
      hostId: 'host',
      itemId: 'other',
      rank: queueRankNumber('new'),
      launch: launch('waiting', { kind: 'worktree' }),
    },
  ];
  const resume = { slot, run: { id: 'failed', status: 'failed' as const, metadata: {} } };
  expect(begin(null)).toBeNull();
  expect(decideStart({ resume })).toBeNull();
  inWork.clear();
  expect(begin(null)).toMatchObject({ holds: 'turn', id: 'waiting' });
  expect(decideStart({ resume })).toMatchObject({ holds: 'slot', id: 'waiting' });
});

test('under skip, the items limit keeps a start queued only when nothing else would drop it', async () => {
  const waiting = {
    id: 'waiting',
    hostId: 'host',
    itemId: 'waiting-item',
    rank: queueRankNumber('new'),
    launch: launch('waiting', { kind: 'worktree' }),
  };
  const decide = async (overlap: 'queue' | 'skip', holders: { id: string }[], trees: string[]) => {
    const slot: ResourceSlotOccupancy = {
      capacity: 1,
      reusableCheckouts: [],
      holders,
      waiters: [],
      // Held by the items limit too, so the start does not wait its turn behind it.
      queue: [waiting],
      heldCheckouts: new Map(),
      foreignHeldCheckouts: new Map(),
      heldItems: new Map(),
      usageLimits: NO_USAGE_LIMITS,
      itemsInWork: { limit: 1, items: new Map([['counted', 'counted-run']]) },
    };
    const held = await decideBindingStart(
      {
        slot,
        launch: launch('start', { kind: 'worktree' }),
        hostId: 'host',
        itemId: 'other',
        rank: queueRankNumber('new'),
      },
      overlap,
      async () => ({ limit: 1, trees })
    );
    return [held && heldRequestStatus(held, overlap), storedBlocker(held)?.id];
  };
  expect(await decide('skip', [], [])).toEqual(['queued', 'counted-run']);
  expect(await decide('skip', [{ id: 'slot-run' }], [])).toEqual(['skipped', 'slot-run']);
  expect(await decide('skip', [], ['tree'])).toEqual(['skipped', 'tree']);
  expect(await decide('queue', [{ id: 'slot-run' }], [])).toEqual(['queued', 'counted-run']);
});
