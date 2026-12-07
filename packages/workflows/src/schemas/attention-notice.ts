import { z } from 'zod';

export const attentionNoticeDataSchema = z.object({
  destination: z.string().min(1),
  key: z.string().min(1),
  conversationId: z.string().optional(),
  /**
   * The row earns no finish notice. Set on what was already open when the destination was
   * turned on, which was not sent, and on every row of a stall, sent or not.
   */
  baseline: z.literal(true).optional(),
  /** On one row of a stall whose notice was sent, so the run log can say so despite `baseline`. */
  delivered: z.literal(true).optional(),
});
export type AttentionNoticeData = z.infer<typeof attentionNoticeDataSchema>;

export const attentionNoticeKindSchema = z.enum(['gate', 'attention', 'terminal', 'stalled']);
export type AttentionNoticeKind = z.infer<typeof attentionNoticeKindSchema>;
