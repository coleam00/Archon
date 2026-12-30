/**
 * Recording what an event source's plugin accepted: the one way in, for a delivery, an
 * observation (`source-plugins.ts`) and a kept message an operator retries
 * (`kept-message-retry.ts`), so a start passes the same checks however its event came.
 */
import { createLogger } from '@archon/paths';
import { SourceReceiptDigestConflictError } from '@archon/workflows/resource-start-store';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { RefusedStartWithdrawnError } from '@archon/workflows/schemas/start-acceptance';
import type { IWorkflowStore } from '@archon/workflows/store';
import {
  type KeptSourceMessage,
  ObservationMetNoWaitError,
} from '@archon/workflows/webhook-source-plugin';
import { bindingRefusal, type IsKnownUser, refusalText } from './binding-acceptance';

const log = createLogger('webhook-sources');

export interface SourceAdmissionStore {
  acceptReceipt: IWorkflowStore['acceptStartReceipt'];
  isKnownUser: IsKnownUser;
  hasDeliveryReceipt: (sourceInstanceId: string, deliveryId: string) => Promise<boolean>;
}

export type SourceAdmission =
  | { outcome: 'conflict' }
  | { outcome: 'accepted'; receiptId: string; replay: boolean };

/** A check of the acceptance itself failed, so nothing was recorded. */
export class SourceAcceptanceRefusedError extends Error {}

/**
 * Record one acceptance a source produced: the identity check, the run-as gate and the receipt,
 * where the store deduplicates the delivery, resolves wakes and keeps the verified message
 * `keep` when a binding refused it.
 */
export async function admitSourceAcceptance(
  store: SourceAdmissionStore,
  sourceInstanceId: string,
  acceptance: SourceReceiptAcceptance,
  keep?: KeptSourceMessage
): Promise<SourceAdmission> {
  if (acceptance.receipt.sourceInstanceId !== sourceInstanceId) {
    log.error({ sourceInstanceId, stage: 'identity' }, 'webhook_source_failed');
    throw new SourceAcceptanceRefusedError(
      `Webhook source '${sourceInstanceId}' returned a receipt for another source`
    );
  }
  // A redelivery keeps the binding snapshot of its first acceptance, so today's users
  // must not turn a recorded delivery into a failure; the store answers replay or
  // conflict for it. This lookup is the only run-as gate before persistence. It holds
  // because receipts are never deleted: retention would let a vanished receipt pass
  // here as an unvalidated first acceptance.
  const { deliveryId } = acceptance.receipt;
  const recorded =
    deliveryId !== null && (await store.hasDeliveryReceipt(sourceInstanceId, deliveryId));
  for (const binding of recorded ? [] : acceptance.bindings) {
    const refusal = await bindingRefusal(binding, store.isKnownUser);
    if (refusal !== null) {
      log.error({ sourceInstanceId, stage: 'run_as' }, 'webhook_source_failed');
      throw new SourceAcceptanceRefusedError(
        `Webhook source '${sourceInstanceId}': ${refusalText(refusal)}`
      );
    }
  }
  try {
    return { outcome: 'accepted', ...(await store.acceptReceipt(acceptance, keep)) };
  } catch (error) {
    // No persistence failure: nothing was recorded, and the caller decides what that means.
    if (error instanceof ObservationMetNoWaitError || error instanceof RefusedStartWithdrawnError)
      throw error;
    if (error instanceof SourceReceiptDigestConflictError) {
      log.warn(
        { sourceInstanceId, stage: 'persist', reason: 'delivery_conflict' },
        'webhook_source_rejected'
      );
      return { outcome: 'conflict' };
    }
    log.error({ err: error as Error, sourceInstanceId, stage: 'persist' }, 'webhook_source_failed');
    throw new Error(`Webhook source '${sourceInstanceId}' receipt persistence failed`, {
      cause: error,
    });
  }
}
