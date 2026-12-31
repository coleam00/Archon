/** How a refused start and its retries are linked: each retry's receipt names the one it retries. */
import type { TransactionQuery } from './resource-slots';

/**
 * The receipt that retries binding `b`'s refusal: one whose `retries` names `b`'s receipt and
 * which carries `b`'s binding. The retry's once-key admits at most one. One text for the
 * receipt reads (`retriedBy`), the refused-start listing, which lists a retried refusal as its
 * retry, and what decides whether a refused message is still needed (`kept-messages.ts`).
 */
export const retryingReceiptSql = `SELECT CAST(rr.id AS TEXT) FROM remote_agent_start_receipts rr
                          JOIN remote_agent_start_receipt_bindings rb ON rb.receipt_id = rr.id
                         WHERE rr.retries_receipt_id = b.receipt_id
                           AND rb.binding_id = b.binding_id`;

/** The first receipt of the retry chain `receiptId` is in: itself when it retries none. */
export async function firstReceiptOf(query: TransactionQuery, receiptId: string): Promise<string> {
  for (let first = receiptId; ; ) {
    const { rows } = await query<{ retries_receipt_id: string | null }>(
      'SELECT retries_receipt_id FROM remote_agent_start_receipts WHERE id = $1',
      [first]
    );
    const earlier = rows[0]?.retries_receipt_id ?? null;
    if (earlier === null) return first;
    first = earlier;
  }
}
