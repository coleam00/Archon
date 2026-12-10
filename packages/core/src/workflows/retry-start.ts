/**
 * `archon trigger retry`: a start a run's end, failure or settled asks caused, refused before
 * launch, built again once its cause is fixed. The retry is the rebuild a waiting start gets
 * when its file changes (`rebuildStart`), aimed at the refused binding: the same trigger file,
 * unchanged since the refusal, and the same recorded cause. It writes a new receipt linked to
 * the refused one (`retries`); the refused receipt keeps its refusal.
 */
import { createHash, randomUUID } from 'node:crypto';
import type {
  StartBindingInspection,
  StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import { retryCommand } from '@archon/workflows/attention-text';
import type { WorkflowHost } from './host-store';
import {
  asksCheckoutMetadata,
  formOfSource,
  sourceReceiptAcceptanceSchema,
  type EndedCheckout,
  type ResourceStartBindingIntent,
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
import { rebuildStart, registeredStartFile } from './waiting-start';

/**
 * Retry the refused start of binding `bindingId` of receipt `receiptId`, or of its one refused
 * binding when none is named. Accepted as a receipt keyed by the refused receipt and binding,
 * so a second or concurrent retry of the same start is a replay and one retry prepares at most
 * one start. The new receipt is matched when the start builds now, or refused again with the
 * current reason, which the causing run's stop then shows in place of the old one. Throws,
 * writing nothing, when there is nothing to retry: no refused binding, several and none named,
 * a cause other than a run (which has its own route), or a trigger file removed or changed.
 */
export async function retryRefusedStart(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  receiptId: string,
  bindingId?: string
): Promise<{ receiptId: string; replay: boolean }> {
  const { store } = host.deps;
  const receipt = await store.getStartReceipt(receiptId);
  if (!receipt) throw new Error(`Receipt ${receiptId} is not recorded.`);
  const binding = refusedBinding(receipt, bindingId);
  const { file, intent, itemKey } = await refusedStartFile(receipt, binding);
  const retry: SourceReceiptInput = {
    id: randomUUID(),
    sourceInstanceId: receipt.sourceInstanceId,
    // The once-key: a retry of the same start replays. The link is `retries`, which is what
    // readers read; this stays an idempotency key, as every source's delivery id is.
    deliveryId: `${receipt.id}:${binding.bindingId}`,
    // Stable across retries of one start, so a replay never reads as a digest conflict when
    // the checkout read again differs.
    contentDigest: createHash('sha256')
      .update(JSON.stringify([receipt.id, binding.bindingId]))
      .digest('hex'),
    receivedAt: new Date().toISOString(),
    occurredAt: null,
    // The same cause, so the stop, the rebuild and the item read it as the refused start's.
    sourceActor: receipt.sourceActor,
    ...(itemKey === null ? {} : { itemKey }),
    retries: receipt.id,
  };
  // A start refused at the hand-off recorded none; read the source run's checkout again.
  const checkout =
    onForm(file).checkout !== undefined && intent.checkoutFrom === undefined
      ? await checkoutNow(host, file, receipt.sourceActor?.id ?? '')
      : undefined;
  if (checkout && 'refused' in checkout)
    return store.acceptStartReceipt(
      refusedAcceptance(
        file,
        retry,
        { reason: 'checkout_refused', detail: `Checkout: ${checkout.refused}` },
        intent.eventInputs
      )
    );
  const start = withCheckoutFrom(intent, checkout?.handoff);
  // Refused after its inputs mapped (at the hand-off or in preparation), the start keeps the
  // inputs frozen then: a later answer on the item is no part of it. Refused while mapping
  // (`inputs_unmapped`, `link_refused`), or by an Archon that recorded no inputs, it is mapped
  // again from its recorded cause, as the binding would. A start whose inputs mapped to
  // nothing records none either; mapping it again gives nothing again.
  if (intent.eventInputs !== undefined) return store.acceptStartReceipt(matched(retry, start));
  const rebuilt = await rebuildStart(
    file,
    {
      receipt: { ...receipt, itemKey },
      bindingRevision: binding.bindingRevision,
      intent: start,
    },
    rebuildReads(host)
  );
  return store.acceptStartReceipt(
    'intent' in rebuilt
      ? matched(retry, rebuilt.intent)
      : refusedAcceptance(file, retry, rebuilt.refused)
  );
}

/**
 * The trigger file and recorded start a retry rebuilds: the start must come from a run's end,
 * failure or settled asks, and the file registering it must be unchanged since the refusal.
 */
async function refusedStartFile(
  receipt: StartReceiptInspection,
  binding: StartBindingInspection
): Promise<{
  file: OnBinding;
  intent: Omit<ResourceStartBindingIntent, 'itemKey'>;
  itemKey: string | null;
}> {
  const source = receipt.sourceActor?.source;
  if (formOfSource(source) === undefined)
    throw new Error(
      `Binding ${binding.bindingId} of receipt ${receipt.id} was refused for ${source === undefined ? 'a fire or schedule' : `source '${source}'`}, not for a run's end, failure or settled asks, so there is no recorded run to rebuild it from: fire the binding again, or let its source deliver the event again (a webhook, a label or a wake).`
    );
  if (!binding.intent)
    throw new Error(
      `Binding ${binding.bindingId} of receipt ${receipt.id} recorded no start (an older Archon refused it), so there is nothing to rebuild.`
    );
  // A linked start refused on the ended run's item records the item it was for here.
  const { itemKey: named, ...intent } = binding.intent;
  const found = registeredStartFile({ receipt, intent }, await readStartFiles(getTriggersPath()));
  if ('none' in found)
    throw new Error(
      `No trigger file registers '${receipt.sourceInstanceId}' on host '${intent.hostId}': the binding was removed, so there is nothing to retry.`
    );
  if ('unknown' in found) throw found.unknown;
  if ('refused' in found) throw new Error(`${found.refused.detail}, so there is nothing to retry.`);
  if (startRevision(found.file) !== binding.bindingRevision)
    throw new Error(
      `${found.file.file} changed since the start was refused; a retry starts only the binding that was refused.`
    );
  return { file: found.file, intent, itemKey: named ?? receipt.itemKey };
}

/** The retry's receipt with the one start it makes; the receipt, not the binding, names its item. */
function matched(
  retry: SourceReceiptInput,
  start: ResourceStartBindingIntent
): SourceReceiptAcceptance {
  const { itemKey: _itemKey, ...binding } = start;
  return sourceReceiptAcceptanceSchema.parse({
    receipt: retry,
    outcome: 'matched',
    bindings: [binding],
  });
}

/** The refused binding a retry is for: the one named, or the receipt's only refused one. */
function refusedBinding(
  receipt: StartReceiptInspection,
  bindingId: string | undefined
): StartBindingInspection {
  const statuses = receipt.bindings
    .map(entry => `binding ${entry.bindingId} is ${entry.status}`)
    .join(', ');
  if (bindingId !== undefined) {
    const named = receipt.bindings.find(entry => entry.bindingId === bindingId);
    if (named?.status === 'rejected') return named;
    throw new Error(
      `Binding ${bindingId} of receipt ${receipt.id} was not refused: ${named === undefined ? `the receipt has no such binding (${statuses || 'it has none'})` : `it is ${named.status}`}.`
    );
  }
  const refused = receipt.bindings.filter(entry => entry.status === 'rejected');
  const [only] = refused;
  if (only === undefined)
    throw new Error(
      `Receipt ${receipt.id} has no refused start: ${statuses || 'it has no binding'}.`
    );
  if (refused.length > 1)
    throw new Error(
      `Receipt ${receipt.id} refused ${String(refused.length)} starts (${refused.map(entry => entry.bindingId).join(', ')}); name the one to retry: ${retryCommand(receipt.id, '<binding-id>')}`
    );
  return only;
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
