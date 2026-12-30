/**
 * Conformance for the content kept of a message its rules refused (`kept-messages.ts`), run by
 * the SQLite and PostgreSQL integration tests: kept with the receipt that refuses it, under the
 * first receipt of its retries, and removed by the write that settles its last refusal.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type {
  ResourceStartBindingIntent,
  SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import type { Harness } from './item-asks.conformance';
import { keptMessageReceipts } from './kept-messages';

const MESSAGE = { body: '{"note":"x"}', headers: { 'webhook-id': 'm-1' } };

export function describeKeptMessageConformance(makeHarness: () => Promise<Harness>): void {
  async function withHarness(body: (harness: Harness) => Promise<void>): Promise<void> {
    const harness = await makeHarness();
    try {
      await body(harness);
    } finally {
      await harness.close();
    }
  }

  const receipt = (retries?: string) => {
    const id = randomUUID();
    return {
      id,
      sourceInstanceId: 'pager',
      deliveryId: id,
      contentDigest: id,
      receivedAt: '2026-01-01T00:00:00.000Z',
      occurredAt: null,
      sourceActor: null,
      ...(retries === undefined ? {} : { retries }),
    };
  };

  /** A message every rule in `bindingIds` refused, or its retry refused again; its receipt. */
  async function refused(
    { store }: Harness,
    bindingIds: string[],
    { retries, keep }: { retries?: string; keep?: typeof MESSAGE } = {}
  ): Promise<string> {
    const acceptance: SourceReceiptAcceptance = {
      receipt: receipt(retries),
      outcome: 'unmatched',
      bindings: [],
      evaluatedBindings: bindingIds.map(bindingId => ({
        bindingId,
        bindingRevision: 'r',
        status: 'rejected',
        reason: 'did not fit',
        fault: { kind: 'unnamed' },
      })),
    };
    return (await store.acceptStartReceipt(acceptance, keep)).receiptId;
  }

  /** Rule `bindingId` starts the message `retries` recorded. */
  async function started({ store }: Harness, bindingId: string, retries: string): Promise<void> {
    const start: ResourceStartBindingIntent = {
      bindingId,
      bindingRevision: 'r',
      hostId: 'host',
      runAsUserId: 'user',
      resource: 'r',
      overlap: 'queue',
      launch: { cwd: '/nowhere', workflowName: 'w', inputs: {}, isolation: { kind: 'in-place' } },
    };
    await store.acceptStartReceipt({
      receipt: receipt(retries),
      outcome: 'matched',
      bindings: [start],
    });
  }

  const withdrawn = ({ store }: Harness, receiptId: string, bindingId: string) =>
    store.withdrawStartBinding({
      receiptId,
      bindingId,
      from: 'refused',
      act: { via: 'cli', by: null, byProof: null, fromRun: null },
    });

  const kept = async ({ db }: Harness) => [...(await keptMessageReceipts(db.query.bind(db)))];

  test('a refused message is read by any receipt of it until every rule that refused it started or dropped it', () =>
    withHarness(async harness => {
      const first = await refused(harness, ['a', 'b'], { keep: MESSAGE });
      const again = await refused(harness, ['a'], { retries: first });
      const read = await harness.store.keptMessage(again);
      expect(read).toEqual({
        receiptId: first,
        sourceInstanceId: 'pager',
        deliveryId: first,
        contentDigest: first,
        request: { ...MESSAGE, receivedAt: '2026-01-01T00:00:00.000Z' },
      });
      const inspected = await harness.store.getStartReceipt(again);
      expect(inspected?.bindings).toMatchObject([{ messageKept: true }]);
      expect(await harness.store.listRefusedStarts()).toMatchObject([
        { bindingId: expect.any(String), retryable: true, messages: { count: 1, kept: 1 } },
        { bindingId: expect.any(String), retryable: true, messages: { count: 1, kept: 1 } },
      ]);

      await started(harness, 'a', again);
      expect(await kept(harness)).toEqual([first]);
      expect(await withdrawn(harness, first, 'b')).toBe(true);
      expect(await kept(harness)).toEqual([]);
      expect(await harness.store.keptMessage(again)).toBeNull();
      // The record that recognises a repeated delivery stays.
      expect(await harness.store.hasStartReceiptForDelivery('pager', first)).toBe(true);
    }));

  test('a message that is not refused, or that no write kept, holds nothing; a resend refused again keeps it', () =>
    withHarness(async harness => {
      const first = await refused(harness, ['a']);
      expect(await harness.store.keptMessage(first)).toBeNull();
      expect(await harness.store.listRefusedStarts()).toMatchObject([
        { retryable: false, messages: { count: 1, kept: 0 } },
      ]);
      await harness.store.acceptStartReceipt(
        { receipt: receipt(), outcome: 'unmatched', bindings: [] },
        MESSAGE
      );
      expect(await kept(harness)).toEqual([]);
      await refused(harness, ['a'], { retries: first, keep: MESSAGE });
      expect(await kept(harness)).toEqual([first]);
    }));

  test('two rules settled at once leave no content', () =>
    withHarness(async harness => {
      for (let round = 0; round < 8; round += 1) {
        const first = await refused(harness, ['a', 'b'], { keep: MESSAGE });
        await Promise.all([started(harness, 'a', first), withdrawn(harness, first, 'b')]);
      }
      expect(await kept(harness)).toEqual([]);
    }));
}
