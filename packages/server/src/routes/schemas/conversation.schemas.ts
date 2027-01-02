/**
 * Zod schemas for conversation and message API endpoints.
 */
import { z } from '@hono/zod-openapi';
import { NO_DEFAULT_PROVIDER_REFUSALS } from '@archon/provider-contract';
import { pageLimitSchema } from './common.schemas';
import { conversationRowSchema } from '@archon/core/schemas/conversation';
import { messageRowSchema } from '@archon/core/schemas/message';
import { MAX_FILES_PER_MESSAGE, MAX_UPLOAD_BYTES } from '../../services/message-files';

/** A conversation record (wire shape with ISO string dates). */
export const conversationSchema = conversationRowSchema
  .extend({
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
    deleted_at: z.string().datetime().nullable(),
    last_activity_at: z.string().datetime().nullable(),
  })
  .openapi('Conversation');

/** GET /api/conversations query params. */
export const listConversationsQuerySchema = z
  .object({
    platform: z.string().optional(),
    codebaseId: z.string().optional(),
    withoutProject: z.enum(['true', 'false']).optional().openapi({
      description:
        '`true` lists only conversations that belong to no project. Not with `codebaseId`.',
    }),
    // 'true' narrows every platform to the caller's own conversations when an
    // identity resolves (always, where conversations are private). Enum makes the
    // boolean contract explicit (the handler treats only 'true' as on).
    mine: z.enum(['true', 'false']).optional(),
  })
  .refine(q => q.withoutProject !== 'true' || q.codebaseId === undefined, {
    message: 'withoutProject and codebaseId exclude each other',
  });

/** GET /api/conversations response. */
export const conversationListResponseSchema = z
  .array(conversationSchema)
  .openapi('ConversationListResponse');

/** Path params for routes with :id (platform conversation ID). */
export const conversationIdParamsSchema = z.object({ id: z.string() });

/** POST /api/conversations request body. Uses strict() to reject unknown fields (e.g. conversationId). */
export const createConversationBodySchema = z
  .object({
    codebaseId: z.string().optional(),
    message: z.string().optional(),
  })
  .strict()
  .openapi('CreateConversationBody');

/** POST /api/conversations response. */
export const createConversationResponseSchema = z
  .object({
    conversationId: z.string(),
    id: z.string(),
    dispatched: z.boolean().optional(),
    /** The dispatched reply, when a message was given: what a stop names. */
    turnId: z.string().optional(),
  })
  .openapi('CreateConversationResponse');

/**
 * POST /api/conversations refused for want of a provider: `error` says how to install or set
 * one, `refusal.code` is what a caller branches on without reading it.
 */
export const noDefaultProviderErrorSchema = z.object({
  error: z.string(),
  refusal: z.object({ code: z.enum(NO_DEFAULT_PROVIDER_REFUSALS) }),
});

/** PATCH /api/conversations/:id request body. */
export const updateConversationBodySchema = z
  .object({ title: z.string().min(1).optional() })
  .openapi('UpdateConversationBody');

/** Generic success response. */
export const successResponseSchema = z.object({ success: z.boolean() }).openapi('SuccessResponse');

/** A single message row (wire shape). */
export const messageSchema = messageRowSchema
  .extend({
    created_at: z.string().datetime(),
  })
  .openapi('Message');

/**
 * What a user message's `metadata` JSON holds when files were sent with it. There is no path:
 * the upload is deleted after the turn.
 */
export const messageAttachmentsSchema = z
  .object({
    files: z.array(z.object({ name: z.string(), mimeType: z.string(), size: z.number() })),
  })
  .openapi('MessageAttachments');
export type MessageAttachments = z.infer<typeof messageAttachmentsSchema>;

/** GET /api/conversations/:id/messages query params. */
export const listMessagesQuerySchema = z.object({
  limit: pageLimitSchema({ fallback: 200, max: 500 }),
});

/** GET /api/conversations/:id/messages response. */
export const messageListResponseSchema = z.array(messageSchema).openapi('MessageListResponse');

const sharedMessageSchema = z.object({ message: z.string().min(1) });

/** POST /api/conversations/:id/message JSON request body. */
export const sendMessageBodySchema = sharedMessageSchema.openapi('SendMessageBody');

/** POST /api/conversations/:id/message multipart request body (file uploads). */
export const sendMessageMultipartSchema = sharedMessageSchema
  .extend({
    files: z
      .array(z.string().openapi({ format: 'binary' }))
      .max(MAX_FILES_PER_MESSAGE)
      .optional()
      .openapi({
        description: `Repeated files parts, each at most ${MAX_UPLOAD_BYTES} bytes. Upload MIME type restrictions apply.`,
      }),
  })
  .openapi('SendMessageMultipartBody');

/** Response for dispatch endpoints (send message, run workflow). */
export const dispatchResponseSchema = z
  .object({
    accepted: z.boolean(),
    status: z.string(),
    /** Names the reply this dispatch started or queued; `POST .../cancel` stops it by this id. */
    turnId: z.string(),
  })
  .openapi('DispatchResponse');

/** POST /api/conversations/:id/cancel request body. */
export const cancelConversationBodySchema = z
  .object({
    /** The `turnId` the dispatch of the reply to stop returned. */
    turnId: z.string().min(1),
  })
  .openapi('CancelConversationBody');

/** POST /api/conversations/:id/cancel response. */
export const cancelConversationResponseSchema = z
  .object({
    /** Whether an in-flight reply was signalled to stop; false when nothing was running. */
    cancelled: z.boolean(),
  })
  .openapi('CancelConversationResponse');
