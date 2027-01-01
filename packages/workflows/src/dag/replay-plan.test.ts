// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  createMockDeps,
  createMockStore,
  dagOptions,
  makeWorkflowRun,
  mockSendQueryDag,
} from './test-utils';
import { executeDagWorkflow } from '../dag-executor';
import { makeTestResolvedNode } from '../test-utils';
import { planGraph } from '../graph-plan';
import { expandWorkflowIncludes } from '../include-expander';
import { type DagNode, type NodeOutput, dagNodeSchema } from '../schemas';
import type { PersistedNodeOutput, PriorFailedNode } from '../store';
import { scopedCapabilityMismatchMessage } from './provider-resolution';
import * as replayPlanModule from './replay-plan';
import { type NodeFate, type ReplayPlan, dispatches, planReplay } from './replay-plan';

function nodes(raw: readonly unknown[]): DagNode[] {
  return raw.map(makeTestResolvedNode);
}

/**
 * `gate`, then an include of `block` (one `entry` by default) that runs only when `when` holds
 * (the gate outputs `run`). The include also depends on any `upstream` nodes.
 */
function gatedBlock(
  block: readonly unknown[] = [{ id: 'entry', bash: 'echo e' }],
  {
    when = "$gate.output == 'run'",
    upstream = [],
  }: { when?: string; upstream?: readonly { id: string }[] } = {}
): { dag: DagNode[]; entry: string } {
  const child = { name: 'block', description: 'block', nodes: nodes(block) };
  const parent = {
    name: 'parent',
    description: 'parent',
    nodes: [
      { id: 'gate', bash: 'echo gate' },
      ...upstream,
      {
        id: 'review',
        include: 'block',
        depends_on: ['gate', ...upstream.map(n => n.id)],
        when,
      },
    ].map(n => dagNodeSchema.parse(n)),
  };
  const { workflows, errors } = expandWorkflowIncludes(
    new Map([
      ['block', child],
      ['parent', parent],
    ])
  );
  expect(errors).toHaveLength(0);
  // Expansion attaches each node's include boundary; re-parsing would drop it.
  const dag = [...(workflows.get('parent')?.nodes ?? [])];
  return { dag, entry: dag.find(n => n.id.startsWith('review__'))?.id ?? '' };
}

/** Plan a pass after an earlier one completed `completed` (id to output) and failed `failed`. */
function plan(
  dag: DagNode[],
  completed: Record<string, string>,
  failed: Record<string, string> = {}
): Record<string, NodeFate> {
  const completedNodes = new Map<string, PersistedNodeOutput>(
    Object.entries(completed).map(([id, output]) => [id, { output }])
  );
  const always = new Set(dag.filter(n => n.always_run).map(n => n.id));
  // As restoreRunState does: an always_run node's prior output is not restored.
  const nodeOutputs = new Map<string, NodeOutput>(
    Object.entries(completed)
      .filter(([id]) => !always.has(id))
      .map(([id, output]) => [id, { state: 'completed', output }])
  );
  const replayedFailures = new Map<string, PriorFailedNode>(
    Object.entries(failed).map(([id, error]) => [id, { error }])
  );
  const result = planReplay(planGraph(dag).layers, {
    completedNodes,
    replayedFailures,
    nodeOutputs,
  });
  return Object.fromEntries(result);
}

describe('planReplay', () => {
  const chain = nodes([
    { id: 'a', bash: 'echo a' },
    { id: 'b', bash: 'echo b', depends_on: ['a'] },
  ]);

  it('runs every node of a fresh pass', () => {
    expect(Object.fromEntries(planReplay(planGraph(chain).layers))).toEqual({
      a: 'run',
      b: 'run',
    });
    expect(plan(chain, {})).toEqual({ a: 'run', b: 'run' });
  });

  it('reuses a completed source and runs its pending consumer', () => {
    expect(plan(chain, { a: 'A' })).toEqual({ a: 'reuse', b: 'run' });
  });

  it('runs a completed always_run node, and may run a completed node downstream of it', () => {
    const dag = nodes([
      { id: 'a', bash: 'echo a', always_run: true },
      { id: 'b', bash: 'echo b', depends_on: ['a'] },
      { id: 'c', bash: 'echo c', depends_on: ['b'] },
    ]);
    expect(plan(dag, { a: 'A', b: 'B', c: 'C' })).toEqual({ a: 'run', b: 'may_run', c: 'may_run' });
  });

  it('replays a failure and reuses the completed dependent computed on it', () => {
    const dag = nodes([
      { id: 'a', bash: 'echo a' },
      { id: 'b', bash: 'echo b', depends_on: ['a'], trigger_rule: 'all_done' },
    ]);
    expect(plan(dag, { b: 'B' }, { a: 'boom' })).toEqual({ a: 'replay_failure', b: 'reuse' });
  });

  it('may run a node downstream of a replayed failure whose own dependency runs', () => {
    const dag = nodes([
      { id: 'src', bash: 'echo src' },
      { id: 'a', bash: 'echo a', depends_on: ['src'] },
      { id: 'b', bash: 'echo b', depends_on: ['a'], trigger_rule: 'all_done' },
    ]);
    expect(plan(dag, { b: 'B' }, { a: 'boom' })).toEqual({
      src: 'run',
      a: 'replay_failure',
      b: 'may_run',
    });
  });

  it('may run a completed node after a dependency the earlier pass did not complete', () => {
    expect(plan(chain, { b: 'B' })).toEqual({ a: 'run', b: 'may_run' });
  });

  it('may run a completed node behind an include gate, whatever the restored gate says', () => {
    const { dag, entry } = gatedBlock();

    expect(plan(dag, { gate: 'skip', [entry]: 'E' })).toEqual({
      gate: 'reuse',
      [entry]: 'may_run',
    });
    expect(plan(dag, { gate: 'run', [entry]: 'E' })).toEqual({ gate: 'reuse', [entry]: 'may_run' });
    expect(plan(dag, { gate: 'skip' })).toEqual({ gate: 'reuse', [entry]: 'run' });
  });

  it('reuses a completed node of an include that nothing gates', () => {
    const { workflows } = expandWorkflowIncludes(
      new Map([
        ['block', { name: 'block', description: 'block', nodes: nodes([{ id: 'a', bash: 'a' }]) }],
        [
          'parent',
          {
            name: 'parent',
            description: 'parent',
            nodes: [dagNodeSchema.parse({ id: 'first', include: 'block' })],
          },
        ],
      ])
    );
    const dag = [...(workflows.get('parent')?.nodes ?? [])];
    expect(plan(dag, { first__a: 'A' })).toEqual({ first__a: 'reuse' });
  });
});

describe('a continued run executes the plan its preflight checked', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `replay-plan-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
    mockSendQueryDag.mockClear();
    mockSendQueryDag.mockImplementation(async function* (prompt: string) {
      yield { type: 'agent_message_chunk', text: `fresh ${prompt}` };
      yield { type: 'result', sessionId: `session-${prompt}` };
    });
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  function agent(id: string, extra: Record<string, unknown> = {}): unknown {
    return { id, prompt: id, ...extra };
  }

  /** Continue `raw` after an earlier pass; return the plan it ran on and what it did. */
  async function continueRun(
    raw: unknown[],
    completed: string[],
    failed: string[] = []
  ): Promise<{ plan: ReplayPlan; dispatched: string[]; replayed: string[] }> {
    const spy = spyOn(replayPlanModule, 'planReplay');
    const store = createMockStore();
    try {
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          cwd: testDir,
          workflow: { name: 'replay-conformance', nodes: nodes(raw) },
          workflowRun: makeWorkflowRun('replay-conformance-run'),
          priorCompletedNodes: new Map(completed.map(id => [id, { output: `prior ${id}` }])),
          replayedFailures: new Map(failed.map(id => [id, { error: `prior ${id} failed` }])),
        })
      );
      const plan = spy.mock.results[0]?.value as ReplayPlan;
      const dispatched = mockSendQueryDag.mock.calls.map(([prompt]) => prompt as string);
      const replayed = store.createWorkflowEvent.mock.calls
        .map(([event]) => event as { event_type: string; step_name?: string })
        .filter(event => event.event_type === 'node_skipped_prior_success')
        .map(event => event.step_name ?? '');
      return { plan, dispatched, replayed };
    } finally {
      spy.mockRestore();
    }
  }

  it.each([
    [
      'a completed source and a pending consumer',
      [agent('a'), agent('b', { depends_on: ['a'] })],
      ['a'],
      [],
      ['b'],
    ],
    [
      'an always_run node that re-runs with another output, ahead of completed consumers',
      [
        agent('a', { always_run: true }),
        agent('b', { depends_on: ['a'] }),
        agent('c', { depends_on: ['b'] }),
      ],
      ['a', 'b', 'c'],
      [],
      ['a', 'b', 'c'],
    ],
    [
      'a completed always_run consumer',
      [agent('a'), agent('b', { depends_on: ['a'], always_run: true })],
      ['a', 'b'],
      [],
      ['b'],
    ],
    [
      // The failed node names skills Codex cannot load: it never dispatches, so run start admits it.
      'a replayed failure ahead of a completed dependent',
      [
        agent('a', { provider: 'codex', skills: ['review'] }),
        agent('b', { depends_on: ['a'], trigger_rule: 'all_done' }),
        agent('c', { depends_on: ['b'] }),
      ],
      ['b'],
      ['a'],
      ['c'],
    ],
    [
      'a completed node after a dependency the earlier pass did not complete',
      [agent('a'), agent('b', { depends_on: ['a'] })],
      ['b'],
      [],
      ['a', 'b'],
    ],
  ] as const)('%s', async (_case, raw, completed, failed, expected) => {
    const { plan, dispatched, replayed } = await continueRun([...raw], [...completed], [...failed]);

    expect(dispatched).toEqual([...expected]);
    expect([...plan.keys()].sort()).toEqual(raw.map(n => (n as { id: string }).id).sort());
    for (const id of dispatched)
      expect([id, plan.get(id)]).toEqual([id, expect.stringMatching(/^(run|may_run)$/)]);
    for (const [id, fate] of plan) {
      if (fate === 'reuse') expect(replayed).toContain(id);
      if (!dispatches(fate)) expect(dispatched).not.toContain(id);
      if (fate === 'run') expect(dispatched).toContain(id);
    }
  });

  it('skips a ruled-out block live while a dependency the gate does not read runs again', async () => {
    const { dag } = gatedBlock(
      [
        { id: 'entry', bash: 'echo entry' },
        { id: 'next', bash: 'echo next', depends_on: ['entry'] },
      ],
      { upstream: [{ id: 'rerun', bash: 'echo rerun', always_run: true } as { id: string }] }
    );
    const block = dag.filter(n => n.id.startsWith('review__')).map(n => n.id);
    const store = createMockStore();
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        cwd: testDir,
        workflow: { name: 'parent', nodes: dag },
        workflowRun: makeWorkflowRun('replay-boundary-run'),
        priorCompletedNodes: new Map([
          ['gate', { output: 'skip' }],
          ['rerun', { output: 'rerun' }],
          ...block.map(id => [id, { output: `prior ${id}` }] as const),
        ]),
      })
    );

    const events = store.createWorkflowEvent.mock.calls.map(
      ([event]) => event as { event_type: string; step_name?: string }
    );
    for (const id of block) {
      expect(events.filter(e => e.step_name === id).map(e => e.event_type)).toEqual([
        'node_skipped',
      ]);
    }
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
  });

  it('dispatches a may_run consumer whose always_run dependency produced another value', async () => {
    const { plan, dispatched } = await continueRun(
      [agent('a', { always_run: true }), agent('b', { depends_on: ['a'] })],
      ['a', 'b']
    );
    expect(plan.get('b')).toBe('may_run');
    expect(dispatched).toEqual(['a', 'b']);
  });
});

describe('run start checks the nodes a continued run runs', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `replay-preflight-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });
    mockSendQueryDag.mockClear();
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  const mismatched = { provider: 'codex', skills: ['review'] };

  /** Continue `raw` after an earlier pass completed `completed`; expect a refusal that wrote nothing. */
  async function expectRefused(raw: unknown[], completed: readonly string[], message: string) {
    const store = createMockStore();
    await expect(
      executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          cwd: testDir,
          workflow: { name: 'replay-preflight', nodes: nodes(raw) },
          workflowRun: makeWorkflowRun('replay-preflight-run'),
          priorCompletedNodes: new Map(completed.map(id => [id, { output: `prior ${id}` }])),
        })
      )
    ).rejects.toThrow(message);
    expect(mockSendQueryDag).not.toHaveBeenCalled();
    expect(store.createWorkflowEvent).not.toHaveBeenCalled();
  }

  it.each([
    [
      'a completed always_run node',
      [{ id: 'b', prompt: 'b', ...mismatched, always_run: true }],
      ['b'],
    ],
    [
      'a completed node downstream of an always_run node',
      [
        { id: 'a', bash: 'echo a', always_run: true },
        { id: 'b', prompt: 'b', depends_on: ['a'], ...mismatched },
      ],
      ['a', 'b'],
    ],
  ] as const)(
    'refuses %s that cannot load its skills, before any provider call',
    async (_case, raw, completed) => {
      await expectRefused(
        [...raw],
        completed,
        scopedCapabilityMismatchMessage([
          { nodeId: 'b', provider: 'codex', capabilities: ['skills'] },
        ])
      );
    }
  );

  it('refuses a completed node behind an include gate the walker may still pass, before any provider call', async () => {
    // Live, `rerun` can make the gate true before its second clause errors on the object.
    const { dag } = gatedBlock(
      [
        { id: 'entry', bash: 'echo entry' },
        { id: 'work', prompt: 'work', depends_on: ['entry'], ...mismatched },
      ],
      {
        when: "$rerun.output == 'rerun' || $gate.output.route == 'run'",
        upstream: [{ id: 'rerun', bash: 'echo rerun', always_run: true } as { id: string }],
      }
    );
    const store = createMockStore();
    await expect(
      executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          cwd: testDir,
          workflow: { name: 'parent', nodes: dag },
          workflowRun: makeWorkflowRun('replay-gate-run'),
          priorCompletedNodes: new Map([
            ['gate', { output: '{"route":{"ready":true}}' }],
            ['rerun', { output: 'rerun' }],
            ['review__entry', { output: 'entry' }],
            ['review__work', { output: 'work' }],
          ]),
        })
      )
    ).rejects.toThrow(
      scopedCapabilityMismatchMessage([
        { nodeId: 'review__work', provider: 'codex', capabilities: ['skills'] },
      ])
    );
    expect(mockSendQueryDag).not.toHaveBeenCalled();
    expect(store.createWorkflowEvent).not.toHaveBeenCalled();
  });

  it('refuses a completed Codex node downstream of an always_run node whose schema strict mode rejects', async () => {
    await expectRefused(
      [
        { id: 'a', bash: 'echo a', always_run: true },
        {
          id: 'b',
          prompt: 'b',
          provider: 'codex',
          depends_on: ['a'],
          output_format: { type: 'object', properties: { note: { type: 'string' } } },
        },
      ],
      ['a', 'b'],
      "output_format schema strict-mode violation: workflow 'replay-preflight', node 'b'"
    );
  });
});

describe('a fresh run', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `replay-fresh-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
    mockSendQueryDag.mockClear();
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  it('refuses a fresh run on a node its include gate skips this time', async () => {
    const { dag } = gatedBlock(
      [{ id: 'work', prompt: 'work', provider: 'codex', skills: ['review'] }],
      {
        when: "$INPUTS.route == 'run'",
      }
    );
    const store = createMockStore();
    await expect(
      executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          cwd: testDir,
          workflow: { name: 'parent', nodes: dag },
          workflowRun: makeWorkflowRun('fresh-gated-run', {
            metadata: { inputs: { route: 'skip' } },
          }),
        })
      )
    ).rejects.toThrow(
      scopedCapabilityMismatchMessage([
        { nodeId: 'review__work', provider: 'codex', capabilities: ['skills'] },
      ])
    );
    expect(mockSendQueryDag).not.toHaveBeenCalled();
    expect(store.createWorkflowEvent).not.toHaveBeenCalled();
  });
});
