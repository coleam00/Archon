/**
 * `archon start retry` of an event its source refused while mapping it: the message Archon kept
 * (`IStartWithdrawalStore.keptMessage`) is mapped again by its source and binding as their files
 * are now, and takes the way a redelivery takes (`redeliverMappingRefusals`), so a retry and a
 * resend of one message make one start between them. One message by its receipt, or with
 * `--same-fault` every one an attention entry lists up to a named one.
 *
 * What the plugin throws or returns may quote the message, so neither is logged nor reported.
 */
import { createLogger } from '@archon/paths';
import type { KeptMessage, StartReceiptInspection } from '@archon/workflows/resource-start-store';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { RefusedStartWithdrawnError } from '@archon/workflows/schemas/start-acceptance';
import type { IWorkflowStore } from '@archon/workflows/store';
import { sourcePluginAcceptanceSchema } from '@archon/workflows/webhook-source-plugin';
import { knownUserIn } from './binding-acceptance';
import { createEventSet, type EventSetSnapshot } from './event-set';
import type { WorkflowHost } from './host-store';
import type { BundledSourcePlugins } from './load-source-plugin';
import { recordedStart } from '@archon/workflows/recorded-starts';
import { type NoMessageEntry, refusedMessageEntry } from './refused-message-entry';
import {
  type KeptMessageRetry,
  type RetriedStart,
  type RetryRefusedStartResult,
  mappingRefusal,
  redeliverMappingRefusals,
} from './retry-start';
import { admitSourceAcceptance, SourceAcceptanceRefusedError } from './source-admission';

const log = createLogger('kept-message-retry');

/** The source could not map the message again, and why, in words that quote none of it. */
class NotMappedError extends Error {}

/**
 * The retry of kept messages over `host`, for one command: it reads the event files once, when
 * the first message needs them. Never a server's running set, which keeps a file's last good
 * version while the file does not load.
 */
export function keptMessageRetry(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  bundled: BundledSourcePlugins
): KeptMessageRetry {
  const { store } = host.deps;
  let read: Promise<EventSetSnapshot> | undefined;
  const events = (): Promise<EventSetSnapshot> =>
    (read ??= createEventSet({ host: 'read', bundled }).refresh());
  const admission = {
    acceptReceipt: (input: SourceReceiptAcceptance) => store.acceptStartReceipt(input),
    isKnownUser: knownUserIn(host.records.users),
    hasDeliveryReceipt: store.hasStartReceiptForDelivery,
  };
  return async (refused, bindingId) => {
    const kept = await store.keptMessage(refused.id);
    if (kept === null) return withoutMessage(store, refused, bindingId);
    try {
      const mapped = await mapKept(await events(), kept, bindingId);
      const [retry] = await redeliverMappingRefusals(
        id => store.getStartReceipt(id),
        acceptance => admitSourceAcceptance(admission, kept.sourceInstanceId, acceptance, 'throw'),
        kept.receiptId,
        mapped,
        bindingId
      );
      switch (retry?.kind) {
        case undefined:
          throw new NotMappedError(
            `Source '${kept.sourceInstanceId}' did not say what binding '${bindingId}' makes of the message.`
          );
        case 'written': {
          const { acceptance, receiptId } = retry;
          const [evaluated] = [...acceptance.bindings, ...(acceptance.evaluatedBindings ?? [])];
          return {
            kind: 'retried',
            receiptId,
            replay: false,
            bindingId,
            bindingRevision: evaluated?.bindingRevision ?? null,
            snapshot: false,
            granted: false,
            acceptance,
          };
        }
        case 'retried':
          return replayOf(retry.receipt, bindingId);
        case 'not_refused':
          return withdrawn(refused, bindingId);
        case 'unread':
          return { kind: 'not_refused', message: retry.error };
      }
    } catch (error) {
      if (error instanceof NotMappedError || error instanceof SourceAcceptanceRefusedError)
        return { kind: 'not_retryable', message: error.message };
      throw error;
    }
  };
}

/** The kept message mapped again by the source that runs `bindingId` in `events`. */
async function mapKept(
  events: EventSetSnapshot,
  { sourceInstanceId, deliveryId, contentDigest, receiptId, request }: KeptMessage,
  bindingId: string
): Promise<SourceReceiptAcceptance> {
  const source = events.sources.find(entry => entry.sourceInstanceId === sourceInstanceId);
  if (!source?.bindings.some(({ entry }) => entry.binding.bindingId === bindingId)) {
    const faults = events.faults.map(({ file, reason }) => `${file}: ${reason}`).join('; ');
    throw new NotMappedError(
      `Binding '${bindingId}' of source '${sourceInstanceId}' does not load, so nothing maps the message (on the CLI: \`archon event list\`).${faults === '' ? '' : ` These event files do not load: ${faults}`}`
    );
  }
  const { kept } = source.plugin;
  if (kept === undefined)
    throw new NotMappedError(
      `Source '${sourceInstanceId}' cannot map a kept message, so only the source delivering it again starts it.`
    );
  let mapped: SourceReceiptAcceptance;
  try {
    mapped = sourcePluginAcceptanceSchema.parse(await kept.map(request));
  } catch (error) {
    const failure = error instanceof Error ? error.constructor.name : typeof error;
    log.error({ sourceInstanceId, receiptId, stage: 'map_kept', failure }, 'webhook_source_failed');
    throw new NotMappedError(
      `The plugin of source '${sourceInstanceId}' failed to map the message (${failure}); what it said may quote the message, so it is not shown.`
    );
  }
  const { receipt } = mapped;
  if (
    receipt.sourceInstanceId !== sourceInstanceId ||
    receipt.deliveryId !== deliveryId ||
    receipt.contentDigest !== contentDigest
  )
    throw new NotMappedError(
      `Source '${sourceInstanceId}' mapped the message as another one, so it was not started.`
    );
  return mapped;
}

const withdrawn = (
  refused: StartReceiptInspection,
  bindingId: string
): RetryRefusedStartResult => ({
  kind: 'not_refused',
  message: new RefusedStartWithdrawnError(recordedStart(refused, refused.id, bindingId)).message,
});

/** The retry that already took the message on, as recorded: nothing was written for it now. */
function replayOf(receipt: StartReceiptInspection, bindingId: string): RetriedStart {
  const row = receipt.bindings.find(entry => entry.bindingId === bindingId);
  return {
    kind: 'retried',
    receiptId: receipt.id,
    replay: true,
    bindingId,
    bindingRevision: row?.bindingRevision ?? null,
    snapshot: false,
    granted: false,
    acceptance: { outcome: receipt.outcome },
  };
}

/** Why no message is kept for a refusal: it was started or withdrawn since, or never kept. */
async function withoutMessage(
  store: Pick<IWorkflowStore, 'getStartReceipt'>,
  refused: StartReceiptInspection,
  bindingId: string
): Promise<RetryRefusedStartResult | { kind: 'not_kept' }> {
  let last = refused;
  for (let next: string | null = refused.id; next !== null; ) {
    const receipt = await store.getStartReceipt(next);
    if (receipt === null) break;
    last = receipt;
    next = receipt.bindings.find(entry => entry.bindingId === bindingId)?.retriedBy ?? null;
  }
  if (mappingRefusal(last, bindingId) === 'refused') return { kind: 'not_kept' };
  return last.id === refused.id ? withdrawn(refused, bindingId) : replayOf(last, bindingId);
}

/** What a retry did with one message of an entry. */
export type MessageRetry = { startId: string | null; receiptId: string } & (
  | { retried: RetriedStart }
  | { notStarted: string }
);

export type RetrySameFaultResult = { bindingId: string; messages: MessageRetry[] } | NoMessageEntry;

/**
 * Retry every message attention lists in one entry with the one receipt `id` recorded, up to that
 * one, oldest first (`refusedMessageEntry`). Each is a retry of its own, so one that fails is
 * reported and the others go on.
 */
export async function retrySameFault(
  store: Pick<IWorkflowStore, 'getStartReceipt' | 'refusedMessagesUpTo'>,
  retryKept: KeptMessageRetry,
  id: string,
  named: string | undefined
): Promise<RetrySameFaultResult> {
  const entry = await refusedMessageEntry(store, id, named);
  if ('code' in entry) return entry;
  const { bindingId, receiptIds } = entry;
  const messages: MessageRetry[] = [];
  for (const receiptId of receiptIds) {
    let startId: string | null = null;
    try {
      const refused = await store.getStartReceipt(receiptId);
      if (refused === null) throw new Error('its receipt is gone');
      ({ startId } = recordedStart(refused, receiptId, bindingId));
      const result = await retryKept(refused, bindingId);
      messages.push({
        startId,
        receiptId,
        ...(result.kind === 'retried' ? { retried: result } : { notStarted: notStarted(result) }),
      });
    } catch (error) {
      log.error({ err: error as Error, receiptId, bindingId }, 'kept_message_retry_failed');
      messages.push({ startId, receiptId, notStarted: (error as Error).message });
    }
  }
  return { bindingId, messages };
}

const notStarted = (
  result: Exclude<Awaited<ReturnType<KeptMessageRetry>>, RetriedStart>
): string =>
  result.kind === 'not_kept'
    ? 'Archon did not keep this message, so only its source delivering it again starts it.'
    : result.message;
