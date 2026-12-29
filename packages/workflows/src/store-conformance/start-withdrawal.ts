/** Withdrawing a start its binding records (`IStartWithdrawalStore.withdrawStartBinding`). */
import { beforeEach, describe, expect, test } from 'bun:test';
import type {
  ResourceStartBindingIntent,
  SourceReceiptAcceptance,
} from '../schemas/resource-start';
import { RefusedStartWithdrawnError } from '../schemas/start-acceptance';
import type { IWorkflowStore } from '../store';
import type { WorkflowStoreHarness } from '../store-conformance';
import { OPERATOR_ACT } from './fixtures';

export function describeStartWithdrawalConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('withdrawing a start its binding records', () => {
    let store: IWorkflowStore;
    beforeEach(() => {
      store = getHarness().store;
    });
    const binding: ResourceStartBindingIntent = {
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
    };
    const acceptance = (): SourceReceiptAcceptance => ({
      receipt: {
        id: crypto.randomUUID(),
        sourceInstanceId: 'source',
        deliveryId: null,
        contentDigest: 'digest',
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: null,
      },
      outcome: 'matched',
      bindings: [binding],
    });

    test('an unprepared start is withdrawn once, and a claimed one stays with its owner', async () => {
      const [withdrawn, claimed] = [acceptance(), acceptance()];
      for (const input of [withdrawn, claimed]) await store.acceptStartReceipt(input);
      const start = { receiptId: withdrawn.receipt.id, bindingId: binding.bindingId };
      expect(
        await store.withdrawStartBinding({ ...start, from: 'unprepared', act: OPERATOR_ACT })
      ).toBe(true);
      expect(
        await store.withdrawStartBinding({ ...start, from: 'unprepared', act: OPERATOR_ACT })
      ).toBe(false);
      expect(await store.claimStartBindingPreparation({ ...start, ownerId: 'late' })).toBe(false);
      expect(await store.getStartReceipt(start.receiptId)).toMatchObject({
        bindings: [{ status: 'complete', withdrawn: true, ownerId: null, disposition: null }],
      });
      const taken = { receiptId: claimed.receipt.id, bindingId: binding.bindingId };
      expect(await store.claimStartBindingPreparation({ ...taken, ownerId: 'owner' })).toBe(true);
      expect(
        await store.withdrawStartBinding({ ...taken, from: 'unprepared', act: OPERATOR_ACT })
      ).toBe(false);
      expect(await store.getStartReceipt(taken.receiptId)).toMatchObject({
        bindings: [{ status: 'preparing', withdrawn: false, ownerId: 'owner' }],
      });
      expect(await store.listPendingStartBindings({ hostId: 'host' })).toEqual([]);
      expect(await store.getStartReceipt('not-a-uuid')).toBeNull();
    });
    /** A start preparation refused, and the retry of it as its next receipt. */
    async function refusedStart() {
      const input = acceptance();
      await store.acceptStartReceipt(input);
      const refused = { receiptId: input.receipt.id, bindingId: binding.bindingId };
      await store.claimStartBindingPreparation({ ...refused, ownerId: 'owner' });
      await store.failStartBindingPreparation({
        ...refused,
        ownerId: 'owner',
        error: 'launch_preparation_failed',
        refusal: 'no_default_provider',
      });
      const retry = acceptance();
      retry.receipt.deliveryId = `${refused.receiptId}:${refused.bindingId}`;
      retry.receipt.retries = refused.receiptId;
      return { refused, retry };
    }
    test('a refused start is withdrawn once, keeps its refusal and who withdrew it, and is not retried', async () => {
      const { refused, retry } = await refusedStart();
      const withdraw = (from: 'unprepared' | 'refused') =>
        store.withdrawStartBinding({ ...refused, from, act: OPERATOR_ACT });
      expect(await withdraw('unprepared')).toBe(false);
      expect(await withdraw('refused')).toBe(true);
      expect(await withdraw('refused')).toBe(false);
      expect(await store.getStartReceipt(refused.receiptId)).toMatchObject({
        bindings: [
          {
            status: 'complete',
            withdrawn: true,
            withdrawal: { ...OPERATOR_ACT, at: expect.any(String) },
            error: 'launch_preparation_failed',
            refusal: { reason: 'no_default_provider' },
          },
        ],
      });
      await expect(store.acceptStartReceipt(retry)).rejects.toThrow(RefusedStartWithdrawnError);
      expect(await store.getStartReceipt(retry.receipt.id)).toBeNull();
    });
    test('of a retry and a withdrawal of one refused start at once, exactly one takes effect', async () => {
      const { refused, retry } = await refusedStart();
      const [retried, withdrawn] = await Promise.all([
        store.acceptStartReceipt(retry).then(
          () => true,
          (error: unknown) => {
            if (error instanceof RefusedStartWithdrawnError) return false;
            throw error;
          }
        ),
        store.withdrawStartBinding({ ...refused, from: 'refused', act: OPERATOR_ACT }),
      ]);
      expect(retried).toBe(!withdrawn);
      expect((await store.getStartReceipt(retry.receipt.id)) !== null).toBe(retried);
      expect((await store.getStartReceipt(refused.receiptId))?.bindings).toMatchObject([
        { status: withdrawn ? 'complete' : 'rejected', withdrawn },
      ]);
    });
    test('a refused start that was retried is not withdrawn', async () => {
      const { refused, retry } = await refusedStart();
      await store.acceptStartReceipt(retry);
      expect(
        await store.withdrawStartBinding({ ...refused, from: 'refused', act: OPERATOR_ACT })
      ).toBe(false);
    });
  });
}
