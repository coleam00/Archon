// @archon-test-isolated
import { describe, expect, jest, test } from 'bun:test';
import { join } from 'node:path';
import { getArchonHome, getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import {
  type AttentionQueueSource,
  attentionQueueItemForRun,
  fanOutPosition,
  listAttentionQueue,
  parseAttentionLabelPairs,
  parseAttentionQueueCountBy,
  parseAttentionQueueOrder,
  parseAttentionQueueRequest,
  projectRefForRun,
} from './attention-queue';
import { OWNER_OBSERVATION_CONCURRENCY, OWNER_OBSERVATION_DEADLINE_MS } from './owner-observation';
import { attentionAnswerProblem } from './schemas/run-wait';
import { queuedRunAttention, type WorkflowRun } from './schemas/workflow-run';

describe('attention queue arguments', () => {
  test('a label pair splits at the first =, and its value may be empty or hold =', () => {
    expect(parseAttentionLabelPairs(['ci=other', 'note=a=b', 'empty='])).toEqual({
      ci: 'other',
      note: 'a=b',
      empty: '',
    });
  });

  test.each([['ci'], ['=other'], ['c i=x']])('refuses the label pair %p', pair => {
    expect(() => parseAttentionLabelPairs([pair])).toThrow('Expected a label as key=value');
  });

  // Assigning `__proto__` to a plain object sets the prototype, so an accepted key would
  // vanish: a write would be dropped and a filter would match every item.
  test('refuses __proto__ as a key instead of dropping it', () => {
    expect(() => parseAttentionLabelPairs(['__proto__=x'])).toThrow(
      "'__proto__' cannot be a label key"
    );
    expect(() => parseAttentionQueueRequest({ labels: ['__proto__=x'] })).toThrow(
      "'__proto__' cannot be a label key"
    );
    expect(() => parseAttentionQueueOrder('label:__proto__')).toThrow('invalid label key');
  });

  test('refuses a key given twice rather than letting one win', () => {
    expect(() => parseAttentionLabelPairs(['ci=a', 'ci=b'])).toThrow("Label 'ci' is given twice");
  });

  test('sort and count-by accept only their documented forms', () => {
    expect(parseAttentionQueueOrder('age')).toEqual({ by: 'age' });
    expect(parseAttentionQueueOrder('label:ci')).toEqual({ by: 'label', key: 'ci' });
    expect(parseAttentionQueueCountBy('project')).toEqual({ by: 'project' });
    expect(parseAttentionQueueCountBy('label:ci')).toEqual({ by: 'label', key: 'ci' });
    expect(() => parseAttentionQueueOrder('newest')).toThrow("sort must be 'age' or 'label:<key>'");
    expect(() => parseAttentionQueueOrder('label:')).toThrow('invalid label key');
    expect(parseAttentionQueueCountBy('answerer')).toEqual({ by: 'answerer' });
    expect(() => parseAttentionQueueCountBy('codebase')).toThrow(
      "count-by must be 'project', 'label:<key>' or 'answerer'"
    );
    // An open item has no answer, so only a count of started waits groups by answerer.
    expect(() => parseAttentionQueueRequest({ labels: [], countBy: 'answerer' })).toThrow(
      "count-by 'answerer' counts answered waits from events and needs since"
    );
  });

  test('a request is refused when it names two scopes or both a sort and a count', () => {
    expect(() => parseAttentionQueueRequest({ project: 'web', all: true, labels: [] })).toThrow(
      'Use project or all, not both'
    );
    expect(() =>
      parseAttentionQueueRequest({ labels: [], sort: 'age', countBy: 'project' })
    ).toThrow('Use sort or count-by, not both');
    expect(parseAttentionQueueRequest({ labels: ['ci=other'] })).toEqual({
      labels: { ci: 'other' },
      order: { by: 'age' },
      countBy: undefined,
    });
  });
});

describe('queue item identity', () => {
  test('a run with no trusted storage root has no project', () => {
    expect(projectRefForRun({ output_root: null }, null)).toBeNull();
    expect(projectRefForRun({ output_root: '/elsewhere/acme/web' }, null)).toBeNull();
  });

  test('a root inside the home but outside the workspaces names no project', () => {
    expect(projectRefForRun({ output_root: join(getArchonHome(), 'stray') }, null)).toBeNull();
  });

  test('an unregistered project is named by its key', () => {
    expect(
      projectRefForRun({ output_root: join(getArchonWorkspacesPath(), '_cwd', 'scratch') }, null)
    ).toEqual({ key: '_cwd/scratch', codebaseId: null, name: 'scratch' });
  });

  test('only a child that records its fan-out node and index has a fan-out position', () => {
    const child = { parent_run_id: 'parent', metadata: { parent_node_id: 'each', child_index: 0 } };
    expect(fanOutPosition(child)).toEqual({ parentRunId: 'parent', nodeId: 'each', index: 0 });
    // A 1:1 `workflow:` child records no index.
    expect(fanOutPosition({ ...child, metadata: { parent_node_id: 'each' } })).toBeNull();
    expect(fanOutPosition({ ...child, parent_run_id: null })).toBeNull();
  });
});

describe('a usage-limit wait', () => {
  test('is an item naming its provider, node, reset time and pause time, with nothing to answer', async () => {
    const run: WorkflowRun = {
      origin: null,
      id: 'limited',
      workflow_name: 'deliver',
      conversation_id: null,
      parent_conversation_id: null,
      codebase_id: null,
      status: 'paused',
      outcome: null,
      completed_outcome: null,
      user_message: '',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'implement',
          kind: 'quota',
          pauseId: 'limit-1',
          waitingSince: '2026-10-15T09:00:00.000Z',
          resumeAt: '2026-10-15T14:00:00.000Z',
        },
      },
      active_phase_started_at: null,
      started_at: new Date('2026-10-15T08:00:00.000Z'),
      completed_at: null,
      last_activity_at: null,
      working_path: null,
      user_id: null,
      parent_run_id: null,
      adopted_from_run_id: null,
      output_root: null,
      checkout_baseline: null,
      files_retired_at: null,
      item_id: null,
    };
    const attention = queuedRunAttention(run);
    expect(attention).toEqual({
      kind: 'usage_limit',
      runId: 'limited',
      nodeId: 'implement',
      resumeAt: '2026-10-15T14:00:00.000Z',
    });
    // The provider is the one the waiting node's latest failure record was bound to.
    const failed = (stepName: string, provider?: string) => ({
      id: `${stepName}-${provider ?? 'none'}`,
      workflow_run_id: 'limited',
      event_type: 'node_failed',
      step_index: null,
      step_name: stepName,
      // The released record shape: the node's bound provider sits beside its failure.
      data: {
        ...(provider ? { provider } : {}),
        provider_failure: { class: 'quota_exhausted', evidence: 'limit' },
      },
      created_at: '2026-10-15T09:00:00.000Z',
    });
    const source = (events: ReturnType<typeof failed>[]): AttentionQueueSource => ({
      store: {
        listAttentionQueueRows: async () => [],
        getWorkflowRun: async () => null,
        getWorkflowRunForAttention: async () => null,
        getCodebase: async () => null,
        getItem: async () => null,
        getItemPriority: async () => null,
        listEventsForRuns: async () => new Map([['limited', events]]),
      },
      branchOf: async () => null,
    });
    expect(
      await attentionQueueItemForRun(
        source([
          failed('implement', 'codex'),
          failed('review', 'pi'),
          failed('implement', 'claude'),
        ]),
        run
      )
    ).toMatchObject({
      kind: 'usage_limit',
      ref: 'limited',
      run: { id: 'limited', node: 'implement' },
      resetAt: '2026-10-15T14:00:00.000Z',
      provider: 'claude',
      pausedAt: '2026-10-15T09:00:00.000Z',
    });
    // A failure record bound to no provider names none.
    expect(await attentionQueueItemForRun(source([failed('implement')]), run)).not.toHaveProperty(
      'provider',
      expect.anything()
    );
  });
});

describe('owner observations', () => {
  const running = (id: string): WorkflowRun => ({
    origin: null,
    id,
    workflow_name: 'build',
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: null,
    status: 'running',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata: {},
    active_phase_started_at: null,
    started_at: new Date('2026-11-25T08:00:00.000Z'),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
  });

  test('run a bounded number at once, and one past its deadline reads as unknown, never gone', async () => {
    const runs = Array.from({ length: OWNER_OBSERVATION_CONCURRENCY + 2 }, (_, index) =>
      running(`run-${String(index)}`)
    );
    const started: string[] = [];
    const source: AttentionQueueSource = {
      store: {
        listAttentionQueueRows: async () => [],
        getWorkflowRun: async () => null,
        getWorkflowRunForAttention: async () => null,
        getCodebase: async () => null,
        getItem: async () => null,
        getItemPriority: async () => null,
        listEventsForRuns: async () => new Map(),
      },
      branchOf: async () => null,
      ownerLost: {
        runs: async () => runs,
        // The last run is gone; every other owner hangs, as a live one can on a busy machine.
        observe: run => {
          started.push(run.id);
          return run === runs.at(-1) ? Promise.resolve('unreachable') : new Promise(() => {});
        },
      },
    };
    jest.useFakeTimers();
    try {
      const listed = listAttentionQueue(source);
      for (let tick = 0; tick < 20; tick++) await Promise.resolve();
      expect(started).toHaveLength(OWNER_OBSERVATION_CONCURRENCY);
      for (let round = 0; round < 3; round++) {
        jest.advanceTimersByTime(OWNER_OBSERVATION_DEADLINE_MS);
        for (let tick = 0; tick < 20; tick++) await Promise.resolve();
      }
      expect((await listed).map(item => ('ref' in item ? item.ref : item))).toEqual([
        `run-${String(OWNER_OBSERVATION_CONCURRENCY + 1)}`,
      ]);
      expect(started).toHaveLength(runs.length);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('a continuation a host gave up on', () => {
  const wait = {
    owner: 'node',
    kind: 'time',
    nodeId: 'delay',
    waitingSince: '2026-11-25T08:00:00.000Z',
    resumeAt: '2026-11-25T09:00:00.000Z',
  };
  const givenUp = (resumeAt: string) => ({
    at: '2026-11-25T09:03:00.000Z',
    attempts: 3,
    path: '/src/manifest.json',
    cursor: { kind: 'wait', nodeId: 'delay', resumeAt },
  });
  const paused = (metadata: Record<string, unknown>): WorkflowRun => ({
    origin: null,
    id: 'parked',
    workflow_name: 'deliver',
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: null,
    status: 'paused',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata,
    active_phase_started_at: null,
    started_at: new Date('2026-11-25T07:00:00.000Z'),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
  });
  const source = {
    store: {
      listAttentionQueueRows: async () => [],
      getWorkflowRun: async () => null,
      getWorkflowRunForAttention: async () => null,
      getCodebase: async () => null,
      getItem: async () => null,
      getItemPriority: async () => null,
      listEventsForRuns: async () => new Map(),
    },
    branchOf: async () => null,
  };

  test('is listed while the run is at that continuation, with what to do', async () => {
    const item = await attentionQueueItemForRun(
      source,
      paused({ wait, continuation_given_up: givenUp(wait.resumeAt) })
    );
    expect(item).toMatchObject({ kind: 'unreadable', reason: 'continuation_given_up' });
    expect(item && 'detail' in item ? item.detail : '').toContain('archon workflow resume parked');
  });

  test('is inert once the run waits at another continuation', async () => {
    expect(
      await attentionQueueItemForRun(
        source,
        paused({ wait, continuation_given_up: givenUp('2026-11-25T08:30:00.000Z') })
      )
    ).toBeNull();
  });
});

describe('pause timestamps, domain-agnostic staleness, and option evidence', () => {
  const pausedRun = (overrides: Partial<WorkflowRun> = {}): WorkflowRun => ({
    origin: null,
    id: 'run-1',
    workflow_name: 'deliver',
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: null,
    status: 'paused',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata: {
      approval: {
        type: 'approval',
        nodeId: 'review',
        message: 'Merge PR?',
        captureResponse: false,
      },
    },
    active_phase_started_at: null,
    started_at: new Date('2026-11-28T00:00:00.000Z'),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    item_id: 'item-1',
    files_retired_at: null,
    ...overrides,
  });

  const baseSource = (): AttentionQueueSource => ({
    store: {
      listAttentionQueueRows: async () => [],
      getWorkflowRun: async () => null,
      getWorkflowRunForAttention: async () => null,
      getCodebase: async () => null,
      getItem: async () => ({
        id: 'item-1',
        projectKey: '_cwd/alpha',
        key: 'issue-1',
      }),
      getItemPriority: async () => null,
      listEventsForRuns: async () => new Map(),
    },
    branchOf: async () => null,
  });

  test('populates pausedAt on awaiting_response gates from approval/suspended events', async () => {
    const src = baseSource();
    src.store.listEventsForRuns = async () =>
      new Map([
        [
          'run-1',
          [
            {
              id: 'ev-1',
              workflow_run_id: 'run-1',
              event_type: 'node_suspended',
              step_index: null,
              step_name: 'review',
              data: { point: 'approval' },
              created_at: '2026-11-28T01:02:03.000Z',
            },
          ],
        ],
      ]);
    const item = await attentionQueueItemForRun(src, pausedRun());
    expect(item).toMatchObject({
      kind: 'awaiting_response',
      pausedAt: '2026-11-28T01:02:03.000Z',
    });

    src.store.listEventsForRuns = async () => new Map();
    const withoutEvent = await attentionQueueItemForRun(src, pausedRun());
    expect(withoutEvent).toMatchObject({ kind: 'awaiting_response', pausedAt: null });
  });

  test('marks stale deterministically on changed facts and newer item activity', async () => {
    const now = Date.now();
    const pausedAt = new Date(now - 60_000).toISOString();
    const src = baseSource();
    src.store.listEventsForRuns = async () =>
      new Map([
        [
          'run-1',
          [
            {
              id: 'ev-1',
              workflow_run_id: 'run-1',
              event_type: 'approval_requested',
              step_index: null,
              step_name: 'review',
              data: {},
              created_at: pausedAt,
            },
          ],
        ],
      ]);
    src.store.getItemRuns = async () => ({
      item: {
        id: 'item-1',
        projectKey: '_cwd/alpha',
        key: 'issue-1',
      },
      runs: [
        pausedRun({
          id: 'run-newer',
          status: 'completed',
          completed_at: new Date(now - 10_000),
        }),
      ],
      descendantIds: [],
    });
    src.store.getItemMerge = async () => ({
      change: 'https://github.com/org/repo/pull/1',
      commit: null,
      at: new Date(now - 5_000).toISOString(),
      recordedAt: new Date(now - 5_000).toISOString(),
      via: 'cli',
      fromRun: null,
    });

    const run = pausedRun({
      metadata: {
        wait: {
          owner: 'node',
          kind: 'attention',
          nodeId: 'ask',
          waitingSince: pausedAt,
          message: 'Land PR?',
          pauseId: 'p-1',
          form: 'select',
          options: [{ id: 'merge' }, { id: 'rework' }],
          requiresTextOptions: ['rework'],
        },
      },
    });
    const srcWithAsk: AttentionQueueSource = {
      ...src,
      store: {
        ...src.store,
        listAttentionQueueRows: async () => [run],
        getWorkflowRun: async () => run,
        getWorkflowRunForAttention: async () => run,
      },
    };
    const item = await attentionQueueItemForRun(srcWithAsk, run);
    expect(item).toMatchObject({
      kind: 'attention',
      stale: {
        reasons: ['item_activity_since_pause'],
        detectedAt: new Date(now - 5_000).toISOString(),
      },
      options: [{ id: 'merge' }, { id: 'rework', requiresText: true }],
    });
    const secondRead = await attentionQueueItemForRun(srcWithAsk, run);
    expect(secondRead).toEqual(item);
  });

  test('marks fact_changed:<key> when pause-time item ask facts differ from readCurrentFacts', async () => {
    const pausedAt = '2026-11-28T01:00:00.000Z';
    const src: AttentionQueueSource = {
      ...baseSource(),
      readCurrentFacts: async () => ({ pr_head_sha: 'new-sha', open_threads_count: 1 }),
      itemsWithoutRun: async () => [
        {
          project: null,
          priority: false,
          revision: 1,
          labels: {},
          pausedAt,
          kind: 'attention',
          ref: 'ask:ask-1',
          askedIn: { runId: 'run-origin', workflow: 'deliver' },
          item: { id: 'item-1', key: 'issue-1', projectKey: '_cwd/alpha' },
          message: 'Merge?',
          form: 'select',
          options: [{ id: 'merge' }, { id: 'hold', requiresText: true }],
        },
      ],
      store: {
        ...baseSource().store,
        getItemAsk: async () => ({
          id: 'ask-1',
          runId: 'run-origin',
          itemId: 'item-1',
          workflowName: 'deliver',
          position: 0,
          openedAt: pausedAt,
          ask: {
            question: 'Merge?',
            context: 'ctx',
            options: [
              { id: 'merge', does: 'Merge', cost: 'none' },
              { id: 'hold', does: 'Hold', cost: 'wait', requires_text: true },
            ],
            recommendation: { option: 'merge', why: 'clean' },
            artifacts: [],
            facts: { pr_head_sha: 'old-sha', open_threads_count: 0 },
          },
          closed: null,
        }),
      },
    };
    const list = await listAttentionQueue(src, []);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      ref: 'ask:ask-1',
      stale: { reasons: ['fact_changed:open_threads_count', 'fact_changed:pr_head_sha'] },
    });
  });

  test('attentionAnswerProblem requires text when a selected option has requiresText or requires_text', () => {
    const wait = {
      form: 'select' as const,
      options: [{ id: 'merge' }, { id: 'rework', requires_text: true }],
    };
    expect(attentionAnswerProblem(wait, { choose: ['merge'], text: '' })).toBeUndefined();
    expect(attentionAnswerProblem(wait, { choose: ['rework'], text: '   ' })).toBe(
      "needs text with option 'rework'."
    );
    expect(
      attentionAnswerProblem(
        {
          form: 'multi_select',
          options: [{ id: 'a' }, { id: 'b', requiresText: true }],
        },
        { choose: ['a', 'b'], text: '' }
      )
    ).toBe("needs text with option 'b'.");
    expect(
      attentionAnswerProblem(wait, { choose: ['rework'], text: 'fix the typo' })
    ).toBeUndefined();
  });

  test('persisted metadata.wait keeps requiresTextOptions outside strict 4-key options[] for older readers while preserving requires_text validation', async () => {
    const { z } = await import('zod');
    const { resolveAttentionDeclaration } = await import('./dag/references');
    const { pausedAttentionWait } = await import('./schemas/run-wait');
    const { runAttention } = await import('./schemas/run-attention');

    const resolved = resolveAttentionDeclaration(
      'ask',
      {
        kind: 'attention',
        message: 'Deploy?',
        form: 'select',
        options: [{ id: 'approve' }, { id: 'reject', requires_text: true }],
      },
      new Map()
    );
    expect(resolved.options).toEqual([{ id: 'approve' }, { id: 'reject' }]);
    expect(resolved.requiresTextOptions).toEqual(['reject']);

    const persistedWait = {
      owner: 'node' as const,
      kind: 'attention' as const,
      nodeId: 'ask',
      waitingSince: '2026-11-28T01:00:00.000Z',
      message: 'Deploy?',
      pauseId: 'p-compat',
      form: 'select' as const,
      ...resolved,
    };

    // Simulate an upstream/dev reader that filters top-level keys to its known key set and
    // validates each option strictly with only { id, label, does, value }.
    const upstreamOptionSchema = z.strictObject({
      id: z.string().min(1),
      label: z.string().min(1).optional(),
      does: z.string().min(1).optional(),
      value: z.unknown().optional(),
    });
    const upstreamWaitSchema = z.strictObject({
      owner: z.literal('node'),
      kind: z.literal('attention'),
      nodeId: z.string().min(1),
      waitingSince: z.string().datetime(),
      message: z.string().trim().min(1),
      pauseId: z.string().min(1).optional(),
      form: z.enum(['message', 'approval', 'select', 'multi_select']).optional(),
      options: z.array(upstreamOptionSchema).optional(),
    });
    const upstreamKnownKeys = new Set(Object.keys(upstreamWaitSchema.shape));
    const filteredForUpstream = Object.fromEntries(
      Object.entries(persistedWait).filter(([key]) => upstreamKnownKeys.has(key))
    );
    expect(upstreamWaitSchema.safeParse(filteredForUpstream).success).toBe(true);

    const run = pausedRun({ metadata: { wait: persistedWait } });
    const parsedWait = pausedAttentionWait(run);
    expect(parsedWait).toBeDefined();
    expect(attentionAnswerProblem(parsedWait!, { choose: ['reject'], text: '' })).toBe(
      "needs text with option 'reject'."
    );
    expect(
      attentionAnswerProblem(parsedWait!, { choose: ['reject'], text: 'needs tests' })
    ).toBeUndefined();
    expect(attentionAnswerProblem(parsedWait!, { choose: ['approve'], text: '' })).toBeUndefined();

    const attn = runAttention(run);
    expect(attn).toMatchObject({
      kind: 'attention',
      options: [{ id: 'approve' }, { id: 'reject', requires_text: true }],
    });
  });
});
