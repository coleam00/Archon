import { describe, expect, test } from 'bun:test';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import type { ItemRuling } from '@archon/workflows/schemas/item-ruling';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import { itemAnswers, settledAnswer } from './item-answers';
import { wakeStart } from './wake-start';

const act = (at: string) => ({ at, via: 'cli' as const, by: null, byProof: null, fromRun: null });

const answered = (at: string): StoredItemAsk => ({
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
  closed: { as: 'answered', answer: { decision: 'keep', text: '' }, act: act(at) },
});

const ruling = (id: string, at: string, withdrawn: string | null = null): ItemRuling => ({
  kind: 'ruling',
  id,
  text: `Ruling ${id}.`,
  ...act(at),
  withdrawn: withdrawn === null ? null : act(withdrawn),
});

describe("the item's answers a binding passes", () => {
  test('a ruling recorded at the same instant as an answer comes first, as the item read lists it', () => {
    const at = '2026-12-11T09:30:00.000Z';
    const ask = answered(at);
    const standing = ruling('r-1', at);
    expect(itemAnswers({ events: [], asks: [ask], rulings: [standing] })).toEqual({
      entries: [standing, { ...settledAnswer(ask), workflowName: 'plan' }],
    });
  });

  test('an ask carries its name, and no name when it has none', () => {
    const plain = answered('2026-12-11T09:30:00.000Z');
    const named = { ...plain, ask: { ...plain.ask, name: 'route' } };
    expect(settledAnswer(plain)).not.toHaveProperty('name');
    expect(itemAnswers({ events: [], asks: [named], rulings: [] })).toMatchObject({
      entries: [{ name: 'route', question: 'Keep the flag?', option: { id: 'keep' } }],
    });
  });

  test('a withdrawn ruling is not passed', () => {
    const lifted = ruling('r-1', '2026-12-11T09:10:00.000Z', '2026-12-11T09:20:00.000Z');
    expect(itemAnswers({ events: [], asks: [], rulings: [lifted] })).toEqual({ entries: [] });
  });

  test('a ruling this binary cannot read makes the list unreadable, naming it', () => {
    const read = itemAnswers({
      events: [],
      asks: [answered('2026-12-11T09:30:00.000Z')],
      rulings: [{ type: 'degraded', reason: 'ruling_unreadable', rulingId: 'r-9' }],
    });
    expect(read).toEqual({ unreadable: "ruling 'r-9' on the item cannot be read by this binary" });
  });

  test('an answer to a wait or gate in a run passes as the item read lists it; a settled set does not', () => {
    const answer = (
      type: 'wait_answered' | 'approval_received',
      data: Record<string, unknown>,
      at: string
    ): WorkflowEventRow => ({
      id: `${type}-1`,
      workflow_run_id: 'build-run',
      event_type: type,
      step_index: null,
      step_name: 'review',
      data: { occurrence: 'o-1', via: 'cli', ...data },
      created_at: at,
    });
    const ask = answered('2026-12-11T09:30:00.000Z');
    const read = itemAnswers({
      events: [
        answer('approval_received', { decision: 'approved' }, '2026-12-11T09:10:00.000Z'),
        answer('wait_answered', { answer: { text: 'Go.' } }, '2026-12-11T09:20:00.000Z'),
      ],
      asks: [ask],
      rulings: [],
    });
    const at = { runId: 'build-run', node: 'review', occurrence: 'o-1', via: 'cli' };
    expect(read).toEqual({
      entries: [
        { kind: 'gate', ...at, at: '2026-12-11T09:10:00.000Z', decision: 'approved', text: null },
        {
          kind: 'attention',
          ...at,
          at: '2026-12-11T09:20:00.000Z',
          answer: { text: 'Go.' },
          by: null,
          byProof: null,
          fromRun: null,
        },
        // The set this ask closed settled too; that is no decision, so it is not passed.
        { ...settledAnswer(ask), workflowName: 'plan' },
      ],
    });
  });

  test("a wake start passes the item's rulings with its answers", () => {
    const ask = answered('2026-12-11T09:30:00.000Z');
    const standing = ruling('r-1', '2026-12-11T09:40:00.000Z');
    const wake = {
      workflowName: 'host',
      wait: 'checks',
      about: 'abc123',
      inputs: { answers: { item: 'answers' as const } },
    };
    expect(
      wakeStart(wake, {
        runId: 'host-run',
        run: null,
        item: { events: [], asks: [ask], rulings: [standing] },
      })
    ).toEqual({ inputs: { answers: [{ ...settledAnswer(ask), workflowName: 'plan' }, standing] } });
  });
});
