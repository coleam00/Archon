// @archon-test-isolated
import { describe, it, expect, beforeEach, afterEach, mock, spyOn, type Mock } from 'bun:test';
import { mkdir, writeFile, readFile } from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  composeScope,
  composeInnerStep,
  createMockStore,
  mockSendQueryDag,
  mockGetAgentProviderDag,
  createMockDeps,
  createMockPlatform,
  dagOptions,
  makeWorkflowRun,
  persistedEvents,
  runUsageWrites,
} from '../../test-utils';
import {
  startNodeExecution,
  finishNodeExecution,
  newNodeInvocation,
} from '../../../node-execution';
import { serializeNodeStateRecord } from '../../../node-record-serialization';
import { readNodeRecordEvent } from '../../../node-record-reader';
import { DAG_RESUME_EVENT_TYPES, foldDagResumeSnapshot } from '../../../dag-resume-snapshot';
import * as runLayersModule from '../../run-layers';
import * as nodeSource from '../../node-source';
import { executeDagWorkflow } from '../../../dag-executor';
import { type RunChildWorkflowFn } from '../../child-run';
import type { DagNode, WorkflowRun, WorkflowRunStatus } from '../../../schemas';
import type { IWorkflowStore, PersistedNodeOutput } from '../../../store';
import { buildInstanceSnapshots, type FanOutInstanceSnapshot } from '../../../fan-out-identity';

describe('composed fan-out resume, claims and pauses (#2512)', () => {
  let testDir: string;

  /** Write the composed block the fan-out targets into the project discovery root. */
  const writeBlock = async (yaml: string, name = 'compose-blk'): Promise<void> => {
    await mkdir(join(testDir, '.archon', 'workflows'), { recursive: true });
    await writeFile(join(testDir, '.archon', 'workflows', `${name}.yaml`), yaml);
  };

  const eventsOf = (store: ReturnType<typeof createMockStore>) =>
    (store.createWorkflowEvent as Mock<IWorkflowStore['persistWorkflowEvent']>).mock.calls.map(
      call => ({
        event_type: call[0].event_type,
        step_name: call[0].step_name ?? '',
        data: call[0].data ?? {},
      })
    );

  const RUN = 'resumed-instances';
  type FanNode = Extract<DagNode, { kind: 'compose_fan_out' }>;
  const fanNode = (
    items: readonly string[],
    over: Partial<FanNode['fan_out']> = {},
    include = 'compose-blk'
  ): FanNode => ({
    id: 'fan',
    kind: 'compose_fan_out',
    include,
    fan_out: {
      items: JSON.stringify(items),
      as: 'item',
      max_parallel: 1,
      join: 'all_success',
      ...over,
    },
  });
  /** Runs `nodes` over what `store` already holds, as a resume by hand does. */
  const resume = async (
    store: ReturnType<typeof createMockStore>,
    nodes: DagNode[],
    runChildWorkflow?: RunChildWorkflowFn
  ): Promise<void> => {
    store.getDagResumeSnapshot.mockImplementation(async id =>
      foldDagResumeSnapshot(persistedEvents(store), id)
    );
    const snapshot = await store.getDagResumeSnapshot(RUN);
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        cwd: testDir,
        workflowRun: makeWorkflowRun(RUN),
        priorUsage: snapshot,
        priorCompletedNodes: snapshot.completedNodeOutputs,
        workflow: { name: 'parent', nodes },
        runChildWorkflow,
      })
    );
  };

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dag-compose-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });

    mockSendQueryDag.mockClear();
    mockGetAgentProviderDag.mockClear();
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  it.each([
    { priorCost: 0.02, partial: true, exit: 'completed' },
    { priorCost: 0.02, partial: false, exit: 'completed' },
    { priorCost: 0, partial: false, exit: 'completed' },
    { priorCost: 0.02, partial: true, exit: 'failed' },
    { priorCost: 0.02, partial: true, exit: 'interrupted' },
    { priorCost: 0.02, partial: true, exit: 'unreadable' },
  ] as const)(
    'carries prior loop cost proof through an instance: %j',
    async ({ priorCost, partial, exit }) => {
      await writeBlock(`name: compose-blk
description: prior loop and new work
nodes:
  - id: prior
    loop:
      prompt: Already completed.
      until_bash: "true"
      max_iterations: 1
  - id: work
    prompt: New work.
    depends_on: [prior]
${exit === 'interrupted' || exit === 'unreadable' ? '  - id: more\n    script: next\n    runtime: bun\n    depends_on: [work]' : ''}
`);
      await mkdir(join(testDir, '.archon', 'scripts'), { recursive: true });
      await writeFile(join(testDir, '.archon', 'scripts', 'next.ts'), 'console.log("Done")');
      const runId = 'prior-loop-proof';
      const [instance] = buildInstanceSnapshots(['a']);
      const store = createMockStore();
      await store.persistWorkflowEvent(
        serializeNodeStateRecord(
          finishNodeExecution(
            startNodeExecution({
              runId,
              path: composeInnerStep(instance.identity, 'prior'),
              node: {
                id: 'prior',
                kind: 'loop',
                loop: {
                  prompt: 'Prior',
                  until_bash: 'true',
                  max_iterations: 1,
                  fresh_context: false,
                },
              },
              invocation: newNodeInvocation(),
              provider: 'claude',
            }),
            { status: 'completed' },
            { costUsd: priorCost, costPartial: partial, output: { text: 'DONE' } }
          )
        )
      );
      store.getDagResumeSnapshot.mockImplementation(async id =>
        foldDagResumeSnapshot(persistedEvents(store), id)
      );
      const snapshot = await store.getDagResumeSnapshot(runId);
      const newCost = priorCost === 0 ? 0 : 0.03;
      mockSendQueryDag.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'Done' };
        yield {
          type: 'result',
          cost: newCost,
          ...(exit === 'failed'
            ? {
                isError: true,
                errors: ['Fatal'],
                failure: { class: 'auth' as const, evidence: 'Fatal' },
              }
            : {}),
        };
      });
      let stopped = false;
      store.getWorkflowRunStatus.mockImplementation(async () =>
        stopped ? 'cancelled' : 'running'
      );
      const realRunLayers = runLayersModule.runLayers;
      let aggregatePartial: boolean | undefined;
      const layers = spyOn(runLayersModule, 'runLayers').mockImplementation(async ctx => {
        const finished = await realRunLayers(ctx);
        if (ctx.stepNamePrefix === '') aggregatePartial = ctx.totalCostPartial;
        return finished;
      });
      const source = spyOn(nodeSource, 'assertNodeSourceReadable').mockImplementation(
        async (_roots, path) => {
          if (exit === 'unreadable' && path.endsWith('__more')) {
            throw new nodeSource.RunSourceUnreadableError(path, new Error('Source unavailable'));
          }
          return undefined;
        }
      );
      const query = mockSendQueryDag.getMockImplementation();
      if (!query) throw new Error('missing provider fixture');
      mockSendQueryDag.mockImplementation(async function* (...args) {
        yield* query(...args);
        if (exit === 'interrupted') stopped = true;
      });
      try {
        await executeDagWorkflow(
          dagOptions({
            deps: createMockDeps(store),
            cwd: testDir,
            workflowRun: makeWorkflowRun(runId),
            priorUsage: snapshot,
            priorCompletedNodes: snapshot.completedNodeOutputs,
            workflow: {
              name: 'parent',
              nodes: [
                {
                  id: 'fan',
                  kind: 'compose_fan_out',
                  include: 'compose-blk',
                  fan_out: { items: '["a"]', as: 'item', max_parallel: 1, join: 'all_success' },
                },
              ],
            },
          })
        );
      } finally {
        layers.mockRestore();
        source.mockRestore();
      }
      expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
      const events = persistedEvents(store);
      const terminal = events.find(
        e =>
          e.event_type === (exit === 'failed' ? 'node_failed' : 'node_completed') &&
          e.data?.type === 'compose_fan_out_instance'
      );
      if (exit === 'interrupted') {
        expect(terminal).toBeUndefined();
        expect(aggregatePartial).toBe(true);
        expect(events.filter(e => e.step_name === 'fan').map(e => e.event_type)).toEqual([
          'node_started',
        ]);
        expect((await store.getDagResumeSnapshot(runId)).costUsd).toBeCloseTo(priorCost + newCost);
        return;
      }
      if (exit === 'unreadable') {
        expect(terminal).toBeUndefined();
        expect(store.releaseRunForUnreadableSource).toHaveBeenCalledTimes(1);
        expect((await store.getDagResumeSnapshot(runId)).costUsd).toBeCloseTo(priorCost + newCost);
        return;
      }
      expect(terminal?.data?.spend).toMatchObject({
        costUsd: {
          source: 'provider',
          value: priorCost + newCost,
          ...(partial ? { partial: true } : {}),
        },
      });
      const wrapper = events.find(
        e =>
          e.event_type === (exit === 'failed' ? 'node_failed' : 'node_completed') &&
          e.step_name === 'fan'
      );
      const record = wrapper && readNodeRecordEvent({ ...wrapper, data: wrapper.data });
      expect(record?.metadata?.spend.costUsd).toEqual({
        source: 'provider',
        value: newCost,
        ...(partial ? { partial: true } : {}),
      });
      expect((await store.getDagResumeSnapshot(runId)).costUsd).toBeCloseTo(priorCost + newCost);
    }
  );

  for (const exit of ['completed', 'unreadable'] as const) {
    it.each([
      { costs: [undefined, 0.03], partial: true },
      { costs: [0.03, undefined], partial: true },
      { costs: [0.02, 0.03], partial: false },
      { costs: [0, 0], partial: false },
    ])(`retains superseded loop contributions on ${exit}: %j`, async ({ costs, partial }) => {
      await writeBlock(`name: compose-blk
description: repeated loop recovery
nodes:
  - id: prior
    loop:
      prompt: Prior work.
      until_bash: "true"
      max_iterations: 1
  - id: work
    prompt: New work.
    depends_on: [prior]
  - id: more
    script: next
    runtime: bun
    depends_on: [work]
`);
      await mkdir(join(testDir, '.archon', 'scripts'), { recursive: true });
      await writeFile(join(testDir, '.archon', 'scripts', 'next.ts'), 'console.log("Done")');
      const runId = 'superseded-loop-proof';
      const [instance] = buildInstanceSnapshots(['a']);
      const store = createMockStore();
      for (const costUsd of costs) {
        await store.persistWorkflowEvent(
          serializeNodeStateRecord(
            finishNodeExecution(
              startNodeExecution({
                runId,
                path: composeInnerStep(instance.identity, 'prior'),
                node: {
                  id: 'prior',
                  kind: 'loop',
                  loop: {
                    prompt: 'Prior',
                    until_bash: 'true',
                    max_iterations: 1,
                    fresh_context: false,
                  },
                },
                invocation: newNodeInvocation(),
                provider: 'claude',
              }),
              { status: 'completed' },
              { costUsd, output: { text: 'DONE' } }
            )
          )
        );
      }
      store.getDagResumeSnapshot.mockImplementation(async id =>
        foldDagResumeSnapshot(persistedEvents(store), id)
      );
      const snapshot = await store.getDagResumeSnapshot(runId);
      mockSendQueryDag.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'DONE' };
        yield { type: 'result', cost: 0.01 };
      });
      const realSource = nodeSource.assertNodeSourceReadable;
      const source = spyOn(nodeSource, 'assertNodeSourceReadable').mockImplementation(
        async (roots, path, ...args) => {
          if (exit === 'unreadable' && path.endsWith('__more')) {
            throw new nodeSource.RunSourceUnreadableError(path, new Error('Source unavailable'));
          }
          return realSource(roots, path, ...args);
        }
      );
      try {
        await executeDagWorkflow(
          dagOptions({
            deps: createMockDeps(store),
            cwd: testDir,
            workflowRun: makeWorkflowRun(runId),
            priorUsage: snapshot,
            priorCompletedNodes: snapshot.completedNodeOutputs,
            workflow: {
              name: 'parent',
              nodes: [
                {
                  id: 'fan',
                  kind: 'compose_fan_out',
                  include: 'compose-blk',
                  fan_out: { items: '["a","b"]', as: 'item', max_parallel: 1, join: 'all_success' },
                },
              ],
            },
          })
        );
      } finally {
        source.mockRestore();
      }
      const priorCost = costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0);
      const events = persistedEvents(store);
      const terminal = events.find(
        e =>
          e.data?.type === 'compose_fan_out_instance' &&
          (e.event_type === 'node_completed' || e.event_type === 'node_failed')
      );
      if (exit === 'unreadable') {
        // Both instances stay open, and what each spent stays counted.
        expect(terminal).toBeUndefined();
        expect(store.releaseRunForUnreadableSource).toHaveBeenCalledTimes(1);
        expect((await store.getDagResumeSnapshot(runId)).costUsd).toBeCloseTo(priorCost + 0.03);
        return;
      }
      expect(terminal?.data?.spend).toMatchObject({
        costUsd: { source: 'provider', value: priorCost + 0.01 },
      });
      const spend =
        terminal &&
        readNodeRecordEvent({ ...terminal, data: terminal.data })?.metadata?.spend.costUsd;
      expect(spend?.source === 'provider' && spend.partial === true).toBe(partial);
      const wrapper = events.find(e => e.step_name === 'fan' && e.event_type === 'node_completed');
      const wrapperSpend =
        wrapper && readNodeRecordEvent({ ...wrapper, data: wrapper.data })?.metadata?.spend.costUsd;
      expect(wrapperSpend).toEqual({
        source: 'provider',
        value: 0.03,
        ...(partial ? { partial: true } : {}),
      });
      const instances = events.filter(
        e => e.data?.type === 'compose_fan_out_instance' && e.event_type === 'node_completed'
      );
      expect(instances).toHaveLength(2);
      expect(instances[1]?.data?.spend).toMatchObject({
        costUsd: { source: 'provider', value: 0.02 },
      });
      const second = instances[1];
      const secondSpend =
        second && readNodeRecordEvent({ ...second, data: second.data })?.metadata?.spend.costUsd;
      expect(secondSpend?.source === 'provider' && secondSpend.partial === true).toBe(false);
      expect((await store.getDagResumeSnapshot(runId)).costUsd).toBeCloseTo(priorCost + 0.03);
    });
  }

  it('refuses unattributed historical usage inside an instance', async () => {
    await writeBlock(`name: compose-blk
description: child block
mutates_checkout: false
nodes:
  - id: child
    workflow: child-workflow
`);
    await writeBlock(
      'name: child-workflow\ndescription: child\nmutates_checkout: false\nnodes:\n  - id: work\n    bash: echo done',
      'child-workflow'
    );
    const [instance] = buildInstanceSnapshots(['a']);
    const path = composeInnerStep(instance.identity, 'child');
    const store = createMockStore();
    await store.persistWorkflowEvent({
      workflow_run_id: 'parent',
      step_name: path,
      event_type: 'node_failed',
      data: {
        type: 'workflow',
        error: 'old failure',
        cost_usd: 0.02,
        tokens: { input: 14, output: 6 },
      },
    });
    store.getDagResumeSnapshot.mockImplementation(async runId =>
      foldDagResumeSnapshot(persistedEvents(store), runId)
    );
    const runChildWorkflow = mock<RunChildWorkflowFn>(async () => ({
      childRunId: 'child',
      status: 'completed',
      costUsd: 0.03,
      tokens: { input: 21, output: 9 },
    }));
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        cwd: testDir,
        workflowRun: makeWorkflowRun('parent'),
        priorUsage: await store.getDagResumeSnapshot('parent'),
        runChildWorkflow,
        workflow: {
          name: 'parent',
          nodes: [
            {
              id: 'fan',
              kind: 'compose_fan_out',
              include: 'compose-blk',
              fan_out: { items: '["a"]', as: 'item', max_parallel: 1, join: 'all_success' },
            },
          ],
        },
      })
    );
    expect(runChildWorkflow).not.toHaveBeenCalled();
    expect(eventsOf(store)).toContainEqual({
      event_type: 'node_failed',
      step_name: path,
      data: expect.objectContaining({
        failure_kind: 'config',
        error: expect.stringContaining('historical child usage'),
      }),
    });
    const final = await store.getDagResumeSnapshot('parent');
    expect(final.costUsd).toBeCloseTo(0.02);
    expect(final.tokens).toEqual({ input: 14, output: 6 });
    expect(runUsageWrites(store).at(-1)).toMatchObject({
      total_cost_usd: 0.02,
      total_tokens_in: 14,
      total_tokens_out: 6,
    });
  });

  // all_done tolerates a failed instance; one that cannot read its prior usage must still block.
  it('blocks the join and retains paid usage when an instance cannot read its prior usage', async () => {
    await writeBlock(
      'name: compose-blk\ndescription: composed child\nmutates_checkout: false\nnodes:\n  - id: child\n    workflow: child-workflow'
    );
    await writeBlock(
      'name: child-workflow\ndescription: child\nnodes:\n  - id: work\n    bash: echo child',
      'child-workflow'
    );
    const store = createMockStore();
    const [, unreadable] = buildInstanceSnapshots(['paid', 'unreadable']);
    await store.persistWorkflowEvent({
      workflow_run_id: 'parent',
      step_name: composeInnerStep(unreadable.identity, 'child'),
      event_type: 'node_failed',
      data: {
        type: 'workflow',
        error: 'interrupted',
        child_run_id: 'unreadable-child',
        cost_usd: 0.01,
        tokens: { input: 7, output: 3 },
      },
    });
    store.getDagResumeSnapshot.mockImplementation(async runId =>
      foldDagResumeSnapshot(persistedEvents(store), runId)
    );
    const cause = new Error('instance usage unavailable');
    let priorUsageReads = 0;
    const listHistories = store.listUsageHistories.getMockImplementation();
    if (!listHistories) throw new Error('missing usage history reader');
    store.listUsageHistories.mockImplementation(async (runIds, types) => {
      const priorUsageRead =
        Bun.deepEquals(runIds, ['parent']) && Bun.deepEquals(types, DAG_RESUME_EVENT_TYPES);
      if (priorUsageRead && ++priorUsageReads === 2) throw cause;
      return listHistories(runIds, types);
    });
    const runChildWorkflow = mock<RunChildWorkflowFn>(async () => ({
      childRunId: 'paid-child',
      status: 'completed',
      output: 'paid',
      costUsd: 0.03,
      tokens: { input: 21, output: 9 },
    }));
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        cwd: testDir,
        workflowRun: makeWorkflowRun('parent'),
        priorUsage: await store.getDagResumeSnapshot('parent'),
        runChildWorkflow,
        workflow: {
          name: 'parent',
          nodes: [
            {
              id: 'fan',
              kind: 'compose_fan_out',
              include: 'compose-blk',
              fan_out: {
                items: '["paid","unreadable"]',
                as: 'item',
                max_parallel: 1,
                join: 'all_done',
              },
            },
          ],
        },
      })
    );
    expect(priorUsageReads).toBe(2);
    expect(runChildWorkflow).toHaveBeenCalledTimes(1);
    expect(runUsageWrites(store).at(-1)).toMatchObject({
      total_cost_usd: expect.closeTo(0.04, 8),
      total_tokens_in: 28,
      total_tokens_out: 12,
    });
    const events = eventsOf(store);
    expect(
      events.some(event => event.step_name === `${composeScope()}__${unreadable.identity}`)
    ).toBe(false);
    expect(
      events.filter(event => event.step_name === 'fan').map(event => event.event_type)
    ).toEqual(['node_started', 'node_failed']);
    expect(
      events.find(event => event.step_name === 'fan' && event.event_type === 'node_failed')?.data
        .error
    ).toContain(cause.message);
    const folded = await store.getDagResumeSnapshot('parent');
    expect(folded.costUsd).toBeCloseTo(0.04);
    expect(folded.tokens).toMatchObject({ input: 28, output: 12 });
  });

  it('keeps readable inner spend when the instance terminal after it does not read', async () => {
    await writeBlock(
      'name: compose-blk\ndescription: composed child\nmutates_checkout: false\nnodes:\n  - id: child\n    workflow: child-workflow'
    );
    await writeBlock(
      'name: child-workflow\ndescription: child\nnodes:\n  - id: work\n    bash: echo child',
      'child-workflow'
    );
    const store = createMockStore();
    const [instance] = buildInstanceSnapshots(['paid']);
    await store.persistWorkflowEvent({
      workflow_run_id: 'parent',
      step_name: composeInnerStep(instance.identity, 'child'),
      event_type: 'node_completed',
      data: { type: 'workflow', node_output: 'paid', child_run_id: 'paid-child', cost_usd: 0.25 },
    });
    // The instance terminal after it is not JSON, so it owns no usage of its own.
    await store.persistWorkflowEvent({
      workflow_run_id: 'parent',
      step_name: `${composeScope()}__${instance.identity}`,
      event_type: 'node_failed',
      data: '{' as unknown as Record<string, unknown>,
    });
    store.getDagResumeSnapshot.mockImplementation(async runId =>
      foldDagResumeSnapshot(persistedEvents(store), runId)
    );
    const runChildWorkflow = mock<RunChildWorkflowFn>(async () => {
      throw new Error('the completed child is reused');
    });
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        cwd: testDir,
        workflowRun: makeWorkflowRun('parent'),
        priorUsage: await store.getDagResumeSnapshot('parent'),
        runChildWorkflow,
        workflow: {
          name: 'parent',
          nodes: [
            {
              id: 'fan',
              kind: 'compose_fan_out',
              include: 'compose-blk',
              fan_out: { items: '["paid"]', as: 'item', max_parallel: 1, join: 'all_done' },
            },
          ],
        },
      })
    );
    expect(runChildWorkflow).not.toHaveBeenCalled();
    const terminal = eventsOf(store).find(
      event =>
        event.step_name === `${composeScope()}__${instance.identity}` &&
        event.event_type === 'node_completed'
    );
    expect(terminal?.data.cost_usd).toBeCloseTo(0.25);
  });

  async function assertRecoveredInstanceUsage(
    store: ReturnType<typeof createMockStore>,
    instance: FanOutInstanceSnapshot,
    priorScope: string,
    path: string
  ): Promise<void> {
    const paidSibling = priorScope === 'paid sibling' || priorScope === 'unknown sibling';
    const unknownTokens = priorScope === 'unknown sibling';
    const totalCost = paidSibling ? 0.07 : 0.03;
    const totalTokens = paidSibling ? { input: 49, output: 21 } : { input: 21, output: 9 };
    const completed = eventsOf(store).find(
      event => event.step_name === path && event.event_type === 'node_completed'
    );
    expect(completed?.data.cost_usd).toBeCloseTo(0.02);
    expect(completed?.data.tokens).toMatchObject({ input: 14, output: 6 });
    const terminal = eventsOf(store).find(
      event =>
        event.step_name === `${composeScope()}__${instance.identity}` &&
        event.event_type === 'node_completed'
    );
    const segmentCost = priorScope === 'closed segment' ? 0.02 : totalCost;
    const segmentTokens = priorScope === 'closed segment' ? { input: 14, output: 6 } : totalTokens;
    expect(terminal?.data.cost_usd).toBeCloseTo(segmentCost);
    if (unknownTokens) {
      expect(
        terminal &&
          readNodeRecordEvent({ ...terminal, workflow_run_id: 'parent' })?.metadata?.spend.tokens
      ).toEqual({
        source: 'unavailable',
        reason: 'incomplete',
      });
      expect(terminal?.data.tokens).toBeUndefined();
    } else {
      expect(terminal?.data.tokens).toMatchObject(segmentTokens);
    }
    expect(runUsageWrites(store).at(-1)).toMatchObject({
      total_cost_usd: expect.closeTo(totalCost, 8),
      ...(unknownTokens
        ? { total_tokens_unknown: true, total_tokens_in: null, total_tokens_out: null }
        : {
            total_tokens_in: totalTokens.input,
            total_tokens_out: totalTokens.output,
          }),
    });
    const folded = await store.getDagResumeSnapshot('parent');
    expect(folded.costUsd).toBeCloseTo(totalCost);
    if (unknownTokens) {
      expect(folded.tokensUnknown).toBe(true);
      expect(folded.tokens).toBeUndefined();
    } else {
      expect(folded.tokens).toMatchObject(totalTokens);
    }
  }

  it.each(
    [false, true].flatMap(fanOut =>
      ['open child', 'paid sibling', 'unknown sibling', 'closed segment'].flatMap(priorScope =>
        (priorScope === 'closed segment' ? [false, true] : [false]).map(interrupt => ({
          fanOut,
          priorScope,
          interrupt,
        }))
      )
    )
  )(
    'preserves prior spend inside a composed instance (%j)',
    async ({ fanOut, priorScope, interrupt }) => {
      const paidSibling = priorScope === 'paid sibling' || priorScope === 'unknown sibling';
      const unknownTokens = priorScope === 'unknown sibling';
      await writeBlock(
        `name: compose-blk
description: child block
mutates_checkout: false
nodes:
${paidSibling ? '  - id: paid\n    prompt: Already paid.\n' : ''}  - id: child
    workflow: child-workflow
${fanOut ? "    fan_out:\n      items: '[1]'\n      as: item\n      join: all_success\n" : ''}`
      );
      await writeBlock(
        'name: child-workflow\ndescription: child\nnodes:\n  - id: work\n    bash: echo child',
        'child-workflow'
      );
      const [instance] = buildInstanceSnapshots(['a']);
      const path = composeInnerStep(instance.identity, 'child');
      const store = createMockStore();
      await store.persistWorkflowEvent({
        workflow_run_id: 'parent',
        step_name: path,
        event_type: 'node_failed',
        data: {
          type: 'workflow',
          error: 'interrupted child',
          cost_usd: 0.01,
          tokens: { input: 7, output: 3 },
          child_usage: [{ childRunId: 'child', costUsd: 0.01, tokens: { input: 7, output: 3 } }],
        },
      });
      if (paidSibling) {
        await store.persistWorkflowEvent(
          serializeNodeStateRecord(
            finishNodeExecution(
              startNodeExecution({
                invocation: newNodeInvocation(),
                runId: 'parent',
                path: composeInnerStep(instance.identity, 'paid'),
                node: {
                  kind: 'agent',
                  id: 'paid',
                  source: { kind: 'inline', prompt: 'Already paid.' },
                },
              }),
              { status: 'completed' },
              {
                output: { text: 'paid' },
                costUsd: 0.04,
                ...(unknownTokens
                  ? { tokensUnknown: true }
                  : { tokens: { input: 28, output: 12 } }),
              }
            )
          )
        );
      }
      if (priorScope === 'closed segment') {
        await store.persistWorkflowEvent({
          workflow_run_id: 'parent',
          step_name: `${composeScope()}__${instance.identity}`,
          event_type: 'node_failed',
          data: {
            type: 'compose_fan_out_instance',
            aggregate: true,
            error: 'child interrupted',
            cost_usd: 0.01,
            tokens: { input: 7, output: 3 },
          },
        });
      }
      store.getDagResumeSnapshot.mockImplementation(async runId =>
        foldDagResumeSnapshot(persistedEvents(store), runId)
      );
      const runChildWorkflow = mock<RunChildWorkflowFn>(async () => ({
        childRunId: 'child',
        status: 'completed',
        output: 'done',
        costUsd: 0.03,
        tokens: { input: 21, output: 9 },
      }));
      const cause = new Error('Unsupported parent status after child settlement');
      if (interrupt)
        store.getWorkflowRunStatus.mockImplementation(async () => {
          if (
            eventsOf(store).some(
              row => row.step_name === path && row.event_type === 'node_completed'
            )
          ) {
            throw cause;
          }
          return 'running';
        });
      const drive = executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          cwd: testDir,
          workflowRun: makeWorkflowRun('parent'),
          priorUsage: await store.getDagResumeSnapshot('parent'),
          runChildWorkflow,
          workflow: {
            name: 'parent',
            nodes: [
              {
                id: 'fan',
                kind: 'compose_fan_out',
                include: 'compose-blk',
                fan_out: { items: '["a"]', as: 'item', max_parallel: 1, join: 'all_success' },
              },
            ],
          },
        })
      );
      if (interrupt) {
        await expect(drive).rejects.toMatchObject({ cause });
        expect(runUsageWrites(store).at(-1)).toMatchObject({
          total_cost_usd: expect.closeTo(0.03),
          total_tokens_in: 21,
          total_tokens_out: 9,
        });
        expect((await store.getDagResumeSnapshot('parent')).costUsd).toBeCloseTo(0.03);
        expect(
          eventsOf(store).filter(
            row =>
              row.step_name === `${composeScope()}__${instance.identity}` &&
              (row.event_type === 'node_completed' || row.event_type === 'node_failed')
          )
        ).toHaveLength(1);
      } else {
        await drive;
        await assertRecoveredInstanceUsage(store, instance, priorScope, path);
      }
    }
  );

  it('persists the instance snapshot before scheduling any body work', async () => {
    await writeBlock(
      'name: compose-blk\ndescription: test block\nmutates_checkout: false\nnodes:\n  - id: work\n    bash: "echo spent"'
    );
    const store = createMockStore();
    store.persistWorkflowEvent = mock(async event => {
      if (event.event_type === 'fan_out_instances') throw new Error('disk full');
      await store.createWorkflowEvent(event);
    });

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        conversationId: 'conv-compose',
        cwd: testDir,
        workflow: {
          name: 'compose-parent',
          nodes: [
            { id: 'list', kind: 'exec', runtime: 'sh', script: `echo '["a"]'` },
            {
              id: 'fan',
              kind: 'compose_fan_out',
              include: 'compose-blk',
              depends_on: ['list'],
              fan_out: { items: '$list.output', as: 'item', max_parallel: 1, join: 'all_done' },
            },
          ],
        },
        workflowRun: makeWorkflowRun('compose-snapshot-fail-id'),
      })
    );

    expect(eventsOf(store).some(event => /__work$/.test(event.step_name))).toBe(false);
    expect(
      eventsOf(store).some(
        event =>
          event.event_type === 'node_failed' &&
          String(event.data.error).includes('persist its item snapshot')
      )
    ).toBe(true);
  });

  it('uses the durable item snapshot and resumes completed inner nodes', async () => {
    await writeBlock(
      [
        'name: compose-blk',
        'description: test block',
        'mutates_checkout: false',
        'nodes:',
        '  - id: first',
        "    bash: 'echo fresh-first-$INPUTS.item'",
        '  - id: second',
        "    bash: 'echo $first.output-$INPUTS.item'",
        '    depends_on: [first]',
      ].join('\n')
    );
    const [snapshot] = buildInstanceSnapshots(['a']);
    const store = createMockStore();
    (store.getDagResumeSnapshot as Mock<IWorkflowStore['getDagResumeSnapshot']>).mockResolvedValue({
      completedNodeOutputs: new Map([
        [composeInnerStep(snapshot.identity, 'first'), { output: 'persisted-first' }],
      ]),
      fanOutSnapshots: new Map([[composeScope(), [snapshot]]]),
      failedNodes: new Map(),
      budget: { workUnits: 0, spendUsd: 0 },
      costUsd: 0,
    });

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        conversationId: 'conv-compose',
        cwd: testDir,
        workflow: {
          name: 'compose-parent',
          nodes: [
            { id: 'list', kind: 'exec', runtime: 'sh', script: `echo '["changed"]'` },
            {
              id: 'fan',
              kind: 'compose_fan_out',
              include: 'compose-blk',
              depends_on: ['list'],
              fan_out: { items: '$list.output', as: 'item', max_parallel: 1, join: 'all_done' },
            },
          ],
        },
        workflowRun: makeWorkflowRun('compose-partial-resume-id'),
      })
    );

    const events = eventsOf(store);
    expect(
      events.some(
        event =>
          event.event_type === 'node_completed' &&
          /__first$/.test(event.step_name) &&
          event.data.node_output === 'fresh-first-a'
      )
    ).toBe(false);
    const wrapper = events.find(
      event => event.event_type === 'node_completed' && event.step_name === 'fan'
    );
    expect(wrapper?.data.structured_output).toEqual(['persisted-first-a']);
  });

  it('uses the persisted resolved input map when upstream bindings change on resume', async () => {
    await writeBlock(
      [
        'name: compose-blk',
        'description: test block',
        'mutates_checkout: false',
        'inputs:',
        '  item: { required: true }',
        '  seed: { required: true }',
        'nodes:',
        '  - id: work',
        "    bash: 'echo $INPUTS.seed:$INPUTS.item'",
      ].join('\n')
    );
    const [snapshot] = buildInstanceSnapshots(['a'], { seed: 'persisted' }, 'item');
    const store = createMockStore();
    (store.getDagResumeSnapshot as Mock<IWorkflowStore['getDagResumeSnapshot']>).mockResolvedValue({
      completedNodeOutputs: new Map(),
      fanOutSnapshots: new Map([[composeScope(), [snapshot!]]]),
      failedNodes: new Map(),
      budget: { workUnits: 0, spendUsd: 0 },
      costUsd: 0,
    });

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        conversationId: 'conv-compose',
        cwd: testDir,
        workflow: {
          name: 'compose-parent',
          nodes: [
            { id: 'list', kind: 'exec', runtime: 'sh', script: `echo '["a"]'` },
            {
              id: 'changed-seed',
              kind: 'exec',
              runtime: 'sh',
              script: 'echo changed',
              always_run: true,
            },
            {
              id: 'fan',
              kind: 'compose_fan_out',
              include: 'compose-blk',
              depends_on: ['list', 'changed-seed'],
              with: { seed: '$changed-seed.output' },
              fan_out: { items: '$list.output', as: 'item', max_parallel: 1, join: 'all_done' },
            },
          ],
        },
        workflowRun: makeWorkflowRun('compose-frozen-inputs-id'),
      })
    );

    const wrapper = eventsOf(store).find(
      event => event.event_type === 'node_completed' && event.step_name === 'fan'
    );
    expect(wrapper?.data.structured_output).toEqual(['persisted:a']);
  });

  describe('an instance an interrupted pass left started', () => {
    /**
     * The rows of a first pass whose process died: `nodes` runs to its end, then every row
     * after the first one `lost` matches is dropped, with that row.
     */
    const crashedStore = async (
      nodes: DagNode[],
      lost: (event: ReturnType<typeof persistedEvents>[number]) => boolean
    ): Promise<ReturnType<typeof createMockStore>> => {
      const first = createMockStore();
      await resume(first, nodes);
      const rows = persistedEvents(first);
      const cutAt = rows.findIndex(lost);
      if (cutAt < 0) throw new Error('the first pass never reached the crash point');
      const store = createMockStore();
      for (const row of rows.slice(0, cutAt)) await store.persistWorkflowEvent(row);
      return store;
    };
    const ran = async (): Promise<string[]> =>
      (await readFile(join(testDir, 'ran'), 'utf8')).trim().split('\n');
    const fanOutput = (store: ReturnType<typeof createMockStore>): unknown =>
      eventsOf(store).find(e => e.step_name === 'fan' && e.event_type === 'node_completed')?.data
        .structured_output;
    const twoSteps = (extra = ''): Promise<void> =>
      writeBlock(
        [
          'name: compose-blk',
          'description: two steps',
          'mutates_checkout: false',
          'nodes:',
          '  - id: one',
          "    bash: 'echo one-$INPUTS.item >> ran; echo $INPUTS.item'",
          '  - id: two',
          '    depends_on: [one]',
          "    bash: 'echo two-$INPUTS.item >> ran; echo $one.output'",
          extra,
        ].join('\n')
      );
    const isTerminalOf =
      (step: string) => (event: { step_name?: string | null; event_type: string }) =>
        event.step_name === step && event.event_type === 'node_completed';

    // The older version also stored the fan-out's own failure when it refused the resume.
    it.each([false, true])(
      'runs again, reusing finished instances and inner nodes (refused by an older version: %p)',
      async refused => {
        await twoSteps();
        const [, b] = buildInstanceSnapshots(['a', 'b', 'c']);
        if (b === undefined) throw new Error('missing instance');
        const nodes = [fanNode(['a', 'b', 'c'])];
        const store = await crashedStore(nodes, isTerminalOf(composeInnerStep(b.identity, 'two')));
        if (refused)
          await store.persistWorkflowEvent({
            workflow_run_id: RUN,
            step_name: 'fan',
            event_type: 'node_failed',
            data: {
              error: `composed fan-out node 'fan' has instance '${b.identity}' with a durable start but no terminal event.`,
              failure_kind: 'unknown',
            },
          });
        await writeFile(join(testDir, 'ran'), '');

        await resume(store, nodes);

        expect(await ran()).toEqual(['two-b', 'one-c', 'two-c']);
        expect(fanOutput(store)).toEqual(['a', 'b', 'c']);
        expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
      }
    );

    it('counts what the interrupted pass spent once', async () => {
      await writeBlock(
        'name: compose-blk\ndescription: paid work\nmutates_checkout: false\nnodes:\n  - id: work\n    prompt: Work.\n  - id: more\n    prompt: More.\n    depends_on: [work]'
      );
      mockSendQueryDag.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'Done' };
        yield { type: 'result', cost: 0.01 };
      });
      const [, b] = buildInstanceSnapshots(['a', 'b']);
      if (b === undefined) throw new Error('missing instance');
      const nodes = [fanNode(['a', 'b'])];
      const more = composeInnerStep(b.identity, 'more');
      const store = await crashedStore(nodes, e => e.step_name === more);
      mockSendQueryDag.mockClear();

      await resume(store, nodes);

      expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
      expect((await store.getDagResumeSnapshot(RUN)).costUsd).toBeCloseTo(0.04);
      expect(runUsageWrites(store).at(-1)?.total_cost_usd).toBeCloseTo(0.04);
    });

    it('runs again inside a nested fan-out', async () => {
      await twoSteps();
      await writeBlock(
        [
          'name: outer-blk',
          'description: fans out again',
          'mutates_checkout: false',
          'nodes:',
          '  - id: inner',
          '    include: compose-blk',
          '    fan_out:',
          '      items: \'["x","y"]\'',
          '      as: item',
          '      max_parallel: 1',
        ].join('\n'),
        'outer-blk'
      );
      const nodes = [fanNode(['a'], {}, 'outer-blk')];
      let secondSteps = 0;
      const store = await crashedStore(
        nodes,
        e =>
          e.event_type === 'node_completed' &&
          e.step_name?.endsWith('__two') === true &&
          ++secondSteps === 2
      );
      await writeFile(join(testDir, 'ran'), '');

      await resume(store, nodes);

      expect(await ran()).toEqual(['two-y']);
      expect(fanOutput(store)).toEqual([['x', 'y']]);
    });

    it('runs again inside a loop_group', async () => {
      await twoSteps();
      const nodes: DagNode[] = [
        {
          id: 'grp',
          kind: 'loop_group',
          loop_group: {
            until_bash: 'exit 0',
            max_iterations: 1,
            fresh_context: true,
            nodes: [fanNode(['a', 'b'])],
          },
        },
      ];
      let secondSteps = 0;
      const store = await crashedStore(
        nodes,
        e =>
          e.event_type === 'node_completed' &&
          e.step_name?.endsWith('__two') === true &&
          ++secondSteps === 2
      );
      await writeFile(join(testDir, 'ran'), '');

      await resume(store, nodes);

      expect(await ran()).toEqual(['two-b']);
      expect(
        eventsOf(store).some(e => e.step_name === 'grp' && e.event_type === 'node_completed')
      ).toBe(true);
    });

    /** Item `b` runs its last step; every other item skips it. */
    const maySkipLast = (): Promise<void> =>
      writeBlock(
        `name: compose-blk
description: block whose last step may skip
mutates_checkout: false
nodes:
  - id: classify
    bash: 'echo classify-$INPUTS.item >> ran; test $INPUTS.item = b && echo yes || echo no'
  - id: read
    depends_on: [classify]
    bash: 'echo read-$INPUTS.item >> ran'
  - id: gated
    depends_on: [read, classify]
    when: "$classify.output == 'yes'"
    bash: 'echo gated-$INPUTS.item >> ran; echo gated'
`
      );
    const fanThenAfter = (rule: FanNode['fan_out']['join']): DagNode[] => [
      fanNode(['a', 'b', 'c'], { join: rule }),
      {
        id: 'after',
        kind: 'exec',
        runtime: 'sh',
        script: 'echo after >> ran',
        depends_on: ['fan'],
      },
    ];
    const instanceTerminals = (store: ReturnType<typeof createMockStore>) =>
      eventsOf(store).filter(
        e => e.data.type === 'compose_fan_out_instance' && e.event_type !== 'node_started'
      );

    it.each(['all_success', 'all_done'] as const)(
      'finishes an item whose last step was skipped, and does not run it again (%s)',
      async rule => {
        await maySkipLast();
        const nodes = fanThenAfter(rule);
        const store = await crashedStore(nodes, isTerminalOf('fan'));
        expect(await ran()).toEqual([
          ...['classify-a', 'read-a', 'classify-b', 'read-b', 'gated-b', 'classify-c', 'read-c'],
          'after',
        ]);
        await writeFile(join(testDir, 'ran'), '');

        await resume(store, nodes);

        expect(await ran()).toEqual(['after']);
        expect(fanOutput(store)).toEqual(['', 'gated', '']);
        expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
      }
    );

    it('completes a run an older version failed over a skipped last step', async () => {
      await maySkipLast();
      const nodes = fanThenAfter('all_success');
      const first = createMockStore();
      await resume(first, nodes);
      const store = createMockStore();
      for (const row of persistedEvents(first)) {
        const skippedItem =
          row.data?.type === 'compose_fan_out_instance' &&
          row.event_type === 'node_completed' &&
          row.data.node_output === '';
        const settledLater =
          row.step_name === 'after' ||
          (row.step_name === 'fan' &&
            (row.event_type === 'node_completed' || row.event_type === 'node_failed'));
        if (!skippedItem && !settledLater) await store.persistWorkflowEvent(row);
      }
      expect(instanceTerminals(store)).toHaveLength(1);
      await store.persistWorkflowEvent({
        workflow_run_id: RUN,
        step_name: 'fan',
        event_type: 'node_failed',
        data: {
          error:
            'composed instance a stopped without a terminal state; resuming the run runs the instance again',
          failure_kind: 'unknown',
        },
      });
      await writeFile(join(testDir, 'ran'), '');

      await resume(store, nodes);

      expect(await ran()).toEqual(['after']);
      expect(fanOutput(store)).toEqual(['', 'gated', '']);
      expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
    });

    /** Resumes `store` while the run reads cancelled once `step` has settled in this pass. */
    const resumeCancelledAfter = async (
      store: ReturnType<typeof createMockStore>,
      nodes: DagNode[],
      step: string
    ): Promise<void> => {
      const before = eventsOf(store).length;
      store.getWorkflowRunStatus.mockImplementation(async () =>
        eventsOf(store)
          .slice(before)
          .some(e => e.step_name.endsWith(`__${step}`) && e.event_type !== 'node_started')
          ? 'cancelled'
          : 'running'
      );
      await resume(store, nodes);
      store.getWorkflowRunStatus.mockImplementation(async () => 'running');
    };

    it.each([
      ['skipped', 'no', ''],
      ['completed', 'yes', 'early'],
    ])(
      'keeps a cancelled item open when its result step was %s before the last layer',
      async (_state, gate, result) => {
        await writeBlock(
          `name: compose-blk
description: the result comes before the last step
mutates_checkout: false
returns: result
nodes:
  - id: gate
    bash: echo ${gate}
  - id: result
    depends_on: [gate]
    when: "$gate.output == 'yes'"
    bash: echo early
  - id: later
    depends_on: [result]
    trigger_rule: all_done
    bash: 'echo later >> ran'
`
        );
        await writeFile(join(testDir, 'ran'), '');
        const nodes = [fanNode(['a'])];
        const store = createMockStore();

        await resumeCancelledAfter(store, nodes, 'result');

        expect(await readFile(join(testDir, 'ran'), 'utf8')).toBe('');
        expect(instanceTerminals(store)).toEqual([]);

        await resume(store, nodes);

        expect(await ran()).toEqual(['later']);
        expect(fanOutput(store)).toEqual([result]);
      }
    );

    it('does not store a prior result when a resume is cancelled before reaching its step', async () => {
      await writeBlock(
        `name: compose-blk
description: the result is outdated by a step that always runs
mutates_checkout: false
nodes:
  - id: src
    always_run: true
    bash: 'echo src >> ran; grep -c src ran'
  - id: later
    depends_on: [src]
    bash: echo $src.output
`
      );
      const nodes = [fanNode(['a'])];
      const store = await crashedStore(
        nodes,
        e => e.data?.type === 'compose_fan_out_instance' && e.event_type === 'node_completed'
      );

      await resumeCancelledAfter(store, nodes, 'src');

      expect(instanceTerminals(store)).toEqual([]);

      await resume(store, nodes);

      expect(fanOutput(store)).toEqual(['3']);
    });
  });

  describe('an instance whose step failed once', () => {
    const inLoopGroup = (node: DagNode): DagNode => ({
      id: 'grp',
      kind: 'loop_group',
      loop_group: {
        until_bash: 'exit 0',
        max_iterations: 1,
        fresh_context: true,
        nodes: [node],
      },
    });
    /** The rows of the inner step `id`, in the order they were written. */
    const rowsOf = (store: ReturnType<typeof createMockStore>, id: string) =>
      eventsOf(store).filter(e => e.step_name.endsWith(`__${id}`));
    /** The output `id` completed with last; undefined when its last row is not a completion. */
    const lastOutput = (store: ReturnType<typeof createMockStore>, id: string): unknown => {
      const last = rowsOf(store, id).at(-1);
      return last?.event_type === 'node_completed' ? last.data.node_output : undefined;
    };

    it.each([
      ['at the top level', (node: DagNode) => node],
      ['inside a loop_group', inLoopGroup],
    ])('reads the same declared fields as an uninterrupted run, %s', async (_where, place) => {
      await writeBlock(
        `
name: compose-blk
description: a declared output with a null and an absent field
mutates_checkout: false
nodes:
  - id: classify
    bash: 'echo classify >> ran; echo "{\\"note\\":null,\\"d\\":{}}"'
    output_format:
      type: object
      properties:
        note: { type: [string, "null"] }
        d: { type: object, properties: { x: { type: string } } }
      required: [note, d]
  - id: read
    depends_on: [classify]
    bash: 'echo "note=[$classify.output.note]"; test -f ok'
  - id: gated
    depends_on: [read]
    when: "$classify.output.note == ''"
    bash: echo gated-ran
  - id: nested
    depends_on: [read]
    bash: 'echo "x=[$classify.output.d.x]"'
`
      );
      const nodes = [place(fanNode(['a']))];
      const outputs = (store: ReturnType<typeof createMockStore>): unknown[] =>
        ['read', 'gated', 'nested'].map(id => lastOutput(store, id));

      const resumed = createMockStore();
      await resume(resumed, nodes);
      expect(rowsOf(resumed, 'read').at(-1)?.event_type).toBe('node_failed');
      await writeFile(join(testDir, 'ok'), '');
      await resume(resumed, nodes);

      expect(await readFile(join(testDir, 'ran'), 'utf8')).toBe('classify\n');

      const uninterrupted = createMockStore();
      await resume(uninterrupted, nodes);

      // Bash references are shell-quoted, so an empty value reads as ''.
      expect(outputs(uninterrupted)).toEqual(["note=['']", 'gated-ran', "x=['']"]);
      expect(outputs(resumed)).toEqual(outputs(uninterrupted));
      // A second resume reads the declared fields from this row.
      expect(
        rowsOf(resumed, 'classify').find(e => e.event_type === 'node_skipped_prior_success')?.data
          .declared_output_paths
      ).toEqual([['note'], ['d'], ['d', 'x']]);
    });

    it.each([
      ['reads the stored fields of a workflow: step', false, "note=['']"],
      ['resumes from an older workflow: row without declared fields', true, "note=['null']"],
    ])('%s', async (_name, olderRow, expected) => {
      await writeBlock(
        `
name: compose-blk
description: reads a child workflow's result
mutates_checkout: false
nodes:
  - id: child
    workflow: child-workflow
  - id: read
    depends_on: [child]
    bash: 'echo "note=[$child.output.note]"; test -f ok'
`
      );
      await writeBlock(
        'name: child-workflow\ndescription: child\nnodes:\n  - id: work\n    bash: echo unused',
        'child-workflow'
      );
      const runChildWorkflow = mock<RunChildWorkflowFn>(async () => ({
        childRunId: 'child-1',
        status: 'completed',
        output: '{"note":null}',
        structuredOutput: { note: null },
        declaredOutputPaths: [['note']],
      }));
      const nodes = [fanNode(['a'])];
      const first = createMockStore();
      await resume(first, nodes, runChildWorkflow);
      expect(rowsOf(first, 'read').at(-1)?.event_type).toBe('node_failed');

      const store = createMockStore();
      for (const row of persistedEvents(first)) {
        const {
          declared_output_paths: _paths,
          declared_fields: _fields,
          ...older
        } = row.data ?? {};
        await store.persistWorkflowEvent(olderRow ? { ...row, data: older } : row);
      }
      await writeFile(join(testDir, 'ok'), '');
      await resume(store, nodes, runChildWorkflow);

      expect(lastOutput(store, 'read')).toBe(expected);
      expect(runChildWorkflow).toHaveBeenCalledTimes(1);
    });
  });

  it('does not reuse a composed child workflow from an earlier loop_group iteration', async () => {
    await writeBlock(
      [
        'name: compose-blk',
        'description: deterministic child block',
        'mutates_checkout: false',
        'nodes:',
        '  - id: child',
        '    workflow: child-workflow',
        '    with:',
        "      item: '$INPUTS.item'",
      ].join('\n')
    );
    await writeBlock(
      'name: child-workflow\ndescription: child\ninputs:\n  item: { required: true }\nnodes:\n  - id: work\n    bash: "echo child-$INPUTS.item"',
      'child-workflow'
    );

    const childRuns: WorkflowRun[] = [];
    const runChildWorkflow = mock<RunChildWorkflowFn>(async args => {
      childRuns.push(
        makeWorkflowRun(`child-${String(childRuns.length + 1)}`, {
          workflow_name: args.childWorkflowName,
          status: 'completed',
          parent_run_id: args.parentRun.id,
          metadata: { parent_node_id: args.nodeId, summary: 'child-a' },
        })
      );
      return {
        childRunId: childRuns.at(-1)!.id,
        status: 'completed',
        output: 'child-a',
      };
    });
    const store = createMockStore();
    (store.findChildRuns as Mock<IWorkflowStore['findChildRuns']>).mockImplementation(
      async _parentRunId => childRuns
    );

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        conversationId: 'conv-compose-child-loop',
        cwd: testDir,
        workflow: {
          name: 'compose-parent-child-loop',
          nodes: [
            {
              id: 'grp',
              kind: 'loop_group',
              loop_group: {
                until_bash:
                  'n=$(cat .compose-child-loop 2>/dev/null || echo 0); ' +
                  'n=$((n + 1)); echo "$n" > .compose-child-loop; test "$n" -eq 2',
                max_iterations: 2,
                fresh_context: true,
                nodes: [
                  { id: 'list', kind: 'exec', runtime: 'sh', script: `echo '["a"]'` },
                  {
                    id: 'fan',
                    kind: 'compose_fan_out',
                    include: 'compose-blk',
                    depends_on: ['list'],
                    fan_out: {
                      items: '$list.output',
                      as: 'item',
                      max_parallel: 1,
                      join: 'all_done',
                    },
                  },
                ],
              },
              depends_on: [],
            },
          ],
        },
        workflowRun: makeWorkflowRun('compose-child-loop-id'),
        execContext: { kind: 'host' },
        runChildWorkflow,
      })
    );

    expect(runChildWorkflow).toHaveBeenCalledTimes(2);
    const ownedNodeIds = runChildWorkflow.mock.calls.map(([args]) => args.nodeId);
    expect(new Set(ownedNodeIds).size).toBe(2);
  });

  it('does not start a later instance when its atomic running-state claim loses', async () => {
    await writeBlock(
      [
        'name: compose-blk',
        'description: test block',
        'mutates_checkout: false',
        'nodes:',
        '  - id: work',
        "    bash: 'echo $INPUTS.item >> .compose-claimed-items; echo $INPUTS.item'",
      ].join('\n')
    );
    const store = createMockStore();
    let claimCount = 0;
    (
      store.persistWorkflowEventIfRunning as Mock<IWorkflowStore['persistWorkflowEventIfRunning']>
    ).mockImplementation(async data => {
      claimCount += 1;
      if (claimCount === 2) return { persisted: false };
      await store.persistWorkflowEvent(data);
      return { persisted: true };
    });

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        conversationId: 'conv-compose-claim',
        cwd: testDir,
        workflow: {
          name: 'compose-parent-claim',
          nodes: [
            { id: 'list', kind: 'exec', runtime: 'sh', script: `echo '["a","b"]'` },
            {
              id: 'fan',
              kind: 'compose_fan_out',
              include: 'compose-blk',
              depends_on: ['list'],
              fan_out: { items: '$list.output', as: 'item', max_parallel: 1, join: 'all_done' },
            },
          ],
        },
        workflowRun: makeWorkflowRun('compose-claim-id'),
      })
    );

    expect(claimCount).toBe(2);
    expect(await readFile(join(testDir, '.compose-claimed-items'), 'utf8')).toBe('a\n');
    const wrapper = eventsOf(store).find(
      event => event.event_type === 'node_completed' && event.step_name === 'fan'
    );
    expect(wrapper?.data.structured_output).toEqual([
      'a',
      {
        archon_failed: true,
        error: 'parent run is no longer running; instance was not started',
        status: 'cancelled',
      },
    ]);
  });

  it('carries a claimed pause policy into a nested composed fan-out', async () => {
    await writeBlock(
      [
        'name: compose-blk',
        'description: nested fan block',
        'mutates_checkout: false',
        'nodes:',
        '  - id: inner-list',
        '    bash: \'echo [\\"x\\"]\'',
        '  - id: inner-fan',
        '    kind: compose_fan_out',
        '    include: leaf-blk',
        '    depends_on: [inner-list]',
        '    fan_out:',
        "      items: '$inner-list.output'",
        '      as: item',
        '      max_parallel: 1',
      ].join('\n')
    );
    await writeBlock(
      [
        'name: leaf-blk',
        'description: nested leaf',
        'mutates_checkout: false',
        'nodes:',
        '  - id: leaf',
        "    bash: 'echo $INPUTS.item >> .compose-paused-nested; echo $INPUTS.item'",
      ].join('\n'),
      'leaf-blk'
    );
    const store = createMockStore();
    let parentPaused = false;
    let pauseOnInnerList = true;
    let claimCount = 0;
    (store.createWorkflowEvent as Mock<IWorkflowStore['persistWorkflowEvent']>).mockImplementation(
      async data => {
        if (
          pauseOnInnerList &&
          data.event_type === 'node_completed' &&
          data.step_name?.endsWith('__inner-list')
        ) {
          parentPaused = true;
        }
      }
    );
    (store.getWorkflowRunStatus as Mock<IWorkflowStore['getWorkflowRunStatus']>).mockImplementation(
      async () => (parentPaused ? 'paused' : 'running')
    );
    (
      store.persistWorkflowEventIfRunning as Mock<IWorkflowStore['persistWorkflowEventIfRunning']>
    ).mockImplementation(async (data, options) => {
      claimCount += 1;
      if (parentPaused && options?.allowPaused !== true) return { persisted: false };
      await store.persistWorkflowEvent(data);
      return { persisted: true };
    });

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        conversationId: 'conv-compose-paused-nested',
        cwd: testDir,
        workflow: {
          name: 'compose-parent-paused-nested',
          nodes: [
            { id: 'list', kind: 'exec', runtime: 'sh', script: `echo '["a","b"]'` },
            {
              id: 'fan',
              kind: 'compose_fan_out',
              include: 'compose-blk',
              depends_on: ['list'],
              fan_out: { items: '$list.output', as: 'item', max_parallel: 1, join: 'all_done' },
            },
          ],
        },
        workflowRun: makeWorkflowRun('compose-paused-nested-id'),
      })
    );

    expect(claimCount).toBe(3);
    expect(await readFile(join(testDir, '.compose-paused-nested'), 'utf8')).toBe('x\n');
    const firstPassEvents = eventsOf(store);
    expect(
      firstPassEvents.filter(
        event =>
          event.event_type === 'node_completed' && event.data.type === 'compose_fan_out_instance'
      )
    ).toHaveLength(2);
    const nestedWrapper = firstPassEvents.find(
      event => event.event_type === 'node_completed' && event.step_name.endsWith('__inner-fan')
    );
    expect(nestedWrapper?.data.structured_output).toEqual(['x']);
    const outerInstance = firstPassEvents.find(
      event =>
        event.event_type === 'node_completed' &&
        event.data.type === 'compose_fan_out_instance' &&
        !event.step_name.includes('__inner-fan__')
    );
    expect(outerInstance?.data.structured_output).toEqual(['x']);
    expect(
      firstPassEvents.some(
        event => event.event_type === 'node_completed' && event.step_name === 'fan'
      )
    ).toBe(false);

    const completedNodeOutputs = new Map<string, PersistedNodeOutput>();
    const fanOutSnapshots = new Map<string, FanOutInstanceSnapshot[]>();
    for (const event of firstPassEvents) {
      if (event.event_type === 'node_completed' && typeof event.data.node_output === 'string') {
        completedNodeOutputs.set(event.step_name, {
          output: event.data.node_output,
          ...(event.data.structured_output !== undefined
            ? { structuredOutput: event.data.structured_output }
            : {}),
        });
      }
      if (event.event_type === 'fan_out_instances' && Array.isArray(event.data.instances)) {
        fanOutSnapshots.set(event.step_name, event.data.instances as FanOutInstanceSnapshot[]);
      }
    }
    (store.getDagResumeSnapshot as Mock<IWorkflowStore['getDagResumeSnapshot']>).mockResolvedValue({
      completedNodeOutputs,
      failedNodes: new Map(),
      fanOutSnapshots,
      budget: { workUnits: 0, spendUsd: 0 },
      costUsd: 0,
    });
    parentPaused = false;
    pauseOnInnerList = false;
    claimCount = 0;
    (store.createWorkflowEvent as Mock<IWorkflowStore['persistWorkflowEvent']>).mockClear();

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        conversationId: 'conv-compose-paused-nested',
        cwd: testDir,
        workflow: {
          name: 'compose-parent-paused-nested',
          nodes: [
            { id: 'list', kind: 'exec', runtime: 'sh', script: `echo '["a","b"]'` },
            {
              id: 'fan',
              kind: 'compose_fan_out',
              include: 'compose-blk',
              depends_on: ['list'],
              fan_out: { items: '$list.output', as: 'item', max_parallel: 1, join: 'all_done' },
            },
          ],
        },
        workflowRun: makeWorkflowRun('compose-paused-nested-id'),
      })
    );

    expect(claimCount).toBe(2);
    expect(await readFile(join(testDir, '.compose-paused-nested'), 'utf8')).toBe('x\nx\n');
    const finalWrapper = eventsOf(store).find(
      event => event.event_type === 'node_completed' && event.step_name === 'fan'
    );
    expect(finalWrapper?.data.structured_output).toEqual([['x'], ['x']]);
  });

  it('carries a claimed pause policy into a deterministic loop_group body', async () => {
    await writeBlock(
      [
        'name: compose-blk',
        'description: loop group block',
        'mutates_checkout: false',
        'nodes:',
        '  - id: group',
        '    loop_group:',
        "      until_bash: 'exit 0'",
        '      max_iterations: 1',
        '      nodes:',
        '        - id: first',
        "          bash: 'echo $INPUTS.item >> .compose-paused-loop-first'",
        '        - id: second',
        '          depends_on: [first]',
        "          bash: 'echo $INPUTS.item >> .compose-paused-loop-second; echo $INPUTS.item'",
      ].join('\n')
    );
    const store = createMockStore();
    let parentPaused = false;
    let claimCount = 0;
    (store.createWorkflowEvent as Mock<IWorkflowStore['persistWorkflowEvent']>).mockImplementation(
      async data => {
        if (data.event_type === 'node_completed' && data.step_name?.endsWith('.first')) {
          parentPaused = true;
        }
      }
    );
    (store.getWorkflowRunStatus as Mock<IWorkflowStore['getWorkflowRunStatus']>).mockImplementation(
      async () => (parentPaused ? 'paused' : 'running')
    );
    (
      store.persistWorkflowEventIfRunning as Mock<IWorkflowStore['persistWorkflowEventIfRunning']>
    ).mockImplementation(async (data, options) => {
      claimCount += 1;
      if (parentPaused && options?.allowPaused !== true) return { persisted: false };
      await store.persistWorkflowEvent(data);
      return { persisted: true };
    });

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        conversationId: 'conv-compose-paused-loop',
        cwd: testDir,
        workflow: {
          name: 'compose-parent-paused-loop',
          nodes: [
            { id: 'list', kind: 'exec', runtime: 'sh', script: `echo '["a","b"]'` },
            {
              id: 'fan',
              kind: 'compose_fan_out',
              include: 'compose-blk',
              depends_on: ['list'],
              fan_out: { items: '$list.output', as: 'item', max_parallel: 1, join: 'all_done' },
            },
          ],
        },
        workflowRun: makeWorkflowRun('compose-paused-loop-id'),
      })
    );

    expect(claimCount).toBe(2);
    expect(await readFile(join(testDir, '.compose-paused-loop-first'), 'utf8')).toBe('a\n');
    expect(await readFile(join(testDir, '.compose-paused-loop-second'), 'utf8')).toBe('a\n');
    expect(
      eventsOf(store).filter(
        event =>
          event.event_type === 'node_completed' && event.data.type === 'compose_fan_out_instance'
      )
    ).toHaveLength(1);
    expect(
      eventsOf(store).some(
        event => event.event_type === 'node_completed' && event.step_name === 'fan'
      )
    ).toBe(false);
  });

  it('does not persist an outer instance terminal when cancellation interrupts nested work', async () => {
    await writeBlock(
      [
        'name: compose-blk',
        'description: nested cancellation block',
        'mutates_checkout: false',
        'nodes:',
        '  - id: inner-list',
        '    bash: \'echo [\\"x\\"]\'',
        '  - id: inner-fan',
        '    kind: compose_fan_out',
        '    include: leaf-blk',
        '    depends_on: [inner-list]',
        '    fan_out:',
        "      items: '$inner-list.output'",
        '      as: item',
        '      max_parallel: 1',
      ].join('\n')
    );
    await writeBlock(
      [
        'name: leaf-blk',
        'description: two-layer nested leaf',
        'mutates_checkout: false',
        'nodes:',
        '  - id: leaf-first',
        "    bash: 'echo $INPUTS.item >> .compose-cancelled-nested-first'",
        '  - id: leaf-second',
        '    depends_on: [leaf-first]',
        "    bash: 'echo $INPUTS.item >> .compose-cancelled-nested-second'",
      ].join('\n'),
      'leaf-blk'
    );
    const store = createMockStore();
    let runStatus: WorkflowRunStatus = 'running';
    (store.createWorkflowEvent as Mock<IWorkflowStore['persistWorkflowEvent']>).mockImplementation(
      async data => {
        if (data.event_type === 'node_completed' && data.step_name?.endsWith('__leaf-first')) {
          runStatus = 'cancelled';
        }
      }
    );
    (store.getWorkflowRunStatus as Mock<IWorkflowStore['getWorkflowRunStatus']>).mockImplementation(
      async () => runStatus
    );
    (
      store.persistWorkflowEventIfRunning as Mock<IWorkflowStore['persistWorkflowEventIfRunning']>
    ).mockImplementation(async (data, options) => {
      const claimable =
        runStatus === 'running' || (runStatus === 'paused' && options?.allowPaused === true);
      if (!claimable) return { persisted: false };
      await store.persistWorkflowEvent(data);
      return { persisted: true };
    });

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        conversationId: 'conv-compose-cancelled-nested',
        cwd: testDir,
        workflow: {
          name: 'compose-parent-cancelled-nested',
          nodes: [
            { id: 'list', kind: 'exec', runtime: 'sh', script: `echo '["a"]'` },
            {
              id: 'fan',
              kind: 'compose_fan_out',
              include: 'compose-blk',
              depends_on: ['list'],
              fan_out: { items: '$list.output', as: 'item', max_parallel: 1, join: 'all_done' },
            },
          ],
        },
        workflowRun: makeWorkflowRun('compose-cancelled-nested-id'),
      })
    );

    expect(await readFile(join(testDir, '.compose-cancelled-nested-first'), 'utf8')).toBe('x\n');
    await expect(
      readFile(join(testDir, '.compose-cancelled-nested-second'), 'utf8')
    ).rejects.toThrow();
    expect(
      eventsOf(store).some(
        event =>
          event.event_type === 'node_completed' && event.data.type === 'compose_fan_out_instance'
      )
    ).toBe(false);
    expect(
      eventsOf(store).some(
        event => event.event_type === 'node_completed' && event.step_name === 'fan'
      )
    ).toBe(false);
  });

  it('does not resume-skip instances inside a loop_group from another iteration’s rows', async () => {
    // Rows outside the engine-owned scope must not satisfy
    // iteration N's identity lookup: the whole-run snapshot has no iteration filter, so
    // the instance prefix carries the group + iteration disambiguator.
    await writeBlock(
      [
        'name: compose-blk',
        'description: test block',
        'mutates_checkout: false',
        'nodes:',
        '  - id: work',
        "    bash: 'echo DONE-$INPUTS.item'",
      ].join('\n')
    );
    const stale = new Map<string, PersistedNodeOutput>();
    for (const snap of buildInstanceSnapshots(['a'])) {
      stale.set(`fan__${snap.identity}__work`, { output: 'stale-never-executed' });
    }
    const storeOverride = createMockStore();
    (
      storeOverride.getDagResumeSnapshot as Mock<IWorkflowStore['getDagResumeSnapshot']>
    ).mockImplementation(async _id => ({
      completedNodeOutputs: stale,
      fanOutSnapshots: new Map(),
      failedNodes: new Map(),
      budget: { workUnits: 0, spendUsd: 0 },
      costUsd: 0,
    }));

    const mockDeps = createMockDeps(storeOverride);
    const platform = createMockPlatform();

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-compose-loop',
        cwd: testDir,
        workflow: {
          name: 'compose-parent-loop',
          nodes: [
            {
              id: 'grp',
              kind: 'loop_group',
              loop_group: {
                until_bash:
                  'n=$(cat .compose-loop-iteration 2>/dev/null || echo 0); ' +
                  'n=$((n + 1)); echo "$n" > .compose-loop-iteration; test "$n" -eq 2',
                max_iterations: 2,
                fresh_context: true,
                nodes: [
                  { id: 'list', kind: 'exec', runtime: 'sh', script: `echo '["a"]'` },
                  {
                    id: 'fan',
                    kind: 'compose_fan_out',
                    include: 'compose-blk',
                    depends_on: ['list'],
                    with: { item: 'x' },
                    fan_out: {
                      items: '$list.output',
                      as: 'item',
                      max_parallel: 1,
                      join: 'all_done',
                    },
                  },
                ],
              },
              depends_on: [],
            },
          ],
        },
        workflowRun: makeWorkflowRun('compose-loop-id'),
      })
    );

    const events = eventsOf(mockDeps.store);
    // The instance actually executed in BOTH iterations under iteration-scoped names.
    const [snapshot] = buildInstanceSnapshots(['a']);
    if (snapshot === undefined) throw new Error('expected one fan-out snapshot');
    const expectedSteps = new Set([
      `grp.${composeInnerStep(snapshot.identity, 'work', 'fan', [{ groupId: 'grp', iteration: 1 }])}`,
      `grp.${composeInnerStep(snapshot.identity, 'work', 'fan', [{ groupId: 'grp', iteration: 2 }])}`,
    ]);
    const instanceCompletions = events.filter(
      e => e.event_type === 'node_completed' && expectedSteps.has(e.step_name)
    );
    expect(instanceCompletions.length).toBe(2);
    expect(instanceCompletions.every(e => e.data.node_output === 'DONE-a')).toBe(true);
    expect(events.some(e => e.event_type === 'node_completed' && e.step_name === 'grp')).toBe(true);
    expect(events.some(e => String(e.data.error ?? '').length > 0)).toBe(false);
  });
});
