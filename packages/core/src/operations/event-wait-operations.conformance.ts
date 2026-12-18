/**
 * The event-wait operations' conformance fixtures: every surface (core called directly, the
 * CLI, HTTP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { askItemRef } from '@archon/workflows/attention-item-refs';
import { eventWaitRef, readAttentionQueueItem } from '@archon/workflows/attention-queue';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { pausedEventWait } from '@archon/workflows/schemas/run-wait';
import type { AttentionRefusal } from './attention-operations';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { RunActionForbiddenError } from './run-authorization';

const HOUR = 60 * 60 * 1000;

/** The event-wait operations' fixtures, over the install `host` opens. */
export function eventWaitConformance(host: ConformanceHost): void {
  describe('event-wait operations', () => {
    const { call } = host;

    let items = 0;
    /** A run on a fresh item, claimed so it can pause. */
    async function runningRun(): Promise<string> {
      items += 1;
      const run = await host.store.createWorkflowRun({
        workflow_name: 'checks',
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: `event-${String(items)}`,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      return run.id;
    }

    /**
     * Pause `runId` at an event wait and return the ref the run shows for it. A wait with no
     * `pauseId` is one paused before pause identities existed.
     */
    async function pauseAtEvent(
      runId: string,
      wait: { pauseId?: string; resumeAt?: string } = {}
    ): Promise<string> {
      await host.store.pauseWorkflowRunForWait(
        runId,
        {
          owner: 'node',
          nodeId: 'checks',
          kind: 'event',
          event: 'checks.complete',
          waitingSince: new Date().toISOString(),
          resumeAt: wait.resumeAt ?? new Date(Date.now() + HOUR).toISOString(),
          ...(wait.pauseId === undefined ? {} : { pauseId: wait.pauseId }),
        },
        { kind: 'started', stepName: 'checks' }
      );
      const run = await host.store.getWorkflowRun(runId);
      const ref = run === null ? undefined : eventWaitRef(run);
      if (ref === undefined) throw new Error('the run shows no event wait');
      return ref;
    }

    async function storedWait(runId: string) {
      const run = await host.store.getWorkflowRun(runId);
      return run === null ? undefined : pausedEventWait(run);
    }

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: AttentionRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as AttentionRefusal,
    });

    test('an event wait is signaled once by the ref its run shows, with its data as payload', async () => {
      const runId = await runningRun();
      const ref = await pauseAtEvent(runId, { pauseId: 'checks-1' });
      expect(ref).toBe(`${runId}:checks-1`);
      expect(await call('waitSignal', { ref, data: { conclusion: 'success' } })).toEqual({
        ok: true,
        result: {
          ref,
          action: 'signal',
          runId,
          event: 'checks.complete',
          continuation: { runId, kind: 'scheduled' },
        },
      });
      expect(await storedWait(runId)).toMatchObject({
        signaledAt: expect.any(String),
        payload: { conclusion: 'success' },
      });
      expect(await call('waitSignal', { ref })).toEqual(refused('item_closed'));
    });

    test('a wait an older version paused without a pause identity takes no signal, naming why and abandon', async () => {
      const runId = await runningRun();
      await expect(pauseAtEvent(runId)).rejects.toThrow('the run shows no event wait');
      const before = await storedWait(runId);
      // The `legacy:<step>` ref an older version handed out reads the run's unreadable item.
      expect(await call('waitSignal', { ref: `${runId}:legacy:checks` })).toEqual(
        refused('not_event_wait', {
          message: expect.stringMatching(
            new RegExp(
              `^Run ${runId} takes only abandon: .*runAbandon \\(on the CLI: \`archon workflow abandon --run ${runId}\`\\)\\.$`
            )
          ),
        })
      );
      expect(await storedWait(runId)).toEqual(before);
    });

    test('an expired wait is over and takes no signal', async () => {
      const runId = await runningRun();
      const ref = await pauseAtEvent(runId, {
        pauseId: 'late',
        resumeAt: new Date(Date.now() - 1000).toISOString(),
      });
      expect(await call('waitSignal', { ref })).toEqual(refused('item_closed'));
      expect(await storedWait(runId)).not.toHaveProperty('signaledAt');
    });

    test('the ref of an earlier wait points to the wait its run is at now', async () => {
      const runId = await runningRun();
      const first = await pauseAtEvent(runId, { pauseId: 'first' });
      await host.store.resumeWorkflowRun(runId);
      const second = await pauseAtEvent(runId, { pauseId: 'second' });
      expect(await call('waitSignal', { ref: first })).toEqual(
        refused('item_moved', { movedTo: second })
      );
      expect(await storedWait(runId)).not.toHaveProperty('signaledAt');
    });

    test('a run no longer paused closes its wait ref', async () => {
      const runId = await runningRun();
      const ref = await pauseAtEvent(runId, { pauseId: 'only' });
      await host.store.resumeWorkflowRun(runId);
      await host.store.completeWorkflowRun(runId, { duration_ms: 1 });
      expect(await call('waitSignal', { ref })).toEqual(refused('item_closed'));
    });

    /** Delete run `runId`'s row, as deleting its project does to a paused run. */
    async function deleteRun(runId: string): Promise<void> {
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query('DELETE FROM remote_agent_workflow_runs WHERE id = $1', [runId]);
    }

    test('a run deleted while its signal is written is run_deleted', async () => {
      const runId = await runningRun();
      const ref = await pauseAtEvent(runId, { pauseId: 'doomed' });
      const store = host.deps.queue.store;
      const write = store.signalWorkflowWait;
      store.signalWorkflowWait = async (...args) => {
        await deleteRun(runId);
        return write.apply(store, args);
      };
      try {
        expect(await call('waitSignal', { ref })).toEqual(refused('run_deleted'));
      } finally {
        store.signalWorkflowWait = write;
      }
    });

    // No record keeps a deleted run's pause ids, so its ref reads as one never issued.
    test('the ref of a run deleted before the signal is unknown', async () => {
      const runId = await runningRun();
      const ref = await pauseAtEvent(runId, { pauseId: 'gone' });
      await deleteRun(runId);
      expect(await call('waitSignal', { ref })).toEqual(refused('unknown_ref'));
    });

    test('a ref to a pause that is not an event wait, or to an ask, is refused as such', async () => {
      const asked = await runningRun();
      await host.store.pauseWorkflowRunForWait(
        asked,
        {
          owner: 'node',
          nodeId: 'review',
          kind: 'attention',
          waitingSince: new Date().toISOString(),
          message: 'Ship it?',
          pauseId: 'review-1',
          form: 'approval',
        },
        { kind: 'started', stepName: 'review' }
      );
      const question = await readAttentionQueueItem(host.deps.queue, asked);
      if (question === null || question === undefined)
        throw new Error('the attention wait is not in the queue');
      expect(await call('waitSignal', { ref: question.ref })).toEqual(refused('not_event_wait'));

      const asking = await runningRun();
      await host.store.completeWorkflowRun(asking, { duration_ms: 1 }, undefined, {
        asks: [
          {
            question: 'Keep the flag?',
            context: 'Two ways.',
            options: [
              { id: 'keep', does: 'Keep it.', cost: 'None.' },
              { id: 'drop', does: 'Drop it.', cost: 'Breaks configs.' },
            ],
            recommendation: null,
            artifacts: [],
          },
        ],
      });
      const ask = (await host.store.listOpenItemAsks()).find(
        entry => !isAttentionDegraded(entry) && entry.runId === asking
      );
      if (ask === undefined || isAttentionDegraded(ask)) throw new Error('the ask did not open');
      expect(await call('waitSignal', { ref: askItemRef(ask.id) })).toEqual(
        refused('not_event_wait')
      );
    });

    test('a ref that names no run, or is no ref at all, is unknown', async () => {
      for (const ref of [
        '00000000-0000-4000-8000-000000000000:x',
        askItemRef('00000000-0000-4000-8000-000000000000'),
        'garbage',
        'garbage:x',
      ])
        expect(await call('waitSignal', { ref })).toEqual(refused('unknown_ref'));
    });

    test("an actor the run's rule refuses is not permitted, and nothing is signaled", async () => {
      const runId = await runningRun();
      const ref = await pauseAtEvent(runId, { pauseId: 'guarded' });
      const operations = host.deps.operations;
      const allowed = operations.assertRunActionAllowed;
      operations.assertRunActionAllowed = async () => {
        throw new RunActionForbiddenError('signal', 'someone-else');
      };
      try {
        expect(await call('waitSignal', { ref })).toEqual(refused('not_permitted'));
      } finally {
        operations.assertRunActionAllowed = allowed;
      }
      expect(await storedWait(runId)).not.toHaveProperty('signaledAt');
    });

    test('an input the schema refuses is input_invalid', async () => {
      expect(await call('waitSignal', { ref: '' })).toEqual(refused('input_invalid'));
      expect(await call('waitSignal', { ref: 'x', event: 'checks.complete' })).toEqual(
        refused('input_invalid')
      );
    });
  });
}
