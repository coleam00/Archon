// @archon-test-isolated
/** A loop of one agent node: what the removed single-prompt loop could not do, or did itself. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { executeDagWorkflow } from '../../../dag-executor';
import { getWorkflowEventEmitter, type WorkflowEmitterEvent } from '../../../event-emitter';
import { readFailedResume } from '../../../failed-run-resume';
import { createFileWorkflowStore } from '../../../file-store/store';
import { finishNodeExecution } from '../../../node-execution';
import { serializeNodeStateRecord } from '../../../node-record-serialization';
import { hydrateResumableRun } from '../../../run-resume';
import { dagNodeSchema } from '../../../schemas';
import { startStoredLoop } from '../../../test-utils';
import {
  createMockDeps,
  dagOptions,
  mockSendQueryDag,
  type TestWorkflowDefinition,
} from '../../test-utils';

type FileStore = Awaited<ReturnType<typeof createFileWorkflowStore>>;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'one-node-loop-'));
  mockSendQueryDag.mockClear();
  mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, resumed) {
    const n = mockSendQueryDag.mock.calls.length;
    yield { type: 'agent_message_chunk', text: `${String(prompt)} ${String(n)}` };
    yield { type: 'result', sessionId: `s${String(n)}`, ...(resumed ? { resumed: true } : {}) };
  });
});
afterEach(() => removeTempTree(root));

/** Runs the workflow through a file store; `resume` continues it through a second one. */
async function play(
  nodes: unknown[],
  options: {
    extra?: Partial<TestWorkflowDefinition>;
    /** Stands in for the first run: what an older version left. */
    stoppedBefore?: (store: FileStore, runId: string) => Promise<void>;
  } = {}
) {
  const storeRoot = join(root, 'store');
  const workflow = {
    name: 'one-node',
    ...options.extra,
    nodes: nodes.map(node => dagNodeSchema.parse(node)),
  } as TestWorkflowDefinition;
  let store = await createFileWorkflowStore({ root: storeRoot });
  const created = await store.createWorkflowRun({ workflow_name: 'one-node', user_message: '' });
  const run = await store.claimPendingWorkflowRun(created.id, root);
  if (!run) throw new Error('Claim failed');
  const live: WorkflowEmitterEvent[] = [];
  const unsubscribe = getWorkflowEventEmitter().subscribe(event => {
    live.push(event);
  });
  const execute = (continued: object = {}) =>
    executeDagWorkflow({
      ...dagOptions({ deps: createMockDeps(store), cwd: root, workflow, workflowRun: run }),
      ...continued,
    });
  if (options.stoppedBefore) await options.stoppedBefore(store, run.id);
  else await execute().catch(() => undefined);
  unsubscribe();
  return {
    live,
    /** The session each turn was given to continue, in call order. */
    resumedSessions: () => mockSendQueryDag.mock.calls.map(call => call[2]),
    run: async () => store.getWorkflowRun(run.id),
    events: async () => store.listWorkflowEvents(run.id),
    resume: async () => {
      store = await createFileWorkflowStore({ root: storeRoot });
      const candidate = await store.getWorkflowRun(run.id);
      if (!candidate) throw new Error('Missing run');
      const resumed = await hydrateResumableRun({ store }, candidate);
      await execute({ ...resumed, workflowRun: resumed.preCreatedRun });
    },
  };
}

/** Passes in round two, the first with a previous output. */
const IN_ROUND_TWO = 'test -n "$LOOP_PREV_OUTPUT"';

const oneNode = (step: object, loop: object = {}) => ({
  id: 'work',
  loop: {
    max_iterations: 3,
    until_bash: IN_ROUND_TWO,
    nodes: [{ id: 'step', prompt: 'step', ...step }],
    ...loop,
  },
});

test('continues a named session, and a later node continues the last round only by name', async () => {
  const played = await play([
    { id: 'plan', prompt: 'plan' },
    { ...oneNode({ context: { resume: 'plan' } }), depends_on: ['plan'] },
    { id: 'unmarked', prompt: 'unmarked', depends_on: ['work'] },
    { id: 'named', prompt: 'named', depends_on: ['unmarked'], context: { resume: 'work' } },
  ]);

  expect((await played.run())?.status).toBe('completed');
  // The unmarked node goes on from the agent before the loop, as it did after `loop_group:`.
  expect(played.resumedSessions()).toEqual([undefined, 's1', 's2', 's1', 's3']);
  // A fork: the loop's own conversation stays as the loop left it.
  expect(mockSendQueryDag.mock.calls[4]?.[3]?.forkSession).toBe(true);
});

test('leaves its session also when a resume completes it without another turn', async () => {
  const gate = join(root, 'open');
  const played = await play([
    oneNode({}, { until_bash: `test -f '${gate}' || kill -TERM $$`, max_iterations: 1 }),
    { id: 'named', prompt: 'named', depends_on: ['work'], context: { resume: 'work' } },
  ]);
  expect((await played.run())?.status).toBe('failed');
  await writeFile(gate, '');
  await played.resume();

  expect((await played.run())?.status).toBe('completed');
  expect(played.resumedSessions()).toEqual([undefined, 's1']);
});

test("gives each round's turn the node's MCP servers, skills and hooks", async () => {
  await writeFile(join(root, 'mcp.json'), '{"lookup":{"command":"lookup"}}');
  const hooks = { PreToolUse: [{ matcher: 'Bash', response: { decision: 'block' } }] };
  await play([oneNode({ mcp: 'mcp.json', skills: ['review'], hooks })]);

  const options = mockSendQueryDag.mock.calls.map(call => call[3]?.nodeConfig);
  expect(options).toHaveLength(2);
  for (const nodeConfig of options) {
    expect(nodeConfig).toMatchObject({ skills: ['review'], hooks });
    expect(JSON.stringify(nodeConfig?.mcp)).toContain('mcp.json');
  }
});

test('the output node decides the outcome of a run that returns its loop', async () => {
  mockSendQueryDag.mockImplementation(async function* () {
    yield { type: 'result', sessionId: 's', structuredOutput: { green: false } };
  });
  const output_format = {
    type: 'object',
    properties: { green: { type: 'boolean' } },
    required: ['green'],
  };
  const played = await play([oneNode({ output_format })], {
    extra: { returns: 'work', result: { outcome: 'green' } },
  });
  expect(await played.run()).toMatchObject({ status: 'completed', outcome: 'failed' });
});

const endsOf = (events: readonly { event_type: string; data: Record<string, unknown> }[]) =>
  events
    .filter(({ event_type }) => /^loop_iteration_(completed|failed)$/.test(event_type))
    .map(({ event_type, data }) => [event_type, data.iteration]);

test.each([
  ['a failed node', { bash: 'echo refused; exit 3' }, 'exit 1', 'exit 3'],
  ['a check that cannot run', { bash: 'true' }, 'kill -TERM $$', 'SIGTERM'],
])(
  'a round that ends in %s is recorded and sent as failed',
  async (_case, step, until_bash, error) => {
    const { id, loop } = oneNode({}, { until_bash });
    const played = await play([{ id, loop: { ...loop, nodes: [{ id: 'step', ...step }] } }]);

    const events = await played.events();
    expect(endsOf(events)).toEqual([['loop_iteration_failed', 1]]);
    const failed = events.find(event => event.event_type === 'loop_iteration_failed');
    expect(failed).toMatchObject({
      step_name: 'work',
      data: {
        nodeId: 'work',
        error: expect.stringContaining(error),
        duration_ms: expect.any(Number),
      },
    });
    expect(played.live.filter(event => event.type === 'loop_iteration_failed')).toEqual([
      expect.objectContaining({ nodeId: 'work', iteration: 1, error: failed?.data.error }),
    ]);
  }
);

test('a round that reaches the limit completed, and one that pauses has not ended', async () => {
  const limit = await play([oneNode({}, { until_bash: 'exit 1', max_iterations: 1 })]);
  expect((await limit.run())?.status).toBe('failed');
  const ended = (await limit.events()).filter(({ event_type }) =>
    event_type.endsWith('_completed')
  );
  expect(endsOf(ended)).toEqual([['loop_iteration_completed', 1]]);
  expect(ended.at(-1)?.data.duration_ms).toEqual(expect.any(Number));

  const ask = { id: 'ask', depends_on: ['step'], wait: { attention: 'Go on?' } };
  const step = { id: 'step', prompt: 'step' };
  const paused = await play([oneNode({}, { nodes: [step, ask], until_bash: 'exit 1' })]);
  expect((await paused.run())?.status).toBe('paused');
  expect(endsOf(await paused.events())).toEqual([]);
});

test('a run stopped inside the removed single-prompt loop does not go on as this one', async () => {
  const played = await play([oneNode({})], {
    stoppedBefore: async (store, runId) => {
      const failed = { status: 'failed', error: 'Auth error', failureKind: 'fatal' } as const;
      const record = finishNodeExecution({ ...startStoredLoop('work'), runId }, failed, {});
      await store.persistWorkflowEvent(serializeNodeStateRecord(record));
      await store.failWorkflowRun(runId, 'Auth error');
      const run = await store.getWorkflowRun(runId);
      if (!run) throw new Error('Missing run');
      const events = await store.listWorkflowEvents(runId);
      expect((await readFailedResume(store, run, events)).resumeRefusal).toBe(
        'workflow_not_loadable'
      );
    },
  });
  await played.resume();

  expect((await played.run())?.status).toBe('failed');
  expect(mockSendQueryDag).not.toHaveBeenCalled();
});
