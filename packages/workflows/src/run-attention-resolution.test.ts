import { expect, test } from 'bun:test';
import { runExecutor } from './run-attention-resolution';
import type { WorkflowRun } from './schemas/workflow-run';

const owner = { host: 'here', pid: 7, uid: 1 };

/** The fields the owner rule reads. */
function row(id: string, parent: string | null, metadata: object = { execution_owner: owner }) {
  return {
    id,
    parent_run_id: parent,
    status: parent === null ? 'running' : 'completed',
    metadata,
  } as unknown as WorkflowRun;
}

async function endpointsOf(run: WorkflowRun, rows: readonly WorkflowRun[]) {
  const asked: string[] = [];
  const executor = await runExecutor(
    {
      getWorkflowRun: async id => rows.find(found => found.id === id) ?? null,
      findChildRuns: async id => {
        asked.push(id);
        return rows.filter(found => found.parent_run_id === id);
      },
    },
    run
  );
  return { ids: await Array.fromAsync(executor.endpointRunIds()), asked };
}

// The process was started on the last finished sub-run, so only that endpoint answers. A
// search that stops before it reads a live process as gone and lets resume start a second.
test('every finished sub-run of the same process is asked once, however many there are', async () => {
  const root = row('root', null);
  const children = Array.from({ length: 600 }, (_, index) => row(`child-${String(index)}`, 'root'));
  const started = row('started-on', 'child-599');
  const { ids } = await endpointsOf(root, [root, ...children, started]);
  expect(ids).toHaveLength(602);
  expect(new Set(ids).size).toBe(602);
  expect(ids).toContain('started-on');
});

test('a run nobody recorded a process for reads no sub-runs', async () => {
  const root = row('root', null, {});
  expect(await endpointsOf(root, [root, row('child', 'root')])).toEqual({
    ids: ['root'],
    asked: [],
  });
});
