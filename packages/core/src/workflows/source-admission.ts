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
import { type DeliveryChecks, judgeDelivery, refusalText } from './binding-acceptance';

const log = createLogger('webhook-sources');

export interface SourceAdmissionStore extends DeliveryChecks {
  acceptReceipt: IWorkflowStore['acceptStartReceipt'];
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
  const { refusal } = await judgeDelivery(acceptance.receipt, acceptance.bindings, store);
  if (refusal !== null) {
    log.error({ sourceInstanceId, stage: 'run_as' }, 'webhook_source_failed');
    throw new SourceAcceptanceRefusedError(
      `Webhook source '${sourceInstanceId}': ${refusalText(refusal)}`
    );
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
