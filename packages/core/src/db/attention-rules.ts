/**
 * The memory of attention rules (`remote_agent_attention_rules`): one row per rule, written only
 * against the revision it was read at. A start is recorded with its rule's memory in the receipt's
 * own transaction (`moveAttentionRule`, called by `acceptStartReceipt`).
 */
import {
  attentionRuleEntrySchema,
  AttentionRuleMovedError,
  type AttentionRuleEntry,
  type AttentionStartGuard,
  type IAttentionRuleStore,
} from '@archon/workflows/schemas/attention-rule';
import type { SourceReceiptInput } from '@archon/workflows/schemas/resource-start';
import { z } from 'zod';
import { getDatabase } from './connection';
import type { TransactionQuery } from './resource-slots';
import { toIsoTimestamp } from './timestamps';

const entriesSchema = z.array(attentionRuleEntrySchema);

const stored = (entries: readonly AttentionRuleEntry[]): string => JSON.stringify(entries);

export const readAttentionRule: IAttentionRuleStore['readAttentionRule'] =
  async sourceInstanceId => {
    const { rows } = await getDatabase().query<{
      revision: number;
      since: string | Date;
      entries: string;
      last_receipt_id: string | null;
      last_started_at: string | Date | null;
    }>(
      `SELECT revision, since, entries, last_receipt_id, last_started_at
         FROM remote_agent_attention_rules WHERE source_instance_id = $1`,
      [sourceInstanceId]
    );
    const [row] = rows;
    if (row === undefined) return null;
    return {
      revision: row.revision,
      since: toIsoTimestamp(row.since),
      entries: entriesSchema.parse(JSON.parse(row.entries)),
      lastStart:
        row.last_receipt_id === null || row.last_started_at === null
          ? null
          : { receiptId: row.last_receipt_id, at: toIsoTimestamp(row.last_started_at) },
    };
  };

export const saveAttentionRule: IAttentionRuleStore['saveAttentionRule'] = async (
  sourceInstanceId,
  expectedRevision,
  { since, entries }
) => {
  const values = [sourceInstanceId, since, stored(entries)];
  const written =
    expectedRevision === null
      ? await getDatabase().query(
          `INSERT INTO remote_agent_attention_rules (source_instance_id, revision, since, entries)
           VALUES ($1, 1, $2, $3) ON CONFLICT (source_instance_id) DO NOTHING`,
          values
        )
      : await getDatabase().query(
          `UPDATE remote_agent_attention_rules SET revision = revision + 1, since = $2, entries = $3
            WHERE source_instance_id = $1 AND revision = $4`,
          [...values, expectedRevision]
        );
  return written.rowCount > 0;
};

/** Inside the transaction that records `receipt`: the rule's memory once that start is its latest. */
export async function moveAttentionRule(
  query: TransactionQuery,
  receipt: Pick<SourceReceiptInput, 'id' | 'sourceInstanceId' | 'receivedAt'>,
  { expectedRevision, entries }: AttentionStartGuard
): Promise<void> {
  const moved = await query(
    `UPDATE remote_agent_attention_rules
        SET revision = revision + 1, entries = $2, last_receipt_id = $3, last_started_at = $4
      WHERE source_instance_id = $1 AND revision = $5`,
    [receipt.sourceInstanceId, stored(entries), receipt.id, receipt.receivedAt, expectedRevision]
  );
  if (moved.rowCount === 0) throw new AttentionRuleMovedError(receipt.sourceInstanceId);
}
