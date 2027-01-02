/**
 * Recording what an event source's plugin accepted: the one way in, for a delivery, an
 * observation (`source-plugins.ts`) and a kept message an operator retries
 * (`kept-message-retry.ts`), so a start passes the same checks however its event came.
 */
import { createLogger } from '@archon/paths';
import { SourceReceiptDigestConflictError } from '@archon/workflows/resource-start-store';
import { splitEventDerived } from '@archon/workflows/schemas/event-derived-intent';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { RefusedStartWithdrawnError } from '@archon/workflows/schemas/start-acceptance';
import type { IWorkflowStore } from '@archon/workflows/store';
import {
  type KeptSourceMessage,
  ObservationMetNoWaitError,
} from '@archon/workflows/webhook-source-plugin';
import {
  type BindingRefusal,
  type DeliveryChecks,
  judgeDelivery,
  refusalText,
} from './binding-acceptance';

const log = createLogger('webhook-sources');

export interface SourceAdmissionStore extends DeliveryChecks {
  acceptReceipt: IWorkflowStore['acceptStartReceipt'];
}

export type SourceAdmission =
  { outcome: 'conflict' } | { outcome: 'accepted'; receiptId: string; replay: boolean };

/** A check of the acceptance itself failed, so nothing was recorded. */
export class SourceAcceptanceRefusedError extends Error {}

type SourceBinding = SourceReceiptAcceptance['bindings'][number];

/**
 * `acceptance` with its `refused` bindings recorded as rejected instead of started, as a source
 * records an event it could not map. Each keeps its binding without the event's content, to name
 * its workflow and place it.
 */
function withRefusedUsers(
  { outcome: _outcome, bindings, evaluatedBindings = [], ...acceptance }: SourceReceiptAcceptance,
  refused: readonly { binding: SourceBinding; refusal: BindingRefusal }[]
): SourceReceiptAcceptance {
  const rest = {
    ...acceptance,
    evaluatedBindings: [
      ...evaluatedBindings,
      ...refused.map(({ binding, refusal }) => {
        const { wake: _wake, itemKey, ...intent } = splitEventDerived(binding).rest;
        return {
          bindingId: binding.bindingId,
          bindingRevision: binding.bindingRevision,
          status: 'rejected' as const,
          reason: refusalText(refusal),
          fault: { kind: 'run_as' as const, userId: binding.runAsUserId },
          ...(itemKey === undefined ? {} : { itemKey }),
          intent,
        };
      }),
    ],
  };
  const [first, ...more] = bindings.filter(
    binding => !refused.some(entry => entry.binding === binding)
  );
  return first === undefined
    ? { ...rest, outcome: 'unmatched', bindings: [] }
    : { ...rest, outcome: 'matched', bindings: [first, ...more] };
}

/**
 * Record one acceptance a source produced: the identity check, the run-as gate and the receipt,
 * where the store deduplicates the delivery, resolves wakes and keeps the verified message
 * `keep` when a binding refused it.
 *
 * `unknownUser` says what a binding with a run-as user this install does not know does. `record`,
 * for a delivery, which may never come again: it is recorded as refused, and the other bindings
 * start. `throw`, for an event that can be read again: nothing is recorded, so a later read or
 * retry starts it once the user is fixed.
 */
export async function admitSourceAcceptance(
  store: SourceAdmissionStore,
  sourceInstanceId: string,
  acceptance: SourceReceiptAcceptance,
  unknownUser: 'record' | 'throw',
  keep?: KeptSourceMessage
): Promise<SourceAdmission> {
  if (acceptance.receipt.sourceInstanceId !== sourceInstanceId) {
    log.error({ sourceInstanceId, stage: 'identity' }, 'webhook_source_failed');
    throw new SourceAcceptanceRefusedError(
      `Webhook source '${sourceInstanceId}' returned a receipt for another source`
    );
  }
  const { refused } = await judgeDelivery(acceptance.receipt, acceptance.bindings, store);
  const [first] = refused;
  if (first !== undefined && unknownUser === 'throw') {
    log.error({ sourceInstanceId, stage: 'run_as' }, 'webhook_source_failed');
    throw new SourceAcceptanceRefusedError(
      `Webhook source '${sourceInstanceId}': ${refusalText(first.refusal)}`
    );
  }
  const recorded = first === undefined ? acceptance : withRefusedUsers(acceptance, refused);
  try {
    return { outcome: 'accepted', ...(await store.acceptReceipt(recorded, keep)) };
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
