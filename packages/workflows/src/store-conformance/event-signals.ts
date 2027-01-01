import { beforeEach, describe, expect, test } from 'bun:test';
import { waitResult } from '../dag/timed-wait';
import { continuationRefusal } from '../schemas/continuation-refusal';
import { CONTINUATION_RETRY_METADATA_KEY } from '../schemas/continuation-retry';
import { workflowWaitContextSchema, type WorkflowEventWaitContext } from '../schemas/workflow-run';
import { deadlineWaitCursor, executionClaim, type IWorkflowStore } from '../store';
import { running, schedule, types } from './fixtures';

const openEventWait = (): WorkflowEventWaitContext => ({
  owner: 'node',
  nodeId: 'gate',
  kind: 'event',
  event: 'ready',
  pauseId: 'ready-1',
  waitingSince: new Date().toISOString(),
  resumeAt: new Date(Date.now() + 86_400_000).toISOString(),
});

/** Which runs take an event signal, and which waiting continuations may be put off. */
export function describeEventSignalConformance(getStore: () => IWorkflowStore): void {
  describe('event signals', () => {
    let store: IWorkflowStore;
    beforeEach(() => {
      store = getStore();
    });

    test('a run asked to stop takes no signal and its continuation is not put off', async () => {
      const event = openEventWait();
      const run = await running(store);
      await store.pauseWorkflowRunForWait(run.id, event, { kind: 'started', stepName: 'gate' });
      const stop = { at: new Date().toISOString(), by: null };
      expect(await store.requestRunStop(run.id, stop)).toEqual(stop);
      const before = await store.getWorkflowRun(run.id);

      expect(await store.signalWorkflowWait(run.id, event, { ok: true })).toEqual({
        signaled: false,
      });
      await store.deferWorkflowContinuation(
        run.id,
        schedule.deadlineAt,
        deadlineWaitCursor(event),
        continuationRefusal(before?.metadata ?? {}, {
          kind: 'requirement_unmet',
          message: 'not connected',
        })
      );

      expect(await store.getWorkflowRun(run.id)).toEqual(before);
      expect(await types(store, run.id)).toEqual(['wait_started']);
    });

    test("an event that arrives under an operator's pause is kept until the operator resumes", async () => {
      const event = openEventWait();
      const run = await running(store);
      await store.pauseWorkflowRunForWait(run.id, event, { kind: 'started', stepName: 'gate' });
      const resumed = await store.resumeWorkflowRun(run.id);
      await store.requestOperatorPause(run.id, {
        at: new Date().toISOString(),
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      });
      expect(
        await store.pauseWorkflowRunForOperator(run.id, executionClaim(resumed.metadata))
      ).toEqual({ paused: true });

      await store.deferWorkflowContinuation(run.id, schedule.deadlineAt, deadlineWaitCursor(event));
      expect((await store.getWorkflowRun(run.id))?.metadata).not.toHaveProperty(
        CONTINUATION_RETRY_METADATA_KEY
      );

      expect(await store.signalWorkflowWait(run.id, event, { ok: true })).toEqual({
        signaled: true,
      });
      expect((await store.getWorkflowRun(run.id))?.status).toBe('paused');
      expect(
        (await store.listDueWorkflowContinuations(new Date(), 10)).map(row => row.id)
      ).not.toContain(run.id);

      const continued = await store.resumeWorkflowRun(run.id);
      const stored = workflowWaitContextSchema.parse(continued.metadata.wait);
      if (stored.kind !== 'event') throw new Error('Expected event wait');
      const result = waitResult(new Date(), stored);
      expect(result).toMatchObject({ status: 'satisfied', payload: { ok: true } });
      expect(
        await store.clearWorkflowWaitContext(run.id, stored, { stepName: 'gate', result })
      ).toMatchObject({ cleared: true });
    });

    test('a signal after the deadline of its wait changes nothing', async () => {
      const event = { ...openEventWait(), resumeAt: new Date(Date.now() - 1000).toISOString() };
      const run = await running(store);
      await store.pauseWorkflowRunForWait(run.id, event, { kind: 'started', stepName: 'gate' });
      const before = await store.getWorkflowRun(run.id);
      expect(await store.signalWorkflowWait(run.id, event)).toEqual({ signaled: false });
      expect(await store.getWorkflowRun(run.id)).toEqual(before);
      expect(await types(store, run.id)).toEqual(['wait_started']);
    });
  });
}
