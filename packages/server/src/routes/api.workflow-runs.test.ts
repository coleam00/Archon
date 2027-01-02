import { describeRerunRequest, type RerunRequest } from '@archon/workflows/schemas/run-rerun';
import {
  mockGetWorkflowRun,
  mockGetWorkflowRunsByIds,
  mockListWorkflowRuns,
  mockListOpenRunCandidates,
  mockGetHoldingItemEnd,
  mockListDashboardRuns,
  mockListWorkflowEvents,
  mockListEventsForRuns,
  mockListLatestEventTimes,
  mockListLatestAgentMessages,
  mockGetIsolationEnvironment,
  mockListProviderEvents,
  mockGetConversationById,
  mockObserveRunOwner,
  mockOpenRestarts,
  mockRunsUnderRepair,
  mockReadFailureCarrier,
  mockGetCodebase,
  mockArchonHome,
  type MockWorkflowRun,
  type MockWorkflowEvent,
  NOW_DATE,
  MOCK_RUNNING_RUN,
  MOCK_COMPLETED_RUN,
  MOCK_FAILED_RUN,
  makeDashboardWorkflowRun,
  MOCK_EVENTS,
  makeApp,
} from '../test/api-workflow-runs-harness';
import { serializeRunUsage } from '@archon/workflows/schemas/run-usage';
import {
  RUN_GRAPH_METADATA_KEY,
  terminalRecordSchema,
} from '@archon/workflows/schemas/terminal-record';
import { FAILURE_CLOSED_TEXT } from '@archon/workflows/run-failed-text';
import { buildTerminalRecord, observeRunArtifacts } from '@archon/workflows/terminal-record';
import { fanOutOutcome as fanOutOutcomeOf } from '@archon/workflows/schemas/fan-out-outcome';
import {
  nodeExecutionMetadataSchema,
  type NodeCostScope,
  type NodeExecutionMetadata,
} from '@archon/workflows/schemas/node-execution';
import {
  finishNodeExecution,
  newNodeInvocation,
  startNodeExecution,
} from '@archon/workflows/node-execution';
import { serializeNodeStateRecord } from '@archon/workflows/node-record-serialization';
import { runUsageReportSchema } from '@archon/workflows/schemas/run-usage-report';
import { describeOperatorMessage } from '@archon/workflows/schemas/workflow-event';
import { describeOperatorPause, operatorPause } from '@archon/workflows/schemas/operator-pause';
import { RUN_PROGRESS_MESSAGE_LENGTH } from '@archon/workflows/schemas/run-progress';
import { afterEach, describe, test, expect, beforeEach } from 'bun:test';
import { tmpdir } from 'os';
import { dirname, join, sep } from 'path';
import { resolveRunStorageRoot } from '@archon/paths';
import { z } from '@hono/zod-openapi';
import type { ProviderEventRecord } from '@archon/workflows/schemas/provider-event';
import {
  dashboardWorkflowRunSchema as apiDashboardWorkflowRunSchema,
  dashboardWorkflowRunSummarySchema as apiDashboardWorkflowRunSummarySchema,
  workflowRunDetailSchema,
  workflowRunSchema as apiWorkflowRunSchema,
  workflowRunSummarySchema as apiWorkflowRunSummarySchema,
} from './schemas/workflow.schemas';
import { startOriginText } from '@archon/workflows/schemas/start-origin-text';
import { listedWorkflowRunSchema } from './schemas/dashboard-runs.schemas';
import { makeDashboardRunsResult } from '../test/workflow-mock-factories';
import {
  toApiDashboardWorkflowRun,
  toApiDashboardWorkflowRunSummary,
  toApiWorkflowRun,
  toApiWorkflowRunSummary,
} from './api-serializers';

const LARGE_INPUT = 'x'.repeat(160_000);

function runWithInputPayload() {
  return {
    ...MOCK_COMPLETED_RUN,
    metadata: {
      inputs: { split: LARGE_INPUT, issue: '42' },
      inputs_values: { split: LARGE_INPUT, count: 14 },
      dispatch: { base_branch: 'dev', supplied_inputs: ['issue'] },
      custom: { kept: true },
      total_cost_usd: 0.5,
    },
  };
}

describe('workflow run API cost metadata', () => {
  // A cost that is not a finite number is dropped; a number passes through.
  const cases = [
    { name: 'missing', metadata: {}, expected: {} },
    { name: 'numeric string', metadata: { total_cost_usd: '0' }, expected: {} },
    { name: 'NaN', metadata: serializeRunUsage({ costUsd: NaN }), expected: {} },
    {
      name: '0.25',
      metadata: serializeRunUsage({ costUsd: 0.25 }),
      expected: serializeRunUsage({ costUsd: 0.25 }),
    },
  ];

  test.each(cases)(
    'projects $name cost through both serializers without mutating metadata',
    entry => {
      const extra = {
        custom: { preserved: true },
        ...serializeRunUsage({ tokens: { input: 12, output: 34 } }),
      };
      const metadata = { ...extra, ...entry.metadata };
      const original = structuredClone(metadata);
      const run = { ...MOCK_RUNNING_RUN, metadata };
      for (const [wire, schema] of [
        [toApiWorkflowRun(run), apiWorkflowRunSchema],
        [
          toApiDashboardWorkflowRun(makeDashboardWorkflowRun(run), null, null),
          apiDashboardWorkflowRunSchema,
        ],
      ] as const) {
        expect(schema.safeParse(wire).success).toBe(true);
        expect(wire.metadata).toEqual({ ...extra, ...entry.expected });
      }
      expect(run.metadata).toEqual(original);
    }
  );

  test('the list serializers omit input payloads and supplied inputs without mutating metadata', () => {
    const run = runWithInputPayload();
    const original = structuredClone(run.metadata);
    const expected = {
      dispatch: { base_branch: 'dev', supplied_inputs: ['issue'] },
      custom: { kept: true },
      total_cost_usd: 0.5,
    };
    for (const [wire, schema] of [
      [toApiWorkflowRunSummary(run), apiWorkflowRunSummarySchema],
      [
        toApiDashboardWorkflowRunSummary(makeDashboardWorkflowRun(run), null, null),
        apiDashboardWorkflowRunSummarySchema,
      ],
    ] as const) {
      expect(schema.safeParse(wire).success).toBe(true);
      expect(wire.metadata).toEqual(expected);
      expect('supplied_inputs' in wire).toBe(false);
    }
    expect(run.metadata).toEqual(original);
  });
});

describe('workflow run API event wait ref', () => {
  test('both serializers show the ref of the event wait a paused run sits at, and null otherwise', () => {
    const wait = {
      owner: 'node',
      nodeId: 'checks',
      kind: 'event',
      event: 'checks.complete',
      pauseId: 'pause-1',
      waitingSince: '2026-10-15T09:00:00.000Z',
      resumeAt: '2026-10-15T10:00:00.000Z',
    };
    const paused = { ...MOCK_RUNNING_RUN, status: 'paused' as const, metadata: { wait } };
    const serialized = (run: typeof paused | typeof MOCK_RUNNING_RUN) => [
      toApiWorkflowRun(run),
      toApiDashboardWorkflowRun(makeDashboardWorkflowRun(run), null, null),
    ];
    for (const wire of serialized(paused)) expect(wire.event_wait_ref).toBe(`${paused.id}:pause-1`);
    for (const wire of serialized(MOCK_RUNNING_RUN)) expect(wire.event_wait_ref).toBeNull();
  });
});

describe('workflow run API operator pause', () => {
  const at = '2026-10-15T09:00:00.000Z';
  test.each([
    {
      state: 'requested',
      run: {
        ...MOCK_RUNNING_RUN,
        metadata: {
          operator_pause: {
            requested: { by: { declared: 'alice' }, byProof: 'token', via: 'cli', at },
          },
        },
      },
      names: ['alice', 'token', 'cli'],
    },
    {
      state: 'paused',
      run: {
        ...MOCK_RUNNING_RUN,
        status: 'paused',
        metadata: {
          pause_cause: 'operator',
          operator_pause: { requested: { via: 'web', at }, pausedAt: '2026-10-15T09:01:00.000Z' },
        },
      },
      names: ['web'],
    },
  ] as const)(
    'the run API serves who asked for a $state pause as the engine describes it',
    ({ state, run, names }) => {
      const pause = operatorPause(run);
      if (pause === null) throw new Error('the fixture is not in an operator pause');
      const dashboardRun = makeDashboardWorkflowRun(run);
      for (const wire of [
        apiWorkflowRunSchema.parse(toApiWorkflowRun(run)),
        apiDashboardWorkflowRunSchema.parse(toApiDashboardWorkflowRun(dashboardRun, null, null)),
      ]) {
        expect(wire.operator_pause?.state).toBe(state);
        const who = wire.operator_pause?.who ?? '';
        for (const name of names) expect(who).toContain(name);
        expect(describeOperatorPause(pause)).toContain(who);
      }
    }
  );
});

describe('workflow run API displayed outcome', () => {
  test.each([
    // Completed by an Archon from before `completed_outcome`.
    { status: 'completed', outcome: 'succeeded', completed_outcome: null, shown: 'succeeded' },
    { status: 'completed', outcome: null, completed_outcome: 'built', shown: 'built' },
    { status: 'completed', outcome: 'failed', completed_outcome: 'failed', shown: 'failed' },
    { status: 'completed', outcome: null, completed_outcome: null, shown: null },
    { status: 'paused', outcome: 'succeeded', completed_outcome: null, shown: null },
    { status: 'running', outcome: 'succeeded', completed_outcome: null, shown: null },
    { status: 'failed', outcome: 'succeeded', completed_outcome: null, shown: null },
  ] as const)(
    'every serializer shows $shown for a $status run with outcome $outcome and completed_outcome $completed_outcome',
    ({ shown, ...stored }) => {
      const run = { ...MOCK_COMPLETED_RUN, ...stored };
      const dashboardRun = makeDashboardWorkflowRun(run);
      for (const wire of [
        apiWorkflowRunSchema.parse(toApiWorkflowRun(run)),
        apiWorkflowRunSummarySchema.parse(toApiWorkflowRunSummary(run)),
        apiDashboardWorkflowRunSchema.parse(toApiDashboardWorkflowRun(dashboardRun, null, null)),
        apiDashboardWorkflowRunSummarySchema.parse(
          toApiDashboardWorkflowRunSummary(dashboardRun, null, null)
        ),
      ]) {
        expect(wire).toMatchObject({ ...stored, displayed_outcome: shown });
      }
    }
  );
});

describe('workflow run API wait metadata', () => {
  // Each case drives the two history reads itself, so every case starts from the empty
  // history rather than from whatever the previous one left queued.
  beforeEach(() => {
    mockListWorkflowEvents.mockReset();
    mockListWorkflowEvents.mockImplementation(async () => [] as MockWorkflowEvent[]);
    mockListEventsForRuns.mockReset();
    mockListEventsForRuns.mockImplementation(
      async (runIds: readonly string[]) =>
        new Map<string, MockWorkflowEvent[]>(runIds.map(id => [id, []]))
    );
  });

  test.each([false, true])(
    'run detail reports actual usage coverage beside unchanged metadata, partial=%s',
    async partial => {
      const run = {
        ...MOCK_COMPLETED_RUN,
        metadata: { total_cost_usd: partial ? 0.25 : 0.5, total_tokens_in: 8, total_tokens_out: 4 },
      };
      const events = ['build', 'review'].map((path, index) => {
        const start = startNodeExecution({
          runId: run.id,
          path,
          node: { id: path, kind: 'agent', source: { kind: 'inline', prompt: 'PRIVATE_PROMPT' } },
          invocation: newNodeInvocation(),
          provider: partial && index === 1 ? 'codex' : 'claude',
        });
        const end = finishNodeExecution(
          start,
          { status: 'completed' },
          {
            costUsd: partial && index === 1 ? undefined : 0.25,
            tokens: { input: 4, output: 2 },
            output: { text: 'PRIVATE_OUTPUT' },
          }
        );
        if (partial && index === 1)
          end.spend.costUsd = { source: 'unavailable', reason: 'unsupported' };
        return {
          ...serializeNodeStateRecord(end),
          id: path,
          created_at: '2026-11-25T00:00:00Z',
          step_index: index,
        };
      });
      mockGetWorkflowRun.mockImplementationOnce(async () => run);
      mockListWorkflowEvents.mockImplementationOnce(async () => events);
      mockListEventsForRuns.mockImplementationOnce(async () => new Map([[run.id, events]]));
      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${run.id}`);
      expect(response.status).toBe(200);
      const raw = (await response.json()) as { run: { usage: unknown } };
      // Read on the raw payload: parsing drops what the schema does not declare, so an
      // assertion made after it cannot fail.
      expect(JSON.stringify(raw.run.usage)).not.toContain('PRIVATE_OUTPUT');
      const body = workflowRunDetailSchema.parse(raw);
      const usage = runUsageReportSchema.parse(body.run.usage);
      expect(body.run.metadata).toEqual(run.metadata);
      expect(usage.totals).toEqual({ usd: partial ? 0.25 : 0.5, inputTokens: 8, outputTokens: 4 });
      expect(usage.coverage.usd).toMatchObject({
        state: partial ? 'partial' : 'complete',
        recordedNodes: partial ? 1 : 2,
        expectedNodes: 2,
      });
      expect(usage.coverage.inputTokens.state).toBe('complete');
      if (partial)
        expect(usage.coverage.usd.gaps).toContainEqual(
          expect.objectContaining({ path: 'review', reason: 'unsupported' })
        );
    }
  );

  test("the detail carries the run's open restart with its withdraw command, and none when none is open", async () => {
    const openRestartOf = async () => {
      mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_FAILED_RUN);
      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${MOCK_FAILED_RUN.id}`);
      return workflowRunDetailSchema.parse(await response.json()).run.open_restart;
    };
    expect(await openRestartOf()).toBeUndefined();
    const open = {
      startId: 'queued-1',
      receiptId: 'receipt-1',
      status: 'queued',
      runId: 'queued-1',
    } as const;
    mockOpenRestarts.mockImplementationOnce(async ids => new Map(ids.map(id => [id, open])));
    expect(await openRestartOf()).toEqual({
      ...open,
      withdrawCommand: 'archon start withdraw --start queued-1',
    });
  });

  /** The detail of a run whose `hand-off` node failed with `failureKind` over `child`. */
  async function detailOverChild(
    child: typeof MOCK_FAILED_RUN,
    failureKind: 'cancelled' | 'child_failed'
  ) {
    const run = { ...MOCK_FAILED_RUN, working_path: '/work/run' };
    const start = startNodeExecution({
      runId: run.id,
      path: 'hand-off',
      node: { id: 'hand-off', kind: 'workflow', workflow: 'kid' },
      invocation: newNodeInvocation(),
    });
    const end = finishNodeExecution(
      start,
      { status: 'failed', error: 'the sub-run did not complete', failureKind },
      { diagnostics: { childUsage: [{ childRunId: child.id }] } }
    );
    const failure = {
      ...serializeNodeStateRecord(end),
      id: 'evt-1',
      created_at: '2026-11-25T00:00:00Z',
      step_index: 0,
    };
    mockGetWorkflowRun.mockImplementationOnce(async () => run);
    mockListWorkflowEvents.mockImplementationOnce(async () => [failure]);
    mockGetWorkflowRunsByIds.mockImplementationOnce(async () => [child]);
    const { app } = makeApp();
    const response = await app.request(`/api/workflows/runs/${run.id}`);
    return workflowRunDetailSchema.parse(await response.json()).run;
  }

  test('the detail of a failed run says a resume fails again on its cancelled sub-run', async () => {
    const run = await detailOverChild(
      { ...MOCK_FAILED_RUN, id: 'kid-1', status: 'cancelled' },
      'cancelled'
    );
    expect(run.resume_refusal).toBe('child_cancelled');
    expect(run.refused_resume?.restartable).toBe(true);
    expect(run.refused_resume?.lines[0]).toStartWith(
      'it cannot be resumed: a sub-run was cancelled'
    );
  });

  test('the detail names the limit an installed sub-run used up, and raises it before the restart', async () => {
    const run = await detailOverChild(
      {
        ...MOCK_FAILED_RUN,
        id: 'kid-1',
        workflow_name: 'paid-kid',
        metadata: {
          dispatch: { base_branch: '', source: 'installed' },
          stop_reason: { reason: 'budget_refused' },
        },
      },
      'child_failed'
    );
    expect(run.resume_refusal).toBe('child_limit');
    const restart = run.refused_resume?.lines.find(line =>
      line.includes(`restart --run ${run.id}`)
    );
    expect(restart).toMatch(/raise or change the budget in paid-kid.*restart --run/);
    expect(run.refused_resume?.lines[0]).toContain('paid-kid');
  });

  test('the detail offers no restart beside an open one, and no reason for a run that can be resumed', async () => {
    const refusedResumeOf = async (run: typeof MOCK_FAILED_RUN) => {
      mockGetWorkflowRun.mockImplementationOnce(async () => run);
      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${run.id}`);
      return workflowRunDetailSchema.parse(await response.json()).run.refused_resume;
    };
    expect(await refusedResumeOf({ ...MOCK_FAILED_RUN, working_path: tmpdir() })).toBeNull();
    const restart = { startId: 's', receiptId: 'r', status: 'queued', runId: 's' } as const;
    const of = MOCK_FAILED_RUN.id;
    mockRunsUnderRepair.mockImplementationOnce(
      async () => new Map([[of, { by: 'restart', of, restart }]])
    );
    expect(await refusedResumeOf({ ...MOCK_FAILED_RUN, working_path: null })).toEqual({
      lines: ['it cannot be resumed: it failed before its checkout was prepared'],
      restartable: false,
    });
  });

  test("the detail names what does a failed run's work again, also when the run can be resumed", async () => {
    const resumable = { ...MOCK_FAILED_RUN, working_path: tmpdir() };
    const runOf = async (run: typeof MOCK_FAILED_RUN) => {
      mockGetWorkflowRun.mockImplementationOnce(async () => run);
      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${run.id}`);
      return workflowRunDetailSchema.parse(await response.json()).run;
    };
    expect((await runOf(resumable)).repair).toBeNull();

    const by = { by: 'run', runId: 'run-10' } as const;
    const superseded = async () => new Map([[resumable.id, by]]);
    const unknown = { ...resumable, metadata: { stop_reason: { reason: 'outcome_unknown' } } };
    for (const run of [resumable, unknown]) {
      mockRunsUnderRepair.mockImplementationOnce(superseded);
      expect(await runOf(run)).toMatchObject({
        resume_refusal: null,
        refused_resume: null,
        repair: by,
      });
    }

    const of = resumable.id;
    const restart = { startId: 's', receiptId: 'r', status: 'queued', runId: 's' } as const;
    mockRunsUnderRepair.mockImplementationOnce(
      async () => new Map([[of, { by: 'restart', of, restart }]])
    );
    expect((await runOf(resumable)).repair).toEqual({
      by: 'restart',
      of,
      restart: { ...restart, withdrawCommand: 'archon start withdraw --start s' },
    });

    const start = { startId: 's-2', receiptId: 'r-2', status: 'queued', runId: 's-2' } as const;
    mockRunsUnderRepair.mockImplementationOnce(async () => new Map([[of, { by: 'start', start }]]));
    expect((await runOf(resumable)).repair).toEqual({
      by: 'start',
      start: { ...start, withdrawCommand: 'archon start withdraw --start s-2' },
    });
  });

  test('the detail says when nothing is left to do for a run that could be resumed, and not while a later run of its work failed', async () => {
    const detailOf = async (metadata: Record<string, unknown>) => {
      const run = { ...MOCK_FAILED_RUN, working_path: tmpdir(), metadata };
      const later = { ...MOCK_FAILED_RUN, id: 'run-10' };
      mockGetWorkflowRun.mockImplementation(
        async id => [run, later].find(one => one.id === id) ?? null
      );
      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${run.id}`);
      return workflowRunDetailSchema.parse(await response.json()).run;
    };
    const resumable = { resume_refusal: null, refused_resume: null };
    const ended = { run_failed: false };
    try {
      expect(await detailOf({})).toMatchObject({ ...resumable, failure_closed: null });
      expect(await detailOf(ended)).toMatchObject({
        ...resumable,
        failure_closed: FAILURE_CLOSED_TEXT,
      });
      mockReadFailureCarrier.mockImplementationOnce(async () => 'run-10');
      expect(await detailOf(ended)).toMatchObject({ ...resumable, failure_closed: null });
    } finally {
      mockGetWorkflowRun.mockImplementation(async () => null);
    }
  });

  test('a malformed root event answers 200 with unknown coverage, not a failed detail read', async () => {
    const run = { ...MOCK_COMPLETED_RUN, metadata: {} };
    mockGetWorkflowRun.mockImplementationOnce(async () => run);
    // The strict read rejects a row whose data is not JSON, by a fixed name that carries no
    // event text.
    const unreadableRow = (): Error =>
      Object.assign(new Error('Event evt-1 of run run-1 holds data that is not JSON'), {
        name: 'UnreadableEventDataError',
      });
    mockListWorkflowEvents.mockImplementationOnce(async () => {
      throw unreadableRow();
    });
    // The reader reads the batch, then retries the run alone; both reads fail.
    const unreadable = async (): Promise<never> => {
      throw unreadableRow();
    };
    mockListEventsForRuns.mockImplementationOnce(unreadable);
    mockListEventsForRuns.mockImplementationOnce(unreadable);
    const { app } = makeApp();
    const response = await app.request(`/api/workflows/runs/${run.id}`);
    expect(response.status).toBe(200);
    const usage = runUsageReportSchema.parse(
      workflowRunDetailSchema.parse(await response.json()).run.usage
    );
    // Nothing recorded: null, never a zero invented for a history that could not be read.
    expect(usage.totals).toEqual({ usd: null, inputTokens: null, outputTokens: null });
    for (const metric of ['usd', 'inputTokens', 'outputTokens'] as const) {
      expect(usage.coverage[metric].state).toBe('unknown');
      expect(usage.coverage[metric].gaps).toContainEqual(
        expect.objectContaining({ reason: 'history_unavailable' })
      );
    }
  });

  test('an empty usage history reads as history_absent, not as an unreadable one', async () => {
    const run = { ...MOCK_COMPLETED_RUN, metadata: {} };
    mockGetWorkflowRun.mockImplementationOnce(async () => run);
    const { app } = makeApp();
    const response = await app.request(`/api/workflows/runs/${run.id}`);
    expect(response.status).toBe(200);
    const usage = runUsageReportSchema.parse(
      workflowRunDetailSchema.parse(await response.json()).run.usage
    );
    expect(usage.totals).toEqual({ usd: null, inputTokens: null, outputTokens: null });
    for (const metric of ['usd', 'inputTokens', 'outputTokens'] as const) {
      expect(usage.coverage[metric].gaps).toContainEqual(
        expect.objectContaining({ reason: 'history_absent' })
      );
      expect(usage.coverage[metric].gaps).not.toContainEqual(
        expect.objectContaining({ reason: 'history_unavailable' })
      );
    }
  });

  const attentionWait = {
    owner: 'loop_group' as const,
    nodeId: 'recover-ci',
    bodyWaitId: 'pause',
    iteration: 14,
    sessionId: null,
    sessionProvider: null,
    kind: 'attention' as const,
    waitingSince: '2026-08-31T10:00:00.000Z',
    message: 'Re-run CI, then resume.',
  };

  test('projects the engine wait union through regular and dashboard run metadata', () => {
    const metadata = { wait: attentionWait, custom: 'preserved' };

    expect(apiWorkflowRunSchema.shape.metadata.parse(metadata)).toEqual(metadata);
    expect(apiDashboardWorkflowRunSchema.shape.metadata.parse(metadata)).toEqual(metadata);
  });

  test('rejects a malformed projected wait while leaving unrelated metadata open-ended', () => {
    expect(
      apiWorkflowRunSchema.shape.metadata.safeParse({
        wait: { ...attentionWait, waitingSince: undefined },
      }).success
    ).toBe(false);
    expect(apiWorkflowRunSchema.shape.metadata.parse({ custom: { nested: true } })).toEqual({
      custom: { nested: true },
    });
  });
});

describe('workflow run API cancel node metadata', () => {
  test('a run ended by its own cancel node keeps the node and its reason in both serializers', () => {
    const cancelledByNode = { node_id: 'stop', reason: 'nothing to ship' };
    const run = {
      ...MOCK_RUNNING_RUN,
      status: 'cancelled' as const,
      metadata: { cancelled_by_node: cancelledByNode },
    };
    for (const [wire, schema] of [
      [toApiWorkflowRun(run), apiWorkflowRunSchema],
      [
        toApiDashboardWorkflowRun(makeDashboardWorkflowRun(run), null, null),
        apiDashboardWorkflowRunSchema,
      ],
    ] as const) {
      expect(schema.safeParse(wire).success).toBe(true);
      expect(wire.metadata.cancelled_by_node).toEqual(cancelledByNode);
    }
  });
});

// ---------------------------------------------------------------------------
// Tests: GET /api/workflows/runs
// ---------------------------------------------------------------------------

describe('GET /api/workflows/runs', () => {
  beforeEach(() => {
    mockListWorkflowRuns.mockReset();
    mockListOpenRunCandidates.mockClear();
  });

  /** Serves these runs as the open candidates, each on the item its row names. */
  function serveOpenRuns(runs: MockWorkflowRun[], endedItem?: string): void {
    mockListOpenRunCandidates.mockResolvedValueOnce(
      runs.map(({ id, item_id }) => ({
        position: { startedAt: '2026-12-01 10:00:00', id },
        itemId: item_id,
        parentRunId: null,
        itemHasEnd: item_id !== null && item_id === endedItem,
      }))
    );
    mockGetWorkflowRun.mockImplementation(async id => runs.find(run => run.id === id) ?? null);
  }
  afterEach(() => {
    mockGetWorkflowRun.mockReset();
    mockGetWorkflowRun.mockImplementation(async () => null);
  });

  test.each([null, new Date('2026-11-12T12:00:00.123Z')])(
    'serializes phase time %s independently of creation on both list surfaces',
    async phase => {
      const creation = new Date('2020-01-01');
      const run = { ...MOCK_RUNNING_RUN, started_at: creation, active_phase_started_at: phase };
      mockListWorkflowRuns.mockImplementationOnce(async () => [run]);
      mockListDashboardRuns.mockImplementationOnce(async () =>
        makeDashboardRunsResult({ runs: [makeDashboardWorkflowRun(run)] })
      );
      const { app } = makeApp();
      for (const [path, schema] of [
        ['/api/workflows/runs', apiWorkflowRunSummarySchema],
        ['/api/dashboard/runs', apiDashboardWorkflowRunSummarySchema],
      ] as const) {
        const response = await app.request(path);
        expect(response.status).toBe(200);
        const body = z.object({ runs: z.array(schema) }).parse(await response.json());
        expect(body.runs[0]?.started_at).toBe(creation.toISOString());
        expect(body.runs[0]?.active_phase_started_at).toBe(phase?.toISOString() ?? null);
      }
    }
  );

  test('returns list of workflow runs', async () => {
    mockListWorkflowRuns.mockImplementationOnce(async () => [MOCK_RUNNING_RUN, MOCK_COMPLETED_RUN]);

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs');
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      runs: Array<{ id: string; outcome: 'succeeded' | 'failed' | null }>;
    };
    expect(body.runs.length).toBe(2);
    expect(body.runs[0]?.id).toBe('run-uuid-1');
    expect(body.runs.map(run => run.outcome)).toEqual([null, 'failed']);
  });

  test('lists runs without their input payloads and supplied inputs', async () => {
    const run = runWithInputPayload();
    mockListWorkflowRuns.mockImplementation(async () => [run]);
    const { app } = makeApp();

    const response = await app.request('/api/workflows/runs');
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      runs: Array<{
        metadata: Record<string, unknown>;
        supplied_inputs?: Record<string, string>;
      }>;
    };
    expect(apiWorkflowRunSummarySchema.safeParse(body.runs[0]).success).toBe(true);
    expect(body.runs[0]?.metadata).not.toHaveProperty('inputs');
    expect(body.runs[0]?.metadata).not.toHaveProperty('inputs_values');
    expect('supplied_inputs' in (body.runs[0] ?? {})).toBe(false);
    expect(body.runs[0]?.metadata).toEqual({
      dispatch: { base_branch: 'dev', supplied_inputs: ['issue'] },
      custom: { kept: true },
      total_cost_usd: 0.5,
    });
  });

  test('open work lists runs without their input payloads and supplied inputs', async () => {
    serveOpenRuns([runWithInputPayload()]);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs?open=true');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      runs: Array<{ metadata: Record<string, unknown>; supplied_inputs?: unknown }>;
    };
    expect(body.runs[0]?.metadata).not.toHaveProperty('inputs');
    expect(body.runs[0]?.metadata).not.toHaveProperty('inputs_values');
    expect('supplied_inputs' in (body.runs[0] ?? {})).toBe(false);
  });

  // What reaches the store is the only observable effect of these query parameters here.
  test.each([
    ['?status=running', { status: 'running' }],
    ['?conversationId=conv-123', { conversationId: 'conv-123' }],
    ['?codebaseId=cb-uuid-1', { codebaseId: 'cb-uuid-1' }],
    ['?limit=200', { limit: 200 }],
    ['', { limit: 50 }],
  ] as const)('passes the list query %s to the store as %o', async (query, expected) => {
    mockListWorkflowRuns.mockImplementationOnce(async () => []);
    const { app } = makeApp();
    expect((await app.request(`/api/workflows/runs${query}`)).status).toBe(200);
    expect(mockListWorkflowRuns.mock.calls[0]?.[0]).toMatchObject(expected);
  });

  test.each([
    '?status=runing',
    '?limit=1.5',
    '?limit=abc',
    '?limit=-1',
    '?limit=0',
    '?limit=201',
    '?limit=',
    '?open=true&limit=1.5',
  ])('refuses the list query %s', async query => {
    const { app } = makeApp();
    expect((await app.request(`/api/workflows/runs${query}`)).status).toBe(400);
    expect(mockListWorkflowRuns).not.toHaveBeenCalled();
    expect(mockListOpenRunCandidates).not.toHaveBeenCalled();
  });

  test('open work excludes an ended item before applying the requested limit', async () => {
    const ended = {
      ...MOCK_FAILED_RUN,
      id: 'run-ended',
      item_id: 'item-ended',
      last_activity_at: NOW_DATE,
    };
    const withoutItem = { ...ended, id: 'run-without-item', item_id: null };
    serveOpenRuns([ended, withoutItem], 'item-ended');
    mockGetHoldingItemEnd.mockResolvedValueOnce({
      kind: 'ended',
      id: 'end-1',
      reason: 'Done elsewhere.',
      at: NOW_DATE.toISOString(),
      via: 'api',
      by: { declared: 'maintainer' },
      byProof: 'declared',
      fromRun: null,
    });

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs?open=true&limit=1&codebaseId=cb-open');

    expect(response.status).toBe(200);
    const body = (await response.json()) as { runs: Array<{ id: string }> };
    expect(body.runs.map(run => run.id)).toEqual(['run-without-item']);
    expect(mockListOpenRunCandidates).toHaveBeenCalledWith({ codebaseId: 'cb-open' });
    expect(mockGetHoldingItemEnd).toHaveBeenCalledWith('item-ended');
    expect(mockListWorkflowRuns).not.toHaveBeenCalled();
  });

  test.each([
    ['', 50],
    ['&limit=2', 2],
    ['&limit=200', 200],
  ] as const)('open work bounds eligible results for query %s', async (query, expected) => {
    serveOpenRuns(
      Array.from({ length: 201 }, (_, index) => ({
        ...MOCK_FAILED_RUN,
        id: `run-${index}`,
        item_id: null,
        last_activity_at: NOW_DATE,
      }))
    );
    const { app } = makeApp();
    const response = await app.request(`/api/workflows/runs?open=true${query}`);

    expect(response.status).toBe(200);
    const body = z
      .object({ runs: z.array(apiWorkflowRunSummarySchema) })
      .parse(await response.json());
    expect(body.runs).toHaveLength(expected);
  });

  test('returns 500 when DB throws', async () => {
    mockListWorkflowRuns.mockImplementationOnce(async () => {
      throw new Error('DB failure');
    });

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs');
    expect(response.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// Tests: GET /api/workflows/runs/:runId
// ---------------------------------------------------------------------------

describe('GET /api/workflows/runs/:runId/provider-events', () => {
  const record: ProviderEventRecord = {
    runId: 'run-uuid-1',
    stepName: 'plan',
    attemptId: 'attempt-1',
    seq: 0,
    observedAt: '2026-10-02T10:00:00.000Z',
    event: {
      type: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'failed',
      refused: true,
      output: 'x'.repeat(16_384),
      outputTruncated: true,
    },
  };

  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockListProviderEvents.mockReset();
  });

  test('serves the store records unchanged, filtered by step and cursor', async () => {
    mockGetWorkflowRun.mockImplementation(async () => MOCK_RUNNING_RUN);
    mockListProviderEvents.mockImplementation(async () => [record]);
    const { app } = makeApp();

    const all = await app.request('/api/workflows/runs/run-uuid-1/provider-events');
    expect(all.status).toBe(200);
    expect(await all.json()).toEqual({ events: [record] });
    expect(mockListProviderEvents).toHaveBeenLastCalledWith('run-uuid-1', { stepName: undefined });

    await app.request('/api/workflows/runs/run-uuid-1/provider-events?step=plan');
    expect(mockListProviderEvents).toHaveBeenLastCalledWith('run-uuid-1', { stepName: 'plan' });

    await app.request(
      '/api/workflows/runs/run-uuid-1/provider-events?step=plan&attemptId=attempt-1&afterSeq=3'
    );
    expect(mockListProviderEvents).toHaveBeenLastCalledWith('run-uuid-1', {
      stepName: 'plan',
      after: { attemptId: 'attempt-1', seq: 3 },
    });
  });

  test('rejects a half-given cursor and a cursor without a step', async () => {
    mockGetWorkflowRun.mockImplementation(async () => MOCK_RUNNING_RUN);
    const { app } = makeApp();
    for (const query of [
      'step=plan&attemptId=attempt-1',
      'step=plan&afterSeq=1',
      'attemptId=attempt-1&afterSeq=1',
      'step=plan&attemptId=attempt-1&afterSeq=-1',
    ]) {
      const response = await app.request(`/api/workflows/runs/run-uuid-1/provider-events?${query}`);
      expect(response.status).toBe(400);
    }
    expect(mockListProviderEvents).not.toHaveBeenCalled();
  });

  test('returns 404 for an unknown run', async () => {
    mockGetWorkflowRun.mockImplementation(async () => null);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/missing/provider-events');
    expect(response.status).toBe(404);
  });
});

describe('GET /api/workflows/runs/:runId', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockGetWorkflowRun.mockImplementation(async () => null);
    mockListWorkflowEvents.mockReset();
    mockGetConversationById.mockReset();
  });

  test('returns run with events for a known runId', async () => {
    mockGetWorkflowRun.mockImplementation(async () => MOCK_RUNNING_RUN);
    mockListWorkflowEvents.mockImplementationOnce(async () => MOCK_EVENTS);
    mockGetConversationById.mockImplementationOnce(async () => ({
      id: 'conv-uuid-1',
      platform_conversation_id: 'web-conv-abc',
      platform_type: 'web',
    }));

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1');
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      run: { id: string; workflow_name: string };
      events: Array<{ event_type: string }>;
    };
    expect(body.run.id).toBe('run-uuid-1');
    expect(body.run.workflow_name).toBe('deploy');
    expect(Array.isArray(body.events)).toBe(true);
    expect(body.events.length).toBe(3);
    expect(body.events[0]?.event_type).toBe('step_started');
    // Provider activity has its own route; the detail payload leaves it out.
    expect(mockListWorkflowEvents).toHaveBeenCalledWith('run-uuid-1', {
      excludeEventTypes: expect.arrayContaining(['provider_event', 'tool_called']),
    });
  });

  test('serves the input payloads and supplied inputs a list leaves out', async () => {
    const run = runWithInputPayload();
    mockGetWorkflowRun.mockImplementation(async () => run);
    mockListWorkflowEvents.mockImplementationOnce(async () => []);

    const { app } = makeApp();
    const response = await app.request(`/api/workflows/runs/${run.id}`);
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      run: { metadata: Record<string, unknown>; supplied_inputs: Record<string, string> };
    };
    expect(body.run.metadata).toEqual(run.metadata);
    expect(body.run.supplied_inputs).toEqual({ issue: '42' });
  });

  test('exposes the persisted terminal record and suppresses it during resumed execution', async () => {
    const terminalRecord = terminalRecordSchema.parse({
      run_id: MOCK_FAILED_RUN.id,
      status: 'failed',
      outcome: null,
      error: 'producer failed',
      first_failed_node: 'producer',
      nodes: [{ node_id: 'producer', state: 'failed', error: 'producer failed' }],
      returns: { availability: 'unavailable', node_id: 'producer', reason: 'node_not_completed' },
      artifacts: {
        root: '/deleted/artifacts',
        files: [{ path: 'discoveries/finding.md', size: 7 }],
        limitations: [],
      },
    });
    for (const status of ['failed', 'running'] as const) {
      mockGetWorkflowRun.mockImplementationOnce(async () => ({ ...MOCK_FAILED_RUN, status }));
      mockListWorkflowEvents.mockImplementationOnce(async () => [
        {
          id: 'terminal-event',
          workflow_run_id: MOCK_FAILED_RUN.id,
          event_type: 'workflow_failed',
          step_index: null,
          step_name: null,
          data: { terminal_record: terminalRecord },
          created_at: new Date().toISOString(),
        },
      ]);
      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${MOCK_FAILED_RUN.id}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { run: { terminal_record: unknown } };
      expect(body.run.terminal_record).toEqual(status === 'failed' ? terminalRecord : null);
    }
  });

  test("serves the directories the run's record names, and only those", async () => {
    // Joined by hand: the harness matches the home prefix as written, and `join` would
    // respell a POSIX-style home on Windows.
    const root = [mockArchonHome, 'workspaces', 'acme', 'app'].join(sep);
    const sourceRoot = join(root, 'workflow-source', 'runs', MOCK_RUNNING_RUN.id);
    const recorded = {
      ...MOCK_RUNNING_RUN,
      output_root: root,
      metadata: {
        workflow_source: {
          version: 1,
          root: sourceRoot,
          origin: MOCK_RUNNING_RUN.working_path,
          captured_at: NOW_DATE.toISOString(),
          digest: 'sha256:0',
          file_count: 1,
          byte_count: 1,
        },
      },
    };
    const knownPaths = async (run: MockWorkflowRun): Promise<unknown> => {
      mockGetWorkflowRun.mockImplementationOnce(async () => run);
      mockListWorkflowEvents.mockImplementationOnce(async () => []);
      const response = await makeApp().app.request(`/api/workflows/runs/${run.id}`);
      expect(response.status).toBe(200);
      return workflowRunDetailSchema.parse(await response.json()).run.known_paths;
    };

    const artifacts = join(root, 'artifacts', 'runs', recorded.id);
    expect(await knownPaths(recorded)).toEqual([
      { kind: 'worktree', path: recorded.working_path },
      { kind: 'run_artifacts', path: artifacts },
      { kind: 'artifact_runs', path: dirname(artifacts) },
      { kind: 'workflow_source', path: sourceRoot },
    ]);

    // No persisted root: the project's root, as the artifacts route resolves it.
    const codebase = {
      name: 'acme/app',
      kind: 'repo' as const,
      default_cwd: '/src/app',
      storage_key: null,
    };
    mockGetCodebase.mockImplementationOnce(async () => codebase);
    const projectRoot = resolveRunStorageRoot({ output_root: null }, codebase);
    expect(projectRoot).not.toBeNull();
    expect(await knownPaths(MOCK_RUNNING_RUN)).toEqual([
      { kind: 'worktree', path: MOCK_RUNNING_RUN.working_path },
      {
        kind: 'run_artifacts',
        path: join(projectRoot ?? '', 'artifacts', 'runs', MOCK_RUNNING_RUN.id),
      },
      { kind: 'artifact_runs', path: join(projectRoot ?? '', 'artifacts', 'runs') },
    ]);

    // A storage root outside Archon home with no project is not this install's to name.
    expect(await knownPaths({ ...MOCK_RUNNING_RUN, output_root: '/elsewhere/acme/app' })).toEqual([
      { kind: 'worktree', path: MOCK_RUNNING_RUN.working_path },
    ]);
    expect(
      await knownPaths({ ...MOCK_RUNNING_RUN, working_path: null, codebase_id: null })
    ).toEqual([]);
  });

  describe('serves the engine node states the console renders', () => {
    // The #3544 workflow: `prepare` is always_run, `flaky` fails on its first try.
    const graphRun = {
      ...MOCK_FAILED_RUN,
      metadata: { [RUN_GRAPH_METADATA_KEY]: { node_ids: ['prepare', 'flaky'] } },
    };
    let seq = 0;
    const event = (event_type: string, step_name: string | null, data = {}): MockWorkflowEvent => ({
      id: `event-${++seq}`,
      workflow_run_id: graphRun.id,
      event_type,
      step_index: null,
      step_name,
      data,
      created_at: NOW_DATE.toISOString(),
    });
    const firstAttemptThenResetOnResume = (): MockWorkflowEvent[] => [
      event('node_started', 'prepare'),
      event('node_completed', 'prepare'),
      event('node_started', 'flaky'),
      event('node_failed', 'flaky', { error: 'flaky failed' }),
      event('workflow_failed', null),
      event('workflow_resumed', null),
      event('workflow_started', null),
      event('node_always_run_reset', 'prepare'),
    ];
    async function getNodes(run: MockWorkflowRun, events: MockWorkflowEvent[]) {
      mockGetWorkflowRun.mockImplementationOnce(async () => run);
      mockListWorkflowEvents.mockImplementationOnce(async () => events);
      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${run.id}`);
      expect(response.status).toBe(200);
      return (
        (await response.json()) as {
          run: {
            nodes: unknown;
            loop_rounds?: unknown;
            terminal_record: { nodes: unknown } | null;
          };
        }
      ).run;
    }

    test('a node reset on resume is pending while the resumed run is active', async () => {
      const events = firstAttemptThenResetOnResume();
      const run = await getNodes({ ...graphRun, status: 'running' }, events);
      expect(run.terminal_record).toBeNull();
      expect(run.nodes).toEqual([
        { node_id: 'prepare', state: 'pending' },
        { node_id: 'flaky', state: 'failed', error: 'flaky failed' },
      ]);
      const record = buildTerminalRecord({
        run: graphRun,
        events,
        artifacts: await observeRunArtifacts(graphRun),
      });
      expect(run.nodes).toEqual(record.nodes);
    });

    test('a resumed node whose re-run fails is failed, as the terminal record says', async () => {
      const events = [
        ...firstAttemptThenResetOnResume(),
        event('node_started', 'prepare'),
        event('node_failed', 'prepare', { error: 'prepare failed' }),
      ];
      const record = buildTerminalRecord({
        run: graphRun,
        events,
        artifacts: await observeRunArtifacts(graphRun),
      });
      const run = await getNodes(graphRun, [
        ...events,
        event('workflow_failed', null, { terminal_record: record }),
      ]);
      expect(run.terminal_record?.nodes).toEqual(record.nodes);
      expect(run.nodes).toEqual(record.nodes);
      expect(run.nodes).toContainEqual({
        node_id: 'prepare',
        state: 'failed',
        error: 'prepare failed',
      });
    });

    test("serves a fan-out node's slot record on the node and in the terminal record", async () => {
      const fanOutOutcome = fanOutOutcomeOf([
        { index: 0, outcome: 'completed', child_run_id: 'child-a' },
        { index: 1, outcome: 'failed', child_run_id: 'child-b', error: 'exit 1' },
      ]);
      const events = [
        event('node_started', 'flaky'),
        event('node_completed', 'flaky', {
          node_output: '[]',
          fan_out: true,
          fan_out_outcome: fanOutOutcome,
        }),
      ];
      const record = buildTerminalRecord({
        run: graphRun,
        events,
        artifacts: await observeRunArtifacts(graphRun),
      });
      const run = await getNodes(graphRun, [
        ...events,
        event('workflow_failed', null, { terminal_record: record }),
      ]);
      expect(run.nodes).toContainEqual({
        node_id: 'flaky',
        state: 'completed',
        fan_out_outcome: fanOutOutcome,
      });
      expect(run.terminal_record?.nodes).toEqual(run.nodes);
    });

    test('a node whose failed attempt is followed by a scheduled retry is running', async () => {
      const run = await getNodes({ ...graphRun, status: 'cancelled' }, [
        event('node_started', 'flaky'),
        event('node_failed', 'flaky', { error: 'reset', failure_kind: 'transient' }),
        event('node_retry_scheduled', 'flaky', { nodeId: 'flaky', retry_attempt: 1 }),
      ]);
      expect(run.nodes).toEqual([
        { node_id: 'prepare', state: 'pending' },
        { node_id: 'flaky', state: 'running' },
      ]);
    });

    test('a terminal record saved under the old rule does not override the fold', async () => {
      // Saved before the retry row was node state: it says the node between attempts failed.
      const cancelledRun = { ...graphRun, status: 'cancelled' as const };
      const staleRecord = buildTerminalRecord({
        run: cancelledRun,
        events: [
          event('node_started', 'flaky'),
          event('node_failed', 'flaky', { error: 'reset', failure_kind: 'transient' }),
        ],
        artifacts: await observeRunArtifacts(cancelledRun),
      });
      expect(staleRecord.nodes).toContainEqual(expect.objectContaining({ state: 'failed' }));
      const run = await getNodes(cancelledRun, [
        event('node_started', 'flaky'),
        event('node_failed', 'flaky', { error: 'reset', failure_kind: 'transient' }),
        event('node_retry_scheduled', 'flaky', { nodeId: 'flaky', retry_attempt: 1 }),
        event('workflow_cancelled', null, { terminal_record: staleRecord }),
      ]);
      expect(run.terminal_record?.nodes).toEqual(staleRecord.nodes);
      expect(run.nodes).toEqual([
        { node_id: 'prepare', state: 'pending' },
        { node_id: 'flaky', state: 'running' },
      ]);
    });

    test('a run recorded before terminal records still lists its nodes', async () => {
      const run = await getNodes(MOCK_FAILED_RUN, [
        event('node_started', 'build'),
        event('node_completed', 'build'),
      ]);
      expect(run.terminal_record).toBeNull();
      expect(run.nodes).toEqual([{ node_id: 'build', state: 'completed' }]);
      expect(run).not.toHaveProperty('loop_rounds');
    });

    test('a looped run serves each round, and nodes keeps the latest round', async () => {
      const startedAt = NOW_DATE.toISOString();
      const inRound = (iteration: number, data: Record<string, unknown>) => ({
        node: { id: 'check', kind: 'exec', runtime: 'sh' },
        invocation: {
          id: `check-${iteration}`,
          startedAt,
          loopPath: [{ groupId: 'flaky', iteration }],
        },
        attempt: { id: `check-${iteration}-attempt`, startedAt },
        binding: {},
        timing: { startedAt, durationMs: iteration * 10 },
        spend: {
          tokens: { source: 'unavailable', reason: 'not_applicable' },
          costUsd: { source: 'unavailable', reason: 'not_applicable' },
          stopReason: { source: 'unavailable', reason: 'not_applicable' },
          numTurns: { source: 'unavailable', reason: 'not_applicable' },
        },
        accounting: 'node',
        ...data,
      });
      const run = await getNodes({ ...graphRun, status: 'running' }, [
        event('node_started', 'flaky'),
        event('node_completed', 'flaky.check', inRound(1, { node_output: 'first' })),
        event('node_failed', 'flaky.check', inRound(2, { error: 'second' })),
        // Round 3 is in `check` now.
        event('node_started', 'flaky.check', inRound(3, { timing: { startedAt } })),
      ]);
      expect(run.nodes).toContainEqual({ node_id: 'flaky.check', state: 'running' });
      expect(run.loop_rounds).toEqual([
        {
          loop_group_path: [{ groupId: 'flaky', iteration: 1 }],
          nodes: [
            {
              node_id: 'flaky.check',
              state: 'completed',
              started_at: startedAt,
              duration_ms: 10,
              output: 'first',
            },
          ],
        },
        {
          loop_group_path: [{ groupId: 'flaky', iteration: 2 }],
          nodes: [
            {
              node_id: 'flaky.check',
              state: 'failed',
              error: 'second',
              started_at: startedAt,
              duration_ms: 20,
            },
          ],
        },
        {
          loop_group_path: [{ groupId: 'flaky', iteration: 3 }],
          nodes: [{ node_id: 'flaky.check', state: 'running', started_at: startedAt }],
        },
      ]);
    });
  });

  test("serves each cost row with the engine's cost scope", async () => {
    const expected = {
      node: 'own',
      aggregate: 'total',
      instance: 'total',
      amendment: 'total',
    } satisfies Record<NodeExecutionMetadata['accounting'], NodeCostScope>;
    const rows: { data: Record<string, unknown>; scope: NodeCostScope | undefined }[] = [
      ...nodeExecutionMetadataSchema.shape.accounting.options.map(accounting => ({
        data: serializeNodeStateRecord(
          finishNodeExecution(
            startNodeExecution({
              runId: MOCK_FAILED_RUN.id,
              path: accounting,
              node: { id: accounting, kind: 'agent', source: { kind: 'inline', prompt: 'work' } },
              invocation: newNodeInvocation(),
              provider: 'claude',
              accounting,
            }),
            { status: 'completed' },
            { costUsd: 0.01 }
          )
        ).data,
        scope: expected[accounting],
      })),
      // Rows written before `accounting` existed.
      { data: { cost_usd: 0.01, aggregate: true }, scope: 'total' },
      { data: { cost_usd: 0.01 }, scope: 'own' },
      // No cost, so no scope.
      { data: {}, scope: undefined },
    ];
    mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_FAILED_RUN);
    mockListWorkflowEvents.mockImplementationOnce(async () =>
      rows.map(({ data }, index) => ({
        id: `event-${index}`,
        workflow_run_id: MOCK_FAILED_RUN.id,
        event_type: 'cost_usd' in data ? 'node_completed' : 'node_started',
        step_index: null,
        step_name: `node-${index}`,
        data,
        created_at: NOW_DATE.toISOString(),
      }))
    );
    const { app } = makeApp();
    const response = await app.request(`/api/workflows/runs/${MOCK_FAILED_RUN.id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { events: { cost_scope?: NodeCostScope }[] };
    expect(body.events.map(event => event.cost_scope)).toEqual(rows.map(row => row.scope));
    expect(body.events.at(-1)).not.toHaveProperty('cost_scope');
  });

  test('serves a request to do steps again in the words of the engine', async () => {
    const data: RerunRequest = {
      steps: ['checks', 'lint'],
      reason: 'CI was flaky',
      requested: {
        at: NOW_DATE.toISOString(),
        via: 'cli',
        by: { declared: 'ops' },
        byProof: 'declared',
        fromRun: null,
      },
    };
    mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_FAILED_RUN);
    mockListWorkflowEvents.mockImplementationOnce(async () => [
      {
        id: 'event-1',
        workflow_run_id: MOCK_FAILED_RUN.id,
        event_type: 'workflow_rerun_requested',
        step_index: null,
        step_name: null,
        data,
        created_at: NOW_DATE.toISOString(),
      },
    ]);
    const { app } = makeApp();
    const response = await app.request(`/api/workflows/runs/${MOCK_FAILED_RUN.id}`);
    const body = (await response.json()) as { events: { rerun_text?: string }[] };
    expect(body.events[0]?.rerun_text).toBe(describeRerunRequest(data));
  });

  test("serves an operator's message in the engine's words, with the sender and the outcome", async () => {
    const data = {
      messageId: 'm1',
      attemptId: 'a1',
      text: 'Skip the slow suite.',
      via: 'cli',
      by: { declared: 'alice' },
      byProof: 'token',
      fromRun: null,
      state: 'not_delivered',
      provider: 'codex',
      reason: 'provider_refused',
      error: 'no active turn',
    } as const;
    mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_FAILED_RUN);
    mockListWorkflowEvents.mockImplementationOnce(async () => [
      {
        id: 'event-1',
        workflow_run_id: MOCK_FAILED_RUN.id,
        event_type: 'operator_message',
        step_index: null,
        step_name: 'review',
        data,
        created_at: NOW_DATE.toISOString(),
      },
    ]);
    const { app } = makeApp();
    const response = await app.request(`/api/workflows/runs/${MOCK_FAILED_RUN.id}`);
    const body = (await response.json()) as { events: { operator_message?: string }[] };
    expect(body.events[0]?.operator_message).toBe(describeOperatorMessage('review', data));
    for (const part of ['review', 'alice', 'not handed over', 'no active turn'])
      expect(body.events[0]?.operator_message).toContain(part);
  });

  test('serves a message that an ended run left without an outcome as not handed over', async () => {
    const message = (messageId: string) => ({
      messageId,
      attemptId: 'a1',
      text: 'Skip the slow suite.',
      via: 'cli' as const,
      by: null,
      byProof: null,
      fromRun: null,
    });
    const handedOver = { ...message('m1'), state: 'requested' } as const;
    const delivered = { ...message('m1'), state: 'delivered', provider: 'codex' } as const;
    const waiting = { ...message('m2'), state: 'requested' } as const;
    mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_FAILED_RUN);
    mockListWorkflowEvents.mockImplementationOnce(async () =>
      [handedOver, delivered, waiting].map((data, index) => ({
        id: `event-${index}`,
        workflow_run_id: MOCK_FAILED_RUN.id,
        event_type: 'operator_message',
        step_index: null,
        step_name: 'review',
        data,
        created_at: NOW_DATE.toISOString(),
      }))
    );
    const { app } = makeApp();
    const response = await app.request(`/api/workflows/runs/${MOCK_FAILED_RUN.id}`);
    const body = (await response.json()) as { events: { operator_message?: string }[] };
    const left = describeOperatorMessage('review', { ...waiting, state: 'run_ended' });
    expect(left).not.toBe(describeOperatorMessage('review', waiting));
    expect(body.events.map(event => event.operator_message)).toEqual([
      describeOperatorMessage('review', handedOver),
      describeOperatorMessage('review', delivered),
      left,
    ]);
  });

  test('does not disguise an event query failure as an absent terminal record', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_FAILED_RUN);
    mockListWorkflowEvents.mockRejectedValueOnce(new Error('storage unavailable'));
    const { app } = makeApp();
    const response = await app.request(`/api/workflows/runs/${MOCK_FAILED_RUN.id}`);
    expect(response.status).toBe(500);
  });

  test('returns 404 when run not found', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => null);

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/unknown-run-id');
    expect(response.status).toBe(404);
  });

  test('includes conversation_platform_id for CLI runs (no parent_conversation_id)', async () => {
    // CLI run: conversation_id set, no parent_conversation_id
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      parent_conversation_id: null,
    }));
    mockListWorkflowEvents.mockImplementationOnce(async () => []);
    mockGetConversationById.mockImplementationOnce(async () => ({
      id: 'conv-uuid-1',
      platform_conversation_id: 'cli-conv-xyz',
      platform_type: 'cli',
    }));

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1');
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      run: {
        conversation_platform_id: string | null;
        worker_platform_id: string | undefined;
      };
    };
    // CLI run: conversation_platform_id should be set, worker_platform_id should be undefined
    expect(body.run.conversation_platform_id).toBe('cli-conv-xyz');
    expect(body.run.worker_platform_id).toBeUndefined();
  });

  test('includes worker_platform_id for web runs (with parent_conversation_id)', async () => {
    // Web run: conversation_id is the worker, parent_conversation_id is the parent
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      parent_conversation_id: 'parent-conv-uuid',
    }));
    mockListWorkflowEvents.mockImplementationOnce(async () => []);
    // First call: worker conversation
    mockGetConversationById.mockImplementationOnce(async () => ({
      id: 'conv-uuid-1',
      platform_conversation_id: 'worker-platform-id',
      platform_type: 'web',
    }));
    // Second call: parent conversation
    mockGetConversationById.mockImplementationOnce(async () => ({
      id: 'parent-conv-uuid',
      platform_conversation_id: 'parent-platform-id',
      platform_type: 'web',
    }));

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1');
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      run: {
        worker_platform_id: string | undefined;
        parent_platform_id: string | undefined;
        conversation_platform_id: string | null;
      };
    };
    expect(body.run.worker_platform_id).toBe('worker-platform-id');
    expect(body.run.parent_platform_id).toBe('parent-platform-id');
  });

  test('returns run with null conversation fields when no conversation_id', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      conversation_id: null,
      parent_conversation_id: null,
    }));
    mockListWorkflowEvents.mockImplementationOnce(async () => []);

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1');
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      run: { conversation_platform_id: null };
    };
    expect(body.run.conversation_platform_id).toBeNull();
  });

  test('returns 500 when DB throws', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => {
      throw new Error('DB timeout');
    });

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1');
    expect(response.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// Tests: GET /api/dashboard/runs
// ---------------------------------------------------------------------------

describe('GET /api/dashboard/runs', () => {
  beforeEach(() => {
    mockListDashboardRuns.mockReset();
  });

  test("serves the title of a run's item beside its key, and null for an item with none", async () => {
    const onItem = { ...makeDashboardWorkflowRun(MOCK_RUNNING_RUN), item_key: 'issue-3' };
    mockListDashboardRuns.mockImplementationOnce(async () =>
      makeDashboardRunsResult({
        runs: [{ ...onItem, item_title: '#3 Version history for jellies' }, onItem],
      })
    );
    const body = z
      .object({ runs: z.array(apiDashboardWorkflowRunSummarySchema) })
      .parse(await (await makeApp().app.request('/api/dashboard/runs')).json());
    expect(body.runs.map(run => [run.item_key, run.item_title])).toEqual([
      ['issue-3', '#3 Version history for jellies'],
      ['issue-3', null],
    ]);
  });

  test('lists runs without their input payloads and supplied inputs', async () => {
    const run = runWithInputPayload();
    const result = makeDashboardRunsResult({
      runs: [makeDashboardWorkflowRun(run)],
      counts: { all: 1, completed: 1 },
    });
    mockListDashboardRuns.mockImplementation(async () => result);
    const { app } = makeApp();

    const response = await app.request('/api/dashboard/runs');
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      runs: Array<{
        metadata: Record<string, unknown>;
        supplied_inputs?: Record<string, string>;
      }>;
      total: number;
      counts: Record<string, number>;
    };
    expect(listedWorkflowRunSchema.safeParse(body.runs[0]).success).toBe(true);
    expect(body.runs[0]?.metadata).not.toHaveProperty('inputs');
    expect(body.runs[0]?.metadata).not.toHaveProperty('inputs_values');
    expect('supplied_inputs' in (body.runs[0] ?? {})).toBe(false);
    expect(body.runs[0]?.metadata).toEqual({
      dispatch: { base_branch: 'dev', supplied_inputs: ['issue'] },
      custom: { kept: true },
      total_cost_usd: 0.5,
    });
    expect(body.total).toBe(result.total);
    expect(body.counts).toEqual(result.counts);
  });

  test('serves what failed a run that could not launch, and null for any other failure', async () => {
    const failed = (reason: string) =>
      makeDashboardWorkflowRun({
        ...MOCK_COMPLETED_RUN,
        status: 'failed',
        metadata: { error: 'postCreate exited 3', stop_reason: { reason } },
      });
    mockListDashboardRuns.mockImplementationOnce(async () =>
      makeDashboardRunsResult({ runs: [failed('launch_failed'), failed('outcome_unknown')] })
    );
    const body = z
      .object({ runs: z.array(listedWorkflowRunSchema) })
      .parse(await (await makeApp().app.request('/api/dashboard/runs')).json());
    expect(body.runs.map(run => run.launch_error)).toEqual(['postCreate exited 3', null]);
  });

  test('serves why a binding started each run: its binding, source, item and the run it followed', async () => {
    const run = makeDashboardWorkflowRun(MOCK_RUNNING_RUN);
    const origins = [
      {
        ...run,
        id: 'run-ended',
        item_key: 'issue-3',
        start_origin: {
          bindingId: 'after-plan',
          cause: {
            kind: 'run_ended' as const,
            runId: 'run-before',
            sourceInstanceId: 'after-plan',
          },
        },
      },
      {
        ...run,
        id: 'run-item',
        item_key: 'issue-4',
        start_origin: {
          bindingId: 'research-lane',
          cause: { kind: 'receipt' as const, receiptId: 'r-1', sourceInstanceId: 'research-lane' },
        },
      },
      {
        ...run,
        id: 'run-none',
        start_origin: {
          bindingId: 'nightly',
          cause: { kind: 'receipt' as const, receiptId: 'r-2', sourceInstanceId: 'cron-nightly' },
        },
      },
      // The other cause kinds, so each is served as the shared formatter words it.
      ...(
        [
          { kind: 'run_failed', runId: 'run-before', sourceInstanceId: 'on-fail' },
          { kind: 'asks_settled', runId: 'run-before' },
          { kind: 'run_fired', runId: 'run-before', node: null },
          { kind: 'run_fired', runId: 'run-before', node: 'plan.fire' },
        ] as const
      ).map((cause, n) => ({
        ...run,
        id: `run-cause-${String(n)}`,
        start_origin: { bindingId: 'follow-up', cause },
      })),
      { ...run, id: 'run-hand' },
    ];
    mockListDashboardRuns.mockImplementationOnce(async () =>
      makeDashboardRunsResult({ runs: origins })
    );
    const body = z
      .object({ runs: z.array(listedWorkflowRunSchema) })
      .parse(await (await makeApp().app.request('/api/dashboard/runs')).json());
    // Each origin carries the shared formatter's wording of it, which the CLI prints too.
    expect(body.runs.map(listed => [listed.id, listed.item_key, listed.start_origin])).toEqual(
      origins.map(origin => [
        origin.id,
        origin.item_key,
        origin.start_origin === null
          ? null
          : { ...origin.start_origin, text: startOriginText(origin.start_origin) },
      ])
    );
  });

  test("serves each run's owner observation on the dashboard list and the run detail", async () => {
    mockObserveRunOwner.mockImplementation(async (_store, run) =>
      run.status === 'running' ? 'unreachable' : null
    );
    try {
      mockListDashboardRuns.mockImplementationOnce(async () =>
        makeDashboardRunsResult({
          runs: [
            makeDashboardWorkflowRun(MOCK_RUNNING_RUN),
            makeDashboardWorkflowRun(MOCK_COMPLETED_RUN),
          ],
        })
      );
      mockGetWorkflowRun.mockImplementationOnce(async () => MOCK_RUNNING_RUN);
      mockListWorkflowEvents.mockImplementationOnce(async () => []);
      const { app } = makeApp();

      const list = z
        .object({ runs: z.array(apiDashboardWorkflowRunSummarySchema) })
        .parse(await (await app.request('/api/dashboard/runs')).json());
      expect(list.runs.map(run => run.owner_observation)).toEqual(['unreachable', null]);
      const detail = workflowRunDetailSchema.parse(
        await (await app.request(`/api/workflows/runs/${MOCK_RUNNING_RUN.id}`)).json()
      );
      expect(detail.run).toMatchObject({ status: 'running', owner_observation: 'unreachable' });
    } finally {
      mockObserveRunOwner.mockImplementation(async () => null);
    }
  });

  describe('progress', () => {
    const nodeEvent = (
      runId: string,
      event_type: string,
      step_name: string,
      data: Record<string, unknown> = {}
    ): MockWorkflowEvent => ({
      id: `${runId}-${event_type}-${step_name}`,
      workflow_run_id: runId,
      event_type,
      step_index: null,
      step_name,
      data,
      created_at: NOW_DATE.toISOString(),
    });
    const listProgress = async (): Promise<
      z.infer<typeof apiDashboardWorkflowRunSummarySchema>['progress'][]
    > => {
      const response = await makeApp().app.request('/api/dashboard/runs');
      expect(response.status).toBe(200);
      const body = z
        .object({ runs: z.array(apiDashboardWorkflowRunSummarySchema) })
        .parse(await response.json());
      return body.runs.map(run => run.progress);
    };

    test('serves an active run its steps, last message, branch and last observed time', async () => {
      const heartbeat = new Date('2026-11-27T10:00:00.000Z');
      const eventTime = new Date('2026-11-27T10:05:00.000Z');
      const running = {
        ...MOCK_RUNNING_RUN,
        last_activity_at: heartbeat,
        metadata: {
          [RUN_GRAPH_METADATA_KEY]: { node_ids: ['plan', 'build'] },
          isolation_env_id: 'env-1',
          dispatch: { base_branch: 'dev' },
        },
      };
      const quietLater = {
        ...running,
        id: 'run-uuid-9',
        last_activity_at: eventTime,
        metadata: {
          owned_worktree: { envId: 'env-2', creationId: '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b' },
        },
      };
      mockListDashboardRuns.mockImplementationOnce(async () =>
        makeDashboardRunsResult({
          runs: [running, MOCK_COMPLETED_RUN, quietLater].map(makeDashboardWorkflowRun),
        })
      );
      // Each active run reads its own node records.
      for (const _run of [running, quietLater])
        mockListEventsForRuns.mockImplementationOnce(
          async runIds =>
            new Map(
              runIds.map(id => [
                id,
                id === running.id ? [nodeEvent(id, 'node_completed', 'plan')] : [],
              ])
            )
        );
      mockListLatestEventTimes.mockImplementationOnce(
        async () =>
          new Map([
            [running.id, eventTime],
            [quietLater.id, heartbeat],
          ])
      );
      mockListLatestAgentMessages.mockImplementationOnce(
        async () =>
          new Map([
            [
              running.id,
              { stepName: 'plan', observedAt: '2026-11-27T10:04:00.000Z', text: 'x'.repeat(600) },
            ],
            [quietLater.id, null],
          ])
      );
      // Each environment answers with its own branch, whatever order the reads come in.
      const branches = new Map([
        ['env-1', 'archon/task-1'],
        ['env-2', 'archon/task-2'],
      ]);
      for (const _environment of branches.keys())
        mockGetIsolationEnvironment.mockImplementationOnce(async (id: string) => {
          const branch_name = branches.get(id);
          return branch_name === undefined ? null : { branch_name };
        });

      const [active, completed, other] = await listProgress();

      expect(active).toEqual({
        steps: [
          { node_id: 'plan', state: 'completed' },
          { node_id: 'build', state: 'pending' },
        ],
        silent_by_design: false,
        last_observed_at: eventTime.toISOString(),
        last_message: {
          node_id: 'plan',
          at: '2026-11-27T10:04:00.000Z',
          text: 'x'.repeat(RUN_PROGRESS_MESSAGE_LENGTH),
          truncated: true,
        },
        branch: 'archon/task-1',
        base_branch: 'dev',
      });
      expect(completed).toBeNull();
      // A run that owns its worktree names its environment in the ownership proof.
      expect(other).toEqual({
        steps: [],
        silent_by_design: false,
        last_observed_at: eventTime.toISOString(),
        last_message: null,
        branch: 'archon/task-2',
        base_branch: null,
      });
    });

    // A damaged row is the engine reader's to judge (`readNodeRow`): the run is served, its node
    // failed with an unknown outcome. Only a read that fails outright leaves a run without
    // progress, and the rest are served with it.
    test('serves a run whose node record cannot be read, and one whose read fails without progress', async () => {
      const damaged = { ...MOCK_RUNNING_RUN, id: 'run-uuid-8' };
      const unread = { ...MOCK_RUNNING_RUN, id: 'run-uuid-9' };
      mockListDashboardRuns.mockImplementationOnce(async () =>
        makeDashboardRunsResult({
          runs: [damaged, unread].map(makeDashboardWorkflowRun),
        })
      );
      // Execution metadata with its required keys missing: the record fails its check.
      mockListEventsForRuns.mockImplementationOnce(
        async runIds =>
          new Map(
            runIds.map(id => [
              id,
              [nodeEvent(id, 'node_started', 'build', { node: { id: 'build', kind: 'exec' } })],
            ])
          )
      );
      mockListEventsForRuns.mockImplementationOnce(async () => {
        throw new Error('database is busy');
      });

      const [failed, none] = await listProgress();

      expect(failed?.steps).toEqual([
        expect.objectContaining({ node_id: 'build', state: 'failed' }),
      ]);
      expect(none).toBeNull();
    });

    test('serves each step the model binding its start recorded, and a command none but its mark', async () => {
      const running = {
        ...MOCK_RUNNING_RUN,
        metadata: { [RUN_GRAPH_METADATA_KEY]: { node_ids: ['test', 'implement', 'review'] } },
      };
      const startedAt = NOW_DATE.toISOString();
      const start = (
        path: string,
        node: Parameters<typeof startNodeExecution>[0]['node'],
        binding: Pick<
          Parameters<typeof startNodeExecution>[0],
          'provider' | 'model' | 'tier' | 'effort'
        >
      ) =>
        startNodeExecution({
          runId: running.id,
          path,
          node,
          invocation: newNodeInvocation([], startedAt),
          now: startedAt,
          ...binding,
        });
      const agent = (id: string) => ({
        id,
        kind: 'agent' as const,
        source: { kind: 'inline' as const, prompt: 'work' },
      });
      const records = [
        finishNodeExecution(
          start('test', { id: 'test', kind: 'exec', runtime: 'sh', script: 'bun test' }, {}),
          { status: 'completed' },
          { durationMs: 10 }
        ),
        start('implement', agent('implement'), {
          provider: 'codex',
          model: 'gpt-5.5',
          tier: 'large',
          effort: 'high',
        }),
        // A provider left to pick its own default model records none.
        start('review', agent('review'), { provider: 'pi' }),
      ];
      mockListDashboardRuns.mockImplementationOnce(async () =>
        makeDashboardRunsResult({ runs: [makeDashboardWorkflowRun(running)] })
      );
      mockListEventsForRuns.mockImplementationOnce(
        async () =>
          new Map([
            [
              running.id,
              records.map(record => {
                const { event_type, step_name, data } = serializeNodeStateRecord(record);
                return nodeEvent(running.id, event_type, step_name, data);
              }),
            ],
          ])
      );

      const [progress] = await listProgress();

      expect(progress?.steps).toEqual([
        {
          node_id: 'test',
          state: 'completed',
          command: true,
          started_at: startedAt,
          duration_ms: 10,
        },
        {
          node_id: 'implement',
          state: 'running',
          started_at: startedAt,
          provider: 'codex',
          model: 'gpt-5.5',
          tier: 'large',
          effort: 'high',
        },
        { node_id: 'review', state: 'running', started_at: startedAt, provider: 'pi' },
      ]);
    });
  });

  test('returns paginated runs with total and counts', async () => {
    mockListDashboardRuns.mockImplementationOnce(async () =>
      makeDashboardRunsResult({
        runs: [
          {
            ...makeDashboardWorkflowRun(MOCK_RUNNING_RUN),
            active_nodes: ['parallel-a', 'parallel-b'],
            item_key: 'acme/web#7',
          },
          makeDashboardWorkflowRun(MOCK_COMPLETED_RUN),
        ],
        total: 2,
        counts: { all: 5, running: 1, completed: 2, failed: 1, cancelled: 1 },
      })
    );

    const { app } = makeApp();
    const response = await app.request('/api/dashboard/runs');
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      runs: Array<{
        status: string;
        outcome: string | null;
        active_nodes: string[];
        item_key: string | null;
      }>;
      total: number;
      counts: { all: number };
    };
    expect(Array.isArray(body.runs)).toBe(true);
    expect(body.runs.length).toBe(2);
    expect(body.runs[0]?.active_nodes).toEqual(['parallel-a', 'parallel-b']);
    // The Console reads the item key from this payload, so the route must serve it.
    expect(body.runs.map(run => run.item_key)).toEqual(['acme/web#7', null]);
    expect(body.runs[1]).toMatchObject({ status: 'completed', outcome: 'failed' });
    expect(body.total).toBe(2);
    expect(body.counts.all).toBe(5);
  });

  test.each([
    ['?status=running', { status: ['running'] }],
    ['?status=running,pending', { status: ['running', 'pending'] }],
    ['?endedAfter=2024-01-01T10:00:00%2B02:00', { endedAfter: new Date('2024-01-01T08:00:00Z') }],
    ['?codebaseId=cb-1', { codebaseId: 'cb-1' }],
    ['?search=deploy', { search: 'deploy' }],
    [
      '?after=2024-01-01T00:00:00Z&before=2024-12-31T23:59:59Z',
      { after: new Date('2024-01-01T00:00:00Z'), before: new Date('2024-12-31T23:59:59Z') },
    ],
    ['?after=2024-01-01T10:00:00%2B02:00', { after: new Date('2024-01-01T08:00:00Z') }],
    ['?after=2024-01-01T10:00Z', { after: new Date('2024-01-01T10:00:00Z') }],
    ['?before=2024-01-01', { before: new Date('2024-01-01T00:00:00Z') }],
    ['?limit=200', { limit: 200 }],
    ['', { limit: 50, offset: 0 }],
    ['?offset=50', { offset: 50 }],
  ] as const)('passes the dashboard query %s to the store as %o', async (query, expected) => {
    mockListDashboardRuns.mockImplementationOnce(async () => makeDashboardRunsResult());
    const { app } = makeApp();
    expect((await app.request(`/api/dashboard/runs${query}`)).status).toBe(200);
    // Not toMatchObject: Bun's treats any two dates as equal.
    expect(mockListDashboardRuns.mock.calls[0]?.[0]).toEqual(expect.objectContaining(expected));
  });

  test.each([
    '?status=runing',
    '?status=running,bogus',
    '?status=running,',
    '?status=',
    '?limit=1.5',
    '?limit=abc',
    '?limit=-1',
    '?limit=201',
    '?offset=1.5',
    '?offset=-1',
  ])('refuses the dashboard query %s', async query => {
    const { app } = makeApp();
    expect((await app.request(`/api/dashboard/runs${query}`)).status).toBe(400);
    expect(mockListDashboardRuns).not.toHaveBeenCalled();
  });

  test.each(['after', 'before', 'endedAfter'])(
    'refuses a dashboard %s that is not a date',
    async field => {
      const { app } = makeApp();
      const response = await app.request(`/api/dashboard/runs?${field}=yesterday`);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: expect.stringMatching(new RegExp(`^${field}: must be an ISO date`)),
      });
      expect(mockListDashboardRuns).not.toHaveBeenCalled();
    }
  );

  test('returns 500 when DB throws', async () => {
    mockListDashboardRuns.mockImplementationOnce(async () => {
      throw new Error('query timeout');
    });

    const { app } = makeApp();
    const response = await app.request('/api/dashboard/runs');
    expect(response.status).toBe(500);
  });
});

describe('GET /api/workflows/runs/:runId adoption lineage', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockGetWorkflowRun.mockImplementation(async () => null);
  });

  test('includes adopted_by forward links oldest-first when later runs adopted this run', async () => {
    const { mockFindAdoptingRuns } = await import('../test/api-workflow-runs-harness');
    mockGetWorkflowRun.mockResolvedValueOnce({
      ...MOCK_COMPLETED_RUN,
      id: 'run-plan-1',
      adopted_from_run_id: null,
    });
    mockListWorkflowEvents.mockResolvedValueOnce([]);
    const olderStart = new Date('2026-11-28T10:00:00.000Z');
    const newerStart = new Date('2026-11-28T11:00:00.000Z');
    // findAdoptingRuns returns newest-first; route must project documented oldest-first order.
    mockFindAdoptingRuns.mockResolvedValueOnce([
      {
        ...MOCK_COMPLETED_RUN,
        id: 'run-plan-3',
        workflow_name: 'archon-plan',
        status: 'running',
        started_at: newerStart,
      },
      {
        ...MOCK_COMPLETED_RUN,
        id: 'run-plan-2',
        workflow_name: 'archon-plan',
        status: 'completed',
        started_at: olderStart,
      },
    ]);

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-plan-1');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      run: { adopted_from_run_id: string | null; adopted_by: string[] };
    };
    expect(body.run.adopted_from_run_id).toBeNull();
    expect(body.run.adopted_by).toEqual(['run-plan-2', 'run-plan-3']);
  });

  test('keeps supersessions and other projects out of adoption links', async () => {
    const { mockFindAdoptingRuns } = await import('../test/api-workflow-runs-harness');
    mockGetWorkflowRun.mockResolvedValueOnce(MOCK_COMPLETED_RUN);
    mockListWorkflowEvents.mockResolvedValueOnce([]);
    mockFindAdoptingRuns.mockResolvedValueOnce([
      {
        ...MOCK_COMPLETED_RUN,
        id: 'run-adopted',
        metadata: { continuation: { mode: 'adopt' } },
      },
      {
        ...MOCK_COMPLETED_RUN,
        id: 'run-superseded',
        metadata: { continuation: { mode: 'supersede' } },
      },
      {
        ...MOCK_COMPLETED_RUN,
        id: 'run-other-project',
        codebase_id: 'other-project',
        metadata: { continuation: { mode: 'adopt' } },
      },
    ]);

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-1');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { run: { adopted_by: string[] } };
    expect(body.run.adopted_by).toEqual(['run-adopted']);
  });

  test('projects a same-project adoption predecessor as continued_from_run_id', async () => {
    const { mockFindAdoptingRuns } = await import('../test/api-workflow-runs-harness');
    const current = {
      ...MOCK_COMPLETED_RUN,
      id: 'run-child',
      codebase_id: 'project-1',
      adopted_from_run_id: 'run-parent',
      metadata: { continuation: { mode: 'adopt' } },
    };
    mockGetWorkflowRun.mockImplementation(async id =>
      id === 'run-child'
        ? current
        : { ...MOCK_COMPLETED_RUN, id: 'run-parent', codebase_id: 'project-1' }
    );
    mockListWorkflowEvents.mockResolvedValueOnce([]);
    mockFindAdoptingRuns.mockResolvedValueOnce([]);

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-child');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { run: { continued_from_run_id: string | null } };
    expect(body.run.continued_from_run_id).toBe('run-parent');
  });

  test.each(['supersede', 'other-project'] as const)(
    'does not project %s as a same-project adoption predecessor',
    async kind => {
      const { mockFindAdoptingRuns } = await import('../test/api-workflow-runs-harness');
      const current = {
        ...MOCK_COMPLETED_RUN,
        id: 'run-child',
        codebase_id: 'project-1',
        adopted_from_run_id: 'run-parent',
        metadata: { continuation: { mode: kind === 'supersede' ? 'supersede' : 'adopt' } },
      };
      mockGetWorkflowRun.mockImplementation(async id =>
        id === 'run-child'
          ? current
          : { ...MOCK_COMPLETED_RUN, id: 'run-parent', codebase_id: 'project-2' }
      );
      mockListWorkflowEvents.mockResolvedValueOnce([]);
      mockFindAdoptingRuns.mockResolvedValueOnce([]);
      mockGetWorkflowRun.mockClear();

      const { app } = makeApp();
      const response = await app.request('/api/workflows/runs/run-child');
      expect(response.status).toBe(200);
      const body = (await response.json()) as { run: { continued_from_run_id: string | null } };
      expect(body.run.continued_from_run_id).toBeNull();
      if (kind === 'supersede') {
        expect(mockGetWorkflowRun).toHaveBeenCalledWith('run-child');
        expect(mockGetWorkflowRun).not.toHaveBeenCalledWith('run-parent');
      }
    }
  );

  test('returns no lineage when the run has no project', async () => {
    const { mockFindAdoptingRuns } = await import('../test/api-workflow-runs-harness');
    const current = {
      ...MOCK_COMPLETED_RUN,
      id: 'run-child',
      codebase_id: null,
      adopted_from_run_id: 'run-parent',
      metadata: { continuation: { mode: 'adopt' } },
    };
    mockGetWorkflowRun.mockImplementation(async id =>
      id === 'run-child' ? current : { ...MOCK_COMPLETED_RUN, id: 'run-parent', codebase_id: null }
    );
    mockListWorkflowEvents.mockResolvedValueOnce([]);
    mockFindAdoptingRuns.mockResolvedValueOnce([
      {
        ...MOCK_COMPLETED_RUN,
        id: 'run-adopter',
        codebase_id: null,
        metadata: { continuation: { mode: 'adopt' } },
      },
    ]);

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-child');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      run: { continued_from_run_id: string | null; adopted_by: string[] };
    };
    expect(body.run.continued_from_run_id).toBeNull();
    expect(body.run.adopted_by).toEqual([]);
    // The predecessor is never read: a null project proves no lineage by itself.
    expect(mockGetWorkflowRun).not.toHaveBeenCalledWith('run-parent');
  });
});

describe('GET /api/workflows/runs/:runId sub-runs', () => {
  test('names the runs it started, and still answers when they do not read', async () => {
    const { mockFindChildRuns } = await import('../test/api-workflow-runs-harness');
    const { app } = makeApp();
    const subRuns = async (): Promise<unknown> => {
      mockGetWorkflowRun.mockResolvedValueOnce(MOCK_COMPLETED_RUN);
      mockListWorkflowEvents.mockResolvedValueOnce([]);
      const response = await app.request('/api/workflows/runs/run-1');
      expect(response.status).toBe(200);
      return ((await response.json()) as { run: { sub_runs: unknown } }).run.sub_runs;
    };
    mockFindChildRuns.mockResolvedValueOnce([
      {
        ...MOCK_COMPLETED_RUN,
        id: 'part-run',
        workflow_name: 'part',
        metadata: { parent_node_id: 'parts', child_index: 0 },
      },
    ]);
    expect(await subRuns()).toEqual([
      { id: 'part-run', workflow: 'part', status: 'completed', nodeId: 'parts', index: 0 },
    ]);
    mockFindChildRuns.mockRejectedValueOnce(new Error('unreadable'));
    expect(await subRuns()).toBeNull();
  });
});

describe('removed run routes', () => {
  test('the by-worker lookup and single-run delete are not in the published API', async () => {
    const { app } = makeApp();
    const response = await app.request('/api/openapi.json');
    expect(response.status).toBe(200);
    const doc = (await response.json()) as ReturnType<typeof app.getOpenAPIDocument>;
    expect(doc.paths['/api/workflows/runs/by-worker/{platformId}']).toBeUndefined();
    const run = doc.paths['/api/workflows/runs/{runId}'];
    expect(run?.get).toBeDefined();
    expect(run?.delete).toBeUndefined();
  });

  test('a pause is answered only at /api/attention/answer, never by a run gate route', async () => {
    const { app } = makeApp();
    const doc = (await (await app.request('/api/openapi.json')).json()) as ReturnType<
      typeof app.getOpenAPIDocument
    >;
    for (const action of ['approve', 'reject', 'respond', 'answer'])
      expect(doc.paths[`/api/workflows/runs/{runId}/${action}`]).toBeUndefined();
    expect(doc.paths['/api/attention/answer']?.post).toBeDefined();
    const response = await app.request('/api/workflows/runs/run-1/approve', { method: 'POST' });
    expect(response.status).toBe(404);
  });
});
