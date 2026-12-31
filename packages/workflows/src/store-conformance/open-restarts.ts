/** One restart of a run is open at a time (`IStartAcceptanceStore.openRestarts`). */
import { beforeEach, describe, expect, test } from 'bun:test';
import { resourceStartFixtures } from '../resource-start-conformance';
import {
  RESTART_BINDING_ID,
  RESTART_SOURCE_ACTOR,
  type SourceReceiptAcceptance,
} from '../schemas/resource-start';
import type { IWorkflowStore } from '../store';
import type { WorkflowStoreHarness } from '../store-conformance';
import { CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID, OPERATOR_ACT } from './fixtures';

export function describeOpenRestartConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('restarts of one run', () => {
    let harness: WorkflowStoreHarness;
    let store: IWorkflowStore;
    beforeEach(() => {
      harness = getHarness();
      store = harness.store;
    });
    const { launch, start } = resourceStartFixtures(
      CONFORMANCE_CODEBASE_ID,
      CONFORMANCE_CONVERSATION_ID
    );
    const restartOf = (runId: string): SourceReceiptAcceptance => {
      const id = crypto.randomUUID();
      return {
        receipt: {
          id,
          sourceInstanceId: RESTART_SOURCE_ACTOR,
          deliveryId: null,
          contentDigest: id,
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: { source: RESTART_SOURCE_ACTOR, id: runId },
        },
        outcome: 'matched',
        bindings: [
          {
            bindingId: RESTART_BINDING_ID,
            bindingRevision: null,
            hostId: 'host',
            runAsUserId: 'operator',
            resource: 'resource',
            capacity: 1,
            overlap: 'queue',
            launch: {
              cwd: '/conformance',
              workflowName: 'conformance',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
          },
        ],
      };
    };
    const accept = async (runId: string) => {
      const input = restartOf(runId);
      const accepted = await store.acceptStartReceipt(input);
      const receipt = await store.getStartReceipt(accepted.receiptId);
      const startId = receipt?.bindings[0]?.startId ?? null;
      return { ...accepted, startId, sent: input.receipt.id };
    };
    /** The next restart of `runId` writes nothing and is answered with `receiptId`. */
    const expectReplay = async (runId: string, receiptId: string) => {
      const next = await accept(runId);
      expect(next).toMatchObject({ receiptId, replay: true });
      expect(await store.getStartReceipt(next.sent)).toBeNull();
    };
    const expectWritten = async (runId: string) => {
      const next = await accept(runId);
      expect(next).toMatchObject({ receiptId: next.sent, replay: false });
    };
    const openOf = async (runId: string) => (await store.openRestarts([runId])).get(runId);
    const owned = (receiptId: string) => ({
      receiptId,
      bindingId: RESTART_BINDING_ID,
      ownerId: 'o',
    });
    /** Prepare the restart `receiptId` and admit or queue it; the id its run has or will have. */
    const prepare = async (receiptId: string) => {
      expect(await store.claimStartBindingPreparation(owned(receiptId))).toBe(true);
      const recorded = (await store.getStartReceipt(receiptId))?.bindings[0]?.startId;
      const prepared = launch();
      if (recorded) prepared.run.id = recorded;
      const result = await store.completeStartBindingPreparation({
        ...owned(receiptId),
        launch: prepared,
      });
      return { requestId: prepared.run.id, status: result?.status };
    };

    test('while one waits or its run is live, another is a replay of it', async () => {
      const runId = crypto.randomUUID();
      const { startId, receiptId, replay } = await accept(runId);
      expect(replay).toBe(false);
      expect(await openOf(runId)).toEqual({ startId, receiptId, status: 'pending', runId: null });
      await expectReplay(runId, receiptId);
      expect(await store.claimStartBindingPreparation(owned(receiptId))).toBe(true);
      await expectReplay(runId, receiptId);
      expect(await store.resetStartBindingPreparation(owned(receiptId))).toBe(true);

      const holder = start();
      await store.admitResourceStart(holder);
      const queued = await prepare(receiptId);
      expect(queued.status).toBe('queued');
      expect(await openOf(runId)).toEqual({
        startId,
        receiptId,
        status: 'queued',
        runId: queued.requestId,
      });
      await expectReplay(runId, receiptId);

      // Sent back to preparation, its old request is withdrawn and the start is still owed.
      const { bindingId } = owned(receiptId);
      await store.returnQueuedStartToPreparation({ ...queued, receiptId, bindingId });
      expect(await openOf(runId)).toEqual({ startId, receiptId, status: 'pending', runId: null });
      await expectReplay(runId, receiptId);

      await store.cancelWorkflowRun(holder.launch.run.id);
      const admitted = await prepare(receiptId);
      expect(admitted.status).toBe('admitted');
      for (const move of [
        async () => undefined,
        () => store.claimPendingWorkflowRun(admitted.requestId),
      ]) {
        await move();
        expect(await openOf(runId)).toEqual({
          startId,
          receiptId,
          status: 'admitted',
          runId: admitted.requestId,
        });
        await expectReplay(runId, receiptId);
      }
    });

    test('cancelling the failed run leaves its queued restart open, and it still starts', async () => {
      const failed = start();
      await store.admitResourceStart(failed);
      const { id: runId } = failed.launch.run;
      await store.claimPendingWorkflowRun(runId);
      await store.failWorkflowRun(runId, 'boom');
      const holder = start();
      await store.admitResourceStart(holder);
      const { startId, receiptId } = await accept(runId);
      const { requestId, status } = await prepare(receiptId);
      expect(status).toBe('queued');

      await store.cancelWorkflowRun(runId);
      expect(await openOf(runId)).toEqual({
        startId,
        receiptId,
        status: 'queued',
        runId: requestId,
      });
      await store.cancelWorkflowRun(holder.launch.run.id);
      await store.drainResourceStarts({ resource: 'resource', hostId: 'host' });
      expect(await openOf(runId)).toEqual({
        startId,
        receiptId,
        status: 'admitted',
        runId: requestId,
      });
    });

    test('a restart whose binding does not read is still open', async () => {
      const runId = crypto.randomUUID();
      const { receiptId } = await accept(runId);
      await harness.damageStartBinding(receiptId, RESTART_BINDING_ID);
      await expectReplay(runId, receiptId);
    });

    test('one withdrawn, refused or whose run ended lets the run be restarted again', async () => {
      const ends: Record<string, (receiptId: string) => Promise<unknown>> = {
        'withdrawn unprepared': receiptId =>
          store.withdrawStartBinding({
            ...owned(receiptId),
            from: 'unprepared',
            act: OPERATOR_ACT,
          }),
        'withdrawn while queued': async receiptId => {
          const holder = start();
          await store.admitResourceStart(holder);
          const { requestId, status } = await prepare(receiptId);
          expect(status).toBe('queued');
          await store.withdrawQueuedResourceStart(requestId);
          await store.cancelWorkflowRun(holder.launch.run.id);
        },
        refused: async receiptId => {
          await store.claimStartBindingPreparation(owned(receiptId));
          await store.failStartBindingPreparation({ ...owned(receiptId), error: 'refused' });
        },
        failed: async receiptId => {
          const { requestId } = await prepare(receiptId);
          await store.claimPendingWorkflowRun(requestId);
          await store.failWorkflowRun(requestId, 'boom');
        },
        cancelled: async receiptId => store.cancelWorkflowRun((await prepare(receiptId)).requestId),
        completed: async receiptId => {
          const { requestId } = await prepare(receiptId);
          await store.claimPendingWorkflowRun(requestId);
          await store.completeWorkflowRun(requestId, { duration_ms: 1 });
        },
      };
      for (const [name, end] of Object.entries(ends)) {
        const runId = crypto.randomUUID();
        const { receiptId } = await accept(runId);
        await end(receiptId);
        expect(await openOf(runId), name).toBeUndefined();
        await expectWritten(runId);
      }
    });

    test('of several sent at once one is written, and a restart of another run is not held back', async () => {
      const [runId, other] = [crypto.randomUUID(), crypto.randomUUID()];
      // The PostgreSQL pool opens connections lazily, which would take the writes in turn.
      await Promise.all([1, 2, 3, 4].map(() => store.openRestarts([runId])));
      const sent = await Promise.all([1, 2, 3, 4].map(() => accept(runId)));
      const written = sent.filter(({ replay }) => !replay);
      expect(written).toHaveLength(1);
      expect(new Set(sent.map(({ receiptId }) => receiptId)).size).toBe(1);
      expect(await store.listStartReceipts()).toHaveLength(1);
      expect((await store.openRestarts([runId, other])).size).toBe(1);
      await expectWritten(other);
      expect([...(await store.openRestarts([runId, other])).keys()].sort()).toEqual(
        [runId, other].sort()
      );
      expect((await store.openRestarts([])).size).toBe(0);
    });
  });
}
