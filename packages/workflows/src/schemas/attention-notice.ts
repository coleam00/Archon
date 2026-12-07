import { z } from 'zod';

export const attentionNoticeDataSchema = z.object({
  destination: z.string().min(1),
  key: z.string().min(1),
  conversationId: z.string().optional(),
  baseline: z.literal(true).optional(),
});
export type AttentionNoticeData = z.infer<typeof attentionNoticeDataSchema>;

/**
 * Starts the `key` of a stall's row. A pause's key starts with its node id, which is never
 * empty, so no pause key starts with a colon.
 */
export const STALL_NOTICE_KEY_PREFIX = ':stalled:';

export const attentionNoticeKindSchema = z.enum(['gate', 'attention', 'terminal', 'stalled']);
export type AttentionNoticeKind = z.infer<typeof attentionNoticeKindSchema>;
