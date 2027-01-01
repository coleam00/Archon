import { describe, expect, test } from 'bun:test';
import type { RunFailureVisibilityStore } from './run-failure-visibility';
import { failedRunAdvice, type FailedResume } from './run-failed-text';
import { readRefusedResume } from './refused-resume';
import { RUN_FAILED_METADATA_KEY } from './schemas/item-role';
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
const storeWith = (merged: boolean): RunFailureVisibilityStore => ({
  getItemMerge: async () => (merged ? merge : null),
  getHoldingItemEnd: async () => null,
  listItemLinks: async () => [],
  listItemStarts: async () => [],
  getWorkflowRunForAttention: async () => null,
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
  'it cannot be resumed: a loop_group in it used all its max_iterations, and a resume starts no other round';
const read = (
  run: WorkflowRun,
  { resume = iterations, merged = false, restarting = false } = {}
): ReturnType<typeof readRefusedResume> =>
  readRefusedResume(storeWith(merged), run, resume, restarting);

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

  test('an open restart leaves only the reason', async () => {
    expect(await read(failedRun(), { restarting: true })).toEqual({
      lines: [WHY],
      restartable: false,
    });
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
