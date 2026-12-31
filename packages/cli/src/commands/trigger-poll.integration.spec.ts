// @archon-test-isolated
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { startAdmittedResourceStart } from '@archon/core/workflows/resource-start-host';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import { createScratchWorkflowHost } from '../test-support/workflow-store';
import { registerFolder } from '@archon/core/handlers/clone';
import { triggerCommand } from './trigger';
import type { triggerConfigSchema } from '@archon/workflows/schemas/resource-start';
import type { z } from 'zod';

// Poll-style `trigger fire` behavior, run in-process: an external poller re-runs `fire`, and
// each admitted start runs as its detached `start execute` owner would.

const tempRoots = trackTempRoots();

type FireConfig = z.infer<typeof triggerConfigSchema>;

const orderWorkflow =
  'name: portable\ndescription: Record a polled order\nworktree:\n  enabled: false\ninputs:\n  order_id: { type: string, required: true }\n  mode: { type: string, required: true }\nnodes:\n  - id: record\n    bash: echo done\n';

/** A registered project, a user, and a timer config that fires `portable` with `inputs`. */
async function orderFixture(inputs: Record<string, string>): Promise<{
  host: WorkflowHost;
  workflowPath: string;
  config: FireConfig;
  configPath: string;
  inputsPath: string;
  restore: () => void;
}> {
  const root = tempRoots(await mkdtemp(join(tmpdir(), 'archon-trigger-poll-')));
  const project = join(await realpath(root), 'project');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  const workflowPath = join(project, '.archon/workflows/portable.yaml');
  await writeFile(workflowPath, orderWorkflow);
  const previousHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = join(root, 'home');
  registerBuiltinProviders();
  setPlatformPolicies([]);
  const host = await createScratchWorkflowHost(tempRoots);
  await registerFolder(host.records.codebases, project, 'portable');
  const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
  if (!user) throw new Error('Expected test identity');
  const configPath = join(root, 'timer.json');
  const config: FireConfig = {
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
        inputs,
        isolation: { kind: 'in-place' },
      },
    },
    schedule: { intervalSeconds: 60, runAtLoad: false },
  };
  await writeFile(configPath, JSON.stringify(config));
  return {
    host,
    workflowPath,
    config,
    configPath,
    inputsPath: join(root, 'inputs.json'),
    restore: () => {
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
    },
  };
}

/**
 * Fires as an external poller re-running `trigger fire` would, then runs each admitted
 * start to completion as its detached `start execute` owner would.
 */
async function fireAndExecute(
  host: WorkflowHost,
  options: Parameters<typeof triggerCommand>[3]
): Promise<void> {
  const admitted: string[] = [];
  await triggerCommand(host, 'fire', [], options, {
    dispatch: async id => {
      admitted.push(id);
      return null;
    },
    env: {},
  });
  for (const requestId of admitted) {
    const result = await startAdmittedResourceStart({
      host,
      hostId: 'host',
      requestId,
      createDelivery: async (run, conversationId) => ({
        platform: new HeadlessPlatform(),
        conversationId,
        run,
      }),
    });
    if (!result.success) throw new Error(`Admitted start ${requestId} did not complete`);
  }
}

/** `fire` awaits the write callback of the receipt it prints. */
function silenceStdout() {
  return spyOn(process.stdout, 'write').mockImplementation(((
    _chunk: unknown,
    encodingOrCallback?: unknown,
    callback?: () => void
  ) => {
    (typeof encodingOrCallback === 'function' ? (encodingOrCallback as () => void) : callback)?.();
    return true;
  }) as typeof process.stdout.write);
}

test('poll-style fires deduplicate keyed event inputs and reject bad ones', async () => {
  const { host, config, configPath, inputsPath, restore } = await orderFixture({
    order_id: 'literal-order',
    mode: 'poll',
  });
  const stdout = silenceStdout();
  const runs = async () => (await host.deps.store.listWorkflowRuns()).runs;
  const receipts = () => host.deps.store.listStartReceipts(10);
  const fire = { binding: configPath, inputs: inputsPath };
  const keyed = { ...fire, deliveryId: 'order-123@1' };
  try {
    await writeFile(inputsPath, JSON.stringify({ order_id: 'order-123' }));
    for (let tick = 0; tick < 2; tick++) {
      await fireAndExecute(host, keyed);
      config.binding.launch.inputs.mode = 'edited-after-acceptance';
      await writeFile(configPath, JSON.stringify(config));
    }
    const [completed, ...extra] = await runs();
    expect(extra).toEqual([]);
    expect(completed).toMatchObject({
      status: 'completed',
      metadata: { inputs: { order_id: 'order-123', mode: 'poll' } },
    });
    expect(await receipts()).toHaveLength(1);

    for (const [invalid, refusal] of [
      ['[]', '--inputs'],
      ['{bad json', '--inputs'],
      ['{"":1}', "Invalid input name ''"],
    ] as const) {
      await writeFile(inputsPath, invalid);
      await expect(fireAndExecute(host, fire)).rejects.toThrow(refusal);
    }
    expect(await receipts()).toHaveLength(1);

    await writeFile(inputsPath, JSON.stringify({ undeclared: 'event' }));
    await expect(fireAndExecute(host, { ...fire, deliveryId: 'undeclared@1' })).rejects.toThrow(
      "does not declare input 'undeclared'"
    );
    const rejected = (await receipts()).find(receipt => receipt.deliveryId === 'undeclared@1');
    expect(
      rejected ? (await host.deps.store.getStartReceipt(rejected.id))?.bindings[0]?.status : null
    ).toBe('rejected');
    expect(await runs()).toHaveLength(1);

    // A recorded delivery answers replay or conflict even after its run-as user is removed.
    const removed = spyOn(host.records.users, 'getUserById').mockResolvedValue(null);
    try {
      await writeFile(inputsPath, JSON.stringify({ order_id: 'order-124' }));
      const unknownUser = {
        refusal: {
          code: 'fire_refused',
          message: expect.stringContaining(`unknown run-as user '${config.binding.runAsUserId}'`),
        },
      };
      await expect(
        fireAndExecute(host, { ...fire, deliveryId: 'order-124@1' })
      ).rejects.toMatchObject(unknownUser);
      await expect(
        triggerCommand(host, 'schedule', ['install'], { binding: configPath })
      ).rejects.toMatchObject(unknownUser);
      expect(await receipts()).toHaveLength(2);
      await writeFile(inputsPath, JSON.stringify({ order_id: 'order-123' }));
      await fireAndExecute(host, keyed);
      await writeFile(inputsPath, JSON.stringify({ order_id: 'changed-order' }));
      await expect(fireAndExecute(host, keyed)).rejects.toThrow(
        "Delivery ID 'order-123@1' was already used with different inputs"
      );
    } finally {
      removed.mockRestore();
    }
    expect(await receipts()).toHaveLength(2);
    expect(await runs()).toHaveLength(1);
  } finally {
    stdout.mockRestore();
    restore();
  }
});

test('poll-style fires preserve unkeyed starts', async () => {
  const { host, configPath, inputsPath, restore } = await orderFixture({
    order_id: 'literal-order',
    mode: 'poll',
  });
  const stdout = silenceStdout();
  const runs = async () => (await host.deps.store.listWorkflowRuns()).runs;
  try {
    await writeFile(inputsPath, JSON.stringify({ order_id: 'unkeyed-event' }));
    await fireAndExecute(host, { binding: configPath, inputs: inputsPath });
    expect(await runs()).toMatchObject([
      { status: 'completed', metadata: { inputs: { order_id: 'unkeyed-event' } } },
    ]);

    for (let tick = 0; tick < 2; tick++) await fireAndExecute(host, { binding: configPath });
    const unkeyed = (await host.deps.store.listStartReceipts(10)).filter(
      receipt => receipt.deliveryId === null
    );
    expect(unkeyed).toHaveLength(3);
    const all = await runs();
    expect(all).toHaveLength(3);
    expect(all.every(run => run.status === 'completed')).toBe(true);
  } finally {
    stdout.mockRestore();
    restore();
  }
});

test('a fire-only binding starts a run on fire and has no timer to install', async () => {
  const { host, config, configPath, restore } = await orderFixture({
    order_id: 'literal-order',
    mode: 'fire-only',
  });
  const stdout = silenceStdout();
  try {
    const { schedule: _schedule, ...fireOnly } = config;
    await writeFile(configPath, JSON.stringify(fireOnly));

    await fireAndExecute(host, { binding: configPath });
    const { runs } = await host.deps.store.listWorkflowRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: 'completed',
      metadata: { resource_start: { bindingId: 'fired' } },
    });

    await expect(
      triggerCommand(host, 'schedule', ['install'], { binding: configPath })
    ).rejects.toMatchObject({
      refusal: {
        code: 'not_schedulable',
        message: expect.stringContaining("Binding 'fired' is fire-only"),
      },
    });
    // Status needs no schedule, so it still answers for a fire-only file.
    const written = stdout.mock.calls.length;
    await triggerCommand(host, 'schedule', ['status'], { binding: configPath });
    const lines = stdout.mock.calls.slice(written).map(([chunk]) => String(chunk));
    expect(JSON.parse(lines.join(''))).toEqual({
      bindingId: 'fired',
      schedule: 'status',
      installed: false,
    });

    // A clock binding needs no timer either, and a fire by hand would be a start of its own.
    const clock = { at: '08:00', days: 'daily', timeZone: 'UTC' };
    await writeFile(configPath, JSON.stringify({ ...fireOnly, clock }));
    await expect(
      triggerCommand(host, 'schedule', ['install'], { binding: configPath })
    ).rejects.toMatchObject({
      refusal: {
        code: 'not_schedulable',
        message: expect.stringContaining("Binding 'fired' has a clock, so it needs no timer"),
      },
    });

    // A schedule that is present but incomplete is a broken timer, not a fire-only binding.
    await writeFile(configPath, JSON.stringify({ ...fireOnly, schedule: {} }));
    await expect(fireAndExecute(host, { binding: configPath })).rejects.toThrow(
      'Invalid trigger configuration fields: schedule.intervalSeconds'
    );
  } finally {
    stdout.mockRestore();
    restore();
  }
});

test("a binding start holds its workflow's declared resource instead of the binding's", async () => {
  const { host, workflowPath, configPath, restore } = await orderFixture({
    order_id: 'literal-order',
    mode: 'resource',
  });
  const stdout = silenceStdout();
  try {
    await writeFile(workflowPath, orderWorkflow.replace('worktree:', 'resource: build\nworktree:'));
    await fireAndExecute(host, { binding: configPath });
    const { runs } = await host.deps.store.listWorkflowRuns();
    expect(runs).toMatchObject([{ status: 'completed' }]);
    expect(await host.deps.store.getResourceStartRequest(runs[0]?.id ?? '')).toMatchObject({
      resource: 'build',
    });
  } finally {
    stdout.mockRestore();
    restore();
  }
});
