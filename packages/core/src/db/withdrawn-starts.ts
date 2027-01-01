/**
 * Withdrawing a start that has not run, and the withdrawn starts on an item as its read lists
 * them. One withdrawn unprepared or refused is recorded only on its binding, and one withdrawn
 * from the queue on its request. A queued start its drain sent back to preparation is
 * neither: that request is detached from its receipt. A refused restart is also recorded as
 * withdrawn, with nobody named, when the failure it was to repair ends (`item-failures.ts`).
 */
import type {
  BindingWithdrawal,
  IStartWithdrawalStore,
  QueuedWithdrawal,
  ResourceStartRequestInspection,
} from '@archon/workflows/resource-start-store';
import type { WithdrawnItemStart } from '@archon/workflows/schemas/item-held-start';
import {
  CLAIMABLE_START_BINDING_STATUSES,
  readResourceStartOrigin,
} from '@archon/workflows/schemas/resource-start';
import type { StartPlace } from '../workflows/start-project';
import { getDatabase, getDialect } from './connection';
import { heldIntent } from './install-hold';
import { answererColumns } from './item-act';
import { dropAnsweredRefusal } from './item-stops';
import { getItem } from './items';
import { keptMessage, settleKeptMessages } from './kept-messages';
import { isNotAUuid } from './not-a-uuid';
import { refusedMessagesUpTo } from './refused-starts';
import type { TransactionQuery } from './resource-slots';
import { retryingReceiptSql } from './retry-chain';
import { sqlInList } from './sql-in-list';
import { takeRefusedStartTurn } from './take-turn';
import { storedWorkflowName } from './stored-intent';
import { toIsoTimestamp } from './timestamps';
import { readableLaunch } from './unreadable-queue';

async function withdrawQueuedResourceStart(id: string): Promise<QueuedWithdrawal | null> {
  try {
    return await getDatabase().withTransaction(async query => {
      const updated = await query(
        "UPDATE remote_agent_resource_start_requests SET status = 'withdrawn' WHERE id = $1 AND status = 'queued'",
        [id]
      );
      const { rows } = await query<{
        launch: unknown;
        status: ResourceStartRequestInspection['status'];
      }>('SELECT launch, status FROM remote_agent_resource_start_requests WHERE id = $1', [id]);
      if (!rows[0]) return null;
      const launch = readableLaunch(rows[0].launch);
      return updated.rowCount === 1
        ? { launch }
        : {
            status: rows[0].status,
            origin: readResourceStartOrigin(launch?.run.metadata) ?? null,
          };
    });
  } catch (error) {
    if (isNotAUuid(error)) return null;
    throw error;
  }
}

/**
 * See `IStartWithdrawalStore.withdrawStartBinding`. The binding's status becomes `complete`: the
 * column's CHECK admits no new value, and `complete` is the one status no binary, this or an
 * older one, claims, owes, refuses, lists as refused or retries. `withdrawn_at` is what says the
 * start was withdrawn. A refused start keeps its refusal and its error; the entry its causing
 * run's stop shows goes, as when it is retried, and so does the kept content of its message when
 * no other binding needs it.
 */
async function withdrawStartBinding({
  receiptId,
  bindingId,
  from,
  act,
}: BindingWithdrawal): Promise<boolean> {
  return getDatabase().withTransaction(async query => {
    if (from === 'refused') await takeRefusedStartTurn(query, { receiptId, bindingId });
    const withdrawn = await closeWithdrawnBinding(query, { receiptId, bindingId, from, act });
    if (withdrawn && from === 'refused') await settleKeptMessages(query, receiptId);
    return withdrawn;
  });
}

/**
 * The write that withdraws a binding, in the caller's transaction; for a refused one, after its
 * turn (`takeRefusedStartTurn`).
 */
async function closeWithdrawnBinding(
  query: TransactionQuery,
  { receiptId, bindingId, from, act }: BindingWithdrawal
): Promise<boolean> {
  const now = getDialect().now();
  const params: unknown[] = [
    receiptId,
    bindingId,
    act.via,
    ...answererColumns(act),
    act.fromRun?.runId ?? null,
    act.fromRun?.nodePath ?? null,
  ];
  const [cleared, inPhase] =
    from === 'refused'
      ? ['', `b.preparation_status = 'rejected' AND NOT EXISTS (${retryingReceiptSql})`]
      : [
          ', preparation_error = NULL',
          `b.preparation_status IN (${sqlInList(params, CLAIMABLE_START_BINDING_STATUSES)})`,
        ];
  const withdrawn = await query(
    `UPDATE remote_agent_start_receipt_bindings AS b
        SET preparation_status = 'complete', withdrawn_at = ${now}, withdrawn_via = $3,
            withdrawn_by_declared = $4, withdrawn_by_user_id = $5, withdrawn_by_proof = $6,
            withdrawn_from_run_id = $7, withdrawn_from_node_path = $8,
            preparation_owner = NULL, preparation_process = NULL${cleared}, updated_at = ${now}
      WHERE b.receipt_id = $1 AND b.binding_id = $2 AND ${inPhase}`,
    params
  );
  if (withdrawn.rowCount !== 1) return false;
  if (from === 'refused') await dropAnsweredRefusal(query, { receiptId, bindingId });
  return true;
}

interface WithdrawnRow {
  start_id: string | null;
  receipt_id: string;
  binding_id: string;
  received_at: string | Date;
}

/** Exported for the index test. */
export const withdrawnBindingsSql = `SELECT CAST(b.receipt_id AS TEXT) AS receipt_id, b.binding_id, b.start_id, b.codebase_id, b.intent, r.received_at
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
      WHERE b.withdrawn_at IS NOT NULL AND COALESCE(b.item_key, r.item_key) = $1`;

/**
 * The withdrawn starts on item `itemId`, oldest first. One its binding records names only a key, so
 * `projectKeyOf` says which project it was in (null when it has none), as for a held one.
 */
async function listWithdrawnItemStarts(
  itemId: string,
  projectKeyOf: (place: StartPlace) => Promise<string | null>
): Promise<WithdrawnItemStart[]> {
  const item = await getItem(itemId);
  if (!item) return [];
  const db = getDatabase();
  const onBindings = await db.query<WithdrawnRow & { intent: unknown; codebase_id: string | null }>(
    withdrawnBindingsSql,
    [item.key]
  );
  const queued = await db.query<WithdrawnRow & { launch: unknown }>(
    `SELECT CAST(q.id AS TEXT) AS start_id, CAST(q.receipt_id AS TEXT) AS receipt_id, q.binding_id, q.launch, r.received_at
       FROM remote_agent_resource_start_requests q
       JOIN remote_agent_start_receipts r ON r.id = q.receipt_id
      WHERE q.item_id = $1 AND q.status = 'withdrawn'`,
    [item.id]
  );
  const listed = (row: WithdrawnRow, workflow: string | null): WithdrawnItemStart => ({
    startId: row.start_id,
    receiptId: row.receipt_id,
    bindingId: row.binding_id,
    workflow,
    receivedAt: toIsoTimestamp(row.received_at),
  });
  const withdrawn = queued.rows.map(row => listed(row, storedWorkflowName(row.launch)));
  for (const row of onBindings.rows) {
    const intent = heldIntent(row.intent);
    const place = { codebaseId: row.codebase_id, cwd: intent?.cwd ?? null };
    if ((await projectKeyOf(place)) === item.projectKey)
      withdrawn.push(listed(row, intent?.workflow ?? null));
  }
  return withdrawn.sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
}

export const createStartWithdrawals = (
  projectKeyOf: (place: StartPlace) => Promise<string | null>
): IStartWithdrawalStore => ({
  withdrawQueuedResourceStart,
  withdrawStartBinding,
  refusedMessagesUpTo,
  keptMessage,
  listWithdrawnItemStarts: itemId => listWithdrawnItemStarts(itemId, projectKeyOf),
});
