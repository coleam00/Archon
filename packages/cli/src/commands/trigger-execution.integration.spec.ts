// @archon-test-isolated
// @archon-test-windows
import { defaultPlatformPolicies } from '@archon/adapters/platform-policies';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { expect, mock, spyOn, test } from 'bun:test';
import { mkdtemp, writeFile, readFile, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import * as connection from '@archon/core/db/connection';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { PostgresAdapter } from '@archon/core/db/adapters/postgres';
import {
  drainResourceStartHost,
  startAdmittedResourceStart,
} from '@archon/core/workflows/resource-start-host';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { startStateOf } from '@archon/core/workflows/start-state';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import {
  acceptance,
  NO_BUNDLED_DEFAULTS,
  NO_RUN,
  noDispatch,
  type PrintedReceipt,
  printedJson,
  triggerStoreFixtures,
  undeclaredWorkflow,
  writeTriggerProject,
} from '../test-support/trigger-store-fixture';
import { registerFolder } from '@archon/core/handlers/clone';
import { startCommand } from './start';
import { triggerCommand } from './trigger';
import { printStartWarnings } from './workflow-run-preflight';

const isolation = await import('@archon/isolation');

// Triggered starts that run through the in-process engine: execution through supplied ports,
// a start cancelled before it is prepared, input pass-through, pauses, run config layers and a
// start that ends at its own cancel node.
const tempRoots = trackTempRoots();
const { hostForTest, fireFixture } = triggerStoreFixtures(tempRoots);

test('receipt preparation and real engine execution use supplied ports without SQL or chat', async () => {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-store-')));
  // Registration stores canonical paths; the temp dir is a symlink on macOS and an
  // 8.3 short name on Windows.
  const project = join(await realpath(root), 'project');
  const previousHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = join(root, 'home');
  registerBuiltinProviders();
  setPlatformPolicies([]);
  await writeTriggerProject(
    project,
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
    await startCommand(host, 'inspect', [id]);
    await triggerCommand(host, 'list', [], {});
    const execute = (): ReturnType<typeof startAdmittedResourceStart> =>
      startAdmittedResourceStart({
        host,
        hostId: 'host',
        requestId: id,
        createDelivery: async (run, conversationId) => {
          expect(run.id).toBe(id);
          expect(run.origin).toEqual({ userId: user.id });
          expect(conversationId).toBe(`trigger-${id}`);
          return { platform: new HeadlessPlatform(), conversationId, run };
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
      createDelivery: async (run, conversationId) => ({
        platform: new HeadlessPlatform(),
        conversationId,
        run,
      }),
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
  await writeTriggerProject(
    project,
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
      createDelivery: async (run, conversationId) => ({
        platform: new HeadlessPlatform(),
        conversationId,
        run,
      }),
    }).catch((error: unknown) => error);

    expect(started).toMatchObject({ message: expect.stringContaining('cancelled, not pending') });
    expect(submitted).toEqual([]);
    expect((await readRun(id))?.status).toBe('cancelled');
  } finally {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  }
});

/** Accept one binding for `workflowYaml` and drain it; returns the prepared request or the error. */
async function prepareTriggerInputs(
  workflowYaml: string,
  inputs: ResourceStartBindingIntent['launch']['inputs']
): Promise<{
  prepared?: Awaited<ReturnType<WorkflowHost['deps']['store']['getResourceStartRequest']>>;
  error?: unknown;
}> {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-store-')));
  const project = join(await realpath(root), 'project');
  await writeTriggerProject(project, workflowYaml);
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
    return { error };
  } finally {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  }
  const [id] = admitted;
  return { prepared: id ? await host.deps.store.getResourceStartRequest(id) : undefined };
}

test('preparation passes literal inputs through to a workflow that declares none', async () => {
  const { error, prepared } = await prepareTriggerInputs(undeclaredWorkflow, { mode: 'nightly' });
  expect(error).toBeUndefined();
  expect(prepared?.launch.run.metadata).toMatchObject({ inputs: { mode: 'nightly' } });
});

test('a triggered run pauses at two attention waits and continues after each answer', async () => {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-pause-')));
  const project = join(await realpath(root), 'project');
  await writeTriggerProject(
    project,
    [
      'name: portable',
      'description: Pauses twice after a trigger start',
      'worktree:',
      '  enabled: false',
      'nodes:',
      '  - id: review',
      '    wait:',
      '      attention: Approve the draft?',
      '      form: approval',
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
      createDelivery: async (run, conversationId) => ({
        platform: new HeadlessPlatform(),
        conversationId,
        run,
      }),
    });
    expect(await host.deps.store.getWorkflowRun(runId)).toMatchObject({
      status: 'paused',
      metadata: { wait: { kind: 'attention', nodeId: 'review' } },
    });

    const operator = { kind: 'operator' } as const;
    const answerAndContinue = async (answer: () => Promise<unknown>): Promise<void> => {
      await answer();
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

    await answerAndContinue(() =>
      host.operations.answerWorkflow(runId, { choose: ['approve'], text: 'approved' }, operator, {
        via: 'cli',
      })
    );
    expect(await host.deps.store.getWorkflowRun(runId)).toMatchObject({
      status: 'paused',
      metadata: { wait: { kind: 'attention', nodeId: 'ask' } },
    });

    await answerAndContinue(() =>
      host.operations.answerWorkflow(runId, { choose: [], text: 'nothing else' }, operator, {
        via: 'cli',
      })
    );
    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('completed');
    expect(await readFile(join(project, 'after-count'), 'utf8')).toBe('after\n');
  } finally {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  }
});

test('a triggered run records the keys Archon ignored, and a start prints them and its removal notice also while queued', async () => {
  const { host, project, userId, restore } = await fireFixture();
  await writeFile(
    join(project, '.archon/workflows/portable.yaml'),
    'name: portable\ndescription: Ignored key\ndeprecated: { message: Use new-flow instead. }\nworktree:\n  enabled: false\nnodes:\n  - id: result\n    env: { R: dropped }\n    bash: echo done\n'
  );
  const warned: string[] = [];
  const warn = spyOn(console, 'warn').mockImplementation((line: unknown) => {
    warned.push(String(line));
  });
  const printedFor = async (requestId: string): Promise<string> => {
    warned.length = 0;
    await printStartWarnings(host, requestId);
    return warned.join('\n');
  };
  try {
    const receipts = ['first', 'second'].map(delivery =>
      acceptance(
        {
          bindingId: 'ignored',
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: userId,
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
        delivery
      )
    );
    for (const receipt of receipts) await host.deps.store.acceptStartReceipt(receipt);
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
    const queued = startStateOf(
      await host.deps.store.getStartReceipt(receipts[1].receipt.id),
      'ignored'
    );
    if (!runId || queued.status !== 'queued')
      throw new Error('Expected one admitted and one queued start');

    const key = "Node 'result': unknown key 'env' will be ignored.";
    const notice =
      '`portable` is deprecated and will be removed in an upcoming release. Use new-flow instead.';
    for (const requestId of [runId, queued.requestId]) {
      const printed = await printedFor(requestId);
      expect(printed).toContain(key);
      expect(printed.split(notice)).toHaveLength(2);
    }

    const run = await startAdmittedResourceStart({
      host,
      hostId: 'host',
      requestId: runId,
      createDelivery: async (row, conversationId) => ({
        platform: new HeadlessPlatform(),
        conversationId,
        run: row,
      }),
    });
    expect(run.success).toBe(true);
    const recorded = (await host.deps.store.listWorkflowEvents(runId)).filter(
      event => event.event_type === 'workflow_parse_warnings'
    );
    expect(recorded.map(event => event.data)).toEqual([
      { workflowName: 'portable', warnings: [expect.stringContaining(key)] },
    ]);

    // The start is recorded whatever this read finds, so it reports and does not throw.
    const request = await host.deps.store.getResourceStartRequest(queued.requestId);
    const source = request?.launch.run.metadata?.workflow_source as { root: string };
    await rm(source.root, { recursive: true, force: true });
    expect(await printedFor(queued.requestId)).toContain(queued.requestId);
  } finally {
    warn.mockRestore();
    restore();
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
  await writeFile(join(project, '.archon/config.yaml'), `assistant: codex\n${NO_BUNDLED_DEFAULTS}`);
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

    await startCommand(host, 'execute', [disposition.requestId], { host: 'host' });
    const deadline = Date.now() + 30_000;
    while (
      (await host.deps.store.getWorkflowRun(disposition.runId))?.status !== 'completed' &&
      Date.now() < deadline
    )
      await new Promise(resolve => setTimeout(resolve, 20));
    expect((await host.deps.store.getWorkflowRun(disposition.runId))?.status).toBe('completed');
    expect(await readFile(join(project, 'proof'), 'utf8')).toBe('one-off');

    // `start inspect` shows them, as the CLI reference promises: the operator reads a
    // start's config and models here rather than in the binding file the fire left alone.
    const inspected: PrintedReceipt = await printedJson(() =>
      startCommand(host, 'inspect', [receipt.id])
    );
    expect(inspected.bindings[0]?.intent?.startOverrides).toEqual({
      config: { path: layer },
      models: { aliases: { '@reviewer': 'codex/gpt-5.5' } },
    });
  } finally {
    restore();
  }
}, 60_000);

test('start execute accepts a start that ends at its own cancel node', async () => {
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

    await startCommand(host, 'execute', [disposition.requestId], { host: 'host' });
    expect(await host.deps.store.getWorkflowRun(disposition.runId)).toMatchObject({
      status: 'cancelled',
      metadata: { cancelled_by_node: { node_id: 'stop', reason: 'nothing to start' } },
    });
  } finally {
    restore();
  }
}, 60_000);

/**
 * A container-configured folder start, drained: its preparation preflights Docker, and its
 * execution hands the engine a container and removes that container once the run has ended.
 * The Docker seam is stubbed, so nothing here starts a container.
 */
async function containerStart(preflight: () => Promise<void>) {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-container-')));
  const project = join(await realpath(root), 'project');
  const previousHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = join(root, 'home');
  registerBuiltinProviders();
  setPlatformPolicies([]);
  await writeTriggerProject(
    project,
    'name: boxed\ndescription: Container trigger\ncontainer:\n  enabled: true\nnodes:\n  - id: result\n    bash: echo done\n'
  );
  const host = await hostForTest();
  await registerFolder(host.records.codebases, project, 'boxed');
  const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
  if (!user) throw new Error('Expected test identity');
  const backend = {
    prepare: mock(async () => ({
      cwd: project,
      envId: 'env-boxed',
      execContext: { kind: 'container' as const, containerId: 'boxed' },
    })),
    destroy: mock(async () => undefined),
  };
  const spies = [
    spyOn(isolation, 'dockerPreflight').mockImplementation(preflight),
    spyOn(isolation, 'resolveFolderBackend').mockReturnValue(
      backend as unknown as ReturnType<typeof isolation.resolveFolderBackend>
    ),
  ];
  const restore = (): void => {
    for (const spy of spies) spy.mockRestore();
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  };
  const receipt = acceptance(
    {
      bindingId: 'binding',
      bindingRevision: '1',
      hostId: 'host',
      runAsUserId: user.id,
      resource: 'boxed',
      capacity: 1,
      overlap: 'queue',
      launch: { cwd: project, workflowName: 'boxed', inputs: {}, isolation: { kind: 'default' } },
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
  }).catch(() => undefined);
  return { host, backend, admitted, receiptId: receipt.receipt.id, restore };
}

test('a container-configured folder start runs in a container the engine is handed', async () => {
  const { host, backend, admitted, restore } = await containerStart(async () => undefined);
  try {
    const [id] = admitted;
    if (!id) throw new Error('Expected an admitted start');
    const request = await host.deps.store.getResourceStartRequest(id);
    expect(request?.launch.execution.isolation).toEqual({ kind: 'container' });
    const submitted: Parameters<typeof host.engine.submit>[0][] = [];
    const engine = {
      resume: host.engine.resume.bind(host.engine),
      subscribe: host.engine.subscribe.bind(host.engine),
      watchAttention: host.engine.watchAttention.bind(host.engine),
      // Stands in for the engine, which tears the container down when the run ends.
      submit: async (input: Parameters<typeof host.engine.submit>[0]) => {
        submitted.push(input);
        await host.deps.store.failWorkflowRun(id, 'ended', { pendingOnly: true });
        return { success: false as const, workflowRunId: id, error: 'ended' };
      },
    };
    await startAdmittedResourceStart({
      host: { ...host, engine },
      hostId: 'host',
      requestId: id,
      createDelivery: async (run, conversationId) => ({
        platform: new HeadlessPlatform(),
        conversationId,
        run,
      }),
    });
    expect(backend.prepare).toHaveBeenCalledTimes(1);
    expect(submitted[0]?.options).toMatchObject({
      execContext: { kind: 'container', containerId: 'boxed' },
      container: { envId: 'env-boxed', writeBack: 'approve' },
    });
    expect(submitted[0]?.options?.worktreeEnvId).toBeUndefined();
    // Once submitted, teardown is the engine's: the drain does not destroy it.
    expect(backend.destroy).not.toHaveBeenCalled();
    // Recorded before the engine's claim, so this run, which failed before one, is never
    // resumed on the host.
    expect((await host.deps.store.getWorkflowRun(id))?.metadata).toMatchObject({
      isolation: 'container',
      isolation_env_id: 'env-boxed',
    });
  } finally {
    restore();
  }
});

test('a container-configured folder start on a host without Docker is refused and admits nothing', async () => {
  const { host, admitted, receiptId, restore } = await containerStart(async () => {
    throw new isolation.IsolationFailure(
      'docker_unreachable',
      'Cannot connect to the Docker daemon.'
    );
  });
  try {
    expect(admitted).toEqual([]);
    const [binding] = (await host.deps.store.getStartReceipt(receiptId))?.bindings ?? [];
    expect(binding?.refusal).toMatchObject({
      reason: 'container_unavailable',
      problem: 'Cannot connect to the Docker daemon.',
    });
  } finally {
    restore();
  }
});

async function runCliDrainedConversationTest(workflowYaml: string, platformType = 'web') {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-conv-')));
  const project = join(await realpath(root), 'project');
  const previousHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = join(root, 'home');
  registerBuiltinProviders();
  setPlatformPolicies(defaultPlatformPolicies);
  await writeTriggerProject(project, workflowYaml);
  const baseHost = await hostForTest();
  await registerFolder(baseHost.records.codebases, project, 'portable');
  const user = await baseHost.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
  if (!user) throw new Error('Expected test identity');

  const webConversationId = 'web-conv-1';
  const recorded: Array<{
    conversationId: string;
    role: string;
    content: string;
    metadata?: Record<string, unknown>;
  }> = [];
  const host: WorkflowHost = {
    ...baseHost,
    records: {
      ...baseHost.records,
      conversations: {
        getConversationById: async id =>
          id === webConversationId
            ? {
                id: webConversationId,
                platform_type: platformType,
                platform_conversation_id: 'web-chat-1',
                codebase_id: null,
                cwd: null,
                isolation_env_id: null,
                ai_assistant_type: 'claude',
                title: null,
                hidden: false,
                deleted_at: null,
                user_id: user.id,
                created_at: new Date(),
                updated_at: new Date(),
                last_activity_at: new Date(),
              }
            : null,
        bindConversationCheckout: async () => true,
      },
      messages: {
        addMessage: async (conversationId, role, content, metadata) => {
          recorded.push({ conversationId, role, content, metadata });
          return {
            id: randomUUID(),
            conversation_id: conversationId,
            role,
            content,
            metadata: JSON.stringify(metadata ?? {}),
            user_id: null,
            created_at: new Date().toISOString(),
          };
        },
      },
    },
  };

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
      startOverrides: { conversation: webConversationId },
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
  if (!id) throw new Error('Expected an admitted start');

  const restore = (): void => {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
  };
  return { host, id, webConversationId, recorded, restore };
}

test('a CLI-drained run naming a web conversation leaves its start notice and result card there', async () => {
  const { host, id, webConversationId, recorded, restore } = await runCliDrainedConversationTest(
    'name: portable\ndescription: Portable trigger\nworktree:\n  enabled: false\nnodes:\n  - id: result\n    bash: echo done\n'
  );
  const logSpy = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await startCommand(host, 'execute', [id], { host: 'host' });

    const forConv = recorded.filter(m => m.conversationId === webConversationId);
    expect(
      forConv.some(
        m =>
          m.metadata?.category === 'workflow_dispatch_status' ||
          m.content.includes('Starting workflow')
      )
    ).toBe(true);
    const resultCards = forConv.filter(m => m.metadata?.category === 'workflow_result');
    expect(resultCards).toHaveLength(1);
    expect(resultCards[0]?.metadata).toMatchObject({
      category: 'workflow_result',
      workflowResult: { workflowName: 'portable', runId: id },
    });
  } finally {
    logSpy.mockRestore();
    restore();
  }
});

test('a CLI-drained run naming a web conversation that fails leaves its start notice and failure card there', async () => {
  const { host, id, webConversationId, recorded, restore } = await runCliDrainedConversationTest(
    'name: portable\ndescription: Portable failing trigger\nworktree:\n  enabled: false\nnodes:\n  - id: fail\n    bash: echo boom >&2; exit 1\n'
  );
  const logSpy = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await expect(startCommand(host, 'execute', [id], { host: 'host' })).rejects.toThrow(
      `Run ${id} did not complete`
    );

    const forConv = recorded.filter(m => m.conversationId === webConversationId);
    expect(
      forConv.some(
        m =>
          m.metadata?.category === 'workflow_dispatch_status' ||
          m.content.includes('Starting workflow')
      )
    ).toBe(true);
    const resultCards = forConv.filter(m => m.metadata?.category === 'workflow_result');
    expect(resultCards).toHaveLength(1);
    expect(resultCards[0]?.metadata).toMatchObject({
      category: 'workflow_result',
      workflowResult: { workflowName: 'portable', runId: id },
    });
    expect(resultCards[0]?.content).toContain('failed');
  } finally {
    logSpy.mockRestore();
    restore();
  }
});

test('a CLI-drained run with a hidden worker routes execution notices to the worker and the result card to the parent', async () => {
  const { host, id, webConversationId, recorded, restore } = await runCliDrainedConversationTest(
    'name: portable\ndescription: Portable trigger\nworktree:\n  enabled: false\nnodes:\n  - id: result\n    bash: echo done\n'
  );
  const workerConversationId = randomUUID();
  const recordedWorker = await host.deps.store.recordPendingRunConversation(id, {
    conversationId: workerConversationId,
    parentConversationId: webConversationId,
  });
  expect(recordedWorker).toBe(true);

  const logSpy = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await startCommand(host, 'execute', [id], { host: 'host' });

    const workerMessages = recorded.filter(m => m.conversationId === workerConversationId);
    expect(
      workerMessages.some(
        m =>
          m.metadata?.category === 'workflow_dispatch_status' ||
          m.content.includes('Starting workflow')
      )
    ).toBe(true);
    expect(workerMessages.filter(m => m.metadata?.category === 'workflow_result')).toHaveLength(0);

    const parentResultCards = recorded.filter(
      m => m.conversationId === webConversationId && m.metadata?.category === 'workflow_result'
    );
    expect(parentResultCards).toHaveLength(1);
    expect(parentResultCards[0]?.metadata).toMatchObject({
      category: 'workflow_result',
      workflowResult: { workflowName: 'portable', runId: id },
    });
  } finally {
    logSpy.mockRestore();
    restore();
  }
});

test('a CLI-drained run naming a non-web hosted conversation posts its result card, matching server delivery', async () => {
  const { host, id, webConversationId, recorded, restore } = await runCliDrainedConversationTest(
    'name: portable\ndescription: Portable trigger\nworktree:\n  enabled: false\nnodes:\n  - id: result\n    bash: echo done\n',
    'slack'
  );
  const logSpy = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await startCommand(host, 'execute', [id], { host: 'host' });

    const forConv = recorded.filter(m => m.conversationId === webConversationId);
    expect(
      forConv.some(
        m =>
          m.metadata?.category === 'workflow_dispatch_status' ||
          m.content.includes('Starting workflow')
      )
    ).toBe(true);
    const resultCards = forConv.filter(m => m.metadata?.category === 'workflow_result');
    expect(resultCards).toHaveLength(1);
    expect(resultCards[0]?.metadata).toMatchObject({
      category: 'workflow_result',
      workflowResult: { workflowName: 'portable', runId: id },
    });
  } finally {
    logSpy.mockRestore();
    restore();
  }
});

test('a CLI-drained run naming a headless cli conversation posts no result card, matching server delivery', async () => {
  const { host, id, webConversationId, recorded, restore } = await runCliDrainedConversationTest(
    'name: portable\ndescription: Portable trigger\nworktree:\n  enabled: false\nnodes:\n  - id: result\n    bash: echo done\n',
    'cli'
  );
  const logSpy = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await startCommand(host, 'execute', [id], { host: 'host' });

    const forConv = recorded.filter(m => m.conversationId === webConversationId);
    expect(
      forConv.some(
        m =>
          m.metadata?.category === 'workflow_dispatch_status' ||
          m.content.includes('Starting workflow')
      )
    ).toBe(true);
    expect(forConv.filter(m => m.metadata?.category === 'workflow_result')).toHaveLength(0);
  } finally {
    logSpy.mockRestore();
    restore();
  }
});

test('a CLI-drained run still completes cleanly when conversation lookup throws, suppressing only the result card', async () => {
  const { host, id, webConversationId, recorded, restore } = await runCliDrainedConversationTest(
    'name: portable\ndescription: Portable trigger\nworktree:\n  enabled: false\nnodes:\n  - id: result\n    bash: echo done\n'
  );
  const failingHost: WorkflowHost = {
    ...host,
    records: {
      ...host.records,
      conversations: {
        ...host.records.conversations,
        getConversationById: async () => {
          throw new Error('conversation store temporarily unavailable');
        },
      },
    },
  };
  const logSpy = spyOn(console, 'log').mockImplementation(() => {});
  const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await startCommand(failingHost, 'execute', [id], { host: 'host' });

    expect((await failingHost.deps.store.getWorkflowRun(id))?.status).toBe('completed');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain(webConversationId);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain('result card');
    const forConv = recorded.filter(m => m.conversationId === webConversationId);
    expect(
      forConv.some(
        m =>
          m.metadata?.category === 'workflow_dispatch_status' ||
          m.content.includes('Starting workflow')
      )
    ).toBe(true);
    expect(forConv.filter(m => m.metadata?.category === 'workflow_result')).toHaveLength(0);
  } finally {
    warnSpy.mockRestore();
    logSpy.mockRestore();
    restore();
  }
});
