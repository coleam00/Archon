// @archon-test-isolated
import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { mkdir } from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  createMockStore,
  createMockDeps,
  dagOptions,
  makeWorkflowRun,
  mockLogFn,
  mockLogger,
  mockSendQueryDag,
  persistedEvents,
  runUsageWrites,
  type MockWorkflowStore,
} from './test-utils';
import { executeDagWorkflow } from '../dag-executor';
import { foldDagResumeSnapshot } from '../dag-resume-snapshot';
import { inspectResumableRun } from '../run-resume';
import { USAGE_METRICS } from '../schemas/run-usage-report';
import { serializeRunUsage } from '../schemas/run-usage';
import { countedUsage, foldUsageHistory } from '../dag-usage-fold';
import { buildRunUsageReport } from '../run-usage-report';
import { dagNodeSchema, type DagNode } from '../schemas';
import type { RunChildWorkflowFn } from './child-run';
import { runUsageMismatch, type RunUsageFigures } from './usage';

type Shape = 'agent' | 'loop' | 'loop_group' | 'workflow';
type CompletionPath = 'natural' | 'pause' | 'resume';

/** Σ of every spend the mocked provider and child run reported, paid failures included. */
let truth = { input: 0, output: 0, costUsd: 0 };
let calls = 0;
let failDownstream = false;

function recordSpend(input: number, output: number, costUsd: number) {
  truth = {
    input: truth.input + input,
    output: truth.output + output,
    costUsd: truth.costUsd + costUsd,
  };
}

/** Each call spends a distinct amount. */
function scriptProvider() {
  mockSendQueryDag.mockImplementation(async function* (prompt) {
    calls++;
    if (failDownstream && prompt.includes('DOWNSTREAM')) {
      // Spend and no text: a paid failed attempt.
      recordSpend(5, 1, 0.002);
      yield {
        type: 'result',
        sessionId: `s${calls}`,
        cost: 0.002,
        tokens: { input: 5, output: 1 },
      };
      return;
    }
    const tokens = { input: 10 * calls, output: calls };
    const cost = calls / 100;
    recordSpend(tokens.input, tokens.output, cost);
    yield { type: 'agent_message_chunk', text: `pass ${String(calls)}` };
    yield { type: 'result', sessionId: `s${calls}`, cost, tokens };
  });
}

const runChildWorkflow = mock<RunChildWorkflowFn>(async () => {
  recordSpend(7, 3, 0.5);
  return {
    childRunId: 'child-1',
    status: 'completed',
    output: 'child done',
    costUsd: 0.5,
    tokens: { input: 7, output: 3 },
  };
});

function subjectNode(shape: Shape): DagNode {
  // A loop completes on its second iteration (LOOP_PREV_OUTPUT is empty only on the first).
  const until_bash = 'test -n "$LOOP_PREV_OUTPUT"';
  switch (shape) {
    case 'agent':
      return {
        id: 'subject',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'work' },
        depends_on: [],
      };
    case 'loop':
      return {
        id: 'subject',
        kind: 'loop',
        loop: {
          prompt: 'iterate',
          until_bash,
          max_iterations: 5,
          fresh_context: false,
        },
        depends_on: [],
      };
    case 'loop_group':
      return {
        id: 'subject',
        kind: 'loop_group',
        loop_group: {
          until_bash,
          max_iterations: 5,
          fresh_context: false,
          nodes: [
            {
              id: 'work',
              kind: 'agent',
              source: { kind: 'inline', prompt: 'iterate' },
              depends_on: [],
            },
          ],
        },
        depends_on: [],
      };
    case 'workflow':
      return { id: 'subject', kind: 'workflow', workflow: 'child-wf', depends_on: [] };
  }
}

/** On the pause path an attention wait follows the subject. */
function workflowNodes(shape: Shape, path: CompletionPath): DagNode[] {
  const nodes: DagNode[] = [subjectNode(shape)];
  if (path === 'pause') {
    nodes.push(
      dagNodeSchema.parse({
        id: 'review',
        wait: { attention: 'Ship?', form: 'approval' },
        depends_on: ['subject'],
      }) as DagNode
    );
  }
  nodes.push({
    id: 'down',
    kind: 'agent',
    source: { kind: 'inline', prompt: 'DOWNSTREAM' },
    depends_on: [path === 'pause' ? 'review' : 'subject'],
    retry: { max_attempts: 1, delay_ms: 1 },
  });
  return nodes;
}

/**
 * A mock store whose resume reads fold its own event log and whose status follows its
 * pause, so a pause and its resume share one event store as a real database does.
 */
function sharedStore(): MockWorkflowStore & { setRunning(): void } {
  const store = createMockStore();
  let status: 'running' | 'paused' = 'running';
  store.getDagResumeSnapshot.mockImplementation(async id =>
    foldDagResumeSnapshot(persistedEvents(store), id)
  );
  const pause = store.pauseWorkflowRunForWait.getMockImplementation();
  store.pauseWorkflowRunForWait.mockImplementation(async (...args) => {
    status = 'paused';
    await pause?.(...args);
  });
  store.getWorkflowRunStatus.mockImplementation(async () => status);
  return Object.assign(store, { setRunning: () => (status = 'running') });
}

/** The last usage the run row received, in the comparison's terms. */
function runRowFigures(store: MockWorkflowStore): RunUsageFigures {
  const row = runUsageWrites(store).at(-1) ?? {};
  const num = (key: string) => (typeof row[key] === 'number' ? row[key] : undefined);
  const input = num('total_tokens_in');
  const output = num('total_tokens_out');
  return {
    costUsd: num('total_cost_usd'),
    tokensUnknown: row.total_tokens_unknown === true,
    tokens:
      input !== undefined && output !== undefined
        ? {
            input,
            output,
            cacheRead: num('total_cache_read_tokens'),
            cacheWrite: num('total_cache_write_tokens'),
          }
        : undefined,
  };
}

function mismatchLogs() {
  return mockLogFn.mock.calls.filter(
    ([, message]) => message === 'dag.run_usage_reconciliation_mismatch'
  );
}

describe('usage reconciles across node shape × completion path', () => {
  let testDir: string;
  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `usage-reconciliation-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });
    truth = { input: 0, output: 0, costUsd: 0 };
    calls = 0;
    failDownstream = false;
    mockSendQueryDag.mockClear();
    runChildWorkflow.mockClear();
    mockLogFn.mockClear();
    mockLogger.level = 'debug';
  });
  afterEach(async () => {
    mockLogger.level = 'info';
    await removeTempTree(testDir);
  });

  // agent × natural and agent × resume are reconciled in run-layers-usage.test.ts.
  const cells: [Shape, CompletionPath][] = [
    ['agent', 'pause'],
    ['loop', 'natural'],
    ['loop', 'pause'],
    ['loop', 'resume'],
    ['loop_group', 'natural'],
    ['loop_group', 'pause'],
    ['loop_group', 'resume'],
    ['workflow', 'natural'],
    ['workflow', 'pause'],
    ['workflow', 'resume'],
  ];

  it.each(cells)(
    '%s × %s: run row and event fold both equal what the providers reported',
    async (shape, path) => {
      scriptProvider();
      failDownstream = path === 'resume';
      const store = sharedStore();
      const deps = createMockDeps(store);
      const workflow = { name: `usage-${shape}-${path}`, nodes: workflowNodes(shape, path) };
      const runId = `run-${shape}-${path}`;
      const options = { deps, cwd: testDir, workflow, runChildWorkflow };

      await executeDagWorkflow(dagOptions({ ...options, workflowRun: makeWorkflowRun(runId) }));

      if (path !== 'natural') {
        failDownstream = false;
        let run = makeWorkflowRun(runId);
        if (path === 'pause') {
          const wait = store.pauseWorkflowRunForWait.mock.calls[0]?.[1];
          if (wait === undefined) throw new Error('the wait did not pause');
          // Answered as `archon workflow answer` leaves it: the run resumes past the wait.
          run = makeWorkflowRun(runId, {
            metadata: {
              wait: {
                ...wait,
                answer: { decision: 'approve', text: '' },
                answeredVia: 'cli',
                answeredAt: new Date().toISOString(),
              },
            },
          });
          store.setRunning();
        }
        const inspection = await inspectResumableRun(deps, run);
        if (!inspection) throw new Error('run is not resumable');
        mockLogFn.mockClear();
        await executeDagWorkflow(
          dagOptions({
            ...options,
            workflowRun: run,
            priorCompletedNodes: inspection.priorCompletedNodes,
            priorUsage: inspection.priorUsage,
          })
        );
      }

      expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
      expect(truth.costUsd).toBeGreaterThan(0);
      expect(truth.input).toBeGreaterThan(0);
      const expected = {
        costUsd: truth.costUsd,
        tokens: { input: truth.input, output: truth.output },
      };
      const fold = await foldDagResumeSnapshot(persistedEvents(store), runId);
      expect(runUsageMismatch(expected, fold)).toEqual([]);
      expect(runUsageMismatch(expected, runRowFigures(store))).toEqual([]);
      expect(mismatchLogs()).toEqual([]);
    }
  );

  it('excludes a loop command failure before provider dispatch from the measured population', async () => {
    scriptProvider();
    const store = sharedStore();
    const runId = 'run-pre-provider-loop-failure';
    const nodes: DagNode[] = [
      {
        id: 'paid',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'work' },
        depends_on: [],
      },
      {
        id: 'missing-loop',
        kind: 'loop',
        loop: {
          command: 'does-not-exist-anywhere',
          until_bash: 'true',
          max_iterations: 1,
          fresh_context: false,
        },
        depends_on: ['paid'],
      },
    ];
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        cwd: testDir,
        workflow: { name: 'pre-provider-loop-failure', nodes },
        workflowRun: makeWorkflowRun(runId),
      })
    );

    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
    const fold = foldUsageHistory(persistedEvents(store), runId);
    const result = buildRunUsageReport(
      { id: runId, status: 'completed', metadata: serializeRunUsage(countedUsage(fold)) },
      fold
    );
    expect(result.totals).toEqual({ usd: 0.01, inputTokens: 10, outputTokens: 1 });
    for (const metric of USAGE_METRICS) {
      expect(result.coverage[metric]).toEqual({
        state: 'complete',
        recordedNodes: 1,
        expectedNodes: 1,
        gaps: [],
      });
    }
  });

  it('excludes a loop prompt that cannot resolve $BASE_BRANCH from the measured population', async () => {
    scriptProvider();
    const store = sharedStore();
    const runId = 'run-unresolved-base-branch-loop-failure';
    const nodes: DagNode[] = [
      {
        id: 'paid',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'work' },
        depends_on: [],
      },
      {
        id: 'unresolved-loop',
        kind: 'loop',
        loop: {
          prompt: 'iterate on $BASE_BRANCH',
          until_bash: 'true',
          max_iterations: 1,
          fresh_context: false,
        },
        depends_on: ['paid'],
      },
    ];
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        cwd: testDir,
        baseBranch: '',
        workflow: { name: 'unresolved-base-branch-loop-failure', nodes },
        workflowRun: makeWorkflowRun(runId),
      })
    );

    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
    const fold = foldUsageHistory(persistedEvents(store), runId);
    const result = buildRunUsageReport(
      { id: runId, status: 'completed', metadata: serializeRunUsage(countedUsage(fold)) },
      fold
    );
    expect(result.totals).toEqual({ usd: 0.01, inputTokens: 10, outputTokens: 1 });
    for (const metric of USAGE_METRICS) {
      expect(result.coverage[metric]).toEqual({
        state: 'complete',
        recordedNodes: 1,
        expectedNodes: 1,
        gaps: [],
      });
    }
  });
});
