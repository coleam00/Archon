/**
 * `archon trigger retry`: a refused start built again once its cause is fixed, from the start
 * its binding recorded (`refusedStartRetryable`). A start a run's end, failure or settled
 * asks caused is rebuilt as a waiting start is when its file changes (`rebuildStart`), aimed
 * at the refused binding: the same trigger file, unchanged since the refusal, and the same
 * recorded cause. Any other start (a fire, a schedule, a webhook, a label) is accepted again
 * exactly as recorded, as its waiting start would run: the same binding revision, run-as
 * user, resource, limit and inputs, judged again by admission and preparation. It reads no
 * trigger file, so after a fix to its binding, firing the binding runs the current one. A
 * retry writes a new receipt linked to the refused one (`retries`); the refused receipt keeps
 * its refusal.
 *
 * A granted retry (`--grant`) is the operator's way past a used start limit: on a start
 * refused at its limit, while its item is still stopped, the rebuilt start records who granted
 * it (`grantedBy`), so admission admits it as one more granted and one more used start of the
 * limit it counts under (`countStartLimits`).
 */
import { createHash, randomUUID } from 'node:crypto';
import type {
  StartBindingInspection,
  StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import { refusalRouteLine } from '@archon/workflows/attention-text';
import { retryCommand } from '@archon/workflows/trigger-commands';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { readHoldingItemEnd } from '@archon/workflows/item-end';
import { blockerSubject, type ItemEndBlocker } from '@archon/workflows/schemas/item-end';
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
import {
  refusalGrantable,
  refusalRedelivers,
  refusalRoute,
  refusedStartRetryable,
} from '@archon/workflows/schemas/binding-refusal';
import { askingCheckoutNow, recordedCheckout } from './asks-settled';
import { createEndedCheckout } from './ended-checkout';
import {
  getTriggersPath,
  onForm,
  readStartFiles,
  refusedAcceptance,
  type OnBinding,
} from './run-ended';
import { rebuildReads } from './rebuild-reads';
import { rebuildStart, retryStartFile } from './waiting-start';

/**
 * What a retry did. `retried`: its receipt is written (or was, on a `replay`), with the
 * acceptance this call built, and `snapshot` when the start was accepted as recorded rather
 * than checked against its trigger file. Otherwise nothing was written: the receipt is
 * unknown, the binding was not refused, several were and none was named, or the start cannot
 * be retried.
 */
export type RetryRefusedStartResult =
  | {
      kind: 'retried';
      receiptId: string;
      replay: boolean;
      bindingId: string;
      bindingRevision: string | null;
      snapshot: boolean;
      acceptance: SourceReceiptAcceptance;
    }
  | { kind: 'unknown_receipt'; message: string }
  | { kind: 'not_refused'; message: string }
  | { kind: 'binding_required'; refused: string[]; message: string }
  | { kind: 'not_retryable'; message: string }
  | { kind: 'not_grantable'; message: string }
  | { kind: 'item_active'; message: string; blocker: ItemEndBlocker }
  | { kind: 'item_ended'; message: string; endId: string };

type NotRetried = Exclude<RetryRefusedStartResult, { kind: 'retried' }>;

/**
 * Retry the refused start of binding `bindingId` of receipt `receiptId`, or of its one refused
 * binding when none is named. Accepted as a receipt keyed by the refused receipt and binding,
 * so a second or concurrent retry of the same start is a replay and one retry prepares at most
 * one start. The new receipt is matched when the start builds now, or refused again with the
 * current reason, which the causing run's stop then shows in place of the old one. Writes
 * nothing when there is nothing to retry. With `grant`, see `grantOf`.
 */
export async function retryRefusedStart(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  receiptId: string,
  bindingId?: string,
  grant?: { by: string }
): Promise<RetryRefusedStartResult> {
  const { store } = host.deps;
  const receipt = await store.getStartReceipt(receiptId);
  if (!receipt)
    return { kind: 'unknown_receipt', message: `Receipt ${receiptId} is not recorded.` };
  const binding = refusedBinding(receipt, bindingId);
  if ('kind' in binding) return binding;
  if (!refusedStartRetryable(binding.intent, binding.refusal))
    return { kind: 'not_retryable', message: noStartRecorded(receipt.id, binding) };
  // A linked start refused on the ended run's item records the item it was for here.
  const { itemKey: named, ...intent } = binding.intent;
  const itemKey = named ?? receipt.itemKey;
  const granting = await grantOf(
    host,
    receipt,
    binding,
    { cwd: intent.launch.cwd, itemKey },
    grant
  );
  if ('kind' in granting) return granting;
  // The same cause, so the stop, the rebuild and the item read it as the refused start's.
  const retry = retryReceipt(
    receipt,
    binding.bindingId,
    { sourceActor: receipt.sourceActor, ...(itemKey === null ? {} : { itemKey }) },
    granting.key
  );
  // The start this retry makes, granted past its limit when the operator granted it.
  const matchedStart = (start: ResourceStartBindingIntent) =>
    matched(retry, { ...start, ...granting.grant });
  const retried = (acceptance: SourceReceiptAcceptance, snapshot: boolean) =>
    store.acceptStartReceipt(acceptance).then(
      (written): RetryRefusedStartResult => ({
        kind: 'retried',
        ...written,
        bindingId: binding.bindingId,
        bindingRevision: binding.bindingRevision,
        snapshot,
        acceptance,
      })
    );
  // Not caused by a run: the start as recorded, which admission and preparation judge again.
  if (formOfSource(receipt.sourceActor?.source) === undefined)
    return retried(matchedStart(intent), true);
  const found = await runStartFile(receipt, binding, intent);
  if ('kind' in found) return found;
  const { file } = found;
  // A start refused at the hand-off recorded none; read the source run's checkout again.
  const checkout =
    onForm(file).checkout !== undefined && intent.checkoutFrom === undefined
      ? await checkoutNow(host, file, receipt.sourceActor?.id ?? '')
      : undefined;
  if (checkout && 'refused' in checkout)
    return retried(
      refusedAcceptance(
        file,
        retry,
        { reason: 'checkout_refused', detail: `Checkout: ${checkout.refused}` },
        intent.eventInputs
      ),
      false
    );
  const start = withCheckoutFrom(intent, checkout?.handoff);
  // Refused after its inputs mapped (at the hand-off or in preparation), the start keeps the
  // inputs frozen then: a later answer on the item is no part of it. Refused for a link its
  // linked item did not hold yet (`link_refused`), or by an Archon that recorded no inputs, it
  // is mapped again from its recorded cause, as the binding would. A start whose inputs mapped
  // to nothing records none either; mapping it again gives nothing again.
  if (intent.eventInputs !== undefined) return retried(matchedStart(start), false);
  const rebuilt = await rebuildStart(
    file,
    {
      receipt: { ...receipt, itemKey },
      bindingRevision: binding.bindingRevision,
      intent: start,
    },
    rebuildReads(host)
  );
  return retried(
    'intent' in rebuilt
      ? matchedStart(rebuilt.intent)
      : refusedAcceptance(file, retry, rebuilt.refused),
    false
  );
}

type NotGranted = Extract<NotRetried, { kind: 'not_grantable' | 'item_active' | 'item_ended' }>;

/**
 * What a retry of `binding` carries: nothing without `grant`. With it, who granted the start
 * past the limit it was refused at (`grantedBy`), and the retry's once-key. Refused for a
 * refusal a grant does not get past (`refusalGrantable`), and while the item is not stopped
 * (`itemNotStopped`). The key is the first refusal of the `retries` chain this one belongs
 * to: the refusal and the plain retries refused again after it are one stopped start, so it is
 * granted once, however often or from whichever of its receipts. An earlier plain retry, keyed
 * without `grant`, does not shadow it.
 */
async function grantOf(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  receipt: StartReceiptInspection,
  binding: Pick<StartBindingInspection, 'bindingId' | 'refusal'>,
  { cwd, itemKey }: { cwd: string; itemKey: string | null },
  grant: { by: string } | undefined
): Promise<{ grant?: { grantedBy: string }; key?: string[] } | NotGranted> {
  if (grant === undefined) return {};
  if (!refusalGrantable(binding.refusal) || itemKey === null)
    return {
      kind: 'not_grantable',
      message: `Binding ${binding.bindingId} of receipt ${receipt.id} was refused for '${binding.refusal?.reason ?? 'no recorded reason'}', not at a start limit on an item; a grant raises only the start limit a start was refused at. Fix the cause, then retry it without a grant (on the CLI: \`${retryCommand({ receipt: receipt.id, binding: binding.bindingId })}\`).`,
    };
  const active = await itemNotStopped(host, cwd, itemKey);
  if (active !== null) return active;
  let first = receipt;
  for (let parent = first.retries; parent !== null; parent = first.retries) {
    const read = await host.deps.store.getStartReceipt(parent);
    if (read === null) break;
    first = read;
  }
  return { grant: { grantedBy: grant.by }, key: [first.id, binding.bindingId, 'grant'] };
}

/**
 * Why item `itemKey` is not stopped, or null when it is: a grant answers a stopped item, so it
 * is refused while an end holds on it (`readHoldingItemEnd`) or while anything on it is active
 * or waiting (`getItemBlocker`, what an end refuses on too). Read before anything is written;
 * admission still judges the start as any other.
 */
async function itemNotStopped(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  cwd: string,
  itemKey: string
): Promise<NotGranted | null> {
  const { store } = host.deps;
  const projectKey = await rebuildReads(host).projectKeyOf(cwd);
  const found = projectKey === null ? null : await store.getItemRuns(projectKey, itemKey);
  if (found === null)
    return {
      kind: 'not_grantable',
      message: `Item '${itemKey}' of the refused start is not found in a registered project, so whether it is still stopped cannot be read; nothing was granted.`,
    };
  const end = await readHoldingItemEnd(store, found.item.id);
  if (end !== null && !('type' in end))
    return {
      kind: 'item_ended',
      endId: end.id,
      message: `Item '${itemKey}' is ended ('${end.reason}'), and a grant answers a stopped item; nothing was granted.`,
    };
  const blocker = await store.getItemBlocker(found.item.id);
  if (blocker === null) return null;
  return {
    kind: 'item_active',
    blocker,
    message: `${blockerSubject(itemKey, blocker)}, so the item is not stopped and a grant has nothing to answer; nothing was granted.`,
  };
}

/** Why a refusal that recorded no start cannot be retried: what it said, and what starts it. */
function noStartRecorded(
  receiptId: string,
  { bindingId, error, refusal }: Pick<StartBindingInspection, 'bindingId' | 'error' | 'refusal'>
): string {
  const said = error === null ? '' : ` (${error})`;
  return `Binding ${bindingId} of receipt ${receiptId} recorded no start to retry${said}: ${refusalRouteLine(refusalRoute(refusal))}.`;
}

/**
 * The receipt that starts binding `bindingId` of the refused receipt `refused` again, linked to
 * it by `retries`: by `archon trigger retry`, or by a redelivery of the event a source refused
 * while mapping it (`redeliverMappingRefusals`).
 */
function retryReceipt(
  refused: Pick<StartReceiptInspection, 'id' | 'sourceInstanceId'>,
  bindingId: string,
  from: Pick<SourceReceiptInput, 'sourceActor' | 'itemKey'>,
  // A granted retry's own key (`grantOf`).
  key = [refused.id, bindingId]
): SourceReceiptInput {
  return {
    id: randomUUID(),
    sourceInstanceId: refused.sourceInstanceId,
    // The once-key: a retry of the same start replays. The link is `retries`, which is what
    // readers read; this stays an idempotency key, as every source's delivery id is.
    deliveryId: key.join(':'),
    // Stable across retries of one start, so a replay never reads as a digest conflict when
    // the checkout read again, or the event mapped again, differs.
    contentDigest: createHash('sha256').update(JSON.stringify(key)).digest('hex'),
    receivedAt: new Date().toISOString(),
    occurredAt: null,
    ...from,
    retries: refused.id,
  };
}

/**
 * A redelivery of a recorded delivery (`redelivered`, the source's acceptance of it again)
 * evaluates again each binding refused before its start was recorded (`refusalRedelivers`):
 * by the source while mapping the event, or while its wake was resolved. Each goes through the
 * binding's current mapping and starts as the retry of its refusal, or is refused again with
 * the current reason. Every other binding of the delivery stays a replay: one it started, or
 * one refused for any other reason, which `archon trigger retry` starts. The retry's
 * once-key makes this at most one start per refusal, however often or concurrently the event is
 * delivered again; a retry refused again is followed along its `retries` chain, so the next
 * redelivery retries that refusal. Writes nothing for a binding that is not refused so.
 */
export async function redeliverMappingRefusals(
  getReceipt: GetReceipt,
  admit: Admit,
  recordedId: string,
  redelivered: SourceReceiptAcceptance
): Promise<void> {
  const { receipt, route } = redelivered;
  // The route it names again, which a refusal again records as the first one did.
  const routed = route === undefined ? {} : { route };
  // Each binding as the source evaluated it now. A start keeps the item it maps on the binding,
  // as a wake must, so the retry's receipt names none.
  const evaluated = [
    ...redelivered.bindings.map(start => ({
      bindingId: start.bindingId,
      outcome: 'matched' as const,
      bindings: [start] as [typeof start],
    })),
    ...(redelivered.evaluatedBindings ?? []).map(entry => ({
      bindingId: entry.bindingId,
      outcome: 'unmatched' as const,
      bindings: [] as [],
      evaluatedBindings: [entry],
    })),
  ];
  for (const { bindingId, ...fresh } of evaluated)
    await retryRefusal(getReceipt, admit, recordedId, bindingId, refused => ({
      ...fresh,
      ...routed,
      receipt: retryReceipt(refused, bindingId, { sourceActor: receipt.sourceActor }),
    }));
}

type GetReceipt = (id: string) => Promise<StartReceiptInspection | null>;
type Admit = (
  acceptance: SourceReceiptAcceptance
) => Promise<{ outcome: 'conflict' } | { outcome: 'accepted'; receiptId: string; replay: boolean }>;

/**
 * Admits `retry` for binding `bindingId` of receipt `head` while that binding is refused so
 * that a redelivery evaluates it again, following the `retries` chain past retries already
 * recorded and refused again. Stops at the first retry it writes, or at a binding not so refused.
 */
async function retryRefusal(
  getReceipt: GetReceipt,
  admit: Admit,
  head: string,
  bindingId: string,
  retry: (refused: StartReceiptInspection) => SourceReceiptAcceptance
): Promise<void> {
  for (let next: string | undefined = head; next !== undefined; ) {
    const refused = await getReceipt(next);
    const row = refused?.bindings.find(entry => entry.bindingId === bindingId);
    if (!refused || row?.status !== 'rejected' || !refusalRedelivers(row.refusal)) return;
    const retried = await admit(retry(refused));
    // The once-key's digest is the same for every retry of one refusal.
    if (retried.outcome === 'conflict')
      throw new Error(`Retry ${refused.id}:${bindingId} conflicts with a recorded retry`);
    next = retried.replay ? retried.receiptId : undefined;
  }
}

/**
 * The trigger file a start a run caused is rebuilt from (`retryStartFile`). A file that does
 * not read, or two that register it, throws: that is the operator's to fix before anything
 * can say whether the start is retryable.
 */
async function runStartFile(
  receipt: StartReceiptInspection,
  binding: StartBindingInspection,
  intent: Omit<ResourceStartBindingIntent, 'itemKey'>
): Promise<{ file: OnBinding } | NotRetried> {
  const found = retryStartFile(
    { receipt, intent, bindingRevision: binding.bindingRevision },
    await readStartFiles(getTriggersPath())
  );
  if ('unknown' in found) throw found.unknown;
  if ('refused' in found)
    return {
      kind: 'not_retryable',
      message: `${found.refused.detail}; a retry starts only the binding that was refused. Start the stage by hand, or let its cause happen again.`,
    };
  return found;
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
): StartBindingInspection | NotRetried {
  const statuses = receipt.bindings
    .map(entry => `binding ${entry.bindingId} is ${entry.status}`)
    .join(', ');
  if (bindingId !== undefined) {
    const named = receipt.bindings.find(entry => entry.bindingId === bindingId);
    if (named?.status === 'rejected') return named;
    return {
      kind: 'not_refused',
      message: `Binding ${bindingId} of receipt ${receipt.id} was not refused: ${named === undefined ? `the receipt has no such binding (${statuses || 'it has none'})` : `it is ${named.status}`}.`,
    };
  }
  const refused = receipt.bindings.filter(entry => entry.status === 'rejected');
  const [only] = refused;
  if (only === undefined)
    return {
      kind: 'not_refused',
      message: `Receipt ${receipt.id} has no refused start: ${statuses || 'it has no binding'}.`,
    };
  if (refused.length > 1)
    return {
      kind: 'binding_required',
      refused: refused.map(entry => entry.bindingId),
      message: `Receipt ${receipt.id} refused ${String(refused.length)} starts (${refused.map(entry => entry.bindingId).join(', ')}); name the one to retry as binding (--binding) (on the CLI: \`${retryCommand({ receipt: receipt.id, binding: '<binding-id>' })}\`)`,
    };
  return only;
}

/**
 * The checkout the source run leaves now, for a start that recorded no hand-off. For settled
 * asks the asking run's own record is read first, and when that is a refusal, the worktree is
 * read again and a hand-off it now gives is recorded on the asking run: execution checks the
 * start against that record (`assertAskingWorktree`), so both must agree.
 */
export async function checkoutNow(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  file: OnBinding,
  runId: string
): Promise<EndedCheckout> {
  const { store } = host.deps;
  const endedCheckout = hostEndedCheckout(host);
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

/** The checkout a run ended on, read through `host`'s isolation records (`createEndedCheckout`). */
export function hostEndedCheckout(
  host: Pick<WorkflowHost, 'records'>
): (run: WorkflowRun) => Promise<EndedCheckout> {
  return createEndedCheckout({
    findEnvironmentByPath: (codebaseId, path, before) =>
      host.records.isolation.findLatestByCodebaseAndWorkingPath(codebaseId, path, before),
  });
}
