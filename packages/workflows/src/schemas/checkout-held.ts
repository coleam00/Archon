import { z } from 'zod';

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

/** Who held the checkout, as a newer binary may have stored it: an unknown wait reads as absent. */
export const storedCheckoutHeldSchema = checkoutHeldSchema.extend({
  waitingFor: checkoutHeldSchema.shape.waitingFor.catch(undefined),
});
