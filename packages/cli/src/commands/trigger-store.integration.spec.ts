// @archon-test-isolated
// @archon-test-windows
import { runProject } from '@archon/workflows/attention-queue';
import { watchAttentionQueue } from '@archon/workflows/attention-watch';
import {
  attentionWatchReader,
  type ClassifiedAttentionStreamLine,
} from '@archon/workflows/attention-needs';
import {
  emitWorkflowNotice,
  WORKFLOW_NOTICE_LIMITS,
  workflowNoticeSchema,
} from '@archon/workflows/workflow-notice';
import { workflowAttentionCommand } from './workflow-attention';
import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { getLogLevel, setLogLevel } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import * as connection from '@archon/core/db/connection';
import { SqliteAdapter, sqliteDialect } from '@archon/core/db/adapters/sqlite';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { ResourceStartDrainError } from '@archon/core/workflows/resource-start-drain-error';
import {
  drainResourceStartHost,
  startAdmittedResourceStart,
} from '@archon/core/workflows/resource-start-host';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { SourceReceiptDigestConflictError } from '@archon/workflows/resource-start-store';
import {
  OPERATOR_START_BINDING_ID,
  type ResourceStartBindingIntent,
  type ResourceStartIntent,
  type SourceReceiptAcceptance,
  type PreparedWorkflowLaunch,
} from '@archon/workflows/schemas/resource-start';
import { START_PROVIDERS_METADATA_KEY } from '@archon/workflows/schemas/prepared-launch';
import { deadlineWaitCursor } from '@archon/workflows/store';
import { captureStreams } from '../test-support/command';
import {
  acceptance,
  lastDocument,
  NO_RUN,
  noDispatch,
  type PrintedReceipt,
  printedJson,
  triggerStoreFixtures,
} from '../test-support/trigger-store-fixture';
import { startCommand } from './start';
import { drainHost, triggerCommand } from './trigger';
import { PREPARATION_WAIT } from '../utils/preparation-retries';
import { awaitOthersPreparation, drainReceipt } from './trigger-receipt';
import { followStartedRun } from './workflow-run-follow';
import { answerStart } from '@archon/core/operations/start-read-back';
import { keptMessageRetry } from '@archon/core/workflows/kept-message-retry';
import { retryRefusedStart } from '@archon/core/workflows/retry-start';
import { operatorOperationCommand } from './operator-operations';
import { routeContext } from '../test-support/cli-route';
import { operationOf } from '../routes/operator-operations';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { recoverPreparationCommand, withdrawCommand } from '@archon/workflows/start-commands';
import { getRun } from '../test-support/get-run';
import { createFileWorkflowStore } from '@archon/workflows/file-store';

// The trigger store and `trigger fire`: admission, receipts, preparation and what the commands
// report. Runs through the engine are in trigger-execution.integration.spec.ts, and a start
// read from the base branch is in trigger-base-branch.integration.spec.ts.
const tempRoots = trackTempRoots();
const { hostForTest, fireFixture } = triggerStoreFixtures(tempRoots);

function launch(codebaseId: string): PreparedWorkflowLaunch {
  const id = randomUUID();
  return {
    version: 2,
    run: { id, workflow_name: 'portable', codebase_id: codebaseId, user_message: '', metadata: {} },
    execution: { cwd: '/portable', conversationId: id, isolation: { kind: 'in-place' } },
  };
}

test('admission preserves FIFO, skips overlap, deduplicates receipts and fences preparation', async () => {
  let root = '';
  const host = await hostForTest({ onRoot: path => (root = path) });
  const store = host.deps.store;
  const codebase = await host.records.codebases.createCodebase({
    name: 'portable',
    default_cwd: '/portable',
  });
  const first = launch(codebase.id),
    second = launch(codebase.id),
    third = launch(codebase.id),
    skip = launch(codebase.id);
  const intent = (
    prepared: PreparedWorkflowLaunch,
    overlap: 'queue' | 'skip' = 'queue'
  ): import('@archon/workflows/schemas/resource-start').ResourceStartIntent => ({
    resource: 'one',
    capacity: 1,
    hostId: 'host',
    overlap,
    launch: prepared,
  });
  const decisions = await Promise.all([
    store.admitResourceStart(intent(first)),
    store.admitResourceStart(intent(second)),
    store.admitResourceStart(intent(third)),
  ]);
  expect(decisions.map(item => item.status)).toEqual(['admitted', 'queued', 'queued']);
  // The fixture's store is the real file store: the queue is on disk for another opening.
  expect(
    await (await createFileWorkflowStore({ root })).getResourceStartRequest(second.run.id)
  ).toMatchObject({ status: 'queued' });
  expect(await store.admitResourceStart(intent(skip, 'skip'))).toMatchObject({ status: 'skipped' });
  expect(await store.getWorkflowRun(second.run.id)).toBeNull();
  expect(await store.getWorkflowRun(skip.run.id)).toBeNull();
  await store.claimPendingWorkflowRun(first.run.id);
  await store.completeWorkflowRun(first.run.id, { duration_ms: 1 });
  expect(await store.drainResourceStarts({ hostId: 'another', resource: 'one' })).toEqual([]);
  expect(await store.drainResourceStarts({ hostId: 'host', resource: 'one' })).toEqual([
    { status: 'admitted', requestId: second.run.id, runId: second.run.id },
  ]);
  expect(await store.withdrawQueuedResourceStart(third.run.id)).toMatchObject({
    launch: { run: { id: third.run.id } },
  });
  expect(await store.withdrawQueuedResourceStart(third.run.id)).toMatchObject({
    status: 'withdrawn',
  });
  expect(await store.withdrawQueuedResourceStart(second.run.id)).toMatchObject({
    status: 'admitted',
  });
  const binding: ResourceStartBindingIntent = {
    bindingId: 'binding',
    bindingRevision: 'frozen',
    hostId: 'host',
    runAsUserId: randomUUID(),
    resource: 'two',
    capacity: 1,
    overlap: 'queue',
    launch: {
      cwd: '/portable',
      workflowName: 'portable',
      inputs: {},
      isolation: { kind: 'in-place' },
    },
  };
  const receipt = acceptance(binding, 'delivery');
  expect(await store.acceptStartReceipt(receipt)).toEqual({
    receiptId: receipt.receipt.id,
    replay: false,
  });
  expect(
    await store.acceptStartReceipt({
      ...receipt,
      receipt: { ...receipt.receipt, id: randomUUID() },
    })
  ).toEqual({ receiptId: receipt.receipt.id, replay: true });
  expect(
    await store
      .acceptStartReceipt({
        ...receipt,
        receipt: { ...receipt.receipt, contentDigest: 'conflict' },
      })
      .catch((error: unknown) => error)
  ).toBeInstanceOf(SourceReceiptDigestConflictError);
  const owner = { receiptId: receipt.receipt.id, bindingId: binding.bindingId, ownerId: 'owner' };
  expect(
    await Promise.all([
      store.claimStartBindingPreparation(owner),
      store.claimStartBindingPreparation({ ...owner, ownerId: 'loser' }),
    ])
  ).toEqual([true, false]);
  expect(
    await store.completeStartBindingPreparation({
      ...owner,
      ownerId: 'loser',
      launch: launch(codebase.id),
    })
  ).toBeNull();
  expect(await store.resetStartBindingPreparation({ ...owner, ownerId: 'loser' })).toBe(false);
  expect(await store.resetStartBindingPreparation(owner)).toBe(true);
  expect(await store.claimStartBindingPreparation(owner)).toBe(true);
  const prepared = launch(codebase.id);
  expect(await store.completeStartBindingPreparation({ ...owner, launch: prepared })).toEqual({
    status: 'queued',
    requestId: prepared.run.id,
    blocker: { kind: 'run', id: second.run.id },
  });
  expect((await store.getStartReceipt(owner.receiptId))?.bindings[0]).toMatchObject({
    status: 'complete',
    intent: binding,
    requestStatus: 'queued',
  });
  expect(await store.getWorkflowRun(prepared.run.id)).toBeNull();
  expect(await store.drainResourceStarts({ hostId: 'host', resource: 'two' })).toEqual([]);
  await store.claimPendingWorkflowRun(second.run.id);
  await store.completeWorkflowRun(second.run.id, { duration_ms: 1 });
  expect(await store.drainResourceStarts({ hostId: 'host', resource: 'two' })).toEqual([
    {
      status: 'admitted',
      requestId: prepared.run.id,
      runId: prepared.run.id,
    },
  ]);
  expect((await store.getStartReceipt(owner.receiptId))?.bindings[0]).toMatchObject({
    status: 'complete',
    intent: binding,
    requestStatus: 'admitted',
  });
});

/**
 * Run a repair command as attention and `start inspect` print it: parsed with the CLI's own
 * options, routed to the operation its words and flags select, and run over `host`, so the
 * printed spelling and the operation's CLI address cannot drift apart.
 */
async function runPrinted(
  host: WorkflowHost,
  command: string
): Promise<{ exitCode: number; printed: Record<string, unknown> }> {
  const ctx = routeContext(process.cwd(), command.split(' ').slice(1));
  const name = operationOf(operatorDeclarations, ctx.positionals, ctx.values);
  if (name === undefined) throw new Error(`No operation serves '${command}'`);
  // Silent, as the CLI makes every --json command, so a log line cannot reach the payload.
  const level = getLogLevel();
  setLogLevel('silent');
  const { value, stdout } = await captureStreams(() =>
    operatorOperationCommand(host, name, { ...ctx.values, json: undefined }, true, process.env)
  ).finally(() => setLogLevel(level));
  return { exitCode: value, printed: JSON.parse(stdout) as Record<string, unknown> };
}

test('start withdraw removes queued recorded source and preserves admitted source', async () => {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-withdraw-')));
  const host = await hostForTest();
  const store = host.deps.store;
  const codebase = await host.records.codebases.createCodebase({
    name: 'portable',
    default_cwd: root,
  });
  const requests: PreparedWorkflowLaunch[] = [];
  for (const name of ['admitted', 'queued']) {
    const sourceRoot = join(root, name);
    await mkdir(sourceRoot);
    await writeFile(join(sourceRoot, 'workflow.yaml'), 'frozen source');
    const prepared = launch(codebase.id);
    prepared.run.metadata = {
      workflow_source: {
        version: 1,
        root: sourceRoot,
        origin: root,
        captured_at: new Date().toISOString(),
        digest: 'frozen',
        file_count: 1,
        byte_count: 13,
      },
    };
    expect(
      await store.admitResourceStart({
        resource: 'one',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: prepared,
      })
    ).toMatchObject({ status: name });
    requests.push(prepared);
  }
  const [admitted, queued] = requests;
  expect(await runPrinted(host, withdrawCommand({ startId: admitted.run.id }))).toEqual({
    exitCode: 2,
    printed: { ok: false, refusal: { code: 'not_queued', message: expect.any(String) } },
  });
  expect((await store.getResourceStartRequest(admitted.run.id))?.status).toBe('admitted');
  expect(await readFile(join(root, 'admitted', 'workflow.yaml'), 'utf8')).toBe('frozen source');

  expect(await runPrinted(host, withdrawCommand({ startId: queued.run.id }))).toEqual({
    exitCode: 0,
    printed: { ok: true, startId: queued.run.id, requestId: queued.run.id, source: 'released' },
  });
  expect((await store.getResourceStartRequest(queued.run.id))?.status).toBe('withdrawn');
  await expect(stat(join(root, 'queued'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('start withdraw succeeds when the queued request has an unsupported blocker status', async () => {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-withdraw-status-')));
  const db = new SqliteAdapter(join(root, 'store.db'));
  const spies = [
    spyOn(connection, 'getDatabase').mockReturnValue(db),
    spyOn(connection, 'getDialect').mockReturnValue(sqliteDialect),
    spyOn(connection, 'getDatabaseType').mockReturnValue('sqlite'),
  ];
  try {
    const store = createWorkflowStore();
    const host = await hostForTest({ store });
    const codebaseId = randomUUID();
    await db.query(
      "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'test', $2)",
      [codebaseId, root]
    );
    const owner = launch(codebaseId);
    const queued = launch(codebaseId);
    for (const prepared of [owner, queued]) {
      await store.admitResourceStart({
        resource: 'one',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: prepared,
      });
    }
    await db.query('UPDATE remote_agent_workflow_runs SET status = $1 WHERE id = $2', [
      'unexpected',
      owner.run.id,
    ]);
    await expect(store.getResourceStartRequest(queued.run.id)).rejects.toThrow(
      `Unsupported workflow run status for run ${owner.run.id}: "unexpected"`
    );

    expect((await runPrinted(host, withdrawCommand({ startId: queued.run.id }))).exitCode).toBe(0);

    expect(
      (
        await db.query('SELECT status FROM remote_agent_resource_start_requests WHERE id = $1', [
          queued.run.id,
        ])
      ).rows
    ).toEqual([{ status: 'withdrawn' }]);
    expect(
      (
        await db.query('SELECT status FROM remote_agent_workflow_runs WHERE id = $1', [
          owner.run.id,
        ])
      ).rows
    ).toEqual([{ status: 'unexpected' }]);
  } finally {
    for (const spy of spies) spy.mockRestore();
    await db.close();
  }
});

test('start withdraw withdraws a queued request whose launch does not read, and says so', async () => {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-withdraw-unreadable-')));
  const db = new SqliteAdapter(join(root, 'store.db'));
  const spies = [
    spyOn(connection, 'getDatabase').mockReturnValue(db),
    spyOn(connection, 'getDialect').mockReturnValue(sqliteDialect),
    spyOn(connection, 'getDatabaseType').mockReturnValue('sqlite'),
  ];
  try {
    const store = createWorkflowStore();
    const host = await hostForTest({ store });
    const codebaseId = randomUUID();
    await db.query(
      "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'test', $2)",
      [codebaseId, root]
    );
    const [admitted, queued] = [launch(codebaseId), launch(codebaseId)];
    for (const prepared of [admitted, queued])
      await store.admitResourceStart({
        resource: 'one',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: prepared,
      });
    await db.query("UPDATE remote_agent_resource_start_requests SET launch = '{' WHERE id = $1", [
      queued.run.id,
    ]);

    expect(await runPrinted(host, withdrawCommand({ startId: queued.run.id }))).toEqual({
      exitCode: 0,
      printed: {
        ok: true,
        startId: queued.run.id,
        requestId: queued.run.id,
        source: 'unreadable_launch',
      },
    });
    expect(
      (
        await db.query('SELECT status FROM remote_agent_resource_start_requests WHERE id = $1', [
          queued.run.id,
        ])
      ).rows
    ).toEqual([{ status: 'withdrawn' }]);
  } finally {
    for (const spy of spies) spy.mockRestore();
    await db.close();
  }
});

test('trigger preparation recovery requires confirmation and the recorded owner before releasing it', async () => {
  const host = await hostForTest();
  const store = host.deps.store;
  const binding: ResourceStartBindingIntent = {
    bindingId: 'binding',
    bindingRevision: 'frozen',
    hostId: 'host',
    runAsUserId: randomUUID(),
    resource: 'one',
    capacity: 1,
    overlap: 'queue',
    launch: {
      cwd: '/portable',
      workflowName: 'portable',
      inputs: {},
      isolation: { kind: 'in-place' },
    },
  };
  const receipt = acceptance(binding, 'recovery');
  await store.acceptStartReceipt(receipt);
  const owner = { receiptId: receipt.receipt.id, bindingId: binding.bindingId, ownerId: 'owner' };
  expect(await store.claimStartBindingPreparation(owner)).toBe(true);
  const claimed = await store.getStartReceipt(owner.receiptId);
  const printed = recoverPreparationCommand({ startId: null, ...owner }, owner.ownerId);
  const nextOwner = { ...owner, ownerId: 'next-owner' };

  // Without --yes nothing is reset.
  const unconfirmed = await runPrinted(host, printed.replace(' --yes', ''));
  expect(unconfirmed).toMatchObject({
    exitCode: 1,
    printed: { ok: false, error: expect.stringContaining('Missing --yes.') },
  });
  // A different owner than the one recorded resets nothing either.
  const stale = await runPrinted(host, printed.replace('--owner owner', '--owner someone-else'));
  expect(stale.printed).toMatchObject({ ok: false, refusal: { code: 'owner_changed' } });
  expect(await store.getStartReceipt(owner.receiptId)).toEqual(claimed);
  expect(await store.claimStartBindingPreparation(nextOwner)).toBe(false);

  expect(await runPrinted(host, printed)).toEqual({
    exitCode: 0,
    printed: {
      ok: true,
      startId: claimed?.bindings[0]?.startId,
      receiptId: owner.receiptId,
      bindingId: owner.bindingId,
    },
  });
  expect(await store.claimStartBindingPreparation(nextOwner)).toBe(true);
  expect((await store.getStartReceipt(owner.receiptId))?.bindings[0]).toMatchObject({
    status: 'preparing',
    ownerId: nextOwner.ownerId,
  });
});

// The limit rule itself is tested on the database store (resource-starts.integration.test.ts);
// this proves the file store applies the same validator.
test('receipt inspection rejects an invalid limit through the file store', async () => {
  const store = (await hostForTest()).deps.store;
  await expect(store.listStartReceipts(1001)).rejects.toThrow('Receipt limit');
  expect(await store.listStartReceipts(1000)).toEqual([]);
});

test('trigger list shows a refused binding with its forge refusal and omits the others', async () => {
  const host = await hostForTest();
  const binding = (bindingId: string): ResourceStartBindingIntent => ({
    bindingId,
    bindingRevision: null,
    hostId: 'host',
    runAsUserId: 'operator',
    resource: 'portable',
    capacity: 1,
    overlap: 'queue',
    launch: {
      cwd: '/portable',
      workflowName: 'portable',
      inputs: {},
      isolation: { kind: 'in-place' },
    },
  });
  const accepted: SourceReceiptAcceptance = {
    ...acceptance(binding('refused'), 'listed'),
    outcome: 'matched',
    bindings: [binding('refused'), binding('waiting')],
  };
  await host.deps.store.acceptStartReceipt(accepted);
  const identity = { receiptId: accepted.receipt.id, bindingId: 'refused', ownerId: 'owner' };
  const forgeRefusal = {
    pack: 'sdlc',
    failures: [
      { remote: 'origin', reason: 'no_credential', message: 'no token', remedy: 'Log in.' },
    ],
  };
  expect(await host.deps.store.claimStartBindingPreparation(identity)).toBe(true);
  expect(
    await host.deps.store.failStartBindingPreparation({
      ...identity,
      error: 'launch_preparation_failed',
      forgeRefusal,
    })
  ).toBe(true);
  const startId = (await host.deps.store.getStartReceipt(accepted.receipt.id))?.bindings[0]
    ?.startId;
  expect(await listedRefusals(host)).toEqual([
    {
      startId,
      bindingId: 'refused',
      status: 'rejected',
      error: 'launch_preparation_failed',
      forgeRefusal,
      refusal: null,
      // A fire records its start, so a retry can start it again.
      retry: `archon start retry --start ${startId}`,
      retriedBy: null,
    },
  ]);
});

/** The `refusedBindings` of the one receipt `trigger list` prints. */
async function listedRefusals(host: WorkflowHost): Promise<unknown> {
  const { stdout } = await captureStreams(() => triggerCommand(host, 'list', [], {}));
  const [listed] = JSON.parse(stdout) as { refusedBindings: unknown }[];
  return listed?.refusedBindings;
}

test('trigger list shows the typed refusal a database store recorded beside its error', async () => {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-list-refusal-')));
  const db = new SqliteAdapter(join(root, 'store.db'));
  const spies = [
    spyOn(connection, 'getDatabase').mockReturnValue(db),
    spyOn(connection, 'getDialect').mockReturnValue(sqliteDialect),
    spyOn(connection, 'getDatabaseType').mockReturnValue('sqlite'),
  ];
  try {
    const host = await hostForTest({ store: createWorkflowStore() });
    const binding: ResourceStartBindingIntent = {
      bindingId: 'refused',
      bindingRevision: null,
      hostId: 'host',
      runAsUserId: 'operator',
      resource: 'one',
      capacity: 1,
      overlap: 'queue',
      launch: { cwd: root, workflowName: 'build', inputs: {}, isolation: { kind: 'in-place' } },
    };
    const accepted = acceptance(binding, 'typed');
    await host.deps.store.acceptStartReceipt(accepted);
    const identity = { receiptId: accepted.receipt.id, bindingId: 'refused', ownerId: 'owner' };
    expect(await host.deps.store.claimStartBindingPreparation(identity)).toBe(true);
    expect(
      await host.deps.store.failStartBindingPreparation({
        ...identity,
        error: 'launch_preparation_failed',
        refusal: 'no_default_provider',
      })
    ).toBe(true);
    const startId = (await host.deps.store.getStartReceipt(accepted.receipt.id))?.bindings[0]
      ?.startId;
    expect(await listedRefusals(host)).toEqual([
      {
        startId,
        bindingId: 'refused',
        status: 'rejected',
        error: 'launch_preparation_failed',
        forgeRefusal: null,
        refusal: { reason: 'no_default_provider' },
        retry: `archon start retry --start ${startId}`,
        retriedBy: null,
      },
    ]);
  } finally {
    for (const spy of spies) spy.mockRestore();
    await db.close();
  }
});

test('trigger list names the run limit on a receipt whose queued start only the limit holds', async () => {
  const host = await hostForTest();
  const accepted = acceptance(
    {
      bindingId: 'queued',
      bindingRevision: null,
      hostId: 'host',
      runAsUserId: 'operator',
      resource: 'portable',
      capacity: 1,
      overlap: 'queue',
      launch: {
        cwd: '/portable',
        workflowName: 'portable',
        inputs: {},
        isolation: { kind: 'in-place' },
      },
    },
    'limited'
  );
  await host.deps.store.acceptStartReceipt(accepted);
  // The file store keeps no run limit; stand in for one with a start queued under it,
  // or admitted by a drain after the limit was read (`admittedSince`).
  let admittedSince = false;
  const read = host.deps.store.getStartReceipt.bind(host.deps.store);
  host.deps.store.getStartReceipt = async id => {
    const receipt = await read(id);
    return (
      receipt && {
        ...receipt,
        bindings: receipt.bindings.map(binding => ({
          ...binding,
          ...(admittedSince
            ? {
                requestStatus: 'admitted' as const,
                disposition: {
                  status: 'admitted' as const,
                  requestId: 'queued-request',
                  runId: 'queued-request',
                },
              }
            : {
                requestStatus: 'queued' as const,
                disposition: {
                  status: 'queued' as const,
                  requestId: 'queued-request',
                  blocker: { kind: 'run' as const, id: 'holder' },
                },
              }),
        })),
      }
    );
  };
  for (const [waiting, admitted, listed] of [
    [['queued-request'], false, { limit: 1, live: 1 }],
    [['another-request'], false, null],
    [['queued-request'], true, null],
  ] as const) {
    host.deps.store.getRunLimit = async () => ({ limit: 1, live: 1, waiting });
    admittedSince = admitted;
    const { stdout } = await captureStreams(() => triggerCommand(host, 'list', [], {}));
    const [receipt] = JSON.parse(stdout) as { runLimit: unknown }[];
    expect(receipt?.runLimit).toEqual(listed);
  }
});

/** Runs `fire` with stdout and stderr captured: the receipt it printed, and its stderr. */
async function captureFire(
  run: () => Promise<unknown>
): Promise<{ printed: PrintedReceipt; stderr: string }> {
  const { stdout, stderr } = await captureStreams(run);
  return { printed: lastDocument(stdout) as PrintedReceipt, stderr };
}

test('fire reports the disposition of its binding when another process prepares it', async () => {
  const { host, configPath, restore } = await fireFixture();
  const store = host.deps.store;
  const accept = store.acceptStartReceipt.bind(store);
  const claim = store.claimStartBindingPreparation.bind(store);
  const read = store.getStartReceipt.bind(store);
  // Another process's drain claims the binding the moment it is accepted, and holds it
  // until this fire has drained and gone back to read its receipt.
  let claimed!: () => void;
  const claimedByOther = new Promise<void>(resolve => (claimed = resolve));
  let release!: () => void;
  const released = new Promise<void>(resolve => (release = resolve));
  let otherDrain: Promise<void> | undefined;
  let readsAfterClaim = 0;
  store.acceptStartReceipt = async input => {
    const accepted = await accept(input);
    otherDrain = drainHost(host, 'host', noDispatch);
    await claimedByOther;
    return accepted;
  };
  store.claimStartBindingPreparation = async input => {
    const won = await claim(input);
    if (won) {
      claimed();
      await released;
    }
    return won;
  };
  store.getStartReceipt = async id => {
    // The first read is the fire's own before its drain; the second comes after it.
    if (otherDrain && ++readsAfterClaim === 2) release();
    return read(id);
  };
  try {
    const { printed } = await captureFire(() =>
      triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath },
        { dispatch: noDispatch, env: NO_RUN }
      )
    );
    await otherDrain;
    const [binding] = printed.bindings;
    expect(binding?.status).toBe('complete');
    expect(binding?.disposition?.requestId).toEqual(expect.any(String));
    expect(binding?.disposition?.status).toBe(binding?.requestStatus ?? 'missing');
  } finally {
    release();
    restore();
  }
});

test('fire exits 0 naming the owner when another process holds preparation past the wait', async () => {
  const { host, configPath, restore } = await fireFixture();
  const store = host.deps.store;
  const accept = store.acceptStartReceipt.bind(store);
  store.acceptStartReceipt = async input => {
    const accepted = await accept(input);
    await store.claimStartBindingPreparation({
      receiptId: accepted.receiptId,
      bindingId: 'fired',
      ownerId: 'stuck',
    });
    return accepted;
  };
  try {
    const { printed, stderr } = await captureFire(() =>
      triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath },
        {
          dispatch: noDispatch,
          env: NO_RUN,
          preparationWait: { intervalMs: 5, timeoutMs: 50 },
        }
      )
    );
    expect(printed.bindings[0]).toMatchObject({ status: 'preparing', ownerId: 'stuck' });
    const [binding] = (await store.getStartReceipt(printed.id))?.bindings ?? [];
    expect(stderr).toContain(`recover-preparation --start ${binding?.startId} --owner stuck --yes`);
    expect(binding?.status).toBe('preparing');
  } finally {
    restore();
  }
});

test("fire fails when another process's preparation of its binding fails", async () => {
  const { host, configPath, restore } = await fireFixture();
  const store = host.deps.store;
  const accept = store.acceptStartReceipt.bind(store);
  store.acceptStartReceipt = async input => {
    const accepted = await accept(input);
    const identity = { receiptId: accepted.receiptId, bindingId: 'fired', ownerId: 'other' };
    await store.claimStartBindingPreparation(identity);
    await store.failStartBindingPreparation({
      ...identity,
      error: 'launch_preparation_failed',
    });
    return accepted;
  };
  try {
    await expect(
      triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath },
        { dispatch: noDispatch, env: NO_RUN }
      )
    ).rejects.toThrow('was refused, so nothing runs');
  } finally {
    restore();
  }
});

test('fire reports why preparation refused, and the receipt keeps the stage with what failed', async () => {
  const { host, configPath, inputsPath, restore } = await fireFixture();
  await writeFile(inputsPath, JSON.stringify({ order_id: 'from-the-event' }));
  try {
    const failure = await triggerCommand(
      host,
      'fire',
      [],
      { binding: configPath, inputs: inputsPath },
      { dispatch: noDispatch, env: NO_RUN }
    ).then(
      () => undefined,
      (error: unknown) => error as Error
    );
    expect(failure?.message).toContain(
      "Workflow 'portable' declares no inputs; a trigger cannot pass event-mapped input 'order_id'"
    );
    const [receipt] = await host.deps.store.listStartReceipts(10);
    const stored = await host.deps.store.getStartReceipt(receipt.id);
    expect(stored?.bindings[0]).toMatchObject({
      status: 'rejected',
      error: 'launch_preparation_failed',
      refusal: {
        reason: 'launch_preparation_failed',
        problem: expect.stringContaining('declares no inputs'),
      },
    });
  } finally {
    restore();
  }
});

test('fire says its start was refused and how to retry it, then the reason and its fix', async () => {
  const { host, configPath, restore } = await fireFixture();
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.binding.launch.workflowName = 'missing';
  await writeFile(configPath, JSON.stringify(config));
  try {
    const failure = await triggerCommand(
      host,
      'fire',
      [],
      { binding: configPath },
      { dispatch: noDispatch, env: NO_RUN }
    ).then(
      () => undefined,
      (error: unknown) => error as Error
    );
    const [receipt] = await host.deps.store.listStartReceipts(10);
    const startId = (await host.deps.store.getStartReceipt(receipt.id))?.bindings[0]?.startId;
    expect(failure?.message).toContain(`Start ${startId} was refused, so nothing runs.`);
    expect(failure?.message).toContain(`archon start retry --start ${startId}`);
    // The cause comes last, with the file that names the workflow and its fix.
    expect(failure?.message).toContain(
      `\n  The cause: workflow 'missing' is not in this project; its binding is ${configPath}; fix: `
    );
  } finally {
    restore();
  }
});

test('fire redacts credential values from the refusal it prints', async () => {
  const { host, configPath, inputsPath, restore } = await fireFixture();
  // The refusal names the offending input, so a credential-valued name reaches the message.
  const secret = 'sk-test-credential-value-123';
  await writeFile(inputsPath, JSON.stringify({ [secret]: 'x' }));
  process.env.TRIGGER_TEST_API_TOKEN = secret;
  try {
    const failure = await triggerCommand(
      host,
      'fire',
      [],
      { binding: configPath, inputs: inputsPath },
      { dispatch: noDispatch, env: NO_RUN }
    ).then(
      () => undefined,
      (error: unknown) => error as Error
    );
    expect(failure?.message).toContain('declares no inputs');
    expect(failure?.message).not.toContain(secret);
    expect(failure?.message).toContain('[REDACTED]');
    // What the refusal stores is masked the same way.
    const [receipt] = await host.deps.store.listStartReceipts(10);
    const stored = await host.deps.store.getStartReceipt(receipt.id);
    expect(stored?.bindings[0]?.refusal?.problem).toContain("input '[REDACTED]'");
  } finally {
    delete process.env.TRIGGER_TEST_API_TOKEN;
    restore();
  }
});

test("fire does not blame its receipt for another binding's preparation failure", async () => {
  const { host, userId, project, configPath, restore } = await fireFixture();
  // A different receipt already pending on the same host whose preparation will fail.
  await host.deps.store.acceptStartReceipt(
    acceptance(
      {
        bindingId: 'other',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: userId,
        resource: 'other-resource',
        capacity: 1,
        overlap: 'queue',
        launch: {
          cwd: project,
          workflowName: 'portable',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
        eventInputs: { order_id: 'from-the-event' },
      },
      'other'
    )
  );
  try {
    // The fired binding prepares and admits; only the other one fails.
    const { stderr } = await captureStreams(() =>
      triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath },
        { dispatch: noDispatch, env: NO_RUN }
      )
    );
    expect(stderr).toContain("cannot pass event-mapped input 'order_id'");
    const receipts = await host.deps.store.listStartReceipts(10);
    const fired = receipts.find(receipt => receipt.sourceInstanceId === 'timer');
    const stored = fired ? await host.deps.store.getStartReceipt(fired.id) : undefined;
    expect(stored?.bindings[0]?.status).not.toBe('rejected');
  } finally {
    restore();
  }
});

test.each([true, false])(
  'fire reports damaged older queued work without failing its receipt (attributed: %s)',
  async attributed => {
    const { host, project, configPath, stateRoot, restore } = await fireFixture(true);
    const store = host.deps.store;
    const codebase = await host.records.codebases.findCodebaseByDefaultCwd(project);
    if (!codebase) throw new Error('Expected registered project');
    const holder = launch(codebase.id);
    holder.execution.cwd = project;
    await store.admitResourceStart({
      resource: 'portable',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: holder,
    });
    try {
      await captureStreams(() =>
        triggerCommand(
          host,
          'fire',
          [],
          { binding: configPath },
          { dispatch: noDispatch, env: NO_RUN }
        )
      );
      const [older] = await store.listStartReceipts(10);
      if (!older) throw new Error('Expected older receipt');
      const [request] = await store.listQueuedResourceStartsForHost('host');
      if (!request || 'error' in request) throw new Error('Expected queued request');
      expect(request.status).toBe('queued');
      const documentPath = (kind: string, id: string) =>
        join(stateRoot, 'resource', kind, `${createHash('sha256').update(id).digest('hex')}.json`);
      const path = documentPath('requests', request.id);
      const row = JSON.parse(await readFile(path, 'utf8'));
      row.launch = {};
      await writeFile(path, JSON.stringify(row));
      if (!attributed) await unlink(documentPath('receipts', older.id));
      const [inspection] = await store.listQueuedResourceStartsForHost('host');
      if (!inspection || !('error' in inspection)) throw new Error('Expected inspection failure');
      expect(inspection.receiptId).toBe(attributed ? older.id : undefined);
      await store.claimPendingWorkflowRun(holder.run.id);
      await store.completeWorkflowRun(holder.run.id, { duration_ms: 1 });
      const config = JSON.parse(await readFile(configPath, 'utf8'));
      config.binding.resource = 'independent';
      await writeFile(configPath, JSON.stringify(config));
      const started: string[] = [];
      const { printed, stderr } = await captureFire(() =>
        triggerCommand(
          host,
          'fire',
          [],
          { binding: configPath },
          {
            dispatch: async requestId => {
              started.push(requestId);
              return null;
            },
            env: NO_RUN,
          }
        )
      );
      expect(started).toHaveLength(1);
      expect(await store.getWorkflowRun(started[0]!)).toMatchObject({ status: 'pending' });
      expect(printed.id).not.toBe(older.id);
      expect(printed.bindings[0]?.requestStatus).toBe('admitted');
      expect(stderr).toContain(request.id);
      const drained = await captureStreams(() =>
        triggerCommand(host, 'drain', [], { host: 'host' }, { dispatch: noDispatch })
      );
      expect(drained.value).toBe(1);
      expect(drained.stderr).toContain(
        `The drain of host host failed: Queued request '${request.id}' is invalid; withdraw it: archon start withdraw --start ${request.id}`
      );
    } finally {
      restore();
    }
  }
);

/** Accepts a start whose preparation is refused: its workflow is not in the project. */
async function acceptRefusedStart(
  { host, project, userId }: Awaited<ReturnType<typeof fireFixture>>,
  bindingId: string
): Promise<{ receiptId: string; bindingId: string }> {
  const accepted = acceptance(
    {
      bindingId,
      bindingRevision: null,
      hostId: 'host',
      runAsUserId: userId,
      resource: bindingId,
      capacity: 1,
      overlap: 'queue',
      launch: {
        cwd: project,
        workflowName: 'missing',
        inputs: {},
        isolation: { kind: 'in-place' },
      },
    },
    bindingId
  );
  await host.deps.store.acceptStartReceipt(accepted);
  return { receiptId: accepted.receipt.id, bindingId };
}

const drainFixtureHost = (host: WorkflowHost) =>
  captureStreams(() =>
    triggerCommand(host, 'drain', [], { host: 'host' }, { dispatch: noDispatch })
  );

test('trigger drain names each start it refused with the command that starts it again', async () => {
  const fixture = await fireFixture();
  try {
    const refused = [
      await acceptRefusedStart(fixture, 'one'),
      await acceptRefusedStart(fixture, 'two'),
    ];
    const first = await drainFixtureHost(fixture.host);
    expect(first.value).toBe(1);
    for (const { receiptId, bindingId } of refused) {
      expect(first.stderr).toContain(`(binding ${bindingId}) was refused:`);
      expect(first.stderr).toContain(
        `archon start retry --start ${(await fixture.host.deps.store.getStartReceipt(receiptId))?.bindings.find(made => made.bindingId === bindingId)?.startId}`
      );
    }
    expect(first.stderr).toContain("workflow 'missing' is not in this project");
    expect(first.stderr).not.toContain('trigger drain');
    const report = lastDocument(first.stdout);
    expect(report).toMatchObject({ hostId: 'host', drained: true });
    expect(report).not.toHaveProperty('error');
    expect(report.refusedStarts).toHaveLength(2);
    expect(report.refusedStarts).toEqual(
      expect.arrayContaining(refused.map(start => expect.objectContaining(start)))
    );
    // Each is reported once: the next drain has nothing to prepare.
    const second = await drainFixtureHost(fixture.host);
    expect(second.value).toBeUndefined();
    expect(lastDocument(second.stdout)).toMatchObject({ drained: true, refusedStarts: [] });
  } finally {
    fixture.restore();
  }
});

test('trigger drain names a start it put back to be prepared again, and fails no host for it', async () => {
  const fixture = await fireFixture();
  const { store } = fixture.host.deps;
  const lookup = spyOn(fixture.host.records.codebases, 'findCodebaseByDefaultCwd');
  try {
    const waiting = await acceptRefusedStart(fixture, 'flaky');
    lookup.mockRejectedValueOnce(new Error('connection reset'));
    const drained = await drainFixtureHost(fixture.host);
    const put = (await store.getStartReceipt(waiting.receiptId))?.bindings[0];
    expect(put).toMatchObject({ status: 'pending', retry: { attempts: 1 } });
    expect(drained.value).toBe(1);
    expect(drained.stderr).toContain('connection reset');
    expect(drained.stderr).toContain(put?.retry?.at ?? 'no time');
    expect(lastDocument(drained.stdout)).toMatchObject({
      drained: true,
      refusedStarts: [],
      retryingStarts: [{ ...waiting, problem: 'connection reset', retry: put?.retry }],
    });
    expect(await store.listFailedHostDrains()).toEqual([]);
  } finally {
    lookup.mockRestore();
    fixture.restore();
  }
});

test('trigger drain reports a refused start apart from a failure a later drain can clear', async () => {
  const fixture = await fireFixture(true);
  try {
    const refused = await acceptRefusedStart(fixture, 'refused');
    const damaged = await acceptRefusedStart(fixture, 'damaged');
    const path = join(
      fixture.stateRoot,
      `resource/receipts/${createHash('sha256').update(damaged.receiptId).digest('hex')}.json`
    );
    const document = JSON.parse(await readFile(path, 'utf8'));
    document.bindings[0].intent = '{';
    await writeFile(path, JSON.stringify(document));

    const drained = await drainFixtureHost(fixture.host);
    expect(drained.value).toBe(1);
    const report = lastDocument(drained.stdout);
    expect(report).toMatchObject({ drained: false, refusedStarts: [refused] });
    expect(report.refusedStarts).toHaveLength(1);
    expect(report.error).toContain(`Unreadable start binding 'damaged'`);
    // Attention's cause for the host is the same text.
    expect(await fixture.host.deps.store.listFailedHostDrains()).toMatchObject([
      { hostId: 'host', cause: report.error },
    ]);
    expect(report.error).not.toContain("'missing'");
    expect(drained.stderr).toContain(`The drain of host host failed: ${report.error}`);
    expect(drained.stderr).toContain(
      `archon start retry --start ${(await fixture.host.deps.store.getStartReceipt(refused.receiptId))?.bindings[0]?.startId}`
    );
  } finally {
    fixture.restore();
  }
});

test('a damaged receipt does not stop preparing a healthy binding on the same host', async () => {
  const { host, project, userId, stateRoot, restore } = await fireFixture(true);
  const store = host.deps.store;
  const binding = (bindingId: string): ResourceStartBindingIntent => ({
    bindingId,
    bindingRevision: null,
    hostId: 'host',
    runAsUserId: userId,
    resource: bindingId,
    capacity: 1,
    overlap: 'queue',
    launch: { cwd: project, workflowName: 'portable', inputs: {}, isolation: { kind: 'in-place' } },
  });
  const damaged = acceptance(binding('damaged'), 'damaged');
  const healthy = acceptance(binding('healthy'), 'healthy');
  try {
    await store.acceptStartReceipt(damaged);
    await store.acceptStartReceipt(healthy);
    const document = `resource/receipts/${createHash('sha256').update(damaged.receipt.id).digest('hex')}.json`;
    await writeFile(join(stateRoot, document), '{');

    const started: string[] = [];
    for (let pass = 0; pass < 2; pass++) {
      const failure = await drainResourceStartHost({
        ...host,
        hostId: 'host',
        startAdmitted: async requestId => {
          started.push(requestId);
          return null;
        },
      }).catch((error: unknown) => error);
      if (!(failure instanceof ResourceStartDrainError)) throw new Error('Expected drain failure');
      expect(failure.failures).toHaveLength(1);
      expect(failure.failures[0]?.receiptId).toBeUndefined();
      expect(String(failure.failures[0]?.error)).toContain(document);
      expect(started).toHaveLength(1);
    }
    expect((await store.getResourceStartRequest(started[0]!))?.launch.run.metadata).toMatchObject({
      resource_start: { receiptId: healthy.receipt.id, bindingId: 'healthy' },
    });
  } finally {
    restore();
  }
});

test('a binding that does not read is shown by inspect, refused by retry, and named by the fire after its sibling drains', async () => {
  const { host, project, userId, stateRoot, restore } = await fireFixture(true);
  const store = host.deps.store;
  const binding = (bindingId: string, hostId: string): ResourceStartBindingIntent => ({
    bindingId,
    bindingRevision: null,
    hostId,
    runAsUserId: userId,
    resource: bindingId,
    capacity: 1,
    overlap: 'queue',
    launch: { cwd: project, workflowName: 'portable', inputs: {}, isolation: { kind: 'in-place' } },
  });
  const input: SourceReceiptAcceptance = {
    receipt: acceptance(binding('healthy', 'host'), 'two-bindings').receipt,
    outcome: 'matched',
    bindings: [binding('healthy', 'host'), binding('damaged', 'other-host')],
  };
  const id = input.receipt.id;
  try {
    await store.acceptStartReceipt(input);
    const path = join(
      stateRoot,
      `resource/receipts/${createHash('sha256').update(id).digest('hex')}.json`
    );
    const document = JSON.parse(await readFile(path, 'utf8')) as {
      bindings: { bindingId: string; intent: unknown }[];
    };
    for (const item of document.bindings) if (item.bindingId === 'damaged') item.intent = '{';
    await writeFile(path, JSON.stringify(document));

    const printed = await printedJson(() => startCommand(host, 'inspect', [id]));
    expect(printed.bindings).toMatchObject([{ bindingId: 'healthy', status: 'pending' }]);
    const damagedId = printed.damagedBindings[0]?.startId;
    expect(printed.damagedBindings).toEqual([
      {
        bindingId: 'damaged',
        startId: expect.any(String),
        error: expect.stringContaining(`Unreadable start binding 'damaged' of receipt '${id}'`),
      },
    ]);
    expect(await retryRefusedStart(host, keptMessageRetry(host, {}), id, 'damaged')).toEqual({
      kind: 'not_refused',
      message: expect.stringContaining(`Start ${damagedId} does not read:`),
    });

    const drained: string[] = [];
    await drainReceipt(host, id, async hostId => {
      drained.push(hostId);
      await drainResourceStartHost({ ...host, hostId, startAdmitted: noDispatch });
    });
    await expect(awaitOthersPreparation(host, id, PREPARATION_WAIT)).rejects.toThrow(
      `Start ${damagedId} is recorded, but it does not read. Inspect it before recovery: archon start inspect ${damagedId}.`
    );
    expect(drained).toEqual(['host']);
    expect((await store.getStartReceipt(id))?.bindings).toMatchObject([
      { bindingId: 'healthy', status: 'complete', disposition: { status: 'admitted' } },
    ]);
  } finally {
    restore();
  }
});

/** Change the stored binding `bindingId` of receipt `id` in the file store at `stateRoot`. */
async function rewriteBinding(
  stateRoot: string,
  id: string,
  fields: Record<string, unknown>
): Promise<void> {
  const name = createHash('sha256').update(id).digest('hex');
  const path = join(stateRoot, `resource/receipts/${name}.json`);
  const document = JSON.parse(await readFile(path, 'utf8')) as { bindings: object[] };
  for (const item of document.bindings) Object.assign(item, fields);
  await writeFile(path, JSON.stringify(document));
}

/** What following `start` printed as it ended with exit 2. */
async function followFailure(
  host: WorkflowHost,
  start: Parameters<typeof followStartedRun>[1],
  cwd: string
): Promise<string> {
  const printed = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    expect(await followStartedRun(host, start, cwd, undefined)).toBe(2);
    return printed.mock.calls.join('\n');
  } finally {
    printed.mockRestore();
  }
}

test('a start its source refused shows why through the file store, and its retry names the way back', async () => {
  const host = await hostForTest();
  const receipt = {
    id: randomUUID(),
    sourceInstanceId: 'portable',
    deliveryId: 'refused',
    contentDigest: 'refused',
    receivedAt: new Date().toISOString(),
    occurredAt: null,
    sourceActor: null,
  };
  const route = { kind: 'readd_label', label: 'build' } as const;
  await host.deps.store.acceptStartReceipt({
    receipt,
    outcome: 'unmatched',
    reason: 'nothing started',
    bindings: [],
    route,
    evaluatedBindings: [
      { bindingId: 'stage', bindingRevision: 'v1', status: 'rejected', reason: 'label missing' },
    ],
  });

  expect(await printedJson(() => startCommand(host, 'inspect', [receipt.id]))).toMatchObject({
    bindings: [{ refusal: { reason: 'rejected_by_source', route, problem: 'label missing' } }],
  });
  expect(await retryRefusedStart(host, keptMessageRetry(host, {}), receipt.id)).toEqual({
    kind: 'not_retryable',
    message: expect.stringContaining("remove label 'build' and add it again"),
  });
});

test('a start whose only binding does not read is not reported as waiting: its read-back says why and its follow ends', async () => {
  const { host, project, userId, stateRoot, restore } = await fireFixture(true);
  const input = acceptance(
    {
      bindingId: OPERATOR_START_BINDING_ID,
      bindingRevision: null,
      hostId: 'host',
      runAsUserId: userId,
      resource: 'only',
      capacity: 1,
      overlap: 'queue',
      launch: {
        cwd: project,
        workflowName: 'portable',
        inputs: {},
        isolation: { kind: 'in-place' },
      },
    },
    'only'
  );
  const receiptId = input.receipt.id;
  try {
    await host.deps.store.acceptStartReceipt(input);
    await rewriteBinding(stateRoot, receiptId, { intent: '{' });
    const why = `Unreadable start binding '${OPERATOR_START_BINDING_ID}' of receipt '${receiptId}'`;

    const read = await answerStart(
      { hostWaking: 'wakes_none', drainsHost: () => false },
      host.deps.store,
      receiptId,
      input
    );
    expect(read).toEqual({
      notBegun: {
        code: 'start_unreadable',
        startId: expect.any(String),
        receiptId,
        message: expect.stringContaining(why),
      },
    });
    const started = {
      startId: null,
      receiptId,
      workflowName: 'portable',
      status: 'pending' as const,
      runId: null,
      start: { receiptId, outcome: 'matched' as const, bindings: [] },
    };
    expect(await followFailure(host, started, project)).toContain(
      `Error: The start does not read: ${why}`
    );
  } finally {
    restore();
  }
});

test('a queued start whose stored binding cannot leave the queue is reported and not admitted', async () => {
  const { host, configPath, project, stateRoot, restore } = await fireFixture(true);
  const store = host.deps.store;
  const codebase = await host.records.codebases.findCodebaseByDefaultCwd(project);
  if (!codebase) throw new Error('Expected registered project');
  const holder = launch(codebase.id);
  holder.execution.cwd = project;
  await store.admitResourceStart({
    resource: 'portable',
    capacity: 1,
    hostId: 'host',
    overlap: 'queue',
    launch: holder,
  });
  try {
    const fired = await printedJson(() =>
      triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath },
        { dispatch: noDispatch, env: NO_RUN }
      )
    );
    const [request] = await store.listQueuedResourceStartsForHost('host');
    // A status this binary does not know, as a newer one may write.
    await rewriteBinding(stateRoot, fired.id, { status: 'newer' });
    await store.claimPendingWorkflowRun(holder.run.id);
    await store.completeWorkflowRun(holder.run.id, { duration_ms: 1 });

    const failure = await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: noDispatch,
    }).catch((error: unknown) => error);
    if (!(failure instanceof ResourceStartDrainError)) throw new Error('Expected drain failure');
    expect(failure.failures).toMatchObject([{ receiptId: fired.id }]);
    expect((await store.getResourceStartRequest(String(request?.id)))?.status).toBe('queued');
  } finally {
    restore();
  }
});

test('following a queued start names the binding that does not read, and an operator withdrawal as one', async () => {
  const { host, configPath, project, stateRoot, restore } = await fireFixture(true);
  // The follow reads the one binding an operator's start has.
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.binding.bindingId = OPERATOR_START_BINDING_ID;
  await writeFile(configPath, JSON.stringify(config));
  const store = host.deps.store;
  const codebase = await host.records.codebases.findCodebaseByDefaultCwd(project);
  if (!codebase) throw new Error('Expected registered project');
  const holder = launch(codebase.id);
  holder.execution.cwd = project;
  await store.admitResourceStart({
    resource: 'portable',
    capacity: 1,
    hostId: 'host',
    overlap: 'queue',
    launch: holder,
  });
  const queued = async () => {
    const fired = await printedJson(() =>
      triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath },
        { dispatch: noDispatch, env: NO_RUN }
      )
    );
    const receiptId = String(fired.id);
    return {
      startId: String(fired.bindings[0]?.startId),
      receiptId,
      workflowName: 'portable',
      status: 'queued' as const,
      runId: String(fired.bindings[0]?.disposition?.requestId),
      start: { receiptId, outcome: 'matched' as const, bindings: [] },
    };
  };
  try {
    const [damaged, withdrawn] = [await queued(), await queued()];
    await store.withdrawQueuedResourceStart(withdrawn.runId);
    await rewriteBinding(stateRoot, damaged.receiptId, { intent: '{' });
    await expect(
      drainResourceStartHost({ ...host, hostId: 'host', startAdmitted: noDispatch })
    ).rejects.toBeInstanceOf(ResourceStartDrainError);

    expect(await followFailure(host, damaged, project)).toContain(
      `The start does not read: Unreadable start binding '${OPERATOR_START_BINDING_ID}' of receipt '${damaged.receiptId}'`
    );
    expect(await followFailure(host, withdrawn, project)).toContain(
      'The start was withdrawn before it ran.'
    );
  } finally {
    restore();
  }
});

test('keyed replays fail for every receipt queued on a resource whose drain fails', async () => {
  const { host, project, configPath, stateRoot, restore } = await fireFixture(true);
  const store = host.deps.store;
  const codebase = await host.records.codebases.findCodebaseByDefaultCwd(project);
  if (!codebase) throw new Error('Expected registered project');
  const holder = launch(codebase.id);
  holder.execution.cwd = project;
  await store.admitResourceStart({
    resource: 'portable',
    capacity: 1,
    hostId: 'host',
    overlap: 'queue',
    launch: holder,
  });
  try {
    const deliveries = ['first', 'second'];
    for (const deliveryId of deliveries)
      await captureStreams(() =>
        triggerCommand(
          host,
          'fire',
          [],
          { binding: configPath, deliveryId },
          { dispatch: noDispatch, env: NO_RUN }
        )
      );
    const queued = await store.listQueuedResourceStartsForHost('host');
    expect(queued).toHaveLength(2);
    const receipts = await store.listStartReceipts(10);
    const path = join(
      stateRoot,
      'resource',
      'slots',
      `${createHash('sha256').update('portable').digest('hex')}.json`
    );
    const row = JSON.parse(await readFile(path, 'utf8'));
    row.capacity = 0;
    const damaged = JSON.stringify(row);
    await writeFile(path, damaged);
    // A replay that cannot drain fails without printing a receipt as if it had.
    const replays = await captureStreams(async () => {
      for (const deliveryId of deliveries)
        await expect(
          triggerCommand(
            host,
            'fire',
            [],
            { binding: configPath, deliveryId },
            { dispatch: noDispatch, env: NO_RUN }
          )
        ).rejects.toThrow("Resource 'portable' drain failed");
    });
    expect(replays.stdout + replays.stderr).toBe('');
    const failure = await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: noDispatch,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ResourceStartDrainError);
    if (!(failure instanceof ResourceStartDrainError)) throw new Error('Expected drain failure');
    expect(new Set(failure.failures.map(item => item.receiptId))).toEqual(
      new Set(receipts.map(receipt => receipt.id))
    );
    expect(await readFile(path, 'utf8')).toBe(damaged);
  } finally {
    restore();
  }
});

test('a queued start that fails is attributed to the receipt that requested it', async () => {
  const host = await hostForTest();
  const store = host.deps.store;
  const codebase = await host.records.codebases.createCodebase({
    name: 'portable',
    default_cwd: '/portable',
  });
  const holder = launch(codebase.id);
  const queued = launch(codebase.id);
  const receiptId = randomUUID();
  queued.run.metadata = { resource_start: { receiptId, bindingId: 'b' } };
  const intent = (prepared: PreparedWorkflowLaunch): ResourceStartIntent => ({
    resource: 'one',
    capacity: 1,
    hostId: 'host',
    overlap: 'queue',
    launch: prepared,
  });
  expect((await store.admitResourceStart(intent(holder))).status).toBe('admitted');
  expect((await store.admitResourceStart(intent(queued))).status).toBe('queued');
  await store.claimPendingWorkflowRun(holder.run.id);
  await store.completeWorkflowRun(holder.run.id, { duration_ms: 1 });

  const error = await drainResourceStartHost({
    ...host,
    hostId: 'host',
    startAdmitted: async () => {
      throw new Error('start refused');
    },
  }).then(
    () => undefined,
    (caught: unknown) => caught
  );

  expect(error).toBeInstanceOf(ResourceStartDrainError);
  expect((error as ResourceStartDrainError).failures).toMatchObject([{ receiptId }]);
});

test('preparation preserves both failures when rejection cannot be persisted', async () => {
  const host = await hostForTest();
  const statusError = new Error('status write unavailable');
  const unknownUser = randomUUID();
  const receipt = acceptance(
    {
      bindingId: 'missing-user',
      bindingRevision: null,
      hostId: 'host',
      runAsUserId: unknownUser,
      resource: 'portable',
      capacity: 1,
      overlap: 'queue',
      launch: {
        cwd: '/portable',
        workflowName: 'portable',
        inputs: {},
        isolation: { kind: 'in-place' },
      },
    },
    'missing-user'
  );
  await host.deps.store.acceptStartReceipt(receipt);
  const fail = spyOn(host.deps.store, 'failStartBindingPreparation').mockRejectedValue(statusError);
  try {
    let caught: unknown;
    try {
      await drainResourceStartHost({
        ...host,
        hostId: 'host',
        startAdmitted: async () => {
          throw new Error('unexpected start');
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    if (!(caught instanceof ResourceStartDrainError)) throw new Error('Expected drain failure');
    // Its binding records no refusal, so a later drain may still prepare it.
    expect(caught.failures[0]?.refused).toBeUndefined();
    const preparation = (caught as AggregateError).errors[0] as AggregateError;
    expect(preparation).toBeInstanceOf(AggregateError);
    expect(preparation.message).toContain('run_as_user_failed');
    // What preparation stores of the refusal: the rule's problem and its remedy.
    expect(fail.mock.calls[0]?.[0]).toMatchObject({
      refusal: 'run_as_user_failed',
      problem: expect.stringMatching(
        new RegExp(`unknown run-as user '${unknownUser}'.*archon trigger whoami`)
      ),
    });
    expect(preparation.errors[0]).toBeInstanceOf(Error);
    expect(preparation.errors[1]).toBe(statusError);
    expect((await host.deps.store.getStartReceipt(receipt.receipt.id))?.bindings[0]).toMatchObject({
      status: 'preparing',
      error: null,
    });
  } finally {
    fail.mockRestore();
  }
});

test('a fire from inside a run records that run, and the started run and its request show it', async () => {
  const { host, configPath, restore } = await fireFixture();
  const requester = await host.deps.store.createWorkflowRun({
    workflow_name: 'requester',
    user_message: '',
  });
  const node = (runId: string): NodeJS.ProcessEnv => ({
    WORKFLOW_ID: runId,
    ARCHON_NODE_EXECUTION: JSON.stringify({ runId, path: 'follow-up' }),
  });
  try {
    // A node identity the store does not know is refused before any receipt is written.
    await expect(
      triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath },
        { dispatch: noDispatch, env: node(randomUUID()) }
      )
    ).rejects.toThrow('does not know WORKFLOW_ID');
    expect(await host.deps.store.listStartReceipts(10)).toEqual([]);

    await captureStreams(() =>
      triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath },
        { dispatch: noDispatch, env: node(requester.id) }
      )
    );
    const [receipt] = await host.deps.store.listStartReceipts(10);
    const stored = await host.deps.store.getStartReceipt(receipt.id);
    expect(stored?.sourceActor).toEqual({
      source: 'archon-run',
      id: requester.id,
      display: 'follow-up',
    });
    const disposition = stored?.bindings[0]?.disposition;
    if (disposition?.status !== 'admitted') throw new Error('Expected the start to be admitted');

    const origin = { runId: requester.id, nodePath: 'follow-up' };
    expect(
      await printedJson(() => startCommand(host, 'inspect', [disposition.requestId]))
    ).toMatchObject({ requestedBy: origin });
    const got = await captureStreams(() => getRun(host, disposition.runId, { json: true }));
    expect(got.value).toBe(0);
    expect(lastDocument(got.stdout)).toMatchObject({
      id: disposition.runId,
      requestedBy: origin,
    });
  } finally {
    restore();
  }
});

test('a skipped hand-off from an ended run appears in the notice window and watch', async () => {
  const { host, project, configPath, restore } = await fireFixture(true);
  const store = host.deps.store;
  const codebase = await host.records.codebases.findCodebaseByDefaultCwd(project);
  if (!codebase) throw new Error('Expected registered project');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.binding.overlap = 'skip';
  await writeFile(configPath, JSON.stringify(config));
  const holder = launch(codebase.id);
  holder.execution.cwd = project;
  await store.admitResourceStart({
    resource: 'portable',
    capacity: 1,
    overlap: 'skip',
    hostId: 'host',
    launch: holder,
  });
  const source = await store.createWorkflowRun({
    workflow_name: 'requester',
    codebase_id: codebase.id,
    user_message: '',
  });
  await store.claimPendingWorkflowRun(source.id);
  await store.completeWorkflowRun(source.id, { duration_ms: 1 });
  const projectRef = await runProject({ store }, source);
  if (!projectRef) throw new Error('Expected source project');
  const reader = attentionWatchReader('notices');
  const lines: ClassifiedAttentionStreamLine[] = [];
  const received = Promise.withResolvers<void>();
  const watch = await watchAttentionQueue(
    store,
    { branchOf: async () => null },
    line => {
      const classified = reader(line);
      if (classified) lines.push(classified);
      if (classified?.type === 'notice') received.resolve();
    },
    { scope: { kind: 'project', project: projectRef }, pollIntervalMs: 5 }
  );
  try {
    await captureStreams(() =>
      triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath, deliveryId: 'handoff' },
        {
          dispatch: noDispatch,
          env: {
            WORKFLOW_ID: source.id,
            ARCHON_NODE_EXECUTION: JSON.stringify({ runId: source.id, path: 'handoff' }),
          },
        }
      )
    );
    await received.promise;
    expect(lines.filter(line => line.type === 'notice')).toMatchObject([
      {
        type: 'notice',
        runId: source.id,
        needs: 'nothing',
        workflow: 'requester',
        node: null,
        labels: { binding: 'fired', resource: 'portable', blocker: holder.run.id },
      },
    ]);
    const attention = await captureStreams(() =>
      workflowAttentionCommand(host, project, undefined, {
        notices: true,
        since: '24h',
        json: true,
        labels: [],
      })
    );
    expect(attention.value).toBe(0);
    const { notices } = lastDocument(attention.stdout);
    expect(notices).toHaveLength(1);
    const notice = workflowNoticeSchema.parse(notices[0]);
    expect(notice).toMatchObject({
      runId: source.id,
      workflow: 'requester',
      parentRunId: null,
      node: null,
      project: projectRef,
      text: 'Trigger fire dropped, not queued (overlap=skip).',
      labels: {
        kind: 'trigger_fire_skipped',
        binding: 'fired',
        resource: 'portable',
        overlap: 'skip',
        blocker_kind: 'run',
        blocker: holder.run.id,
        delivery: 'handoff',
      },
    });
    expect((await store.getWorkflowRun(source.id))?.status).toBe('completed');
  } finally {
    await watch.close();
    restore();
  }
});

test('a hand-off at the notice limit is skipped and remains inspectable', async () => {
  const { host, project, configPath, restore } = await fireFixture(true);
  const store = host.deps.store;
  try {
    const codebase = await host.records.codebases.findCodebaseByDefaultCwd(project);
    if (!codebase) throw new Error('Expected registered project');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.binding.overlap = 'skip';
    await writeFile(configPath, JSON.stringify(config));
    const holder = launch(codebase.id);
    holder.execution.cwd = project;
    await store.admitResourceStart({
      resource: 'portable',
      capacity: 1,
      overlap: 'skip',
      hostId: 'host',
      launch: holder,
    });
    const source = await store.createWorkflowRun({
      workflow_name: 'requester',
      codebase_id: codebase.id,
      user_message: '',
    });
    await store.claimPendingWorkflowRun(source.id);
    for (let i = 0; i < WORKFLOW_NOTICE_LIMITS.perRun; i++)
      await emitWorkflowNotice(store, {
        runId: source.id,
        text: 'Author notice',
        node: 'author',
        labels: {},
      });
    await store.completeWorkflowRun(source.id, { duration_ms: 1 });
    const receipt = await printedJson(() =>
      triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath, deliveryId: 'limited-handoff' },
        {
          dispatch: noDispatch,
          env: {
            WORKFLOW_ID: source.id,
            ARCHON_NODE_EXECUTION: JSON.stringify({ runId: source.id, path: 'handoff' }),
          },
        }
      )
    );
    expect(receipt.bindings).toMatchObject([
      {
        status: 'complete',
        error: null,
        disposition: { status: 'skipped', blocker: { kind: 'run', id: holder.run.id } },
      },
    ]);
    const requestId = receipt.bindings[0].disposition.requestId;
    const inspect = (id: string) => printedJson(() => startCommand(host, 'inspect', [id]));
    expect((await inspect(receipt.id)).bindings).toMatchObject([
      { status: 'complete', error: null, disposition: { status: 'skipped', requestId } },
    ]);
    expect(await inspect(requestId)).toMatchObject({
      startId: requestId,
      start: { status: 'skipped' },
    });
    expect(await store.getWorkflowRun(requestId)).toBeNull();
    expect((await store.getWorkflowRun(source.id))?.status).toBe('completed');
    const notices =
      (await store.listEventsForRuns([source.id], ['workflow_notice'])).get(source.id) ?? [];
    expect(notices).toHaveLength(WORKFLOW_NOTICE_LIMITS.perRun);
  } finally {
    restore();
  }
});

test('launch diagnostics retain all lines in both inspect forms and workflow get', async () => {
  const { host, configPath, restore } = await fireFixture(true);
  const diagnostic = 'delivery preparation failed\nsecond diagnostic line';
  try {
    await captureStreams(() =>
      triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath },
        { dispatch: noDispatch, env: NO_RUN }
      )
    );
    const [receipt] = await host.deps.store.listStartReceipts();
    const binding = (await host.deps.store.getStartReceipt(receipt.id))?.bindings[0];
    if (binding?.disposition?.status !== 'admitted') throw new Error('Expected admission');
    const { runId } = binding.disposition;
    await expect(
      startAdmittedResourceStart({
        host,
        hostId: 'host',
        requestId: binding.disposition.requestId,
        createDelivery: async () => {
          throw new Error(diagnostic);
        },
      })
    ).rejects.toThrow(diagnostic);
    const failed = { id: runId, status: 'failed', error: diagnostic };
    const inspect = (id: string) => printedJson(() => startCommand(host, 'inspect', [id]));
    expect((await inspect(receipt.id)).bindings[0].run).toMatchObject(failed);
    expect((await inspect(binding.disposition.requestId)).run).toMatchObject(failed);
    const got = await printedJson(() => getRun(host, runId, { json: true }));
    expect(got.error).toBe(diagnostic);
  } finally {
    restore();
  }
});

test('a start held for a usage limit shows in inspect and attention as admission decides it', async () => {
  const host = await hostForTest();
  const store = host.deps.store;
  const codebase = await host.records.codebases.createCodebase({
    name: 'portable',
    default_cwd: '/portable',
  });
  const on = (provider: string, overlap: 'queue' | 'skip', resource = 'build') => {
    const prepared = launch(codebase.id);
    // Each start works in a checkout of its own, so only the slot or the limit can hold it.
    prepared.execution.cwd = `/portable/${prepared.run.id}`;
    prepared.run.metadata[START_PROVIDERS_METADATA_KEY] = [provider];
    return { resource, capacity: 1, hostId: 'host', overlap, launch: prepared };
  };
  // The paused run waits on a resource of its own: the limit holds starts on every resource.
  const paused = on('claude', 'queue', 'other');
  const id = paused.launch.run.id;
  await store.admitResourceStart(paused);
  await store.claimPendingWorkflowRun(id);
  await store.persistWorkflowEvent({
    workflow_run_id: id,
    event_type: 'node_failed',
    step_name: 'route',
    data: { provider: 'claude' },
  });
  const resetAt = new Date(Date.now() + 3_600_000).toISOString();
  const limit = {
    owner: 'node' as const,
    nodeId: 'route',
    kind: 'quota' as const,
    pauseId: 'limit',
    waitingSince: new Date().toISOString(),
    resumeAt: resetAt,
  };
  await store.pauseWorkflowRunForWait(id, limit, { kind: 'started', stepName: 'route' });
  await store.releasePausedRunSlot(id, deadlineWaitCursor(limit));

  const inspect = (requestId: string) =>
    printedJson(() => startCommand(host, 'inspect', [requestId]));
  // A skip binding held only by the limit keeps its place in the queue.
  const held = await store.admitResourceStart(on('claude', 'skip'));
  expect(await inspect(held.requestId)).toMatchObject({
    start: { status: 'queued' },
    usageLimit: { provider: 'claude', resetAt, runId: id },
    run: null,
    blockingRun: { id, status: 'paused' },
  });
  // The project's own view: the start names no item, so its launch's codebase places it.
  const attention = await printedJson(() =>
    workflowAttentionCommand(host, '/portable', undefined, {
      json: true,
      project: 'portable',
      labels: [],
    })
  );
  expect(
    (attention.items as { kind: string }[]).filter(item => item.kind === 'usage_limited_start')
  ).toMatchObject([
    {
      start: { requestId: held.requestId, resource: 'build', workflow: 'portable' },
      project: { codebaseId: codebase.id },
      provider: 'claude',
      resetAt,
      heldBy: id,
    },
  ]);

  // Another provider is admitted at once and fills the slot. A start the full slot holds is
  // reported held by the slot, as admission decided, not by the limit.
  expect(await store.admitResourceStart(on('codex', 'queue'))).toMatchObject({
    status: 'admitted',
  });
  const full = await store.admitResourceStart(on('claude', 'queue'));
  expect(full).toMatchObject({ status: 'queued', blocker: { kind: 'run' } });
  expect(full.status === 'queued' && full.blocker.id).not.toBe(id);
  expect(await inspect(full.requestId)).toMatchObject({
    start: { status: 'queued' },
    usageLimit: null,
    itemsLimit: null,
  });
});
