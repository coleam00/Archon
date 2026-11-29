import { describe, expect, test } from 'bun:test';
import { collectAnsweredRecords, computeAttentionOverturnRates } from './attention-overturn-stats';
import type { ProjectRef } from './attention-queue';
import type { ItemAskAct, StoredItemAsk } from './schemas/item-ask';

const PROJECT_A: ProjectRef = { key: 'acme/a', codebaseId: 'cb-a', name: 'a' };
const PROJECT_B: ProjectRef = { key: 'acme/b', codebaseId: 'cb-b', name: 'b' };

const makeAsk = (id: string, runId: string, by: ItemAskAct['by'], at: string): StoredItemAsk => ({
  id,
  runId,
  workflowName: 'triage',
  itemId: `item-${id}`,
  position: 0,
  openedAt: '2026-11-25T09:00:00.000Z',
  ask: {
    question: 'Approve?',
    context: 'Review change.',
    options: [{ id: 'yes', does: 'Yes', cost: 'None' }],
    recommendation: null,
    artifacts: [],
  },
  closed: {
    as: 'answered',
    answer: { decision: 'yes', text: '' },
    act: { at, by, via: 'cli', fromRun: null },
  },
});

describe('attention overturn statistics', () => {
  test('computes totals, byAnswerer, and byLabel rates across asks and waits', () => {
    const asks: StoredItemAsk[] = [
      makeAsk('ask-1', 'run-1', { declared: 'attention-manager' }, '2026-11-25T10:00:00.000Z'),
    ];

    const records = collectAnsweredRecords({
      waitStarts: [
        {
          runId: 'run-2',
          data: { occurrence: 'occ-1', labels: { stage: 'triage', risk: 'low', temp: 'x' } },
        },
        {
          runId: 'run-3',
          data: { occurrence: 'occ-2', labels: { stage: 'merge', risk: 'high' } },
        },
      ],
      attentionLabeled: [
        {
          runId: 'run-2',
          at: '2026-11-25T11:30:00.000Z',
          data: {
            occurrence: 'occ-1',
            set: { class: 'manual' },
            unset: ['temp'],
            revision: 2,
          },
        },
      ],
      waitAnswered: [
        {
          runId: 'run-2',
          at: '2026-11-25T12:00:00.000Z',
          data: { occurrence: 'occ-1', by: { declared: 'attention-manager' } },
        },
        {
          runId: 'run-3',
          at: '2026-11-25T12:30:00.000Z',
          data: { occurrence: 'occ-2', by: { userId: 'u-1' } },
        },
      ],
      answeredAsks: asks,
      askAnswered: [],
      projectOfRun: runId => (runId === 'run-1' || runId === 'run-2' ? PROJECT_A : PROJECT_B),
    });

    const stats = computeAttentionOverturnRates(records, [
      {
        runId: 'run-1',
        data: {
          ref: 'ask:ask-1',
          targetRunId: 'run-1',
          askId: 'ask-1',
          originalAnswerer: { declared: 'attention-manager' },
          labels: {},
          overturnedBy: { declared: 'operator' },
        },
      },
      // Duplicate overturn for the same ask does not double-count.
      {
        runId: 'run-1',
        data: {
          ref: 'ask:ask-1',
          targetRunId: 'run-1',
          askId: 'ask-1',
          originalAnswerer: { declared: 'attention-manager' },
          labels: {},
          overturnedBy: { declared: 'operator' },
        },
      },
    ]);

    expect(stats.totals).toEqual({ answered: 3, overturned: 1, overturnRate: 1 / 3 });
    expect(stats.byAnswerer).toEqual([
      {
        answerer: { declared: 'attention-manager' },
        answered: 2,
        overturned: 1,
        overturnRate: 0.5,
      },
      { answerer: { userId: 'u-1' }, answered: 1, overturned: 0, overturnRate: 0 },
    ]);
    expect(stats.byLabel).toEqual([
      { key: 'class', value: 'manual', answered: 1, overturned: 0, overturnRate: 0 },
      { key: 'risk', value: 'high', answered: 1, overturned: 0, overturnRate: 0 },
      { key: 'risk', value: 'low', answered: 1, overturned: 0, overturnRate: 0 },
      { key: 'stage', value: 'merge', answered: 1, overturned: 0, overturnRate: 0 },
      { key: 'stage', value: 'triage', answered: 1, overturned: 0, overturnRate: 0 },
    ]);

    const filtered = computeAttentionOverturnRates(records, [], {
      scope: { kind: 'project', project: PROJECT_A },
      labels: { class: 'manual' },
      since: new Date('2026-11-25T10:30:00.000Z'),
    });
    expect(filtered.totals).toEqual({ answered: 1, overturned: 0, overturnRate: 0 });
  });
});
