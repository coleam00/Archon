// @archon-test-isolated
import { expect, test } from 'bun:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createFileWorkflowStore } from '../file-store/store';
import { executeDagWorkflow } from '../dag-executor';
import { hydrateResumableRun } from '../run-resume';
import { dagNodeSchema, isWorkflowWaitContext, type OperatorPauseRecord } from '../schemas';
import {
  createMockDeps,
  createMockPlatform,
  dagOptions,
  deliveredMessages,
  mockSendQueryDag,
} from './test-utils';

// An operator's pause between the rounds of a loop. Most tests compare a run paused there with
// one that was never paused.

const roots = trackTempRoots();
const request: OperatorPauseRecord = {
  requested: {
    at: new Date().toISOString(),
    via: 'cli',
    by: { declared: 'ops' },
    byProof: 'declared',
    fromRun: null,
  },
};

/** One provider turn: the prompt it was sent and the session it resumed. */
interface Turn {
  prompt: string;
  resumed: string | undefined;
}

/**
 * Runs `nodes`, asking for a pause in turn `pauseIn` (never when undefined) and resuming
 * through a second store opened on the same files, as a restarted server would. Each turn
 * answers `out<n>` in session `s<n>`, or in the one it continues, and costs 1.
 */
async function playLoop(
  nodes: unknown[],
  pauseIn: number | undefined,
  payload?: (turn: number) => unknown
) {
  const root = roots(await mkdtemp(join(tmpdir(), 'operator-pause-loop-')));
  let store = await createFileWorkflowStore({ root });
  const created = await store.createWorkflowRun({ workflow_name: 'paused', user_message: '' });
  const run = await store.claimPendingWorkflowRun(created.id, root);
  if (!run) throw new Error('Claim failed');
  const platform = createMockPlatform();
  const turns: Turn[] = [];
  let pauseTurn = pauseIn;
  mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, resumed, options) {
    turns.push({ prompt, resumed });
    const n = turns.length;
    if (n === pauseTurn)
      await store.updateWorkflowRunMetadataIfRunning(run.id, { operator_pause: request });
    yield { type: 'agent_message_chunk', text: `out${n}` };
    yield {
      type: 'result',
      sessionId: resumed !== undefined && options?.forkSession === false ? resumed : `s${n}`,
      ...(resumed !== undefined ? { resumed: true } : {}),
      cost: 1,
      tokens: { input: 10, output: 1 },
      ...(payload ? { structuredOutput: payload(n) } : {}),
    };
  });
  const execute = (continued: object = {}) =>
    executeDagWorkflow({
      ...dagOptions({
        deps: createMockDeps(store),
        cwd: root,
        workflowRun: run,
        workflow: { name: 'paused', nodes: nodes.map(node => dagNodeSchema.parse(node)) },
      }),
      platform,
      ...continued,
    });
  const resume = async (nextPause?: number): Promise<void> => {
    pauseTurn = nextPause;
    store = await createFileWorkflowStore({ root });
    const candidate = await store.getWorkflowRun(run.id);
    if (!candidate) throw new Error('Missing run');
    const resumed = await hydrateResumableRun({ store }, candidate);
    await execute({ ...resumed, workflowRun: resumed.preCreatedRun });
  };
  const events = () => store.listWorkflowEvents(run.id);
  await execute();
  return {
    root,
    run,
    turns,
    resume,
    events,
    store: () => store,
    status: async () => (await store.getWorkflowRun(run.id))?.status,
    /** Everything an operator or a later node reads of the finished run. */
    result: async () => {
      const row = await store.getWorkflowRun(run.id);
      const completed = (await events()).filter(e => e.event_type === 'node_completed');
      return {
        status: row?.status,
        cost: row?.metadata.total_cost_usd,
        tokensIn: row?.metadata.total_tokens_in,
        outputs: completed.map(e => [
          e.step_name,
          e.data.iteration,
          e.data.node_output,
          e.data.structured_output,
        ]),
        messages: deliveredMessages(platform).filter(m => m.startsWith('Loop')),
        turns,
      };
    },
  };
}

/** Answers the question the run waits on. */
async function answer({ run, store }: Awaited<ReturnType<typeof playLoop>>): Promise<void> {
  const wait = (await store().getWorkflowRun(run.id))?.metadata.wait;
  if (!isWorkflowWaitContext(wait) || wait.kind !== 'attention' || !wait.pauseId)
    throw new Error('Missing attention wait');
  await store().answerAttentionWait(run.id, {
    pauseId: wait.pauseId,
    answer: { text: 'yes' },
    answeredVia: 'web',
    answeredAt: new Date().toISOString(),
  });
}

const suspendPoints = async (played: Awaited<ReturnType<typeof playLoop>>) =>
  (await played.events())
    .filter(e => e.event_type === 'node_suspended')
    .map(e => [e.step_name, e.data.suspend_point]);

const after = { id: 'after', depends_on: ['rounds'], bash: 'printf "got:%s" $rounds.output' };

/** Four rounds of one agent node; the completion check notes each time it runs. */
const group = (body: Record<string, unknown> = {}, control: Record<string, unknown> = {}) => ({
  id: 'rounds',
  loop_group: {
    max_iterations: 4,
    on_exhausted: 'complete',
    fresh_context: false,
    until_bash: 'echo checked >> checks; exit 1',
    ...control,
    nodes: [{ id: 'work', prompt: 'work after [$LOOP_PREV.work.output]', ...body }],
  },
});

for (const [name, nodes, firstTurns] of [
  ['a loop_group that keeps its conversation', [group(), after], 1],
  [
    'a loop_group whose node forks a named session',
    [
      { id: 'seed', prompt: 'seed' },
      { ...group({ context: { resume: 'seed' } }), depends_on: ['seed'] },
      after,
    ],
    2,
  ],
  [
    'a loop',
    [
      {
        id: 'rounds',
        loop: {
          prompt: 'work after [$LOOP_PREV_OUTPUT]',
          max_iterations: 4,
          on_exhausted: 'complete',
          fresh_context: false,
          until_bash: 'echo checked >> checks; exit 1',
        },
      },
      after,
    ],
    1,
  ],
] as const) {
  test(`${name}, paused in round one, runs round two only after resume and ends as if never paused`, async () => {
    const control = await playLoop([...nodes], undefined);
    const paused = await playLoop([...nodes], firstTurns);

    expect(await paused.status()).toBe('paused');
    expect(paused.turns).toHaveLength(firstTurns);
    expect(await suspendPoints(paused)).toEqual([['rounds', 'iteration']]);
    // What the finished rounds cost is on the paused run.
    expect((await paused.store().getDagResumeSnapshot(paused.run.id)).costUsd).toBe(firstTurns);

    await paused.resume();

    expect(await paused.result()).toEqual(await control.result());
    expect((await control.result()).cost).toBe(firstTurns + 3);
    // Every round's check ran once: the finished round is not judged again.
    expect(await readFile(join(paused.root, 'checks'), 'utf8')).toBe('checked\n'.repeat(4));
  });
}

test('a loop keeps its validated payload across a pause, and can be paused again', async () => {
  const nodes = [
    {
      id: 'rounds',
      loop: {
        prompt: 'work after [$LOOP_PREV_OUTPUT]',
        max_iterations: 4,
        fresh_context: true,
        until_field: 'done',
      },
      output_format: {
        type: 'object',
        properties: { done: { type: 'boolean' }, n: { type: 'number' } },
        required: ['done', 'n'],
      },
    },
  ];
  const payload = (n: number) => ({ done: n === 4, n });
  const control = await playLoop(nodes, undefined, payload);
  const paused = await playLoop(nodes, 1, payload);
  expect(paused.turns).toHaveLength(1);
  await paused.resume(3);
  expect(await paused.status()).toBe('paused');
  expect(paused.turns).toHaveLength(3);
  await paused.resume();
  expect(await paused.result()).toEqual(await control.result());
});

test('a request in the last round lets the loop complete, and the pause comes before the next node', async () => {
  const played = await playLoop([group({}, { max_iterations: 2 }), after], 2);
  expect(await played.status()).toBe('paused');
  expect(await suspendPoints(played)).toEqual([]);
  await played.resume();
  expect(await played.status()).toBe('completed');
  expect(played.turns).toHaveLength(2);
});

test('a loop beside a running node stops between rounds, and that node finishes', async () => {
  const played = await playLoop([group(), { id: 'beside', bash: 'sleep 0.2; echo beside' }], 1);
  expect(await played.status()).toBe('paused');
  expect(played.turns).toHaveLength(1);
  await played.resume();
  expect(played.turns).toHaveLength(4);
  const beside = (await played.events()).filter(e => e.step_name === 'beside');
  expect(beside.filter(e => e.event_type === 'node_started')).toHaveLength(1);
  expect(await played.status()).toBe('completed');
});

test('a loop inside a round finishes with that round, and none of it runs again', async () => {
  const nested = {
    id: 'rounds',
    loop_group: {
      max_iterations: 2,
      on_exhausted: 'complete',
      until_bash: 'exit 1',
      nodes: [
        {
          id: 'inner',
          loop_group: {
            max_iterations: 2,
            on_exhausted: 'complete',
            until_bash: 'exit 1',
            nodes: [{ id: 'work', prompt: 'work' }],
          },
        },
      ],
    },
  };
  const played = await playLoop([nested], 1);
  expect(await played.status()).toBe('paused');
  expect(played.turns).toHaveLength(2);
  expect(await suspendPoints(played)).toEqual([['rounds', 'iteration']]);
  await played.resume();
  expect(played.turns).toHaveLength(4);
  expect(await played.status()).toBe('completed');
});

test('a group whose question was answered in an earlier round goes on after the paused round', async () => {
  const asking = group({}, { max_iterations: 3 });
  const nodes = [
    {
      ...asking,
      loop_group: {
        ...asking.loop_group,
        nodes: [
          ...asking.loop_group.nodes,
          {
            id: 'ask',
            depends_on: ['work'],
            when: "$work.output == 'out1'",
            wait: { attention: 'Go on?' },
          },
        ],
      },
    },
  ];
  const played = await playLoop(nodes, undefined);
  await answer(played);

  await played.resume(2);
  expect(await played.status()).toBe('paused');
  expect(played.turns).toHaveLength(2);

  await played.resume();
  expect(await played.status()).toBe('completed');
  expect(played.turns.map(turn => turn.resumed)).toEqual([undefined, 's1', 's2']);
});

test('a question another group asks while this one stops does not send it back to round one', async () => {
  const asking = {
    id: 'other',
    loop_group: {
      max_iterations: 1,
      until_bash: 'exit 0',
      nodes: [
        // Asks only once the group beside it has stopped.
        {
          id: 'slow',
          bash: 'for _ in $(seq 100); do [ -f checks ] && break; sleep 0.05; done; sleep 0.5; echo slow',
        },
        { id: 'ask', depends_on: ['slow'], wait: { attention: 'Go on?' } },
      ],
    },
  };
  const played = await playLoop([group(), asking], 1);
  await answer(played);
  await played.resume();
  expect(await played.status()).toBe('completed');
  expect(played.turns.map(turn => turn.resumed)).toEqual([undefined, 's1', 's2', 's3']);
});

test('a loop whose checkpoint cannot be read fails instead of starting over', async () => {
  const played = await playLoop([group()], 1);
  const log = join(played.root, 'runs', played.run.id, 'log.jsonl');
  await writeFile(
    log,
    (await readFile(log, 'utf8')).replace('"loop_checkpoint"', '"unknown_checkpoint"')
  );
  await played.resume();
  expect(await played.status()).toBe('failed');
  expect(played.turns).toHaveLength(1);
});

test('a run paused between rounds can be abandoned', async () => {
  const played = await playLoop([group()], 1);
  expect(await played.store().cancelWorkflowRun(played.run.id)).toMatchObject({ cancelled: true });
  expect(await played.status()).toBe('cancelled');
});
