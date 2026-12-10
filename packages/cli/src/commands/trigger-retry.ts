import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { startReceiptBindings } from '@archon/core/workflows/resource-start-host';
import { retryRefusedStart } from '@archon/core/workflows/retry-start';
import { retryCommand } from '@archon/workflows/attention-text';
import type { TriggerDispatch } from './trigger';
import {
  awaitOthersPreparation,
  drainReceipt,
  type PreparationWait,
  writeFiredReceipt,
} from './trigger-receipt';

/**
 * `trigger retry <receipt-id> [<binding-id>]`: start a refused start again from its receipt
 * (`retryRefusedStart`), then prepare that start alone and report it as `fire` does. A start
 * already retried replays that retry. Fails, after printing the receipt, when the retry was
 * refused again.
 */
export async function retryTrigger(
  host: WorkflowHost,
  args: string[],
  dispatch: TriggerDispatch,
  wait: PreparationWait
): Promise<void> {
  const [refusedId, bindingId, ...rest] = args;
  if (refusedId === undefined || rest.length > 0)
    throw new Error('Usage: archon trigger retry <receipt-id> [<binding-id>]');
  const receipt = await retryRefusedStart(host, refusedId, bindingId);
  if (receipt.replay)
    process.stderr.write(`Receipt ${refusedId} was already retried as ${receipt.receiptId}.\n`);
  const retained = await host.deps.store.getStartReceipt(receipt.receiptId);
  // A retry refused at the hand-off has no binding to prepare. Only the retry's own binding
  // is prepared: recovering one start must not prepare or dispatch other work on its host.
  if (retained?.outcome === 'matched') {
    await drainReceipt(host, receipt.receiptId, hostId =>
      startReceiptBindings(
        {
          ...host,
          hostId,
          startAdmitted: requestId => dispatch(requestId, hostId),
        },
        new Set([receipt.receiptId])
      )
    );
    await awaitOthersPreparation(host, receipt, wait);
  }
  await writeFiredReceipt(host, receipt.receiptId);
  const refused = (await host.deps.store.getStartReceipt(receipt.receiptId))?.bindings.find(
    binding => binding.status === 'rejected'
  );
  if (refused)
    throw new Error(
      `The retry was refused again: ${refused.error ?? refused.refusal?.reason ?? 'no reason was recorded'}. Fix it, then ${retryCommand(receipt.receiptId)}`
    );
}
