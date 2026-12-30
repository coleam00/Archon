/**
 * The content of the messages a binding refused, kept so `archon trigger retry` can start them
 * once the binding is right: written, read and removed only here. A message is kept under its
 * first receipt, however often it is retried, from the write that refuses it until no binding
 * that refused it still needs it (`settleKeptMessages`). The content is the sender's: nothing
 * reads it but the retry, and nothing logs it.
 */
import {
  refusalRedelivers,
  storedBindingRefusalSchema,
} from '@archon/workflows/schemas/binding-refusal';
import type { KeptMessage } from '@archon/workflows/resource-start-store';
import type { KeptSourceMessage } from '@archon/workflows/webhook-source-plugin';
import { z } from 'zod';
import { getDatabase } from './connection';
import type { TransactionQuery } from './resource-slots';
import { firstReceiptOf, retryingReceiptSql } from './retry-chain';
import { parseStoredJson } from './stored-intent';
import { takeTurn } from './take-turn';
import { toIsoTimestamp } from './timestamps';

/** Keep `message`, which receipt `receiptId` records; one kept already stays as it is. */
export async function keepMessage(
  query: TransactionQuery,
  receiptId: string,
  { body, headers }: KeptSourceMessage
): Promise<void> {
  await query(
    `INSERT INTO remote_agent_kept_messages (receipt_id, body, headers)
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [await firstReceiptOf(query, receiptId), body, JSON.stringify(headers)]
  );
}

/** Whether the message first recorded as receipt `first` is still kept. */
async function isKept(query: TransactionQuery, first: string): Promise<boolean> {
  const sql = 'SELECT 1 FROM remote_agent_kept_messages WHERE receipt_id = $1';
  return (await query(sql, [first])).rows.length > 0;
}

/** Whether the message of receipt `receiptId`, or of the one it retries, is still kept. */
export async function isMessageKept(query: TransactionQuery, receiptId: string): Promise<boolean> {
  return isKept(query, await firstReceiptOf(query, receiptId));
}

/** The first receipts of every message kept now. */
export async function keptMessageReceipts(query: TransactionQuery): Promise<ReadonlySet<string>> {
  const { rows } = await query<{ receipt_id: string }>(
    'SELECT receipt_id FROM remote_agent_kept_messages'
  );
  return new Set(rows.map(row => String(row.receipt_id)));
}

/** See `IStartWithdrawalStore.keptMessage`. */
export async function keptMessage(receiptId: string): Promise<KeptMessage | null> {
  const db = getDatabase();
  const query: TransactionQuery = (sql, params) => db.query(sql, params);
  const { rows } = await query<{
    id: string;
    source_instance_id: string;
    delivery_id: string | null;
    content_digest: string;
    received_at: string | Date;
    body: string;
    headers: string;
  }>(
    `SELECT r.id, r.source_instance_id, r.delivery_id, r.content_digest, r.received_at,
              k.body, k.headers
         FROM remote_agent_kept_messages k
         JOIN remote_agent_start_receipts r ON r.id = k.receipt_id
        WHERE k.receipt_id = $1`,
    [await firstReceiptOf(query, receiptId)]
  );
  const [row] = rows;
  if (row === undefined) return null;
  return {
    receiptId: String(row.id),
    sourceInstanceId: row.source_instance_id,
    deliveryId: row.delivery_id,
    contentDigest: row.content_digest,
    request: {
      body: row.body,
      headers: z.record(z.string(), z.string()).parse(parseStoredJson(row.headers)),
      receivedAt: toIsoTimestamp(row.received_at),
    },
  };
}

/**
 * Remove the content no refusal needs any more: of the message receipt `receiptId` belongs to,
 * inside the write that retried or withdrew one of its refusals, or of every kept message. The
 * whole table is the scheduled cleanup's, for what an older binary, which removes nothing,
 * started or withdrew. A message is needed while a binding of its first receipt, or of a retry
 * of it, is refused so that the message starts it (`refusalRedelivers`) and is not retried.
 *
 * Two bindings of one message settle in turns: apart, each would still see the other's refusal
 * open. The turn is the last lock its transaction takes. The sweep needs none, since a message
 * no refusal needs is never needed again.
 */
export async function settleKeptMessages(
  query: TransactionQuery,
  receiptId?: string
): Promise<void> {
  let kept: ReadonlySet<string>;
  if (receiptId === undefined) kept = await keptMessageReceipts(query);
  else {
    const first = await firstReceiptOf(query, receiptId);
    if (!(await isKept(query, first))) return;
    await takeTurn(query, ['kept-message', first]);
    kept = new Set([first]);
  }
  if (kept.size === 0) return;
  const { rows } = await query<{ kept_id: string; refusal: unknown }>(
    `WITH RECURSIVE chain(kept_id, id) AS (
       SELECT receipt_id, receipt_id FROM remote_agent_kept_messages
        ${receiptId === undefined ? '' : 'WHERE receipt_id = $1'}
       UNION ALL
       SELECT chain.kept_id, r.id
         FROM chain JOIN remote_agent_start_receipts r ON r.retries_receipt_id = chain.id)
     SELECT chain.kept_id, b.refusal
       FROM chain JOIN remote_agent_start_receipt_bindings b ON b.receipt_id = chain.id
      WHERE b.preparation_status = 'rejected' AND b.refusal IS NOT NULL
        AND NOT EXISTS (${retryingReceiptSql})`,
    receiptId === undefined ? [] : [...kept]
  );
  const needed = new Set(
    rows.flatMap(({ kept_id, refusal }) => {
      const read = storedBindingRefusalSchema.safeParse(parseStoredJson(refusal));
      // One that does not read may still need its message.
      return !read.success || refusalRedelivers(read.data) ? [String(kept_id)] : [];
    })
  );
  for (const id of kept)
    if (!needed.has(id))
      await query('DELETE FROM remote_agent_kept_messages WHERE receipt_id = $1', [id]);
}

/** `settleKeptMessages` over every kept message, for the scheduled cleanup. */
export async function sweepKeptMessages(): Promise<void> {
  await getDatabase().withTransaction(query => settleKeptMessages(query));
}
