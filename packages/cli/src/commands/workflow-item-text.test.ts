import { expect, test } from 'bun:test';
import type { ItemHeldBehind, ItemRead } from '@archon/workflows/item-read';
import type { MetricCoverage, UsageCoverage } from '@archon/workflows/schemas/run-usage-report';
import { QUEUED_START } from '../test-support/queued-start-fixture';
import { itemReadLines } from './workflow-item-text';

// The hosts this install drains; the fixture's starts wait on 'host'.
const SERVED: ReadonlySet<string> = new Set(['host']);

const unknownMetric = {
  state: 'unknown' as const,
  recordedNodes: 0,
  expectedNodes: null,
  gaps: [{ reason: 'history_absent' as const }],
};
const noHistory: UsageCoverage = {
  usd: unknownMetric,
  inputTokens: unknownMetric,
  outputTokens: unknownMetric,
};

const read: ItemRead = {
  item: { id: 'item-row', projectKey: 'acme/web', key: 'issue-7' },
  project: { id: 'cb-1', name: 'acme/renamed' },
  spend: { usd: 0.5, inputTokens: 100, outputTokens: 20, coverage: noHistory },
  standing: { runId: null, state: 'resting', pack: null },
  runs: [
    {
      id: 'run-done-1',
      workflow: 'deliver',
      pack: null,
      status: 'completed',
      outcome: 'succeeded',
      observes: false,
      startedAt: '2026-11-01T09:00:00.000Z',
      completedAt: '2026-11-01T09:30:00.000Z',
      cancelledByNode: null,
      cause: null,
      awaitingExecution: null,
      startLimit: null,
      spend: {
        usd: 0.5,
        inputTokens: 100,
        outputTokens: 20,
        coverage: noHistory,
      },
      heldBehind: null,
      operatorPause: null,
      hasResult: true,
      resultCommit: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
      changeSize: null,
      prHead: null,
    },
  ],
  queued: [
    {
      requestId: 'b6f1c2d4-0000-4000-8000-000000000001',
      workflow: 'review',
      role: 'step',
      resource: 'build',
      hostId: 'host',
      queuedAt: '2026-11-01T09:35:00.000Z',
      ahead: 12,
      blockedBy: null,
      heldBehind: null,
      waitsForRunLimit: false,
      waitsForItemsLimit: null,
      movesItem: true,
    },
  ],
  skipped: [],
  withdrawn: [],
  holds: [],
  held: [],
  preparing: [],
  runLimit: null,
  startLimits: [],
  waits: [],
  questions: [
    {
      kind: 'ask',
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      ref: 'run-ask-1:gate-3',
      run: {
        id: 'run-ask-1',
        workflow: 'review',
        parentRunId: 'run-done-1',
        fanOut: null,
        context: { artifactsDir: null, transcript: null, workingPath: null, branch: null },
        node: 'approve',
        occurrence: 'gate-3',
      },
      message: 'Ship the fix?',
      form: 'approval',
      options: [{ id: 'approve' }, { id: 'reject' }],
    },
  ],
  answers: [
    {
      kind: 'gate',
      runId: 'run-done-1',
      node: 'review',
      occurrence: 'gate-1',
      at: '2026-11-01T09:20:00.000Z',
      via: 'api',
      decision: 'rejected',
      text: 'needs tests',
    },
    {
      kind: 'attention',
      runId: 'run-ask-1',
      node: 'approve',
      occurrence: 'pause-1',
      at: '2026-11-01T09:30:00.000Z',
      via: 'cli',
      answer: { decision: 'accept', text: 'scope ok' },
      by: { declared: 'triage-agent' },
      byProof: 'declared',
      fromRun: null,
    },
    {
      kind: 'attention',
      runId: 'run-ask-1',
      node: 'remind',
      occurrence: 'pause-2',
      at: '2026-11-01T09:35:00.000Z',
      via: 'engine',
      answer: { decision: 'expired', text: '' },
      by: null,
      byProof: null,
      fromRun: null,
    },
    {
      kind: 'gate',
      runId: 'run-done-1',
      node: 'review',
      occurrence: 'gate-2',
      at: '2026-11-01T09:40:00.000Z',
      via: 'cli',
      decision: 'approved',
      text: null,
    },
    {
      kind: 'ruling',
      id: 'ruling-1',
      text: 'leave the chat readers for a follow-up',
      at: '2026-11-01T09:45:00.000Z',
      via: 'cli',
      by: { declared: 'operator-agent' },
      byProof: 'declared',
      fromRun: null,
      withdrawn: {
        at: '2026-11-01T10:05:00.000Z',
        via: 'api',
        by: null,
        byProof: null,
        fromRun: null,
      },
    },
  ],
  links: [
    {
      id: 'link-ended',
      kind: 'part_of',
      direction: 'outgoing',
      other: { id: 'order-row', projectKey: 'acme/web', key: 'order-1' },
      at: '2026-11-01T08:00:00.000Z',
      via: 'cli',
      by: null,
      byProof: null,
      fromRun: null,
      ended: {
        at: '2026-11-01T08:30:00.000Z',
        via: 'cli',
        by: { declared: 'alice' },
        byProof: 'declared',
        fromRun: null,
      },
    },
    {
      id: 'link-out',
      kind: 'depends_on',
      direction: 'outgoing',
      other: { id: 'other-row', projectKey: 'acme/web', key: 'issue-3' },
      at: '2026-11-01T08:10:00.000Z',
      via: 'cli',
      by: null,
      byProof: null,
      fromRun: null,
      ended: null,
    },
    {
      id: 'link-in',
      kind: 'duplicate_of',
      direction: 'incoming',
      other: { id: 'dupe-row', projectKey: 'acme/web', key: 'issue-9' },
      at: '2026-11-01T08:20:00.000Z',
      via: 'cli',
      by: null,
      byProof: null,
      fromRun: null,
      ended: null,
    },
  ],
  degraded: [
    { type: 'degraded', reason: 'ruling_unreadable', rulingId: 'ruling-lost' },
    { type: 'degraded', reason: 'link_unreadable', linkId: 'link-lost' },
  ],
  landing: {
    branch: 'feat/order',
    from: { kind: 'part_of', item: { id: 'wo-row', projectKey: 'acme/web', key: 'WO-12' } },
  },
  runConfig: {
    source: { kind: 'cli', label: 'models.yaml' },
    keys: ['aliases.reviewer'],
    at: '2026-12-14T10:58:57.685Z',
    via: 'cli',
    by: { declared: 'factory operator' },
    byProof: 'declared',
    fromRun: null,
  },
  priority: {
    own: false,
    inheritedFrom: [{ id: 'wo-row', projectKey: 'acme/web', key: 'WO-12' }],
  },
  ended: {
    kind: 'ended',
    id: 'end-1',
    reason: 'Done by hand elsewhere.',
    at: '2026-11-01T12:00:00.000Z',
    via: 'cli',
    by: { declared: 'alice' },
    byProof: 'declared',
    fromRun: null,
  },
  workOrder: null,
  dependsOn: [],
  pullRequest: null,
  merged: {
    change: 'https://github.com/acme/web/pull/12',
    commit: null,
    at: '2026-11-01T11:00:00.000Z',
    recordedAt: '2026-11-01T11:01:00.000Z',
    via: 'cli',
    fromRun: null,
  },
};

test('a work order prints its state and names the members that keep it open', () => {
  const member = (key: string) => ({ id: `${key}-row`, projectKey: 'acme/web', key });
  const workOrderText = (workOrder: ItemRead['workOrder']) =>
    itemReadLines({ ...read, workOrder }, SERVED).find(line => line.startsWith('Work order'));
  expect(
    workOrderText({
      state: 'open',
      members: [
        { item: member('issue-a'), state: 'open' },
        { item: member('issue-b'), state: 'open' },
        { item: member('issue-c'), state: 'merged' },
      ],
    })
  ).toBe('Work order: open, 2 of 3 members open: issue-a, issue-b');
  expect(
    workOrderText({ state: 'done', members: [{ item: member('issue-a'), state: 'ended' }] })
  ).toStartWith('Work order: done');
  const unknown = workOrderText({
    state: 'unknown',
    members: [{ item: member('issue-a'), state: 'unknown' }],
  });
  expect(unknown).toStartWith('Work order: unknown');
  expect(unknown).toContain('issue-a');
  expect(workOrderText(null)).toBeUndefined();
});

test('an item names the items it depends on with their states', () => {
  const item = (key: string) => ({ id: `${key}-row`, projectKey: 'acme/web', key });
  const lines = itemReadLines(
    {
      ...read,
      dependsOn: [
        { item: item('issue-a'), state: 'open' },
        { item: item('issue-b'), state: 'merged' },
      ],
    },
    SERVED
  );
  expect(lines).toContain('Depends on: issue-a (open), issue-b (merged)');
});

test('an unreadable member part prints under an open work order too, naming the member', () => {
  const lost = { id: 'issue-d-row', projectKey: 'acme/web', key: 'issue-d' };
  const lines = itemReadLines(
    {
      ...read,
      workOrder: {
        state: 'open',
        members: [
          { item: { id: 'issue-a-row', projectKey: 'acme/web', key: 'issue-a' }, state: 'open' },
          { item: lost, state: 'unknown' },
        ],
      },
      degraded: [
        {
          type: 'degraded',
          reason: 'member_unreadable',
          member: lost,
          report: { type: 'degraded', reason: 'merge_unreadable', itemId: lost.id },
        },
      ],
    },
    SERVED
  );
  const warning = lines.find(line => line.includes('issue-d') && line.includes('merge'));
  expect(warning).toContain('could not be read');
});

test('an item read prints its runs, open questions and answers', () => {
  const lines = itemReadLines(read, SERVED);
  const runLine = lines.find(line => line.startsWith('  run-done-1  '));
  expect(runLine).toContain('deliver');
  expect(runLine).toContain('completed');
  expect(runLine).toContain('succeeded');
  expect(runLine).toContain('2026-11-01T09:00Z');
  expect(runLine).toContain('2026-11-01T09:30Z');
  const text = lines.join('\n');
  expect(text).toContain('Merged 2026-11-01T11:00Z: https://github.com/acme/web/pull/12');
  expect(text).toContain('Lands on: feat/order (part_of WO-12)');
  expect(text).toContain(
    'Run config: models.yaml (aliases.reviewer), set 2026-12-14T10:58Z via cli by operator factory operator (declared)'
  );
  expect(text).toContain('Priority: part_of WO-12');
  const endLine = lines.find(line => line.includes('Done by hand elsewhere.'));
  expect(endLine).toContain('2026-11-01T12:00Z');
  expect(endLine).toContain('alice');
  expect(text).toContain('result: archon workflow get run-done-1 --json, holds at a1b2c3d4e5f6');
  expect(text).toContain('Ship the fix?');
  expect(text).toContain('archon workflow answer --ref run-ask-1:gate-3 --choose approve');
  const answerLine = lines.find(line => line.includes('needs tests'));
  expect(answerLine).toContain('2026-11-01T09:20Z');
  expect(answerLine).toContain('rejected');
  expect(answerLine).toContain('api');
  expect(text).toContain('answered accept: scope ok by operator triage-agent (declared)');
  expect(text).toContain('expired, nobody answered in time');
  expect(text).not.toContain('answered expired');
  // Answers print oldest first.
  const rejected = lines.findIndex(line => line.includes('needs tests'));
  const answered = lines.findIndex(line => line.includes('scope ok'));
  const approved = lines.findIndex(line => line.includes('gate approved'));
  expect(answered).toBeGreaterThan(rejected);
  expect(approved).toBeGreaterThan(answered);
  // A ruling prints with the answers, with who said it and that it was withdrawn.
  const ruling = lines.findIndex(line => line.includes('leave the chat readers'));
  expect(ruling).toBeGreaterThan(approved);
  expect(lines[ruling]).toContain('ruling ruling-1');
  expect(lines[ruling]).toContain('by operator operator-agent (declared)');
  expect(lines[ruling]).toContain('(withdrawn 2026-11-01T10:05Z)');
  expect(text).toContain('1 ruling(s) on this item could not be read: ruling-lost');
});

test('a run kept out of its full resource prints it and its holder under what the item waits for', () => {
  const [run] = read.runs;
  if (!run) throw new Error('the fixture has a run');
  const { slot, runHolds } = QUEUED_START;
  const capacityWait = { since: '2026-11-01T09:31:00.000Z', slot, ahead: null, runHolds };
  const waiting = { ...run, id: 'run-waiting-1', status: 'paused' as const, capacityWait };
  const text = itemReadLines({ ...read, runs: [run, waiting] }, SERVED).join('\n');
  expect(text).toContain(
    [
      'Waiting for:',
      '  run run-wait (deliver)',
      "    Waiting for resource 'plan-slot': 1 of 1 held by",
      '      run holder (plan)',
      '    The run is ready to continue and needs no answer. A wake pass continues it once the resource has room for it.',
      '',
      'Open questions:',
    ].join('\n')
  );
});

test('an item and each of its runs print their spend beside its coverage', () => {
  const lines = itemReadLines(read, SERVED);
  const at = lines.flatMap((line, index) => (line.startsWith('  Usage:') ? [index] : []));
  expect(at).toHaveLength(2);
  for (const index of at) {
    const line = lines[index]!;
    expect(line).toContain('cost $0.5');
    expect(line).toContain('input tokens 100');
    expect(line).toContain('output tokens 20');
    expect(line).toContain('unknown');
  }
  expect(lines.filter(line => line.includes('no run history was recorded'))).toHaveLength(2);
  // The item's total sits above its runs; a run's own spend sits under its line.
  expect(at[0]!).toBeLessThan(lines.indexOf('Runs:'));
  const runLine = lines.findIndex(line => line.includes('deliver'));
  expect(at[1]!).toBeGreaterThan(runLine);
});

test('the item and each run print the totals and counts the engine gave them, each in place', () => {
  // Every report carries its own totals and counts, so printing one report under another,
  // reusing a run's report as the item's, recomputing the item's total from its runs, or
  // moving a run's spend off its line fails here.
  const complete = (nodes: number): MetricCoverage => ({
    state: 'complete',
    recordedNodes: nodes,
    expectedNodes: nodes,
    gaps: [],
  });
  const first = { ...read.runs[0]!, id: 'firstrun-0001', workflow: 'deliver' };
  const second = { ...read.runs[0]!, id: 'secondrn-0002', workflow: 'review' };
  const gap = { path: 'draft', reason: 'not_reported' as const };
  const lines = itemReadLines(
    {
      ...read,
      spend: {
        usd: 9,
        inputTokens: 1000,
        outputTokens: 7,
        coverage: {
          usd: { state: 'partial', recordedNodes: 1, expectedNodes: 2, gaps: [] },
          inputTokens: { state: 'partial', recordedNodes: 2, expectedNodes: 3, gaps: [] },
          outputTokens: complete(3),
        },
      },
      runs: [
        {
          ...first,
          spend: {
            usd: 0.75,
            inputTokens: 200,
            outputTokens: 40,
            coverage: { usd: complete(2), inputTokens: complete(2), outputTokens: complete(2) },
          },
        },
        {
          ...second,
          spend: {
            usd: 0.5,
            inputTokens: 100,
            outputTokens: 20,
            coverage: {
              usd: { state: 'partial', recordedNodes: 1, expectedNodes: 2, gaps: [gap] },
              inputTokens: complete(2),
              outputTokens: complete(2),
            },
          },
        },
      ],
    },
    SERVED
  );
  const at = lines.flatMap((line, index) => (line.startsWith('  Usage:') ? [index] : []));
  expect(at).toHaveLength(3);
  // The item's own line sits above its runs; each run's spend sits directly under its line.
  expect(at[0]!).toBeLessThan(lines.indexOf('Runs:'));
  expect(at[1]!).toBe(lines.findIndex(line => line.includes('firstrun')) + 1);
  expect(at[2]!).toBe(lines.findIndex(line => line.includes('secondrn')) + 1);
  // Totals and counts render exactly as the engine reported them.
  expect(lines[at[0]!]).toContain('cost $9 (partial; 1/2 AI nodes recorded)');
  expect(lines[at[0]!]).toContain('input tokens 1000 (partial; 2/3 AI nodes recorded)');
  expect(lines[at[0]!]).toContain('output tokens 7 (complete; 3/3 AI nodes recorded)');
  expect(lines[at[1]!]).toBe(
    '  Usage: cost $0.75, input tokens 200, output tokens 40, recorded by all 2/2 AI nodes.'
  );
  expect(lines[at[2]!]).toContain('cost $0.5 (partial; 1/2 AI nodes recorded)');
  expect(lines[at[2]!]).toContain('input tokens 100 (complete; 2/2 AI nodes recorded)');
  // The gap prints once, under its run.
  expect(lines.filter(line => line === '    draft: cost not reported')).toHaveLength(1);
});

test('no spend block prints when no metric applies to the item or its runs', () => {
  const nothing: MetricCoverage = {
    state: 'not_applicable',
    recordedNodes: 0,
    expectedNodes: 0,
    gaps: [],
  };
  const spend = {
    usd: null,
    inputTokens: null,
    outputTokens: null,
    coverage: { usd: nothing, inputTokens: nothing, outputTokens: nothing },
  };
  const text = itemReadLines(
    { ...read, spend, runs: read.runs.map(run => ({ ...run, spend })) },
    SERVED
  ).join('\n');
  expect(text).not.toContain('Usage:');
  expect(text).not.toContain('AI nodes');
});

test("an item's own run that could not be read does not print as a child run", () => {
  const lost = 'run-lost-1';
  const lines = itemReadLines(
    {
      ...read,
      spend: {
        usd: 0.5,
        inputTokens: 100,
        outputTokens: 20,
        coverage: {
          ...noHistory,
          usd: { ...unknownMetric, gaps: [{ runId: lost, reason: 'history_unavailable' }] },
          inputTokens: {
            ...unknownMetric,
            gaps: [{ runId: lost, reason: 'history_unavailable' }],
          },
          outputTokens: {
            ...unknownMetric,
            gaps: [{ runId: lost, reason: 'history_unavailable' }],
          },
        },
      },
      degraded: [...read.degraded, { type: 'degraded', reason: 'run_unreadable', runId: lost }],
    },
    SERVED
  );
  const gap = lines.find(line => line.includes('run history could not be read'));
  expect(gap).toBe('    cost, input tokens and output tokens run history could not be read');
  expect(lines.join('\n')).not.toContain('child run');
});

test('an item a window listed prints no usage', () => {
  const { spend: _, ...listed } = {
    ...read,
    runs: read.runs.map(({ spend: { coverage: __, ...totals }, ...run }) => ({
      ...run,
      spend: totals,
    })),
  };
  expect(itemReadLines(listed, SERVED).join('\n')).not.toContain('Usage:');
});

test('a start held behind a run whose owner is gone prints the moves of that run', () => {
  const holder = 'a1b2c3d4-0000-4000-8000-000000000001';
  const lost = {
    runId: holder,
    workflow: 'deliver',
    status: 'running',
    owner: 'unreachable',
  } as const;
  const textOf = (heldBehind: ItemHeldBehind, questions: ItemRead['questions'] = []) =>
    itemReadLines(
      {
        ...read,
        // No run carries the holder, so only the start's own line can name it.
        runs: [],
        queued: [{ ...read.queued[0]!, requestId: 'req-queued', workflow: 'deliver', heldBehind }],
        questions,
      },
      SERVED
    ).join('\n');
  const text = textOf(lost);
  expect(text).toContain('req-queued');
  expect(text).toContain(`waits behind run ${holder.slice(0, 8)}`);
  expect(text).toContain(`archon workflow resume --run ${holder}`);
  expect(text).toContain(`archon workflow abandon --run ${holder}`);

  const stopRequested = { at: '2026-11-01T10:00:00.000Z', by: null };
  for (const status of ['running', 'paused'] as const) {
    const asked = textOf({ ...lost, status, stopRequested });
    expect(asked).toContain(`archon workflow abandon --run ${holder}`);
    expect(asked).not.toContain('resume');
  }

  // Paused and not lost itself: its sub-run is, and attention names what moves that one.
  const paused = { ...lost, status: 'paused' } as const;
  const waits = textOf(paused);
  expect(waits).toContain(`archon workflow attention ${holder}`);
  expect(waits).not.toContain('resume');
  expect(waits).not.toContain('abandon');
  // Paused and listed as lost, its finished sub-runs' process should have continued it.
  const itself: ItemRead['questions'][number] = {
    kind: 'owner_lost',
    ref: holder,
    project: null,
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: null,
    observedStatus: 'paused',
    run: {
      id: holder,
      workflow: 'deliver',
      parentRunId: null,
      fanOut: null,
      context: { artifactsDir: null, transcript: null, workingPath: null, branch: null },
    },
  };
  expect(textOf(paused, [itself])).toContain(
    'has lost its owner; continue it: archon workflow resume'
  );

  // The holder waits on a sub-run that never began: the read's own question ends that one.
  const child = 'sub-run-1';
  const neverBegan = {
    ...itself,
    ref: child,
    observedStatus: 'pending',
    run: { ...itself.run, id: child, parentRunId: holder },
  } as const;
  const behindPending = textOf(paused, [neverBegan]);
  expect(behindPending).toContain(`archon workflow attention ${holder}`);
  expect(behindPending).toContain(`archon workflow abandon --run ${child}`);
  expect(behindPending).not.toContain(`abandon --run ${holder}`);
  expect(behindPending).not.toContain('resume');
});

test('an admitted start shows the execute command only when nobody runs it', () => {
  const requestId = 'c7d8e9f0-0000-4000-8000-000000000001';
  const textFor = (
    state: 'starting' | 'unowned' | 'unknown',
    executor: { host: string; pid: number } | null
  ) =>
    itemReadLines(
      {
        ...read,
        queued: [],
        runs: [
          {
            ...read.runs[0]!,
            id: requestId,
            status: 'pending',
            outcome: null,
            completedAt: null,
            hasResult: false,
            resultCommit: null,
            changeSize: null,
            prHead: null,
            awaitingExecution: { requestId, hostId: 'host', state, executor },
          },
        ],
      },
      SERVED
    ).join('\n');
  const execute = `archon start execute ${requestId} --host host`;
  expect(textFor('starting', { host: 'here', pid: 4242 })).not.toContain('archon trigger');
  expect(textFor('unowned', null)).toContain(execute);
  expect(textFor('unowned', null)).toContain(`archon workflow abandon --run ${requestId}`);
  const unknown = textFor('unknown', { host: 'elsewhere', pid: 4242 });
  expect(unknown).toContain(`archon start inspect ${requestId}`);
  expect(unknown).not.toContain(execute);
});

test('a start refused for a held item keeps naming the run that held it', () => {
  const holder = 'a1b2c3d4-0000-4000-8000-000000000001';
  const text = itemReadLines(
    {
      ...read,
      runs: [
        {
          ...read.runs[0]!,
          id: 'run-refused',
          status: 'cancelled',
          outcome: null,
          heldBehind: { runId: holder, workflow: 'deliver', status: 'completed', owner: null },
        },
      ],
    },
    SERVED
  ).join('\n');
  expect(text).toContain(`refused, held by run ${holder.slice(0, 8)}`);
});

test('a queued start behind an unreadable request names it instead of what would admit it', () => {
  const [queued] = read.queued;
  if (queued === undefined) throw new Error('no queued start');
  const lines = itemReadLines({ ...read, queued: [{ ...queued, blockedBy: 'q-head' }] }, SERVED);
  const section = lines.slice(lines.indexOf('Waiting to start:') + 1, lines.indexOf('Links:'));
  expect(section.join('\n')).toContain('start q-head ahead of it cannot be read');
  expect(section.join('\n')).toContain('archon start withdraw --start q-head');
  expect(section.join('\n')).not.toContain('wake watcher');
});

test('an item read prints a start waiting for capacity with the id that withdraws it', () => {
  const lines = itemReadLines(read, SERVED);
  const section = lines.slice(lines.indexOf('Waiting to start:') + 1, lines.indexOf('Links:'));
  expect(section).toHaveLength(3);
  expect(section[0]).toContain('b6f1c2d4-0000-4000-8000-000000000001');
  expect(section[0]).toContain('build');
  expect(section[0]).toContain('12 ahead on host host');
  // What admits it: this install's run ends and wake passes, or the host's own drain.
  expect(section[1]).toContain('wake watcher');
  expect(section[1]).toContain('archon trigger drain --host host');
  const elsewhere = itemReadLines(read, new Set());
  expect(elsewhere.join('\n')).toContain('this install does not drain host host');
  expect(elsewhere.join('\n')).not.toContain('wake watcher');
  // The host that must drain the start shows when it is next, too.
  const next = itemReadLines(
    {
      ...read,
      queued: read.queued.map(start => ({ ...start, ahead: 0 })),
    },
    SERVED
  );
  expect(next.find(line => line.includes('b6f1c2d4'))).toContain('on host host');
  // A start only the run limit holds says so, with the count, in place of its queue place.
  const limited = itemReadLines(
    {
      ...read,
      runLimit: { limit: 2, live: 1 },
      queued: read.queued.map(start => ({ ...start, waitsForRunLimit: true })),
    },
    SERVED
  );
  expect(limited.find(line => line.includes('b6f1c2d4'))).toContain(
    'waits for the run limit (1 of 2 runs at once on this install) on host host'
  );
  const empty = itemReadLines({ ...read, queued: [] }, SERVED);
  expect(empty[empty.indexOf('Waiting to start:') + 1]).toBe('  none');
});

test('a withdrawn start is listed on its own, not as waiting', () => {
  const start = {
    startId: null,
    receiptId: 'receipt-1',
    bindingId: 'build',
    workflow: 'build',
    receivedAt: '2026-11-01T09:40:00.000Z',
    problem: null,
    retry: null,
  };
  const lines = itemReadLines({ ...read, queued: [], withdrawn: [start] }, SERVED);
  expect(lines[lines.indexOf('Waiting to start:') + 1]).toBe('  none');
  expect(lines[lines.indexOf('Withdrawn starts:') + 1]).toBe(
    '  the start of receipt receipt-1 (binding build)  build  binding build, received 2026-11-01T09:40Z'
  );
  expect(itemReadLines(read, SERVED)).not.toContain('Withdrawn starts:');
});

test('an unprepared start names what prepares it: the install hold, or its host', () => {
  const start = {
    startId: null,
    receiptId: 'receipt-1',
    bindingId: 'build-after-answers',
    hostId: 'host',
    workflow: 'build',
    receivedAt: '2026-11-01T09:40:00.000Z',
    problem: null,
    retry: null,
  };
  const waiting = itemReadLines({ ...read, queued: [], held: [start] }, SERVED).join('\n');
  expect(waiting).toContain('receipt receipt-1');
  expect(waiting).toContain('waits to be prepared on host host');
  expect(waiting).toContain('archon trigger drain --host host');
  const hold = {
    id: 'hold-1',
    target: {
      scope: 'project',
      projectKey: 'acme/web',
      project: { id: 'cb-1', name: 'acme/renamed' },
    },
    setBy: 'operator',
    setAt: '2026-11-01T09:30:00.000Z',
    reason: 'deploy',
    setId: 'hold-1',
    until: null,
  } as const;
  const held = itemReadLines({ ...read, queued: [], held: [start], holds: [hold] }, SERVED).join(
    '\n'
  );
  expect(held).toContain('Held: new starts wait for the hold on project acme/renamed');
  expect(held).toContain('waits for the holds above');
  expect(held).not.toContain('archon trigger drain');
});

test('the waiting section lists every open condition, and a hold only a person ends is none', () => {
  const at = '2026-11-01T09:30:00.000Z';
  const holdOn = (key: string, until: ItemRead['holds'][number]['until']) => ({
    id: `on-${key}`,
    target: {
      scope: 'item' as const,
      item: { id: key, projectKey: 'acme/web', key },
      project: { id: 'cb-1', name: 'acme/renamed' },
    },
    setBy: 'stage',
    setAt: at,
    reason: null,
    setId: `on-${key}`,
    until,
  });
  const waiting = (holds: ItemRead['holds']): string[] => {
    const lines = itemReadLines({ ...read, holds }, SERVED);
    const section = lines.slice(lines.indexOf('Waiting for:') + 1);
    return section.slice(0, section.indexOf(''));
  };
  const pullRequest = 'https://forge.test/acme/app/pull/7';
  const notYet = (why: string) => ({ answer: 'not_yet' as const, why, at });
  const plain = holdOn('issue-7', null);
  expect(
    waiting([
      plain,
      holdOn('issue-7', { kind: 'pull_request_merged', pullRequest, read: notYet('it is open') }),
      // One set on the order this item is part of.
      holdOn('order', {
        kind: 'item_landed',
        item: { id: 'b', projectKey: 'acme/web', key: 'issue-9' },
        read: notYet('issue-9 is open'),
      }),
      holdOn('issue-7', { kind: 'unreadable', read: notYet('a newer version set it') }),
    ])
  ).toEqual([
    `  pull request ${pullRequest} to merge: it is open, read 2026-11-01T09:30Z (hold on-issue-7 on item issue-7 in project acme/renamed)`,
    '  item issue-9 to land: issue-9 is open, read 2026-11-01T09:30Z (hold on-order on item order in project acme/renamed)',
    '  something this version of Archon cannot read: a newer version set it, read 2026-11-01T09:30Z (hold on-issue-7 on item issue-7 in project acme/renamed)',
  ]);
  expect(waiting([plain])).toEqual(['  none']);
});

test('a start being prepared names its owner and the recovery for when that process stopped', () => {
  const start = {
    startId: null,
    receiptId: 'receipt-1',
    bindingId: 'build',
    hostId: 'host',
    workflow: 'build',
    ownerId: 'owner-1',
    claimedAt: '2026-11-01T09:40:00.000Z',
  };
  const text = itemReadLines({ ...read, queued: [], preparing: [start] }, SERVED).join('\n');
  expect(text).toContain('preparing since 2026-11-01T09:40Z (owner owner-1)');
  expect(text).toContain(
    'archon start recover-preparation --start receipt-1 --binding build --owner owner-1 --yes'
  );
  const lines = text.split('\n');
  const section = lines.slice(lines.indexOf('Waiting to start:') + 1);
  expect(section.slice(0, section.indexOf(''))).not.toContain('  none');
});

test('the waiting section says when the run limit is full, and only then', () => {
  const lines = (runLimit: ItemRead['runLimit']) => itemReadLines({ ...read, runLimit }, SERVED);
  const full = lines({ limit: 2, live: 2 });
  expect(full[full.indexOf('Waiting to start:') + 1]).toBe(
    '  The run limit is full (2 of 2 runs at once on this install); nothing new starts until a run ends.'
  );
  for (const room of [null, { limit: 3, live: 2 }])
    expect(lines(room).some(line => line.includes('run limit'))).toBe(false);
});

test('an item read prints each link with the other item, kind and direction', () => {
  const lines = itemReadLines(read, SERVED);
  const section = lines.slice(lines.indexOf('Links:') + 1, lines.indexOf('Open questions:'));
  const line = (id: string) => section.find(row => row.includes(id)) ?? '';
  expect(line('link-out')).toContain('depends_on');
  expect(line('link-out')).toContain('issue-3');
  expect(line('link-in')).toContain('duplicate_of');
  expect(line('link-in')).toContain('issue-9');
  // A link reads from its `from` to its `to`: the other item follows the kind on an
  // outgoing link and precedes it on an incoming one.
  const out = line('link-out');
  expect(out.indexOf('issue-3')).toBeGreaterThan(out.indexOf('depends_on'));
  const inc = line('link-in');
  expect(inc.indexOf('issue-9')).toBeLessThan(inc.indexOf('duplicate_of'));
  expect(line('link-ended')).toContain('part_of');
  expect(line('link-ended')).toContain('order-1');
  expect(line('link-ended')).toContain('alice');
  expect(line('link-ended')).toContain('2026-11-01T08:30Z');
  expect(line('link-out')).not.toContain('ended');
  expect(section.some(row => row.includes('link-lost'))).toBe(true);
});

test('a result that holds at a commit prints it even when the result is not readable', () => {
  const text = itemReadLines(
    {
      ...read,
      runs: read.runs.map(run => ({ ...run, id: 'run-truncated', hasResult: false })),
    },
    SERVED
  ).join('\n');
  expect(text).toContain('result: holds at a1b2c3d4e5f6');
  expect(text).not.toContain('archon workflow get run-truncated');
});

test("a run's refused starts print under it as its record, at its start limit and before launch", () => {
  const stopRecord = {
    limit: {
      name: 'reviews',
      starts: 2,
      granted: 0,
      used: 2,
      bindingId: 'review',
      workflow: 'review',
      receiptId: 'receipt-limit',
    },
    refused: [
      {
        receiptId: 'receipt-refused',
        bindingId: 'land',
        workflow: 'land',
        reason: 'no_default_provider',
        refusedAt: '2026-11-01T09:31:00.000Z',
        retryable: true,
      },
    ],
  };
  const text = itemReadLines({ ...read, runs: [{ ...read.runs[0]!, stopRecord }] }, SERVED).join(
    '\n'
  );
  expect(text).toContain('Its next stage was refused:');
  expect(text).toContain("its start of review was refused at start limit 'reviews'");
  expect(text).toContain('archon start inspect receipt-limit');
  expect(text).toContain('archon start inspect receipt-refused');
  // Each refusal reads as everywhere else: a refusal with its fix and the retry its refusal
  // recorded, a limit with its grant, as attention prints them.
  expect(text).toContain('set one: archon ai default <provider>');
  expect(text).toContain('archon start retry --start receipt-refused --binding land');
  expect(text).toContain('archon start retry --start receipt-limit --binding review --grant');
});
