// @archon-test-isolated
/**
 * A `cancel:` node through the real executor: the run's result names the node and its
 * reason, read from the run's record, and the node is recorded as finished. A run an operator
 * cancelled first, one another writer failed first, and one whose node failed still report
 * `success: false`; in the first two the cancel node leaves no completion.
 */
import { makeDeps, makePlatform } from '../../../child-runs/test-utils';
import { InMemoryStore } from '../../../child-runs/test-store';
import { providerRegistry } from '@archon/providers';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { IWorkflowPlatform } from '../../../deps';
import { getWorkflowEventEmitter, type WorkflowEmitterEvent } from '../../../event-emitter';
import { executeWorkflow } from '../../../executor';
import { buildRunNodeStates } from '../../../terminal-record';
import { discoverWorkflows } from '../../../workflow-discovery';

let cwd: string;
const originalArchonHome = process.env.ARCHON_HOME;

beforeEach(async () => {
  cwd = join(tmpdir(), `halt-run-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
  process.env.ARCHON_HOME = join(cwd, 'home');
});

afterEach(async () => {
  await removeTempTree(cwd);
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
});

async function runEnds(nodes: string, store: InMemoryStore, platform = makePlatform()) {
  await writeFile(
    join(cwd, '.archon', 'workflows', 'ends.yaml'),
    `name: ends\ndescription: a run that ends early\nnodes:\n${nodes}`
  );
  const { workflows, errors } = await discoverWorkflows(cwd, {
    providers: providerRegistry,
    loadDefaults: false,
  });
  const ends = workflows.find(found => found.workflow.name === 'ends')?.workflow;
  if (!ends) throw new Error(`ends not discovered: ${JSON.stringify(errors)}`);
  const result = await executeWorkflow(
    makeDeps(store),
    platform,
    'conv-plat',
    cwd,
    ends,
    'goal',
    { conversationId: 'conv-db' },
    { baseBranch: 'main' }
  );
  const [record] = [...store.runs.values()];
  return { result, record };
}

/** The events the cancel node `stop` committed, in order. */
function stopEvents(store: InMemoryStore): string[] {
  return store.events.filter(event => event.step_name === 'stop').map(event => event.event_type);
}

/** Event reads leave out `workflow_cancelled`, so only the run's record can name the node. */
function storeWithoutCancelEvents(): InMemoryStore {
  const store = new InMemoryStore();
  const listEvents = store.listWorkflowEvents;
  const listForRuns = store.listEventsForRuns;
  const visible = <T extends { event_type: string }>(rows: T[]): T[] =>
    rows.filter(row => row.event_type !== 'workflow_cancelled');
  store.listWorkflowEvents = async id => visible(await listEvents(id));
  store.listEventsForRuns = async (ids, types, options) =>
    new Map([...(await listForRuns(ids, types, options))].map(([id, rows]) => [id, visible(rows)]));
  return store;
}

test('a cancel node ends the run with its node and reason, read from the record', async () => {
  const { result, record } = await runEnds(
    '  - id: stop\n    cancel: rejected on purpose\n',
    storeWithoutCancelEvents()
  );

  expect(record?.status).toBe('cancelled');
  expect(result).toEqual({
    success: true,
    workflowRunId: record?.id,
    cancelledByNode: { nodeId: 'stop', reason: 'rejected on purpose' },
  });
});

test('a cancel node and the node before it are both recorded as finished, and the live events follow the stored order', async () => {
  const store = new InMemoryStore();
  const emitted: WorkflowEmitterEvent[] = [];
  const unsubscribe = getWorkflowEventEmitter().subscribe(event => emitted.push(event));
  try {
    const { record } = await runEnds(
      [
        '  - id: check',
        '    bash: echo ok',
        '  - id: stop',
        '    depends_on: [check]',
        '    cancel: rejected on purpose',
        '',
      ].join('\n'),
      store
    );
    if (!record) throw new Error('The run was not recorded');

    const states = buildRunNodeStates(record, await store.listWorkflowEvents(record.id));
    expect(states.map(({ node_id, state }) => [node_id, state])).toEqual([
      ['check', 'completed'],
      ['stop', 'completed'],
    ]);
    expect(stopEvents(store)).toEqual(['node_started', 'node_completed', 'workflow_cancelled']);
    expect(
      emitted.map(event => ('nodeId' in event ? `${event.type}:${event.nodeId}` : event.type))
    ).toEqual([
      'workflow_started',
      'node_started:check',
      'node_completed:check',
      'node_started:stop',
      'node_completed:stop',
      'workflow_cancelled:stop',
    ]);
  } finally {
    unsubscribe();
  }
});

test('a cancel node inside a loop_group is named with the group prefix', async () => {
  const { result } = await runEnds(
    [
      '  - id: rounds',
      '    loop_group:',
      '      until_bash: "true"',
      '      max_iterations: 1',
      '      nodes:',
      '        - id: stop',
      '          cancel: stopped in the round',
      '',
    ].join('\n'),
    storeWithoutCancelEvents()
  );

  expect(result).toMatchObject({
    success: true,
    cancelledByNode: { nodeId: 'rounds.stop', reason: 'stopped in the round' },
  });
});

test('a run an operator cancelled first reports success: false and names no node', async () => {
  const store = new InMemoryStore();
  const platform: IWorkflowPlatform = {
    ...makePlatform(),
    // The node's notice goes out before its own cancel, so the operator's cancel wins.
    sendMessage: mock(async (_conversation: string, message: string) => {
      const [run] = [...store.runs.values()];
      if (message.includes('Workflow cancelled') && run)
        await store.cancelWorkflowRun(run.id, { cancel_reason: 'operator' });
    }),
  };

  const { result, record } = await runEnds(
    '  - id: stop\n    cancel: rejected on purpose\n',
    store,
    platform
  );

  expect(record?.status).toBe('cancelled');
  expect(record?.metadata).not.toHaveProperty('cancelled_by_node');
  expect(result.success).toBe(false);
  expect(result).not.toHaveProperty('cancelledByNode');
  expect(stopEvents(store)).toEqual(['node_started']);
});

test('a run another writer failed first reports success: false and names no node', async () => {
  const store = new InMemoryStore();
  const platform: IWorkflowPlatform = {
    ...makePlatform(),
    // The node's notice goes out before its own cancel, so the failure lands first.
    sendMessage: mock(async (_conversation: string, message: string) => {
      const [run] = [...store.runs.values()];
      if (message.includes('Workflow cancelled') && run)
        await store.failWorkflowRun(run.id, 'outcome unknown');
    }),
  };

  const { result, record } = await runEnds(
    '  - id: stop\n    cancel: rejected on purpose\n',
    store,
    platform
  );

  expect(record?.metadata).not.toHaveProperty('cancelled_by_node');
  expect(result.success).toBe(false);
  expect(result).not.toHaveProperty('cancelledByNode');
  expect(stopEvents(store)).toEqual(['node_started', 'workflow_cancelled']);
});

test('a failing node keeps the failed result, with no cancelling node', async () => {
  const store = new InMemoryStore();

  const { result, record } = await runEnds('  - id: boom\n    bash: exit 1\n', store);

  expect(record?.status).toBe('failed');
  expect(record?.metadata).not.toHaveProperty('cancelled_by_node');
  expect(result.success).toBe(false);
  expect(result).not.toHaveProperty('cancelledByNode');
});
