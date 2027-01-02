import { expect, test } from 'bun:test';
import type { OutcomeWords } from '../../routes/board/standing';
import type { ItemRead } from '../../skills/items';
import { runStatusLabel } from '../../lib/run-status';
import { isSurveyedBacklog, packBoard, projectSurveyed, projectSetAside } from './board-numbers';

type Link = ItemRead['links'][number];

/** An item of pack `flow` standing `state`, with runs started at `starts` (SQLite form, no Z). */
function item(
  key: string,
  state: ItemRead['standing']['state'],
  rest: {
    starts?: string[];
    mergedAt?: string;
    links?: Link[];
    status?: string;
    outcome?: string;
    observes?: boolean;
    queued?: boolean;
    queuedMovesItem?: boolean;
    held?: boolean;
    skipped?: boolean;
    refused?: boolean;
  } = {}
): ItemRead {
  const starts = rest.starts ?? ['2026-11-20 10:00:00'];
  return {
    item: { id: key, projectKey: 'p', key, title: key },
    standing: { runId: starts.length === 0 ? null : 'r0', state, pack: 'flow' },
    runs: starts.map((startedAt, i) => ({
      id: `r${String(i)}`,
      startedAt,
      completedAt: startedAt,
      status: rest.status ?? 'completed',
      outcome: rest.outcome ?? null,
      observes: rest.observes ?? false,
    })),
    queued: rest.queued === true ? [{ movesItem: rest.queuedMovesItem ?? true }] : [],
    held: rest.held === true ? [{}] : [],
    skipped: rest.skipped === true ? [{}] : [],
    questions: rest.refused === true ? [{ kind: 'refused_start' }] : [],
    links: rest.links ?? [],
    merged: rest.mergedAt === undefined ? null : { at: rest.mergedAt },
    ended: null,
  } as unknown as ItemRead;
}

/** Words every outcome by a marker, so a test sees `howItEnded` used them. */
const words = (): OutcomeWords => (_run, outcome) => `words for ${outcome}`;
const surveyWords = words();

/**
 * An item only an observing run has touched: its one run recorded `observes` and finished with
 * `outcome`, and it stands at no run.
 */
const surveyed = (key: string, outcome: string, start = '2026-11-20 10:00:00'): ItemRead => {
  const read = item(key, 'resting', { starts: [start], outcome, observes: true });
  return { ...read, standing: { ...read.standing, runId: null } };
};

const hasPart: Link = {
  kind: 'part_of',
  direction: 'incoming',
  ended: null,
} as unknown as Link;
const partOfOrder: Link = {
  kind: 'part_of',
  direction: 'outgoing',
  other: { id: 'order', projectKey: 'p', key: 'order' },
  ended: null,
} as unknown as Link;

const NOW = new Date(2026, 10, 24, 12, 0);
/** `days` local days before NOW's day, at 09:00 local, as an ISO instant. */
const daysAgo = (days: number): string => new Date(2026, 10, 24 - days, 9, 0).toISOString();

test('the median runs from the earliest run start to the merge, over the merged items', () => {
  const merged = (key: string, starts: string[], mergedAt: string): ItemRead =>
    item(key, 'done', { starts, mergedAt });
  const odd = packBoard(
    [
      // Its later-listed run started first: 2 h, not 1 h.
      merged('a', ['2026-11-20 10:00:00', '2026-11-20 09:00:00'], '2026-11-20T11:00:00Z'),
      merged('b', ['2026-11-20 10:00:00'], '2026-11-20T10:30:00Z'),
      merged('c', ['2026-11-20 10:00:00'], '2026-11-20T14:00:00Z'),
      // No run: no time to merged.
      merged('d', [], '2026-11-20T10:00:00Z'),
    ],
    'flow',
    NOW
  );
  expect(odd.numbers.medianToMergedMs).toBe(2 * 3600_000);
  const even = packBoard(
    [
      merged('a', ['2026-11-20 10:00:00'], '2026-11-20T11:00:00Z'),
      merged('b', ['2026-11-20 10:00:00'], '2026-11-20T13:00:00Z'),
    ],
    'flow',
    NOW
  );
  expect(even.numbers.medianToMergedMs).toBe(2 * 3600_000);
  expect(packBoard([], 'flow', NOW).numbers.medianToMergedMs).toBeNull();
});

test('Merged lists the last seven local days, newest first; today and the total count apart', () => {
  const board = packBoard(
    [
      item('old', 'done', { mergedAt: daysAgo(7) }),
      item('edge', 'done', { mergedAt: daysAgo(6) }),
      item('today', 'done', { mergedAt: daysAgo(0) }),
      item('moving', 'running'),
    ],
    'flow',
    NOW
  );
  expect(board.merged.recent.map(read => read.item.key)).toEqual(['today', 'edge']);
  expect(board.merged.earlier.map(read => read.item.key)).toEqual(['old']);
  expect(board.numbers).toMatchObject({
    inFlight: 1,
    mergedToday: 1,
    mergedRecent: 2,
    merged: 3,
    total: 4,
  });
});

test('a work order counts only on a stage or by its own merge; set-aside items are not on the board', () => {
  const board = packBoard(
    [
      // Done through its parts, with no merge of its own: only in the work-orders strip.
      item('order', 'done', { links: [hasPart] }),
      // #157's shape: an order whose own change merged is a merged item like any other.
      item('merged-order', 'done', { links: [hasPart], mergedAt: daysAgo(2) }),
      item('running-order', 'running', { links: [hasPart] }),
      item('dropped', 'done'),
      item('cancelled', 'resting', { status: 'cancelled' }),
      item('failed', 'failed'),
      item('merged', 'done', { mergedAt: daysAgo(1) }),
    ],
    'flow',
    NOW
  );
  expect(board.onBoard.map(read => read.item.key)).toEqual([
    'running-order',
    'failed',
    'merged',
    'merged-order',
  ]);
  expect(board.merged.recent.map(read => read.item.key)).toEqual(['merged', 'merged-order']);
  expect(board.numbers).toMatchObject({ merged: 2, total: 4 });
});

test('an item ended without merging or at rest is set aside, with why; a failed one or an order is not', () => {
  const aside = projectSetAside(
    [
      item('order', 'resting', { links: [hasPart] }),
      item('failed', 'failed'),
      item('cancelled', 'resting', { status: 'cancelled', starts: ['2026-11-21 10:00:00'] }),
      item('no-outcome', 'resting'),
      item('no-outcome-done', 'done', { starts: ['2026-11-22 10:00:00'] }),
      item('dropped', 'done', { starts: ['2026-11-23 10:00:00'], outcome: 'drop' }),
    ],
    words
  );
  expect(aside.map(entry => [entry.read.item.key, entry.why])).toEqual([
    // `howItEnded`: the run's outcome in the words given, else Done.
    ['dropped', 'words for drop'],
    ['no-outcome-done', 'Done'],
    ['cancelled', 'Cancelled'],
    ['no-outcome', 'Ended with no outcome'],
  ]);
});

test('an item only a survey read is backlog with its verdict, not set aside, newest first', () => {
  const late = surveyed('late', 'drop', '2026-11-21 10:00:00');
  const early = surveyed('early', 'hold', '2026-11-20 10:00:00');
  expect(isSurveyedBacklog(late)).toBe(true);
  expect(projectSetAside([late, early], words)).toEqual([]);
  expect(projectSurveyed([late, early], surveyWords)).toEqual([
    { read: late, run: late.runs[0], verdict: 'words for drop', at: '2026-11-21 10:00:00' },
    { read: early, run: early.runs[0], verdict: 'words for hold', at: '2026-11-20 10:00:00' },
  ]);
  // Backlog is not on the board's numbers: only the moving item counts.
  expect(packBoard([late, early, item('running', 'running')], 'flow', NOW).numbers.total).toBe(1);
});

test('an item a step ran is set aside at rest, never backlog', () => {
  const ran = item('ran', 'resting', { outcome: 'drop' });
  expect(isSurveyedBacklog(ran)).toBe(false);
  expect(projectSurveyed([ran], surveyWords)).toEqual([]);
  expect(projectSetAside([ran], words).map(entry => entry.read.item.key)).toEqual(['ran']);
});

test('a survey still running is backlog with its state, not set aside', () => {
  const read = item('live', 'resting', { starts: ['2026-11-22 10:00:00'], observes: true });
  const running: ItemRead = {
    ...read,
    standing: { ...read.standing, runId: null },
    runs: read.runs.map((run): ItemRead['runs'][number] => ({
      ...run,
      completedAt: null,
      status: 'running',
      outcome: null,
    })),
  };
  expect(isSurveyedBacklog(running)).toBe(true);
  expect(projectSetAside([running], words)).toEqual([]);
  expect(projectSurveyed([running], surveyWords)).toEqual([
    { read: running, run: running.runs[0], verdict: 'Surveying', at: '2026-11-22 10:00:00' },
  ]);
});

test('a survey rerun in progress keeps the verdict the previous run left', () => {
  const read = item('rerun', 'resting', {
    starts: ['2026-11-20 10:00:00', '2026-11-22 10:00:00'],
    outcome: 'drop',
    observes: true,
  });
  const rerunning: ItemRead = {
    ...read,
    standing: { ...read.standing, runId: null },
    runs: read.runs.map((run): ItemRead['runs'][number] =>
      run.id === 'r1' ? { ...run, completedAt: null, status: 'running', outcome: null } : run
    ),
  };
  expect(projectSurveyed([rerunning], surveyWords)).toEqual([
    {
      read: rerunning,
      run: rerunning.runs[0],
      verdict: 'words for drop',
      at: '2026-11-20 10:00:00',
    },
  ]);
});

test('a failed survey rerun reads as failed, not the verdict the earlier run left', () => {
  const read = item('failed-rerun', 'resting', {
    starts: ['2026-11-20 10:00:00', '2026-11-22 10:00:00'],
    outcome: 'drop',
    observes: true,
  });
  const failed: ItemRead = {
    ...read,
    standing: { ...read.standing, runId: null },
    runs: read.runs.map((run): ItemRead['runs'][number] =>
      run.id === 'r1'
        ? {
            ...run,
            completedAt: '2026-11-22 11:00:00',
            status: 'failed',
            outcome: null,
          }
        : run
    ),
  };
  expect(projectSurveyed([failed], surveyWords)).toEqual([
    {
      read: failed,
      run: failed.runs[1],
      verdict: 'Survey failed',
      at: '2026-11-22 11:00:00',
    },
  ]);
});

test('a terminal survey with no outcome reads its state, not an earlier verdict', () => {
  const failed = item('failed-survey', 'resting', {
    starts: ['2026-11-22 10:00:00'],
    observes: true,
    status: 'failed',
  });
  const completed = item('completed-survey', 'resting', {
    starts: ['2026-11-21 10:00:00'],
    observes: true,
    status: 'completed',
  });
  const entries = projectSurveyed([failed, completed], surveyWords);
  expect(entries.map(entry => [entry.read.item.key, entry.run.status])).toEqual([
    ['failed-survey', 'failed'],
    ['completed-survey', 'completed'],
  ]);
  expect(new Set(entries.map(entry => entry.verdict)).size).toBe(2);
});

test('a run that did not end by itself reads in both lists as the rest of the console names it', () => {
  const ending = (
    status: 'failed' | 'cancelled',
    facts: Partial<ItemRead['runs'][number]>,
    observes: boolean
  ): ItemRead => {
    const read = item('ending', 'resting', { status, observes });
    return { ...read, runs: read.runs.map(run => ({ ...run, ...facts })) };
  };
  const stopReason = { reason: 'process_terminated', signal: 'SIGINT' } as const;
  const cancelledByNode = { nodeId: 'stop', reason: 'nothing to do' };
  const verdictOf = (read: ItemRead): string | undefined =>
    projectSurveyed([read], surveyWords)[0]?.verdict;
  expect(verdictOf(ending('failed', { stopReason }, true))).toBe(
    runStatusLabel({ status: 'failed', stopReason })
  );
  const byNode = runStatusLabel({ status: 'cancelled', cancelledByNode });
  expect(verdictOf(ending('cancelled', { cancelledByNode }, true))).toBe(byNode);
  expect(
    projectSetAside([ending('cancelled', { cancelledByNode }, false)], words).map(e => e.why)
  ).toEqual([byNode]);
});

test('the verdict is worded from the run the projection selected', () => {
  const surveyedRun = item('pack-a', 'resting', { outcome: 'ready', observes: true }).runs[0];
  if (surveyedRun === undefined) throw new Error('Expected the survey run');
  const read: ItemRead = {
    ...item('multi-pack', 'resting', {
      starts: ['2026-11-20 10:00:00', '2026-11-22 10:00:00'],
      observes: true,
    }),
    standing: { runId: null, state: 'resting', pack: 'pack-b' },
    runs: [
      { ...surveyedRun, pack: { key: 'pack-a', workflow: 'survey' } },
      {
        ...surveyedRun,
        id: 'r1',
        pack: { key: 'pack-b', workflow: 'survey' },
        startedAt: '2026-11-22 10:00:00',
        completedAt: null,
        status: 'running',
        outcome: null,
      },
    ],
  };
  const seen: string[] = [];
  const packWords: OutcomeWords = (run, outcome) => {
    seen.push(run.pack?.key ?? 'none');
    return `${run.pack?.key ?? 'none'}:${outcome}`;
  };
  expect(projectSurveyed([read], packWords)).toMatchObject([
    { run: read.runs[0], verdict: 'pack-a:ready' },
  ]);
  expect(seen).toEqual(['pack-a']);
});

test('a survey item an operator ended is set aside, never backlog', () => {
  const end: NonNullable<ItemRead['ended']> = {
    kind: 'ended',
    id: 'end-1',
    reason: 'operator ended the survey',
    at: '2026-11-21T10:00:00.000Z',
    via: 'cli',
    by: { declared: 'operator' },
    byProof: 'declared',
    fromRun: null,
  };
  const ended: ItemRead = {
    ...surveyed('ended', 'drop'),
    ended: end,
  };
  expect(isSurveyedBacklog(ended)).toBe(false);
  expect(projectSurveyed([ended], surveyWords)).toEqual([]);
  expect(projectSetAside([ended], words).map(entry => entry.read.item.key)).toEqual(['ended']);
});

test('a surveyed item an order started is no longer backlog', () => {
  const read = surveyed('ordered', 'drop');
  const survey = read.runs[0];
  if (survey === undefined) throw new Error('Expected the survey run');
  const step: ItemRead['runs'][number] = {
    ...survey,
    id: 'r-step',
    workflow: 'build',
    observes: false,
    outcome: null,
    status: 'pending',
  };
  const ordered: ItemRead = {
    ...read,
    standing: { runId: 'r-step', state: 'queued', pack: 'flow' },
    runs: [...read.runs, step],
  };
  expect(isSurveyedBacklog(ordered)).toBe(false);
  expect(projectSurveyed([ordered], surveyWords)).toEqual([]);
  expect(packBoard([ordered], 'flow', NOW).moving.map(entry => entry.item.key)).toEqual([
    'ordered',
  ]);
});

test('with a placement, a moving item at no stage is set aside and on no count', () => {
  const placed = item('placed', 'running');
  const lost = item('lost', 'waiting');
  const place = (read: ItemRead): string | undefined =>
    read.item.key === 'placed' ? 'build' : undefined;
  const board = packBoard([placed, lost], 'flow', NOW, place);
  expect(board.moving.map(read => read.item.key)).toEqual(['placed']);
  expect(board.unplaced.map(read => read.item.key)).toEqual(['lost']);
  expect(board.onBoard.map(read => read.item.key)).toEqual(['placed']);
  expect(board.numbers.inFlight).toBe(1);
  expect(board.numbers.total).toBe(1);
  // Until the pack is read there is no placement, and every moving item counts.
  expect(packBoard([placed, lost], 'flow', NOW).moving.length).toBe(2);
  // Set aside says why, since its run started.
  expect(projectSetAside([placed, lost], words, [{ read: lost, why: 'On no stage' }])).toEqual([
    { read: lost, why: 'On no stage', since: '2026-11-20 10:00:00' },
  ]);
});

test('a queued observed item stays off the moving counts and the unplaced set-aside strip', () => {
  const read = item('observed', 'queued', { observes: true });
  const observed: ItemRead = { ...read, standing: { ...read.standing, runId: null } };
  const withoutPlace = packBoard([observed], 'flow', NOW);
  expect(withoutPlace.moving).toEqual([]);
  expect(withoutPlace.numbers.inFlight).toBe(0);
  const unplaced = packBoard([observed], 'flow', NOW, () => undefined);
  expect(unplaced.moving).toEqual([]);
  expect(unplaced.unplaced).toEqual([]);
  expect(unplaced.onBoard).toEqual([]);
  expect(unplaced.numbers.total).toBe(0);
  expect(projectSetAside([], words, [{ read: observed, why: 'On no stage' }])).toEqual([]);
});

test('a queued or held step start keeps a surveyed item on the board, not in backlog', () => {
  for (const read of [
    item('queued-start', 'queued', { observes: true, queued: true }),
    item('held-start', 'queued', { observes: true, held: true }),
  ]) {
    expect(isSurveyedBacklog(read)).toBe(false);
    expect(projectSurveyed([read], surveyWords)).toEqual([]);
    expect(
      projectSetAside([], words, [{ read, why: 'On no stage' }]).map(entry => entry.read.item.key)
    ).toEqual([read.item.key]);
  }
});

test('a queued observer rerun keeps its earlier verdict and stays out of Set aside', () => {
  const rerun = item('observer-rerun', 'queued', {
    observes: true,
    outcome: 'drop',
    queued: true,
    queuedMovesItem: false,
  });
  expect(isSurveyedBacklog(rerun)).toBe(true);
  expect(projectSurveyed([rerun], surveyWords).map(entry => entry.verdict)).toEqual([
    'words for drop',
  ]);
  expect(
    projectSetAside([], words, [{ read: rerun, why: 'On no stage' }]).map(
      entry => entry.read.item.key
    )
  ).toEqual([]);
});

test('a refused start keeps a surveyed item in the decision group, not in backlog', () => {
  const refused = item('refused', 'stopped', { observes: true, refused: true });
  expect(isSurveyedBacklog(refused)).toBe(false);
  expect(projectSurveyed([refused], surveyWords)).toEqual([]);
  expect(packBoard([refused], 'flow', NOW).decide.map(read => read.item.key)).toEqual(['refused']);
});

test('a work order and its members are never observed backlog', () => {
  for (const read of [
    item('order', 'resting', { observes: true, links: [hasPart] }),
    item('member', 'resting', { observes: true, links: [partOfOrder] }),
  ]) {
    expect(isSurveyedBacklog(read)).toBe(false);
    expect(projectSurveyed([read], surveyWords)).toEqual([]);
  }
});

test('an observer-only merged item stays merged and out of the observed projection', () => {
  const merged = item('observed-merged', 'done', {
    observes: true,
    mergedAt: daysAgo(1),
  });
  expect(isSurveyedBacklog(merged)).toBe(false);
  expect(projectSurveyed([merged], surveyWords)).toEqual([]);
  expect(packBoard([merged], 'flow', NOW).merged.recent.map(read => read.item.key)).toEqual([
    'observed-merged',
  ]);
});
