import { z } from '@hono/zod-openapi';

/** On a conversation's stream: new messages of the conversation can be read. */
export const messagesStoredSseEventSchema = z
  .object({
    type: z.literal('messages_stored'),
    timestamp: z.number(),
  })
  .openapi('MessagesStoredSseEvent');

export type MessagesStoredSseEvent = z.infer<typeof messagesStoredSseEventSchema>;
