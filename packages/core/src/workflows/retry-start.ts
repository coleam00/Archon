/**
 * `archon trigger retry`: a start a run's end, failure or settled asks caused, refused before
 * launch, built again once its cause is fixed. The retry is the rebuild a waiting start gets
 * when its file changes (`rebuildStart`), aimed at the refused binding: the same trigger file,
 * unchanged since the refusal, and the same recorded cause. It writes a new receipt linked to
 * the refused one (`retries`); the refused receipt keeps its refusal.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { WorkflowHost } from './host-store';
import {
  asksCheckoutMetadata,
  sourceReceiptAcceptanceSchema,
  type CheckoutHandoff,
  type EndedCheckout,
  type SourceReceiptAcceptance,
  type SourceReceiptInput,
  withCheckoutFrom,
} from '@archon/workflows/schemas/resource-start';
import { askingCheckoutNow, recordedCheckout } from './asks-settled';
import { createEndedCheckout } from './ended-checkout';
import { rebuildReads } from './resource-start-host';
import {
  getTriggersPath,
  onForm,
  readStartFiles,
  refusedAcceptance,
  startRevision,
  type OnBinding,
} from './run-ended';
import { formOfSource, rebuildStart, registeredStartFile } from './waiting-start';

/**
 * Retry the refused start of receipt `receiptId`. Accepted as a receipt keyed by the refused
 * receipt's id, so a second or concurrent retry of the same receipt is a replay and one retry
 * prepares at most one start. The new receipt is matched when the start builds now, or
 * refused again with the current reason, which the causing run's stop then shows in place of
 * the old one. Throws, writing nothing, when there is nothing to retry: the receipt refused no
 * start, another cause made it, or its trigger file was removed or changed since.
 */
export async function retryRefusedStart(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  receiptId: string
): Promise<{ receiptId: string; replay: boolean }> {
  const { store } = host.deps;
  const receipt = await store.getStartReceipt(receiptId);
  if (!receipt) throw new Error(`Receipt ${receiptId} is not recorded.`);
  const binding = receipt.bindings.find(entry => entry.status === 'rejected');
  if (!binding)
    throw new Error(
      `Receipt ${receiptId} has no refused start: ${receipt.bindings.map(entry => `binding ${entry.bindingId} is ${entry.status}`).join(', ') || 'it has no binding'}.`
    );
  const source = receipt.sourceActor?.source;
  if (formOfSource(source) === undefined)
    throw new Error(
      `Receipt ${receiptId} was made by ${source === undefined ? 'a source with no actor' : `'${source}'`}, not by a run's end, failure or settled asks, so there is no recorded cause to rebuild it from: fire it again, or for a source event, its next delivery starts it.`
    );
  const { intent } = binding;
  if (!intent)
    throw new Error(
      `Binding ${binding.bindingId} of receipt ${receiptId} recorded no start (an older Archon refused it), so there is nothing to rebuild.`
    );
  const found = registeredStartFile({ receipt, intent }, await readStartFiles(getTriggersPath()));
  if ('none' in found)
    throw new Error(
      `No trigger file registers '${receipt.sourceInstanceId}' on host '${intent.hostId}': the binding was removed, so there is nothing to retry.`
    );
  if ('unknown' in found) throw found.unknown;
  if ('refused' in found) throw new Error(`${found.refused.detail}, so there is nothing to retry.`);
  const { file } = found;
  if (startRevision(file) !== binding.bindingRevision)
    throw new Error(
      `${file.file} changed since the start was refused; a retry starts only the binding that was refused.`
    );

  const retry: SourceReceiptInput = {
    id: randomUUID(),
    sourceInstanceId: receipt.sourceInstanceId,
    // The once-key: a retry of the same receipt replays. The link is `retries`, which is
    // what readers read; this stays an idempotency key, as every source's delivery id is.
    deliveryId: receipt.id,
    // Stable across retries of one receipt, so a replay never reads as a digest conflict
    // when the checkout read again differs.
    contentDigest: createHash('sha256')
      .update(JSON.stringify([receipt.id, binding.bindingId]))
      .digest('hex'),
    receivedAt: new Date().toISOString(),
    occurredAt: null,
    // The same cause, so the stop, the rebuild and the item read it as the refused start's.
    sourceActor: receipt.sourceActor,
    ...(receipt.itemKey === null ? {} : { itemKey: receipt.itemKey }),
    retries: receipt.id,
  };
  // A start refused at the hand-off recorded none; read the source run's checkout again.
  const checkout =
    onForm(file).checkout !== undefined && intent.checkoutFrom === undefined
      ? await checkoutNow(host, file, receipt.sourceActor?.id ?? '')
      : undefined;
  let acceptance: SourceReceiptAcceptance;
  if (checkout && 'refused' in checkout)
    acceptance = refusedAcceptance(file, retry, {
      reason: 'checkout_refused',
      detail: `Checkout: ${checkout.refused}`,
    });
  else {
    const handoff: CheckoutHandoff | undefined = checkout?.handoff;
    const rebuilt = await rebuildStart(
      file,
      {
        receipt,
        bindingRevision: binding.bindingRevision,
        intent: withCheckoutFrom(intent, handoff),
      },
      rebuildReads(host)
    );
    acceptance =
      'intent' in rebuilt
        ? sourceReceiptAcceptanceSchema.parse({
            receipt: retry,
            outcome: 'matched',
            bindings: [rebuilt.intent],
          })
        : refusedAcceptance(file, retry, rebuilt.refused);
  }
  return store.acceptStartReceipt(acceptance);
}

/**
 * The checkout the source run leaves now, for a start that recorded no hand-off. For settled
 * asks the asking run's own record is read first, and when that is a refusal, the worktree is
 * read again and a hand-off it now gives is recorded on the asking run: execution checks the
 * start against that record (`assertAskingWorktree`), so both must agree.
 */
async function checkoutNow(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  file: OnBinding,
  runId: string
): Promise<EndedCheckout> {
  const { store } = host.deps;
  const endedCheckout = createEndedCheckout({
    findEnvironmentByPath: (codebaseId, path, before) =>
      host.records.isolation.findLatestByCodebaseAndWorkingPath(codebaseId, path, before),
  });
  const run = await store.getWorkflowRun(runId);
  if (!('asksSettled' in file))
    return run ? endedCheckout(run) : { refused: `run '${runId}' no longer exists` };
  const recorded = recordedCheckout(runId, run, file.asksSettled.workflowName);
  if (!run || 'handoff' in recorded) return recorded;
  const now = await askingCheckoutNow(run, endedCheckout, id => store.getWorkflowRun(id));
  if (!('handoff' in now)) return now;
  await store.updateWorkflowRun(run.id, { metadata: asksCheckoutMetadata(now) });
  return { handoff: now.handoff };
}
