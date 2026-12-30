/**
 * Where a start stands (`start-state`): each state a receipt's binding can be in, and, over the
 * SQL store, what a start request's id says once a drain sent it back to preparation or an
 * operator withdrew it, which both leave the request itself `withdrawn`.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type {
  StartBindingInspection,
  StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import type { PreparedWorkflowLaunch } from '@archon/workflows/schemas/resource-start';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { withdrawCommand } from '@archon/workflows/trigger-commands';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import { registerFolder } from '../handlers/clone';
import { resolveRunTarget } from '../operations/run-target';
import { createSqlWorkflowHost } from './sql-host';
import {
  currentStart,
  readStartById,
  startOfRequest,
  startStateOf,
  type StartState,
} from './start-state';

const binding = (over: Partial<StartBindingInspection>): StartBindingInspection => ({
  receiptId: 'receipt-1',
  bindingId: 'asked',
  bindingRevision: null,
  hostId: 'host',
  status: 'complete',
  ownerId: null,
  error: null,
  forgeRefusal: null,
  intent: null,
  requestId: null,
  requestStatus: null,
  disposition: null,
  withdrawn: false,
  retriedBy: null,
  ...over,
});
const receipt = (over: Partial<StartReceiptInspection>): StartReceiptInspection => ({
  id: 'receipt-1',
  sourceInstanceId: 'fire',
  deliveryId: null,
  contentDigest: 'digest',
  receivedAt: '2026-12-01T00:00:00.000Z',
  occurredAt: null,
  sourceActor: null,
  itemKey: null,
  retries: null,
  firedSource: null,
  outcome: 'matched',
  reason: null,
  bindings: [],
  damagedBindings: [],
  ...over,
});
const WAITS = { status: 'pending', receiptId: 'receipt-1', bindingId: 'asked' } as const;
const blocker = { kind: 'run', id: 'holder' } as const;

test.each<[string, Partial<StartBindingInspection>, StartState]>([
  ['pending', { status: 'pending' }, { ...WAITS, preparing: false, problem: null }],
  [
    'put back with why',
    { status: 'pending', error: 'EBUSY' },
    { ...WAITS, preparing: false, problem: 'EBUSY' },
  ],
  [
    'an old failed one',
    { status: 'failed', error: 'old' },
    { ...WAITS, preparing: false, problem: 'old' },
  ],
  ['preparing', { status: 'preparing' }, { ...WAITS, preparing: true, problem: null }],
  ['withdrawn', { withdrawn: true }, { status: 'withdrawn' }],
  [
    'queued',
    { disposition: { status: 'queued', requestId: 'r', blocker } },
    { status: 'queued', requestId: 'r' },
  ],
  [
    'admitted',
    { disposition: { status: 'admitted', requestId: 'r', runId: 'r' } },
    { status: 'admitted', runId: 'r' },
  ],
  [
    'skipped',
    { disposition: { status: 'skipped', requestId: 'r', blocker } },
    { status: 'skipped' },
  ],
  [
    'refused with a detail',
    { status: 'rejected', error: 'the branch is taken' },
    { status: 'refused', refused: { reason: 'the branch is taken' } },
  ],
  [
    'matched nothing',
    { status: 'unmatched', error: 'no wait is open' },
    { status: 'unmatched', reason: 'no wait is open' },
  ],
  [
    'prepared, its request unreadable',
    {},
    { status: 'unreadable', error: 'it was prepared, but its start request does not read' },
  ],
])('reads a binding that is %s, not its sibling', (_name, over, state) => {
  const sibling = binding({ bindingId: 'another', withdrawn: true });
  expect(startStateOf(receipt({ bindings: [sibling, binding(over)] }), 'asked')).toEqual(state);
});

test.each<[string, StartReceiptInspection | null, string]>([
  ['a receipt that is gone', null, 'the receipt is gone'],
  ['a binding it lacks', receipt({}), 'receipt receipt-1 has no binding asked'],
  [
    'a damaged binding',
    receipt({ damagedBindings: [{ bindingId: 'asked', error: 'bad row' }] }),
    'bad row',
  ],
])('%s is unreadable, never a start that waits', (_name, read, error) => {
  expect(startStateOf(read, 'asked')).toEqual({ status: 'unreadable', error });
});

describe('where a start stands after its retries and restarts', () => {
  const RUN = {
    running: { status: 'running', metadata: {} },
    completed: { status: 'completed', metadata: {} },
    dead: { status: 'cancelled', metadata: {} },
    byNode: {
      status: 'cancelled',
      metadata: { cancelled_by_node: { node_id: 'stop', reason: 'nothing to do' } },
    },
    resuming: {
      status: 'failed',
      metadata: {
        scheduled_resume: {
          reason: 'quota',
          resumeAt: '2026-12-01T11:00:00.000Z',
          deadlineAt: '2026-12-02T10:00:00.000Z',
          attempt: 1,
          maxAttempts: 3,
        },
      },
    },
  } as const;
  const REFUSED = { status: 'rejected', error: 'no provider' } as const;
  const ran = (runId: string) =>
    ({ disposition: { status: 'admitted', requestId: runId, runId } }) as const;
  /** The run that replaced or adopted another, as its own start's receipt `receiptId` names it. */
  const following = (id: string, receiptId: string, mode: string) =>
    ({
      id,
      ...RUN.completed,
      metadata: { continuation: { mode }, resource_start: { receiptId, bindingId: 'restart' } },
    }) as unknown as WorkflowRun;

  /** Follows receipt `first` through receipts and runs given by id. */
  async function follow(over: {
    receipts: Record<string, Partial<StartBindingInspection>>;
    runs?: Record<string, { status: string; metadata: object }>;
    open?: string;
    adopters?: WorkflowRun[];
  }) {
    const { receipts, runs = {}, open, adopters = [] } = over;
    const at = await currentStart(
      {
        getStartReceipt: async id => {
          const made = receipts[id];
          const bindingId = id === FIRST || id === RETRY ? 'asked' : 'restart';
          return made ? receipt({ id, bindings: [binding({ bindingId, ...made })] }) : null;
        },
        getWorkflowRun: async id =>
          runs[id] ? ({ id, ...runs[id] } as unknown as WorkflowRun) : null,
        openRestarts: async ([id = '']) =>
          new Map(
            open !== undefined && id === 'first-run'
              ? [[id, { receiptId: open, status: 'queued' as const, runId: 'queued' }]]
              : []
          ),
        findAdoptingRuns: async id => (id === 'first-run' ? adopters : []),
      },
      FIRST,
      'asked'
    );
    return [at.receiptId, at.state.status, at.run?.id ?? null];
  }
  const [FIRST, RETRY, RESTART] = ['1', '2', '3'].map(digit =>
    `00000000-0000-4000-8000-00000000000x`.replace('x', digit)
  ) as [string, string, string];
  const dead = { receipts: { [FIRST]: ran('first-run') }, runs: { 'first-run': RUN.dead } };

  test.each<[string, Parameters<typeof follow>[0], (string | null)[]]>([
    [
      'a refusal goes on as its retry',
      {
        receipts: { [FIRST]: { ...REFUSED, retriedBy: RETRY }, [RETRY]: ran('retried') },
        runs: { retried: RUN.completed },
      },
      [RETRY, 'admitted', 'retried'],
    ],
    [
      'a retry refused again is the refusal it answers with',
      { receipts: { [FIRST]: { ...REFUSED, retriedBy: RETRY }, [RETRY]: REFUSED } },
      [RETRY, 'refused', null],
    ],
    [
      'a dead run goes on as its open restart',
      {
        ...dead,
        receipts: {
          ...dead.receipts,
          [RESTART]: {
            disposition: {
              status: 'queued',
              requestId: 'queued',
              blocker: { kind: 'run', id: 'holder' },
            },
          },
        },
        open: RESTART,
      },
      [RESTART, 'queued', null],
    ],
    [
      'a dead run goes on as a restart that ended',
      {
        receipts: { ...dead.receipts, [RESTART]: ran('second-run') },
        runs: { ...dead.runs, 'second-run': RUN.completed },
        adopters: [following('second-run', RESTART, 'supersede')],
      },
      [RESTART, 'admitted', 'second-run'],
    ],
    [
      'a dead restart is the dead run it answers with',
      {
        receipts: { ...dead.receipts, [RESTART]: ran('second-run') },
        runs: { ...dead.runs, 'second-run': RUN.dead },
        adopters: [following('second-run', RESTART, 'supersede')],
      },
      [RESTART, 'admitted', 'second-run'],
    ],
    [
      'another stage that adopted a dead run is not its start again',
      { ...dead, adopters: [following('other', RESTART, 'adopt')] },
      [FIRST, 'admitted', 'first-run'],
    ],
    ...(['running', 'completed', 'byNode', 'resuming'] as const).map(
      (kind): [string, Parameters<typeof follow>[0], (string | null)[]] => [
        `a run that is not dead (${kind}) is not followed`,
        { ...dead, runs: { 'first-run': RUN[kind] }, open: RESTART },
        [FIRST, 'admitted', 'first-run'],
      ]
    ),
  ])('%s', async (_name, over, at) => {
    expect(await follow(over)).toEqual(at);
  });
});

describe('the start a request id names', () => {
  const track = trackTempRoots();
  const saved = { home: process.env.ARCHON_HOME, url: process.env.DATABASE_URL };
  const restore = (name: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  let queue: Awaited<ReturnType<typeof queuedStart>>;

  beforeEach(async () => {
    process.env.ARCHON_HOME = track(
      realpathSync(mkdtempSync(join(tmpdir(), 'archon-start-state-')))
    );
    delete process.env.DATABASE_URL;
    resetDatabase();
    queue = await queuedStart(process.env.ARCHON_HOME);
  });
  afterEach(async () => {
    await closeDatabase();
    restore('ARCHON_HOME', saved.home);
    restore('DATABASE_URL', saved.url);
  });

  /** A start queued behind a run on a slot of one, and what can happen to it. */
  async function queuedStart(home: string) {
    const host = createSqlWorkflowHost();
    const { store } = host.deps;
    const { codebaseId } = await registerFolder(host.records.codebases, home, 'project');
    const origin = { receiptId: crypto.randomUUID(), bindingId: 'build' };
    const launch = (
      metadata: PreparedWorkflowLaunch['run']['metadata'] = {}
    ): PreparedWorkflowLaunch => ({
      version: 2,
      run: {
        id: crypto.randomUUID(),
        workflow_name: 'build',
        codebase_id: codebaseId,
        user_message: '',
        metadata,
      },
      execution: { cwd: home, conversationId: 'c', isolation: { kind: 'in-place' } },
    });
    const slot = { resource: 'pool', capacity: 1, hostId: 'host', overlap: 'queue' } as const;
    const holder = launch();
    await store.admitResourceStart({ ...slot, launch: holder });
    await store.acceptStartReceipt({
      receipt: {
        id: origin.receiptId,
        sourceInstanceId: 'fire',
        deliveryId: null,
        contentDigest: 'digest',
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: null,
      },
      outcome: 'matched',
      bindings: [
        {
          ...slot,
          bindingId: origin.bindingId,
          bindingRevision: null,
          runAsUserId: 'user',
          launch: {
            cwd: home,
            workflowName: 'build',
            inputs: {},
            isolation: { kind: 'in-place' },
          },
        },
      ],
    });
    const owner = { ...origin, ownerId: 'owner' };
    const claim = async () => expect(await store.claimStartBindingPreparation(owner)).toBe(true);
    /** Prepare the start under a new request, and return its id. */
    const prepare = async (): Promise<string> => {
      await claim();
      const prepared = launch({ resource_start: origin });
      await store.completeStartBindingPreparation({ ...owner, launch: prepared });
      return prepared.run.id;
    };
    const sendBack = async (requestId: string) =>
      expect(await store.returnQueuedStartToPreparation({ ...origin, requestId })).not.toBeNull();
    const freeSlot = async () => {
      await store.claimPendingWorkflowRun(holder.run.id);
      await store.completeWorkflowRun(holder.run.id, { duration_ms: 1 });
    };
    const read = async (requestId: string) => {
      const request = await store.getResourceStartRequest(requestId);
      if (!request) throw new Error('request missing');
      return startOfRequest(store.getStartReceipt, request);
    };
    const { codebases } = host.records;
    return {
      store,
      codebases,
      origin,
      owner,
      slot,
      launch,
      claim,
      prepare,
      sendBack,
      freeSlot,
      read,
    };
  }

  test('is withdrawn when an operator withdrew it from the queue', async () => {
    const { store, origin, prepare, read } = queue;
    const id = await prepare();
    expect(await read(id)).toEqual({
      ...origin,
      start: { status: 'queued', requestId: id },
      sentBack: false,
    });
    await store.withdrawQueuedResourceStart(id);
    expect(await read(id)).toEqual({ ...origin, start: { status: 'withdrawn' }, sentBack: false });
  });

  test('is withdrawn when no receipt made it', async () => {
    const { store, slot, launch, read } = queue;
    const direct = launch();
    await store.admitResourceStart({ ...slot, launch: direct });
    await store.withdrawQueuedResourceStart(direct.run.id);
    expect(await read(direct.run.id)).toEqual({
      receiptId: null,
      bindingId: null,
      start: { status: 'withdrawn' },
      sentBack: false,
    });
  });

  test('is found by its first id however often it was sent back, to the run it becomes', async () => {
    const { origin, prepare, sendBack, freeSlot, read } = queue;
    const first = await prepare();
    await sendBack(first);
    expect(await read(first)).toEqual({
      ...origin,
      start: { status: 'pending', ...origin, preparing: false, problem: null },
      sentBack: true,
    });
    const second = await prepare();
    await sendBack(second);
    const third = await prepare();
    for (const id of [first, second])
      expect(await read(id)).toEqual({
        ...origin,
        start: { status: 'queued', requestId: third },
        sentBack: true,
      });
    await sendBack(third);
    await freeSlot();
    const run = await prepare();
    expect(await read(first)).toMatchObject({ start: { status: 'admitted', runId: run } });
  });

  test('is looked up only by a full id', async () => {
    const { store, prepare } = queue;
    const id = await prepare();
    expect(await readStartById(store, id)).toMatchObject({
      request: { id },
      start: { status: 'queued', requestId: id },
    });
    expect(await readStartById(store, crypto.randomUUID())).toBeNull();
    const unread = () => Promise.reject(new Error('a prefix reads nothing'));
    expect(
      await readStartById(
        { getResourceStartRequest: unread, getStartReceipt: unread },
        id.slice(0, 8)
      )
    ).toBeNull();
  });

  test('is refused to a run verb while it waits to be prepared again, and is its run once admitted', async () => {
    const { store, codebases, prepare, sendBack, freeSlot } = queue;
    const target = (run: string) =>
      resolveRunTarget(
        { runTargets: { store, codebases } },
        { run },
        { applies: () => true, statePhrase: 'any', takesAll: true }
      );
    const id = await prepare();
    await sendBack(id);
    const waiting = await target(id);
    expect(waiting).toMatchObject({ ok: false, refusal: { code: 'unknown_run' } });
    const message = waiting.ok ? '' : waiting.refusal.message;
    expect(message).toContain('waits to be prepared again');
    expect(message).toContain(withdrawCommand(id));
    await freeSlot();
    const run = await prepare();
    expect(await target(id)).toMatchObject({ ok: true, runs: [{ id: run }] });
  });

  test('is refused with the reason once its next preparation is', async () => {
    const { store, owner, prepare, sendBack, claim, read } = queue;
    const id = await prepare();
    await sendBack(id);
    await claim();
    await store.failStartBindingPreparation({
      ...owner,
      error: 'launch_preparation_failed',
      refusal: 'workflow_unknown',
    });
    const { start, sentBack } = await read(id);
    expect(sentBack).toBe(true);
    expect(start).toMatchObject({
      status: 'refused',
      refused: { refusal: { reason: 'workflow_unknown' } },
    });
  });

  test('is withdrawn when an operator withdrew it after it was sent back and queued again', async () => {
    const { store, prepare, sendBack, read } = queue;
    const first = await prepare();
    await sendBack(first);
    const second = await prepare();
    await store.withdrawQueuedResourceStart(second);
    expect(await read(first)).toMatchObject({ start: { status: 'withdrawn' }, sentBack: true });
    expect(await read(second)).toMatchObject({ start: { status: 'withdrawn' }, sentBack: false });
  });

  test('is withdrawn when an operator withdrew it while it waited to be prepared again', async () => {
    const { store, origin, prepare, sendBack, read } = queue;
    const id = await prepare();
    await sendBack(id);
    expect(
      await store.withdrawStartBinding({
        ...origin,
        from: 'unprepared',
        act: { via: 'cli', by: null, byProof: null, fromRun: null },
      })
    ).toBe(true);
    expect(await read(id)).toMatchObject({ start: { status: 'withdrawn' }, sentBack: true });
  });

  test('does not read when its binding does not, and is not called withdrawn', async () => {
    const { prepare, sendBack, read } = queue;
    const id = await prepare();
    await sendBack(id);
    await getDatabase().query("UPDATE remote_agent_start_receipt_bindings SET intent = '{'");
    expect(await read(id)).toMatchObject({ start: { status: 'unreadable' }, sentBack: null });
  });
});
