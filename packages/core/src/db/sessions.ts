/**
 * Database operations for sessions
 */
import { pool, getDialect, getDatabase } from './connection';
import type { Session } from '../types';
import type { TransitionTrigger } from '../state/session-transitions';
import { createLogger } from '@archon/paths';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.sessions');
  return cachedLog;
}

/**
 * Error thrown when a session is not found during update operations
 */
export class SessionNotFoundError extends Error {
  constructor(public sessionId: string) {
    super(`Session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

export async function getActiveSession(conversationId: string): Promise<Session | null> {
  const result = await pool.query<Session>(
    'SELECT * FROM remote_agent_sessions WHERE conversation_id = $1 AND active = true LIMIT 1',
    [conversationId]
  );
  return result.rows[0] || null;
}

export async function updateSession(id: string, sessionId: string | null): Promise<void> {
  const result = await pool.query(
    'UPDATE remote_agent_sessions SET assistant_session_id = $1 WHERE id = $2',
    [sessionId, id]
  );
  if (result.rowCount === 0) {
    throw new SessionNotFoundError(id);
  }
}

export async function deactivateSession(id: string, reason: TransitionTrigger): Promise<void> {
  const dialect = getDialect();
  const result = await pool.query(
    `UPDATE remote_agent_sessions SET active = false, ended_at = ${dialect.now()}, ended_reason = $2 WHERE id = $1`,
    [id, reason]
  );
  if (result.rowCount === 0) {
    throw new SessionNotFoundError(id);
  }
}

/**
 * Transition to a new session, linking to the previous one.
 * This creates audit trail by linking sessions via parent_session_id, which lasts until
 * deleteOldSessions deletes the previous one.
 *
 * @param conversationId - The conversation to transition
 * @param reason - Why we're transitioning (for audit trail)
 * @param data - Session data including codebase_id and ai_assistant_type
 * @returns The newly created session
 */
export async function transitionSession(
  conversationId: string,
  reason: TransitionTrigger,
  data: {
    codebase_id?: string;
    ai_assistant_type: string;
  }
): Promise<Session> {
  const db = getDatabase();
  const dialect = getDialect();

  return db.withTransaction(async query => {
    // 1. Read current active session
    const currentResult = await query<Session>(
      'SELECT * FROM remote_agent_sessions WHERE conversation_id = $1 AND active = true LIMIT 1',
      [conversationId]
    );
    const current = currentResult.rows[0] || null;

    // 2. Deactivate current session if exists
    if (current) {
      const deactivateResult = await query(
        `UPDATE remote_agent_sessions SET active = false, ended_at = ${dialect.now()}, ended_reason = $2 WHERE id = $1`,
        [current.id, reason]
      );
      if (deactivateResult.rowCount === 0) {
        throw new SessionNotFoundError(current.id);
      }
    }

    // 3. Create new session linked to previous
    const newResult = await query<Session>(
      `INSERT INTO remote_agent_sessions
     (conversation_id, codebase_id, ai_assistant_type, assistant_session_id, parent_session_id, transition_reason)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
      [
        conversationId,
        data.codebase_id ?? null,
        data.ai_assistant_type,
        null,
        current?.id ?? null,
        reason,
      ]
    );

    const newSession = newResult.rows[0];
    getLog().debug(
      { conversationId, reason, parentSessionId: current?.id, newSessionId: newSession.id },
      'db.session_transition_completed'
    );
    return newSession;
  });
}

/**
 * Delete inactive sessions older than the specified number of days.
 * Only deletes sessions where active = false. A kept session, active or not, whose parent is
 * deleted loses its parent_session_id.
 *
 * @param retentionDays - Delete sessions ended more than this many days ago
 * @returns Number of deleted sessions
 */
export async function deleteOldSessions(retentionDays: number): Promise<number> {
  const expired = `active = false
       AND ended_at IS NOT NULL
       AND ended_at < ${getDialect().nowMinusDays(1)}`;
  const count = await getDatabase().withTransaction(async query => {
    // The foreign key has no delete action, so one remaining link would refuse the whole DELETE.
    await query(
      `UPDATE remote_agent_sessions SET parent_session_id = NULL
       WHERE parent_session_id IN (SELECT id FROM remote_agent_sessions WHERE ${expired})`,
      [retentionDays]
    );
    const deleted = await query(`DELETE FROM remote_agent_sessions WHERE ${expired}`, [
      retentionDays,
    ]);
    return deleted.rowCount;
  });
  if (count > 0) {
    getLog().info({ deletedCount: count, retentionDays }, 'sessions.cleanup_completed');
  }
  return count;
}
