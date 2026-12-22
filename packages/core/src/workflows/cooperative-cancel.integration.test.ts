// @archon-test-isolated
import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import { recordNodeProcessTrees } from '@archon/workflows/subprocess';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import { startRunLiveOwner } from '../services/run-live-owner';
import { createFileWorkflowHost } from './file-host';

const roots = trackTempRoots();
const posix = process.platform === 'win32' ? test.skip : test;
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Cooperative fixture did not reach expected state');
    await Bun.sleep(20);
  }
}

function stopPid(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

for (const kind of ['bash', 'script'] as const) {
  for (const duringCancel of [false, true]) {
    posix(
      `a cancel stops ${kind} background work ${duringCancel ? 'completing during' : 'completed before'} it, confirms it gone and holds nothing`,
      async () => {
        registerBuiltinProviders();
        const dir = roots(await mkdtemp(join(tmpdir(), 'archon-cooperative-')));
        const host = await createFileWorkflowHost(join(dir, 'store'));
        const engine = new InProcessWorkflowEngine({
          ...host.deps,
          loadConfig: async () => ({
            assistant: 'claude',
            baseBranch: 'main',
            assistants: { claude: {}, codex: {} },
            commands: {},
            defaults: { loadDefaultCommands: false, loadDefaultWorkflows: false },
          }),
        });
        const background = join(dir, 'background');
        const active = join(dir, 'active');
        const release = join(dir, 'release');
        const first =
          kind === 'bash'
            ? {
                id: 'completed',
                bash: `sleep 60 </dev/null >/dev/null 2>&1 & echo $! > '${background}'; ${duringCancel ? `while [ ! -f '${release}' ]; do sleep 0.02; done` : ''}`,
              }
            : {
                id: 'completed',
                runtime: 'bun',
                script: `const child = Bun.spawn(['/bin/sleep', '60'], {stdio: ['ignore', 'ignore', 'ignore']}); require('fs').writeFileSync(${JSON.stringify(background)}, String(child.pid)); child.unref(); ${duringCancel ? `while (!require('fs').existsSync(${JSON.stringify(release)})) await Bun.sleep(20);` : ''}`,
              };
        const trees = recordNodeProcessTrees();
        const execution = engine.submit({
          platform: {
            sendMessage: async () => {},
            getPlatformType: () => 'test',
            getStreamingMode: () => 'batch',
          },
          conversationId: 'cooperative',
          origin: { conversationId: 'cooperative' },
          cwd: dir,
          userMessage: 'test cancellation',
          workflow: makeTestResolvedWorkflow({
            name: 'cooperative',
            nodes: [
              first,
              {
                id: 'active',
                depends_on: ['completed'],
                bash: `echo $$ > '${active}'; exec /bin/sleep 60`,
              },
            ],
          }),
        });
        let owner: Awaited<ReturnType<typeof startRunLiveOwner>> | undefined;
        try {
          await until(() => existsSync(duringCancel ? background : active));
          const run = (await host.deps.store.listWorkflowRuns()).runs[0];
          if (!run) throw new Error('No run');
          owner = await startRunLiveOwner(run.id);
          const before = await host.deps.store.listWorkflowEvents(run.id);
          expect(
            before.some(
              event => event.event_type === 'node_completed' && event.step_name === 'completed'
            )
          ).toBe(!duringCancel);
          if (duringCancel) {
            // The node finishes its job while the cancel walks the tree, after the stop request
            // is recorded: the run starts no further node, and its end still stops the job.
            const findChildren = host.deps.store.findChildRuns.bind(host.deps.store);
            host.deps.store.findChildRuns = async id => {
              await writeFile(release, '');
              return findChildren(id);
            };
          }
          const result = await host.operations.cancelWorkflow(run.id, { kind: 'operator' });
          expect(result).toMatchObject({ kind: 'stopping', cascadeFailures: 0 });
          await execution;
          // The executor recorded the cancel once the job its node left was stopped and gone.
          expect((await host.deps.store.getWorkflowRun(run.id))?.status).toBe('cancelled');
          const events = await host.deps.store.listWorkflowEvents(run.id);
          expect(
            events.findIndex(
              event => event.event_type === 'node_completed' && event.step_name === 'completed'
            )
          ).toBeLessThan(events.findIndex(event => event.event_type === 'workflow_cancelled'));
          expect(() => process.kill(Number(readFileSync(background, 'utf8')), 0)).toThrow();
          if (duringCancel) expect(existsSync(active)).toBe(false);
          expect((await host.deps.store.listHolds()).holds).toEqual([]);
        } finally {
          await writeFile(release, '');
          await trees.end();
          trees.release();
          for (const file of [background, active]) {
            if (existsSync(file)) {
              stopPid(Number(readFileSync(file, 'utf8')));
            }
          }
          await execution;
          await owner?.close();
        }
      }
    );
  }
}

// The product review's case: cancel reached a parent whose sub-run was mid-node. Only the
// parent was recorded cancelled, so the sub-run went on to start its next node.
posix('a cancel of a parent stops its running sub-run, which starts no further node', async () => {
  registerBuiltinProviders();
  const dir = roots(await mkdtemp(join(tmpdir(), 'archon-cooperative-tree-')));
  const started = join(dir, 'setup-started');
  const release = join(dir, 'release');
  const next = join(dir, 'next-started');
  await mkdir(join(dir, '.archon', 'workflows'), { recursive: true });
  await writeFile(
    join(dir, '.archon/workflows/child.yaml'),
    [
      'name: child',
      'description: works, then goes on to a next node',
      'nodes:',
      '  - id: setup',
      `    bash: "touch '${started}'; while [ ! -f '${release}' ]; do sleep 0.02; done"`,
      '  - id: next',
      '    depends_on: [setup]',
      `    bash: "touch '${next}'"`,
      '',
    ].join('\n')
  );
  const host = await createFileWorkflowHost(join(dir, 'store'));
  const engine = new InProcessWorkflowEngine({
    ...host.deps,
    loadConfig: async () => ({
      assistant: 'claude',
      baseBranch: 'main',
      assistants: { claude: {}, codex: {} },
      commands: {},
      defaults: { loadDefaultCommands: false, loadDefaultWorkflows: false },
    }),
  });
  const execution = engine.submit({
    platform: {
      sendMessage: async () => {},
      getPlatformType: () => 'test',
      getStreamingMode: () => 'batch',
    },
    conversationId: 'cooperative-tree',
    origin: { conversationId: 'cooperative-tree' },
    cwd: dir,
    userMessage: 'test tree cancellation',
    workflow: makeTestResolvedWorkflow({
      name: 'parent',
      nodes: [{ id: 'kids', workflow: 'child' }],
    }),
  });
  let owner: Awaited<ReturnType<typeof startRunLiveOwner>> | undefined;
  try {
    await until(() => existsSync(started));
    const runs = (await host.deps.store.listWorkflowRuns()).runs;
    const parent = runs.find(run => run.workflow_name === 'parent');
    const child = runs.find(run => run.workflow_name === 'child');
    if (!parent || !child) throw new Error('No parent and child run');
    owner = await startRunLiveOwner(parent.id);

    const result = await host.operations.cancelWorkflow(parent.id, { kind: 'operator' });
    expect(result).toMatchObject({ kind: 'stopping', cascadeFailures: 0 });
    await writeFile(release, '');
    await execution;

    expect((await host.deps.store.getWorkflowRun(parent.id))?.status).toBe('cancelled');
    expect((await host.deps.store.getWorkflowRun(child.id))?.status).toBe('cancelled');
    expect(existsSync(next)).toBe(false);
  } finally {
    await writeFile(release, '');
    await execution;
    await owner?.close();
  }
});
