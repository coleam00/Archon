import { unlink } from 'fs/promises';
import { type OpenAPIHono, createRoute } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type {
  AttachedFile,
  Conversation,
  ConversationLockManager,
  HandleMessageContext,
} from '@archon/core';
import * as messageDb from '@archon/core/db/messages';
import type { WebAdapter } from '../adapters/web';
import { checkedSSEWriter } from '../adapters/web/sse-writer';
import { DASHBOARD_STREAM } from '../adapters/web/transport';
import { isConversationOwnershipEnforced } from '../auth';
import { type OrchestratorDispatch, persistUploadedFiles } from './api-message-dispatch';
import {
  authorizeConversation,
  authorizeDispatchConversation,
  authorizeWebConversation,
} from './api-request-auth';
import { executionUserIdOf } from '@archon/core/operations/run-authorization';
import {
  apiError,
  getLog,
  getValidatedBody,
  jsonError,
  openApiRouteRegistrar,
} from './api-route-kit';
import { toApiMessage } from './api-serializers';
import {
  cancelConversationBodySchema,
  cancelConversationResponseSchema,
  conversationIdParamsSchema,
  dispatchResponseSchema,
  listMessagesQuerySchema,
  messageListResponseSchema,
  sendMessageBodySchema,
  sendMessageMultipartSchema,
} from './schemas/conversation.schemas';

const listMessagesRoute = createRoute({
  method: 'get',
  path: '/api/conversations/{id}/messages',
  tags: ['Conversations'],
  summary: 'List message history for a conversation',
  request: {
    params: conversationIdParamsSchema,
    query: listMessagesQuerySchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: messageListResponseSchema } },
      description: 'Message list',
    },
    404: jsonError('Not found'),
    401: jsonError('Authentication required'),
    500: jsonError('Server error'),
    503: jsonError('Identity backend unavailable'),
  },
});

const sendMessageRoute = createRoute({
  method: 'post',
  path: '/api/conversations/{id}/message',
  tags: ['Conversations'],
  summary: 'Send a message (JSON or multipart with file uploads)',
  description:
    'Accepts `application/json` with `{ message: string }` or `multipart/form-data` ' +
    'with a `message` field and optional file attachments (max 5 files, 10 MB each).',
  request: {
    params: conversationIdParamsSchema,
    body: {
      required: true,
      content: {
        'application/json': { schema: sendMessageBodySchema },
        'multipart/form-data': { schema: sendMessageMultipartSchema },
      },
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: dispatchResponseSchema } },
      description: 'Accepted',
    },
    400: jsonError('Bad request'),
    401: jsonError('Authentication required'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
    503: jsonError('Identity backend unavailable'),
  },
});

const cancelConversationRoute = createRoute({
  method: 'post',
  path: '/api/conversations/{id}/cancel',
  tags: ['Conversations'],
  summary: 'Stop the in-flight chat reply',
  description:
    'Aborts the provider call of the reply `turnId` names, the id its dispatch returned, ' +
    'while that reply is in progress. The partial reply stays in the conversation, followed ' +
    'by a `chat_interrupted` marker message. Queued messages still run. `cancelled` is false ' +
    'when that reply is not in progress (it ended or has not started) or was already stopped; ' +
    "the conversation's current reply then keeps running.",
  request: {
    params: conversationIdParamsSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: cancelConversationBodySchema } },
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: cancelConversationResponseSchema } },
      description: 'Whether a reply was stopped',
    },
    400: jsonError('Bad request'),
    401: jsonError('Authentication required'),
    404: jsonError('Not found'),
    500: jsonError('Server error'),
    503: jsonError('Identity backend unavailable'),
  },
});

export function registerMessageRoutes(
  app: OpenAPIHono,
  {
    webAdapter,
    dispatchToOrchestrator,
    lockManager,
  }: {
    webAdapter: WebAdapter;
    dispatchToOrchestrator: OrchestratorDispatch;
    lockManager: Pick<ConversationLockManager, 'cancel'>;
  }
): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);

  // GET /api/conversations/:id/messages - Message history
  registerOpenApiRoute(listMessagesRoute, async c => {
    const platformConversationId = c.req.param('id') ?? '';
    const limit = Math.min(Number(c.req.query('limit') ?? '200'), 500);
    try {
      const access = await authorizeConversation(c, { platformId: platformConversationId }, 'read');
      if ('error' in access) return access.error;
      const messages = await messageDb.listMessages(access.conversation.id, limit);
      return c.json(messages.map(toApiMessage));
    } catch (error) {
      getLog().error({ err: error }, 'list_messages_failed');
      return apiError(c, 500, 'Failed to list messages');
    }
  });

  // POST /api/conversations/:id/message - Send message
  app.openAPIRegistry.registerPath(sendMessageRoute);
  // Hono installs validators for both media types when body is required. Keep
  // manual parsing and authorization before reading the body.
  const { body: _body, ...request } = sendMessageRoute.request;
  const runtimeRoute = { ...sendMessageRoute, request, hide: true };
  registerOpenApiRoute(runtimeRoute, async c => {
    const conversationId = c.req.param('id') ?? '';

    // Reject conversation IDs that could be used for path traversal when building
    // the upload directory. Web conversation IDs are alphanumeric with hyphens only.
    if (!/^[\w-]+$/.test(conversationId)) {
      return c.json({ error: 'Invalid conversation ID' }, 400);
    }

    // Before the body is read, so a refused caller writes no attachment into the
    // conversation's upload directory.
    const access = await authorizeDispatchConversation(c, conversationId);
    if ('error' in access) return access.error;
    const { conversation: conv, actor } = access;

    const body = await readMessageBody(c, conversationId);
    if (body instanceof Response) return body;
    const { message, savedFiles } = body;

    // Persist user message and pass DB ID to adapter for assistant message persistence
    if (conv) {
      const userId = executionUserIdOf(actor);
      const refused = await persistUserMessage(c, conv, conversationId, body, userId);
      if (refused) return refused;
      webAdapter.setConversationDbId(conversationId, conv.id);
    }

    // Pass savedFiles to dispatchToOrchestrator so cleanup happens inside the lock handler,
    // AFTER handleMessage completes — not in the HTTP handler's finally block where the
    // fire-and-forget lock callback may still be running and the AI has not yet read the files.
    const extraContext: Omit<HandleMessageContext, 'isolationHints'> = {
      actor,
      ...(savedFiles.length > 0 ? { attachedFiles: savedFiles } : {}),
    };
    const filesToCleanup = savedFiles.length > 0 ? savedFiles : undefined;
    const result = await dispatchToOrchestrator(
      conversationId,
      message,
      extraContext,
      filesToCleanup
    );
    return c.json(result);
  });

  // POST /api/conversations/:id/cancel - Stop the in-flight reply. Same id check and
  // authority over the chat as sending a message. It starts nothing, so it needs no user.
  registerOpenApiRoute(cancelConversationRoute, async c => {
    const conversationId = c.req.param('id') ?? '';
    if (!/^[\w-]+$/.test(conversationId)) {
      return c.json({ error: 'Invalid conversation ID' }, 400);
    }
    const access = await authorizeWebConversation(c, conversationId);
    if ('error' in access) return access.error;
    const { turnId } = getValidatedBody(c, cancelConversationBodySchema);
    return c.json({ cancelled: lockManager.cancel(conversationId, turnId) });
  });

  // GET /api/stream/__dashboard__ — dashboard SSE (workflow lifecycle events)
  // IMPORTANT: Must be registered before /api/stream/:conversationId to avoid param capture.
  app.get(`/api/stream/${DASHBOARD_STREAM}`, async c => {
    return streamSSE(c, async stream => {
      await stream.writeSSE({
        data: JSON.stringify({ type: 'heartbeat', timestamp: Date.now() }),
      });

      const writer = checkedSSEWriter(stream);
      webAdapter.registerStream(DASHBOARD_STREAM, writer);
      getLog().debug({ streamId: DASHBOARD_STREAM }, 'dashboard_sse_opened');

      stream.onAbort(() => {
        getLog().debug({ streamId: DASHBOARD_STREAM }, 'dashboard_sse_disconnected');
        webAdapter.removeStream(DASHBOARD_STREAM, writer);
      });

      try {
        while (!writer.closed) {
          await stream.sleep(30000);
          if (writer.closed) break;
          await writer.writeSSE({
            data: JSON.stringify({ type: 'heartbeat', timestamp: Date.now() }),
          });
        }
      } catch (e: unknown) {
        if (!writer.closed) {
          getLog().warn({ err: e }, 'dashboard_sse_heartbeat_error');
        }
      } finally {
        webAdapter.removeStream(DASHBOARD_STREAM, writer);
        getLog().debug({ streamId: DASHBOARD_STREAM }, 'dashboard_sse_closed');
      }
    });
  });

  // GET /api/stream/:conversationId - SSE streaming
  app.get('/api/stream/:conversationId', async c => {
    const conversationId = c.req.param('conversationId');

    // Decided before streamSSE owns the response, so a refused caller gets a JSON
    // error rather than an open stream. A solo install skips the lookup and keeps
    // streaming ids whose row has not been written yet.
    if (isConversationOwnershipEnforced()) {
      try {
        const access = await authorizeConversation(
          c,
          { webFirstPlatformId: conversationId },
          'read'
        );
        if ('error' in access) return access.error;
      } catch (err: unknown) {
        getLog().error({ err, conversationId }, 'sse_stream_authorize_failed');
        return apiError(c, 500, 'Failed to load conversation');
      }
    }

    return streamSSE(c, async stream => {
      // Send initial heartbeat immediately to flush HTTP headers.
      // Without this, EventSource stays in CONNECTING state until the first write.
      await stream.writeSSE({
        data: JSON.stringify({ type: 'heartbeat', timestamp: Date.now() }),
      });
      // The lock state a reconnecting client resumes from. Written before the stream
      // registers, so buffered events replay after it.
      const lockedAtOpen = webAdapter.isConversationLocked(conversationId);
      await stream.writeSSE({ data: webAdapter.lockSnapshotEvent(conversationId) });

      const writer = checkedSSEWriter(stream);
      webAdapter.registerStream(conversationId, writer);
      getLog().debug({ conversationId }, 'sse_stream_opened');
      // A lock event emitted during that write may have gone to the stream this one
      // replaces. From registration on, events reach this stream, so re-send the state
      // through the ordered transport when it moved meanwhile.
      if (webAdapter.isConversationLocked(conversationId) !== lockedAtOpen) {
        await webAdapter.emitSSE(conversationId, webAdapter.lockSnapshotEvent(conversationId));
      }

      stream.onAbort(() => {
        getLog().debug({ conversationId }, 'sse_client_disconnected');
        webAdapter.removeStream(conversationId, writer);
      });

      try {
        while (!writer.closed) {
          await stream.sleep(30000);
          if (writer.closed) break;
          await writer.writeSSE({
            data: JSON.stringify({ type: 'heartbeat', timestamp: Date.now() }),
          });
        }
      } catch (e: unknown) {
        if (!writer.closed) {
          getLog().warn({ err: e, conversationId }, 'sse_heartbeat_error');
        }
      } finally {
        webAdapter.removeStream(conversationId, writer);
        getLog().debug({ conversationId }, 'sse_stream_closed');
      }
    });
  });
}

interface MessageBody {
  message: string;
  savedFiles: AttachedFile[];
}

/** The message and its saved attachments, or the response that refuses the body. */
function readMessageBody(c: Context, conversationId: string): Promise<MessageBody | Response> {
  const contentType = c.req.header('content-type') ?? '';
  return contentType.includes('multipart/form-data')
    ? readMultipartMessage(c, conversationId)
    : readJsonMessage(c, conversationId);
}

async function readMultipartMessage(
  c: Context,
  conversationId: string
): Promise<MessageBody | Response> {
  let body: Record<string, string | File | (string | File)[]>;
  try {
    body = await c.req.parseBody({ all: true });
  } catch (parseErr: unknown) {
    getLog().warn({ err: parseErr, conversationId }, 'upload.parse_failed');
    return c.json({ error: 'Invalid multipart form data' }, 400);
  }

  const parsed = sendMessageBodySchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'message must be a non-empty string' }, 400);
  }
  const { message } = parsed.data;

  const fileEntries: File[] = [];
  for (const entry of formEntries(body.files)) {
    if (!(entry instanceof File)) {
      return c.json({ error: 'files must contain only file parts' }, 400);
    }
    fileEntries.push(entry);
  }
  if (fileEntries.length === 0) return { message, savedFiles: [] };
  const result = await persistUploadedFiles(conversationId, fileEntries);
  if (!result.ok) {
    return c.json({ error: result.error }, result.status);
  }
  getLog().info({ conversationId, fileCount: result.savedFiles.length }, 'message.files_uploaded');
  return { message, savedFiles: result.savedFiles };
}

/** A multipart field parsed with `all: true` is absent, one entry, or a list of them. */
function formEntries(raw: string | File | (string | File)[] | undefined): (string | File)[] {
  if (Array.isArray(raw)) return raw;
  return raw === undefined ? [] : [raw];
}

async function readJsonMessage(
  c: Context,
  conversationId: string
): Promise<MessageBody | Response> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch (parseErr: unknown) {
    getLog().warn({ err: parseErr, conversationId }, 'message.json_parse_failed');
    return c.json({ error: 'Invalid JSON in request body' }, 400);
  }

  const parsed = sendMessageBodySchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'message must be a non-empty string' }, 400);
  }
  return { message: parsed.data.message, savedFiles: [] };
}

/** Saves the user message to history; on failure removes its uploads and returns the 500. */
async function persistUserMessage(
  c: Context,
  conv: Conversation,
  conversationId: string,
  { message, savedFiles }: MessageBody,
  userId: string | undefined
): Promise<Response | undefined> {
  // Omit path from persisted metadata — the on-disk file is ephemeral and will be
  // deleted after the AI processes it; storing stale paths would confuse future readers.
  const meta =
    savedFiles.length > 0
      ? { files: savedFiles.map(f => ({ name: f.name, mimeType: f.mimeType, size: f.size })) }
      : undefined;
  try {
    await messageDb.addMessage(conv.id, 'user', message, meta, userId);
    return undefined;
  } catch (e: unknown) {
    getLog().error({ err: e, conversationId: conv.id }, 'message_persistence_failed');
    for (const file of savedFiles) {
      await unlink(file.path).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') {
          getLog().warn({ err, filePath: file.path, conversationId }, 'upload.rollback_failed');
        }
      });
    }
    return apiError(c, 500, 'Failed to save message to history');
  }
}
