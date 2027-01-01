import { expect, test } from 'bun:test';
import type { ItemRead } from '../skills/items';
import { formatClock } from './format';
import {
  itemStartWait,
  knownStartWait,
  recordedStartWait,
  refusedStartWords,
  runStartWait,
} from './start-wait';

const HOLDER = '11111111-2222-3333-4444-555555555555';

function read(parts: Partial<Record<keyof ItemRead, unknown>>): ItemRead {
  return {
    runs: [],
    queued: [],
    held: [],
    preparing: [],
    holds: [],
    runLimit: null,
    ...parts,
  } as unknown as ItemRead;
}

const pending = (extra: Record<string, unknown> = {}) => ({
  id: 'r1',
  status: 'pending',
  observes: false,
  heldBehind: null,
  awaitingExecution: null,
  ...extra,
});

test('a pending run names the run of its workflow it waits behind, and links it', () => {
  const heldBehind = { runId: HOLDER, workflow: 'build', status: 'running', owner: null };
  expect(runStartWait(read({ runs: [pending({ heldBehind })] }), 'r1')).toEqual({
    text: 'Waits for run 11111111 (build) on this item to end',
    holderRunId: HOLDER,
  });
});

test('a pending run says only what the item read knows', () => {
  const awaiting = { requestId: 'r1', hostId: 'mini', state: 'unowned', executor: null };
  expect(runStartWait(read({ runs: [pending({ awaitingExecution: awaiting })] }), 'r1')?.text).toBe(
    'Admitted; waits for a process on host mini to start it'
  );
  const holds = [
    {
      id: 'install',
      target: { scope: 'install' as const },
      setBy: 'ops',
      setAt: '2026-12-07T00:00:00.000Z',
      reason: null,
    },
    {
      id: 'h2',
      target: {
        scope: 'project' as const,
        projectKey: 'acme/web',
        project: { id: 'cb-1', name: 'acme/renamed' },
      },
      setBy: 'lead',
      setAt: '2026-12-07T00:00:00.000Z',
      reason: null,
    },
  ];
  expect(runStartWait(read({ runs: [pending()], holds }), 'r1')?.text).toBe(
    'Waits for the install hold (set by ops) and the hold on project acme/renamed (set by lead) to be withdrawn'
  );
  const itemHold = {
    id: 'h3',
    target: {
      scope: 'item' as const,
      item: { id: 'item-1', projectKey: 'acme/web', key: 'WO-1', title: null },
      project: null,
    },
    setBy: 'owner',
    setAt: '2026-12-07T00:00:00.000Z',
    reason: null,
    setId: null,
  };
  expect(runStartWait(read({ runs: [pending()], holds: [itemHold] }), 'r1')?.text).toBe(
    'Waits for the hold on item WO-1 in project acme/web (set by owner) to be withdrawn'
  );
  // A slot or a held checkout leaves nothing to read: the label alone says it waits.
  expect(runStartWait(read({ runs: [pending()] }), 'r1')).toBeNull();
  expect(runStartWait(read({ runs: [pending({ status: 'running' })] }), 'r1')).toBeNull();
});

test('a queued start says what keeps it, most specific first', () => {
  const queued = (extra: Record<string, unknown>) => ({
    requestId: 'q1',
    resource: 'build',
    ahead: 0,
    blockedBy: null,
    heldBehind: null,
    waitsForRunLimit: false,
    movesItem: true,
    ...extra,
  });
  const runLimit = { limit: 2, live: 2 };
  expect(
    itemStartWait(read({ queued: [queued({ waitsForRunLimit: true })], runLimit }))?.text
  ).toBe('Waits for the run limit (2 of 2 runs)');
  expect(itemStartWait(read({ queued: [queued({ ahead: 2 })] }))?.text).toBe(
    "2 starts ahead on resource 'build'"
  );
  expect(itemStartWait(read({ queued: [queued({})] }))?.text).toBe(
    "Waits for a slot on resource 'build' or for its checkout"
  );
  expect(itemStartWait(read({ queued: [queued({ blockedBy: 'q0' })] }))?.text).toContain(
    'archon start withdraw --start q0'
  );
});

test('a start whose preparation failed says when it is tried again and why, after any hold', () => {
  const retry = { attempts: 1, at: '2026-12-07T00:00:15.000Z' };
  const held = [{ problem: 'git fetch failed', retry }];
  const text = itemStartWait(read({ held }))?.text;
  expect(text).toContain(formatClock(retry.at));
  expect(text).toContain('git fetch failed');
  const holds = [{ target: { scope: 'install' }, setBy: 'ops' }];
  expect(itemStartWait(read({ held, holds }))?.text).toContain('the install hold (set by ops)');
  expect(itemStartWait(read({ held: [{ problem: null, retry: null }] }))?.text).toBe(
    "Waits for its host's next pass to prepare it"
  );
});

test("an observer's queued start is not what the item waits for", () => {
  const start = (extra: Record<string, unknown>) => ({
    requestId: 'q1',
    resource: 'build',
    ahead: 0,
    blockedBy: null,
    heldBehind: null,
    waitsForRunLimit: false,
    ...extra,
  });
  const observer = start({ requestId: 'obs', movesItem: false, blockedBy: 'q0' });
  expect(
    itemStartWait(read({ queued: [observer, start({ movesItem: true, ahead: 2 })] }))?.text
  ).toBe("2 starts ahead on resource 'build'");
  expect(
    itemStartWait(read({ queued: [observer], preparing: [{ receiptId: 'receipt' }] }))?.text
  ).toBe('Being prepared');
});

test("an observer's pending run is not what the item waits for", () => {
  const heldBehind = { runId: HOLDER, workflow: 'build', status: 'running', owner: null };
  const observer = pending({ id: 'o1', observes: true, heldBehind });
  const alone = read({ runs: [observer] });
  expect(itemStartWait(alone)).toBeNull();
  // The observer's own wait still reads where that run is named.
  expect(runStartWait(alone, 'o1')?.holderRunId).toBe(HOLDER);
  const step = pending({ id: 's1', awaitingExecution: { state: 'unowned', hostId: 'mini' } });
  expect(itemStartWait(read({ runs: [observer, step] }))?.text).toBe(
    'Admitted; waits for a process on host mini to start it'
  );
});

test('a refused start names its limit or checkout holder, else the engine words', () => {
  const start = {
    workflow: 'build',
    reason: 'checkout_refused',
    reasonText: 'the checkout could not be handed on',
  };
  expect(
    refusedStartWords({
      ...start,
      checkoutHeld: { runId: HOLDER, waitingFor: 'asks', itemKey: 'issue-1' },
    } as never)
  ).toEqual({
    text: 'run 11111111 left open asks that promise its checkout to another start; answer or withdraw them on item issue-1',
    holderRunId: HOLDER,
  });
  expect(refusedStartWords({ ...start, checkoutHeld: { runId: HOLDER } } as never).text).toBe(
    'run 11111111 held its checkout'
  );
  expect(refusedStartWords(start as never)).toEqual({
    text: 'the checkout could not be handed on',
  });
  expect(
    refusedStartWords({
      workflow: 'build',
      reason: 'start_limit',
      limit: { name: 'rounds', starts: 2, granted: 1, used: 3 },
    } as never).text
  ).toBe("it reached start limit 'rounds' (3 of 3 starts used)");
});

test('a recorded wait says what holds the start, and links the run when one does', () => {
  const since = '2026-12-07T00:00:00.000Z';
  expect(recordedStartWait({ kind: 'checkout', heldBy: HOLDER, since })).toEqual({
    text: 'Waits for run 11111111 to end, which holds its checkout',
    holderRunId: HOLDER,
  });
  expect(recordedStartWait({ kind: 'resource', since })).toEqual({
    text: 'Waits for a slot on its resource, behind a queued start',
  });
  // A row an older binary wrote before an upgrade reads as it did then.
  expect(recordedStartWait({ kind: 'install_hold', since }).text).toBe(
    'Waits for the install hold to be withdrawn'
  );
  expect(recordedStartWait({ kind: 'hold', since }).text).toBe(
    'Waits for a hold on its project or item to be withdrawn'
  );
  // A kind a newer binary records is one this console does not word.
  expect(knownStartWait('install_hold')).toBe(true);
  expect(knownStartWait('later_kind')).toBe(false);
});
