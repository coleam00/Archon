import { describe, expect, test } from 'bun:test';
import {
  failureClosed,
  readFailedRunWayOn,
  refusedResume,
  type FailedRunWayOnStore,
  type RefusedResume,
} from './failed-run-way-on';
import {
  abandonFailedText,
  FAILURE_CLOSED_TEXT,
  failedRunAdvice,
  failedRunWayOnLines,
} from './run-failed-text';
import type { FailedResume } from './run-failed-text';
import { RUN_FAILED_METADATA_KEY } from './schemas/item-role';
import type { RunRepair } from './schemas/start-acceptance';
import { PR_HEAD_METADATA_KEY } from './schemas/start-checkout';
import { failedResumeRefusalSchema, type WorkflowRun } from './schemas/workflow-run';

const merge = {
  change: 'https://github.com/acme/web/pull/7',
  commit: 'b'.repeat(40),
  at: '2026-12-01T12:00:00.000Z',
  recordedAt: '2026-12-01T12:00:00.000Z',
  via: 'engine' as const,
  fromRun: null,
};
const storeWith = ({
  merged = false,
  repair = null,
  carrier = null,
}: Omit<Case, 'resume'>): FailedRunWayOnStore => ({
  readRunRepair: async () => repair,
  readFailureCarrier: async () => carrier?.id ?? null,
  // The item that merged is `item-1`.
  getItemMerge: async id => (merged && id === 'item-1' ? merge : null),
  getHoldingItemEnd: async () => null,
  listItemLinks: async () => [],
  listItemStarts: async () => [],
  getWorkflowRunForAttention: async id => (id === carrier?.id ? carrier : null),
});

const failedRun = (over: Partial<WorkflowRun> = {}): WorkflowRun => ({
  origin: null,
  id: 'run-9',
  workflow_name: 'build',
  conversation_id: null,
  parent_conversation_id: null,
  codebase_id: null,
  status: 'failed',
  outcome: null,
  completed_outcome: null,
  user_message: '',
  metadata: {},
  active_phase_started_at: null,
  started_at: new Date('2026-12-01T10:00:00.000Z'),
  completed_at: new Date('2026-12-01T11:00:00.000Z'),
  last_activity_at: null,
  working_path: '/work/run-9',
  user_id: null,
  parent_run_id: null,
  adopted_from_run_id: null,
  output_root: null,
  checkout_baseline: null,
  files_retired_at: null,
  item_id: 'item-1',
  ...over,
});

const iterations: FailedResume = { resumeRefusal: 'max_iterations' };
const WHY =
  'it cannot be resumed: a loop_group in it used all its max_iterations, and a resume starts no other round, unless it does a step before the loop again (--rerun <step>), which starts the loop from round one, where that step can be done again';
interface Case {
  resume?: FailedResume;
  merged?: boolean;
  repair?: RunRepair | null;
  /** The later run of the same failure that failed too. */
  carrier?: WorkflowRun | null;
}
const wayOnOf = (
  run: WorkflowRun,
  { resume = iterations, ...store }: Case = {}
): ReturnType<typeof readFailedRunWayOn> => readFailedRunWayOn(storeWith(store), run, resume);
/** What the console's page says. */
const read = async (run: WorkflowRun, about?: Case): Promise<RefusedResume | null> =>
  refusedResume(run.id, await wayOnOf(run, about), { page: true });
/** What the run says where nothing stands beside it: `workflow get` and the run's document. */
const whole = async (run: WorkflowRun, about?: Case): Promise<string[]> => {
  const wayOn = await wayOnOf(run, about);
  if (wayOn === null) throw new Error('the run has not failed');
  return failedRunWayOnLines(run.id, wayOn);
};

const restart = { startId: 's-1', receiptId: 'r-1', status: 'queued', runId: 's-1' } as const;
const ownRestart: RunRepair = { by: 'restart', of: 'run-9', restart };
const laterRestart: RunRepair = { by: 'restart', of: 'run-10', restart };
const supersedingRun: RunRepair = { by: 'run', runId: 'run-10' };
const supersedingStart: RunRepair = { by: 'start', start: restart };

describe('what a failed run that cannot be resumed says on its page', () => {
  test.each(failedResumeRefusalSchema.options)(
    "%s: the reason and the restart, in attention's words",
    async resumeRefusal => {
      const resume: FailedResume = {
        resumeRefusal,
        ...(resumeRefusal === 'child_limit'
          ? { childLimits: [{ workflow: 'review', limit: 'max_iterations' as const }] }
          : {}),
      };
      const said = await read(failedRun(), { resume });
      expect(said).toEqual({
        lines: failedRunAdvice('run-9', resume, 'record', []),
        restartable: true,
      });
      const text = said?.lines.join('\n') ?? '';
      expect(text).toMatch(/^it cannot be resumed: ./m);
      expect(text).toContain('archon workflow restart --run run-9');
      const first = {
        budget_refused: 'raise or change the budget in the workflow, then start it again',
        max_iterations: 'raise max_iterations in the workflow, then start it again',
        child_limit: 'raise max_iterations in review, then start it again',
      };
      if (resumeRefusal in first)
        expect(text).toContain(first[resumeRefusal as keyof typeof first]);
    }
  );

  test('a run that can be resumed, or did not fail, says nothing', async () => {
    const childLimits = [{ workflow: 'review', limit: 'max_iterations' as const }];
    expect(await read(failedRun(), { resume: { resumeRefusal: null, childLimits } })).toBeNull();
    expect(await read(failedRun({ status: 'cancelled' }))).toBeNull();
  });

  test('an unknown outcome is checked and abandoned, also on a sub-run', async () => {
    const metadata = { stop_reason: { reason: 'outcome_unknown' } };
    for (const parent_run_id of [null, 'run-1'])
      expect(await read(failedRun({ metadata, parent_run_id }))).toEqual({
        lines: [WHY, 'check what it did, then abandon it with archon workflow abandon --run run-9'],
        restartable: false,
      });
  });

  test('a sub-run sends to its parent, and names none once that was deleted', async () => {
    const on =
      'raise max_iterations in the workflow, then go on from the run that started it, since a sub-run is not restarted alone';
    expect(await read(failedRun({ parent_run_id: 'run-1' }))).toEqual({
      lines: [WHY, `${on}: archon workflow get run-1`],
      restartable: false,
    });
    expect(await read(failedRun({ metadata: { parent_node_id: 'hand-off' } }))).toEqual({
      lines: [WHY, on],
      restartable: false,
    });
  });

  test('work that is already being done again offers no restart, and the page names it beside', async () => {
    for (const repair of [supersedingRun, laterRestart, ownRestart])
      expect(await read(failedRun(), { repair })).toEqual({ lines: [WHY], restartable: false });
  });

  test('a failure that ended, or whose item merged, offers no restart', async () => {
    const closed = {
      lines: [
        WHY,
        'nothing is left to do for this failure: later work took its place, someone closed it, or its item is done',
      ],
      restartable: false,
    };
    expect(await read(failedRun({ metadata: { [RUN_FAILED_METADATA_KEY]: false } }))).toEqual(
      closed
    );
    expect(await read(failedRun(), { merged: true })).toEqual(closed);
    // Attention keeps a launch failure listed past the merge.
    const launch = failedRun({ metadata: { stop_reason: { reason: 'launch_failed' } } });
    expect((await read(launch, { merged: true }))?.restartable).toBe(true);
  });

  test("a run on a pull request's head has no restart, and a used-up limit is raised first", async () => {
    const metadata = { [PR_HEAD_METADATA_KEY]: {} };
    const onItem = await read(failedRun({ metadata }));
    expect(onItem?.restartable).toBe(false);
    expect(onItem?.lines[1]).toStartWith(
      'to clear this, raise max_iterations in the workflow, then start it again with a new event its binding matches'
    );
    expect(await read(failedRun({ metadata, item_id: null }))).toEqual({
      lines: [
        WHY,
        "it ran on a pull request's head, which a restart from its record cannot read; raise max_iterations in the workflow, then a new event its binding matches does its work again and leaves this listed",
      ],
      restartable: false,
    });
  });
});

const resumable: FailedResume = { resumeRefusal: null };
const RESUME = 'archon workflow resume --run run-9';
const RESTART = 'archon workflow restart --run run-9';
const ABANDON = `or ${abandonFailedText('run-9')}`;

describe('what a failed run says where the console shows nothing beside it', () => {
  test('one that starts again also names the abandon', async () => {
    const page = (await read(failedRun()))?.lines ?? [];
    expect(await whole(failedRun())).toEqual([...page, ABANDON]);
  });

  test('one whose work is being done again names what does it', async () => {
    for (const [repair, line] of [
      [supersedingRun, 'run run-10 is already doing its work again: archon workflow get run-10'],
      [
        supersedingStart,
        'a superseding start will do its work again, and is queued as s-1: archon workflow get s-1',
      ],
      [
        laterRestart,
        'a later restart does its work again, and is queued as s-1: archon workflow get s-1',
      ],
      [
        ownRestart,
        'its restart does its work again, and is queued as s-1: archon workflow get s-1',
      ],
    ] as const)
      expect(await whole(failedRun(), { repair })).toEqual([WHY, line]);
  });

  test('an unknown outcome and a sub-run keep their way on, and carry what repairs them', async () => {
    const unknown = failedRun({ metadata: { stop_reason: { reason: 'outcome_unknown' } } });
    expect(await wayOnOf(unknown, { repair: supersedingRun })).toMatchObject({
      repair: supersedingRun,
      on: { way: 'unknown_outcome' },
    });
    expect(
      await wayOnOf(failedRun({ parent_run_id: 'run-1' }), { repair: ownRestart })
    ).toMatchObject({ repair: ownRestart, on: { way: 'sub_run' } });
  });

  test('one that cannot be resumed says in every other case what the page says', async () => {
    const cases: [WorkflowRun, Case?][] = [
      [failedRun({ parent_run_id: 'run-1' })],
      [failedRun(), { merged: true }],
      [failedRun({ metadata: { stop_reason: { reason: 'outcome_unknown' } } })],
    ];
    for (const [run, about] of cases)
      expect(await whole(run, about)).toEqual((await read(run, about))?.lines ?? []);
  });

  test('one that can be resumed names the resume, the restart and the abandon', async () => {
    const lines = await whole(failedRun(), { resume: resumable });
    expect(lines).toHaveLength(3);
    expect(lines[0]).toStartWith('to clear this, fix what its error names, then resume it;');
    expect(lines[0]).toEndWith(RESUME);
    expect(lines[1]).toEndWith(RESTART);
    expect(lines[2]).toBe(ABANDON);
  });

  test('a sub-run that can be resumed only sends to its parent, and is resumed itself once that was deleted', async () => {
    // A limit below it is raised where the parent's read says, which a resume reads.
    const childLimits = [{ workflow: 'review', limit: 'max_iterations' as const }];
    const child = failedRun({ parent_run_id: 'run-1' });
    const toParent =
      'go on from the run that started it, since a sub-run is not restarted alone: archon workflow get run-1';
    expect(await whole(child, { resume: resumable })).toEqual([toParent]);
    expect(await whole(child, { resume: { ...resumable, childLimits } })).toEqual([
      'the limit is in review, which it started: a loop_group in it used all its max_iterations',
      toParent,
    ]);

    const orphan = await whole(failedRun({ metadata: { parent_node_id: 'hand-off' } }), {
      resume: resumable,
    });
    expect(orphan).toHaveLength(2);
    expect(orphan[0]).toStartWith('to clear this, fix what its error names, then resume it;');
    expect(orphan[0]).toEndWith(RESUME);
    expect(orphan[1]).toBe(ABANDON);
  });

  test('one that could be resumed names no command of its own once its work is done elsewhere', async () => {
    const resume = resumable;
    expect(await whole(failedRun(), { resume, repair: ownRestart })).toEqual([
      'its restart does its work again, and is queued as s-1: archon workflow get s-1',
    ]);
    expect(await whole(failedRun(), { resume, merged: true })).toEqual([
      'nothing is left to do for this failure: later work took its place, someone closed it, or its item is done',
    ]);
  });

  test('one whose later run failed too names that run, and its own resume when it has one', async () => {
    const run = failedRun({ metadata: { [RUN_FAILED_METADATA_KEY]: false } });
    const carrier = failedRun({ id: 'run-10' });
    const later =
      'to clear this, go on from run run-10, which did its work again and failed too: archon workflow get run-10';
    expect(await whole(run, { carrier })).toEqual([WHY, later]);
    expect(await read(run, { carrier })).toEqual({ lines: [WHY, later], restartable: false });
    const lines = await whole(run, { carrier, resume: resumable });
    expect(lines).toEqual([later, expect.stringMatching(/^or fix .*, then resume this run; /)]);
    expect(lines[1]).toEndWith(RESUME);
  });

  test('a failure is closed only when nothing is left, also for a run that can be resumed', async () => {
    const closed = async (run: WorkflowRun, about?: Case): Promise<string | null> =>
      failureClosed(await wayOnOf(run, { resume: resumable, ...about }));
    const metadata = { [RUN_FAILED_METADATA_KEY]: false };
    const carrier = failedRun({ id: 'run-10' });
    expect(await closed(failedRun())).toBeNull();
    expect(await closed(failedRun({ metadata }))).toBe(FAILURE_CLOSED_TEXT);
    expect(await closed(failedRun({ metadata }), { carrier })).toBeNull();
    // The failed run is on no item, and the run that superseded it is on one that merged since.
    const onNoItem = failedRun({ metadata, item_id: null });
    expect(await closed(onNoItem, { carrier })).toBeNull();
    expect(await closed(onNoItem, { carrier, merged: true })).toBe(FAILURE_CLOSED_TEXT);
    const unknown = { ...carrier, metadata: { stop_reason: { reason: 'outcome_unknown' } } };
    expect(await closed(onNoItem, { carrier: unknown, merged: true })).toBeNull();
    expect(await closed(failedRun({ status: 'cancelled' }))).toBeNull();
  });

  test('an unknown outcome that can be resumed is checked first, and names no restart', async () => {
    const metadata = { stop_reason: { reason: 'outcome_unknown' } };
    for (const parent_run_id of [null, 'run-1'])
      expect(await whole(failedRun({ metadata, parent_run_id }), { resume: resumable })).toEqual([
        `check what it did, then resume it with ${RESUME}, or abandon it with archon workflow abandon --run run-9`,
      ]);
  });
});
