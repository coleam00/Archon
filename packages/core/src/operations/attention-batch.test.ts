import { describe, expect, test } from 'bun:test';
import type { ItemAskAct, StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { EMPTY_DERIVED_ATTENTION_FACTS } from '@archon/workflows/derived-attention-items';
import { workflowStoreDouble } from '@archon/workflows/test-utils';
import { attentionQueueSource } from './attention-queue';
import { answerAttentionItem } from './attention-items';
import { answerAttentionClass } from './attention-batch';
import { overturnAttentionAnswer, readAttentionOverturnStats } from './attention-overturn';
import type { RunActor } from './run-authorization';
import type { GateAnswerOrigin } from './workflow-operations';

function makeRun(id: string, status: WorkflowRun['status'], waitOccurrence?: string): WorkflowRun {
  return {
    origin: null,
    id,
    workflow_name: 'triage',
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    codebase_id: 'cb-1',
    status,
    outcome: null,
    completed_outcome: null,
    user_message: '',
    active_phase_started_at: null,
    started_at: new Date('2026-11-25T00:00:00.000Z'),
    completed_at: status === 'completed' ? new Date('2026-11-25T00:10:00.000Z') : null,
    last_activity_at: new Date('2026-11-25T00:00:00.000Z'),
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    item_id: null,
    metadata:
      status === 'paused' && waitOccurrence !== undefined
        ? {
            wait: {
              owner: 'node',
              nodeId: 'decide',
              kind: 'attention',
              waitingSince: '2026-11-25T00:05:00.000Z',
              message: 'Approve triage?',
              pauseId: waitOccurrence,
              form: 'select',
              options: [{ id: 'accept' }, { id: 'skip' }],
              recommendation: { option: 'accept', why: 'Low risk' },
              revision: 3,
              labels: { stage: 'triage', risk: 'low' },
            },
          }
        : {},
  };
}

function makeFixture() {
  const runs = new Map<string, WorkflowRun>([
    ['run-paused', makeRun('run-paused', 'paused', 'occ-1')],
    ['run-asking', makeRun('run-asking', 'completed')],
  ]);
  const asks = new Map<string, StoredItemAsk>([
    [
      'ask-1',
      {
        id: 'ask-1',
        runId: 'run-asking',
        workflowName: 'triage',
        itemId: 'item-1',
        position: 0,
        openedAt: '2026-11-25T00:05:00.000Z',
        ask: {
          question: 'Accept low risk item?',
          context: 'Small refactor with no schema changes.',
          options: [
            { id: 'accept', does: 'Accepts', cost: 'None' },
            { id: 'skip', does: 'Skips', cost: 'None' },
          ],
          recommendation: { option: 'accept', why: 'Low risk' },
          artifacts: [],
          labels: { stage: 'triage', risk: 'low' },
          revision: 2,
        },
        closed: null,
      },
    ],
  ]);
  const events: Array<{
    workflow_run_id: string;
    event_type: string;
    data?: Record<string, unknown>;
  }> = [];
  const answeredCalls: Array<{ ref: string; actor: RunActor }> = [];

  const store = workflowStoreDouble({
    getCodebase: async (id: string) =>
      id === 'cb-1'
        ? ({
            id: 'cb-1',
            name: 'widgets',
            default_cwd: '/srv/widgets',
            repository_url: null,
          } as never)
        : null,
    getItemPriority: async () => null,
    listUnfinishedRuns: async () => [],
    findChildRuns: async () => [],
    withdrawItemAsk: async () => ({ kind: 'not_found' as const }),
    getHoldingItemEnd: async () => null,
    listOpenItemWaits: async () => [],
    listStoppedItemRuns: async () => [],
    listPreparingStarts: async () => [],
    listUnreadableQueuedStarts: async () => [],
    listRefusedStarts: async () => [],
    listAttentionQueueRows: async () => [...runs.values()].filter(run => run.status === 'paused'),
    getWorkflowRun: async (id: string) => runs.get(id) ?? null,
    getWorkflowRunsByIds: async (ids: readonly string[]) =>
      ids.flatMap(id => {
        const run = runs.get(id);
        return run ? [run] : [];
      }),
    listEventsForRuns: async (ids: readonly string[]) => {
      const map = new Map<
        string,
        Array<{
          id: string;
          workflow_run_id: string;
          event_type: string;
          step_index: number | null;
          step_name: string | null;
          data: Record<string, unknown>;
          created_at: string;
        }>
      >();
      for (const id of ids) {
        map.set(
          id,
          events
            .filter(e => e.workflow_run_id === id)
            .map((e, index) => ({
              id: `evt-${String(index)}`,
              workflow_run_id: e.workflow_run_id,
              event_type: e.event_type,
              step_index: null,
              step_name: null,
              data: e.data ?? {},
              created_at: '2026-11-25T10:00:00.000Z',
            }))
        );
      }
      return map;
    },
    getItem: async (id: string) => ({ id, projectKey: 'acme/widgets', key: `issue-${id}` }),
    listOpenItemAsks: async () => [asks.get('ask-1')!].filter(entry => entry.closed === null),
    getItemAsk: async (id: string) => asks.get(id) ?? null,
    answerItemAsk: async (input: {
      askId: string;
      answer: Extract<NonNullable<StoredItemAsk['closed']>, { as: 'answered' }>['answer'];
      by: ItemAskAct['by'];
      via: ItemAskAct['via'];
      fromRun: ItemAskAct['fromRun'];
    }) => {
      const ask = asks.get(input.askId);
      if (!ask || ask.closed !== null) {
        return { kind: 'refused' as const, ask: ask! };
      }
      const at = '2026-11-25T01:00:00.000Z';
      ask.closed = {
        as: 'answered',
        answer: input.answer,
        act: { at, by: input.by, via: input.via, fromRun: input.fromRun },
      };
      answeredCalls.push({ ref: `ask:${ask.id}`, actor: { kind: 'operator' } });
      events.push({
        workflow_run_id: ask.runId,
        event_type: 'ask_answered',
        data: { ask: ask.id, by: input.by, at },
      });
      return { kind: 'closed' as const, ask, settled: false, startReceipts: [] };
    },
    listDerivedAttentionFacts: async () => ({
      ...EMPTY_DERIVED_ATTENTION_FACTS,
      projects: {
        'acme/widgets': { id: 'cb-1', name: 'widgets', defaultCwd: '/srv/widgets' },
      },
      links: [
        {
          from: { id: 'item-next', projectKey: 'acme/widgets', key: 'issue-2-b' },
          to: { id: 'item-parent', projectKey: 'acme/widgets', key: 'issue-2' },
          kind: 'part_of' as const,
          createdAt: '2026-11-25T00:00:00.000Z',
        },
      ],
    }),
    listAttentionWaitStarts: async () => [
      {
        runId: 'run-paused',
        startedAt: '2026-11-25T00:05:00.000Z',
        data: { occurrence: 'occ-1', labels: { stage: 'triage', risk: 'low' } },
      },
    ],
    listAnsweredItemAsks: async () =>
      [...asks.values()].filter(ask => ask.closed?.as === 'answered'),
    listAttentionOutcomeEvents: async () => ({
      waitAnswered: events
        .filter(e => e.event_type === 'wait_answered')
        .map(e => ({
          runId: e.workflow_run_id,
          at: '2026-11-25T01:00:00.000Z',
          data: e.data ?? {},
        })),
      askAnswered: events
        .filter(e => e.event_type === 'ask_answered')
        .map(e => ({
          runId: e.workflow_run_id,
          at: '2026-11-25T01:00:00.000Z',
          data: e.data ?? {},
        })),
      overturned: events
        .filter(e => e.event_type === 'answer_overturned')
        .map(e => ({
          runId: e.workflow_run_id,
          at: '2026-11-25T02:00:00.000Z',
          data: e.data ?? {},
        })),
    }),
    persistWorkflowEvent: async (event: {
      workflow_run_id: string;
      event_type: string;
      data?: Record<string, unknown>;
    }) => {
      events.push({
        workflow_run_id: event.workflow_run_id,
        event_type: event.event_type,
        data: event.data,
      });
    },
  });
  const queue = attentionQueueSource(store, {
    findLatestByCodebaseAndWorkingPath: async () => null,
  });

  const operations = {
    assertRunActionAllowed: async () => {},
    respondToWorkflow: async () => {
      throw new Error('unexpected respond');
    },
    answerWorkflow: async (
      runId: string,
      _answer: unknown,
      actor: RunActor,
      origin: GateAnswerOrigin
    ) => {
      const gate = origin.expectedGate;
      const occurrence = gate !== undefined && typeof gate !== 'string' ? gate.pauseId : 'occ-1';
      const run = runs.get(runId)!;
      run.status = 'running';
      run.metadata = {};
      answeredCalls.push({ ref: `${runId}:${occurrence}`, actor });
      events.push({
        workflow_run_id: runId,
        event_type: 'wait_answered',
        data: {
          occurrence,
          by: actor.kind === 'operator' && actor.declared ? { declared: actor.declared } : null,
        },
      });
      return {
        type: 'attention' as const,
        workflowName: 'triage',
        workingPath: null,
        userMessage: null,
        codebaseId: 'cb-1',
        conversationId: 'conv-1',
        answer: { decision: 'accept', text: '' },
      };
    },
    withdrawItemAsk: async () => ({ kind: 'not_found' as const }),
  };

  return { store, queue, operations, asks, events, answeredCalls };
}

describe('attention revision checks, batch answer, and overturns', () => {
  test('refuses stale_revision on both asks and paused waits, and takes_no_answer on derived items', async () => {
    const { queue, operations } = makeFixture();
    const deps = { queue, operations };
    const manager: RunActor = { kind: 'operator', declared: 'attention-manager' };

    expect(
      await answerAttentionItem(deps, 'ask:ask-1', { recommended: true }, manager, 'cli', {
        expectedRevision: 99,
      })
    ).toEqual({ kind: 'stale_revision', expected: 99, actual: 2 });

    expect(
      await answerAttentionItem(deps, 'run-paused:occ-1', { recommended: true }, manager, 'cli', {
        expectedRevision: 99,
      })
    ).toEqual({ kind: 'stale_revision', expected: 99, actual: 3 });

    expect(
      await answerAttentionItem(
        deps,
        'next-member:item-next',
        { recommended: true },
        manager,
        'cli'
      )
    ).toMatchObject({ kind: 'takes_no_answer', item: { kind: 'next_member_ready' } });
  });

  test('batch answers matching labeled items and overturns keep closed ask intact', async () => {
    const { store, queue, operations, asks, events } = makeFixture();
    const deps = { queue, operations };
    const manager: RunActor = { kind: 'operator', declared: 'attention-manager' };
    const operator: RunActor = { kind: 'operator', declared: 'alice' };

    const conflict = await answerAttentionClass(
      deps,
      {
        scope: { kind: 'all' },
        labels: { stage: 'triage' },
        answer: { recommended: true },
        revisions: { 'ask:ask-1': 999, 'run-paused:occ-1': 3 },
      },
      manager,
      'cli'
    );
    expect(conflict.matched).toBe(2);
    expect(conflict.refused).toEqual([
      { ref: 'ask:ask-1', reason: 'stale_revision', expected: 999, actual: 2 },
    ]);
    expect(conflict.answered.map(a => a.ref)).toEqual(['run-paused:occ-1']);

    const remaining = await answerAttentionClass(
      deps,
      {
        scope: { kind: 'all' },
        labels: { stage: 'triage', risk: 'low' },
        answer: { recommended: true },
      },
      manager,
      'cli'
    );
    expect(remaining.answered).toEqual([
      { ref: 'ask:ask-1', kind: 'ask_answered', settled: false },
    ]);

    const overturnDeps = { store, operations };
    const overturned = await overturnAttentionAnswer(
      overturnDeps,
      { ref: 'ask:ask-1', reason: 'wrong risk class' },
      operator,
      'cli'
    );
    expect(overturned.kind).toBe('overturned');
    // closed_as on the ask stays 'answered' (never mutated)
    expect(asks.get('ask-1')?.closed?.as).toBe('answered');
    // repeating overturn returns unchanged without appending a second event
    const beforeLen = events.length;
    const repeated = await overturnAttentionAnswer(
      overturnDeps,
      { ref: 'ask:ask-1', reason: 'wrong risk class' },
      operator,
      'cli'
    );
    expect(repeated.kind).toBe('unchanged');
    expect(events.length).toBe(beforeLen);

    // Derived items cannot be overturned
    expect(
      await overturnAttentionAnswer(overturnDeps, { ref: 'next-member:item-next' }, operator, 'cli')
    ).toEqual({ kind: 'not_answered', state: 'takes_no_answer' });

    const stats = await readAttentionOverturnStats(store, {
      scope: { kind: 'all' },
      labels: { stage: 'triage' },
    });
    expect(stats.totals).toEqual({ answered: 2, overturned: 1, overturnRate: 0.5 });
    expect(stats.byAnswerer).toEqual([
      {
        answerer: { declared: 'attention-manager' },
        answered: 2,
        overturned: 1,
        overturnRate: 0.5,
      },
    ]);
  });
});
