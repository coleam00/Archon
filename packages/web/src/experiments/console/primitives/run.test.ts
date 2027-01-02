import { describe, test, expect } from 'bun:test';
import {
  projectPath,
  runDetailPath,
  runMessageConversationId,
  runPhaseStart,
  toDetailRun,
  toListedRun,
  type Run,
} from './run';
import {
  costReport,
  detailFixture,
  detailRun,
  listedRun,
  type ListedRun,
  withTokens,
} from './run.test-fixtures';
import { operatorPauseHint, runStatusLabel } from '../lib/run-status';

describe('runDetailPath', () => {
  test('uses the projectless route for unassigned runs, encoding the run id', () => {
    expect(runDetailPath({ id: 'r 1', projectId: null })).toBe('/console/r/r%201');
  });

  test('nests a project run under its project, encoding both ids', () => {
    expect(runDetailPath({ id: 'r 1', projectId: 'a/b' })).toBe('/console/p/a%2Fb/r/r%201');
  });
});

test('projectPath builds the project root and its views, encoding the project id', () => {
  expect(projectPath('project-1')).toBe('/console/p/project-1');
  expect(projectPath('project-1', 'board')).toBe('/console/p/project-1/board');
  expect(projectPath('a/b', 'board')).toBe('/console/p/a%2Fb/board');
});

describe('a run read from the server — provenance', () => {
  test('preserves the assigned project for project-scoped routing', () => {
    const run = toListedRun(
      listedRun({
        id: 'run-1',
        workflow_name: 'implement',
        status: 'running',
        codebase_id: 'project-1',
      })
    );

    expect(run.projectId).toBe('project-1');
    expect(runDetailPath(run)).toBe('/console/p/project-1/r/run-1');
  });

  test('keeps every parallel active node', () => {
    const parallel = toListedRun(
      listedRun({
        id: 'r-parallel',
        workflow_name: 'implement',
        status: 'running',
        active_nodes: ['parallel-a', 'parallel-b'],
      })
    );

    expect(parallel.activeNodes).toEqual(['parallel-a', 'parallel-b']);
  });

  test('the run page, which sends no active nodes, has an empty active state', () => {
    const detail = toDetailRun(detailRun({ status: 'running' }));

    expect(detail.activeNodes).toEqual([]);
  });

  test('shows the outcome the server says to show, whatever the stored ones are', () => {
    const stored = { outcome: 'succeeded', completed_outcome: 'failed' } as const;
    const run = toListedRun(listedRun({ ...stored, displayed_outcome: 'built' }));
    const none = toListedRun(listedRun({ ...stored, displayed_outcome: null }));

    expect(run.outcome).toBe('built');
    expect(none.outcome).toBeNull();
  });

  test('userMessage passes through', () => {
    const r = toListedRun(listedRun({ user_message: 'summarise PRs' }));
    expect(r.userMessage).toBe('summarise PRs');
  });

  test('origin is the recorded platform_type, or null when none was recorded', () => {
    const r = toListedRun(
      listedRun({ id: 'r1', workflow_name: 'plan', status: 'running', platform_type: 'matrix' })
    );
    expect(r.origin).toBe('matrix');
    expect(
      toListedRun(listedRun({ id: 'r2', workflow_name: 'plan', status: 'running' })).origin
    ).toBeNull();
  });

  test("normalizes the transient 'pending' status to running", () => {
    const r = toListedRun(listedRun({ id: 'r1', workflow_name: 'plan', status: 'pending' }));
    expect(r.status).toBe('running');
  });
});

describe('runPhaseStart', () => {
  test('a resumed run is measured from its resume, a first-phase run from its creation', () => {
    const first = toListedRun(listedRun({ status: 'failed', started_at: '2026-06-05T10:00:00Z' }));
    expect(runPhaseStart(first)).toBe('2026-06-05T10:00:00Z');
    const resumed = toListedRun(
      listedRun({
        id: 'r',
        workflow_name: 'w',
        status: 'failed',
        started_at: '2026-06-05T10:00:00Z',
        active_phase_started_at: '2026-06-05T10:20:00Z',
      })
    );
    expect(runPhaseStart(resumed)).toBe('2026-06-05T10:20:00Z');
  });
});

describe('runMessageConversationId', () => {
  test('CLI run: uses conversationPlatformId (unchanged behavior)', () => {
    const r = toDetailRun(
      detailRun({
        id: 'r1',
        workflow_name: 'plan',
        status: 'completed',
        conversation_platform_id: 'cli-1776237248436-q61o4h',
      })
    );
    expect(runMessageConversationId(r)).toBe('cli-1776237248436-q61o4h');
  });

  test('chat-dispatched run: falls back to the worker conversation (#2048)', () => {
    const r = toDetailRun(
      detailRun({
        id: 'r1',
        workflow_name: 'plan',
        status: 'completed',
        conversation_platform_id: null,
        worker_platform_id: 'web-worker-1784559376043-8p44vw',
      })
    );
    expect(runMessageConversationId(r)).toBe('web-worker-1784559376043-8p44vw');
  });

  test('prefers conversationPlatformId when both are present', () => {
    const r = toDetailRun(
      detailRun({
        id: 'r1',
        workflow_name: 'plan',
        status: 'completed',
        conversation_platform_id: 'cli-abc',
        worker_platform_id: 'web-worker-xyz',
      })
    );
    expect(runMessageConversationId(r)).toBe('cli-abc');
  });

  test('list-sourced row (neither field) → null, message fetching stays off', () => {
    const r = toListedRun(listedRun({ id: 'r1', workflow_name: 'plan', status: 'running' }));
    expect(runMessageConversationId(r)).toBeNull();
  });

  test('not-yet-loaded run (undefined) → null', () => {
    expect(runMessageConversationId(undefined)).toBeNull();
  });
});

describe('a run read from the server — cost', () => {
  /** A run that was resumed, with the total it stored when it last stopped. */
  const row = (status: ListedRun['status'], totalCost: unknown) => {
    const metadata: ListedRun['metadata'] = {};
    Object.assign(metadata, { total_cost_usd: totalCost });
    return {
      id: 'r1',
      workflow_name: 'plan',
      status,
      metadata,
      active_phase_started_at: '2026-06-05T10:05:00Z',
    };
  };

  test.each([
    ['completed', 1.5],
    ['completed', 0],
    ['failed', 1.5],
    ['cancelled', 1.5],
    ['paused', 1.5],
  ] as const)('a %s list row has its stored total of %p', (status, usd) => {
    expect(toListedRun(listedRun(row(status, usd))).cost).toEqual({
      usd,
      certainty: 'may_be_partial',
    });
  });

  test.each(['running', 'pending'] as const)(
    'a %s list row has no cost: its stored total is from an earlier stop',
    status => {
      expect(toListedRun(listedRun(row(status, 1))).cost).toBeNull();
    }
  );

  test.each(['free', null, -1, Number.NaN, Infinity])(
    'cost is null for missing or invalid total_cost_usd %s',
    totalCost => {
      expect(toListedRun(listedRun(row('completed', totalCost))).cost).toBeNull();
    }
  );

  test.each([
    {
      name: 'a resumed run that still runs',
      status: 'running',
      usd: 3,
      state: 'unknown',
      gaps: [{ reason: 'history_absent' }, { reason: 'run_not_ended' }],
      cost: { usd: 3, certainty: 'not_final' },
    },
    {
      name: 'an ended run whose steps all recorded a cost',
      status: 'completed',
      usd: 3,
      state: 'complete',
      gaps: [],
      cost: { usd: 3, certainty: 'complete' },
    },
    {
      name: 'an ended run with no AI step',
      status: 'completed',
      usd: 0,
      state: 'not_applicable',
      gaps: [],
      cost: { usd: 0, certainty: 'complete' },
    },
    {
      name: 'an ended run with a step that recorded no cost',
      status: 'completed',
      usd: 3,
      state: 'partial',
      gaps: [{ path: 'review', reason: 'not_reported' }],
      cost: { usd: 3, certainty: 'may_be_partial' },
    },
    {
      name: 'a run whose report knows no cost',
      status: 'completed',
      usd: null,
      state: 'unknown',
      gaps: [{ reason: 'total_unavailable' }],
      cost: 'not_reported',
    },
    {
      name: 'a run cancelled before any step ran',
      status: 'cancelled',
      usd: null,
      state: 'unknown',
      gaps: [{ reason: 'history_absent' }, { reason: 'total_unavailable' }],
      cost: null,
    },
    {
      name: 'a run that still runs and has no cost yet',
      status: 'running',
      usd: null,
      state: 'unknown',
      gaps: [{ reason: 'run_not_ended' }],
      cost: null,
    },
  ] as const)(
    'the detail of $name shows its report, not its stored total',
    ({ status, usd, state, gaps, cost }) => {
      expect(
        toDetailRun(detailRun({ ...row(status, 1), usage: costReport(usd, state, gaps) })).cost
      ).toEqual(cost);
    }
  );
});

describe('a run read from the server — tokens', () => {
  const noCost = costReport(null, 'unknown', [{ path: 'plan', reason: 'unsupported' }]);
  const counts = { input: 1_200_000, output: 30_000 };
  const notEnded = [{ reason: 'run_not_ended' }] as const;

  test.each([
    {
      name: 'an ended run that knows its tokens and no cost',
      status: 'completed',
      usage: withTokens(noCost, counts, 'complete'),
      cost: 'not_reported',
      tokens: { ...counts, certainty: 'complete' },
    },
    {
      name: 'an ended run without a token total',
      status: 'completed',
      usage: withTokens(noCost, null, 'unknown', [{ path: 'plan', reason: 'incomplete' }]),
      cost: 'not_reported',
      tokens: 'not_reported',
    },
    {
      name: 'a run that still runs and has no figures yet',
      status: 'running',
      usage: withTokens(costReport(null, 'unknown', notEnded), null, 'unknown', notEnded),
      cost: null,
      tokens: null,
    },
  ] as const)('$name', ({ status, usage, cost, tokens }) => {
    expect(toDetailRun(detailRun({ status, usage }))).toMatchObject({ cost, tokens });
  });

  test('a list row has none, and says nothing of a cost it does not store', () => {
    expect(toListedRun(listedRun())).toMatchObject({ cost: null, tokens: null });
  });
});

describe('a run read from the server — operator pause', () => {
  test('a wait left beside an operator pause does not show', () => {
    const r = toListedRun(
      listedRun({
        id: 'r1',
        workflow_name: 'review',
        status: 'paused',
        operator_pause: {
          state: 'paused',
          requested: {
            by: null,
            byProof: null,
            via: 'cli',
            at: '2026-10-05T10:00:00Z',
            fromRun: null,
          },
          pausedAt: '2026-10-05T10:01:00Z',
          who: 'cli',
        },
        metadata: {
          wait: {
            owner: 'node',
            kind: 'time',
            nodeId: 'w',
            waitingSince: '2026-10-05T09:00:00Z',
            resumeAt: '2026-10-05T11:00:00Z',
          },
        },
      })
    );
    expect(r.wait).toBeNull();
  });
});

describe('a run read from the server — durable wait', () => {
  type RawWait = NonNullable<ListedRun['metadata']['wait']>;
  type NormalizedWait = NonNullable<Run['wait']>;

  const waitingSince = '2026-08-25T09:00:00.000Z';
  const resumeAt = '2026-08-25T10:00:00.000Z';
  const cases: Array<{
    name: string;
    wait: RawWait;
    expected: NormalizedWait;
    attention?: ListedRun['attention'];
    label: string;
  }> = [
    {
      name: 'node time',
      wait: { owner: 'node', nodeId: 'delay', kind: 'time', waitingSince, resumeAt },
      expected: { nodeId: 'delay', kind: 'time', waitingSince, resumeAt },
      label: 'Waiting until scheduled time',
    },
    {
      name: 'node event',
      wait: {
        owner: 'node',
        nodeId: 'checks',
        kind: 'event',
        waitingSince,
        resumeAt,
        event: 'checks.complete',
        signaledAt: resumeAt,
        payload: { conclusion: 'success' },
      },
      expected: {
        nodeId: 'checks',
        kind: 'event',
        waitingSince,
        resumeAt,
        event: 'checks.complete',
        signaledAt: resumeAt,
        payload: { conclusion: 'success' },
      },
      label: 'Waiting for event',
    },
    {
      name: 'node attention',
      wait: {
        owner: 'node',
        nodeId: 'rerun-ci',
        kind: 'attention',
        waitingSince,
        message: 'Re-run CI, then resume.',
      },
      expected: {
        nodeId: 'rerun-ci',
        kind: 'attention',
        waitingSince,
        message: 'Re-run CI, then resume.',
      },
      attention: {
        kind: 'attention',
        runId: 'r1',
        nodeId: 'rerun-ci',
        message: 'Re-run CI, then resume.',
        occurrence: 'p-rerun',
        ref: 'r1:p-rerun',
        form: 'message',
        options: [],
      },
      label: 'Waiting for action',
    },
    {
      // The server asks nothing of an answered wait; it waits for a host to continue it.
      name: 'node attention answered',
      wait: {
        owner: 'node',
        nodeId: 'rerun-ci',
        kind: 'attention',
        waitingSince,
        message: 'Re-run CI, then resume.',
        answer: { decision: 'a', text: '' },
      },
      expected: {
        nodeId: 'rerun-ci',
        kind: 'attention',
        waitingSince,
        message: 'Re-run CI, then resume.',
        answer: { decision: 'a', text: '' },
      },
      label: 'Answered',
    },
    {
      // Kept after a bare resume or a source release: nothing asks, and nothing was answered.
      name: 'node attention unanswered without server attention',
      wait: {
        owner: 'node',
        nodeId: 'rerun-ci',
        kind: 'attention',
        waitingSince,
        message: 'Re-run CI, then resume.',
      },
      expected: {
        nodeId: 'rerun-ci',
        kind: 'attention',
        waitingSince,
        message: 'Re-run CI, then resume.',
      },
      label: 'Paused',
    },
    {
      name: 'node usage limit',
      wait: {
        owner: 'node',
        nodeId: 'implement',
        kind: 'quota',
        pauseId: 'limit-1',
        waitingSince,
        resumeAt,
      },
      expected: {
        nodeId: 'implement',
        kind: 'quota',
        pauseId: 'limit-1',
        waitingSince,
        resumeAt,
      },
      label: 'Waiting for provider limit',
    },
    {
      name: 'node blocked on sub-runs',
      wait: {
        owner: 'node',
        nodeId: 'work',
        kind: 'children',
        pauseId: 'children-1',
        waitingSince,
        childRunIds: ['kid-1', 'kid-2'],
      },
      expected: {
        nodeId: 'work',
        kind: 'children',
        pauseId: 'children-1',
        waitingSince,
        childRunIds: ['kid-1', 'kid-2'],
      },
      label: 'Waiting on sub-runs',
    },
    {
      name: 'loop-group attention',
      wait: {
        owner: 'loop_group',
        nodeId: 'recover-ci',
        bodyWaitId: 'pause',
        iteration: 14,
        sessionId: null,
        sessionProvider: null,
        kind: 'attention',
        waitingSince,
        message: 'Re-run CI, then resume.',
      },
      expected: {
        nodeId: 'recover-ci.pause',
        loopPath: [{ groupId: 'recover-ci', iteration: 14 }],
        kind: 'attention',
        waitingSince,
        message: 'Re-run CI, then resume.',
      },
      attention: {
        kind: 'attention',
        runId: 'r1',
        nodeId: 'recover-ci.pause',
        message: 'Re-run CI, then resume.',
        occurrence: 'p-recover',
        ref: 'r1:p-recover',
        form: 'message',
        options: [],
      },
      label: 'Waiting for action',
    },
  ];

  for (const waitCase of cases) {
    test(`normalizes ${waitCase.name} from the generated wait contract`, () => {
      const r = toListedRun(
        listedRun({
          id: 'r1',
          workflow_name: 'durable-wait',
          status: 'paused',
          metadata: { wait: waitCase.wait },
          attention: waitCase.attention ?? null,
        })
      );

      expect(r.wait).toEqual(waitCase.expected);
      expect(runStatusLabel(r)).toBe(waitCase.label);
    });
  }
});

test('an operator pause reads as one, not as a wait for approval', () => {
  const requested = {
    by: null,
    byProof: null,
    via: 'cli',
    at: '2026-08-25T09:00:00.000Z',
    fromRun: null,
  };
  const r = toListedRun(
    listedRun({
      id: 'r1',
      workflow_name: 'durable-wait',
      status: 'paused',
      operator_pause: {
        state: 'paused',
        requested,
        who: 'cli',
        pausedAt: '2026-08-25T09:01:00.000Z',
      },
      attention: null,
    })
  );
  expect(runStatusLabel(r)).toBe('Paused by operator');
});

test('an operator pause names who the server says asked, and how to resume once paused', () => {
  const hint = (state: 'requested' | 'paused'): string | null =>
    operatorPauseHint(
      toListedRun(
        listedRun({
          id: 'r1',
          workflow_name: 'deliver',
          status: state === 'paused' ? 'paused' : 'running',
          operator_pause: {
            state,
            requested: {
              by: { declared: 'alice' },
              byProof: 'token',
              via: 'cli',
              at: '2026-08-25T09:00:00.000Z',
              fromRun: null,
            },
            pausedAt: state === 'paused' ? '2026-08-25T09:01:00.000Z' : null,
            who: 'the served name',
          },
        })
      )
    );
  const resume = 'archon workflow resume --run r1';
  expect(hint('requested')).toContain('the served name');
  expect(hint('requested')).not.toContain(resume);
  expect(hint('paused')).toContain('the served name');
  expect(hint('paused')).toContain(resume);
});

describe('stop reason', () => {
  // Typed against the generated metadata contract, so a test cannot assert on a stop
  // reason the API could never return.
  const interrupted = (stopReason: ListedRun['metadata']['stop_reason']): Run =>
    toListedRun(
      listedRun({
        id: 'r1',
        workflow_name: 'implement',
        status: 'failed',
        metadata: {
          error: 'Process terminated (SIGINT)',
          ...(stopReason === undefined ? {} : { stop_reason: stopReason }),
        },
      })
    );

  // A signal stop is the one failure the operator caused on purpose, and the run is still
  // resumable — labelling it `Failed` is what sends them looking for a bug (#3479).
  test('labels a signal stop Interrupted, naming the signal', () => {
    expect(runStatusLabel(interrupted({ reason: 'process_terminated', signal: 'SIGINT' }))).toBe(
      'Interrupted (SIGINT)'
    );
    expect(runStatusLabel(interrupted({ reason: 'process_terminated' }))).toBe('Interrupted');
  });

  test('a genuine execution failure keeps saying Failed', () => {
    expect(runStatusLabel(interrupted({ reason: 'node_error' }))).toBe('Failed');
    expect(runStatusLabel(interrupted(undefined))).toBe('Failed');
  });
});

describe('a cancelled run', () => {
  const cancelled = (metadata: ListedRun['metadata']): Run =>
    toListedRun(listedRun({ id: 'r1', workflow_name: 'implement', status: 'cancelled', metadata }));
  const endedByStop = { cancelled_by_node: { node_id: 'stop', reason: 'nothing to ship' } };

  test('ended by its own cancel node carries the node and its reason; one the operator cancelled carries none', () => {
    expect(cancelled(endedByStop).cancelledByNode).toEqual({
      nodeId: 'stop',
      reason: 'nothing to ship',
    });
    expect(cancelled({}).cancelledByNode).toBeNull();
  });

  test('ended by its own cancel node is labelled Ended by the workflow', () => {
    expect(runStatusLabel(cancelled(endedByStop))).toBe('Ended by the workflow');
  });

  test('cancelled by the operator keeps saying Cancelled', () => {
    expect(runStatusLabel(cancelled({}))).toBe('Cancelled');
  });
});

describe('a run read from the server — terminal record', () => {
  test('preserves the full record and authored value without flattening', () => {
    expect(toDetailRun(detailFixture.run)).toHaveProperty(
      'terminalRecord',
      detailFixture.run.terminal_record
    );
  });
});

test('running advisories are normalized through API metadata and disappear for terminal rows', () => {
  const now = Date.now();
  const call = {
    streamId: 's',
    nodeId: 'node',
    provider: 'codex',
    toolCallId: 'call',
    name: 'bash',
    startedAt: new Date(now - 3 * 60 * 60_000).toISOString(),
    lastProgressAt: new Date(now - 3 * 60 * 60_000).toISOString(),
    raisedAt: new Date(now - 2.5 * 60 * 60_000).toISOString(),
    thresholdMs: 1800000,
  };
  const metadata = { tool_call_attention: [call] };
  const live = toListedRun(
    listedRun({ id: 'live', workflow_name: 'work', status: 'running', metadata })
  );
  expect(live.toolCallAttention).toEqual([call]);
  expect(runStatusLabel(live)).toBe('Running · stalled');
  // Other activity of the run does not undo a stall: the attention list still holds it.
  expect(runStatusLabel({ ...live, lastActivityAt: new Date(now).toISOString() })).toBe(
    'Running · stalled'
  );
  expect(runStatusLabel({ ...live, ownerObservation: 'unknown' })).toBe('Running · stalled');
  // The list shows a gone owner in place of the stall it left.
  expect(runStatusLabel({ ...live, ownerObservation: 'unreachable' })).toBe(
    'Running · owner not answering'
  );
  // No process is left to carry out a requested pause either.
  const requested = {
    by: null,
    byProof: null,
    via: 'cli',
    at: new Date(now).toISOString(),
    fromRun: null,
  };
  expect(
    runStatusLabel({
      ...live,
      ownerObservation: 'unreachable',
      operatorPause: { state: 'requested', requested, who: 'cli', pausedAt: null },
    })
  ).toBe('Running · owner not answering');
  expect(
    toListedRun(listedRun({ id: 'done', workflow_name: 'work', status: 'completed', metadata }))
      .toolCallAttention
  ).toEqual([]);
});

describe('a run waiting to start', () => {
  // A pending run is kept with the active runs, and says it has not started rather than Running.
  test('reads Waiting to start, in a waiting tone, and is not live', async () => {
    const { isRunLive, runTone } = await import('../lib/run-status');
    const run = toListedRun(listedRun({ id: 'p', workflow_name: 'build', status: 'pending' }));
    expect(run.status).toBe('running');
    expect(runStatusLabel(run)).toBe('Waiting to start');
    expect(runTone(run)).toBe('paused');
    expect(isRunLive(run)).toBe(false);
    const started = toListedRun(listedRun({ id: 'r', workflow_name: 'build', status: 'running' }));
    expect(runStatusLabel(started)).toBe('Running');
  });

  // A setup that has begun has its own words, and is still not running work.
  test.each(['starting', 'unknown', 'unowned'] as const)(
    'with an executor the server finds %s, it is never live',
    async state => {
      const { isBeingSetUp, isRunLive, statusLabel } = await import('../lib/run-status');
      const awaiting_execution = { requestId: 'p', hostId: 'mini', state, executor: null };
      const run = toListedRun(
        listedRun({ id: 'p', workflow_name: 'build', status: 'pending', awaiting_execution })
      );
      expect(isBeingSetUp(run)).toBe(state !== 'unowned');
      expect(runStatusLabel(run) === statusLabel.pending).toBe(state === 'unowned');
      expect(isRunLive(run)).toBe(false);
    }
  );

  // A cancelled or failed start may keep the record; only a pending run's counts.
  test('reads what it waits for only while it is pending', () => {
    const startWait = { kind: 'checkout' as const, heldBy: 'h', since: '2026-12-07T00:00:00.000Z' };
    const metadata = { start_wait: startWait };
    expect(
      toListedRun(listedRun({ id: 'p', workflow_name: 'b', status: 'pending', metadata })).startWait
    ).toEqual(startWait);
    expect(
      toListedRun(listedRun({ id: 'c', workflow_name: 'b', status: 'cancelled', metadata }))
        .startWait
    ).toBeNull();
  });
});
