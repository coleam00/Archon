/**
 * The one write that withdraws the start of a binding: a person withdraws it
 * (`withdrawn-starts.ts`), or the failure a refused restart was to repair ends
 * (`item-failures.ts`).
 */
import type { BindingWithdrawal } from '@archon/workflows/resource-start-store';
import { CLAIMABLE_START_BINDING_STATUSES } from '@archon/workflows/schemas/resource-start';
import { getDialect } from './connection';
import { answererColumns } from './item-act';
import { dropAnsweredRefusal } from './item-stops';
import type { TransactionQuery } from './resource-slots';
import { retryingReceiptSql } from './retry-chain';
import { sqlInList } from './sql-in-list';

/**
 * Withdraw the binding, in the caller's transaction, and take a refused one off its causing run's
 * stop. A refused one is withdrawn after its turn (`takeRefusedStartTurn`), and before its causing
 * run's failure ends, since only the stop of an open failure changes (`refusalStopRun`). A null
 * `act` names nobody: the end of the failure withdrew it.
 */
export async function closeWithdrawnBinding(
  query: TransactionQuery,
  {
    receiptId,
    bindingId,
    from,
    act,
  }: Omit<BindingWithdrawal, 'act'> & { act: BindingWithdrawal['act'] | null }
): Promise<boolean> {
  const now = getDialect().now();
  const params: unknown[] = [
    receiptId,
    bindingId,
    act?.via ?? null,
    ...(act === null ? [null, null, null] : answererColumns(act)),
    act?.fromRun?.runId ?? null,
    act?.fromRun?.nodePath ?? null,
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
