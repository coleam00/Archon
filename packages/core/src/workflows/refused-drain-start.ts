/**
 * A refused start, such as one a drain refused, read back from its binding: the refusal the
 * binding records is the fact, never the error its preparation threw, which may mean no refusal
 * was recorded.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import { refusedStartFields, type RefusedStartFields } from '@archon/workflows/refused-start';
import type {
  IResourceStartStore,
  StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import {
  refusalStandsAlone,
  refusedStartRetryable,
} from '@archon/workflows/schemas/binding-refusal';
import { startCause } from '@archon/workflows/schemas/resource-start';

const log = createLogger('refused-drain-start');

interface StartBinding {
  receiptId: string;
  bindingId: string;
}

/** Start `bindingId` of `receipt` as its binding records its refusal, or undefined without one. */
export function refusedStartOf(
  receipt: StartReceiptInspection | null,
  bindingId: string
): RefusedStartFields | undefined {
  const binding = receipt?.bindings.find(entry => entry.bindingId === bindingId);
  // One a later start of its timer replaced as it was refused was still refused by this drain.
  if (!receipt || !binding || (binding.status !== 'rejected' && !binding.replaced))
    return undefined;
  if (binding.refusal === undefined) return undefined;
  const { intent, refusal } = binding;
  const cause = startCause(receipt);
  return refusedStartFields({
    startId: binding.startId,
    receiptId: receipt.id,
    bindingId,
    hostId: binding.hostId,
    workflow: intent?.launch.workflowName ?? null,
    itemKey: intent?.itemKey ?? receipt.itemKey,
    refusal,
    // Naming the causing run takes another read; `start inspect`, which the lines name, shows it.
    causedBy: null,
    restartOf: cause.kind === 'restart' ? cause.runId : null,
    timer: cause.kind === 'timer',
    standsAlone: refusalStandsAlone({ cause, firedSource: receipt.firedSource, intent, refusal }),
    // Where it stands on its item takes that read too.
    withdrawable: false,
    retryable: refusedStartRetryable(intent, refusal),
  });
}

/**
 * Hand a start this pass did not admit to the host's `startRefused` when its binding records a
 * refusal, and say whether it does. One that does not read is not known to be refused, so its
 * failure keeps the advice to drain again.
 */
export async function reportRefusedStart(
  host: {
    deps: { store: Pick<IResourceStartStore, 'getStartReceipt'> };
    startRefused?: (start: RefusedStartFields) => void;
  },
  { receiptId, bindingId }: StartBinding
): Promise<boolean> {
  let refused: RefusedStartFields | undefined;
  try {
    refused = refusedStartOf(await host.deps.store.getStartReceipt(receiptId), bindingId);
  } catch (error) {
    log.warn({ err: error as Error, receiptId, bindingId }, 'resource_start.refusal_unread');
    tellOperator(
      `Whether start ${receiptId}/${bindingId} was refused could not be read: ${(error as Error).message}`
    );
    return false;
  }
  if (refused === undefined) return false;
  host.startRefused?.(refused);
  return true;
}
