// @archon-test-isolated
/**
 * Runs launched from the same unchanged source store it once: each run's recorded source
 * path is its own, and every one of them reaches the same stored entry. Driven through real
 * capture, real discovery, the real executor and the in-memory store.
 */
import { makeDeps, makePlatform } from './child-runs/test-utils';
import { InMemoryStore } from './child-runs/test-store';
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { lstat, mkdir, realpath, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { removeTempTree } from '@archon/paths/test-utils';
import { executeWorkflow } from './executor';
import { disposeWorkflowSource, finalizeWorkflowSource, prepareWorkflowSource } from './run-source';
import { readWorkflowSourceState } from './schemas';
import { discoverWorkflowsWithConfig } from './workflow-discovery';

let cwd: string;
const originalArchonHome = process.env.ARCHON_HOME;

beforeEach(async () => {
  cwd = join(tmpdir(), `shared-source-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
  await writeFile(
    join(cwd, '.archon', 'workflows', 'echo.yaml'),
    'name: echo\ndescription: d\nnodes:\n  - id: say\n    bash: echo hi\n'
  );
  process.env.ARCHON_HOME = join(cwd, 'home');
});

afterEach(async () => {
  await removeTempTree(cwd);
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
});

async function launch(store: InMemoryStore): Promise<{ root: string; key: string | undefined }> {
  const deps = makeDeps(store);
  const prepared = await prepareWorkflowSource(deps, { sourceRoot: cwd });
  const { workflows } = await discoverWorkflowsWithConfig(cwd, deps.loadConfig, prepared.roots);
  const echo = workflows.find(w => w.workflow.name === 'echo')?.workflow;
  if (echo === undefined) throw new Error('echo not discovered from the capture');
  const result = await executeWorkflow(
    deps,
    makePlatform(),
    'conv-plat',
    cwd,
    echo,
    'go',
    { conversationId: 'conv-db' },
    { baseBranch: 'main', preparedSource: prepared }
  );
  expect(result.success).toBe(true);
  const run = result.workflowRunId ? await store.getWorkflowRun(result.workflowRunId) : null;
  const state = readWorkflowSourceState(run?.metadata);
  if (state.kind !== 'recorded') throw new Error('the run recorded no source');
  return { root: state.record.root, key: state.record.store_key };
}

it('two runs of unchanged source record their own paths to one stored entry', async () => {
  const store = new InMemoryStore();
  const first = await launch(store);
  const second = await launch(store);
  expect(second.root).not.toBe(first.root);
  expect(first.key).toBeDefined();
  expect(second.key).toBe(first.key);
  const entry = await realpath(first.root);
  expect(await realpath(second.root)).toBe(entry);
  expect(basename(entry)).toBe(first.key ?? '');
});

// Two hosts can prepare one start: the first loses its claim after it published, and cleans up
// what it captured while the second's request already waits in the queue.
it('two captures under one run id have paths of their own, so removing one leaves the other', async () => {
  const deps = makeDeps(new InMemoryStore());
  const runId = crypto.randomUUID();
  const publish = async () =>
    finalizeWorkflowSource(deps, await prepareWorkflowSource(deps, { sourceRoot: cwd, runId }), {
      cwd,
    });
  const [lost, kept] = [await publish(), await publish()];
  expect([lost.runId, kept.runId]).toEqual([runId, runId]);
  await disposeWorkflowSource({ captureRoot: lost.anchor.root });

  const { workflows } = await discoverWorkflowsWithConfig(cwd, deps.loadConfig, kept.roots);
  expect(workflows.map(({ workflow }) => workflow.name)).toContain('echo');
  expect(basename(await realpath(kept.anchor.root))).toBe(kept.anchor.key ?? '');
});

it("finalizing a container run's source returns its run link and the recorded key", async () => {
  const deps = makeDeps(new InMemoryStore());
  const prepared = await prepareWorkflowSource(deps, { sourceRoot: cwd });
  const finalized = await finalizeWorkflowSource(deps, prepared, { cwd });
  const { root, key } = finalized.anchor;
  expect(basename(root)).toBe(prepared.runId);
  expect(basename(dirname(root))).toBe('runs');
  expect((await lstat(root)).isSymbolicLink()).toBe(true);
  expect(await realpath(root)).toBe(
    await realpath(join(dirname(dirname(root)), 'store', key ?? ''))
  );
});
