/**
 * The starts a drain refused, read back from their bindings: the refusal a binding records is
 * the fact, never the error its preparation threw, which may mean no refusal was recorded.
 */
import { createLogger } from '@archon/paths';
import { refusedStartFields, type RefusedStartFields } from '@archon/workflows/refused-start';
import type { IResourceStartStore } from '@archon/workflows/resource-start-store';
import { refusedStartRetryable } from '@archon/workflows/schemas/binding-refusal';
import { startCause } from '@archon/workflows/schemas/resource-start';

const log = createLogger('refused-drain-start');

interface StartBinding {
  receiptId: string;
  bindingId: string;
}

/** The start as its binding records its refusal, or undefined when it records none. */
async function readRefusedStart(
  store: Pick<IResourceStartStore, 'getStartReceipt'>,
  { receiptId, bindingId }: StartBinding
): Promise<RefusedStartFields | undefined> {
  const receipt = await store.getStartReceipt(receiptId);
  const binding = receipt?.bindings.find(entry => entry.bindingId === bindingId);
  if (!receipt || binding?.status !== 'rejected' || binding.refusal === undefined) return undefined;
  const { intent, refusal } = binding;
  const cause = startCause(receipt);
  return refusedStartFields({
    receiptId,
    bindingId,
    hostId: binding.hostId,
    workflow: intent?.launch.workflowName ?? null,
    itemKey: intent?.itemKey ?? receipt.itemKey,
    refusal,
    // Naming the causing run takes another read; `trigger inspect`, which the lines name, shows it.
    causedBy: null,
    restartOf: cause.kind === 'restart' ? cause.runId : null,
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
    refused = await readRefusedStart(host.deps.store, { receiptId, bindingId });
  } catch (error) {
    log.warn({ err: error as Error, receiptId, bindingId }, 'resource_start.refusal_unread');
    return false;
  }
  if (refused === undefined) return false;
  host.startRefused?.(refused);
  return true;
}
