/**
 * Conformance for a wake pass on a run whose checkout was released, on the SQL stores, run
 * by the SQLite and PostgreSQL integration tests. The refusal comes from the store's own
 * resume: once no record of the checkout is active the pass records one give-up, attention
 * and the item read show the stop, and later passes skip the run; while a removal claim holds
 * the checkout, which may still clear, every pass retries it.
 */
import { expect, test } from 'bun:test';
import { hostname } from 'node:os';
import { WORKTREE_REMOVAL_OWNER } from '@archon/isolation/types';
import { attentionQueueItemSchema, listAttentionQueue } from '@archon/workflows/attention-queue';
import { readItemOfRun } from '@archon/workflows/item-read';
import {
  CONTINUATION_RETRY_MS,
  ResumeCheckoutReleasedError,
  type WorkflowResumeCursor,
} from '@archon/workflows/store';
import { readContinuationGiveUp } from '@archon/workflows/schemas/continuation-give-up';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import { resumeRefusalOf } from '../operations/workflow/resume-refusal';
import {
  wakeDueWorkflowContinuations,
  type ContinuationAdmission,
} from '../workflows/continuation-resume';
import {
  create as registerCheckout,
  updateMetadata as updateCheckoutMetadata,
  updateStatus as updateCheckoutStatus,
  withCheckoutRemoval,
} from './isolation-environments';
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
    status: 'failed' | 'paused',
    parentRunId?: string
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
      ...(parentRunId === undefined ? { item_key: key } : { parent_run_id: parentRunId }),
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
  async function pass(harness: Harness, now: Date, store = harness.store) {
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
    const outcomes = await wakeDueWorkflowContinuations(store, now, resume);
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

      // What each write of the pass left on the failed run. Asserted after the pass, which
      // catches and logs a throw from the write that records a give-up.
      const written: { scheduled: boolean; givenUp: boolean }[] = [];
      const store = {
        ...harness.store,
        updateWorkflowRun: async (
          ...write: Parameters<typeof harness.store.updateWorkflowRun>
        ): Promise<void> => {
          await harness.store.updateWorkflowRun(...write);
          const metadata = (await harness.store.getWorkflowRun(failed.runId))?.metadata;
          written.push({
            scheduled: metadata?.scheduled_resume != null,
            givenUp: metadata?.continuation_given_up != null,
          });
        },
      };
      const first = await pass(harness, now, store);
      expect(first.get(failed.runId)).toBe('failed');
      expect(first.get(paused.runId)).toBe('failed');
      // The failed run holds its schedule or the give-up, never both or neither: a pass cut
      // off between two writes would hide the stop.
      expect(written).not.toBeEmpty();
      for (const { scheduled, givenUp } of written) expect(givenUp).toBe(!scheduled);
      // The record is read with every key an older binary requires, the cursor included.
      for (const [{ runId }, cursor] of [
        [failed, { kind: 'quota', attempt: schedule.attempt, resumeAt: due }],
        [paused, { kind: 'wait', nodeId: timeWait.nodeId, resumeAt: due }],
      ] as const) {
        const run = await harness.store.getWorkflowRun(runId);
        expect(readContinuationGiveUp(run?.metadata ?? {})).toEqual({
          reason: 'checkout_gone',
          at: expect.any(String),
          attempts: 1,
          path: run?.working_path ?? null,
          cursor: expect.objectContaining(cursor),
        });
      }

      // Later passes, past any retry time, take neither run.
      const later = await pass(harness, new Date(now.getTime() + 10 * CONTINUATION_RETRY_MS));
      expect(later.has(failed.runId)).toBe(false);
      expect(later.has(paused.runId)).toBe(false);

      // The failed run is a stop nothing moves on: attention lists it and the item stands
      // failed at it, with a restart from its record. It offers no resume, which the store refuses.
      const failedReads = await reads(harness, failed.runId);
      expect(failedReads.standing).toMatchObject({ state: 'failed', runId: failed.runId });
      expect(failedReads.listed).toEqual([
        expect.objectContaining({
          kind: 'stopped',
          failed: { error: 'usage limit', resumeRefusal: 'checkout_released' },
        }),
      ]);
      await expect(harness.store.resumeWorkflowRun(failed.runId)).rejects.toBeInstanceOf(
        ResumeCheckoutReleasedError
      );

      // The paused run is listed with the give-up, in the published fields of an unreadable
      // entry alone, and the item stands stopped at it.
      const pausedReads = await reads(harness, paused.runId);
      expect(pausedReads.listed).toEqual([
        expect.objectContaining({
          kind: 'unreadable',
          reason: 'continuation_given_up',
          detail: expect.stringContaining(`archon workflow abandon --run ${paused.runId}`),
        }),
      ]);
      const [entry] = pausedReads.listed;
      expect(entry).toEqual(attentionQueueItemSchema.parse(entry));
      expect(pausedReads.standing).toMatchObject({ state: 'stopped', runId: paused.runId });

      // Ending the paused run, and a step that completes on the failed run's item, close the
      // entries.
      // The cancel decides nothing about the paused run's item, which is left stopped.
      await harness.store.cancelWorkflowRun(paused.runId);
      const newer = await harness.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        item_key: 'failed-gone',
      });
      await harness.store.claimPendingWorkflowRun(newer.id);
      await harness.store.completeWorkflowRun(newer.id, { duration_ms: 1 });
      expect((await reads(harness, paused.runId)).listed).toEqual([
        expect.objectContaining({ kind: 'stopped', cancelled: true }),
      ]);
      expect((await reads(harness, failed.runId)).listed).toEqual([]);
      expect((await reads(harness, newer.id)).standing?.state).not.toBe('failed');
    } finally {
      await harness.close();
    }
  });

  test.each([
    ['its restart', {}, true],
    ["no restart when it is on a pull request's head", { pr_head: { pr: { number: 7 } } }, false],
  ])('a sub-run on a gone checkout is sent to its parent, with %s', async (_, record, restarts) => {
    const harness = await makeHarness();
    try {
      const parent = await seed(harness, 'parent', 'paused');
      await harness.store.updateWorkflowRun(parent.runId, { metadata: record });
      const child = await seed(harness, 'child', 'paused', parent.runId);
      await withCheckoutRemoval(child.checkout, { force: true }, destroyed => destroyed());
      await pass(harness, new Date(Date.parse(due) + 1000));
      const refusal = await harness.store.readCheckoutRefusal(child.runId);
      const [listed] = (await reads(harness, child.runId)).listed;
      for (const advice of [refusal?.message, listed && 'detail' in listed ? listed.detail : '']) {
        expect(advice).toContain(`archon workflow abandon --run ${parent.runId}`);
        if (restarts) expect(advice).toContain(`archon workflow restart --run ${parent.runId}`);
        else expect(advice).not.toContain('workflow restart');
      }
    } finally {
      await harness.close();
    }
  });

  test('a failed container run is refused once its own container is gone', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      // Every run of a folder project works at the same path, each in its own container.
      const working_path = '/conformance/folder';
      const seedContainer = async (key: string) => {
        const env = await registerCheckout({
          codebase_id: CONFORMANCE_CODEBASE_ID,
          workflow_type: 'task',
          workflow_id: key,
          provider: 'container',
          working_path,
          branch_name: '' as never,
        });
        const run = await store.createWorkflowRun({
          workflow_name: 'build',
          user_message: '',
          codebase_id: CONFORMANCE_CODEBASE_ID,
          working_path,
          metadata: { isolation: 'container', isolation_env_id: env.id },
        });
        await store.claimPendingWorkflowRun(run.id);
        await store.failWorkflowRun(run.id, 'boom');
        return { env, run };
      };
      const gone = await seedContainer('container-gone');
      const kept = await seedContainer('container-kept');
      await updateCheckoutStatus(gone.env.id, 'destroyed');
      await expect(store.resumeWorkflowRun(gone.run.id)).rejects.toMatchObject({
        name: 'ResumeCheckoutReleasedError',
        gone: true,
      });
      expect((await store.resumeWorkflowRun(kept.run.id)).status).toBe('running');
    } finally {
      await harness.close();
    }
  });

  test('a paused run a host gave up on for its source stands stopped too', async () => {
    const harness = await makeHarness();
    try {
      const { runId } = await seed(harness, 'source-unreadable', 'paused');
      await harness.store.updateWorkflowRun(runId, {
        metadata: {
          continuation_given_up: {
            at: due,
            attempts: 3,
            path: '/conformance/source/manifest.json',
            cursor: { kind: 'wait', nodeId: timeWait.nodeId, resumeAt: due },
          },
        },
      });
      const { standing, listed } = await reads(harness, runId);
      expect(listed).toMatchObject([{ kind: 'unreadable', reason: 'continuation_given_up' }]);
      expect(standing).toMatchObject({ state: 'stopped', runId });
    } finally {
      await harness.close();
    }
  });

  test('a removal claim whose owner died is retried however long it stands', async () => {
    const harness = await makeHarness();
    try {
      const seeded = [
        await seed(harness, 'failed-dead-claim', 'failed'),
        await seed(harness, 'paused-dead-claim', 'paused'),
      ];
      for (const { checkout } of seeded)
        await updateCheckoutMetadata(checkout.id, {
          [WORKTREE_REMOVAL_OWNER]: {
            host: hostname(),
            pid: process.pid,
            instance: 'previous-incarnation',
          },
        });
      const yearLater = Date.parse(due) + 365 * 24 * 60 * 60 * 1000;
      for (const at of [yearLater, yearLater + CONTINUATION_RETRY_MS + 1000]) {
        const outcomes = await pass(harness, new Date(at));
        for (const { runId } of seeded) {
          expect(outcomes.get(runId)).toBe('failed');
          const run = await harness.store.getWorkflowRun(runId);
          expect(run?.metadata.continuation_given_up).toBeUndefined();
        }
      }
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
