import type { paths } from '../../../lib/api.generated';
import { requestJson, buildApiUrl, failedResponse } from '../lib/http';
import { toConversationSummary, type ConversationSummary } from '../primitives/conversation';

/**
 * Conversation verbs for the agent chat, of one project or of none.
 *
 * This is where the "conversation" concept lives in the console: a chat makes the
 * conversation a first-class entity, so these verbs are the sanctioned home for
 * create / list / send. Starting a run takes none (`startRun`).
 *
 *   - createConversation: POST /api/conversations. When `message` is supplied
 *     the backend dispatches it to the orchestrator atomically and the response
 *     also carries dispatch fields, `turnId` among them. `conversationId` is the
 *     platform id used by every other conversation route.
 *   - listConversations:  GET /api/conversations?platform=web&mine=true with
 *     `codebaseId=<id>`, or `withoutProject=true` for the chats of no project
 *     (JSON array). The server returns a limited number of rows, so it filters by
 *     platform: a CLI or Slack conversation would take a web chat's place.
 *     `mine=true` narrows every platform to the caller's own conversations when an
 *     identity resolves, which it always does where conversations are private (web
 *     auth, or a proxy setting ARCHON_WEB_AUTH_HEADER); with no identity (solo
 *     installs) nothing narrows.
 *   - getConversation:    GET /api/conversations/:id. One chat as the server has it now,
 *     with the project it belongs to.
 *   - sendMessage:        POST /api/conversations/:id/message. JSON, or
 *     multipart when files are attached.
 *   - cancelConversation: POST /api/conversations/:id/cancel. Stops the reply the
 *     turn id names while it is in flight; resolves false when it is not running.
 */

type CreateConversationResponse =
  paths['/api/conversations']['post']['responses'][200]['content']['application/json'];

export async function createConversation(
  projectId: string | undefined,
  message?: string
): Promise<CreateConversationResponse> {
  return requestJson('/api/conversations', 'post', {
    // JSON leaves out a key whose value is undefined.
    body: { codebaseId: projectId, message },
  });
}

export async function listConversations(projectId?: string): Promise<ConversationSummary[]> {
  const scope =
    projectId === undefined ? { withoutProject: 'true' as const } : { codebaseId: projectId };
  const raw = await requestJson('/api/conversations', 'get', {
    query: { ...scope, platform: 'web', mine: 'true' },
  });
  return raw.map(toConversationSummary);
}

export async function getConversation(
  conversationPlatformId: string
): Promise<ConversationSummary> {
  const raw = await requestJson('/api/conversations/{id}', 'get', {
    params: { id: conversationPlatformId },
  });
  return toConversationSummary(raw);
}

type SendMessageJson =
  paths['/api/conversations/{id}/message']['post']['requestBody']['content']['application/json'];

/** Send a message; resolves the turn id of the reply it started or queued. */
export async function sendMessage(
  conversationPlatformId: string,
  message: string,
  files?: File[]
): Promise<string> {
  const params = { id: conversationPlatformId };
  const url = buildApiUrl('/api/conversations/{id}/message', 'post', { params });

  if (files === undefined || files.length === 0) {
    const res = await requestJson('/api/conversations/{id}/message', 'post', {
      params,
      body: { message } satisfies SendMessageJson,
    });
    return res.turnId;
  }

  // Multipart path: don't set Content-Type — the browser adds the boundary.
  const form = new FormData();
  const fields = { message } satisfies SendMessageMultipart;
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, value);
  }
  const filesKey = 'files' satisfies keyof SendMessageMultipart;
  for (const file of files) {
    form.append(filesKey, file, file.name);
  }
  const res = await fetch(url, { method: 'POST', body: form });
  if (!res.ok) throw await failedResponse(res, url);
  return ((await res.json()) as SendMessageResponse).turnId;
}

type SendMessageResponse =
  paths['/api/conversations/{id}/message']['post']['responses'][200]['content']['application/json'];

type SendMessageMultipart =
  paths['/api/conversations/{id}/message']['post']['requestBody']['content']['multipart/form-data'];

/** Stop the reply `turnId` names. Resolves whether it was stopped. */
export async function cancelConversation(
  conversationPlatformId: string,
  turnId: string
): Promise<boolean> {
  const res = await requestJson('/api/conversations/{id}/cancel', 'post', {
    params: { id: conversationPlatformId },
    body: { turnId },
  });
  return res.cancelled;
}
