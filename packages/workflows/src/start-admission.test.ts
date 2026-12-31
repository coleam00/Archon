import { expect, test } from 'bun:test';
import { NO_STORED_CREDENTIALS, type UsageLimits } from './provider-usage-limits';
import { itemHoldKey } from './item-hold';
import { heldCheckouts, type ResourceSlotOccupancy } from './resource-start-store';
import { type PreparedWorkflowLaunch } from './schemas/resource-start';
import { START_PROVIDERS_METADATA_KEY } from './schemas/prepared-launch';
import {
  decideStart,
  resumeRunHolder,
  storedBlocker,
  type StartFacts,
  type StartHeldBy,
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
    queue: [{ ...older, itemId: null }],
    heldCheckouts: heldCheckouts([{ id: 'checkout-run', launch: start }]),
    foreignHeldCheckouts: new Map(),
    heldItems: new Map([[itemHoldKey('test', 'item'), 'item-run']]),
    priorityItems: new Set(),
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
    resource: { slot, launch: start, hostId: 'host', itemId: 'item' },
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
    priorityItems: new Set(),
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

test('the run limit holds a priority start only for an older priority start, not an ordinary one', () => {
  const slot: ResourceSlotOccupancy = {
    capacity: 1,
    reusableCheckouts: [],
    holders: [],
    waiters: [],
    queue: [],
    heldCheckouts: new Map(),
    foreignHeldCheckouts: new Map(),
    heldItems: new Map(),
    priorityItems: new Set(['urgent', 'urgent-older']),
    usageLimits: NO_USAGE_LIMITS,
  };
  const ahead = [{ id: 'ordinary-older', itemId: 'plain' }];
  const facts = (itemId: string | null): StartFacts => ({
    resource: { slot, launch: launch('start', { kind: 'in-place' }), hostId: 'host', itemId },
    runLimit: { limit: 2, trees: ['tree'], ahead },
  });
  const heldByOrdinary: StartHeldBy = {
    holds: 'run-limit',
    runLimit: { limit: 2, live: 1 },
    trees: ['tree'],
    blocker: { kind: 'request', id: 'ordinary-older' },
  };

  // A priority start passes the older ordinary start; an ordinary one waits behind it.
  expect(decideStart(facts('urgent'))).toBeNull();
  expect(decideStart(facts('plain'))).toEqual(heldByOrdinary);
  expect(decideStart(facts(null))).toEqual(heldByOrdinary);
  // Within one priority, queue order holds: an older priority start goes first.
  ahead.push({ id: 'urgent-older', itemId: 'urgent-older' });
  expect(decideStart(facts('urgent'))).toEqual({
    holds: 'run-limit',
    runLimit: { limit: 2, live: 1 },
    trees: ['tree'],
    blocker: { kind: 'request', id: 'urgent-older' },
  });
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
