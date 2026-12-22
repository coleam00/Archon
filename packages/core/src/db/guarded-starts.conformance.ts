/**
 * Conformance for a guarded start on the SQL stores (`acceptStartReceiptIfUnmoved`), run by the SQLite
 * and PostgreSQL integration tests: a start recorded since the caller counted refuses the
 * write, and of two that counted the same number exactly one is recorded.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { ItemStartsMovedError } from '@archon/workflows/schemas/start-acceptance';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { Harness } from './item-asks.conformance';

const KEY = 'guarded-1';

/** A fire's receipt on `KEY`, named on the receipt or, as an event's is, on its binding. */
function receipt(on: 'receipt' | 'binding' = 'receipt'): SourceReceiptAcceptance {
  const id = randomUUID();
  return {
    receipt: {
      id,
      sourceInstanceId: 'orders',
      deliveryId: null,
      contentDigest: id,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
      ...(on === 'receipt' ? { itemKey: KEY } : {}),
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: 'order',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        resource: 'order',
        overlap: 'queue',
        launch: { cwd: '/c', workflowName: 'w', inputs: {}, isolation: { kind: 'in-place' } },
        ...(on === 'binding' ? { itemKey: KEY } : {}),
      },
    ],
  };
}

export function describeSqlGuardedStartConformance(makeHarness: () => Promise<Harness>): void {
  test.each(['receipt', 'binding'] as const)(
    'a start that names the item on its %s after the count refuses a guarded one, which writes nothing',
    async on => {
      const harness = await makeHarness();
      try {
        const { store } = harness;
        const seen = await store.countItemStartReceipts(KEY);
        await store.acceptStartReceipt(receipt(on));
        const late = receipt();
        await expect(store.acceptStartReceiptIfUnmoved(late, seen)).rejects.toBeInstanceOf(
          ItemStartsMovedError
        );
        expect(await store.getStartReceipt(late.receipt.id)).toBeNull();
        expect(await store.countItemStartReceipts(KEY)).toBe(seen + 1);
        await store.acceptStartReceiptIfUnmoved(late, seen + 1);
        expect(await store.getStartReceipt(late.receipt.id)).not.toBeNull();
      } finally {
        await harness.close();
      }
    }
  );

  test('of guarded starts written at once on one count, exactly one is recorded', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      // The PostgreSQL pool opens connections lazily, which would take the writes in turn.
      await Promise.all([1, 2, 3].map(() => store.countItemStartReceipts(KEY)));
      const settled = await Promise.allSettled(
        [receipt(), receipt(), receipt()].map(input => store.acceptStartReceiptIfUnmoved(input, 0))
      );
      expect(settled.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      for (const outcome of settled)
        if (outcome.status === 'rejected')
          expect(outcome.reason).toBeInstanceOf(ItemStartsMovedError);
      expect(await store.countItemStartReceipts(KEY)).toBe(1);
    } finally {
      await harness.close();
    }
  });
}
