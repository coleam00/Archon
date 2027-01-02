import { z } from '@hono/zod-openapi';

/** On a conversation's stream: new messages of the conversation can be read. */
export const messagesStoredSseEventSchema = z
  .object({
    type: z.literal('messages_stored'),
    timestamp: z.number(),
  })
  .openapi('MessagesStoredSseEvent');

export type MessagesStoredSseEvent = z.infer<typeof messagesStoredSseEventSchema>;

/** On a conversation's stream: something the person reading the chat should know. */
export const warningSseEventSchema = z
  .object({
    type: z.literal('warning'),
    /** The text to show. */
    message: z.string(),
    timestamp: z.number(),
  })
  .openapi('WarningSseEvent');

export type WarningSseEvent = z.infer<typeof warningSseEventSchema>;

/** On a conversation's stream: whether a turn is running. */
export const conversationLockSseEventSchema = z
  .object({
    type: z.literal('conversation_lock'),
    conversationId: z.string(),
    locked: z.boolean(),
    /** The turn that holds the lock. Absent when none is known. */
    turnId: z.string().optional(),
    timestamp: z.number(),
  })
  .openapi('ConversationLockSseEvent');

export type ConversationLockSseEvent = z.infer<typeof conversationLockSseEventSchema>;
