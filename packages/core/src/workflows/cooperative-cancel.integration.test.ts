// @archon-test-isolated
import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import { noExecutorCanWrite } from '@archon/workflows/run-scratch';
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
// A gate pauses a sub-run's row. `beside it` still runs a node in that process, so only its
// executor may record the end; `idle` has left the process while its fan-out sibling keeps the
// parent running, so the parent's executor records it.
const SUBRUNS = ['running', 'paused, a node beside its gate running', 'paused and idle'] as const;
for (const subrun of SUBRUNS)
  posix(
    `a cancel of a parent ends its sub-run (${subrun}), which starts no further node`,
    async () => {
      registerBuiltinProviders();
      const dir = roots(await mkdtemp(join(tmpdir(), 'archon-cooperative-tree-')));
      const started = join(dir, 'setup-started');
      const release = join(dir, 'release');
      const next = join(dir, 'next-started');
      const idle = subrun === 'paused and idle';
      const paused = subrun !== 'running';
      const work = `touch '${started}'; while [ ! -f '${release}' ]; do sleep 0.02; done`;
      const gate = ['  - id: gate', '    wait: { attention: "go on?", form: approval }'];
      await mkdir(join(dir, '.archon', 'workflows'), { recursive: true });
      await writeFile(
        join(dir, '.archon/workflows/child.yaml'),
        [
          'name: child',
          'description: works, then goes on to a next node',
          'nodes:',
          ...(paused ? gate : []),
          ...(idle ? ['    depends_on: [setup]'] : []),
          '  - id: setup',
          '    bash: |',
          idle ? `      [ "$ARGUMENTS" = pause ] || { ${work}; }` : `      ${work}`,
          '  - id: next',
          `    depends_on: [${idle ? 'gate' : 'setup'}]`,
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
          nodes: idle
            ? [
                { id: 'plan', bash: `printf '%s' '["pause","work"]'` },
                {
                  id: 'kids',
                  workflow: 'child',
                  depends_on: ['plan'],
                  isolation: 'inherit',
                  fan_out: { items: '$plan.output', max_parallel: 2 },
                },
              ]
            : [{ id: 'kids', workflow: 'child' }],
        }),
      });
      let owner: Awaited<ReturnType<typeof startRunLiveOwner>> | undefined;
      try {
        await until(() => existsSync(started));
        const list = async () => (await host.deps.store.listWorkflowRuns()).runs;
        const isChild = (run: { workflow_name: string; status: string }) =>
          run.workflow_name === 'child' && run.status === (paused ? 'paused' : 'running');
        await until(async () => (await list()).some(isChild));
        const runs = await list();
        const parent = runs.find(run => run.workflow_name === 'parent');
        const child = runs.find(isChild);
        if (!parent || !child) throw new Error('No parent and child run');
        owner = await startRunLiveOwner(parent.id);
        if (idle)
          await until(async () => {
            const row = await host.deps.store.getWorkflowRun(child.id);
            return row !== null && noExecutorCanWrite(row);
          });

        const result = await host.operations.cancelWorkflow(parent.id, { kind: 'operator' });
        expect(result).toMatchObject({ kind: 'stopping', cascadeFailures: 0 });
        // Cancel recorded nothing itself: it cannot see from the row whether a node still runs.
        expect(
          (await host.deps.store.getWorkflowRun(child.id))?.metadata.stop_requested
        ).toBeDefined();
        await writeFile(release, '');
        await execution;

        expect((await host.deps.store.getWorkflowRun(parent.id))?.status).toBe('cancelled');
        for (const run of await list()) expect(run.status).toBe('cancelled');
        expect(existsSync(next)).toBe(false);
      } finally {
        await writeFile(release, '');
        await execution;
        await owner?.close();
      }
    }
  );
