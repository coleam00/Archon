import { attentionNoticeKindSchema } from '@archon/workflows/schemas/attention-notice';
import { z } from '@hono/zod-openapi';

export const webPushEndpointSchema = z.url({
  protocol: /^https$/,
  error: 'A push endpoint must be a valid HTTPS URL',
});
export const webPushSubscriptionSchema = z
  .object({
    endpoint: webPushEndpointSchema,
    keys: z.object({
      p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}$/),
      auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
    }),
  })
  .openapi('WebPushSubscription');
export const webPushDeleteSchema = z
  .object({ endpoint: webPushEndpointSchema })
  .openapi('WebPushDelete');
export const webPushKeySchema = z.object({ publicKey: z.string() }).openapi('WebPushKey');
export const webPushSuccessSchema = z
  .object({ success: z.literal(true) })
  .openapi('WebPushSuccess');
export const webPushSubscriptionRowSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  endpoint: webPushEndpointSchema,
  p256dh: z.string(),
  auth: z.string(),
  created_at: z.union([z.date(), z.string()]),
  /** When the browser began to take the questions finished runs leave; null reads as `created_at`. */
  asks_since: z.union([z.date(), z.string()]).nullable(),
});
export type WebPushSubscription = z.infer<typeof webPushSubscriptionSchema>;
export type WebPushSubscriptionRow = z.infer<typeof webPushSubscriptionRowSchema>;

export const webPushPayloadSchema = z
  .discriminatedUnion('kind', [
    z.object({
      runId: z.string(),
      workflowName: z.string(),
      kind: attentionNoticeKindSchema.exclude(['stalled']),
      /**
       * With `attention`, the ref of a question the finished run left: the notification opens where
       * it is answered. Not a kind of its own, which an older service worker refuses.
       */
      ask: z.string().optional(),
    }),
    z.object({
      runId: z.string(),
      workflowName: z.string(),
      kind: attentionNoticeKindSchema.extract(['stalled']),
      nodeId: z.string(),
      /** Names of the open tools; never a call's title or command line. */
      tools: z.array(z.string()),
    }),
  ])
  .openapi('WebPushPayload');
export type WebPushPayload = z.infer<typeof webPushPayloadSchema>;
