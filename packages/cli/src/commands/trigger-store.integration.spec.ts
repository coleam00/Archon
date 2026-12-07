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
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { IsolationEnvironmentRow } from '@archon/isolation/types';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { loadConfig } from '@archon/core/config/config-loader';
import * as connection from '@archon/core/db/connection';
import { SqliteAdapter, sqliteDialect } from '@archon/core/db/adapters/sqlite';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { PostgresAdapter } from '@archon/core/db/adapters/postgres';
import { createWorkflowOperations } from '@archon/core/operations/workflow-operations';
import {
  drainResourceStartHost,
  ResourceStartDrainError,
  startAdmittedResourceStart,
} from '@archon/core/workflows/resource-start-host';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import { SourceReceiptDigestConflictError } from '@archon/workflows/resource-start-store';
import type {
  ResourceStartBindingIntent,
  ResourceStartIntent,
  SourceReceiptAcceptance,
  PreparedWorkflowLaunch,
} from '@archon/workflows/schemas/resource-start';
import {
  createScratchWorkflowStore,
  createInMemoryWorkflowHostStore,
} from '../test-support/workflow-store';
import { registerFolder, registerRepository } from '@archon/core/handlers/clone';
import { drainHost, triggerCommand } from './trigger';
import { workflowGetCommand } from './workflow-query';
import { createFileWorkflowHost } from '@archon/core/workflows/file-host';
import { createFileWorkflowStore } from '@archon/workflows/file-store';

const tempRoots = trackTempRoots();

/** A host over `store`, or over a scratch file store whose directory goes to `onRoot`. */
async function hostForTest(
  options: { store?: WorkflowHost['deps']['store']; onRoot?: (root: string) => void } = {}
): Promise<WorkflowHost> {
  const records = createInMemoryWorkflowHostStore();
  const store =
    options.store ??
    (await createScratchWorkflowStore(root => {
      options.onRoot?.(root);
      return tempRoots(root);
    }, records));
  const deps = {
    store,
    providers: providerRegistry,
    loadConfig,
    getAgentProvider: (): never => {
      throw new Error('No AI provider');
    },
  };
  const unsupported = async (): Promise<never> => {
    throw new Error('Unexpected host effect');
  };
  return {
    deps,
    records,
    engine: new InProcessWorkflowEngine(deps),
    operations: createWorkflowOperations({
      store: { ...store, deleteWorkflowRun: unsupported },
      hostStore: records,
      getUserRole: async id => (await records.users.getUserById(id))?.role,
      requestDetachedRunStop: unsupported,
      isRunOwnedByThisProcess: () => false,
      isRunOwnerAnswering: async () => false,
      reclaimRunWorktree: unsupported,
      reclaimContainerEnv: unsupported,
    }),
  };
}

function acceptance(
  binding: ResourceStartBindingIntent,
  deliveryId: string
): SourceReceiptAcceptance {
  return {
    receipt: {
      id: randomUUID(),
      sourceInstanceId: 'portable',
      deliveryId,
      contentDigest: deliveryId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'matched',
    bindings: [binding],
  };
}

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
  expect((await store.withdrawQueuedResourceStart(third.run.id))?.launch?.run.id).toBe(
    third.run.id
  );
  expect(await store.withdrawQueuedResourceStart(third.run.id)).toBeNull();
  expect(await store.withdrawQueuedResourceStart(second.run.id)).toBeNull();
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
  expect(
    await store.failStartBindingPreparation({ ...owner, error: 'retry', retryable: true })
  ).toBe(true);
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

test('trigger withdraw removes queued recorded source and preserves admitted source', async () => {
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
  await expect(triggerCommand(host, 'withdraw', [admitted.run.id], {})).rejects.toThrow(
    'Only untouched queued requests can be withdrawn.'
  );
  expect((await store.getResourceStartRequest(admitted.run.id))?.status).toBe('admitted');
  expect(await readFile(join(root, 'admitted', 'workflow.yaml'), 'utf8')).toBe('frozen source');

  await triggerCommand(host, 'withdraw', [queued.run.id], {});
  expect((await store.getResourceStartRequest(queued.run.id))?.status).toBe('withdrawn');
  await expect(stat(join(root, 'queued'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('trigger withdraw succeeds when the queued request has an unsupported blocker status', async () => {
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

    await triggerCommand(host, 'withdraw', [queued.run.id], {});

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

test('trigger preparation recovery requires confirmation before releasing the recorded owner', async () => {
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
  const args = [owner.receiptId, owner.bindingId];
  await expect(
    triggerCommand(host, 'recover-preparation', args, { owner: owner.ownerId })
  ).rejects.toThrow('--yes');
  expect(await store.getStartReceipt(owner.receiptId)).toEqual(claimed);
  const nextOwner = { ...owner, ownerId: 'next-owner' };
  expect(await store.claimStartBindingPreparation(nextOwner)).toBe(false);

  await triggerCommand(host, 'recover-preparation', args, { owner: owner.ownerId, yes: true });
  expect(await store.claimStartBindingPreparation(nextOwner)).toBe(true);
  expect((await store.getStartReceipt(owner.receiptId))?.bindings[0]).toMatchObject({
    status: 'preparing',
    ownerId: nextOwner.ownerId,
  });
});

test('receipt preparation and real engine execution use supplied ports without SQL or chat', async () => {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-store-')));
  // Registration stores canonical paths; the temp dir is a symlink on macOS and an
  // 8.3 short name on Windows.
  const project = join(await realpath(root), 'project');
  const previousHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = join(root, 'home');
  registerBuiltinProviders();
  setPlatformPolicies([]);
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  await writeFile(
    join(project, '.archon/workflows/portable.yaml'),
    'name: portable\ndescription: Portable trigger\nworktree:\n  enabled: false\nnodes:\n  - id: result\n    bash: echo executed >> count; echo done\n'
  );
  const host = await hostForTest();
  // Register through the production owner so default_cwd is the canonical path the
  // binding's cwd resolves to (macOS /var -> /private/var, Windows RUNNER~1 short names).
  await registerFolder(host.records.codebases, project, 'portable');
  const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
  if (!user) throw new Error('Expected test identity');
  let accesses = 0;
  const failSql = (): never => {
    accesses++;
    throw new Error('Trigger reached SQL');
  };
  const traps = [
    spyOn(connection, 'getDatabase').mockImplementation(failSql),
    spyOn(connection.pool, 'query').mockImplementation(failSql),
    spyOn(SqliteAdapter.prototype, 'query').mockImplementation(failSql),
    spyOn(PostgresAdapter.prototype, 'query').mockImplementation(failSql),
  ];
  const stdout = spyOn(process.stdout, 'write').mockImplementation(
    (
      chunk: string | Uint8Array,
      encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
      callback?: (error?: Error | null) => void
    ): boolean => {
      void chunk;
      if (typeof encodingOrCallback === 'function') encodingOrCallback();
      else callback?.();
      return true;
    }
  );
  try {
    expect(() => connection.getDatabase()).toThrow('Trigger reached SQL');
    accesses = 0;
    const receipt = acceptance(
      {
        bindingId: 'binding',
        bindingRevision: '1',
        hostId: 'host',
        runAsUserId: user.id,
        resource: 'portable',
        capacity: 1,
        overlap: 'queue',
        launch: {
          cwd: project,
          workflowName: 'portable',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
      'delivery'
    );
    await host.deps.store.acceptStartReceipt(receipt);
    const admitted: string[] = [];
    await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: async id => {
        admitted.push(id);
        return null;
      },
    });
    const [id] = admitted;
    expect(id).toBeDefined();
    const prepared = await host.deps.store.getResourceStartRequest(id);
    expect(prepared?.launch.run.origin).toEqual({ userId: user.id });
    expect(prepared?.launch.version).toBe(2);
    await triggerCommand(host, 'inspect', [id], {});
    await triggerCommand(host, 'list', [], {});
    const execute = (): ReturnType<typeof startAdmittedResourceStart> =>
      startAdmittedResourceStart({
        host,
        hostId: 'host',
        requestId: id,
        createPlatform: ({ runId, origin, conversationId }) => {
          expect(runId).toBe(id);
          expect(origin).toEqual({ userId: user.id });
          expect(conversationId).toBe(`trigger-${id}`);
          return new HeadlessPlatform();
        },
      });
    const results = await Promise.allSettled([execute(), execute()]);
    expect(
      results.filter(result => result.status === 'fulfilled' && result.value.success)
    ).toHaveLength(1);
    expect(await readFile(join(project, 'count'), 'utf8')).toBe('executed\n');
    expect(await host.deps.store.getWorkflowRun(id)).toMatchObject({
      status: 'completed',
      conversation_id: null,
      origin: { userId: user.id },
    });
    expect(
      (await host.deps.store.listWorkflowEvents(id)).filter(
        event => event.event_type === 'workflow_completed'
      )
    ).toHaveLength(1);
    expect(await execute().catch((error: unknown) => error)).toMatchObject({
      message: expect.stringContaining('not pending'),
    });
    if (receipt.outcome !== 'matched') throw new Error('Expected a matched receipt');
    const delayedReceipt = acceptance(receipt.bindings[0], 'delayed');
    await host.deps.store.acceptStartReceipt(delayedReceipt);
    const pending: string[] = [];
    await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: async requestId => {
        pending.push(requestId);
        return null;
      },
    });
    const delayedId = pending[0];
    const delayedHost = {
      ...host,
      engine: {
        resume: host.engine.resume.bind(host.engine),
        subscribe: host.engine.subscribe.bind(host.engine),
        watchAttention: host.engine.watchAttention.bind(host.engine),
        submit: async (
          input: Parameters<typeof host.engine.submit>[0]
        ): ReturnType<typeof host.engine.submit> => {
          expect((await host.deps.store.claimPendingWorkflowRun(delayedId))?.status).toBe(
            'running'
          );
          return host.engine.submit(input);
        },
      },
    };
    const delayed = await startAdmittedResourceStart({
      host: delayedHost,
      hostId: 'host',
      requestId: delayedId,
      createPlatform: () => new HeadlessPlatform(),
    });
    expect(delayed.success).toBe(false);
    expect(await readFile(join(project, 'count'), 'utf8')).toBe('executed\n');
    expect(
      (await host.deps.store.listWorkflowEvents(delayedId)).filter(
        event => event.event_type === 'node_started'
      )
    ).toEqual([]);
    if (!prepared) throw new Error('Missing prepared launch');
    const queuedLaunch = { ...prepared.launch, run: { ...prepared.launch.run, id: randomUUID() } };
    expect(
      (
        await host.deps.store.admitResourceStart({
          resource: 'portable',
          capacity: 1,
          hostId: 'host',
          overlap: 'queue',
          launch: queuedLaunch,
        })
      ).status
    ).toBe('queued');
    await host.deps.store.completeWorkflowRun(delayedId, { duration_ms: 1 });
    await triggerCommand(host, 'drain', [], { host: 'host' });
    expect((await host.deps.store.getWorkflowRun(queuedLaunch.run.id))?.status).toBe('completed');
    expect(await readFile(join(project, 'count'), 'utf8')).toBe('executed\nexecuted\n');
    const configPath = join(root, 'timer.json');
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        sourceInstanceId: 'timer',
        binding: receipt.bindings[0],
        schedule: { intervalSeconds: 60, runAtLoad: false },
      })
    );
    await triggerCommand(host, 'fire', [], { binding: configPath }, { env: NO_RUN });
    expect(await readFile(join(project, 'count'), 'utf8')).toBe('executed\nexecuted\nexecuted\n');
    expect(accesses).toBe(0);
  } finally {
    for (const trap of traps) trap.mockRestore();
    stdout.mockRestore();
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  }
});

// Cancel commits after a starter read the run pending but before it took the owner lock.
// The starter reads again under the lock and stops before preparation reaches the engine.
test('a start cancelled before its starter holds the owner lock never prepares', async () => {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-cancel-')));
  const project = join(await realpath(root), 'project');
  const previousHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = join(root, 'home');
  registerBuiltinProviders();
  setPlatformPolicies([]);
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  await writeFile(
    join(project, '.archon/workflows/portable.yaml'),
    'name: portable\ndescription: Portable trigger\nworktree:\n  enabled: false\nnodes:\n  - id: result\n    bash: echo done\n'
  );
  const host = await hostForTest();
  await registerFolder(host.records.codebases, project, 'portable');
  const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
  if (!user) throw new Error('Expected test identity');
  try {
    await host.deps.store.acceptStartReceipt(
      acceptance(
        {
          bindingId: 'binding',
          bindingRevision: '1',
          hostId: 'host',
          runAsUserId: user.id,
          resource: 'portable',
          capacity: 1,
          overlap: 'queue',
          launch: {
            cwd: project,
            workflowName: 'portable',
            inputs: {},
            isolation: { kind: 'in-place' },
          },
        },
        'delivery'
      )
    );
    const admitted: string[] = [];
    await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: async id => {
        admitted.push(id);
        return null;
      },
    });
    const [id] = admitted;
    if (!id) throw new Error('Expected an admitted start');

    const readRun = host.deps.store.getWorkflowRun.bind(host.deps.store);
    let cancelledBetween = false;
    host.deps.store.getWorkflowRun = async runId => {
      const row = await readRun(runId);
      if (runId === id && !cancelledBetween) {
        cancelledBetween = true;
        expect(await host.operations.cancelWorkflow(id, { kind: 'operator' })).toMatchObject({
          kind: 'pending',
        });
      }
      return row;
    };
    const submitted: string[] = [];
    const engine = {
      resume: host.engine.resume.bind(host.engine),
      subscribe: host.engine.subscribe.bind(host.engine),
      watchAttention: host.engine.watchAttention.bind(host.engine),
      submit: async (input: Parameters<typeof host.engine.submit>[0]) => {
        submitted.push(id);
        return host.engine.submit(input);
      },
    };

    const started = await startAdmittedResourceStart({
      host: { ...host, engine },
      hostId: 'host',
      requestId: id,
      createPlatform: () => new HeadlessPlatform(),
    }).catch((error: unknown) => error);

    expect(started).toMatchObject({ message: expect.stringContaining('cancelled, not pending') });
    expect(submitted).toEqual([]);
    expect((await readRun(id))?.status).toBe('cancelled');
  } finally {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  }
});

function gitIn(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

test("a binding start reads the base branch with the checkout's uncommitted config on top, and runs on that commit", async () => {
  const root = await realpath(tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-base-'))));
  const remote = join(root, 'remote.git');
  const upstream = join(root, 'upstream');
  const project = join(root, 'project');
  Bun.spawnSync(['git', 'init', '-q', '--bare', '--initial-branch=dev', remote]);
  Bun.spawnSync(['git', 'clone', '-q', remote, upstream]);
  for (const repo of [upstream]) {
    gitIn(repo, 'config', 'user.name', 'Test');
    gitIn(repo, 'config', 'user.email', 'test@example.com');
  }
  const workflow = (marker: string) =>
    `name: portable\ndescription: Base trigger\nnodes:\n  - id: result\n    bash: echo ${marker} > ran.txt\n`;
  await mkdir(join(upstream, '.archon/workflows'), { recursive: true });
  await writeFile(join(upstream, '.archon/workflows/portable.yaml'), workflow('old'));
  await writeFile(join(upstream, '.archon/config.yaml'), 'worktree:\n  initSubmodules: false\n');
  gitIn(upstream, 'add', '-A');
  gitIn(upstream, 'commit', '-qm', 'old');
  gitIn(upstream, 'push', '-q', 'origin', 'dev');
  // Windows runners set core.autocrlf=true, which would check the workflow out with CRLF
  // and break the byte comparison that proves the checkout was left alone.
  Bun.spawnSync(['git', 'clone', '-q', '-c', 'core.autocrlf=false', remote, project]);
  // Landed on the base, never pulled into the operator's checkout.
  await writeFile(join(upstream, '.archon/workflows/portable.yaml'), workflow('new'));
  gitIn(upstream, 'commit', '-qam', 'new');
  gitIn(upstream, 'push', '-q', 'origin', 'dev');
  const base = gitIn(upstream, 'rev-parse', 'HEAD');
  // The operator's own uncommitted config edit.
  const localConfig = 'worktree:\n  initSubmodules: false\n# local trial\n';
  await writeFile(join(project, '.archon/config.yaml'), localConfig);
  const checkoutHead = gitIn(project, 'rev-parse', 'HEAD');

  const previousHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = join(root, 'home');
  registerBuiltinProviders();
  setPlatformPolicies([]);
  try {
    const host = await hostForTest();
    // The worktree lane registers the checkout it cuts; the test host keeps it in memory.
    const environments = new Map<string, IsolationEnvironmentRow>();
    host.records.isolation.create = async params => {
      const row = {
        ...params,
        id: randomUUID(),
        status: 'active',
        metadata: params.metadata ?? {},
      } as unknown as IsolationEnvironmentRow;
      environments.set(row.id, row);
      return row;
    };
    host.records.isolation.getById = async envId => environments.get(envId) ?? null;
    await registerRepository(host.records.codebases, project);
    const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
    if (!user) throw new Error('Expected test identity');
    await host.deps.store.acceptStartReceipt(
      acceptance(
        {
          bindingId: 'binding',
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: user.id,
          resource: 'portable',
          capacity: 1,
          overlap: 'queue',
          launch: {
            cwd: project,
            workflowName: 'portable',
            inputs: {},
            isolation: { kind: 'default' },
          },
        },
        'base'
      )
    );
    const admitted: string[] = [];
    await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: async id => {
        admitted.push(id);
        return null;
      },
    });
    const [id] = admitted;
    const prepared = await host.deps.store.getResourceStartRequest(id);
    expect(prepared?.launch.run.metadata.workflow_source).toMatchObject({
      origin: project,
      definitions: {
        from: 'base',
        remote: 'origin',
        branch: 'dev',
        commit: base,
        checkout: project,
        local_files: [{ path: '.archon/config.yaml', change: 'modified' }],
      },
    });

    // Another change lands while the start waits: the run still cuts its worktree from the
    // commit its definitions were read at, not from the newer base.
    await writeFile(join(upstream, '.archon/workflows/portable.yaml'), workflow('newer'));
    gitIn(upstream, 'commit', '-qam', 'newer');
    gitIn(upstream, 'push', '-q', 'origin', 'dev');

    const result = await startAdmittedResourceStart({
      host,
      hostId: 'host',
      requestId: id,
      createPlatform: () => new HeadlessPlatform(),
    });
    expect(result.success).toBe(true);
    const worktree = (await host.deps.store.getWorkflowRun(id))?.working_path;
    if (!worktree) throw new Error('Expected a worktree');
    expect(await readFile(join(worktree, 'ran.txt'), 'utf8')).toBe('new\n');
    expect(gitIn(worktree, 'rev-parse', 'HEAD')).toBe(base);
    // The local edit is in the capture, never in the run's checkout.
    expect(await readFile(join(worktree, '.archon/config.yaml'), 'utf8')).not.toContain('local');
    expect(gitIn(project, 'rev-parse', 'HEAD')).toBe(checkoutHead);
    expect(await readFile(join(project, '.archon/workflows/portable.yaml'), 'utf8')).toBe(
      workflow('old')
    );
    expect(await readFile(join(project, '.archon/config.yaml'), 'utf8')).toBe(localConfig);
  } finally {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  }
});

test('receipt inspection rejects invalid limits through the file store', async () => {
  const store = (await hostForTest()).deps.store;
  for (const limit of [NaN, 1.5, 0, 1001]) {
    expect(await store.listStartReceipts(limit).catch((error: unknown) => error)).toMatchObject({
      message: 'Receipt limit must be an integer from 1 to 1000.',
    });
  }
  expect(await store.listStartReceipts(1)).toEqual([]);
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
      retryable: false,
      error: 'launch_preparation_failed',
      forgeRefusal,
    })
  ).toBe(true);
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    _chunk: unknown,
    callback?: () => void
  ) => {
    callback?.();
    return true;
  }) as typeof process.stdout.write);
  try {
    await triggerCommand(host, 'list', [], {});
    const [listed] = JSON.parse(stdout.mock.calls.map(call => String(call[0])).join('')) as {
      refusedBindings: unknown[];
    }[];
    expect(listed.refusedBindings).toEqual([
      {
        bindingId: 'refused',
        status: 'rejected',
        error: 'launch_preparation_failed',
        forgeRefusal,
        refusal: null,
      },
    ]);
  } finally {
    stdout.mockRestore();
  }
});

test('trigger list shows the typed refusal a database store recorded beside its error', async () => {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-list-refusal-')));
  const db = new SqliteAdapter(join(root, 'store.db'));
  const spies = [
    spyOn(connection, 'getDatabase').mockReturnValue(db),
    spyOn(connection, 'getDialect').mockReturnValue(sqliteDialect),
    spyOn(connection, 'getDatabaseType').mockReturnValue('sqlite'),
  ];
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    _chunk: unknown,
    callback?: () => void
  ) => {
    callback?.();
    return true;
  }) as typeof process.stdout.write);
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
        retryable: false,
        error: 'launch_preparation_failed',
        refusal: 'no_default_provider',
      })
    ).toBe(true);
    await triggerCommand(host, 'list', [], {});
    const [listed] = JSON.parse(stdout.mock.calls.map(call => String(call[0])).join('')) as {
      refusedBindings: unknown[];
    }[];
    expect(listed.refusedBindings).toEqual([
      {
        bindingId: 'refused',
        status: 'rejected',
        error: 'launch_preparation_failed',
        forgeRefusal: null,
        refusal: { reason: 'no_default_provider' },
      },
    ]);
  } finally {
    stdout.mockRestore();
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
    const stdout = spyOn(process.stdout, 'write').mockImplementation(((
      _chunk: unknown,
      callback?: () => void
    ) => {
      callback?.();
      return true;
    }) as typeof process.stdout.write);
    try {
      await triggerCommand(host, 'list', [], {});
      const [receipt] = JSON.parse(stdout.mock.calls.map(call => String(call[0])).join('')) as {
        runLimit: unknown;
      }[];
      expect(receipt?.runLimit).toEqual(listed);
    } finally {
      stdout.mockRestore();
    }
  }
});

/** Accept one binding for `workflowYaml` and drain it; returns the prepared request or the error. */
async function prepareTriggerInputs(
  workflowYaml: string,
  inputs: ResourceStartBindingIntent['launch']['inputs'],
  eventInputs?: ResourceStartBindingIntent['eventInputs']
): Promise<{
  host: WorkflowHost;
  receiptId: string;
  prepared?: Awaited<ReturnType<WorkflowHost['deps']['store']['getResourceStartRequest']>>;
  error?: unknown;
}> {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-store-')));
  const project = join(await realpath(root), 'project');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  await writeFile(join(project, '.archon/workflows/portable.yaml'), workflowYaml);
  const previousHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = join(root, 'home');
  registerBuiltinProviders();
  setPlatformPolicies([]);
  const host = await hostForTest();
  await registerFolder(host.records.codebases, project, 'portable');
  const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
  if (!user) throw new Error('Expected test identity');
  const receipt = acceptance(
    {
      bindingId: 'mapped',
      bindingRevision: null,
      hostId: 'host',
      runAsUserId: user.id,
      resource: 'portable',
      capacity: 1,
      overlap: 'queue',
      launch: { cwd: project, workflowName: 'portable', inputs, isolation: { kind: 'in-place' } },
      ...(eventInputs ? { eventInputs } : {}),
    },
    'mapped'
  );
  await host.deps.store.acceptStartReceipt(receipt);
  const admitted: string[] = [];
  try {
    await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: async id => {
        admitted.push(id);
        return null;
      },
    });
  } catch (error) {
    return { host, receiptId: receipt.receipt.id, error };
  } finally {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  }
  const [id] = admitted;
  return {
    host,
    receiptId: receipt.receipt.id,
    prepared: id ? await host.deps.store.getResourceStartRequest(id) : undefined,
  };
}

const undeclaredWorkflow =
  'name: portable\ndescription: No inputs\nnodes:\n  - id: result\n    bash: echo done\n';

test('preparation refuses event-mapped inputs for a workflow that declares none', async () => {
  const { host, receiptId, error } = await prepareTriggerInputs(
    undeclaredWorkflow,
    {},
    { order_id: 'from-the-event' }
  );
  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).errors[0]).toMatchObject({
    message: expect.stringContaining(
      "Workflow 'portable' declares no inputs; a trigger cannot pass event-mapped input 'order_id'"
    ),
  });
  expect((await host.deps.store.getStartReceipt(receiptId))?.bindings[0]).toMatchObject({
    status: 'rejected',
    error: 'launch_preparation_failed',
    forgeRefusal: null,
  });
});

test('preparation passes literal inputs through to a workflow that declares none', async () => {
  const { error, prepared } = await prepareTriggerInputs(undeclaredWorkflow, { mode: 'nightly' });
  expect(error).toBeUndefined();
  expect(prepared?.launch.run.metadata).toMatchObject({ inputs: { mode: 'nightly' } });
});

test('preparation passes event-mapped inputs to a workflow that declares them', async () => {
  const { error, prepared } = await prepareTriggerInputs(
    'name: portable\ndescription: Declared\ninputs:\n  order_id:\n    type: string\n    required: true\nnodes:\n  - id: result\n    bash: echo done\n',
    {},
    { order_id: 'from-the-event' }
  );
  expect(error).toBeUndefined();
  expect(prepared?.launch.run.metadata).toMatchObject({ inputs: { order_id: 'from-the-event' } });
});

/** A registered project, a user, and a timer config that fires `portable` on host `host`. */
async function fireFixture(fileStore = false): Promise<{
  stateRoot: string;
  host: WorkflowHost;
  project: string;
  userId: string;
  configPath: string;
  inputsPath: string;
  restore: () => void;
}> {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-store-')));
  const project = join(await realpath(root), 'project');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  await writeFile(join(project, '.archon/workflows/portable.yaml'), undeclaredWorkflow);
  const previousHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = join(root, 'home');
  registerBuiltinProviders();
  setPlatformPolicies([]);
  const stateRoot = join(root, 'state');
  const host = fileStore ? await createFileWorkflowHost(stateRoot) : await hostForTest();
  await registerFolder(host.records.codebases, project, 'portable');
  const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
  if (!user) throw new Error('Expected test identity');
  const configPath = join(root, 'timer.json');
  await writeFile(
    configPath,
    JSON.stringify({
      version: 1,
      sourceInstanceId: 'timer',
      binding: {
        bindingId: 'fired',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: user.id,
        resource: 'portable',
        capacity: 1,
        overlap: 'queue',
        launch: {
          cwd: project,
          workflowName: 'portable',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
      schedule: { intervalSeconds: 60, runAtLoad: false },
    })
  );
  return {
    stateRoot,
    host,
    project,
    userId: user.id,
    configPath,
    inputsPath: join(root, 'inputs.json'),
    restore: () => {
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
    },
  };
}

const noDispatch = async (): Promise<null> => null;
/** An environment with no calling node, whatever the shell running the tests exports. */
const NO_RUN: NodeJS.ProcessEnv = {};

type PrintedReceipt = {
  id: string;
  bindings: {
    status: string;
    ownerId: string | null;
    requestStatus: string | null;
    disposition: { status: string; requestId: string } | null;
    /** `trigger inspect` rejoins the fire's choices onto the intent it reads back. */
    intent?: { startOverrides?: unknown } | null;
  }[];
};

/** Runs `fire` with stdout and stderr captured: the receipt it printed, and its stderr. */
async function captureFire(
  run: () => Promise<void>
): Promise<{ printed: PrintedReceipt; stderr: string }> {
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    _chunk: unknown,
    callback?: () => void
  ) => {
    callback?.();
    return true;
  }) as typeof process.stdout.write);
  try {
    await run();
    const output = stdout.mock.calls
      .map(call => String(call[0]))
      .find(chunk => chunk.startsWith('{\n'));
    if (!output) throw new Error('Expected printed receipt');
    return {
      printed: JSON.parse(output) as PrintedReceipt,
      stderr: stderr.mock.calls.map(call => String(call[0])).join(''),
    };
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
  }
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
    expect(stderr).toContain(`recover-preparation ${printed.id} fired --owner stuck`);
    expect((await store.getStartReceipt(printed.id))?.bindings[0]?.status).toBe('preparing');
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
      retryable: false,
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
    ).rejects.toThrow('launch_preparation_failed');
  } finally {
    restore();
  }
});

test('a replayed delivery whose preparation failed reports the stored receipt', async () => {
  const { host, configPath, inputsPath, restore } = await fireFixture();
  await writeFile(inputsPath, JSON.stringify({ order_id: 'from-the-event' }));
  const options = { binding: configPath, inputs: inputsPath, deliveryId: 'refused-once' };
  const deps = { dispatch: noDispatch, env: NO_RUN };
  try {
    await expect(triggerCommand(host, 'fire', [], options, deps)).rejects.toThrow(
      'declares no inputs'
    );
    const { printed } = await captureFire(() => triggerCommand(host, 'fire', [], options, deps));
    expect(printed.bindings[0]).toMatchObject({ status: 'rejected', disposition: null });
  } finally {
    restore();
  }
});

test('fire reports why preparation refused while the receipt keeps only the stage', async () => {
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
    });
    expect(JSON.stringify(stored)).not.toContain('declares no inputs');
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
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    _chunk: unknown,
    callback?: () => void
  ) => {
    callback?.();
    return true;
  }) as typeof process.stdout.write);
  try {
    // The fired binding prepares and admits; only the other one fails.
    await triggerCommand(
      host,
      'fire',
      [],
      { binding: configPath },
      { dispatch: noDispatch, env: NO_RUN }
    );
    const written = stderr.mock.calls.map(call => String(call[0])).join('');
    expect(written).toContain("cannot pass event-mapped input 'order_id'");
    const receipts = await host.deps.store.listStartReceipts(10);
    const fired = receipts.find(receipt => receipt.sourceInstanceId === 'timer');
    const stored = fired ? await host.deps.store.getStartReceipt(fired.id) : undefined;
    expect(stored?.bindings[0]?.status).not.toBe('rejected');
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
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
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = spyOn(process.stdout, 'write').mockImplementation(((
      _chunk: unknown,
      callback?: () => void
    ) => {
      callback?.();
      return true;
    }) as typeof process.stdout.write);
    try {
      await triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath },
        { dispatch: noDispatch, env: NO_RUN }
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
      stdout.mockClear();
      const started: string[] = [];
      await triggerCommand(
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
      );
      expect(started).toHaveLength(1);
      expect(await store.getWorkflowRun(started[0]!)).toMatchObject({ status: 'pending' });
      const output = stdout.mock.calls
        .map(call => String(call[0]))
        .find(chunk => chunk.startsWith('{\n'));
      if (!output) throw new Error('Expected printed receipt');
      const printed: { id: string; bindings: { requestStatus: string }[] } = JSON.parse(output);
      expect(printed.id).not.toBe(older.id);
      expect(printed.bindings[0].requestStatus).toBe('admitted');
      expect(stderr.mock.calls.map(call => String(call[0])).join('')).toContain(
        `Queued request '${request.id}' is invalid`
      );
      await expect(
        triggerCommand(host, 'drain', [], { host: 'host' }, { dispatch: noDispatch })
      ).rejects.toThrow('resource start operation');
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
      restore();
    }
  }
);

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
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    _chunk: unknown,
    callback?: () => void
  ) => {
    callback?.();
    return true;
  }) as typeof process.stdout.write);
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const deliveries = ['first', 'second'];
    for (const deliveryId of deliveries)
      await triggerCommand(
        host,
        'fire',
        [],
        { binding: configPath, deliveryId },
        { dispatch: noDispatch, env: NO_RUN }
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
    stdout.mockClear();
    stderr.mockClear();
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
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(await readFile(path, 'utf8')).toBe(damaged);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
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
  const receipt = acceptance(
    {
      bindingId: 'missing-user',
      bindingRevision: null,
      hostId: 'host',
      runAsUserId: randomUUID(),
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
    const preparation = (caught as AggregateError).errors[0] as AggregateError;
    expect(preparation).toBeInstanceOf(AggregateError);
    expect(preparation.message).toContain('run_as_user_failed');
    expect(preparation.errors[0].message).toBe('The configured run-as user no longer exists.');
    expect(preparation.errors[1]).toBe(statusError);
    expect((await host.deps.store.getStartReceipt(receipt.receipt.id))?.bindings[0]).toMatchObject({
      status: 'preparing',
      error: null,
    });
  } finally {
    fail.mockRestore();
  }
});

test('a triggered run pauses at a gate and an attention wait and continues after each answer', async () => {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-pause-')));
  const project = join(await realpath(root), 'project');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  await writeFile(
    join(project, '.archon/workflows/portable.yaml'),
    [
      'name: portable',
      'description: Pauses twice after a trigger start',
      'worktree:',
      '  enabled: false',
      'nodes:',
      '  - id: review',
      '    approval:',
      '      message: Approve the draft?',
      '  - id: ask',
      '    depends_on: [review]',
      '    wait:',
      '      attention: Anything else?',
      '  - id: after',
      '    depends_on: [ask]',
      '    bash: echo after >> after-count',
      '',
    ].join('\n')
  );
  const previousHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = join(root, 'home');
  registerBuiltinProviders();
  setPlatformPolicies([]);
  try {
    const host = await hostForTest();
    await registerFolder(host.records.codebases, project, 'portable');
    const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
    if (!user) throw new Error('Expected test identity');
    await host.deps.store.acceptStartReceipt(
      acceptance(
        {
          bindingId: 'pausing',
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: user.id,
          resource: 'portable',
          capacity: 1,
          overlap: 'queue',
          launch: {
            cwd: project,
            workflowName: 'portable',
            inputs: {},
            isolation: { kind: 'in-place' },
          },
        },
        'pausing'
      )
    );
    const admitted: string[] = [];
    await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: async id => {
        admitted.push(id);
        return null;
      },
    });
    const [runId] = admitted;
    if (!runId) throw new Error('The trigger admitted no run');
    await startAdmittedResourceStart({
      host,
      hostId: 'host',
      requestId: runId,
      createPlatform: () => new HeadlessPlatform(),
    });
    expect(await host.deps.store.getWorkflowRun(runId)).toMatchObject({
      status: 'paused',
      metadata: { approval: { nodeId: 'review' } },
    });

    const answerAndContinue = async (answer: string): Promise<void> => {
      await host.operations.approveWorkflow(runId, answer, { kind: 'operator' }, { via: 'cli' });
      const run = await host.deps.store.getWorkflowRun(runId);
      if (!run) throw new Error('The run disappeared');
      const admission = await host.engine.resume({
        run,
        platform: new HeadlessPlatform(),
        conversationId: `trigger-${runId}`,
        cwd: project,
        userMessage: '',
      });
      await admission.settled;
    };

    await answerAndContinue('approved');
    expect(await host.deps.store.getWorkflowRun(runId)).toMatchObject({
      status: 'paused',
      metadata: { wait: { kind: 'attention', nodeId: 'ask' } },
    });

    await answerAndContinue('nothing else');
    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('completed');
    expect(await readFile(join(project, 'after-count'), 'utf8')).toBe('after\n');
  } finally {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  }
});

test("a fire's config and models are stored with the receipt, and the start it executes runs on them", async () => {
  // The file store keeps the whole host: a run config layer is sealed and unsealed there.
  const { host, project, configPath, restore } = await fireFixture(true);
  // The node the start runs proves which config layer reached it.
  await writeFile(
    join(project, '.archon/workflows/portable.yaml'),
    'name: portable\ndescription: Portable trigger\nworktree:\n  enabled: false\nnodes:\n  - id: result\n    bash: printf %s "$CONFIG_PROOF" > proof\n'
  );
  await writeFile(join(project, '.archon/config.yaml'), 'assistant: codex\n');
  const layer = join(project, '..', 'one-off.yaml');
  await writeFile(layer, 'env:\n  CONFIG_PROOF: one-off\n');
  try {
    // Recorded, not executed: the request is read back before anything runs.
    await triggerCommand(
      host,
      'fire',
      [],
      { binding: configPath, config: layer, model: ['@reviewer=codex/gpt-5.5'] },
      { dispatch: noDispatch }
    );
    const [receipt] = await host.deps.store.listStartReceipts(10);
    const stored = await host.deps.store.getStartReceipt(receipt.id);
    expect(stored?.bindings[0]?.intent?.startOverrides).toEqual({
      config: { path: layer },
      models: { aliases: { '@reviewer': 'codex/gpt-5.5' } },
    });
    const disposition = stored?.bindings[0]?.disposition;
    if (disposition?.status !== 'admitted') throw new Error('Expected the start to be admitted');
    expect(await stat(join(project, 'proof')).catch(() => null)).toBeNull();

    await triggerCommand(host, 'execute', [disposition.requestId], { host: 'host' });
    const deadline = Date.now() + 30_000;
    while (
      (await host.deps.store.getWorkflowRun(disposition.runId))?.status !== 'completed' &&
      Date.now() < deadline
    )
      await new Promise(resolve => setTimeout(resolve, 20));
    expect((await host.deps.store.getWorkflowRun(disposition.runId))?.status).toBe('completed');
    expect(await readFile(join(project, 'proof'), 'utf8')).toBe('one-off');

    // `trigger inspect` shows them, as the CLI reference promises: the operator reads a
    // start's config and models here rather than in the binding file the fire left alone.
    const stdout = spyOn(process.stdout, 'write').mockImplementation(((
      _chunk: unknown,
      callback?: () => void
    ) => {
      callback?.();
      return true;
    }) as typeof process.stdout.write);
    try {
      await triggerCommand(host, 'inspect', [receipt.id], {});
      // Read before `mockRestore`, which clears the recorded calls with the mock.
      const inspected = JSON.parse(
        stdout.mock.calls.map(call => String(call[0])).join('')
      ) as PrintedReceipt;
      expect(inspected.bindings[0]?.intent?.startOverrides).toEqual({
        config: { path: layer },
        models: { aliases: { '@reviewer': 'codex/gpt-5.5' } },
      });
    } finally {
      stdout.mockRestore();
    }
  } finally {
    restore();
  }
}, 60_000);

test('trigger execute accepts a start that ends at its own cancel node', async () => {
  const { host, project, configPath, restore } = await fireFixture();
  await writeFile(
    join(project, '.archon/workflows/portable.yaml'),
    'name: portable\ndescription: Portable trigger\nworktree:\n  enabled: false\nnodes:\n  - id: stop\n    cancel: nothing to start\n'
  );
  try {
    await triggerCommand(host, 'fire', [], { binding: configPath }, { dispatch: noDispatch });
    const [receipt] = await host.deps.store.listStartReceipts(10);
    const disposition = (await host.deps.store.getStartReceipt(receipt.id))?.bindings[0]
      ?.disposition;
    if (disposition?.status !== 'admitted') throw new Error('Expected the start to be admitted');

    await triggerCommand(host, 'execute', [disposition.requestId], { host: 'host' });
    expect(await host.deps.store.getWorkflowRun(disposition.runId)).toMatchObject({
      status: 'cancelled',
      metadata: { cancelled_by_node: { node_id: 'stop', reason: 'nothing to start' } },
    });
  } finally {
    restore();
  }
}, 60_000);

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
  const output: string[] = [];
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    chunk: unknown,
    callback?: () => void
  ) => {
    output.push(String(chunk));
    callback?.();
    return true;
  }) as typeof process.stdout.write);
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

    await triggerCommand(
      host,
      'fire',
      [],
      { binding: configPath },
      { dispatch: noDispatch, env: node(requester.id) }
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
    output.length = 0;
    await triggerCommand(host, 'inspect', [disposition.requestId], {});
    expect(JSON.parse(output.join(''))).toMatchObject({ requestedBy: origin });
    output.length = 0;
    expect(await workflowGetCommand(host, disposition.runId, true)).toBe(0);
    expect(JSON.parse(output.join(''))).toMatchObject({
      id: disposition.runId,
      requested_by: origin,
    });
  } finally {
    stdout.mockRestore();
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
  const output: string[] = [];
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    chunk: unknown,
    callback?: () => void
  ) => {
    output.push(String(chunk));
    callback?.();
    return true;
  }) as typeof process.stdout.write);
  try {
    await triggerCommand(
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
    output.length = 0;
    expect(
      await workflowAttentionCommand(host, project, undefined, {
        notices: true,
        since: '24h',
        json: true,
        labels: [],
      })
    ).toBe(0);
    const { notices } = JSON.parse(output.join(''));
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
    stdout.mockRestore();
    restore();
  }
});

test('a hand-off at the notice limit is skipped and remains inspectable', async () => {
  const { host, project, configPath, restore } = await fireFixture(true);
  const store = host.deps.store;
  const output: string[] = [];
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    chunk: unknown,
    callback?: () => void
  ) => {
    output.push(String(chunk));
    callback?.();
    return true;
  }) as typeof process.stdout.write);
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
    output.length = 0;
    await triggerCommand(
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
    );
    const receipt = JSON.parse(output.at(-1) ?? '');
    expect(receipt.bindings).toMatchObject([
      {
        status: 'complete',
        error: null,
        disposition: { status: 'skipped', blocker: { kind: 'run', id: holder.run.id } },
      },
    ]);
    const requestId = receipt.bindings[0].disposition.requestId;
    for (const id of [receipt.id, requestId]) {
      output.length = 0;
      await triggerCommand(host, 'inspect', [id], {});
      const inspected = JSON.parse(output.join(''));
      if (id === receipt.id)
        expect(inspected.bindings).toMatchObject([
          { status: 'complete', error: null, disposition: { status: 'skipped', requestId } },
        ]);
      else expect(inspected).toMatchObject({ status: 'skipped', id: requestId });
    }
    expect(await store.getWorkflowRun(requestId)).toBeNull();
    expect((await store.getWorkflowRun(source.id))?.status).toBe('completed');
    const notices =
      (await store.listEventsForRuns([source.id], ['workflow_notice'])).get(source.id) ?? [];
    expect(notices).toHaveLength(WORKFLOW_NOTICE_LIMITS.perRun);
    expect(notices.map(event => event.data)).toEqual(
      Array.from({ length: WORKFLOW_NOTICE_LIMITS.perRun }, () => ({
        text: 'Author notice',
        node: 'author',
        labels: {},
      }))
    );
  } finally {
    stdout.mockRestore();
    restore();
  }
});

test('launch diagnostics retain all lines in both inspect forms and workflow get', async () => {
  const { host, configPath, restore } = await fireFixture(true);
  const output: string[] = [];
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    chunk: unknown,
    callback?: () => void
  ) => {
    output.push(String(chunk));
    callback?.();
    return true;
  }) as typeof process.stdout.write);
  const diagnostic = 'delivery preparation failed\nsecond diagnostic line';
  try {
    await triggerCommand(
      host,
      'fire',
      [],
      { binding: configPath },
      { dispatch: noDispatch, env: NO_RUN }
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
        createPlatform: () => {
          throw new Error(diagnostic);
        },
      })
    ).rejects.toThrow(diagnostic);
    for (const id of [receipt.id, binding.disposition.requestId]) {
      output.length = 0;
      await triggerCommand(host, 'inspect', [id], {});
      const inspected = JSON.parse(output.join(''));
      expect(id === receipt.id ? inspected.bindings[0].run : inspected.run).toMatchObject({
        id: runId,
        status: 'failed',
        error: diagnostic,
      });
    }
    output.length = 0;
    await workflowGetCommand(host, runId, true);
    const got = JSON.parse(output.join(''));
    expect(got.metadata.error).toBe(diagnostic);
    expect(got.terminal_record.error).toBe(diagnostic);
  } finally {
    stdout.mockRestore();
    restore();
  }
});
