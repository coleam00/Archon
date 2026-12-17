import { z } from 'zod';
import { shellWord } from '../shell-word';
import { retryCommand, withdrawCommand } from '../trigger-commands';
import { fileSettingRefusalSchema } from './pack-settings';
import {
  stoppedLimitSchema,
  triggerFileReportSchema,
  type StartRefusalReason,
} from './run-metadata';

/**
 * What a checkout promised to another start waits for: that start's preparation, its turn for
 * capacity, or the open asks or waits that will cause it. The one list of these values:
 * `WaitingHandoff` in `@archon/isolation` takes its discriminant from it.
 */
export const HANDOFF_WAITS = ['preparation', 'capacity', 'asks', 'waits'] as const;
export type HandoffWait = (typeof HANDOFF_WAITS)[number];

/**
 * Who held the checkout a `checkout_refused` start asked for: the run that holds it, or the run
 * that promised it to another start, with what that promise waited for. `requestId` goes with
 * `capacity`, `itemKey` with `asks` and `waits`. Facts only; `checkoutRelease` words the advice
 * when they are read.
 */
export const checkoutHeldSchema = z.object({
  runId: z.string(),
  waitingFor: z.enum(HANDOFF_WAITS).optional(),
  itemKey: z.string().optional(),
  requestId: z.string().optional(),
});
export type CheckoutHeld = z.infer<typeof checkoutHeldSchema>;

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
 * and the setting on its refused entry too. `reason` reads as any text, so a code a newer binary writes still
 * reads here.
 */
export const bindingRefusalSchema = z.object({
  reason: z.string().min(1),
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
  checkoutHeld: checkoutHeldSchema
    .extend({ waitingFor: checkoutHeldSchema.shape.waitingFor.catch(undefined) })
    .optional(),
  route: sourceRefusalRouteSchema.optional().catch(undefined),
});
/**
 * The run on another item whose end or settled asks caused a refused start, which a refusal
 * listed on its own item names (`refused_start`'s `causedBy`).
 */
export const refusalCauseSchema = z.object({ runId: z.string(), workflow: z.string() });
export type RefusalCause = z.infer<typeof refusalCauseSchema>;
/** The codes this binary writes into `BindingRefusal.reason`. */
export type BindingRefusalReason =
  | StartRefusalReason
  | 'start_limit'
  | 'rejected_by_source'
  /**
   * An operator-granted start whose refused start no longer waited for it: another retry of it
   * started, an end held, or work on its item was active or waiting. The grant is spent.
   */
  | 'item_not_stopped';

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
 * at all, since nothing stores that event's content. The one rule: every surface offers the
 * retry by it, and the retry refuses by it; for a start a run caused, the retry also checks
 * its trigger file.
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
 * Whether `archon trigger retry --grant` applies to a refusal: only a start refused at its
 * start limit on an item, which recorded the limit's standing (`limit`) and which the grant
 * admits as one more, granted start of that limit. A limited start on no item records no
 * standing: its cause is the missing item, which a grant does not fix, nor does it fix any
 * other refusal. The one rule: every surface offers the grant by it, and the retry refuses by it.
 */
export function refusalGrantable(
  refusal: { reason: string; limit?: unknown } | null | undefined
): boolean {
  return refusal?.reason === 'start_limit' && refusal.limit !== undefined;
}

/**
 * The `archon trigger retry` command for a refused binding, with `--grant` when its refusal is
 * one a grant gets past (`refusalGrantable`). Offer it only where `refusedStartRetryable`.
 */
export function refusedRetryCommand(
  receipt: string,
  binding: string | undefined,
  refusal: { reason: string; limit?: unknown } | null | undefined
): string {
  return retryCommand({
    receipt,
    ...(binding === undefined ? {} : { binding }),
    ...(refusalGrantable(refusal) ? { grant: true as const } : {}),
  });
}

/**
 * The offer to retry a refused start, for one whose start was recorded
 * (`refusedStartRetryable`), by the refusal it recorded: every surface that offers it says
 * this, and none claims more. A start refused at its start limit is offered the granted
 * retry (`refusalGrantable`), the operator's way past the limit; any other has a cause to fix
 * first. Whether a run-caused start's trigger file is unchanged is the retry's to check, so the
 * offer names that condition rather than asserting it.
 */
export function retryLine(
  receiptId: string,
  bindingId: string | undefined,
  refusal: { reason: string; limit?: { name: string } } | null | undefined
): string {
  const command = refusedRetryCommand(receiptId, bindingId, refusal);
  const unchanged =
    'a start a run caused starts again only while its trigger file is unchanged since the refusal';
  if (refusal?.limit !== undefined && refusalGrantable(refusal))
    return `one more start: ${command} (recorded as your grant; an asks-settled binding that grants '${refusal.limit.name}' allows one too; ${unchanged})`;
  return `once that is fixed, start it again from its recorded start: ${command} (${unchanged})`;
}

/**
 * What starts a refused binding again when `archon trigger retry` cannot
 * (`refusedStartRetryable`): the route its source named (`SourceRefusalRoute`); `source` for a
 * source rejection that names none (one an older Archon recorded, or a plugin that names no
 * route), which only the source delivering the event again starts; and `cause` for any other,
 * which its cause happening again starts. Never a retry, and never a fire: a source's binding
 * is not a trigger file `trigger fire` reads.
 */
export type RefusalRoute = SourceRefusalRoute | { kind: 'source' } | { kind: 'cause' };

export function refusalRoute(
  refusal: Pick<BindingRefusal, 'reason' | 'route'> | null | undefined
): RefusalRoute {
  if (refusal?.route !== undefined) return refusal.route;
  return refusalRedelivers(refusal) ? { kind: 'source' } : { kind: 'cause' };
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
