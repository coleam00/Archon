import { z } from 'zod';

/**
 * How an event refused before a start was recorded can reach its binding again, which the
 * source plugin names on its acceptance of the event: a GitHub webhook delivery is redelivered
 * (`redeliver`, by its delivery id), a Standard Webhooks message is resent by its sender
 * (`resend`, by its message id), and an observed label add is made again (`readd_label`),
 * since each add is its own event. The engine keeps no event content, so nothing else starts
 * it again (`refusalRoute`).
 */
export const sourceRefusalRouteSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('redeliver'), deliveryId: z.string().min(1) }),
  z.object({ kind: z.literal('resend'), messageId: z.string().min(1) }),
  z.object({ kind: z.literal('readd_label'), label: z.string().min(1) }),
]);
export type SourceRefusalRoute = z.infer<typeof sourceRefusalRouteSchema>;

/**
 * The route a refusal records, on its binding row and on the stop it makes: its source's, or
 * `wake` for a wake refused while it carried the waiting run's inputs or checkout, which only
 * a start by hand moves on once its wait has closed (`resolveWake`). Its own module, so the
 * refusal and the stop schemas both read it.
 */
export const recordedRouteSchema = z.discriminatedUnion('kind', [
  ...sourceRefusalRouteSchema.options,
  z.object({ kind: z.literal('wake') }),
]);
export type RecordedRoute = z.infer<typeof recordedRouteSchema>;
