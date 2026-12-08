// @archon-test-isolated
import { describe, expect, jest, test } from 'bun:test';
import { join } from 'node:path';
import { getArchonHome, getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import {
  type AttentionQueueSource,
  attentionQueueItemsForRun,
  listAttentionQueue,
  readAttentionQueueItem,
} from './attention-queue';
import {
  parseAttentionLabelPairs,
  parseAttentionQueueCountBy,
  parseAttentionQueueOrder,
  parseAttentionQueueRequest,
} from './attention-query';
import { projectRefForRun } from './project-ref';
import { OWNER_OBSERVATION_CONCURRENCY, OWNER_OBSERVATION_DEADLINE_MS } from './owner-observation';
import { fanOutPosition } from './run-queue-items';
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
    // A wait written before forge limits paused runs names no source: it was a provider's.
    expect(attention).toEqual({
      kind: 'usage_limit',
      runId: 'limited',
      nodeId: 'implement',
      resumeAt: '2026-10-15T14:00:00.000Z',
      source: 'provider',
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
      await attentionQueueItemsForRun(
        source([
          failed('implement', 'codex'),
          failed('review', 'pi'),
          failed('implement', 'claude'),
        ]),
        run
      )
    ).toMatchObject([
      {
        kind: 'usage_limit',
        ref: 'limited',
        run: { id: 'limited', node: 'implement' },
        resetAt: '2026-10-15T14:00:00.000Z',
        provider: 'claude',
        pausedAt: '2026-10-15T09:00:00.000Z',
      },
    ]);
    // A failure record bound to no provider names none.
    const [unnamed] = await attentionQueueItemsForRun(source([failed('implement')]), run);
    expect(unnamed).not.toHaveProperty('provider', expect.anything());
    // A forge rate-limit wait is projected as one, with its reset and no provider.
    const forgeRun = {
      ...run,
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'implement',
          kind: 'quota',
          source: 'forge',
          pauseId: 'limit-2',
          waitingSince: '2026-10-15T09:00:00.000Z',
          resumeAt: '2026-10-15T15:00:00.000Z',
        },
      },
    };
    const [forge] = await attentionQueueItemsForRun(
      source([failed('implement', 'claude')]),
      forgeRun
    );
    expect(forge).toMatchObject({
      kind: 'usage_limit',
      source: 'forge',
      resetAt: '2026-10-15T15:00:00.000Z',
    });
    expect(forge).not.toHaveProperty('provider', expect.anything());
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
    const [item] = await attentionQueueItemsForRun(
      source,
      paused({ wait, continuation_given_up: givenUp(wait.resumeAt) })
    );
    expect(item).toMatchObject({ kind: 'unreadable', reason: 'continuation_given_up' });
    expect(item && 'detail' in item ? item.detail : '').toContain('archon workflow resume parked');
  });

  test('is inert once the run waits at another continuation', async () => {
    expect(
      await attentionQueueItemsForRun(
        source,
        paused({ wait, continuation_given_up: givenUp('2026-11-25T08:30:00.000Z') })
      )
    ).toEqual([]);
  });

  test('a gone checkout sends a sub-run to its parent, whatever its continuation', async () => {
    const goneDetail = async (parent: string | null) => {
      const run = paused({
        wait,
        continuation_given_up: {
          ...givenUp('2026-11-25T08:30:00.000Z'),
          reason: 'checkout_gone',
        },
      });
      const [item] = await attentionQueueItemsForRun(source, { ...run, parent_run_id: parent });
      return item && 'detail' in item ? item.detail : '';
    };
    expect(await goneDetail(null)).toContain('archon workflow abandon parked');
    const child = await goneDetail('parent-run');
    expect(child).toContain('archon workflow abandon parent-run');
    expect(child).not.toContain('--supersedes parked');
  });

  test('a run with nothing left to wait for reads the same in the list and on its own', async () => {
    // The gate is answered; only the give-up record keeps the run in attention.
    const run = paused({
      wait: {
        owner: 'node',
        kind: 'attention',
        nodeId: 'ask',
        waitingSince: '2026-11-25T08:00:00.000Z',
        message: 'Go on?',
        pauseId: 'pause-1',
        form: 'approval',
        answer: { decision: 'approve', text: '' },
        answeredVia: 'api',
        answeredAt: '2026-11-25T08:01:00.000Z',
      },
      pause_cause: 'wait',
      continuation_given_up: {
        ...givenUp(wait.resumeAt),
        reason: 'checkout_gone',
        cursor: { kind: 'answered', nodeId: 'ask', pauseId: 'pause-1' },
      },
    });
    const holding = {
      ...source,
      store: {
        ...source.store,
        listAttentionQueueRows: async () => [run],
        getWorkflowRun: async (id: string) => (id === run.id ? run : null),
      },
    };
    const [listed, ...rest] = await listAttentionQueue(holding);
    expect(rest).toEqual([]);
    expect(listed).toMatchObject({ kind: 'unreadable', reason: 'continuation_given_up' });
    expect<unknown>(await readAttentionQueueItem(holding, run.id)).toEqual(listed);
  });
});
