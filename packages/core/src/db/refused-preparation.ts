/**
 * A binding preparation that failed: the binding is marked `rejected`, which is terminal, so no
 * host prepares it again by itself. A rejection with a `refusal` is also recorded on the stop
 * of the run whose end or settled asks caused the start (`recordRefusedStartStop`), in the
 * same transaction, so that run, the item read and attention show the refused start.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { ZodError } from 'zod';
import {
  type BindingRefusal,
  refusedStartRetryable,
  rejectedPreparationRefusal,
} from '@archon/workflows/schemas/binding-refusal';
import type { IResourceStartStore } from '@archon/workflows/resource-start-store';
import { startBindingPreparationStatusSchema } from '@archon/workflows/schemas/resource-start';
import type { StoppedRefusal } from '@archon/workflows/schemas/run-metadata';
import { getDatabase, getDialect } from './connection';
import { recordRefusedStartStop } from './item-stops';
import { recordRefusalFacts } from './refused-starts';
import type { TransactionQuery as Query } from './resource-slots';
import { getLog } from './workflow-run-shared';
import { parseStoredJson, parseStoredResourceStartIntent } from './stored-intent';

type FailedPreparation = Parameters<IResourceStartStore['failStartBindingPreparation']>[0];

/** See `IResourceStartStore.failStartBindingPreparation`. */
export async function failStartBindingPreparation(input: FailedPreparation): Promise<boolean> {
  const { refusal } = input;
  if (refusal === undefined) {
    const db = getDatabase();
    return markRejected((sql, params) => db.query(sql, params), input);
  }
  return getDatabase().withTransaction(async query => {
    if (!(await markRejected(query, input))) return false;
    await recordRefusalFacts(query, input);
    const row = (
      await query<{ intent: unknown }>(
        'SELECT intent FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1 AND binding_id = $2',
        [input.receiptId, input.bindingId]
      )
    ).rows[0];
    // A malformed receipt still rolls the rejection back, as it did before the fallback.
    const intent = parseStoredJson(row?.intent);
    let workflow: string;
    try {
      workflow = parseStoredResourceStartIntent(intent).launch.workflowName;
    } catch (error) {
      if (!(error instanceof ZodError)) throw error;
      // The rejection stands; only the stop that would show it on the item is lost.
      getLog().error(
        { receiptId: input.receiptId, bindingId: input.bindingId },
        'resource_start.refusal_stop_unreadable_intent'
      );
      tellOperator(
        `The start of receipt ${input.receiptId}, binding ${input.bindingId}, was refused, but its item does not show that: the stored start could not be read.`
      );
      return true;
    }
    const { receiptId, bindingId } = input;
    await recordRefusedStartStop(query, receiptId, {
      refused: {
        receiptId,
        bindingId,
        workflow,
        reason: refusal,
        refusedAt: new Date().toISOString(),
        retryable: refusedStartRetryable(intent, { reason: refusal }),
        ...refusalDetail(input),
      },
    });
    return true;
  });
}

async function markRejected(query: Query, input: FailedPreparation): Promise<boolean> {
  const result = await query(
    `UPDATE remote_agent_start_receipt_bindings SET preparation_status = $4, preparation_error = $5, forge_refusal = $6, refusal = $7, codebase_id = COALESCE($8, codebase_id), updated_at = ${getDialect().now()}
      WHERE receipt_id = $1 AND binding_id = $2 AND preparation_status = 'preparing' AND preparation_owner = $3`,
    [
      input.receiptId,
      input.bindingId,
      input.ownerId,
      startBindingPreparationStatusSchema.enum.rejected,
      input.error,
      input.forgeRefusal ? JSON.stringify(input.forgeRefusal) : null,
      refusalColumn(rejectedPreparationRefusal(input)),
      input.codebaseId ?? null,
    ]
  );
  return result.rowCount === 1;
}

/** A refusal as its column holds it, or SQL NULL for none. */
export function refusalColumn(refusal: BindingRefusal | undefined): string | null {
  return refusal === undefined ? null : JSON.stringify(refusal);
}

/**
 * What a refusal names beside its reason, on the binding row and the stop alike: the setting
 * of a `file_setting_missing` refusal, who held a refused checkout, what failed (`problem`),
 * and the binding's own report when it cannot start. The required `inputs` stay on the row:
 * its `problem` names them too.
 */
function refusalDetail({
  fileSetting,
  checkoutHeld,
  problem,
  binding,
}: FailedPreparation): Pick<
  StoppedRefusal,
  'fileSetting' | 'checkoutHeld' | 'problem' | 'binding'
> {
  return {
    ...(fileSetting === undefined ? {} : { fileSetting }),
    ...(checkoutHeld === undefined ? {} : { checkoutHeld }),
    ...(problem === undefined ? {} : { problem }),
    ...(binding === undefined ? {} : { binding }),
  };
}
