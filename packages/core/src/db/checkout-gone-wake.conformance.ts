/**
 * Conformance for a wake pass on a run whose checkout was released, on the SQL stores, run
 * by the SQLite and PostgreSQL integration tests. The refusal comes from the store's own
 * resume: once no record of the checkout is active the pass records one give-up, attention
 * and the item read show the stop, and later passes skip the run; while a removal claim holds
 * the checkout, which may still clear, every pass retries it.
 */
import { expect, test } from 'bun:test';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { readItemOfRun } from '@archon/workflows/item-read';
import { CONTINUATION_RETRY_MS, type WorkflowResumeCursor } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import { resumeRefusalOf } from '../operations/workflow/resume-refusal';
import {
  wakeDueWorkflowContinuations,
  type ContinuationAdmission,
} from '../workflows/continuation-resume';
import { create as registerCheckout, withCheckoutRemoval } from './isolation-environments';
import { itemDeps, type Harness } from './item-asks.conformance';

const due = '2026-01-02T00:00:00.000Z';
const schedule = {
  reason: 'quota',
  attempt: 1,
  maxAttempts: 3,
  resumeAt: due,
  deadlineAt: '2026-01-03T00:00:00.000Z',
};
const timeWait = {
  owner: 'node',
  nodeId: 'wait',
  kind: 'time',
  waitingSince: '2026-01-01T00:00:00.000Z',
  resumeAt: due,
} as const;

export function describeSqlCheckoutGoneWakeConformance(makeHarness: () => Promise<Harness>): void {
  /** A run on item `key` in its own registered checkout, left failed or paused at `due`. */
  async function seed(
    harness: Harness,
    key: string,
    status: 'failed' | 'paused'
  ): Promise<{ runId: string; checkout: Awaited<ReturnType<typeof registerCheckout>> }> {
    const path = `/conformance/worktrees/${key}`;
    const checkout = await registerCheckout({
      codebase_id: CONFORMANCE_CODEBASE_ID,
      workflow_type: 'task',
      workflow_id: key,
      working_path: path,
      branch_name: key as never,
    });
    const { store } = harness;
    const run = await store.createWorkflowRun({
      workflow_name: 'build',
      user_message: '',
      codebase_id: CONFORMANCE_CODEBASE_ID,
      working_path: path,
      item_key: key,
    });
    await store.claimPendingWorkflowRun(run.id);
    if (status === 'failed') {
      await store.failWorkflowRun(run.id, 'usage limit');
      await store.updateWorkflowRun(run.id, { metadata: { scheduled_resume: schedule } });
    } else {
      await store.pauseWorkflowRunForWait(run.id, timeWait, { kind: 'started', stepName: 'wait' });
    }
    return { runId: run.id, checkout };
  }

  /** One wake pass at `now`, resuming through the store as an engine's resume does. */
  async function pass(harness: Harness, now: Date) {
    const resume = async (
      run: WorkflowRun,
      cursor: WorkflowResumeCursor
    ): Promise<ContinuationAdmission> => {
      try {
        await harness.store.resumeWorkflowRun(run.id, cursor);
        throw new Error(`run ${run.id} resumed onto a released checkout`);
      } catch (error) {
        const refusal = resumeRefusalOf(error);
        if (refusal === undefined) throw error;
        return { kind: 'refused', refusal, error };
      }
    };
    const outcomes = await wakeDueWorkflowContinuations(harness.store, now, resume);
    return new Map(outcomes.map(outcome => [outcome.runId, outcome.kind]));
  }

  /** What attention and the item read say about the item `runId` is on. */
  async function reads(harness: Harness, runId: string) {
    const deps = itemDeps(harness);
    const read = await readItemOfRun(deps.queue, runId);
    const listed = (await listAttentionQueue(deps.queue)).filter(
      item =>
        ('stoppedIn' in item && item.stoppedIn.runId === runId) ||
        ('run' in item && item.run?.id === runId)
    );
    return { standing: read?.standing, listed };
  }

  test('a run whose checkout is gone gives up once, shows as a stop, and is skipped', async () => {
    const harness = await makeHarness();
    try {
      const failed = await seed(harness, 'failed-gone', 'failed');
      const paused = await seed(harness, 'paused-gone', 'paused');
      for (const { checkout } of [failed, paused])
        await withCheckoutRemoval(checkout, { force: true }, markDestroyed => markDestroyed());
      const now = new Date(Date.parse(due) + 1000);

      const first = await pass(harness, now);
      expect(first.get(failed.runId)).toBe('failed');
      expect(first.get(paused.runId)).toBe('failed');
      for (const { runId } of [failed, paused]) {
        const run = await harness.store.getWorkflowRun(runId);
        expect(run?.metadata.continuation_given_up).toMatchObject({
          reason: 'checkout_gone',
          attempts: 1,
          path: run?.working_path,
        });
      }

      // Later passes, past any retry time, take neither run.
      const later = await pass(harness, new Date(now.getTime() + 10 * CONTINUATION_RETRY_MS));
      expect(later.has(failed.runId)).toBe(false);
      expect(later.has(paused.runId)).toBe(false);

      // The failed run is a stop nothing moves on: attention lists it and the item stands
      // failed at it, with a restart from its record.
      const failedReads = await reads(harness, failed.runId);
      expect(failedReads.standing).toMatchObject({ state: 'failed', runId: failed.runId });
      expect(failedReads.listed).toEqual([expect.objectContaining({ kind: 'stopped' })]);

      // The paused run is listed with the give-up and what works for a paused run, and the
      // item stands stopped at it.
      const pausedReads = await reads(harness, paused.runId);
      expect(pausedReads.listed).toEqual([
        expect.objectContaining({
          kind: 'unreadable',
          reason: 'continuation_given_up',
          detail: expect.stringContaining(`archon workflow abandon ${paused.runId}`),
        }),
      ]);
      expect(pausedReads.standing).toMatchObject({ state: 'stopped', runId: paused.runId });

      // Abandoning the paused run, and a restart superseding the failed one, clear the stops.
      await harness.store.cancelWorkflowRun(paused.runId);
      const restart = await harness.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        item_key: 'failed-gone',
      });
      expect((await reads(harness, paused.runId)).listed).toEqual([]);
      expect((await reads(harness, failed.runId)).listed).toEqual([]);
      expect((await reads(harness, restart.id)).standing?.state).not.toBe('failed');
    } finally {
      await harness.close();
    }
  });

  test('a run whose checkout is being removed is retried on every pass', async () => {
    const harness = await makeHarness();
    try {
      const failed = await seed(harness, 'failed-removing', 'failed');
      const paused = await seed(harness, 'paused-removing', 'paused');
      const now = new Date(Date.parse(due) + 1000);
      const removal = async (checkout: typeof failed.checkout, inside: () => Promise<void>) =>
        expect(
          withCheckoutRemoval(checkout, { force: true }, async () => {
            await inside();
            throw new Error('removal failed');
          })
        ).rejects.toThrow('removal failed');

      await removal(failed.checkout, () =>
        removal(paused.checkout, async () => {
          for (const at of [now, new Date(now.getTime() + CONTINUATION_RETRY_MS + 1000)]) {
            const outcomes = await pass(harness, at);
            expect(outcomes.get(failed.runId)).toBe('failed');
            expect(outcomes.get(paused.runId)).toBe('failed');
          }
        })
      );
      for (const { runId } of [failed, paused])
        expect(
          (await harness.store.getWorkflowRun(runId))?.metadata.continuation_given_up
        ).toBeUndefined();
    } finally {
      await harness.close();
    }
  });
}
