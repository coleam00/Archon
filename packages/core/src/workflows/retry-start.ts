/**
 * `archon start retry`: a refused start built again once its cause is fixed, from the start
 * its binding recorded (`refusedStartRetryable`). A start a run's end, failure or settled
 * asks caused is rebuilt as a waiting start is when its file changes (`rebuildStart`), aimed
 * at the refused binding: the same trigger file, unchanged since the refusal, and the same
 * recorded cause. Any other start (a fire, a schedule, a webhook, a label) is accepted again
 * exactly as recorded, as its waiting start would run: the same binding revision, run-as
 * user, resource, limit and inputs, judged again by admission and preparation. It reads no
 * trigger file, so a later fix to its binding is not in it. An event
 * its source refused has no recorded start: while its message is kept, it is mapped again by the
 * binding as it is now (`kept-message-retry.ts`), as when it is delivered again. A
 * retry writes a new receipt linked to the refused one (`retries`); the refused receipt keeps
 * its refusal.
 */
import { createHash, randomUUID } from 'node:crypto';
import type {
  StartBindingInspection,
  StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import {
  refusalStandingText,
  StartGrantRefusedError,
  type StartGrant,
} from '@archon/workflows/schemas/start-grant';
import type { ItemAct } from '@archon/workflows/schemas/item-act';
import {
  RefusedStartReplacedError,
  RefusedStartWithdrawnError,
} from '@archon/workflows/schemas/start-acceptance';
import { recordedStart } from '@archon/workflows/recorded-starts';
import { retryStartCommand, startSubject } from '@archon/workflows/start-commands';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowHost } from './host-store';
import { noSuchBindingText } from './refused-message-entry';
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
  refusalRedelivers,
  refusalRouteLine,
  refusedStartRetryable,
} from '@archon/workflows/schemas/binding-refusal';
import { askingCheckoutNow, recordedCheckout } from './asks-settled';
import { createEndedCheckout } from './ended-checkout';
import { getTriggersPath, readStartFiles, refusedAcceptance, type OnBinding } from './run-ended';
import { rebuildReads } from './rebuild-reads';
import type { SourceAdmission } from './source-admission';
import { rebuildStart, retryStartFile } from './waiting-start';

export type RetriedStart = {
  kind: 'retried';
  receiptId: string;
  bindingId: string;
  bindingRevision: string | null;
  snapshot: boolean;
  /** The retry carries an operator's grant of one more start past its limit. */
  granted: boolean;
} & (
  | { replay: false; acceptance: SourceReceiptAcceptance }
  | { replay: true; acceptance: Pick<SourceReceiptAcceptance, 'outcome'> }
);

/**
 * Retry binding `bindingId` of `refused`, an event its source refused, from its kept message
 * (`keptMessageRetry`); `not_kept` when there is none and the refusal still stands.
 */
export type KeptMessageRetry = (
  refused: StartReceiptInspection,
  bindingId: string
) => Promise<RetryRefusedStartResult | { kind: 'not_kept' }>;

/**
 * What a retry did. `retried`: its receipt is written, with the acceptance this call built, or
 * was before (a `replay`), and `snapshot` when the start was accepted as recorded rather
 * than checked against its trigger file. Otherwise nothing was written: the receipt is
 * unknown, the binding was not refused or its refused start was withdrawn or replaced, several were and none
 * was named, or the start cannot be retried.
 */
export type RetryRefusedStartResult =
  | RetriedStart
  | { kind: 'unknown_start'; message: string }
  | { kind: 'not_grantable'; message: string }
  | { kind: 'not_refused'; message: string }
  | { kind: 'binding_required'; refused: string[]; message: string }
  | { kind: 'not_retryable'; message: string };

type NotRetried = Exclude<RetryRefusedStartResult, { kind: 'retried' }>;

/**
 * Retry the refused start of binding `bindingId` of receipt `receiptId`, or of its one refused
 * binding when none is named. Accepted as a receipt keyed by the refused receipt and binding,
 * so a second or concurrent retry of the same start is a replay and one retry prepares at most
 * one start. The new receipt is matched when the start builds now, or refused again with the
 * current reason, which the causing run's stop then shows in place of the old one. Writes
 * nothing when there is nothing to retry.
 *
 * With `grant`, an operator's act, the retry carries a grant of one more start past the start
 * limit that refused it (`acceptGrantedRetry`), which its admission uses. Only a refusal at a
 * start limit that still stands on its item (`refusedStartStanding`) and was not retried already
 * can be granted; any other is `not_grantable` and nothing is written. A granted retry refused
 * again before admission (at the hand-off) is written as a plain retry, with no grant.
 */
export async function retryRefusedStart(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  retryKept: KeptMessageRetry,
  receiptId: string,
  bindingId?: string,
  grant?: ItemAct
): Promise<RetryRefusedStartResult> {
  const receipt = await host.deps.store.getStartReceipt(receiptId);
  if (!receipt)
    return {
      kind: 'unknown_start',
      message: `No start and no start receipt has id ${receiptId}.`,
    };
  const binding = refusedBinding(receipt, bindingId);
  if ('kind' in binding) return binding;
  if (!refusalRedelivers(binding.refusal)) return retryRecordedStart(host, receipt, binding, grant);
  const granting = await grantable(host, binding, grant);
  if ('kind' in granting) return granting;
  const retried = await retryKept(receipt, binding.bindingId);
  return retried.kind === 'not_kept' ? noStartRecorded(binding) : retried;
}

/** The retry of `binding`'s refused start from the one it recorded, for `retryRefusedStart`. */
async function retryRecordedStart(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  receipt: StartReceiptInspection,
  binding: StartBindingInspection,
  grant: ItemAct | undefined
): Promise<RetryRefusedStartResult> {
  const { store } = host.deps;
  if (!refusedStartRetryable(binding.intent, binding.refusal)) return noStartRecorded(binding);
  const granting = await grantable(host, binding, grant);
  if ('kind' in granting) return granting;
  // A linked start refused on the ended run's item records the item it was for here.
  const { itemKey: named, ...intent } = binding.intent;
  const itemKey = named ?? receipt.itemKey;
  // The same cause, so the stop, the rebuild and the item read it as the refused start's.
  const retry = retryReceipt(receipt, binding.bindingId, {
    sourceActor: receipt.sourceActor,
    ...(itemKey === null ? {} : { itemKey }),
  });
  const retried = (acceptance: SourceReceiptAcceptance, snapshot: boolean) =>
    writeRetry(store, acceptance, granting.grant, {
      bindingId: binding.bindingId,
      bindingRevision: binding.bindingRevision,
      snapshot,
    });
  // Not caused by a run: the start as recorded, which admission and preparation judge again.
  if (formOfSource(receipt.sourceActor?.source) === undefined)
    return retried(matched(retry, intent), true);
  const found = await runStartFile(receipt, binding, intent);
  if ('kind' in found) return found;
  const { file } = found;
  // A start refused at the hand-off recorded none; read the source run's checkout again.
  const checkout =
    file.trigger.checkout !== undefined && intent.checkoutFrom === undefined
      ? await checkoutNow(host, file, receipt.sourceActor?.id ?? '')
      : undefined;
  if (checkout && 'refused' in checkout)
    return retried(
      refusedAcceptance(
        file,
        retry,
        { reason: 'checkout_refused', detail: checkout.refused },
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
  if (intent.eventInputs !== undefined) return retried(matched(retry, start), false);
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
      ? matched(retry, rebuilt.intent)
      : refusedAcceptance(file, retry, rebuilt.refused),
    false
  );
}

/**
 * The grant `act` makes of `binding`'s refused start (none without one), or why it cannot be
 * granted: it was not refused at a start limit, or it no longer stands on its item
 * (`refusedStartStanding`).
 */
async function grantable(
  host: Pick<WorkflowHost, 'deps'>,
  binding: StartBindingInspection,
  act: ItemAct | undefined
): Promise<{ grant?: StartGrant } | { kind: 'not_grantable'; message: string }> {
  if (act === undefined) return {};
  const refused = startSubject(binding);
  const limit = binding.refusal?.reason === 'start_limit' ? binding.refusal.limit : undefined;
  if (limit === undefined)
    return {
      kind: 'not_grantable',
      message: `${refused} was not refused at a start limit, so there is no limit to grant one more start past; retry it without a grant.`,
    };
  const found = await host.deps.store.refusedStartStanding(binding.receiptId, binding.bindingId);
  if (found === null)
    return {
      kind: 'not_grantable',
      message: `${refused} is on no item this install can place, so its limit cannot be counted.`,
    };
  if (found.standing.state !== 'outstanding')
    return {
      kind: 'not_grantable',
      message: `${refused} no longer stands on its item: ${refusalStandingText(found.standing, found.item.key)}.`,
    };
  return { grant: { itemId: found.item.id, limitName: limit.name, act } };
}

/**
 * Write the retry `acceptance`, with `grant` when it makes its one start (`acceptGrantedRetry`);
 * a retry refused again before its start, at the hand-off, carries none. A grant the store
 * refuses (`StartGrantRefusedError`) writes nothing and is `not_grantable`, and a start withdrawn
 * or replaced since it was read is `not_refused`, as when read so.
 */
async function writeRetry(
  store: WorkflowHost['deps']['store'],
  acceptance: SourceReceiptAcceptance,
  grant: StartGrant | undefined,
  fields: { bindingId: string; bindingRevision: string | null; snapshot: boolean }
): Promise<RetryRefusedStartResult> {
  const retried = (written: { receiptId: string; replay: boolean }, granted: boolean) =>
    ({ kind: 'retried', ...written, ...fields, acceptance, granted }) as const;
  try {
    if (grant === undefined || acceptance.outcome !== 'matched')
      return retried(await store.acceptStartReceipt(acceptance), false);
    return retried({ ...(await store.acceptGrantedRetry(acceptance, grant)), replay: false }, true);
  } catch (error) {
    if (error instanceof StartGrantRefusedError)
      return { kind: 'not_grantable', message: error.message };
    if (error instanceof RefusedStartWithdrawnError || error instanceof RefusedStartReplacedError)
      return { kind: 'not_refused', message: error.message };
    throw error;
  }
}

/** Why a refusal that recorded no start cannot be retried: what it said, and what starts it. */
function noStartRecorded(binding: StartBindingInspection): NotRetried {
  const { error, refusal } = binding;
  const said = error === null ? '' : ` (${error})`;
  return {
    kind: 'not_retryable',
    message: `${startSubject(binding)} was refused before Archon recorded what to run, so there is nothing to retry${said}: ${refusalRouteLine(refusal)}.`,
  };
}

/**
 * The receipt that starts binding `bindingId` of the refused receipt `refused` again, linked to
 * it by `retries`: by `archon start retry`, or by the event a source refused while mapping it
 * mapped again (`redeliverMappingRefusals`). It keeps the file the refused start was fired
 * from (`firedSource`), so a refusal of the retry names that file and its fix, as the first did.
 */
function retryReceipt(
  refused: Pick<StartReceiptInspection, 'id' | 'sourceInstanceId' | 'firedSource'>,
  bindingId: string,
  from: Pick<SourceReceiptInput, 'sourceActor' | 'itemKey'>
): SourceReceiptInput {
  return {
    id: randomUUID(),
    sourceInstanceId: refused.sourceInstanceId,
    // The once-key: a retry of the same start replays. The link is `retries`, which is what
    // readers read; this stays an idempotency key, as every source's delivery id is.
    deliveryId: `${refused.id}:${bindingId}`,
    // Stable across retries of one start, so a replay never reads as a digest conflict when
    // the checkout read again, or the event mapped again, differs.
    contentDigest: createHash('sha256')
      .update(JSON.stringify([refused.id, bindingId]))
      .digest('hex'),
    receivedAt: new Date().toISOString(),
    occurredAt: null,
    ...(refused.firedSource === null ? {} : { firedSource: refused.firedSource }),
    ...from,
    retries: refused.id,
  };
}

/**
 * What mapping an event again did with one binding refused while mapped: `written`, its retry;
 * `retried`, nothing, since an earlier retry already is no longer so refused; `not_refused`,
 * nothing, since it was not refused so or was withdrawn; or `unread`, why it does not read.
 */
export type MappingRetry = { bindingId: string } & (
  | { kind: 'written'; receiptId: string; acceptance: SourceReceiptAcceptance }
  | { kind: 'retried'; receipt: StartReceiptInspection }
  | { kind: 'not_refused' }
  | { kind: 'unread'; error: string }
);

/**
 * A redelivery of a recorded delivery (`redelivered`, the source's acceptance of it again), by
 * its source or from its kept message, evaluates again each binding refused before its start was
 * recorded (`refusalRedelivers`): by the source while mapping the event, for its run-as user, or
 * while its wake was resolved. Each goes through the binding's current mapping and starts as the
 * retry of its refusal, or is refused again with the current reason. Every other binding of the delivery stays a replay: one it started, or
 * one refused for any other reason, which `archon start retry` starts. The retry's
 * once-key makes this at most one start per refusal, however often or concurrently the event is
 * delivered again; a retry refused again is followed along its `retries` chain, so the next
 * redelivery retries that refusal. Writes nothing for a binding that is not refused so. A
 * recorded binding that does not read cannot be judged: it is `unread`, and the others go on.
 * With `only`, no other binding is evaluated.
 */
export async function redeliverMappingRefusals(
  getReceipt: GetReceipt,
  admit: Admit,
  recordedId: string,
  redelivered: SourceReceiptAcceptance,
  only?: string
): Promise<MappingRetry[]> {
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
  const retries: MappingRetry[] = [];
  for (const { bindingId, ...fresh } of evaluated) {
    if (only !== undefined && bindingId !== only) continue;
    retries.push(
      await retryRefusal(getReceipt, admit, recordedId, bindingId, refused => ({
        ...fresh,
        ...routed,
        receipt: retryReceipt(refused, bindingId, { sourceActor: receipt.sourceActor }),
      }))
    );
  }
  return retries;
}

type GetReceipt = (id: string) => Promise<StartReceiptInspection | null>;
type Admit = (acceptance: SourceReceiptAcceptance) => Promise<SourceAdmission>;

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
): Promise<MappingRetry> {
  for (let next = head; ; ) {
    const refused = await getReceipt(next);
    if (refused === null) return { bindingId, kind: 'not_refused' };
    const state = mappingRefusal(refused, bindingId);
    if (state === 'none')
      return next === head
        ? { bindingId, kind: 'not_refused' }
        : { bindingId, kind: 'retried', receipt: refused };
    if (state !== 'refused') return { bindingId, kind: 'unread', error: state.unread };
    const acceptance = retry(refused);
    const retried = await admitUnlessWithdrawn(admit, acceptance);
    if (retried === undefined) return { bindingId, kind: 'not_refused' };
    if (!retried.replay)
      return { bindingId, kind: 'written', receiptId: retried.receiptId, acceptance };
    next = retried.receiptId;
  }
}

/** Whether binding `bindingId` of `receipt` is refused so that its event starts it, or does not read. */
export function mappingRefusal(
  receipt: StartReceiptInspection,
  bindingId: string
): 'refused' | 'none' | { unread: string } {
  const damaged = receipt.damagedBindings.find(entry => entry.bindingId === bindingId);
  if (damaged) return { unread: damaged.error };
  const row = receipt.bindings.find(entry => entry.bindingId === bindingId);
  return row?.status === 'rejected' && refusalRedelivers(row.refusal) ? 'refused' : 'none';
}

/** The retry `acceptance` admitted, or undefined when its refusal was withdrawn since it was read. */
async function admitUnlessWithdrawn(
  admit: Admit,
  acceptance: SourceReceiptAcceptance
): Promise<Exclude<SourceAdmission, { outcome: 'conflict' }> | undefined> {
  let retried: SourceAdmission;
  try {
    retried = await admit(acceptance);
  } catch (error) {
    if (error instanceof RefusedStartWithdrawnError) return undefined;
    throw error;
  }
  // The once-key's digest is the same for every retry of one refusal.
  if (retried.outcome === 'conflict')
    throw new Error(
      `Retry ${String(acceptance.receipt.deliveryId)} conflicts with a recorded retry`
    );
  return retried;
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

/**
 * Says that the start asked for, the one named or the receipt's only one, was refused and then
 * withdrawn, or replaced by later work.
 */
function endedRefusal(
  receipt: StartReceiptInspection,
  bindingId: string | undefined
): NotRetried | undefined {
  const [asked, ...others] = receipt.bindings.filter(
    entry => bindingId === undefined || entry.bindingId === bindingId
  );
  if (asked === undefined || others.length > 0) return undefined;
  if (asked.replaced) {
    const { message } = new RefusedStartReplacedError(asked, asked.replaced.by);
    return { kind: 'not_refused', message };
  }
  if (!asked.withdrawn || asked.refusal === undefined) return undefined;
  const { message } = new RefusedStartWithdrawnError(asked);
  return { kind: 'not_refused', message };
}

/** The refused binding a retry is for: the one named, or the receipt's only refused one. */
function refusedBinding(
  receipt: StartReceiptInspection,
  bindingId: string | undefined
): StartBindingInspection | NotRetried {
  const ended = endedRefusal(receipt, bindingId);
  if (ended) return ended;
  const statuses = [
    ...receipt.bindings.map(entry => `binding ${entry.bindingId} is ${entry.status}`),
    ...receipt.damagedBindings.map(entry => `binding ${entry.bindingId} does not read`),
  ].join(', ');
  if (bindingId !== undefined) {
    const named = receipt.bindings.find(entry => entry.bindingId === bindingId);
    if (named?.status === 'rejected') return named;
    const damaged = receipt.damagedBindings.find(entry => entry.bindingId === bindingId);
    if (damaged)
      return {
        kind: 'not_refused',
        message: `${startSubject(recordedStart(receipt, receipt.id, bindingId))} does not read: ${damaged.error}`,
      };
    return {
      kind: 'not_refused',
      message:
        named === undefined
          ? noSuchBindingText(receipt, bindingId)
          : `${startSubject(named)} was not refused: it is ${named.status}.`,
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
      message: `Receipt ${receipt.id} refused ${String(refused.length)} starts (${refused.map(entry => entry.bindingId).join(', ')}); name the one to retry as binding (on the CLI: \`${retryStartCommand({ startId: null, receiptId: receipt.id, bindingId: '<binding-id>' })}\`)`,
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
  switch (file.kind) {
    case 'runEnded':
    case 'runFailed':
    case 'limitUsedUp':
      return run ? endedCheckout(run) : { refused: `run '${runId}' no longer exists` };
    case 'asksSettled': {
      const recorded = recordedCheckout(runId, run, file.trigger.workflowName);
      if (!run || 'handoff' in recorded) return recorded;
      const now = await askingCheckoutNow(run, endedCheckout, id => store.getWorkflowRun(id));
      if (!('handoff' in now)) return now;
      await store.updateWorkflowRun(run.id, { metadata: asksCheckoutMetadata(now) });
      return { handoff: now.handoff };
    }
  }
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
