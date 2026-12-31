import { describe, test, expect } from 'bun:test';
import { projectPath, toRun, runDetailPath, runMessageConversationId, runPhaseStart } from './run';
import { costReport, detailFixture } from './run.test-fixtures';
import { runStatusLabel } from '../lib/run-status';

type Raw = Parameters<typeof toRun>[0];

function raw(
  over: Partial<Raw> & { id: string; workflow_name: string; status: Raw['status'] }
): Raw {
  return {
    codebase_id: null,
    started_at: '2026-06-05T10:00:00Z',
    ...over,
  };
}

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

describe('toRun — provenance', () => {
  test('preserves the assigned project for project-scoped routing', () => {
    const run = toRun(
      raw({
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
    const parallel = toRun(
      raw({
        id: 'r-parallel',
        workflow_name: 'implement',
        status: 'running',
        active_nodes: ['parallel-a', 'parallel-b'],
      })
    );

    expect(parallel.activeNodes).toEqual(['parallel-a', 'parallel-b']);
  });

  test('detail responses without active_nodes normalize to empty active state', () => {
    const detail = toRun(raw({ id: 'r-detail', workflow_name: 'plan', status: 'running' }));

    expect(detail.activeNodes).toEqual([]);
  });

  test('shows the outcome a run completed with, in either form', () => {
    const named = toRun(
      raw({ id: 'r0', workflow_name: 'build', status: 'completed', completed_outcome: 'built' })
    );
    const boolean = toRun(
      raw({
        id: 'r1',
        workflow_name: 'review',
        status: 'completed',
        outcome: 'failed',
        completed_outcome: 'failed',
      })
    );

    expect(named.outcome).toBe('built');
    expect(boolean.outcome).toBe('failed');
  });

  test("shows an older binary's outcome only on a completed run", () => {
    const completed = toRun(
      raw({ id: 'r0', workflow_name: 'review', status: 'completed', outcome: 'succeeded' })
    );
    const paused = toRun(
      raw({ id: 'r1', workflow_name: 'review', status: 'paused', outcome: 'succeeded' })
    );

    expect(completed.outcome).toBe('succeeded');
    expect(paused.outcome).toBeNull();
  });

  test('normalizes an absent authored outcome to null', () => {
    const r = toRun(raw({ id: 'r1', workflow_name: 'plan', status: 'completed' }));
    expect(r.outcome).toBeNull();
  });

  test('userMessage passes through, and is empty when absent', () => {
    const r = toRun(
      raw({ id: 'r1', workflow_name: 'plan', status: 'running', user_message: 'summarise PRs' })
    );
    expect(r.userMessage).toBe('summarise PRs');
    expect(toRun(raw({ id: 'r2', workflow_name: 'plan', status: 'running' })).userMessage).toBe('');
  });

  test('origin is the recorded platform_type, or null when none was recorded', () => {
    const r = toRun(
      raw({ id: 'r1', workflow_name: 'plan', status: 'running', platform_type: 'matrix' })
    );
    expect(r.origin).toBe('matrix');
    expect(toRun(raw({ id: 'r2', workflow_name: 'plan', status: 'running' })).origin).toBeNull();
  });

  test("normalizes the transient 'pending' status to running", () => {
    const r = toRun(raw({ id: 'r1', workflow_name: 'plan', status: 'pending' }));
    expect(r.status).toBe('running');
  });
});

describe('runPhaseStart', () => {
  test('a resumed run is measured from its resume, a first-phase run from its creation', () => {
    const first = toRun(raw({ id: 'r', workflow_name: 'w', status: 'failed' }));
    expect(runPhaseStart(first)).toBe('2026-06-05T10:00:00Z');
    const resumed = toRun(
      raw({
        id: 'r',
        workflow_name: 'w',
        status: 'failed',
        active_phase_started_at: '2026-06-05T10:20:00Z',
      })
    );
    expect(runPhaseStart(resumed)).toBe('2026-06-05T10:20:00Z');
  });
});

describe('runMessageConversationId', () => {
  test('CLI run: uses conversationPlatformId (unchanged behavior)', () => {
    const r = toRun(
      raw({
        id: 'r1',
        workflow_name: 'plan',
        status: 'completed',
        conversation_platform_id: 'cli-1776237248436-q61o4h',
      })
    );
    expect(runMessageConversationId(r)).toBe('cli-1776237248436-q61o4h');
  });

  test('chat-dispatched run: falls back to the worker conversation (#2048)', () => {
    const r = toRun(
      raw({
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
    const r = toRun(
      raw({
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
    const r = toRun(raw({ id: 'r1', workflow_name: 'plan', status: 'running' }));
    expect(runMessageConversationId(r)).toBeNull();
  });

  test('not-yet-loaded run (undefined) → null', () => {
    expect(runMessageConversationId(undefined)).toBeNull();
  });
});

describe('toRun — cost', () => {
  /** A run that was resumed, with the total it stored when it last stopped. */
  const row = (status: Raw['status'], totalCost: unknown) => {
    const metadata: NonNullable<Raw['metadata']> = {};
    Object.assign(metadata, { total_cost_usd: totalCost });
    return raw({
      id: 'r1',
      workflow_name: 'plan',
      status,
      metadata,
      active_phase_started_at: '2026-06-05T10:05:00Z',
    });
  };

  test.each([
    ['completed', 1.5],
    ['completed', 0],
    ['failed', 1.5],
    ['cancelled', 1.5],
    ['paused', 1.5],
  ] as const)('a %s list row has its stored total of %p', (status, usd) => {
    expect(toRun(row(status, usd)).cost).toEqual({ usd, certainty: 'may_be_partial' });
  });

  test.each(['running', 'pending'] as const)(
    'a %s list row has no cost: its stored total is from an earlier stop',
    status => {
      expect(toRun(row(status, 1)).cost).toBeNull();
    }
  );

  test.each(['free', null, -1, Number.NaN, Infinity])(
    'cost is null for missing or invalid total_cost_usd %s',
    totalCost => {
      expect(toRun(row('completed', totalCost)).cost).toBeNull();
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
      cost: null,
    },
  ] as const)(
    'the detail of $name shows its report, not its stored total',
    ({ status, usd, state, gaps, cost }) => {
      expect(toRun({ ...row(status, 1), usage: costReport(usd, state, gaps) }).cost).toEqual(cost);
    }
  );
});

describe('toRun — operator pause', () => {
  test('a wait left beside an operator pause does not show', () => {
    const r = toRun(
      raw({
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

describe('toRun — durable wait', () => {
  type RawWait = NonNullable<NonNullable<Raw['metadata']>['wait']>;
  type NormalizedWait = NonNullable<ReturnType<typeof toRun>['wait']>;

  const waitingSince = '2026-08-25T09:00:00.000Z';
  const resumeAt = '2026-08-25T10:00:00.000Z';
  const cases: Array<{
    name: string;
    wait: RawWait;
    expected: NormalizedWait;
    attention?: Raw['attention'];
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
      label: 'Answered, continuing',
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
      const r = toRun(
        raw({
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
  const r = toRun(
    raw({
      id: 'r1',
      workflow_name: 'durable-wait',
      status: 'paused',
      operator_pause: { state: 'paused', requested, pausedAt: '2026-08-25T09:01:00.000Z' },
      attention: null,
    })
  );
  expect(runStatusLabel(r)).toBe('Paused by operator');
});

describe('stop reason', () => {
  // Typed against the generated metadata contract, so a test cannot assert on a stop
  // reason the API could never return.
  const interrupted = (
    stopReason: NonNullable<Raw['metadata']>['stop_reason']
  ): ReturnType<typeof toRun> =>
    toRun(
      raw({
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
  const cancelled = (metadata: NonNullable<Raw['metadata']>): ReturnType<typeof toRun> =>
    toRun(raw({ id: 'r1', workflow_name: 'implement', status: 'cancelled', metadata }));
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

describe('toRun — terminal record', () => {
  test('preserves the full record and authored value without flattening', () => {
    expect(toRun(detailFixture.run)).toHaveProperty(
      'terminalRecord',
      detailFixture.run.terminal_record
    );
  });

  test('normalizes missing and null records to null', () => {
    expect(toRun(raw({ id: 'r1', workflow_name: 'plan', status: 'completed' }))).toHaveProperty(
      'terminalRecord',
      null
    );
    expect(toRun({ ...detailFixture.run, terminal_record: null })).toHaveProperty(
      'terminalRecord',
      null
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
  const live = toRun(raw({ id: 'live', workflow_name: 'work', status: 'running', metadata }));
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
      operatorPause: { state: 'requested', requested, pausedAt: null },
    })
  ).toBe('Running · owner not answering');
  expect(
    toRun(raw({ id: 'done', workflow_name: 'work', status: 'completed', metadata }))
      .toolCallAttention
  ).toEqual([]);
});

describe('a run waiting to start', () => {
  // A pending run is kept with the active runs, and says it has not started rather than Running.
  test('reads Waiting to start, in a waiting tone, and is not live', async () => {
    const { isRunLive, runTone } = await import('../lib/run-status');
    const run = toRun(raw({ id: 'p', workflow_name: 'build', status: 'pending' }));
    expect(run.status).toBe('running');
    expect(runStatusLabel(run)).toBe('Waiting to start');
    expect(runTone(run)).toBe('paused');
    expect(isRunLive(run)).toBe(false);
    const started = toRun(raw({ id: 'r', workflow_name: 'build', status: 'running' }));
    expect(runStatusLabel(started)).toBe('Running');
  });

  // A cancelled or failed start may keep the record; only a pending run's counts.
  test('reads what it waits for only while it is pending', () => {
    const startWait = { kind: 'checkout' as const, heldBy: 'h', since: '2026-12-07T00:00:00.000Z' };
    const metadata = { start_wait: startWait };
    expect(
      toRun(raw({ id: 'p', workflow_name: 'b', status: 'pending', metadata })).startWait
    ).toEqual(startWait);
    expect(
      toRun(raw({ id: 'c', workflow_name: 'b', status: 'cancelled', metadata })).startWait
    ).toBeNull();
  });
});
