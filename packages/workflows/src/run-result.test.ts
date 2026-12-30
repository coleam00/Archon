import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { readCheckoutMark } from './checkout-mark';
import * as checkout from './checkout-observation';
import { withoutRepositorySelectors } from '@archon/git/archon-commit';
import type { IWorkflowPlatform, WorkflowDeps } from './deps';
import {
  readItemInputs,
  resolveItemInputs,
  observeReturnsCheckout,
  sampleResultCommit,
  type ReturnsCheckout,
} from './run-result';
import type { AttentionRead } from './schemas/attention-degraded';
import type { StoredItemAsk } from './schemas/item-ask';
import { readSubrunMetadata } from './schemas';
import type { WorkflowItem, WorkflowRun } from './schemas/workflow-run';
import type { WorkflowEventRow } from './schemas/workflow-event';

const item: WorkflowItem = { id: 'item-row', projectKey: 'acme/web', key: 'issue-7' };

const older: WorkflowRun = {
  origin: null,
  id: 'older-build',
  workflow_name: 'build',
  conversation_id: null,
  parent_conversation_id: null,
  codebase_id: null,
  status: 'completed',
  outcome: null,
  completed_outcome: null,
  user_message: '',
  metadata: {},
  active_phase_started_at: null,
  started_at: new Date('2026-11-01T10:00:00.000Z'),
  completed_at: new Date('2026-11-01T10:05:00.000Z'),
  last_activity_at: null,
  working_path: null,
  user_id: null,
  parent_run_id: null,
  adopted_from_run_id: null,
  output_root: null,
  checkout_baseline: null,
  files_retired_at: null,
  item_id: item.id,
};

test('an unreadable item run fails the read instead of yielding an older run as the latest', async () => {
  let eventsRead = false;
  const read = readItemInputs(
    {
      getItemRuns: async () => ({
        item,
        runs: [older, { type: 'degraded', reason: 'run_unreadable', runId: 'lost-run' }],
        descendantIds: [],
      }),
      listEventsForRuns: async () => {
        eventsRead = true;
        return new Map();
      },
      listItemAsks: async () => [],
    },
    item,
    new Map([['build', { kind: 'result', workflow: 'build' }]])
  );
  await expect(read).rejects.toThrow('item runs lost-run did not read');
  expect(eventsRead).toBe(false);
});

test('a reader whose checkout is at no commit reads no result, even from a run that holds at none', async () => {
  // `older` has no terminal record, so it holds at no commit, as runs recorded before #5769 do.
  const read = await readItemInputs(
    {
      getItemRuns: async () => ({ item, runs: [older], descendantIds: [] }),
      listEventsForRuns: async () => new Map(),
      listItemAsks: async () => [],
    },
    item,
    new Map([['approval', { kind: 'result', workflow: 'build', at: { commit: null } }]])
  );
  expect(read.get('approval')).toEqual({
    kind: 'result',
    runId: null,
    result: { kind: 'none', reason: "this run's checkout is at no commit" },
    latest: { runId: 'older-build', holdsAt: undefined },
  });
});

/** A run of `workflow` on the item, started and completed at the given seconds. */
function runOf(
  id: string,
  workflow: string,
  started: number,
  completed: number,
  status: WorkflowRun['status'] = 'completed'
): WorkflowRun {
  return {
    ...older,
    id,
    workflow_name: workflow,
    status,
    started_at: new Date(started * 1000),
    completed_at: new Date(completed * 1000),
  };
}

/** A completed run's terminal event returning `value`, at `order` in the event sequence. */
function returned(run: WorkflowRun, value: unknown, order: number | null): WorkflowEventRow {
  const record = {
    run_id: run.id,
    status: 'completed',
    outcome: null,
    error: null,
    first_failed_node: null,
    nodes: [],
    returns: { availability: 'available', node_id: 'decide', value },
    artifacts: { root: null, files: [], limitations: [] },
  };
  return {
    id: `${run.id}-completed`,
    workflow_run_id: run.id,
    event_type: 'workflow_completed',
    step_index: null,
    step_name: null,
    data: { terminal_record: record },
    created_at: '1970-01-01T00:00:00.000Z',
    event_order: order,
  };
}

function askOf(runId: string, position: number, closed: StoredItemAsk['closed']): StoredItemAsk {
  return {
    id: `${runId}-ask-${String(position)}`,
    itemId: item.id,
    runId,
    workflowName: 'check',
    position,
    ask: {
      question: `question ${String(position)}`,
      context: 'context',
      options: [
        { id: 'fix', does: 'fix it', cost: 'time' },
        { id: 'ship', does: 'ship it', cost: 'risk' },
      ],
      recommendation: { option: 'fix', why: 'safer' },
      artifacts: [],
    },
    openedAt: '2026-11-01T10:00:00.000Z',
    closed,
  };
}

const act = {
  by: null,
  byProof: null,
  via: 'cli',
  at: '2026-11-01T11:00:00.000Z',
  fromRun: null,
} as const;

/**
 * A store holding `runs` (in start order), the results in `results` and the item's asks.
 * `completions` lists run ids in the order their completion events were recorded; a run
 * not in it has a completion event with no `event_order`, as one recorded before ordering.
 */
function historyStore(
  runs: AttentionRead<WorkflowRun>[],
  results: ReadonlyMap<string, unknown> = new Map(),
  asks: AttentionRead<StoredItemAsk>[] = [],
  completions: readonly string[] = []
) {
  const reads = { itemRuns: 0, asks: 0 };
  const store = {
    getItemRuns: async () => {
      reads.itemRuns++;
      return { item, runs, descendantIds: [] };
    },
    listEventsForRuns: async (ids: readonly string[]) =>
      new Map(
        ids.flatMap(id => {
          const run = runs.find(candidate => 'id' in candidate && candidate.id === id);
          const order = completions.indexOf(id);
          return run !== undefined && 'id' in run && results.has(id)
            ? [
                [id, [returned(run, results.get(id), order === -1 ? null : order)]] as [
                  string,
                  WorkflowEventRow[],
                ],
              ]
            : [];
        })
      ),
    listItemAsks: async () => {
      reads.asks++;
      return asks;
    },
  };
  return { store, reads };
}

async function historyOf(
  store: ReturnType<typeof historyStore>['store'],
  workflow: string,
  resetOn?: string
) {
  const read = await readItemInputs(
    store,
    item,
    new Map([
      ['rounds', { kind: 'history', workflow, ...(resetOn === undefined ? {} : { resetOn }) }],
    ])
  );
  const got = read.get('rounds');
  if (got?.kind !== 'history') throw new Error('no history read');
  return got;
}

test('a history reads the runs of its workflow since the last reset, oldest first', async () => {
  const runs = [
    runOf('check-1', 'check', 1, 2),
    runOf('plan-1', 'plan', 3, 4),
    runOf('check-2', 'check', 5, 6),
    runOf('plan-2', 'plan', 7, 8),
    runOf('check-3', 'check', 9, 10),
    runOf('other', 'build', 11, 12),
    runOf('check-4', 'check', 13, 14),
  ];
  const results = new Map(runs.map(run => [run.id, { round: run.id }]));
  const { store } = historyStore(runs, results);
  const sincePlan = await historyOf(store, 'check', 'plan');
  expect(sincePlan.resetRunId).toBe('plan-2');
  expect(sincePlan.runs).toEqual([
    {
      run_id: 'check-3',
      completed_at: '1970-01-01T00:00:10.000Z',
      result: { round: 'check-3' },
      asks: [],
    },
    {
      run_id: 'check-4',
      completed_at: '1970-01-01T00:00:14.000Z',
      result: { round: 'check-4' },
      asks: [],
    },
  ]);
  const all = await historyOf(store, 'check');
  expect(all.resetRunId).toBeNull();
  expect(all.runs.map(entry => entry.run_id)).toEqual(['check-1', 'check-2', 'check-3', 'check-4']);
  // A reset workflow that has not completed on the item leaves every run in the window.
  const neverReset = await historyOf(store, 'check', 'land');
  expect(neverReset.resetRunId).toBeNull();
  expect(neverReset.runs).toHaveLength(4);
});

test('a history leaves out runs that did not complete, and a completed run with no result reads null', async () => {
  const runs = [
    runOf('failed', 'check', 1, 2, 'failed'),
    runOf('cancelled', 'check', 3, 4, 'cancelled'),
    { ...runOf('running', 'check', 5, 6, 'running'), completed_at: null },
    runOf('quiet', 'check', 7, 8),
    runOf('done', 'check', 9, 10),
  ];
  const { store } = historyStore(runs, new Map([['done', { ok: true }]]));
  const { runs: entries } = await historyOf(store, 'check');
  expect(entries.map(entry => [entry.run_id, entry.result])).toEqual([
    ['quiet', null],
    ['done', { ok: true }],
  ]);
});

test('a history entry holds the asks its run left, with their answers and how they closed', async () => {
  const runs = [runOf('check-1', 'check', 1, 2), runOf('check-2', 'check', 3, 4)];
  const named = (row: StoredItemAsk) => ({ ...row, ask: { ...row.ask, name: 'route' } });
  const asks: StoredItemAsk[] = [
    askOf('check-1', 1, {
      as: 'answered',
      answer: { decision: 'other', text: 'do neither' },
      act,
    }),
    askOf('check-1', 0, { as: 'answered', answer: { decision: 'ship', text: 'ship it' }, act }),
    askOf('check-1', 2, { as: 'withdrawn', act }),
    askOf('check-1', 3, { as: 'replaced', at: act.at, byRunId: 'check-2' }),
    named(askOf('check-2', 0, null)),
    // Another workflow's ask on the item is not this history's.
    { ...askOf('build-1', 0, null), workflowName: 'build' },
  ];
  const { store } = historyStore(runs, new Map(), asks);
  const { runs: entries } = await historyOf(store, 'check');
  const recommendation = { option: 'fix', why: 'safer' };
  expect(entries.map(entry => entry.asks)).toEqual([
    [
      {
        question: 'question 0',
        recommendation,
        answer: { option: 'ship', text: 'ship it' },
        closed: 'answered',
      },
      {
        question: 'question 1',
        recommendation,
        answer: { option: 'other', text: 'do neither' },
        closed: 'answered',
      },
      { question: 'question 2', recommendation, answer: null, closed: 'withdrawn' },
      { question: 'question 3', recommendation, answer: null, closed: 'replaced' },
    ],
    [{ name: 'route', question: 'question 0', recommendation, answer: null, closed: null }],
  ]);
});

test('a run that completed in the same second as the reset counts on the side it completed on', async () => {
  // Rows come in start order; SQLite keeps whole seconds, so all three complete together.
  // The reset started first and completed second: the event order says so.
  const runs = [
    runOf('plan', 'plan', 1, 5),
    runOf('before', 'check', 2, 5),
    runOf('after', 'check', 3, 5),
  ];
  const results = new Map(runs.map(run => [run.id, null]));
  const { store } = historyStore(runs, results, [], ['before', 'plan', 'after']);
  const window = await historyOf(store, 'check', 'plan');
  expect(window.resetRunId).toBe('plan');
  expect(window.runs.map(entry => entry.run_id)).toEqual(['after']);
});

test('a run that started before the reset and completed after it is in the window, in completion order', async () => {
  const runs = [
    runOf('long', 'check', 1, 10),
    runOf('plan', 'plan', 2, 5),
    runOf('short', 'check', 6, 8),
  ];
  const results = new Map(runs.map(run => [run.id, null]));
  const { store } = historyStore(runs, results, [], ['plan', 'short', 'long']);
  const window = await historyOf(store, 'check', 'plan');
  expect(window.runs.map(entry => entry.run_id)).toEqual(['short', 'long']);
});

test('a completion recorded before events were ordered is older than every ordered one', async () => {
  // `legacy` has no event order, so it completed before ordering existed, whatever its
  // timestamp reads; the reset after it clears it.
  const runs = [runOf('plan', 'plan', 1, 2), runOf('legacy', 'check', 3, 9)];
  const results = new Map(runs.map(run => [run.id, null]));
  const { store } = historyStore(runs, results, [], ['plan']);
  expect((await historyOf(store, 'check', 'plan')).runs).toEqual([]);
});

test('an unreadable ask row of a run in the window fails the history instead of reading part of it', async () => {
  const runs = [runOf('plan', 'plan', 1, 2), runOf('check-1', 'check', 3, 4)];
  const { store } = historyStore(runs, new Map(), [
    { type: 'degraded', reason: 'run_unreadable', runId: 'check-1' },
  ]);
  await expect(historyOf(store, 'check', 'plan')).rejects.toThrow(
    'the asks of item runs check-1 did not read'
  );
  // An unreadable ask row of a run outside the window does not stop the read.
  const { store: outside } = historyStore(runs, new Map(), [
    { type: 'degraded', reason: 'run_unreadable', runId: 'plan' },
  ]);
  expect((await historyOf(outside, 'check', 'plan')).runs).toHaveLength(1);
});

test('a history with no run of its workflow on the item is an empty list', async () => {
  const { store, reads } = historyStore([runOf('plan', 'plan', 1, 2)]);
  expect(await historyOf(store, 'check', 'plan')).toEqual({
    kind: 'history',
    runs: [],
    resetRunId: 'plan',
  });
  expect(reads.asks).toBe(0);
});

test('a result and a history read the item runs once', async () => {
  const runs = [runOf('check-1', 'check', 1, 2), runOf('check-2', 'check', 3, 4)];
  const { store, reads } = historyStore(runs, new Map([['check-2', { last: true }]]));
  const read = await readItemInputs(
    store,
    item,
    new Map([
      ['latest', { kind: 'result', workflow: 'check' }],
      ['rounds', { kind: 'history', workflow: 'check' }],
    ])
  );
  expect(reads).toEqual({ itemRuns: 1, asks: 1 });
  expect(read.get('latest')).toEqual({
    kind: 'result',
    runId: 'check-2',
    result: { kind: 'result', value: { last: true } },
  });
  const rounds = read.get('rounds');
  expect(rounds?.kind === 'history' ? rounds.runs.map(entry => entry.result) : []).toEqual([
    null,
    { last: true },
  ]);
});

test('a history keeps every run and every whole result: it has no size bound', async () => {
  const runs = Array.from({ length: 150 }, (_, index) =>
    runOf(`check-${String(index)}`, 'check', index * 2, index * 2 + 1)
  );
  const large = 'x'.repeat(40_000);
  const { store } = historyStore(
    runs,
    new Map(runs.map(run => [run.id, run.id === 'check-0' ? { large } : { id: run.id }]))
  );
  const { runs: entries } = await historyOf(store, 'check');
  expect(entries.map(entry => entry.run_id)).toEqual(runs.map(run => run.id));
  expect(entries[0]?.result).toEqual({ large });
});

test('a started run receives its history as a list, with the answers and recommendations its asks hold', async () => {
  const round = runOf('check-1', 'check', 1, 2);
  const { store } = historyStore([round], new Map([['check-1', { verdict: 'fix' }]]), [
    askOf('check-1', 0, { as: 'answered', answer: { decision: 'ship', text: 'ship it' }, act }),
  ]);
  let written: Record<string, unknown> | undefined;
  const deps = {
    store: {
      ...store,
      getItem: async () => item,
      updateWorkflowRun: async (_id: string, update: { metadata: Record<string, unknown> }) => {
        written = update.metadata;
      },
    },
  } as unknown as WorkflowDeps;
  const platform = {
    sendMessage: async () => undefined,
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'test',
  } as unknown as IWorkflowPlatform;
  const starting = { ...older, id: 'reader', status: 'running' as const, completed_at: null };
  const started = await resolveItemInputs(
    deps,
    platform,
    'conversation',
    starting,
    new Map([['rounds', { kind: 'history', workflow: 'check' }]]),
    { observation: { kind: 'not_git' } } as never
  );
  expect(started.stopped).toBe(false);
  // The node reads its inputs from the run's metadata: the value is the list itself.
  const delivered = readSubrunMetadata(written).inputs?.rounds;
  expect(Array.isArray(delivered)).toBe(true);
  expect(delivered).toEqual([
    {
      run_id: 'check-1',
      completed_at: '1970-01-01T00:00:02.000Z',
      result: { verdict: 'fix' },
      asks: [
        {
          question: 'question 0',
          recommendation: { option: 'fix', why: 'safer' },
          answer: { option: 'ship', text: 'ship it' },
          closed: 'answered',
        },
      ],
    },
  ]);
});

const trackTempRoot = trackTempRoots();
const host = { kind: 'host' } as const;

// The production reader's own selector list: an inherited one would point the test's
// commits at another repository while the reader reads this one.
const gitEnv = withoutRepositorySelectors(process.env);

/** A scratch repository with commit X. */
function scratchRepo(): { cwd: string; git: (...args: string[]) => string } {
  const cwd = trackTempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-result-commit-'))));
  const git = (...args: string[]): string => {
    const run = Bun.spawnSync(
      [
        'git',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      // An inherited GIT_DIR would point every command at another repository.
      { cwd, env: gitEnv }
    );
    if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.toString()}`);
    return run.stdout.toString().trim();
  };
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'X');
  return { cwd, git };
}

/**
 * Another process moves the checkout from X to Y while the run judges, then back to X
 * before the returns node completes: every commit sample reads X.
 */
async function resultAfterExcursion(
  mutatesCheckout: boolean,
  excursion: 'none' | 'detached' | 'unlogged-branch'
) {
  const { cwd, git } = scratchRepo();
  const x = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'Y');
  const y = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach', x);
  if (excursion === 'unlogged-branch') {
    // HEAD keeps its log; the branch it is on has none.
    git('config', 'core.logAllRefUpdates', 'false');
    git('branch', 'judged', x);
    git('checkout', '-q', 'judged');
    git('worktree', 'add', '-q', '--detach', trackTempRoot(`${cwd}-other`));
  }
  const returnsCheckout: ReturnsCheckout = {
    nodeId: 'judge',
    ...(mutatesCheckout ? {} : { startMark: await readCheckoutMark(cwd, host) }),
  };
  const run = {
    cwd,
    execContext: host,
    returnsCheckout,
    workflow: { mutates_checkout: mutatesCheckout ? undefined : false },
    workflowRun: {
      checkout_baseline: {
        kind: 'git' as const,
        sampledAt: new Date().toISOString(),
        commit: x,
        tree: null,
        worktree: { status: 'clean' as const },
      },
    },
  };
  const ctx = { ...run, stepNamePrefix: '' };
  const moveAway = (): void => {
    if (excursion === 'detached') {
      git('checkout', '-q', '--detach', y);
      git('checkout', '-q', '--detach', x);
    } else if (excursion === 'unlogged-branch') {
      // Another worktree moves the branch, which writes this checkout's HEAD log not at all.
      git('-C', `${cwd}-other`, 'update-ref', 'refs/heads/judged', y);
      git('-C', `${cwd}-other`, 'update-ref', 'refs/heads/judged', x);
    }
  };
  // A run that skips the checkout rule is exposed from its start; one the rule judges is
  // exposed only to a writer that ignores it, after its returns node.
  if (!mutatesCheckout) moveAway();
  await observeReturnsCheckout(ctx, 'judge', { state: 'completed' }, undefined);
  if (mutatesCheckout) moveAway();
  return { x, held: (await sampleResultCommit(run, 'run-1')).resultCommit };
}

test('a run that skips the checkout rule holds at no commit when its checkout moved and came back', async () => {
  const { held } = await resultAfterExcursion(false, 'detached');
  expect(held).toEqual({ held: false, reason: 'moved' });
});

test('a run that skips the checkout rule holds at its commit when nothing moved', async () => {
  const { x, held } = await resultAfterExcursion(false, 'none');
  expect(held).toEqual({ held: true, commit: x });
});

test('a run holds at no commit when its checkout moved and came back after its returns node', async () => {
  const { held } = await resultAfterExcursion(true, 'detached');
  expect(held).toEqual({ held: false, reason: 'moved' });
});

test('a result holds at no commit when its branch keeps no log, before or after its returns node', async () => {
  for (const mutatesCheckout of [false, true]) {
    const { held } = await resultAfterExcursion(mutatesCheckout, 'unlogged-branch');
    expect(held).toEqual({ held: false, reason: 'unobserved' });
  }
});

test('a result holds at no commit when its checkout moved and came back while the returns node was observed', async () => {
  const { cwd, git } = scratchRepo();
  const x = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'Y');
  const y = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach', x);
  const run = {
    cwd,
    execContext: host,
    returnsCheckout: { nodeId: 'judge' } satisfies ReturnsCheckout,
    workflow: { mutates_checkout: undefined },
    workflowRun: { checkout_baseline: null },
  };
  // Once, another process moves the checkout X→Y→X right after the returns sample answered:
  // inside the observation, after its sample, where a mark read after the sample would
  // already include the move and so hide it.
  const realSample = checkout.sampleCheckout;
  const sampler = spyOn(checkout, 'sampleCheckout').mockImplementationOnce(async (...args) => {
    const sample = await realSample(...args);
    git('checkout', '-q', '--detach', y);
    git('checkout', '-q', '--detach', x);
    return sample;
  });
  try {
    await observeReturnsCheckout(
      { ...run, stepNamePrefix: '' },
      'judge',
      { state: 'completed' },
      undefined
    );
    expect((await sampleResultCommit(run, 'run-1')).resultCommit).toEqual({
      held: false,
      reason: 'moved',
    });
  } finally {
    sampler.mockRestore();
  }
});
