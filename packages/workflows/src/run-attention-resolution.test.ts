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

async function executorOf(run: WorkflowRun, rows: readonly WorkflowRun[]) {
  const executor = await runExecutor(
    {
      getWorkflowRun: async id => rows.find(found => found.id === id) ?? null,
      findChildRuns: async id => rows.filter(found => found.parent_run_id === id),
    },
    run
  );
  return {
    ids: await Array.fromAsync(executor.endpointRunIds()),
    recordedOwners: executor.recordedOwners,
  };
}

// A finished run's parent is continued by the finished run's process or by the parent's own
// executor. Here that executor is the grandparent's process, and only its endpoint answers.
test("a finished run's search adds its parent's executor", async () => {
  const grandparentOwner = { host: 'here', pid: 8, uid: 1 };
  const grandparent = {
    ...row('grandparent', null, { execution_owner: grandparentOwner }),
    status: 'paused',
  } as WorkflowRun;
  const parent = { ...row('parent', 'grandparent', {}), status: 'paused' } as WorkflowRun;
  const child = row('child', 'parent');
  expect(await executorOf(child, [grandparent, parent, child])).toEqual({
    ids: ['child', 'parent', 'grandparent'],
    recordedOwners: [owner, grandparentOwner],
  });
});

test("a finished run's parent recorded on another host is one of its recorded owners", async () => {
  const elsewhere = { host: 'elsewhere', pid: 9, uid: 1 };
  const parent = {
    ...row('parent', null, { execution_owner: elsewhere }),
    status: 'paused',
  } as WorkflowRun;
  const child = row('child', 'parent');
  expect((await executorOf(child, [parent, child])).recordedOwners).toEqual([owner, elsewhere]);
});

test('an unfinished run searches only its own executor', async () => {
  const grandparent = {
    ...row('grandparent', null, { execution_owner: { host: 'here', pid: 8, uid: 1 } }),
    status: 'paused',
  } as WorkflowRun;
  const parent = { ...row('parent', 'grandparent', {}), status: 'paused' } as WorkflowRun;
  const child = { ...row('child', 'parent'), status: 'running' } as WorkflowRun;
  expect(await executorOf(child, [grandparent, parent, child])).toEqual({
    ids: ['child', 'parent'],
    recordedOwners: [owner],
  });
});
