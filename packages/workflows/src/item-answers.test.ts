import { describe, expect, test } from 'bun:test';
import { itemAnswerTimeline } from './item-answers';
import type { StoredItemAsk } from './schemas/item-ask';
import type { ItemRuling } from './schemas/item-ruling';
import type { WorkflowEventRow } from './schemas/workflow-event';

const at = '2026-12-11T09:30:00.000Z';
const act = { at, via: 'cli' as const, by: null, byProof: null, fromRun: null };

const event = (
  runId: string,
  type: 'wait_answered' | 'approval_received',
  data: Record<string, unknown>
): WorkflowEventRow => ({
  id: `${runId}-${type}`,
  workflow_run_id: runId,
  event_type: type,
  step_index: null,
  step_name: 'review',
  data,
  created_at: at,
});

const ruling: ItemRuling = { kind: 'ruling', id: 'r-1', text: 'Keep it.', ...act, withdrawn: null };

const ask: StoredItemAsk = {
  id: 'ask-1',
  itemId: 'item-1',
  runId: 'plan-run',
  workflowName: 'plan',
  position: 0,
  ask: {
    question: 'Keep the flag?',
    context: 'Two readings.',
    options: [{ id: 'keep', does: 'Keep it.', cost: 'More to maintain.' }],
    recommendation: { option: 'keep', why: 'Nothing needs it gone.' },
    artifacts: [],
  },
  openedAt: '2026-12-11T09:00:00.000Z',
  closed: { as: 'answered', answer: { decision: 'keep', text: '' }, act },
};

describe("an item's answers", () => {
  test('on one instant: events by run id, then rulings, then asks, the last answer before its settle', () => {
    const { answers, unreadable } = itemAnswerTimeline({
      // Given in the opposite order to the one the list keeps.
      events: [
        event('run-b', 'wait_answered', { answer: { text: 'b' } }),
        event('run-a', 'approval_received', { decision: 'approved' }),
      ],
      rulings: [ruling],
      asks: [ask],
    });
    expect(unreadable).toEqual([]);
    expect(answers.map(answer => [answer.kind, 'runId' in answer ? answer.runId : null])).toEqual([
      ['gate', 'run-a'],
      ['attention', 'run-b'],
      ['ruling', null],
      ['ask', 'plan-run'],
      ['asks_settled', 'plan-run'],
    ]);
  });

  test("an ask's entry carries its name, and no name when it has none", () => {
    const named = { ...ask, id: 'ask-2', position: 1, ask: { ...ask.ask, name: 'route' } };
    const { answers } = itemAnswerTimeline({ events: [], rulings: [], asks: [ask, named] });
    const asked = answers.filter(answer => answer.kind === 'ask');
    expect(asked.map(answer => ('name' in answer ? answer.name : null))).toEqual([null, 'route']);
  });

  test('each entry that cannot be read is named, and an answer without one keeps its entry', () => {
    const { answers, unreadable } = itemAnswerTimeline({
      events: [
        event('run-a', 'wait_answered', {}),
        event('run-b', 'approval_received', { comment: 'fine' }),
      ],
      rulings: [{ type: 'degraded', reason: 'ruling_unreadable', rulingId: 'r-9' }],
      asks: [{ type: 'degraded', reason: 'run_unreadable', runId: 'old-run' }],
    });
    expect(unreadable).toEqual([
      "the answer recorded at node 'review' of run 'run-a' cannot be read by this binary",
      "the decision recorded at node 'review' of run 'run-b' cannot be read by this binary",
      "ruling 'r-9' on the item cannot be read by this binary",
      "an ask run 'old-run' left on the item cannot be read by this binary",
    ]);
    expect(answers).toMatchObject([
      { kind: 'attention', runId: 'run-a', answer: null },
      { kind: 'gate', runId: 'run-b', decision: null, text: 'fine' },
    ]);
  });
});
