/**
 * Database operations for conversation messages (Web UI history and orchestrator prompt enrichment)
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { pool, getDialect } from './connection';
import type { MessageRow } from '../schemas/message';
import { toIsoTimestamp } from './timestamps';
import { assertPublicConversation } from './workflow-origin-anchor';
import { createLogger } from '@archon/paths';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.messages');
  return cachedLog;
}

export type { MessageRow } from '../schemas/message';

/** A message row as the database returns it: SQLite TEXT or a Postgres Date. */
type StoredMessageRow = Omit<MessageRow, 'created_at'> & { created_at: string | Date };

/** A stored message as every reader returns it: `created_at` in ISO 8601 on both dialects. */
function messageRead(row: StoredMessageRow): MessageRow {
  return { ...row, created_at: toIsoTimestamp(row.created_at) };
}

/**
 * Add a message to conversation history.
 * metadata should contain toolCalls array and/or error object if applicable.
 * userId is the Archon user UUID; pass undefined for assistant messages or
 * when the originating user is unknown.
 */
export async function addMessage(
  conversationId: string,
  role: MessageRow['role'],
  content: string,
  metadata?: Record<string, unknown>,
  userId?: string
): Promise<MessageRow> {
  assertPublicConversation(conversationId);
  const dialect = getDialect();
  const result = await pool.query<StoredMessageRow>(
    `INSERT INTO remote_agent_messages (conversation_id, role, content, metadata, user_id, created_at)
     VALUES ($1, $2, $3, $4, $5, ${dialect.now()})
     RETURNING *`,
    [conversationId, role, content, JSON.stringify(metadata ?? {}), userId ?? null]
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error(
      `Failed to persist message: INSERT returned no rows (conversation: ${conversationId})`
    );
  }
  getLog().debug({ conversationId, role, messageId: row.id }, 'db.message_persist_completed');
  return messageRead(row);
}

/**
 * List messages for a conversation, oldest first.
 * Fetches the newest `limit` messages so that the most recent history is always
 * returned, then reverses to preserve chronological (oldest-first) order.
 * SQLite timestamp ties follow insertion order; PostgreSQL retains ID order.
 * conversationId is the database UUID (not platform_conversation_id).
 */
export async function listMessages(
  conversationId: string,
  limit = 200
): Promise<readonly MessageRow[]> {
  assertPublicConversation(conversationId);
  const dialect = getDialect();
  const result = await pool.query<StoredMessageRow>(
    `SELECT * FROM remote_agent_messages
     WHERE conversation_id = $1
     ORDER BY created_at DESC, ${dialect.rowOrderTieBreaker} DESC
     LIMIT $2`,
    [conversationId, limit]
  );
  return result.rows.map(messageRead).reverse();
}

/**
 * Get recent messages with workflowResult metadata for a conversation.
 * Used to inject workflow context into the orchestrator prompt.
 * Non-throwing — returns empty array on error.
 */
export async function getRecentWorkflowResultMessages(
  conversationId: string,
  limit = 3
): Promise<readonly MessageRow[]> {
  assertPublicConversation(conversationId);
  const dialect = getDialect();
  const metadataFilter = `${dialect.jsonText('metadata', 'workflowResult')} IS NOT NULL`;
  try {
    const result = await pool.query<Pick<MessageRow, 'id' | 'content' | 'metadata'>>(
      `SELECT id, content, metadata FROM remote_agent_messages
       WHERE conversation_id = $1
       AND ${metadataFilter}
       ORDER BY created_at DESC, ${dialect.rowOrderTieBreaker} DESC
       LIMIT $2`,
      [conversationId, limit]
    );
    return result.rows as MessageRow[];
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, conversationId }, 'db.workflow_result_messages_query_failed');
    tellOperator(
      `The results of earlier runs could not be read, so the assistant does not see them: ${err.message}`
    );
    return [];
  }
}
