import { z } from 'zod';
import { tokenUsageSchema } from '@archon/provider-contract';
import { chatActorSchema, chatPluginDescriptorSchema, identityPlatformSchema } from './descriptor';
import { chatRunEventSchema, chatApprovalDecisionSchema } from './run-events';
import {
  chatAttentionNoticeSchema,
  chatAttentionNoticeRequestSchema,
  chatAttentionNoticeResponseSchema,
} from './attention-notices';
import {
  chatSenderSchema,
  chatRejectedSchema,
  chatRunActionSchema,
  chatRunActionResponseSchema,
  runActionResultSchema,
} from './run-actions';

export const chatEmptySchema = z.strictObject({});
export const chatStartFailureSchema = z.object({ retryable: z.boolean() });
export const chatInboundSchema = z.object({
  conversationId: z.string().min(1),
  /**
   * The platform's id for this message, unique within its conversation. A run the message
   * starts names it in its `workflow_started` event (`triggerMessageId`).
   */
  messageId: z.string().min(1).optional(),
  parentConversationId: z.string().min(1).optional(),
  text: z.string(),
  threadContext: z.string().optional(),
  /**
   * The files sent with this message, by an id only the plugin understands. The host reads them
   * with `chat/read_file` once it has accepted the message. Requires the `files` capability.
   */
  files: z.array(z.object({ id: z.string().min(1) })).optional(),
  sender: chatSenderSchema,
});
export type ChatInbound = z.infer<typeof chatInboundSchema>;
export const chatInboundResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('accepted') }),
  chatRejectedSchema,
]);
export type ChatInboundResponse = z.infer<typeof chatInboundResponseSchema>;
/** Asks for a file by the id its message named. */
export const chatReadFileSchema = z.object({
  id: z.string().min(1),
  /** A larger file is `unavailable`. */
  maxBytes: z.number().int().positive(),
});
export type ChatReadFile = z.infer<typeof chatReadFileSchema>;
export const chatReadFileResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('read'),
    name: z.string().min(1),
    mimeType: z.string(),
    data: z.base64(),
  }),
  z.object({
    status: z.literal('unavailable'),
    /** Shown in the conversation as it is: what to do, without a credential or a platform error. */
    message: z.string().min(1),
  }),
]);
export type ChatReadFileResponse = z.infer<typeof chatReadFileResponseSchema>;
export const chatSendSchema = z.object({
  conversationId: z.string().min(1),
  text: z.string(),
  metadata: z.record(z.string(), z.json()).optional(),
});
export type ChatSend = z.infer<typeof chatSendSchema>;
export const chatResultFooterSchema = z.object({
  conversationId: z.string().min(1),
  cost: z.number().optional(),
  tokens: tokenUsageSchema.optional(),
  stopReason: z.string().optional(),
});
export type ChatResultFooter = z.infer<typeof chatResultFooterSchema>;

export const chatWireSchemas = {
  IdentityPlatform: identityPlatformSchema,
  ChatActor: chatActorSchema,
  ChatPluginDescriptor: chatPluginDescriptorSchema,
  ChatEmpty: chatEmptySchema,
  ChatStartFailure: chatStartFailureSchema,
  ChatInbound: chatInboundSchema,
  ChatInboundResponse: chatInboundResponseSchema,
  ChatReadFile: chatReadFileSchema,
  ChatReadFileResponse: chatReadFileResponseSchema,
  ChatSend: chatSendSchema,
  ChatResultFooter: chatResultFooterSchema,
  ChatApprovalDecision: chatApprovalDecisionSchema,
  ChatRunEvent: chatRunEventSchema,
  ChatAttentionNotice: chatAttentionNoticeSchema,
  ChatAttentionNoticeRequest: chatAttentionNoticeRequestSchema,
  ChatAttentionNoticeResponse: chatAttentionNoticeResponseSchema,
  ChatRunAction: chatRunActionSchema,
  ChatRunActionResponse: chatRunActionResponseSchema,
  RunActionResult: runActionResultSchema,
};
