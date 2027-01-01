import { describe, expect, test } from 'bun:test';
import type { WindowItem, WindowItemRun } from './item-read';
import { evaluateItemMetrics } from './item-metrics';
import type { ItemMetricDefinition } from './schemas/item-metric';

/** A run of the pack `kit`, whose public name is its `name:`, unless `pack` says otherwise. */
function run(
  workflow: string,
  startedAt: string,
  outcome: string | null = null,
  pack: WindowItemRun['pack'] = { key: 'kit', workflow }
): WindowItemRun {
  return {
    id: `${workflow}-${startedAt}`,
    workflow,
    pack,
    observes: false,
    status: 'completed',
    outcome,
    startedAt,
    completedAt: startedAt,
    cancelledByNode: null,
    cause: null,
    awaitingExecution: null,
    startLimit: null,
    spend: { usd: null, inputTokens: null, outputTokens: null },
    heldBehind: null,
    operatorPause: null,
    hasResult: false,
    resultCommit: null,
    changeSize: null,
    prHead: null,
  };
}

function read(key: string, runs: WindowItemRun[], mergedAt: string | null): WindowItem {
  return {
    item: { id: key, projectKey: 'acme/web', key },
    project: null,
    standing: { runId: runs.at(-1)?.id ?? null, state: 'resting', pack: null },
    runs,
    queued: [],
    skipped: [],
    withdrawn: [],
    holds: [],
    runLimit: null,
    startLimits: [],
    waits: [],
    held: [],
    preparing: [],
    questions: [],
    answers: [],
    links: [],
    pullRequest: null,
    landing: null,
    runConfig: null,
    priority: null,
    ended: null,
    workOrder: null,
    dependsOn: [],
    merged:
      mergedAt === null
        ? null
        : {
            change: `https://forge.example/${key}`,
            commit: null,
            at: mergedAt,
            recordedAt: mergedAt,
            via: 'cli',
            fromRun: null,
          },
    degraded: [],
  };
}

// a: built, reviewed twice, merged 10 hours after its first run. b: built, reviewed once,
// merged 4 hours after. c: built and still under review, not merged.
const reads = [
  read(
    'a',
    [
      run('build', '2026-11-01T00:00:00.000Z', 'built'),
      run('review', '2026-11-01T02:00:00.000Z', 'changes'),
      run('review', '2026-11-01T05:00:00.000Z', 'approved'),
    ],
    '2026-11-01T10:00:00.000Z'
  ),
  read(
    'b',
    [
      run('build', '2026-11-02T00:00:00.000Z', 'built'),
      run('review', '2026-11-02T01:00:00.000Z', 'approved'),
    ],
    '2026-11-02T04:00:00.000Z'
  ),
  read(
    'c',
    [run('build', '2026-11-03T00:00:00.000Z', 'built'), run('review', '2026-11-03T01:00:00.000Z')],
    null
  ),
];

const evaluate = (definition: ItemMetricDefinition) =>
  evaluateItemMetrics([definition], reads, 'kit')[0];

describe('item metrics', () => {
  test('merge rate is the share of items that carry the merged fact', () => {
    expect(evaluate({ name: 'merge_rate', op: 'share', where: { merged: true } })).toEqual({
      name: 'merge_rate',
      op: 'share',
      value: 2 / 3,
      numerator: 2,
      denominator: 3,
    });
  });

  test('review rounds per merged item counts the declared workflow over merged items only', () => {
    expect(
      evaluate({
        name: 'rounds',
        op: 'count',
        of: 'runs',
        runs: { workflow: ['review'] },
        items: { merged: true },
      })
    ).toEqual({ name: 'rounds', op: 'count', value: 1.5, total: 3, n: 2 });
  });

  test('a duration is the mean over items with both times, and the rest are missing', () => {
    expect(
      evaluate({
        name: 'lead_time',
        op: 'duration',
        from: { run: 'first', at: 'started' },
        to: 'merged',
      })
    ).toEqual({ name: 'lead_time', op: 'duration', value: 7, unit: 'hours', n: 2, missing: 1 });
  });

  test('a grouped figure is reported per group beside the whole', () => {
    const result = evaluate({
      name: 'merged_by_last_outcome',
      op: 'share',
      where: { merged: true },
      group_by: 'last_run.outcome',
    });
    expect(result?.groups).toEqual([
      { group: 'approved', op: 'share', value: 1, numerator: 2, denominator: 2 },
      { group: null, op: 'share', value: 0, numerator: 0, denominator: 1 },
    ]);
  });

  test("a workflow is the declaring pack's own by its name:, never another pack's or an unrecorded run's", () => {
    const own = run('acme/kit:check', '2026-11-01T00:00:00.000Z', null, {
      key: 'acme.kit',
      workflow: 'review',
    });
    const foreign = run('review', '2026-11-01T01:00:00.000Z', null, {
      key: 'other',
      workflow: 'review',
    });
    const unrecorded = run('review', '2026-11-01T02:00:00.000Z', null, null);
    const [result] = evaluateItemMetrics(
      [
        {
          name: 'rounds',
          op: 'count',
          of: 'runs',
          runs: { workflow: ['review'] },
          group_by: 'first_run.workflow',
        },
      ],
      [
        read('own-first', [own, foreign, unrecorded], null),
        read('foreign-first', [foreign], null),
        read('unrecorded-first', [unrecorded], null),
      ],
      'acme.kit'
    );
    expect(result).toMatchObject({
      total: 1,
      n: 3,
      groups: [
        { group: 'review', total: 1, n: 1 },
        { group: null, total: 0, n: 2 },
      ],
    });
  });

  test('an empty population has no value', () => {
    expect(
      evaluateItemMetrics([{ name: 'none', op: 'share', where: { merged: true } }], [], 'kit')[0]
    ).toEqual({ name: 'none', op: 'share', value: null, numerator: 0, denominator: 0 });
  });
});
