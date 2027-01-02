import { z } from 'zod';
import { redactCredentialText } from '@archon/paths/credential-redaction';
import { type MappingFault, mappingFaultSchema } from './mapping-fault';
import { type RecordedRoute, recordedRouteSchema } from './refusal-route';
import {
  type ReceiptStartName,
  retryLine,
  retryStartCommand,
  withdrawCommand,
} from '../start-commands';
import { startAndEnd } from '../start-and-end';
import { getItemCommand } from '../item-get-command';
import { latestReceiptsCommand } from '../trigger-commands';
import { fileSettingRefusalSchema } from './pack-settings';
import {
  OPERATOR_START_BINDING_ID,
  type SourceReceiptAcceptance,
  type StartCause,
} from './resource-start';
import { type CheckoutHeld, checkoutHeldSchema, storedCheckoutHeldSchema } from './checkout-held';
import {
  stoppedLimitSchema,
  storedRefusalReasonSchema,
  triggerFileReportSchema,
  type StartRefusalReason,
} from './run-metadata';

/** How an operator releases a promised checkout; undefined when nothing but time does. */
export function checkoutRelease(held: CheckoutHeld): string | undefined {
  // The run that left the asks or waits is on their item.
  const list = `${getItemCommand({ run: held.runId })} lists them`;
  switch (held.waitingFor) {
    case 'capacity':
      return `${withdrawCommand({ startId: held.requestId ?? '<start-id>' })} releases it`;
    case 'asks':
      return `answer or withdraw them; ${list}`;
    case 'waits':
      return list;
    case 'preparation':
    case undefined:
      return undefined;
  }
}

/**
 * Why a binding start was refused, stored on its binding row (`refusal`) by the write that refuses
 * it, so a read can name the reason without parsing `preparation_error`'s text: a
 * `StartRefusalReason`, `start_limit` with the limit's standing, `file_setting_missing` with the
 * setting it is about, `checkout_refused` with who held the checkout when another start was
 * promised it, a binding that cannot start with its file, why and the fix (`binding`), or
 * `rejected_by_source` when the event was rejected before a start was recorded, by the source
 * plugin while mapping it, at admission for the binding's run-as user, or while its wake was
 * resolved (its reason is recorded as `problem` too, and uncut in `preparation_error`, and `route`
 * names how the event reaches the binding again; `fault` names what in the rule is at fault, when
 * its source or admission rejected it). A preparation refused at a bare stage
 * (`launch_preparation_failed` and the like) records what failed as `problem` too, and so does a
 * hand-off or a wake refused with no `binding` report. Each is stored through `storedProblem`,
 * masked and cut. The reader takes any length, since an older binary wrote it whole. An older
 * binary drops it and reads the stage alone. An item's stop records the limit and the setting on
 * its refused entry too. `reason` reads through `storedRefusalReasonSchema`, so a code a newer
 * binary writes still reads here.
 */
export const bindingRefusalSchema = z.object({
  reason: storedRefusalReasonSchema,
  limit: stoppedLimitSchema.optional(),
  fileSetting: fileSettingRefusalSchema.optional(),
  checkoutHeld: checkoutHeldSchema.optional(),
  binding: triggerFileReportSchema.optional(),
  route: recordedRouteSchema.optional(),
  fault: mappingFaultSchema.optional(),
  problem: z.string().optional(),
  /** The required inputs an `inputs_missing` refusal had no value for. */
  inputs: z.array(z.string()).optional(),
});
export type BindingRefusal = z.infer<typeof bindingRefusalSchema>;

/**
 * The longest `problem` a refusal stores. A git or setup error can run to pages; its start
 * names the step and its end is what the program said last, so both are kept, and attention, the
 * CLI and the console show what is stored whole.
 */
export const PROBLEM_MAX_LENGTH = 2000;

/**
 * A refusal's `problem` as an operator may see it: remote addresses and every secret Archon
 * knows masked (`redactCredentialText`), then cut to `maxLength` characters of its start and its
 * end, most of them the end, saying how many are left out. Every writer of `problem` stores
 * through it, and so does a failed launch's error.
 */
export function storedProblem(text: string, maxLength = PROBLEM_MAX_LENGTH): string {
  const start = Math.floor(maxLength / 4);
  // Mask before the cut, so a secret the cut splits cannot survive in part.
  return startAndEnd(redactCredentialText(text), { start, end: maxLength - start });
}

/**
 * `acceptance` with every text that says why its bindings started nothing masked
 * (`redactCredentialText`) and not cut. Both stores write a receipt through it, so no reader has
 * to mask, and `refusedAcceptance` returns through it, since the run's stop and closing message
 * carry its text too. Masking twice changes nothing.
 */
export function maskedAcceptance(acceptance: SourceReceiptAcceptance): SourceReceiptAcceptance {
  const { reason, evaluatedBindings } = acceptance;
  return {
    ...acceptance,
    ...(reason === undefined ? {} : { reason: redactCredentialText(reason) }),
    ...(evaluatedBindings === undefined
      ? {}
      : { evaluatedBindings: evaluatedBindings.map(maskedEvaluated) }),
  };
}

type EvaluatedBinding = NonNullable<SourceReceiptAcceptance['evaluatedBindings']>[number];

function maskedEvaluated(evaluated: EvaluatedBinding): EvaluatedBinding {
  const { refused } = evaluated;
  const masked = { ...evaluated, reason: redactCredentialText(evaluated.reason) };
  if (refused?.binding === undefined) return masked;
  const binding = { ...refused.binding, reason: redactCredentialText(refused.binding.reason) };
  return { ...masked, refused: { ...refused, binding } };
}

/**
 * A refusal as a binding row holds it, which a newer binary may have written: a `waitingFor`
 * or a route this one does not know reads as absent, and the reason and the run still read. A
 * fault it does not know reads as `unnamed`, so its message is still listed.
 */
export const storedBindingRefusalSchema = bindingRefusalSchema.extend({
  checkoutHeld: storedCheckoutHeldSchema.optional(),
  route: recordedRouteSchema.optional().catch(undefined),
  fault: mappingFaultSchema.optional().catch({ kind: 'unnamed' }),
});
/**
 * The run on another item whose end or settled asks caused a refused start, which a refusal
 * listed on its own item names (`refused_start`'s `causedBy`).
 */
export const refusalCauseSchema = z.object({ runId: z.string(), workflow: z.string() });
export type RefusalCause = z.infer<typeof refusalCauseSchema>;

/**
 * The messages one rule of `source` refused for the same `fault`, on no item, which attention
 * lists as one entry: how many are neither started since nor withdrawn, how many of those
 * Archon kept, which `archon start retry --same-fault` starts, and when the first and the last
 * of them came. A message sent again counts once, at the time it first came.
 */
export const refusedMessagesSchema = z.object({
  /** The source instance the messages came to. */
  source: z.string(),
  count: z.number().int().positive(),
  kept: z.number().int().nonnegative(),
  firstReceivedAt: z.string().datetime(),
  lastReceivedAt: z.string().datetime(),
});
/** Those messages as a store lists them; `key` names the entry and holds while they come and go. */
export type RefusedMessages = z.infer<typeof refusedMessagesSchema> & { key: string };
/** The codes this binary writes into `BindingRefusal.reason`. */
export type BindingRefusalReason = StartRefusalReason | 'start_limit' | 'rejected_by_source';

/**
 * Whether a refusal with this reason was made after the start was recorded. Two are made
 * before: a refusal while the binding's inputs were mapped (`inputs_unmapped`), where mapping
 * the same frozen run facts again refuses again, and an event's rejection while it was mapped,
 * admitted or its wake resolved (`rejected_by_source`), which only the event itself starts.
 * Their bindings keep only the template they would have started, to name the workflow and
 * place the refusal in its project. Read alone by a stop, which keeps no intent.
 */
export function refusalRecordsStart(reason: string): boolean {
  return reason !== 'inputs_unmapped' && reason !== 'rejected_by_source';
}

/**
 * Whether `archon start retry` can start a refused binding again from its recorded start: it
 * recorded the one it would have made (`intent`), whatever its source, and was not refused while
 * its inputs were mapped (`refusalRecordsStart`). A source's rejection, and a start a run caused that was
 * refused while mapping, keep their template as `intent` only to name and place it, so
 * `intent` alone does not mean a start was recorded: the reason check is part of the rule.
 * For a start a run caused, the retry also checks its trigger file. A source's rejection is
 * retried from its kept message instead: `refusalRetryable` is the rule for any refusal.
 */
export function refusedStartRetryable<T>(
  intent: T | null | undefined,
  refusal: { reason: string } | null | undefined
): intent is T {
  return (
    intent !== null &&
    intent !== undefined &&
    (refusal === null || refusal === undefined || refusalRecordsStart(refusal.reason))
  );
}

/**
 * Whether `archon start retry` can start a refused binding again: from the start it recorded
 * (`refusedStartRetryable`), or from the message its source refused, while that is kept. The one
 * rule: every surface offers the retry by it, and the retry refuses by it.
 */
export function refusalRetryable(refused: {
  intent: unknown;
  refusal?: { reason: string } | null;
  messageKept?: boolean;
}): boolean {
  return (
    refusedStartRetryable(refused.intent, refused.refusal) ||
    (refused.messageKept === true && refusalRedelivers(refused.refusal))
  );
}

/**
 * Whether an event from a source (a webhook, a label, a comment) made a start, given its `cause`
 * and the source its receipt stored. A fire by hand has the same cause but stores the trigger file
 * it read (`firedSource`), which no event does.
 */
export const madeByEvent = (cause: StartCause | null, firedSource: unknown): boolean =>
  cause?.kind === 'receipt' && (firedSource ?? null) === null;

/**
 * Whether a refused start stands until it is retried, whatever starts later on its item or from
 * its rule: an event made it and its start was recorded. No later work reads the event, so only
 * the retry answers it. One with no recorded start has no such retry and does not stand alone.
 */
export const refusalStandsAlone = (refused: {
  cause: StartCause | null;
  firedSource: unknown;
  intent: unknown;
  refusal: { reason: string } | null | undefined;
}): boolean =>
  madeByEvent(refused.cause, refused.firedSource) &&
  refusedStartRetryable(refused.intent, refused.refusal);

/**
 * Whether a receipt's binding is offered `archon start retry`: it was refused, can be retried
 * (`refusalRetryable`), and no retry has taken it on yet (`retriedBy`). A retried
 * refusal is offered through its retry, as the attention listing lists it; retrying it again
 * only replays that retry. Every surface that offers a retry from a receipt's bindings reads
 * this; the retry still checks for itself.
 */
export function refusedBindingRetryable(binding: {
  status: string;
  intent: unknown;
  refusal?: { reason: string } | null;
  messageKept?: boolean;
  retriedBy: string | null;
}): boolean {
  return binding.status === 'rejected' && binding.retriedBy === null && refusalRetryable(binding);
}

/**
 * What starts a refused binding again when `archon start retry` cannot
 * (`refusalRetryable`): the route it recorded (`RecordedRoute`); `source` for a
 * source rejection that names none (one an older Archon recorded, or a plugin that names no
 * route), which the source delivering the event again starts; `unkept` for a refusal
 * made after its start was recorded (`refusalRecordsStart`) whose start is not kept (no
 * intent, or a stop that recorded it not retryable); and `cause` for any other, refused while
 * its inputs were mapped. Both are started again by their cause happening again. Never a
 * retry, and never a fire: a source's binding is not a trigger file `trigger fire` reads.
 */
type RefusalRoute = RecordedRoute | { kind: 'source' } | { kind: 'cause' } | { kind: 'unkept' };

function refusalRoute(
  refusal: { reason: string; route?: RecordedRoute } | null | undefined
): RefusalRoute {
  if (refusal?.route !== undefined) return refusal.route;
  if (refusalRedelivers(refusal)) return { kind: 'source' };
  return refusal && refusalRecordsStart(refusal.reason) ? { kind: 'unkept' } : { kind: 'cause' };
}

/** Where an event binding is fixed, and when the fix applies. */
const BINDING_CHANGE =
  "a change to an event binding (on the CLI: `archon event list` names its file) applies on the running watcher's next pass, with no restart";

/**
 * What gives a binding a run-as user this install knows. It also reaches chat and MCP, in the
 * stored problem of a refused start, so its command is labelled.
 */
export const RUN_AS_USER_CHANGE =
  'set runAsUserId to a user this install knows (on the CLI: `archon trigger whoami` prints yours)';

/** What starts one of the messages a rule refused without a retry, by the route their refusal recorded. */
function messageStartsAgainText(refusal: Parameters<typeof refusalRoute>[0]): string {
  const starts = 'each message starts, and leaves this entry, when';
  const route = refusalRoute(refusal);
  switch (route.kind) {
    case 'redeliver':
      return `${starts} it is redelivered from the GitHub webhook's Recent Deliveries`;
    case 'resend':
      return `${starts} its sender sends it again with the same id and body`;
    case 'readd_label':
      return `remove label '${route.label}' and add it again; each add is its own event, so the refused one stays in this entry until it is withdrawn`;
    default:
      return `${starts} its source delivers it again`;
  }
}

/**
 * What to fix for the messages a rule refused (`RefusedMessages`), and what then starts them: one
 * retry for those Archon kept, up to the newest, which `start` names, and the source for the others.
 */
export function refusedMessagesFixLines(
  start: ReceiptStartName &
    NonNullable<Parameters<typeof refusalRoute>[0]> & { fault?: MappingFault },
  { count, kept }: Pick<RefusedMessages, 'count' | 'kept'>
): string[] {
  const fix =
    start.fault?.kind === 'run_as'
      ? `${RUN_AS_USER_CHANGE}, where ${BINDING_CHANGE}`
      : `fix the binding, where ${BINDING_CHANGE}; or, when what the source sends is wrong, correct it there for later messages`;
  const retry = retryStartCommand(start, { sameFault: true });
  const again = messageStartsAgainText(start);
  if (kept === count)
    return [
      fix,
      `then start ${count === 1 ? 'it' : `all ${String(count)}, each once`}, from what Archon kept: ${retry}`,
      `or without that command: ${again}`,
    ];
  const ids = `${latestReceiptsCommand()} prints the latest receipts of every source, each refused message among them with its id under \`refusal.route\`; an older message is not in it`;
  return kept === 0
    ? [
        fix,
        `then ${again}`,
        `archon start retry does not apply, since Archon kept none of ${count === 1 ? 'this message' : 'these messages'}; ${ids}`,
      ]
    : [
        fix,
        `then start the ${String(kept)} that Archon kept, each once: ${retry}`,
        `it did not keep the other ${String(count - kept)}, which only the source starts: ${again}; ${ids}`,
      ];
}

/**
 * What starts a refused start again when `archon start retry` cannot, by its route
 * (`refusalRoute`): one text for attention and the retry's refusal. A source's route names
 * only what works: the event delivered again, never a fire, which reads no source's binding.
 * The refusal it follows names what to fix: a binding's mapping, or the project or open waits
 * its wake resolves in.
 */
export function refusalRouteLine(
  refusal: { reason: string; route?: RecordedRoute } | null | undefined
): string {
  const route = refusalRoute(refusal);
  const mapped = `it was refused before a start was recorded, and Archon kept none of the event's content; fix what the refusal names, where ${BINDING_CHANGE}; then`;
  switch (route.kind) {
    case 'redeliver':
      return `${mapped} redeliver delivery ${route.deliveryId} from the GitHub webhook's Recent Deliveries, which maps it for this binding again`;
    case 'resend':
      return `${mapped} resend message ${route.messageId} from its sender, which maps it for this binding again`;
    case 'readd_label':
      return `${mapped} remove label '${route.label}' and add it again: each add is its own event`;
    case 'source':
      return `${mapped} let its source deliver the event again`;
    case 'wake':
      return "it was refused while its wake carried the waiting run's inputs or checkout, so no start was recorded, and once its wait has closed no event meets it; start the stage by hand: `archon workflow run` on its item, with the inputs it requires";
    case 'cause':
      return 'it was refused while its inputs were mapped, so no start was recorded; fix what the refusal names, then start the stage by hand or let its cause happen again (a source delivering the event, a fire, or the run ending again)';
    case 'unkept':
      return 'it was refused after its start was recorded, but that start is not kept, so there is nothing to retry; fix what the refusal names, then start the stage by hand or let its cause happen again (a source delivering the event, a fire, or the run ending again)';
  }
}

/**
 * What moves a refused start on, on a stop, in the refused-start listing and in a fire's answer:
 * the retry when `archon start retry` accepts it, else the route that works. Whether its
 * trigger file changed since is the retry's to check, so the offer names that condition
 * (`retryLine`).
 */
export function retryOrRouteLine(
  start: ReceiptStartName,
  refusal: Parameters<typeof refusalRouteLine>[0] & Parameters<typeof retryLine>[1],
  retryable: boolean
): string {
  return retryable
    ? retryLine(start, refusal)
    : `archon start retry does not apply: ${refusalRouteLine(refusal)}`;
}

/**
 * What brings a refused start back to its binding, by its route (`refusalRoute`), for the
 * line in attention that says what clears it: a source's event delivered again, which
 * `trigger fire` cannot do, since it reads no source's binding; else the binding firing.
 */
export function refusalStartsAgainText(
  start: Parameters<typeof refusalRoute>[0] & { bindingId: string }
): string {
  const route = refusalRoute(start);
  const starts = `binding ${start.bindingId} starts it`;
  switch (route.kind) {
    case 'redeliver':
      return `delivery ${route.deliveryId} is redelivered and ${starts}`;
    case 'resend':
      return `message ${route.messageId} is resent and ${starts}`;
    case 'readd_label':
      return `label '${route.label}' is added again and ${starts}`;
    case 'source':
      return `its source delivers the event again and ${starts}`;
    case 'wake':
    case 'cause':
    case 'unkept':
      return `binding ${start.bindingId} fires again and starts it`;
  }
}

/**
 * What clears a refused start from attention, on its own entry and on its item's stop: the one
 * wording of the rule in core's `replaced-starts.ts`.
 */
export function refusalClearsText(
  start: Parameters<typeof itemlessRefusalClearsText>[0] &
    Parameters<typeof refusalStartsAgainText>[0] & {
      itemKey: string | null;
      restartOf?: string;
      limit?: unknown;
      workflow: string | null;
      standsAlone?: boolean;
      withdrawable?: boolean;
    }
): string {
  const { itemKey, bindingId, workflow } = start;
  if (itemKey === null) return itemlessRefusalClearsText(start);
  if (start.standsAlone)
    return `this start stays until it is retried${start.withdrawable ? ' or withdrawn' : ''}: an event made it, and no run on item ${itemKey} answers it`;
  const clears = `this start clears when a run of ${workflow ?? 'its workflow'} starts on item ${itemKey}`;
  if (start.timer)
    return `${clears}, or when binding ${bindingId} next starts there, from a tick or a fire; a refusal of that start takes its place, so read its id here again before you retry it`;
  return start.restartOf !== undefined || start.limit !== undefined
    ? clears
    : `${clears}, or when ${refusalStartsAgainText(start)}`;
}

/**
 * What takes a refused start on no item off the list (`listStoredRefusedStarts`): a timer's stands
 * for its rule, which starts again by itself, any other for itself. The withdrawal, which clears
 * either, is offered beside this (`leavesAttentionLine` in the attention text).
 */
function itemlessRefusalClearsText({
  bindingId,
  retryable,
  timer = false,
}: {
  bindingId: string;
  retryable: boolean;
  timer?: boolean;
}): string {
  if (bindingId === OPERATOR_START_BINDING_ID)
    return 'this clears when it is retried; a retry refused at once says so in its own answer';
  if (timer)
    return `this is binding ${bindingId}'s newest start: it clears when the binding next starts, from a tick or a fire${retryable ? ', a retry included' : ''}, and a refusal of that start takes its place; removing the binding does not clear it`;
  return `this stays until it is ${retryable ? 'retried or ' : ''}withdrawn: a later start of binding ${bindingId} does not clear it, and neither does removing the binding`;
}

/**
 * Whether a refusal is one a redelivery of its event evaluates again: the event was rejected
 * before a start was recorded, by its source while mapping it, at admission for its binding's
 * run-as user, or while its wake was resolved (`rejected_by_source`), which nothing but that event
 * can start: delivered again, or as Archon kept it. Every other refusal of a delivery was made
 * after the start was recorded, so a redelivery stays a replay and `archon start retry` starts it.
 */
export function refusalRedelivers(refusal: { reason: string } | null | undefined): boolean {
  return refusal?.reason === 'rejected_by_source';
}

/**
 * The refusal a rejected preparation records on its binding, the same in every store: its
 * reason and the detail that goes with it. Undefined for a rejection that names no reason.
 */
export function rejectedPreparationRefusal(input: {
  refusal?: BindingRefusalReason;
  fileSetting?: BindingRefusal['fileSetting'];
  checkoutHeld?: BindingRefusal['checkoutHeld'];
  binding?: BindingRefusal['binding'];
  problem?: string;
  inputs?: string[];
}): BindingRefusal | undefined {
  const { refusal, fileSetting, checkoutHeld, binding, problem, inputs } = input;
  if (refusal === undefined) return undefined;
  return {
    reason: refusal,
    ...(fileSetting === undefined ? {} : { fileSetting }),
    ...(checkoutHeld === undefined ? {} : { checkoutHeld }),
    ...(binding === undefined ? {} : { binding }),
    ...(problem === undefined ? {} : { problem }),
    ...(inputs === undefined ? {} : { inputs }),
  };
}

/**
 * The refusal a binding that started nothing records with its receipt, the same in every store. An
 * unmatched binding was not refused; a rejection is the hand-off's, with the binding's own report
 * when it cannot start, or a wake's refused while it mapped, with its `wake` route. Any other was
 * made before a start was recorded, by the source while mapping the event, by admission for the
 * run-as user or by the wake's resolution (`rejected_by_source`): only the event coming back
 * starts it, so it records the route its source named for that (`refusalRedelivers`), the `fault`
 * its source or admission named, which lists it in attention when it is on no item
 * (`messageEntryKey`), and the reason as `problem`, masked and cut (`storedProblem`), so attention
 * shows what to fix. The binding's error is the same reason masked but not cut
 * (`maskedAcceptance`), for `start inspect` and older binaries.
 */
export function evaluatedBindingRefusal(
  evaluated: EvaluatedBinding,
  route: SourceReceiptAcceptance['route']
): BindingRefusal | undefined {
  if (evaluated.status !== 'rejected') return undefined;
  if (evaluated.refused !== undefined) {
    const { workflow: _workflow, reason, ...detail } = evaluated.refused;
    return { reason, ...detail };
  }
  return {
    reason: 'rejected_by_source' satisfies BindingRefusalReason,
    ...(route === undefined ? {} : { route }),
    ...(evaluated.fault === undefined ? {} : { fault: evaluated.fault }),
    problem: storedProblem(evaluated.reason),
  };
}

/**
 * `refusal` for a reader that is not inspecting its receipt. The `problem` beside a `fault` is
 * mostly the source's, which may quote the event, so it is left out and the fault says why.
 */
export function withoutSourceText(refusal: BindingRefusal): BindingRefusal {
  if (refusal.fault === undefined) return refusal;
  const { problem: _problem, ...shown } = refusal;
  return shown;
}

/** A refusal as its column holds it: the reason, and the detail that goes with it. */
export function storedBindingRefusal(
  reason: BindingRefusalReason,
  detail: Omit<BindingRefusal, 'reason'> = {}
): string {
  return JSON.stringify({ reason, ...detail });
}
