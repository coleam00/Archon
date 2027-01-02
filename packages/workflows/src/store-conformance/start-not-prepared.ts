/** The reason a start put back after a fault keeps (`IResourceStartStore.listStartsNotPrepared`). */
import { beforeEach, describe, expect, test } from 'bun:test';
import { resourceStartFixtures } from '../resource-start-conformance';
import type { IWorkflowStore } from '../store';
import type { WorkflowStoreHarness } from '../store-conformance';
import { CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID, OPERATOR_ACT } from './fixtures';

export function describeStartNotPreparedConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('a start put back after a fault', () => {
    let store: IWorkflowStore;
    beforeEach(() => {
      store = getHarness().store;
    });
    const { launch } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);

    /** An accepted start, claimed and put back at will. */
    async function accepted() {
      const receivedAt = new Date().toISOString();
      const start = { receiptId: crypto.randomUUID(), bindingId: 'binding' };
      const owner = { ...start, ownerId: 'owner' };
      await store.acceptStartReceipt({
        receipt: {
          id: start.receiptId,
          sourceInstanceId: 'source',
          deliveryId: null,
          contentDigest: 'digest',
          receivedAt,
          occurredAt: null,
          sourceActor: null,
        },
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'binding',
            bindingRevision: 'v1',
            hostId: 'host',
            runAsUserId: 'operator',
            resource: 'resource',
            overlap: 'queue',
            launch: {
              cwd: '/conformance',
              workflowName: 'conformance',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
          },
        ],
      });
      const receipt = await store.getStartReceipt(start.receiptId);
      const startId = receipt?.bindings[0]?.startId ?? null;
      return {
        start,
        owner,
        listed: (reason: string) => ({
          startId,
          ...start,
          hostId: 'host',
          workflow: 'conformance',
          reason,
          receivedAt,
        }),
        putBack: async (problem?: string) => {
          expect(await store.claimStartBindingPreparation(owner)).toBe(true);
          expect(await store.resetStartBindingPreparation({ ...owner, problem })).toBe(true);
        },
        error: async () => (await store.getStartReceipt(start.receiptId))?.bindings[0]?.error,
      };
    }

    test('keeps the reason and is listed until a later try gets past it', async () => {
      const { owner, listed, putBack, error } = await accepted();
      expect(await store.listStartsNotPrepared()).toEqual([]);
      await putBack('EBUSY');
      expect(await store.listStartsNotPrepared()).toEqual([listed('EBUSY')]);
      await putBack();
      expect(await error()).toBeNull();
      expect(await store.listStartsNotPrepared()).toEqual([]);

      // While it is tried again it still says what stopped the last try.
      await putBack('EBUSY');
      expect(await store.claimStartBindingPreparation(owner)).toBe(true);
      expect(await error()).toBe('EBUSY');
      expect(await store.listStartsNotPrepared()).toEqual([]);
      const prepared = await store.completeStartBindingPreparation({ ...owner, launch: launch() });
      expect(prepared).toMatchObject({ status: 'admitted' });
      expect(await error()).toBeNull();
    });

    test('waits for its time to be prepared again, and is listed once nobody did so in time', async () => {
      const { start, owner, listed } = await accepted();
      const minutes = (from: number) => new Date(Date.now() + from * 60_000).toISOString();
      const retryIn = async () =>
        (await store.getStartReceipt(start.receiptId))?.bindings[0]?.retry;
      const putBackUntil = async (at: string) => {
        const retry = { attempts: 2, at };
        const put = { ...owner, problem: 'EBUSY', retry };
        expect(await store.claimStartBindingPreparation(owner)).toBe(true);
        expect(await store.resetStartBindingPreparation(put)).toBe(true);
        expect(await retryIn()).toEqual(retry);
      };

      // Due, and long past its time with nobody having prepared it.
      await putBackUntil(minutes(-1));
      expect(await store.listStartsNotPrepared()).toEqual([]);
      await putBackUntil(minutes(-60));
      expect(await store.listStartsNotPrepared()).toEqual([listed('EBUSY')]);
      // A put-back without a time lets the next claim take it at once.
      expect(await store.claimStartBindingPreparation(owner)).toBe(true);
      expect(await store.resetStartBindingPreparation(owner)).toBe(true);
      expect(await retryIn()).toBeNull();

      await putBackUntil(minutes(60));
      expect(await store.claimStartBindingPreparation(owner)).toBe(false);
      expect(await store.listStartsNotPrepared()).toEqual([]);
    });

    test('is listed no more once it is withdrawn or refused', async () => {
      const [withdrawn, refused] = [await accepted(), await accepted()];
      for (const { putBack } of [withdrawn, refused]) await putBack('EBUSY');
      expect(await store.listStartsNotPrepared()).toHaveLength(2);
      const withdrawal = { ...withdrawn.start, from: 'unprepared', act: OPERATOR_ACT } as const;
      expect(await store.withdrawStartBinding(withdrawal)).toBe(true);
      expect(await withdrawn.error()).toBeNull();
      expect(await store.claimStartBindingPreparation(refused.owner)).toBe(true);
      await store.failStartBindingPreparation({ ...refused.owner, error: 'rejected' });
      expect(await refused.error()).toBe('rejected');
      expect(await store.listStartsNotPrepared()).toEqual([]);
    });
  });
}
