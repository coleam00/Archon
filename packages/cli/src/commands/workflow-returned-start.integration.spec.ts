// @archon-test-isolated
/**
 * A followed `workflow run` start that queued and that a drain then sent back to preparation, on
 * real SQLite and through real preparation: the follow and every read of its id
 * answer for the start, which keeps that id to its run. A start an operator withdrew stays
 * withdrawn. Only the runs' bodies are not executed: the test ends them in the store.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { registerFolder } from '@archon/core/handlers/clone';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { operatorStart } from '@archon/core/workflows/operator-start';
import { drainResourceStartHost } from '@archon/core/workflows/resource-start-host';
import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { answered } from '../test-support/answered';
import { captureStreams } from '../test-support/command';
import { lastDocument, NO_BUNDLED_DEFAULTS } from '../test-support/trigger-store-fixture';
import * as chatScope from '../workflow-scope';
import { startCommand } from './start';
import { getRun } from '../test-support/get-run';
import { workflowWaitCommand } from './workflow-query';
import { followStartedRun } from './workflow-run-follow';

const track = trackTempRoots();
const scopeSpy = spyOn(chatScope, 'readChatProjectScope').mockReturnValue(undefined);
const saved = { ARCHON_HOME: process.env.ARCHON_HOME, DATABASE_URL: process.env.DATABASE_URL };
let project = '';

beforeEach(async () => {
  const root = track(await realpath(await mkdtemp(join(tmpdir(), 'archon-returned-start-'))));
  process.env.ARCHON_HOME = join(root, 'home');
  delete process.env.DATABASE_URL;
  resetDatabase();
  registerBuiltinProviders();
  setPlatformPolicies([]);
  project = join(root, 'project');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  await writeFile(join(project, '.archon/config.yaml'), NO_BUNDLED_DEFAULTS);
  await writeFile(
    join(project, '.archon/workflows/slotted.yaml'),
    'name: slotted\ndescription: One at a time\nresource: s-slot\nnodes:\n  - id: step\n    bash: echo done\n'
  );
});

afterEach(async () => {
  scopeSpy.mockReturnValue(undefined);
  await closeDatabase();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** One run that holds the slot, and a second start queued behind it as `first`. */
async function queuedBehindARun() {
  const host = createSqlWorkflowHost();
  const { store } = host.deps;
  const { codebaseId } = await registerFolder(host.records.codebases, project, 'project');
  const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
  if (!user) throw new Error('Expected a user');
  const drain = () =>
    drainResourceStartHost({ ...host, hostId: 'host', startAdmitted: async () => null });
  /** Record a start as `workflow run` does, drain it, and return its receipt. */
  const start = async (): Promise<string> => {
    const accepted = operatorStart({
      startId: crypto.randomUUID(),
      hostId: 'host',
      runAsUserId: user.id,
      cwd: project,
      discoveryCwd: undefined,
      workflowName: 'slotted',
      inputs: {},
      isolation: { kind: 'in-place' },
      itemKey: undefined,
      checkoutFrom: undefined,
      checkoutPr: undefined,
      startOverrides: {},
    });
    const { receiptId } = await store.acceptStartReceipt(accepted);
    await drain();
    return receiptId;
  };
  const requestOf = async (receiptId: string): Promise<string> => {
    const [binding] = (await store.getStartReceipt(receiptId))?.bindings ?? [];
    if (!binding?.disposition) throw new Error(`Nothing prepared ${receiptId}: ${binding?.error}`);
    return binding.disposition.requestId;
  };
  const complete = async (runId: string): Promise<void> => {
    await store.claimPendingWorkflowRun(runId);
    await store.completeWorkflowRun(runId, { duration_ms: 1 });
  };
  const holder = await requestOf(await start());
  const receiptId = await start();
  const first = await requestOf(receiptId);
  expect((await store.getResourceStartRequest(first))?.status).toBe('queued');

  /** A by-id command's exit code and the one JSON document it printed. */
  const json = async (command: () => Promise<number | void>) => {
    let code: number | void = 0;
    const { stdout } = await captureStreams(async () => {
      code = await answered(command());
    });
    return { code, document: lastDocument(`\n${stdout}`) };
  };
  return {
    store,
    codebaseId,
    receiptId,
    holder,
    first,
    drain,
    requestOf,
    complete,
    freeSlot: () => complete(holder),
    sendBack: async (requestId: string) => {
      const origin = { receiptId, bindingId: 'operator-start' };
      expect(await store.returnQueuedStartToPreparation({ ...origin, requestId })).not.toBeNull();
    },
    /** Follow the start from the queue, as `workflow run` does after `runStart` returned. */
    follow: () =>
      followStartedRun(
        host,
        {
          startId: first,
          receiptId,
          workflowName: 'slotted',
          status: 'queued',
          runId: first,
          start: { receiptId, outcome: 'matched', bindings: [] },
        },
        project,
        undefined
      ),
    get: (id: string) => json(() => getRun(host, id, { json: true })),
    wait: (id: string) => json(() => workflowWaitCommand(host, id, true, project, 0.01)),
    inspect: (id: string) => json(() => startCommand(host, 'inspect', [id])),
    execute: (id: string) =>
      captureStreams(() => startCommand(host, 'execute', [id], { host: 'host' })),
  };
}

test('a followed start sent back from the queue is followed to its run, and one id answers for it throughout', async () => {
  const s = await queuedBehindARun();
  const errors = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const followed = s.follow();
    await s.sendBack(s.first);

    const pending = { kind: 'start', id: s.first, status: 'pending', receiptId: s.receiptId };
    expect(await s.get(s.first)).toMatchObject({ code: 0, document: pending });
    expect(await s.wait(s.first)).toMatchObject({
      code: 3,
      document: { ok: true, runId: s.first, result: 'deadline', observedStatus: 'pending' },
    });
    const inspected = { startId: s.first, receiptId: s.receiptId };
    expect((await s.inspect(s.first)).document).toMatchObject({
      ...inspected,
      bindingId: 'operator-start',
      start: { status: 'pending', preparing: false },
    });
    // Until the follower has seen it wait again.
    while (errors.mock.calls.length === 0) await Bun.sleep(20);

    // A fault stops its preparation: the follow says why once and goes on.
    const owner = { receiptId: s.receiptId, bindingId: 'operator-start', ownerId: 'faulted' };
    await s.store.claimStartBindingPreparation(owner);
    await s.store.resetStartBindingPreparation({ ...owner, problem: 'EBUSY' });
    const said = () => errors.mock.calls.filter(([line]) => String(line).includes('EBUSY'));
    while (said().length === 0) await Bun.sleep(20);
    expect(said()).toEqual([[expect.stringContaining('did not begin; still following it')]]);
    expect((await s.get(s.first)).document).toMatchObject({ ...pending, problem: 'EBUSY' });

    // Sent back once more: it is queued under the same id.
    await s.drain();
    await s.sendBack(s.first);
    await s.drain();
    expect(await s.requestOf(s.receiptId)).toBe(s.first);
    expect(await s.get(s.first)).toMatchObject({
      code: 0,
      document: { kind: 'start', id: s.first, status: 'queued' },
    });
    expect((await s.inspect(s.first)).document).toMatchObject({
      ...inspected,
      start: { status: 'queued', requestId: s.first },
    });

    await s.freeSlot();
    await s.drain();
    await s.complete(s.first);
    expect(await followed).toBe(0);
    expect(errors.mock.calls.join('\n')).toContain('was sent back from the queue');
    expect(errors.mock.calls.join('\n')).not.toContain('withdrawn');
    expect(await s.get(s.first)).toMatchObject({
      code: 0,
      document: { kind: 'run', id: s.first, status: 'completed' },
    });
    expect(await s.wait(s.first)).toMatchObject({
      code: 0,
      document: { ok: true, runId: s.first },
    });
  } finally {
    errors.mockRestore();
  }
});

test('a start an operator withdrew reads as withdrawn, and ends its follow with exit 2', async () => {
  const s = await queuedBehindARun();
  await s.store.withdrawQueuedResourceStart(s.first);
  const errors = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    expect(await s.follow()).toBe(2);
    expect(errors.mock.calls).toEqual([['Error: The start was withdrawn before it ran.']]);
  } finally {
    errors.mockRestore();
  }
  const missing = {
    code: 'unknown_run',
    message: `Workflow run not found: ${s.first}\nThe start was withdrawn before it ran.`,
  };
  const start = { status: 'withdrawn', receiptId: s.receiptId };
  expect(await s.get(s.first)).toMatchObject({
    code: 2,
    document: {
      refusal: {
        code: 'unknown_run',
        message: expect.stringContaining('The start was withdrawn before it ran.'),
        start,
      },
    },
  });
  expect(await s.wait(s.first)).toEqual({
    code: 2,
    document: { ok: false, runId: s.first, action: 'wait', start, refusal: missing },
  });
  expect((await s.inspect(s.first)).document).toMatchObject({
    startId: s.first,
    start: { status: 'withdrawn' },
  });
});

test('a start that was sent back is refused to another chat project like an unknown id', async () => {
  const s = await queuedBehindARun();
  await s.sendBack(s.first);
  const refusalOf = async (id: string) => {
    const { code, document } = await s.wait(id);
    expect(code).toBe(2);
    return JSON.stringify(document).replaceAll(id, '<id>');
  };
  scopeSpy.mockReturnValue(crypto.randomUUID());
  expect(await refusalOf(s.first)).toBe(await refusalOf(crypto.randomUUID()));
  scopeSpy.mockReturnValue(s.codebaseId);
  expect(await s.wait(s.first)).toMatchObject({
    code: 3,
    document: { observedStatus: 'pending' },
  });
});

test('start inspect never presents the blocking run as the start own run (queued or sent back and admitted)', async () => {
  const s = await queuedBehindARun();

  // Case 1: queued start has no run of its own; the run it queued behind is named as the blocker.
  const queued = (await s.inspect(s.first)).document;
  expect(queued).toMatchObject({
    startId: s.first,
    request: { blocker: { kind: 'run', id: s.holder }, blockerRunStatus: 'pending' },
    start: { status: 'queued', requestId: s.first },
    run: null,
    blockingRun: {
      id: s.holder,
      status: 'pending',
      inspectCommand: `archon workflow get ${s.holder}`,
      recovery: {
        abandonCommand: `archon workflow abandon --run ${s.holder}`,
      },
    },
  });
  expect(
    String((queued.blockingRun as { recovery?: { prerequisite?: string } })?.recovery?.prerequisite)
  ).toContain('blocking run');

  // Case 2: sent back, holder completes, and start is admitted under its own id.
  // `run` must name the start's own pending run, never the completed blocker run.
  await s.sendBack(s.first);
  await s.freeSlot();
  await s.drain();
  const admittedRunId = await s.requestOf(s.receiptId);
  expect(admittedRunId).toBe(s.first);

  const admitted = (await s.inspect(s.first)).document;
  expect(admitted).toMatchObject({
    startId: s.first,
    // Prepared again once the slot was free, it queued behind nothing.
    request: { status: 'admitted', blocker: null },
    start: { status: 'admitted', runId: admittedRunId },
    run: {
      id: admittedRunId,
      status: 'pending',
      inspectCommand: `archon workflow get ${admittedRunId}`,
    },
    blockingRun: null,
  });
});

test('a start prepared by an older binary under another id runs by the id it was recorded with too', async () => {
  const s = await queuedBehindARun();
  await s.freeSlot();
  await s.drain();
  const recorded = crypto.randomUUID();
  await getDatabase().query(
    'UPDATE remote_agent_start_receipt_bindings SET start_id = $1 WHERE receipt_id = $2',
    [recorded, s.receiptId]
  );
  const named = { startId: s.first, start: { status: 'admitted', runId: s.first } };
  for (const id of [recorded, s.first]) expect((await s.inspect(id)).document).toMatchObject(named);
  await s.execute(recorded);
  expect((await s.store.getWorkflowRun(s.first))?.status).toBe('completed');
});
