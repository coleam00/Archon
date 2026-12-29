// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTempTree } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { StartHeldError, deadlineWaitCursor } from '@archon/workflows/store';
import {
  type PreparedWorkflowLaunch,
  type ResourceStartBindingIntent,
} from '@archon/workflows/schemas/resource-start';
import { START_PROVIDERS_METADATA_KEY } from '@archon/workflows/schemas/prepared-launch';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { createWorkflowStore } from '../workflows/store-adapter';
import { createSqlWorkflowHost } from '../workflows/sql-host';
import { drainResourceStartHost } from '../workflows/resource-start-host';
import { registerFolder } from '../handlers/clone';
import { setPlatformPolicies } from '../platforms/registry';
import { readItem } from '@archon/workflows/item-read';
import { itemStoppedMetadata } from '@archon/workflows/schemas/run-metadata';
import { attentionQueueSource } from '../operations/attention-queue';
import { ensureItem } from './items';
import { executeWorkflow } from '@archon/workflows/executor';
import type { IWorkflowPlatform, WorkflowDeps } from '@archon/workflows/deps';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import { providerRegistry } from '@archon/providers';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const CODEBASE_ID = '33333333-3333-4333-8333-333333333333';
const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root = '';

function launch({
  codebaseId = CODEBASE_ID,
  cwd,
}: {
  codebaseId?: string;
  cwd?: string;
} = {}): PreparedWorkflowLaunch {
  const id = crypto.randomUUID();
  return {
    version: 2,
    run: { id, workflow_name: 'test', codebase_id: codebaseId, user_message: '', metadata: {} },
    execution: {
      cwd: cwd ?? `/tmp/test/${id}`,
      conversationId: id,
      isolation: { kind: 'in-place' },
    },
  };
}

function binding(
  cwd: string,
  overrides: Partial<ResourceStartBindingIntent> = {}
): ResourceStartBindingIntent {
  return {
    bindingId: 'binding',
    bindingRevision: null,
    hostId: 'host',
    runAsUserId: USER_ID,
    resource: 'pool',
    capacity: 1,
    overlap: 'queue',
    launch: { cwd, workflowName: 'held', inputs: {}, isolation: { kind: 'in-place' } },
    ...overrides,
  };
}

async function accept(
  store: ReturnType<typeof createWorkflowStore>,
  intent: ResourceStartBindingIntent,
  itemKey?: string
): Promise<string> {
  const id = crypto.randomUUID();
  await store.acceptStartReceipt({
    receipt: {
      id,
      sourceInstanceId: 'held',
      deliveryId: null,
      contentDigest: id,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
      ...(itemKey === undefined ? {} : { itemKey }),
    },
    outcome: 'matched',
    bindings: [intent],
  });
  return id;
}

async function bindingStatus(receiptId: string) {
  const rows = await getDatabase().query<{ status: string; owner: string | null }>(
    'SELECT preparation_status AS status, preparation_owner AS owner FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
    [receiptId]
  );
  return rows.rows[0];
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-install-hold-'));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
  await getDatabase().query(
    `INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Test')`,
    [USER_ID]
  );
  await getDatabase().query(
    `INSERT INTO remote_agent_codebases (id, name, default_cwd, ai_assistant_type) VALUES ($1, 'test', '/tmp/test', 'claude')`,
    [CODEBASE_ID]
  );
});

afterEach(async () => {
  await closeDatabase();
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await removeTempTree(root);
});

describe('install hold', () => {
  test('is kept as first set until withdrawn, and outlives the connection that set it', async () => {
    const store = createWorkflowStore();
    const { hold, alreadySet } = await store.setHold({
      target: { scope: 'install' },
      setBy: 'first',
      reason: null,
    });
    expect(alreadySet).toBe(false);
    expect(hold.setId).toEqual(expect.any(String));
    expect(
      await store.setHold({ target: { scope: 'install' }, setBy: 'second', reason: null })
    ).toEqual({ hold, alreadySet: true });

    await closeDatabase();
    resetDatabase();
    expect((await store.listHolds()).holds).toEqual([hold]);

    expect(await store.withdrawHold({ scope: 'install' })).toEqual({
      withdrawn: 'hold',
      hold,
      allows: [],
    });
    expect((await store.listHolds()).holds).toEqual([]);
    expect(await store.withdrawHold({ scope: 'install' })).toEqual({ withdrawn: null });
  });

  test('a binding prepared under the hold is pending again, and is admitted once after the withdrawal', async () => {
    const store = createWorkflowStore();
    const receiptId = await accept(store, binding('/tmp/test'));
    const identity = { receiptId, bindingId: 'binding', ownerId: 'owner' };
    // A fault stopped an earlier try.
    await store.claimStartBindingPreparation(identity);
    await store.resetStartBindingPreparation({ ...identity, problem: 'EBUSY' });
    expect(await store.listStartsNotPrepared()).toMatchObject([{ receiptId, reason: 'EBUSY' }]);
    // Under a hold, the hold is why it waits.
    await store.setHold({ target: { scope: 'install' }, setBy: 'operator', reason: null });
    expect(await store.listStartsNotPrepared()).toEqual([]);
    await store.withdrawHold({ scope: 'install' });
    expect(await store.claimStartBindingPreparation(identity)).toBe(true);
    const { hold } = await store.setHold({
      target: { scope: 'install' },
      setBy: 'operator',
      reason: null,
    });

    const held = launch();
    expect(await store.completeStartBindingPreparation({ ...identity, launch: held })).toEqual({
      status: 'held',
      holds: [hold],
    });
    expect(await bindingStatus(receiptId)).toEqual({ status: 'pending', owner: null });
    // This try got past the fault, so its reason is gone.
    expect((await store.getStartReceipt(receiptId))?.bindings[0]?.error).toBeNull();
    expect(await store.getResourceStartRequest(held.run.id)).toBeNull();
    expect(await store.getWorkflowRun(held.run.id)).toBeNull();
    expect(await store.listHeldStarts()).toMatchObject([
      { kind: 'trigger', receiptId, bindingId: 'binding', hostId: 'host', workflow: 'held' },
    ]);

    await store.withdrawHold({ scope: 'install' });
    const again = { ...identity, ownerId: 'after-withdraw' };
    expect(await store.claimStartBindingPreparation(again)).toBe(true);
    const admitted = launch();
    expect(await store.completeStartBindingPreparation({ ...again, launch: admitted })).toEqual({
      status: 'admitted',
      requestId: admitted.run.id,
      runId: admitted.run.id,
    });
    expect(await store.claimStartBindingPreparation(again)).toBe(false);
  });

  test('a stop is held back while its item waits for a start to be prepared, and while it is queued', async () => {
    const project = join(await realpath(root), 'stop-project');
    await mkdir(project, { recursive: true });
    const host = createSqlWorkflowHost();
    const store = host.deps.store;
    await registerFolder(host.records.codebases, project, 'project');
    const codebase = await host.records.codebases.findCodebaseByDefaultCwd(project);
    if (codebase === null) throw new Error('The project did not register');
    await getDatabase().withTransaction(query => ensureItem(query, codebase.id, 'issue-2'));

    const run = await store.createWorkflowRun({
      workflow_name: 'held',
      user_message: '',
      codebase_id: codebase.id,
      item_key: 'issue-2',
    });
    await store.claimPendingWorkflowRun(run.id);
    await store.completeWorkflowRun(
      run.id,
      { duration_ms: 1 },
      itemStoppedMetadata('The step needs a decision.'),
      { outcome: { kind: 'enum', value: 'replan' } }
    );
    const stopped = async () =>
      (await store.listStoppedItemRuns()).flatMap(entry => ('id' in entry ? [entry.id] : []));
    expect(await stopped()).toEqual([run.id]);

    const holder = launch();
    expect(
      await store.admitResourceStart({
        resource: 'pool',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: holder,
      })
    ).toMatchObject({ status: 'admitted' });

    // Waiting before preparation, the start names the item: the item reads once, as held, not
    // a held start beside the stale stop. Preparing it keeps that true.
    const receiptId = await accept(store, binding(project), 'issue-2');
    await store.setHold({ target: { scope: 'install' }, setBy: 'operator', reason: null });
    expect(await stopped()).toEqual([]);
    expect(await bindingStatus(receiptId)).toEqual({ status: 'pending', owner: null });

    await store.withdrawHold({ scope: 'install' });
    const identity = { receiptId, bindingId: 'binding', ownerId: 'owner' };
    await store.claimStartBindingPreparation(identity);
    expect(await stopped()).toEqual([]);

    // Prepared on the item's own project with the resource held, it is a queued step start that
    // no run caused: the item waits for it and stands `queued`, so the old stop stays held back
    // until that start's run exists, which closes it.
    const prepared = launch({ codebaseId: codebase.id, cwd: project });
    expect(
      await store.completeStartBindingPreparation({ ...identity, launch: prepared })
    ).toMatchObject({ status: 'queued', requestId: prepared.run.id });
    expect(await store.getWorkflowRun(prepared.run.id)).toBeNull();
    expect(await stopped()).toEqual([]);
  });

  test('a queued request is not drained under the hold, and is after the withdrawal', async () => {
    const store = createWorkflowStore();
    const start = (prepared: PreparedWorkflowLaunch) =>
      store.admitResourceStart({
        resource: 'pool',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: prepared,
      });
    const holder = launch();
    const queued = launch();
    await start(holder);
    expect(await start(queued)).toMatchObject({ status: 'queued' });
    await store.setHold({ target: { scope: 'install' }, setBy: 'operator', reason: null });
    // Admitted before the hold, so its claim is not new work.
    expect(await store.claimPendingWorkflowRun(holder.run.id)).toMatchObject({
      status: 'running',
    });
    await store.completeWorkflowRun(holder.run.id, { duration_ms: 1 });

    expect(await store.drainResourceStarts({ resource: 'pool', hostId: 'host' })).toEqual([]);
    expect(await store.listHeldStarts()).toMatchObject([
      { kind: 'queued', requestId: queued.run.id, resource: 'pool', workflow: 'test' },
    ]);
    // The capacity list shows the queue the drain considers, so a held start is not in it.
    expect(await store.listResourceSlots({ resources: ['pool'] })).toMatchObject([
      { resource: 'pool', holders: [], queued: [] },
    ]);
    await store.withdrawHold({ scope: 'install' });
    expect(await store.listResourceSlots({ resources: ['pool'] })).toMatchObject([
      { resource: 'pool', queued: [{ requestId: queued.run.id, hostId: 'host' }] },
    ]);
    expect(await store.drainResourceStarts({ resource: 'pool', hostId: 'host' })).toEqual([
      { status: 'admitted', requestId: queued.run.id, runId: queued.run.id },
    ]);
  });

  test('a hand start is refused while held; a child run and an admitted run are not', async () => {
    const store = createWorkflowStore();
    const admittedBefore = launch();
    await store.admitResourceStart({
      resource: 'pool',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: admittedBefore,
    });
    const hand = await store.createWorkflowRun({
      id: crypto.randomUUID(),
      workflow_name: 'test',
      user_message: '',
    });
    const parent = await store.createWorkflowRun({ workflow_name: 'test', user_message: '' });
    expect(await store.claimPendingWorkflowRun(parent.id)).toMatchObject({ status: 'running' });
    const child = await store.createWorkflowRun({
      workflow_name: 'test',
      user_message: '',
      parent_run_id: parent.id,
    });
    const { hold } = await store.setHold({
      target: { scope: 'install' },
      setBy: 'operator',
      reason: null,
    });

    const refused = await store.claimPendingWorkflowRun(hand.id).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(StartHeldError);
    expect((refused as StartHeldError).holds).toEqual([hold]);
    expect((await store.getWorkflowRun(hand.id))?.status).toBe('pending');
    const waiting = launch();
    waiting.run.id = hand.id;
    expect(
      await store
        .admitPendingRun({ resource: 'other', capacity: 1, launch: waiting })
        .catch((error: unknown) => error)
    ).toBeInstanceOf(StartHeldError);
    expect(await store.getResourceStartRequest(hand.id)).toBeNull();

    expect(await store.claimPendingWorkflowRun(child.id)).toMatchObject({ status: 'running' });
    expect(await store.claimPendingWorkflowRun(admittedBefore.run.id)).toMatchObject({
      status: 'running',
    });

    await store.withdrawHold({ scope: 'install' });
    expect(await store.claimPendingWorkflowRun(hand.id)).toMatchObject({ status: 'running' });
  });

  test('a hand start cancelled under the hold is told it is no longer pending', async () => {
    const store = createWorkflowStore();
    const hand = await store.createWorkflowRun({
      id: crypto.randomUUID(),
      workflow_name: 'test',
      user_message: '',
    });
    await store.setHold({ target: { scope: 'install' }, setBy: 'operator', reason: null });
    await store.cancelWorkflowRun(hand.id);
    const waiting = launch();
    waiting.run.id = hand.id;

    const refused = await store
      .admitPendingRun({ resource: 'other', capacity: 1, launch: waiting })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(refused).not.toBeInstanceOf(StartHeldError);
  });

  test('a hand start waits at its claim for the withdrawal, or is refused under --no-wait', async () => {
    registerBuiltinProviders();
    const store = createWorkflowStore();
    const messages: string[] = [];
    const platform: IWorkflowPlatform = {
      sendMessage: async (_conversation, message) => {
        messages.push(message);
      },
      getPlatformType: () => 'test',
      getStreamingMode: () => 'batch',
    };
    const deps: WorkflowDeps = {
      store,
      providers: providerRegistry,
      getAgentProvider: () => {
        throw new Error('Unexpected agent work');
      },
      loadConfig: async () => ({
        assistant: 'claude',
        assistants: { claude: {}, codex: {} },
        commands: {},
        defaults: { loadDefaultCommands: false, loadDefaultWorkflows: false },
      }),
    };
    const start = (noWait: boolean) =>
      executeWorkflow(
        deps,
        platform,
        'conversation',
        root,
        makeTestResolvedWorkflow({
          name: 'hand',
          mutates_checkout: false,
          nodes: [{ id: 'work', bash: 'true' }],
        }),
        '',
        undefined,
        { codebaseId: CODEBASE_ID, noWait }
      );
    await store.setHold({ target: { scope: 'install' }, setBy: 'operator', reason: null });

    const refused = await start(true);
    if (refused.success) throw new Error('the start was not refused');
    expect(refused.error).toContain('held by the hold on the install (set by operator');
    expect((await store.getWorkflowRun(String(refused.workflowRunId)))?.status).toBe('cancelled');

    const waited = start(false);
    try {
      for (let tries = 0; !messages.some(m => m.includes('the hold on the install')); tries++) {
        if (tries > 100) throw new Error('the start did not wait for the hold');
        await Bun.sleep(50);
      }
    } finally {
      await store.withdrawHold({ scope: 'install' });
    }
    expect(await waited).toMatchObject({ success: true });
  });

  test.each([
    [2, 'admitted'],
    [1, 'skipped'],
  ] as const)(
    'after the withdrawal a held overlap: skip start on capacity %i beside an older queued request is %s',
    async (capacity, outcome) => {
      registerBuiltinProviders();
      setPlatformPolicies([]);
      const project = join(await realpath(root), 'project');
      await mkdir(join(project, '.archon/workflows'), { recursive: true });
      await writeFile(
        join(project, '.archon/workflows/held.yaml'),
        'name: held\ndescription: Held start\nworktree:\n  enabled: false\nnodes:\n  - id: a\n    bash: echo held\n'
      );
      const host = createSqlWorkflowHost();
      const store = host.deps.store;
      await registerFolder(host.records.codebases, project, 'project');
      const direct = (prepared: PreparedWorkflowLaunch) =>
        store.admitResourceStart({
          resource: 'pool',
          capacity,
          hostId: 'host',
          overlap: 'queue',
          launch: prepared,
        });
      const holders = Array.from({ length: capacity }, () => launch());
      for (const holder of holders) await direct(holder);
      const older = launch();
      expect(await direct(older)).toMatchObject({ status: 'queued' });

      const { hold } = await store.setHold({
        target: { scope: 'install' },
        setBy: 'operator',
        reason: null,
      });
      const receiptId = await accept(
        store,
        binding(project, { overlap: 'skip', capacity }),
        'issue-1'
      );
      for (const holder of holders) {
        await store.claimPendingWorkflowRun(holder.run.id);
        await store.completeWorkflowRun(holder.run.id, { duration_ms: 1 });
      }
      const started: string[] = [];
      const pass = () =>
        drainResourceStartHost({
          ...host,
          hostId: 'host',
          startAdmitted: async id => {
            started.push(id);
            return null;
          },
        });
      // A held pass does not fail: it clears the host's failed drain, and the hold explains the wait.
      await store.recordHostDrain({ hostId: 'host', failure: { cause: 'earlier' } });
      await pass();
      expect(started).toEqual([]);
      expect(await bindingStatus(receiptId)).toEqual({ status: 'pending', owner: null });
      expect(await store.listFailedHostDrains()).toEqual([]);
      const codebase = await host.records.codebases.findCodebaseByDefaultCwd(project);
      await getDatabase().withTransaction(query => ensureItem(query, codebase?.id, 'issue-1'));
      const item = async () => {
        const projectKey = (
          await getDatabase().query<{ project_key: string }>(
            'SELECT project_key FROM remote_agent_items WHERE key = $1',
            ['issue-1']
          )
        ).rows[0]?.project_key;
        return readItem(
          attentionQueueSource(store, {
            findLatestByCodebaseAndWorkingPath: async () => null,
            listActive: async () => [],
          }),
          String(projectKey),
          'issue-1'
        );
      };
      expect(await item()).toMatchObject({
        holds: [hold],
        held: [{ receiptId, bindingId: 'binding', workflow: 'held' }],
      });

      await store.withdrawHold({ scope: 'install' });
      await pass();
      await pass();
      const disposition = (await store.getStartReceipt(receiptId))?.bindings[0]?.disposition;
      expect(disposition?.status).toBe(outcome);
      expect(await item()).toMatchObject({ holds: [], held: [] });
      expect(started).toEqual(
        outcome === 'admitted' && disposition
          ? [older.run.id, disposition.requestId]
          : [older.run.id]
      );
    }
  );
});

/** A run on its own resource, paused on claude's usage limit with its slot given back. */
async function pausedOnClaudeLimit(store: ReturnType<typeof createWorkflowStore>) {
  const paused = launch();
  await store.admitResourceStart({
    resource: 'elsewhere',
    capacity: 1,
    hostId: 'host',
    overlap: 'queue',
    launch: paused,
  });
  await store.claimPendingWorkflowRun(paused.run.id);
  await store.persistWorkflowEvent({
    workflow_run_id: paused.run.id,
    event_type: 'node_failed',
    step_name: 'implement',
    data: { provider: 'claude' },
  });
  const limit = {
    owner: 'node' as const,
    nodeId: 'implement',
    kind: 'quota' as const,
    pauseId: 'limit',
    waitingSince: new Date().toISOString(),
    resumeAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  await store.pauseWorkflowRunForWait(paused.run.id, limit, {
    kind: 'started',
    stepName: 'implement',
  });
  await store.releasePausedRunSlot(paused.run.id, deadlineWaitCursor(limit));
  const reset = () =>
    store.updateWorkflowRun(paused.run.id, {
      metadata: { wait: { ...limit, resumeAt: new Date(Date.now() - 1000).toISOString() } },
    });
  return { runId: paused.run.id, reset };
}

describe('usage-limited start report', () => {
  const queueOn = (
    store: ReturnType<typeof createWorkflowStore>,
    resource: string,
    prepared: PreparedWorkflowLaunch
  ) =>
    store.admitResourceStart({
      resource,
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: prepared,
    });
  const onClaude = (cwd?: string) => {
    const prepared = launch({ cwd });
    prepared.run.metadata[START_PROVIDERS_METADATA_KEY] = ['claude'];
    return prepared;
  };
  const reported = async (store: ReturnType<typeof createWorkflowStore>) =>
    (await store.listUsageLimitedStarts()).map(start => start.requestId);

  test('is empty while the install hold is set, since the drain admits nothing then', async () => {
    const store = createWorkflowStore();
    await pausedOnClaudeLimit(store);
    const held = onClaude();
    expect(await queueOn(store, 'pool', held)).toMatchObject({ status: 'queued' });
    expect(await reported(store)).toEqual([held.run.id]);
    await store.setHold({ target: { scope: 'install' }, setBy: 'operator', reason: null });
    expect(await reported(store)).toEqual([]);
    await store.withdrawHold({ scope: 'install' });
    expect(await reported(store)).toEqual([held.run.id]);
  });

  test("with no run limit, names what each resource's own drain holds for the limit", async () => {
    const store = createWorkflowStore();
    const { reset } = await pausedOnClaudeLimit(store);
    // beta is full, so an older start on a checkout alpha's start shares waits there.
    const holder = launch();
    await queueOn(store, 'beta', holder);
    const older = launch({ cwd: '/tmp/test/shared' });
    expect(await queueOn(store, 'beta', older)).toMatchObject({ status: 'queued' });
    const held = onClaude('/tmp/test/shared');
    expect(await queueOn(store, 'alpha', held)).toMatchObject({ status: 'queued' });
    await store.claimPendingWorkflowRun(holder.run.id);
    await store.completeWorkflowRun(holder.run.id, { duration_ms: 1 });

    // Alpha drains on its own: nothing runs in the shared checkout, so only the limit holds it.
    expect(await reported(store)).toEqual([held.run.id]);
    expect(await store.drainResourceStarts({ resource: 'alpha', hostId: 'host' })).toEqual([]);
    await reset();
    expect(await reported(store)).toEqual([]);
    expect(await store.drainResourceStarts({ resource: 'alpha', hostId: 'host' })).toEqual([
      { status: 'admitted', requestId: held.run.id, runId: held.run.id },
    ]);
    expect(await store.getWorkflowRun(older.run.id)).toBeNull();
  });
});
