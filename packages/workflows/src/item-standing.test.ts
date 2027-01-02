import { describe, expect, test } from 'bun:test';
import type { AttentionQueueItem } from './attention-queue';
import type { ItemDependency } from './item-depends-on';
import { itemInWork, itemStanding, type ItemStanding } from './item-standing';
import type { QueuedItemRole } from './schemas/item-role';
import type { WorkflowRun } from './schemas/workflow-run';

type Run = Pick<WorkflowRun, 'id' | 'status' | 'outcome' | 'completed_outcome' | 'metadata'>;

function run(
  id: string,
  status: WorkflowRun['status'],
  extra: { outcome?: string; metadata?: Record<string, unknown> } = {}
): Run {
  return {
    id,
    status,
    outcome: null,
    completed_outcome: extra.outcome ?? null,
    metadata: extra.metadata ?? {},
  };
}

/** What a run records at dispatch; `pack_workflow` is absent on runs from older builds. */
const dispatch = (pack: string, workflow?: string): Record<string, unknown> => ({
  dispatch: {
    base_branch: 'dev',
    pack,
    ...(workflow === undefined ? {} : { pack_workflow: workflow }),
  },
});

function standing(
  runs: Run[],
  facts: {
    merged?: boolean;
    ended?: 'outcome' | 'operator';
    parts?: { done: boolean }[];
    /** The state of each item it depends on (`readItemState`). */
    dependsOn?: ItemDependency['state'][];
    queued?: QueuedItemRole[];
    stopped?: boolean;
    /** The queue holds a stop for a failed run of the item. */
    failed?: boolean;
    refused?: boolean;
    /** The queue lists a start of the item queued on a host this install does not drain. */
    undrained?: boolean;
    unmetHold?: boolean;
  } = {}
) {
  return itemStanding({
    runs,
    queued: (facts.queued ?? []).map(role => ({ role })),
    held: [],
    waits: [],
    questions: [
      ...(facts.stopped === true ? [{ kind: 'stopped' as const }] : []),
      ...(facts.failed === true
        ? [
            {
              kind: 'stopped' as const,
              failed: { error: null, resumeRefusal: null },
              // The stop names the newest failed run, as the stop rule lists it.
              stoppedIn: {
                runId: runs.filter(entry => entry.status === 'failed').at(-1)?.id ?? 'none',
                workflow: 'build',
                outcome: null,
              },
            },
          ]
        : []),
      ...(facts.refused === true ? [{ kind: 'refused_start' as const }] : []),
      ...(facts.undrained === true ? [{ kind: 'undrained_start' as const }] : []),
      ...(facts.unmetHold === true ? [{ kind: 'unmet_hold' as const }] : []),
    ],
    merged: facts.merged ?? false,
    ended: facts.ended ?? null,
    parts: facts.parts ?? [],
    dependsOn: (facts.dependsOn ?? []).map((state, index) => ({
      item: { id: `d${String(index)}`, projectKey: 'acme/web', key: `d${String(index)}` },
      state,
    })),
  });
}

describe('where an item stands', () => {
  test('a merged change is done unless attention lists a stop for it', () => {
    expect(standing([run('r1', 'failed')], { merged: true }).state).toBe('done');
    // Attention keeps a failure whose outcome is unknown listed past a merge: it still needs
    // a decision, so the item stands at it.
    expect(standing([run('r1', 'failed')], { merged: true, failed: true })).toEqual({
      runId: 'r1',
      state: 'failed',
      pack: null,
    });
  });

  test('a last run an operator cancelled leaves the item at rest, not failed', () => {
    expect(
      standing([run('r1', 'completed', { outcome: 'built' }), run('r2', 'cancelled')])
    ).toEqual({ runId: 'r2', state: 'resting', pack: null });
  });

  test('a failed run that a later run superseded does not fail the item', () => {
    // Standing reads only that a newer run follows; a superseding run is such a run.
    const rerun = run('r2', 'completed');
    expect(standing([run('r1', 'failed'), rerun]).state).toBe('resting');
  });

  test('a start that failed, or one the engine recorded a stop for, needs a decision', () => {
    expect(standing([run('r1', 'failed')], { failed: true }).state).toBe('failed');
    const refused = [run('r1', 'completed', { outcome: 'refused' })];
    expect(standing(refused, { stopped: true }).state).toBe('stopped');
  });

  test('a failed run fails the item only when the stop rule lists it', () => {
    // Not listed: a later run moved the item on, the run has a parent, or it resumes later.
    expect(standing([run('r1', 'failed')]).state).toBe('resting');
    const resumeAt = new Date(Date.now() + 60_000).toISOString();
    const schedule = {
      reason: 'quota',
      attempt: 1,
      maxAttempts: 3,
      resumeAt,
      deadlineAt: resumeAt,
    };
    const scheduled = run('r1', 'failed', { metadata: { scheduled_resume: schedule } });
    expect(standing([scheduled]).state).toBe('waiting');
  });

  test('a failed item stands at the run its stop names, not a later run', () => {
    // A run that failed with an unknown outcome stays listed after a later run on the item.
    const listed = itemStanding({
      runs: [run('r1', 'failed'), run('r2', 'completed')],
      queued: [],
      held: [],
      waits: [],
      questions: [
        {
          kind: 'stopped',
          failed: { error: null, resumeRefusal: null },
          stoppedIn: { runId: 'r1', workflow: 'build', outcome: null },
        },
      ],
      merged: false,
      ended: null,
      parts: [],
      dependsOn: [],
    });
    expect(listed).toEqual({ runId: 'r1', state: 'failed', pack: null });
  });

  test('an item with a lost run and a lost preparation stands stopped at the lost run', () => {
    // Attention lists the timed preparation loss before the run loss, and a newer run is healthy.
    const read = itemStanding({
      runs: [run('r1', 'running'), run('r2', 'running')],
      queued: [],
      held: [],
      waits: [],
      questions: [
        { kind: 'preparation_lost' },
        {
          kind: 'owner_lost',
          run: {
            id: 'r1',
            workflow: 'build',
            parentRunId: null,
            fanOut: null,
            context: { artifactsDir: null, transcript: null, workingPath: null, branch: null },
          },
        },
      ],
      merged: false,
      ended: null,
      parts: [],
      dependsOn: [],
    });
    expect(read).toEqual({ runId: 'r1', state: 'stopped', pack: null });
  });

  test('a sub-run whose owner is gone stops the item where its own run stands', () => {
    const read = itemStanding({
      runs: [{ id: 'r1', status: 'paused', metadata: {} }],
      queued: [],
      held: [],
      waits: [],
      questions: [
        {
          kind: 'owner_lost',
          run: {
            id: 'sub-run',
            workflow: 'check',
            parentRunId: 'r1',
            fanOut: null,
            context: { artifactsDir: null, transcript: null, workingPath: null, branch: null },
          },
        },
      ],
      merged: false,
      ended: null,
      parts: [],
      dependsOn: [],
    });
    expect(read).toEqual({ runId: 'r1', state: 'stopped', pack: null });
  });

  test('a sub-run whose process is on another host asks nothing of the item', () => {
    const read = itemStanding({
      runs: [run('r1', 'completed')],
      queued: [],
      held: [],
      waits: [],
      questions: [{ kind: 'owner_elsewhere' }],
      merged: true,
      ended: null,
      parts: [],
      dependsOn: [],
    });
    expect(read.state).toBe('done');
  });

  test('a scheduled resume makes only the current step wait, and yields to a stop or a finish', () => {
    const resumeAt = new Date(Date.now() + 60_000).toISOString();
    const schedule = {
      reason: 'quota',
      attempt: 1,
      maxAttempts: 3,
      resumeAt,
      deadlineAt: resumeAt,
    };
    const scheduled = run('r1', 'failed', { metadata: { scheduled_resume: schedule } });
    // An older scheduled failure does not hide a newer listed failure.
    expect(standing([scheduled, run('r2', 'failed')], { failed: true }).state).toBe('failed');
    expect(standing([scheduled, run('r2', 'completed')]).state).toBe('resting');
    // A merge still says done.
    expect(standing([scheduled], { merged: true }).state).toBe('done');
  });

  test('a completed run with an outcome reads stopped only by the engine stop rule', () => {
    // No stop recorded (an older run, or a stop the engine does not count): at rest.
    expect(standing([run('r1', 'completed', { outcome: 'refused' })]).state).toBe('resting');
  });

  test('an item is done when every part is done, and not by having no parts', () => {
    const split = [run('r1', 'completed', { outcome: 'split' })];
    expect(standing(split, { parts: [{ done: true }, { done: true }] }).state).toBe('done');
    expect(standing(split, { stopped: true }).state).toBe('stopped');
  });

  test('a refused start, which is a missing step, leaves an item that is finished where it was', () => {
    const runs = [run('r1', 'completed')];
    expect(standing(runs, { refused: true, merged: true }).state).toBe('done');
    expect(standing(runs, { refused: true, parts: [{ done: true }] }).state).toBe('done');
    expect(standing(runs, { refused: true, ended: 'outcome' }).state).toBe('done');
    expect(standing(runs, { refused: true, ended: 'operator' }).state).toBe('resting');
    expect(standing(runs, { refused: true, stopped: true, merged: true }).state).toBe('stopped');
  });

  test('an item that split into parts rests unless attention lists a stop for it', () => {
    const parts = [{ done: true }, { done: false }];
    // Live 199: its split ended 'split' and nothing followed; its work goes on in its parts.
    const split = [run('r1', 'completed', { outcome: 'split' })];
    expect(standing(split, { parts }).state).toBe('resting');
    // Attention hides a quiet stop on an item with parts (`goesOnElsewhere`); a stop it lists
    // (a failure, a limit, a refused start, an incomplete hand-off) places the item as any
    // item. That is the stop list's rule, not standing's: standing follows what it lists.
    expect(standing(split, { parts, stopped: true }).state).toBe('stopped');
    expect(standing([run('r1', 'failed')], { parts, failed: true }).state).toBe('failed');
    expect(standing(split, { parts, refused: true }).state).toBe('stopped');
    expect(standing([run('r1', 'running')], { parts }).state).toBe('running');
    // Parts all done do not finish an item whose own failure attention lists.
    expect(standing([run('r1', 'failed')], { parts: [{ done: true }], failed: true }).state).toBe(
      'failed'
    );
  });

  test('an item that waits on an item it depends on is waiting, not in need of a decision', () => {
    // Live 198: its link stage ended 'waiting' because 196, which it depends on, is open.
    const linked = [run('r1', 'completed', { outcome: 'waiting' })];
    expect(standing(linked, { dependsOn: ['open'] }).state).toBe('waiting');
    expect(standing(linked, { dependsOn: ['open'], stopped: true }).state).toBe('waiting');
    // Once what it depends on is merged, ended (by anyone) or done, nothing moves it but a
    // decision: the stop list's rule (`waitsOn`). A failure stays one.
    for (const state of ['merged', 'ended', 'done'] as const)
      expect(standing(linked, { dependsOn: [state], stopped: true }).state).toBe('stopped');
    expect(standing([run('r1', 'failed')], { dependsOn: ['open'], failed: true }).state).toBe(
      'failed'
    );
  });

  test('a queued start is the item queued only when it is a step, as a stop reads it', () => {
    const done = [run('r1', 'cancelled')];
    expect(standing(done, { queued: ['step'], stopped: true }).state).toBe('queued');
    // A queued start of a workflow that observes the item moves it nowhere, as its run would
    // not: the stop is listed, and the item stands where the stop puts it.
    expect(standing(done, { queued: ['observer'], stopped: true }).state).toBe('stopped');
  });

  test('a start queued on a host nothing here drains needs a decision and leaves the item queued', () => {
    expect(standing([], { queued: ['step'], undrained: true }).state).toBe('queued');
    expect(
      standing([run('r1', 'cancelled')], { queued: ['observer'], undrained: true }).state
    ).toBe('stopped');
  });

  test('a wait on another item that can no longer end needs a decision, not an answer', () => {
    expect(standing([run('r1', 'completed')], { unmetHold: true }).state).toBe('stopped');
    expect(standing([], { queued: ['step'], unmetHold: true }).state).toBe('queued');
  });

  test('an operator ended item rests unless attention lists a stop for it', () => {
    expect(
      standing([run('r1', 'completed', { outcome: 'blocked' })], { ended: 'operator' }).state
    ).toBe('resting');
    expect(standing([run('r1', 'failed')], { ended: 'operator' }).state).toBe('resting');
    // Attention keeps a failure whose outcome is unknown listed past an end.
    expect(standing([run('r1', 'failed')], { ended: 'operator', failed: true })).toEqual({
      runId: 'r1',
      state: 'failed',
      pack: null,
    });
    expect(standing([run('r1', 'completed')], { ended: 'operator', stopped: true }).state).toBe(
      'stopped'
    );
    // A merge still says done; an end that holds while a run runs is impossible, but running wins.
    expect(standing([run('r1', 'failed')], { ended: 'operator', merged: true }).state).toBe('done');
    expect(standing([run('r1', 'running')], { ended: 'operator' }).state).toBe('running');
  });

  test('an outcome that finished the item stands done, unless parts carry its work on', () => {
    const finished = [run('r1', 'completed', { outcome: 'dropped' })];
    expect(standing(finished, { ended: 'outcome' }).state).toBe('done');
    expect(
      standing([run('r1', 'failed'), ...finished], { ended: 'outcome', failed: true })
    ).toEqual({
      runId: 'r1',
      state: 'failed',
      pack: null,
    });
    // A split or a work order ends the parent, but its work goes on in the parts.
    expect(standing(finished, { ended: 'outcome', parts: [{ done: false }] }).state).toBe(
      'resting'
    );
    expect(standing(finished, { ended: 'outcome', parts: [{ done: true }] }).state).toBe('done');
    // Only the engine's end finishes an item: a run carrying an `item_final` key is not done.
    const older = [run('r1', 'completed', { outcome: 'dropped', metadata: { item_final: true } })];
    expect(standing(older).state).toBe('resting');
  });

  test('a run that observes the item moves it nowhere: standing reads past it', () => {
    const observer = (id: string, status: WorkflowRun['status'], outcome?: string) =>
      run(id, status, {
        ...(outcome === undefined ? {} : { outcome }),
        metadata: { observes_item: true },
      });
    const failed = standing([run('r1', 'failed'), observer('r2', 'completed', 'recorded')], {
      failed: true,
    });
    expect(failed).toEqual({ runId: 'r1', state: 'failed', pack: null });
    expect(standing([run('r1', 'completed'), observer('r2', 'running')]).state).toBe('resting');
    expect(standing([observer('r1', 'completed', 'recorded')]).runId).toBeNull();
  });

  test('a start refused on the item with nothing since needs a decision, not an answer', () => {
    expect(standing([], { refused: true }).state).toBe('stopped');
    expect(standing([run('r1', 'cancelled')], { refused: true }).state).toBe('stopped');
    expect(standing([run('r1', 'failed')], { refused: true, failed: true }).state).toBe('failed');
  });

  test('the pack is the key its standing run recorded, even without the workflow name', () => {
    const runs = [
      run('r1', 'completed', { metadata: dispatch('flow', 'build') }),
      run('r2', 'completed', { outcome: 'built', metadata: dispatch('other') }),
    ];
    expect(standing(runs).pack).toBe('other');
  });

  test('a standing run that recorded no pack counts for the newest pack its other runs did', () => {
    const runs = [
      run('r1', 'completed', { metadata: dispatch('old') }),
      run('r2', 'completed', { metadata: dispatch('flow', 'build') }),
      run('r3', 'completed', { outcome: 'landed' }),
    ];
    expect(standing(runs)).toMatchObject({ runId: 'r3', pack: 'flow' });
    expect(standing([run('r1', 'completed')]).pack).toBeNull();
    expect(standing([]).pack).toBeNull();
  });
});

test('a stalled run that only observes a resting item does not make the item wait', () => {
  const observer = run('observer', 'running', { metadata: { observes_item: true } });
  expect(
    itemStanding({
      runs: [run('build', 'completed'), observer],
      queued: [],
      held: [],
      waits: [],
      questions: [{ kind: 'stalled' }],
      merged: false,
      ended: null,
      parts: [],
      dependsOn: [],
    }).state
  ).toBe('resting');
});

/** Where each kind of attention entry alone puts an item: beside a completed run, then a running one. */
const STANDS_BY_KIND = {
  owner_lost: ['stopped', 'stopped'],
  preparation_lost: ['stopped', 'stopped'],
  stopped: ['stopped', 'running'],
  refused_start: ['stopped', 'running'],
  undrained_start: ['stopped', 'running'],
  unmet_hold: ['stopped', 'running'],
  ask: ['waiting', 'running'],
  usage_limit: ['waiting', 'running'],
  unreadable: ['waiting', 'running'],
  overdue_wait: ['waiting', 'running'],
  unreadable_start: ['waiting', 'running'],
  drain_failed: ['waiting', 'running'],
  usage_limited_start: ['waiting', 'running'],
  no_waker: ['waiting', 'running'],
  unread_trigger_files: ['waiting', 'running'],
  overdue_clock: ['waiting', 'running'],
  wake_job_failing: ['waiting', 'running'],
  event_sources: ['waiting', 'running'],
  container_leaked: ['waiting', 'running'],
  stalled: ['resting', 'running'],
  stopping: ['resting', 'running'],
  owner_elsewhere: ['resting', 'running'],
  run_failed: ['resting', 'running'],
  processes_left: ['resting', 'running'],
} satisfies Record<AttentionQueueItem['kind'], [ItemStanding['state'], ItemStanding['state']]>;

describe('what one attention entry says about its item', () => {
  const stands = (
    question: Parameters<typeof itemStanding>[0]['questions'][number],
    status: 'completed' | 'running'
  ): ItemStanding['state'] =>
    itemStanding({
      runs: [run('r1', status)],
      queued: [],
      held: [],
      waits: [],
      questions: [question],
      merged: false,
      ended: null,
      parts: [],
      dependsOn: [],
    }).state;

  test.each(
    Object.entries(STANDS_BY_KIND) as [
      AttentionQueueItem['kind'],
      [ItemStanding['state'], ItemStanding['state']],
    ][]
  )('%s', (kind, [completed, running]) => {
    expect(stands({ kind }, 'completed')).toBe(completed);
    expect(stands({ kind }, 'running')).toBe(running);
  });

  test('an unreadable run the continuation host gave up on or was refused stops the item, a running run beside it or not', () => {
    for (const reason of [
      'continuation_given_up',
      'requirement_unmet',
      'checkout_unlinked',
      'checkout_missing',
    ] as const) {
      expect(stands({ kind: 'unreadable', reason }, 'completed')).toBe('stopped');
      expect(stands({ kind: 'unreadable', reason }, 'running')).toBe('stopped');
    }
    const broken = { kind: 'unreadable', reason: 'paused_without_wait' } as const;
    expect(stands(broken, 'completed')).toBe('waiting');
  });
});

describe('whether an item is in work', () => {
  type Read = Parameters<typeof itemInWork>[0];
  const read = (state: Read['standing']['state'], facts: Partial<Read> = {}): Read => ({
    runs: [],
    queued: [],
    held: [],
    preparing: [],
    questions: [],
    degraded: [],
    workOrder: null,
    ended: null,
    standing: { state },
    ...facts,
  });
  const runs = [{ observes: false }] as Read['runs'];
  const ended = {} as Read['ended'];
  const workOrder = (state: 'open' | 'done') => ({ workOrder: { state, members: [] } });

  test.each([
    // Nothing was started: only a title, a landing branch or a link was recorded.
    ['an item with only facts on it', read('resting'), false],
    [
      'an item only an observing run looked at',
      read('resting', { runs: [{ observes: true }] as Read['runs'] }),
      false,
    ],
    ['a running item', read('running', { runs }), true],
    ['an item waiting on an answer', read('waiting', { runs }), true],
    [
      'an item whose first start is queued',
      read('queued', { queued: [{ movesItem: true }] as Read['queued'] }),
      true,
    ],
    ['an item whose first start is held', read('queued', { held: [{}] as Read['held'] }), true],
    ['a failed item', read('failed', { runs }), true],
    ['a stopped item', read('stopped', { runs }), true],
    [
      'an item whose only start was refused',
      read('stopped', { questions: [{}] as Read['questions'] }),
      true,
    ],
    ['an item that rests with no end', read('resting', { runs }), true],
    [
      'an item whose only run does not read',
      read('resting', { degraded: [{ type: 'degraded', reason: 'run_unreadable' }] }),
      true,
    ],
    ['an item an operator ended', read('resting', { runs, ended }), false],
    ['a merged item', read('done', { runs }), false],
    [
      'a work order with open parts, ended or not',
      read('resting', { runs, ended, ...workOrder('open') }),
      true,
    ],
    ['a work order whose parts are done', read('resting', { runs, ...workOrder('done') }), false],
  ])('%s', (_case, item, expected) => {
    expect(itemInWork(item)).toBe(expected);
  });
});
