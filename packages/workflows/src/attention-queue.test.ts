// @archon-test-isolated
import { describe, expect, jest, test } from 'bun:test';
import { join } from 'node:path';
import { getArchonHome, getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import * as attentionItemRefs from './attention-item-refs';
import {
  type AttentionQueueSource,
  attentionQueueItemsForRun,
  eventWaitRef,
  readAttentionQueueItemByRef,
  runIdOfRef,
  listAttentionQueue,
  readAttentionQueueItem,
} from './attention-queue';
import {
  compareAge,
  parseAttentionLabelPairs,
  parseAttentionQueueCountBy,
  parseAttentionQueueOrder,
  parseAttentionQueueRequest,
} from './attention-query';
import { projectRefForRun } from './project-ref';
import { OWNER_OBSERVATION_CONCURRENCY, OWNER_OBSERVATION_DEADLINE_MS } from './owner-observation';
import { fanOutPosition } from './run-queue-items';
import { splitAttentionRead } from './schemas/attention-degraded';
import { continuationRefusal } from './schemas/continuation-refusal';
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

describe('the ref of an event wait', () => {
  const eventWait = {
    owner: 'node',
    nodeId: 'checks',
    kind: 'event',
    event: 'checks.complete',
    waitingSince: '2026-10-15T09:00:00.000Z',
    resumeAt: '2026-10-15T10:00:00.000Z',
  };
  const paused = (wait: Record<string, unknown>) => ({
    id: 'run-1',
    status: 'paused' as const,
    metadata: { wait },
  });

  test('names the run and the occurrence of the event wait it is paused at', () => {
    expect(eventWaitRef(paused({ ...eventWait, pauseId: 'pause-1' }))).toBe('run-1:pause-1');
  });

  test('gives no ref to a wait an older version recorded without a pause identity', () => {
    expect(eventWaitRef(paused(eventWait))).toBeUndefined();
  });

  test('is undefined for a run not paused, or paused at another kind of wait', () => {
    expect(
      eventWaitRef({ ...paused({ ...eventWait, pauseId: 'pause-1' }), status: 'running' })
    ).toBeUndefined();
    expect(
      eventWaitRef(
        paused({
          owner: 'node',
          nodeId: 'ask',
          kind: 'attention',
          pauseId: 'pause-1',
          waitingSince: '2026-10-15T09:00:00.000Z',
          message: 'Ship it?',
        })
      )
    ).toBeUndefined();
  });
});

describe('a ref that names no run', () => {
  const runId = '0a63be1c-4c53-44d3-9126-e6db59d126fd';

  test('is told from a run ref before any run is read', () => {
    expect(runIdOfRef(`${runId}:pause-1`)).toBe(runId);
    expect(runIdOfRef(runId.replaceAll('-', ''))).toBe(runId.replaceAll('-', ''));
    for (const ref of [`ask:${runId}`, `wait:${runId}`, 'no-waker', 'garbage', 'run-1:x', ''])
      expect(runIdOfRef(ref)).toBeUndefined();
  });

  // A store keyed by UUID, as PostgreSQL is, fails on any other run id, so the resolver
  // must not hand it one.
  test.each([
    `ask:${runId}`,
    attentionItemRefs.undrainedStartRef(runId),
    'garbage',
    'garbage:pause-1',
  ])('reads %p without a run lookup', async ref => {
    const getWorkflowRun = jest.fn(async () => null);
    const source = {
      store: { getWorkflowRun },
      branchOf: async () => null,
      itemsWithoutRun: async () => [],
    } as unknown as AttentionQueueSource;
    const read = await readAttentionQueueItemByRef(source, ref);
    expect(read.kind === 'none' || read.kind === 'unknown').toBe(true);
    expect(getWorkflowRun).not.toHaveBeenCalled();
  });

  // Every exported builder or fixed ref in attention-item-refs.ts must be recognised by
  // isItemWithoutRunRef and read as closed (`none`) when not open, without touching runs.
  test('every exported item-without-run ref builder and constant is recognised as closed when not open', async () => {
    const builtRefs: string[] = [];
    for (const [name, value] of Object.entries(attentionItemRefs)) {
      if (name === 'isItemWithoutRunRef' || name.endsWith('OfRef')) continue;
      if (typeof value === 'string') {
        builtRefs.push(value);
        continue;
      }
      if (typeof value === 'function') {
        const args = Array.from({ length: value.length }, (_, i) =>
          i === 0 ? runId : `part-${i}`
        );
        const ref = (value as (...parts: string[]) => string)(...args);
        builtRefs.push(ref);
      }
    }
    expect(builtRefs).toContain(attentionItemRefs.undrainedStartRef(runId));

    const getWorkflowRun = jest.fn(async () => null);
    const source = {
      store: { getWorkflowRun },
      branchOf: async () => null,
      itemsWithoutRun: async () => [],
    } as unknown as AttentionQueueSource;

    for (const ref of builtRefs) {
      expect(attentionItemRefs.isItemWithoutRunRef(ref)).toBe(true);
      expect(runIdOfRef(ref)).toBeUndefined();
      expect(await readAttentionQueueItemByRef(source, ref)).toEqual({ kind: 'none' });
    }
    expect(getWorkflowRun).not.toHaveBeenCalled();

    // Bare prefixes and unrecognised strings stay unknown.
    for (const bad of ['undrained-start:', 'ask:', 'wait:', 'garbage', '']) {
      expect(attentionItemRefs.isItemWithoutRunRef(bad)).toBe(false);
      expect(await readAttentionQueueItemByRef(source, bad)).toEqual({ kind: 'unknown' });
    }
    expect(getWorkflowRun).not.toHaveBeenCalled();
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
        getProjectIdentity: async () => null,
        getItem: async () => null,
        getItemPriority: async () => null,
        listAttentionClaims: async () => new Map(),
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

  const observing = (
    ownerLost: NonNullable<AttentionQueueSource['ownerLost']>
  ): AttentionQueueSource => ({
    store: {
      listAttentionQueueRows: async () => [],
      getWorkflowRun: async () => null,
      getWorkflowRunForAttention: async () => null,
      getProjectIdentity: async () => null,
      getItem: async () => null,
      getItemPriority: async () => null,
      listAttentionClaims: async () => new Map(),
      listEventsForRuns: async () => new Map(),
    },
    branchOf: async () => null,
    ownerLost,
  });

  test('a listed lost run offers what its stop request and its start leave open', async () => {
    const stopped: WorkflowRun = {
      ...running('stopped'),
      metadata: { stop_requested: { at: '2026-11-25T09:00:00.000Z', by: null } },
    };
    const admitted: WorkflowRun = { ...running('admitted'), status: 'pending' };
    const listed = await listAttentionQueue(
      observing({
        runs: async () => [stopped, admitted],
        observe: async () => 'unreachable',
        awaitingExecution: async () => ({
          state: 'unowned',
          requestId: 'admitted',
          hostId: 'h1',
          executor: null,
        }),
      })
    );
    const moves = Object.fromEntries(
      listed.flatMap(item =>
        'kind' in item && item.kind === 'owner_lost'
          ? [[item.ref, item.moves?.map(({ action, via }) => `${action} (${via})`)]]
          : []
      )
    );
    expect(moves).toEqual({
      stopped: ['abandon (server)'],
      admitted: ['execute (terminal)', 'abandon (server)'],
    });
  });

  test('run a bounded number at once, and one past its deadline reads as unknown, never gone', async () => {
    const runs = Array.from({ length: OWNER_OBSERVATION_CONCURRENCY + 2 }, (_, index) =>
      running(`run-${String(index)}`)
    );
    const started: string[] = [];
    const source = observing({
      runs: async () => runs,
      // The last run is gone; every other owner hangs, as a live one can on a busy machine.
      observe: run => {
        started.push(run.id);
        return run === runs.at(-1) ? Promise.resolve('unreachable') : new Promise(() => {});
      },
    });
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
      getProjectIdentity: async () => null,
      getItem: async () => null,
      getItemPriority: async () => null,
      listAttentionClaims: async () => new Map(),
      listEventsForRuns: async () => new Map(),
    },
    branchOf: async () => null,
  };

  const wayOut = (item: object | undefined) => {
    const { cause, moves } = item as { cause: string; moves: { action: string }[] };
    return { cause, actions: moves.map(({ action }) => action) };
  };

  test('is listed while the run is at that continuation, with what to do', async () => {
    const [item] = await attentionQueueItemsForRun(
      source,
      paused({ wait, continuation_given_up: givenUp(wait.resumeAt) })
    );
    expect(item).toMatchObject({ kind: 'unreadable', reason: 'continuation_given_up' });
    expect(item && 'detail' in item ? item.detail : '').toContain(
      'archon workflow resume --run parked'
    );
    expect(wayOut(item)).toEqual({
      actions: ['resume', 'abandon'],
      cause:
        'a host stopped resuming it after 3 failed reads of its frozen workflow source (/src/manifest.json) at 2026-11-25T09:03:00.000Z. Resume it on a host that can read it',
    });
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
    const gone = async (parent: string | null) => {
      const run = paused({
        wait,
        continuation_given_up: {
          ...givenUp('2026-11-25T08:30:00.000Z'),
          reason: 'checkout_gone',
        },
      });
      const withParent = {
        ...source,
        store: {
          ...source.store,
          getWorkflowRun: async (id: string) => (id === parent ? paused({}) : null),
        },
      };
      const [item] = await attentionQueueItemsForRun(withParent, { ...run, parent_run_id: parent });
      return { detail: item && 'detail' in item ? item.detail : '', ...wayOut(item) };
    };
    const top = await gone(null);
    expect(top.detail).toContain('archon workflow abandon --run parked');
    expect(top.actions).toEqual(['abandon']);
    expect(top.cause).toEndWith('end it, then start it again from its record');
    const child = await gone('parent-run');
    expect(child.detail).toContain('archon workflow abandon --run parent-run');
    expect(child.detail).not.toContain('restart --run parked');
    expect(child.actions).toEqual(['abandon']);
    expect(child.cause).toContain(
      'end the parent (run parent-run), then start it again from its record'
    );
    for (const { cause } of [top, child]) expect(cause).not.toContain('archon');
  });

  test('a paused run that cannot continue is dated by its pause and sorted by that age', async () => {
    const refused = (id: string, metadata: Record<string, unknown>): WorkflowRun => ({
      ...paused({
        ...metadata,
        continuation_refused: continuationRefusal(metadata, {
          kind: 'checkout_missing',
          message: 'its directory is missing',
        }),
      }),
      id,
    });
    const event = {
      owner: 'node',
      kind: 'event',
      nodeId: 'checks',
      event: 'checks.complete',
      pauseId: 'pause-1',
      waitingSince: '2026-11-25T10:00:00.000Z',
      resumeAt: '2026-11-25T11:00:00.000Z',
    };
    const question = {
      owner: 'node',
      kind: 'attention',
      nodeId: 'ask',
      pauseId: 'pause-2',
      waitingSince: '2026-11-25T09:00:00.000Z',
      message: 'Go on?',
    };
    const rows = [
      // The wait beside a source release is over; the release is the pause.
      refused('released', {
        wait,
        source_release: { nodeId: 'delay', releasedAt: '2026-11-25T11:00:00.000Z' },
      }),
      refused('event', { wait: event }),
      { ...paused({ wait: question }), id: 'question' },
      refused('timed', { wait }),
    ];
    const read = await listAttentionQueue({
      ...source,
      store: { ...source.store, listAttentionQueueRows: async () => rows },
    });
    const { values } = splitAttentionRead(read);
    expect(values.sort(compareAge).map(({ ref, pausedAt }) => [ref, pausedAt])).toEqual([
      ['timed', '2026-11-25T08:00:00.000Z'],
      ['question:pause-2', '2026-11-25T09:00:00.000Z'],
      ['event', '2026-11-25T10:00:00.000Z'],
      ['released', '2026-11-25T11:00:00.000Z'],
    ]);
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
