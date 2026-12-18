import { z } from 'zod';
import { shellWord } from '../shell-word';
import { withdrawCommand } from '../trigger-commands';
import { fileSettingRefusalSchema } from './pack-settings';
import { type CheckoutHeld, checkoutHeldSchema, storedCheckoutHeldSchema } from './checkout-held';
import {
  stoppedLimitSchema,
  storedRefusalReasonSchema,
  triggerFileReportSchema,
  type StartRefusalReason,
} from './run-metadata';

/** How an operator releases a promised checkout; undefined when nothing but time does. */
export function checkoutRelease(held: CheckoutHeld): string | undefined {
  const list = `archon workflow runs --item ${held.itemKey === undefined ? '<key>' : shellWord(held.itemKey)} lists them`;
  switch (held.waitingFor) {
    case 'capacity':
      return `${withdrawCommand(held.requestId ?? '<request-id>')} releases it`;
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
 * How an event refused before a start was recorded can reach its binding again, which the
 * source plugin names on its acceptance of the event: a GitHub webhook delivery is redelivered (`redeliver`, by its
 * delivery id), a Standard Webhooks message is resent by its sender (`resend`, by its message
 * id), and an observed label add is made again (`readd_label`), since each add is its own
 * event. The engine keeps no event content, so nothing else starts it again
 * (`refusalRoute`).
 */
export const sourceRefusalRouteSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('redeliver'), deliveryId: z.string().min(1) }),
  z.object({ kind: z.literal('resend'), messageId: z.string().min(1) }),
  z.object({ kind: z.literal('readd_label'), label: z.string().min(1) }),
]);
export type SourceRefusalRoute = z.infer<typeof sourceRefusalRouteSchema>;

/**
 * Why a binding start was refused, stored on its binding row (`refusal`) by the write that
 * refuses it, so a read can name the reason without parsing `preparation_error`'s text:
 * a `StartRefusalReason`, `start_limit` with the limit's standing, `file_setting_missing`
 * with the setting it is about, `checkout_refused` with who held the checkout when another
 * start was promised it, a binding that cannot start with its file, why and the fix (`binding`), or `rejected_by_source` when the event was rejected before a start
 * was recorded, by the source plugin while mapping it or while its wake was resolved (its
 * reason stays in `preparation_error`, and `route` names how the event reaches the binding
 * again). A preparation refused at a bare stage (`launch_preparation_failed` and the like)
 * records what failed as `problem`: the error's text with credentials masked, cut to its first
 * `PROBLEM_MAX_LENGTH` (core's `preparation-refusal.ts`) characters with a note saying so. The
 * reader takes any length, since an older binary wrote it whole. An older binary drops it and
 * reads the stage alone. An item's stop records the limit
 * and the setting on its refused entry too. `reason` reads through `storedRefusalReasonSchema`,
 * so a code a newer binary writes still reads here.
 */
export const bindingRefusalSchema = z.object({
  reason: storedRefusalReasonSchema,
  limit: stoppedLimitSchema.optional(),
  fileSetting: fileSettingRefusalSchema.optional(),
  checkoutHeld: checkoutHeldSchema.optional(),
  binding: triggerFileReportSchema.optional(),
  route: sourceRefusalRouteSchema.optional(),
  problem: z.string().optional(),
  /** The required inputs an `inputs_missing` refusal had no value for. */
  inputs: z.array(z.string()).optional(),
});
export type BindingRefusal = z.infer<typeof bindingRefusalSchema>;
/**
 * A refusal as a binding row holds it, which a newer binary may have written: a `waitingFor`
 * or a route this one does not know reads as absent, and the reason and the run still read.
 */
export const storedBindingRefusalSchema = bindingRefusalSchema.extend({
  checkoutHeld: storedCheckoutHeldSchema.optional(),
  route: sourceRefusalRouteSchema.optional().catch(undefined),
});
/**
 * The run on another item whose end or settled asks caused a refused start, which a refusal
 * listed on its own item names (`refused_start`'s `causedBy`).
 */
export const refusalCauseSchema = z.object({ runId: z.string(), workflow: z.string() });
export type RefusalCause = z.infer<typeof refusalCauseSchema>;
/** The codes this binary writes into `BindingRefusal.reason`. */
export type BindingRefusalReason = StartRefusalReason | 'start_limit' | 'rejected_by_source';

/**
 * Whether a refusal with this reason was made after the start was recorded. A refusal made
 * while the binding's inputs were mapped (`inputs_unmapped`) recorded none: its binding keeps
 * only the template it would have started, to name its workflow and place it, and mapping
 * the same frozen run facts again refuses again. Read alone by a stop, which keeps no intent.
 */
export function refusalRecordsStart(reason: string): boolean {
  return reason !== 'inputs_unmapped';
}

/**
 * Whether `archon trigger retry` can start a refused binding again: it recorded the start it
 * would have made (`intent`), whatever its source, and was not refused while its inputs were
 * mapped (`refusalRecordsStart`). A source's refusal while mapping its event records no intent
 * at all, since nothing stores that event's content. A start a run caused that was refused
 * while mapping keeps its template as `intent` only to name and place it, so `intent` alone
 * does not mean a start was recorded: the reason check is part of the rule. The one rule:
 * every surface offers the retry by it, and the retry refuses by it; for a start a run
 * caused, the retry also checks its trigger file.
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
 * Whether a receipt's binding is offered `archon trigger retry`: it was refused, recorded its
 * start (`refusedStartRetryable`), and no retry has taken it on yet (`retriedBy`). A retried
 * refusal is offered through its retry, as the attention listing lists it; retrying it again
 * only replays that retry. Every surface that offers a retry from a receipt's bindings reads
 * this; the retry still checks for itself.
 */
export function refusedBindingRetryable(binding: {
  status: string;
  intent: unknown;
  refusal?: { reason: string } | null;
  retriedBy: string | null;
}): boolean {
  return (
    binding.status === 'rejected' &&
    binding.retriedBy === null &&
    refusedStartRetryable(binding.intent, binding.refusal)
  );
}

/**
 * What starts a refused binding again when `archon trigger retry` cannot
 * (`refusedStartRetryable`): the route its source named (`SourceRefusalRoute`); `source` for a
 * source rejection that names none (one an older Archon recorded, or a plugin that names no
 * route), which only the source delivering the event again starts; and `cause` for any other,
 * which its cause happening again starts. Never a retry, and never a fire: a source's binding
 * is not a trigger file `trigger fire` reads.
 */
type RefusalRoute = SourceRefusalRoute | { kind: 'source' } | { kind: 'cause' };

function refusalRoute(
  refusal: { reason: string; route?: SourceRefusalRoute } | null | undefined
): RefusalRoute {
  if (refusal?.route !== undefined) return refusal.route;
  return refusalRedelivers(refusal) ? { kind: 'source' } : { kind: 'cause' };
}

/**
 * What starts a refused start again when `archon trigger retry` cannot, by its route
 * (`refusalRoute`): one text for attention and the retry's refusal. A source's route names
 * only what works: the event delivered again, never a fire, which reads no source's binding.
 * The refusal it follows names what to fix: a binding's mapping, or the project or open waits
 * its wake resolves in.
 */
export function refusalRouteLine(
  refusal: { reason: string; route?: SourceRefusalRoute } | null | undefined
): string {
  const route = refusalRoute(refusal);
  // A process reads the sources file once, when it starts.
  const mapped =
    "it was refused before a start was recorded, and Archon keeps none of the event's content; fix what the refusal names, where a change to the sources file applies once the process that loads it restarts: the Archon server, or the wake watcher for an observed label (on the CLI: `archon serve` or `archon workflow wake --watch`); then";
  switch (route.kind) {
    case 'redeliver':
      return `${mapped} redeliver delivery ${route.deliveryId} from the GitHub webhook's Recent Deliveries, which maps it for this binding again`;
    case 'resend':
      return `${mapped} resend message ${route.messageId} from its sender, which maps it for this binding again`;
    case 'readd_label':
      return `${mapped} remove label '${route.label}' and add it again: each add is its own event`;
    case 'source':
      return `${mapped} let its source deliver the event again`;
    case 'cause':
      return 'it was refused while its inputs were mapped, so no start was recorded; fix what the refusal names, then start the stage by hand or let its cause happen again (a source delivering the event, a fire, or the run ending again)';
  }
}

/**
 * Whether a refusal is one a redelivery of its event evaluates again: the event was rejected
 * before a start was recorded, by its source while mapping it or while its wake was resolved
 * (`rejected_by_source`), which nothing but that event can start again, since no content of it
 * is stored. Every other refusal of a delivery was made after the start was recorded, so a
 * redelivery stays a replay and `archon trigger retry` starts it.
 */
export function refusalRedelivers(refusal: { reason: string } | null | undefined): boolean {
  return refusal?.reason === 'rejected_by_source';
}

/**
 * The refusal a rejected preparation records on its binding, the same in every store: its
 * reason and the detail that goes with it. Undefined for a failure that is prepared again
 * (`retryable`) and for a rejection that names no reason.
 */
export function rejectedPreparationRefusal(input: {
  retryable: boolean;
  refusal?: BindingRefusalReason;
  fileSetting?: BindingRefusal['fileSetting'];
  checkoutHeld?: BindingRefusal['checkoutHeld'];
  binding?: BindingRefusal['binding'];
  problem?: string;
  inputs?: string[];
}): BindingRefusal | undefined {
  const { retryable, refusal, fileSetting, checkoutHeld, binding, problem, inputs } = input;
  if (retryable || refusal === undefined) return undefined;
  return {
    reason: refusal,
    ...(fileSetting === undefined ? {} : { fileSetting }),
    ...(checkoutHeld === undefined ? {} : { checkoutHeld }),
    ...(binding === undefined ? {} : { binding }),
    ...(problem === undefined ? {} : { problem }),
    ...(inputs === undefined ? {} : { inputs }),
  };
}

/** A refusal as its column holds it: the reason, and the detail that goes with it. */
export function storedBindingRefusal(
  reason: BindingRefusalReason,
  detail: Omit<BindingRefusal, 'reason'> = {}
): string {
  return JSON.stringify({ reason, ...detail });
}
