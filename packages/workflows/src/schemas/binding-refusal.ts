import { z } from 'zod';
import { shellWord } from '../shell-word';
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
      return `archon trigger withdraw ${held.requestId ?? '<request-id>'} releases it`;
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
 * Why a binding start was refused, stored on its binding row (`refusal`) by the write that
 * refuses it, so a read can name the reason without parsing `preparation_error`'s text:
 * a `StartRefusalReason`, `start_limit` with the limit's standing, `file_setting_missing`
 * with the setting it is about, `checkout_refused` with who held the checkout when another
 * start was promised it, a binding that cannot start with its file, why and the fix (`binding`), or `rejected_by_source` when the source plugin rejected the
 * event (its reason stays in `preparation_error`). An item's stop records the limit
 * and the setting on its refused entry too. `reason` reads as any text, so a code a newer binary writes still
 * reads here.
 */
export const bindingRefusalSchema = z.object({
  reason: z.string().min(1),
  limit: stoppedLimitSchema.optional(),
  fileSetting: fileSettingRefusalSchema.optional(),
  checkoutHeld: checkoutHeldSchema.optional(),
  binding: triggerFileReportSchema.optional(),
});
export type BindingRefusal = z.infer<typeof bindingRefusalSchema>;
/**
 * A refusal as a binding row holds it, which a newer binary may have written: a `waitingFor`
 * this one does not know reads as absent, and the reason and the run still read.
 */
export const storedBindingRefusalSchema = bindingRefusalSchema.extend({
  checkoutHeld: checkoutHeldSchema
    .extend({ waitingFor: checkoutHeldSchema.shape.waitingFor.catch(undefined) })
    .optional(),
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
}): BindingRefusal | undefined {
  const { retryable, refusal, fileSetting, checkoutHeld, binding } = input;
  if (retryable || refusal === undefined) return undefined;
  return {
    reason: refusal,
    ...(fileSetting === undefined ? {} : { fileSetting }),
    ...(checkoutHeld === undefined ? {} : { checkoutHeld }),
    ...(binding === undefined ? {} : { binding }),
  };
}

/** A refusal as its column holds it: the reason, and the detail that goes with it. */
export function storedBindingRefusal(
  reason: BindingRefusalReason,
  detail: Omit<BindingRefusal, 'reason'> = {}
): string {
  return JSON.stringify({ reason, ...detail });
}
