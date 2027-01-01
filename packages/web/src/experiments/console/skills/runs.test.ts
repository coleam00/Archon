import { afterEach, describe, expect, test } from 'bun:test';
import type { components } from '@/lib/api.generated';
import { attentionRun, detailFixture, listedRun } from '../primitives/run.test-fixtures';
import { toAttentionRun } from '../primitives/run';
import { HttpError } from '../lib/http';
import {
  abandonRun,
  cancelRun,
  fetchArtifact,
  getRun,
  getRunGraph,
  listRuns,
  listRunsNeedingAttention,
} from './runs';

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.window = originalWindow;
});

function respond(payload: unknown): void {
  globalThis.fetch = Object.assign(() => Promise.resolve(Response.json(payload)), {
    preconnect: originalFetch.preconnect,
  });
}

describe('run responses', () => {
  test('getRun preserves terminal returns, engine nodes and normalized events', async () => {
    respond(detailFixture);
    const detail = await getRun('run-1');
    expect(detail.run).toMatchObject({
      status: 'completed',
      outcome: 'failed',
      terminalRecord: detailFixture.run.terminal_record,
    });
    expect(detail.nodes).toEqual(detailFixture.run.nodes);
    expect(detail.events).toMatchObject([
      { id: 'event-1', runId: 'run-1', kind: 'node_transition', transition: 'completed' },
    ]);
  });

  test("getRunGraph reads the run's own graph and leaves out loop body nodes", async () => {
    const node = { blocks: [], fanOut: null, loopGroup: null };
    const graph: components['schemas']['WorkflowRunGraph'] = {
      nodes: [
        { ...node, id: 'sh', kind: 'bash', dependsOn: [] },
        { ...node, id: 'rounds', kind: 'loop_group', dependsOn: ['sh'] },
        { ...node, id: 'rounds.inner', kind: 'prompt', dependsOn: [], loopGroup: 'rounds' },
      ],
    };
    const requested: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        requested.push(String(input));
        return Response.json(graph);
      },
      { preconnect: originalFetch.preconnect }
    );
    expect(await getRunGraph('run-1')).toEqual([
      { id: 'sh', dependsOn: [], kind: 'bash' },
      { id: 'rounds', dependsOn: ['sh'], kind: 'loop_group' },
    ]);
    expect(requested).toEqual(['/api/workflows/runs/run-1/graph']);
  });

  test('listRuns retains dashboard enrichment without a terminal record', async () => {
    const progress: components['schemas']['RunProgress'] = {
      steps: [{ node_id: 'a', state: 'running' }],
      silent_by_design: false,
      last_observed_at: '2026-11-27T10:00:00.000Z',
      last_message: null,
      branch: 'archon/task-1',
      base_branch: 'dev',
    };
    const response: components['schemas']['DashboardRunsResponse'] = {
      runs: [
        listedRun({
          codebase_name: 'Archon',
          progress,
          item_key: 'crusader/crusader-engine#138',
          item_title: '#138 Tune the engine',
          platform_type: 'cli',
          active_nodes: ['a', 'b'],
        }),
      ],
      total: 1,
      counts: { all: 1, running: 0, completed: 1, failed: 0, cancelled: 0, pending: 0, paused: 0 },
    };
    const requested: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        requested.push(String(input));
        return Response.json(response);
      },
      { preconnect: originalFetch.preconnect }
    );
    const result = await listRuns();
    expect(requested).toEqual(['/api/dashboard/runs']);
    expect(result.runs[0]).toMatchObject({
      projectName: 'Archon',
      itemKey: 'crusader/crusader-engine#138',
      itemTitle: '#138 Tune the engine',
      progress,
      origin: 'cli',
      activeNodes: ['a', 'b'],
      workerPlatformId: null,
      terminalRecord: null,
    });
    expect(result.runs[0]?.suppliedInputs).toEqual({});
    expect(result.counts).toEqual(response.counts);
    expect(result.total).toBe(1);
  });
});

test('artifact bytes use a generated route with the complete encoded filename', async () => {
  globalThis.fetch = ((input: RequestInfo | URL) => {
    expect(input).toBe('/api/artifacts/run%2F1/nested%2Fa%20b%25.md');
    return Promise.resolve(new Response('# artifact\n'));
  }) as typeof fetch;
  expect(await fetchArtifact('run/1', 'nested/a b%.md')).toEqual({
    kind: 'text',
    text: '# artifact\n',
  });
});

test('a failed artifact read keeps its status and the server message with its whole detail', async () => {
  globalThis.window = { location: { origin: 'http://localhost' } } as Window & typeof globalThis;
  const detail = `${'x'.repeat(300)} DETAIL-TAIL`;
  globalThis.fetch = Object.assign(
    () => Promise.resolve(Response.json({ error: 'Artifact not found', detail }, { status: 404 })),
    { preconnect: originalFetch.preconnect }
  );
  const failure = await fetchArtifact('run-1', 'a.md').catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(HttpError);
  if (!(failure instanceof HttpError)) throw new Error('unreachable');
  expect(failure.status).toBe(404);
  expect(failure.message).toContain('Artifact not found');
  expect(failure.message).toContain('DETAIL-TAIL');
});

test('attention list refuses a count response instead of claiming an empty queue', async () => {
  respond({ counts: { by: 'project', counts: [] } });
  await expect(listRunsNeedingAttention()).rejects.toThrow('counts instead of runs');
});

test('attention list keeps asks no run holds apart from run items, with refusals', async () => {
  const base = { project: null, revision: 1, labels: {}, pausedAt: null, message: 'Keep it?' };
  const ask = {
    ...base,
    kind: 'ask',
    ref: 'ask:a1',
    item: { id: 'item-1', projectKey: 'acme', key: 'issues/7' },
    form: 'select',
    options: [{ id: 'keep', does: 'Keeps it.', cost: 'A flag.' }],
  };
  const held = {
    ...base,
    kind: 'ask',
    ref: 'run-1:pause-1',
    item: { id: 'item-2', projectKey: 'acme', key: 'issues/8' },
    run: { id: 'run-1' },
  };
  const row = attentionRun({ status: 'paused' });
  respond({
    runs: [row],
    items: [ask, held],
    answerRefusals: { 'ask:a1': 'No.' },
    lines: { 'ask:a1': ['Keep it?'] },
  });
  expect<unknown>(await listRunsNeedingAttention()).toEqual({
    askedAt: expect.any(Number),
    // The row names no item, as a sub-run's does not; the queue item does.
    runs: [{ ...toAttentionRun(row), itemKey: 'issues/8' }],
    stuck: [],
    asks: [ask],
    entries: [],
    answerRefusals: { 'ask:a1': 'No.' },
    itemIds: new Set(['item-1', 'item-2']),
    refs: new Set([ask.ref, 'run-1:pause-1']),
    degraded: [],
  });
});

test('attention list keeps a lost-owner item holder, which has no paused run row', async () => {
  const moves: components['schemas']['RunMove'][] = [
    { action: 'abandon', via: 'server', command: 'archon workflow abandon --run holder-1' },
  ];
  const items: components['schemas']['RunsNeedingAttentionResponse']['items'] = [
    {
      kind: 'owner_lost',
      ref: 'holder-1',
      project: { key: 'p', codebaseId: 'cb-1', name: 'demo' },
      item: { id: 'i-1', projectKey: 'p', key: 'issue-1' },
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      run: {
        id: 'holder-1',
        workflow: 'build',
        parentRunId: null,
        fanOut: null,
        context: { artifactsDir: null, transcript: null, workingPath: null, branch: null },
      },
      observedStatus: 'running',
      cause: 'running but its owner is gone',
      moves,
    },
  ];
  respond({ runs: [], items, answerRefusals: {}, lines: {} });
  expect((await listRunsNeedingAttention()).stuck).toEqual([
    {
      runId: 'holder-1',
      workflow: 'build',
      projectId: 'cb-1',
      projectName: 'demo',
      itemKey: 'issue-1',
      label: 'Owner gone',
      reason: 'running but its owner is gone',
      moves,
    },
  ]);
});

test('a sub-run on another machine is an entry with its text and run, and offers no resume', async () => {
  const items: components['schemas']['RunsNeedingAttentionResponse']['items'] = [
    {
      kind: 'owner_elsewhere',
      ref: 'child-1',
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      run: {
        id: 'child-1',
        workflow: 'item',
        parentRunId: 'parent-1',
        fanOut: null,
        context: { artifactsDir: null, transcript: null, workingPath: null, branch: null },
      },
      owner: { host: 'other-host', pid: 7 },
      lastSeenAt: '2026-12-30T10:00:00.000Z',
      lastActivityAt: null,
    },
  ];
  const lines = ['its process ran on other-host'];
  respond({ runs: [], items, answerRefusals: {}, lines: { 'child-1': lines } });
  const { stuck, entries } = await listRunsNeedingAttention();
  expect(stuck).toEqual([]);
  expect(entries).toMatchObject([
    { kind: 'owner_elsewhere', lines, run: { id: 'child-1', workflow: 'item' } },
  ]);
});

describe('an entry no run holds that is not an ask', () => {
  const stopped: Extract<
    components['schemas']['RunsNeedingAttentionResponse']['items'][number],
    { kind: 'stopped' }
  > = {
    kind: 'stopped',
    ref: 'stopped:run-9',
    project: { key: 'p', codebaseId: 'cb-1', name: 'demo' },
    item: { id: 'i-9', projectKey: 'p', key: 'issue-9' },
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: '2026-12-01T10:00:00.000Z',
    stoppedIn: { runId: 'run-9', workflow: 'stage-build', outcome: null },
    summary: null,
    failed: { error: 'provider stream ended before settled', resumeRefusal: 'checkout_released' },
    restartable: true,
    restart: 'record',
  };
  // A start no run caused, refused: an entry that is not a stop.
  const refusedStart: components['schemas']['RunsNeedingAttentionResponse']['items'][number] = {
    kind: 'refused_start',
    ref: 'refused:receipt-2:b-2',
    project: null,
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: null,
    start: {
      startId: 'start-2',
      receiptId: 'receipt-2',
      bindingId: 'b-2',
      hostId: null,
      workflow: 'attend',
      itemKey: 'issue-10',
      reason: 'launch_preparation_failed',
      reasonText: 'preparing its launch failed',
      retryable: false,
    },
  };
  // A restart of run-7 its preparation refused: its entry offers that restart again.
  const refusedRestart: typeof refusedStart = {
    ...refusedStart,
    ref: 'refused:receipt-3:restart',
    start: { ...refusedStart.start, receiptId: 'receipt-3', restartOf: 'run-7' },
  };
  const refusedLines = ['see the refusal: archon start inspect receipt-2'];
  const stoppedLines = [
    'stage-build failed: provider stream ended before settled',
    'to clear this, start it again from its record, which runs every step again, the completed ones too, and closes this once it completes: archon workflow restart --run run-9',
  ];

  test('keeps its ref and item, and the text the server wrote for it', async () => {
    respond({
      runs: [],
      items: [stopped, refusedStart],
      answerRefusals: {},
      lines: { [stopped.ref]: stoppedLines, [refusedStart.ref]: refusedLines },
    });
    expect((await listRunsNeedingAttention()).entries).toEqual([
      {
        ref: 'stopped:run-9',
        kind: 'stopped',
        project: { key: 'p', codebaseId: 'cb-1', name: 'demo' },
        item: { id: 'i-9', projectKey: 'p', key: 'issue-9' },
        pausedAt: '2026-12-01T10:00:00.000Z',
        lines: stoppedLines,
        stoppedIn: { runId: 'run-9', workflow: 'stage-build' },
        // The server says its text offers the restart.
        restartable: true,
        resumable: false,
      },
      {
        ref: 'refused:receipt-2:b-2',
        kind: 'refused_start',
        project: null,
        item: undefined,
        pausedAt: null,
        lines: refusedLines,
        // A start no restart made offers no restart.
        restartOf: undefined,
      },
    ]);
  });

  test('a stop offers restart exactly when the server marks it restartable', async () => {
    const { failed: _failed, restartable: _restartable, ...cancelled } = stopped;
    const refusedRestartStop = { ...cancelled, ref: 'stopped:run-8', restartable: true as const };
    respond({
      runs: [],
      items: [cancelled, refusedRestartStop],
      answerRefusals: {},
      lines: { [cancelled.ref]: stoppedLines, [refusedRestartStop.ref]: stoppedLines },
    });
    expect(
      (await listRunsNeedingAttention()).entries.map(entry =>
        entry.kind === 'stopped' ? entry.restartable : undefined
      )
    ).toEqual([false, true]);
  });

  test('a stop offers resume exactly when its run can be resumed and its outcome is known', async () => {
    const resumable = {
      ...stopped,
      ref: 'stopped:run-8',
      failed: { error: 'exit 1', resumeRefusal: null },
    };
    const unknown = {
      ...stopped,
      ref: 'stopped:run-7',
      failed: { error: 'timed out', outcomeUnknown: ['merge'], resumeRefusal: null },
    };
    respond({
      runs: [],
      items: [stopped, resumable, unknown],
      answerRefusals: {},
      lines: {
        [stopped.ref]: stoppedLines,
        [resumable.ref]: stoppedLines,
        [unknown.ref]: stoppedLines,
      },
    });
    expect(
      (await listRunsNeedingAttention()).entries.map(entry =>
        entry.kind === 'stopped' ? entry.resumable : undefined
      )
    ).toEqual([false, true, false]);
  });

  test("a refused restart's entry names the run it restarts", async () => {
    respond({
      runs: [],
      items: [refusedRestart],
      answerRefusals: {},
      lines: { [refusedRestart.ref]: refusedLines },
    });
    const [entry] = (await listRunsNeedingAttention()).entries;
    expect(entry).toMatchObject({
      kind: 'refused_start',
      restartOf: { runId: 'run-7', workflow: 'attend' },
    });
  });

  test('a failed run that stopped no item keeps its text and the run its card links to', async () => {
    const { kind: _kind, ref: _ref, stoppedIn: _in, summary: _summary, ...shared } = stopped;
    const ref = 'run-failed:run-9';
    const failedIn = { runId: 'run-9', workflow: 'inspect' };
    respond({
      runs: [],
      items: [
        {
          ...shared,
          kind: 'run_failed',
          ref,
          failedIn,
          failed: { error: 'refused', resumeRefusal: 'child_cancelled' },
          restart: 'record',
        },
      ],
      answerRefusals: {},
      lines: { [ref]: ['inspect failed: refused'] },
    });
    expect((await listRunsNeedingAttention()).entries).toMatchObject([
      {
        ref,
        kind: 'run_failed',
        lines: ['inspect failed: refused'],
        failedIn,
        resumable: false,
      },
    ]);
  });

  test('a stalled run is an entry that names its run and its open calls', async () => {
    const held = { artifactsDir: null, transcript: null, workingPath: null, branch: null };
    const ref = 'run-3:stream';
    const calls = [
      {
        toolCallId: 'call-1',
        name: 'shell',
        title: 'bun test',
        startedAt: '2026-12-07T02:31:00.000Z',
        lastProgressAt: '2026-12-07T02:36:00.000Z',
      },
    ];
    respond({
      runs: [],
      items: [
        {
          kind: 'stalled',
          ref,
          project: null,
          priority: false,
          revision: 1,
          labels: {},
          pausedAt: '2026-12-07T03:06:00.000Z',
          run: {
            id: 'run-3',
            workflow: 'review',
            parentRunId: null,
            fanOut: null,
            context: held,
            node: 'inspect',
          },
          quietSince: '2026-12-07T02:36:00.000Z',
          calls,
        },
      ],
      answerRefusals: {},
      lines: { [ref]: ['inspect: quiet'] },
    });
    expect((await listRunsNeedingAttention()).entries).toMatchObject([
      {
        ref,
        kind: 'stalled',
        stall: {
          run: { id: 'run-3', workflow: 'review', node: 'inspect' },
          quietSince: '2026-12-07T02:36:00.000Z',
          calls,
        },
      },
    ]);
  });

  test('without its text it fails the read rather than vanish from the page', async () => {
    for (const item of [refusedStart, stopped]) {
      respond({ runs: [], items: [item], answerRefusals: {}, lines: {} });
      await expect(listRunsNeedingAttention()).rejects.toThrow(
        `Attention endpoint listed ${item.ref} without its text`
      );
    }
  });
});

test('a cancel and an abandon say what they left behind in the same words, and nothing when nothing was', async () => {
  type Abandoned = components['schemas']['RunAbandonResult']['runs'][0];
  const answers = (
    left: Pick<Abandoned, 'cleanupWarnings' | 'cascadeFailures' | 'blockedParentRunId'>
  ): {
    cancel: components['schemas']['RunCancelResult'];
    abandon: components['schemas']['RunAbandonResult'];
  } => {
    const run = { runId: 'run-1', workflowName: 'deliver', ...left };
    const owner = { outcome: 'stopped' as const, pid: 42 };
    return {
      cancel: { runs: [{ ...run, stop: 'stopped', pid: 42 }] },
      abandon: { runs: [{ ...run, cancelled: true, owner, releasedWorktrees: [] }] },
    };
  };

  const left = answers({
    cascadeFailures: 1,
    blockedParentRunId: 'parent-42',
    cleanupWarnings: ['Retained checkout /x for run run-1'],
  });
  const said =
    "1 sub-run(s) could not be stopped and may still be running. Parent run parent-42 was blocked on this sub-run and stays paused. Resume it so it reads this sub-run's outcome, or abandon it too. Retained checkout /x for run run-1";
  respond(left.cancel);
  expect(await cancelRun('run-1')).toBe(said);
  respond(left.abandon);
  expect(await abandonRun('run-1')).toBe(said);

  const nothing = answers({ cleanupWarnings: [] });
  respond(nothing.cancel);
  expect(await cancelRun('run-1')).toBeNull();
  respond(nothing.abandon);
  expect(await abandonRun('run-1')).toBeNull();
});
