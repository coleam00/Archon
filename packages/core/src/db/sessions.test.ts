// @archon-test-isolated
import { describe, expect, test } from 'bun:test';
import { useScratchHomeDatabase } from '../test/scratch-home-database';
import type { Session } from '../types';
import { getDatabase } from './connection';
import {
  getActiveSession,
  updateSession,
  deactivateSession,
  transitionSession,
  deleteOldSessions,
  SessionNotFoundError,
} from './sessions';

useScratchHomeDatabase();

async function insertConversation(): Promise<string> {
  const { rows } = await getDatabase().query<{ id: string }>(
    `INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id)
     VALUES ('test', $1) RETURNING id`,
    [crypto.randomUUID()]
  );
  return rows[0].id;
}

async function insertCodebase(): Promise<string> {
  const { rows } = await getDatabase().query<{ id: string }>(
    `INSERT INTO remote_agent_codebases (name, default_cwd) VALUES ('test', '/tmp/test') RETURNING id`
  );
  return rows[0].id;
}

/** The store has no reader for a session that ended. */
async function readSession(id: string): Promise<Session | undefined> {
  const { rows } = await getDatabase().query<Session>(
    'SELECT * FROM remote_agent_sessions WHERE id = $1',
    [id]
  );
  return rows[0];
}

/** The first session of a new conversation. */
async function startSession(): Promise<Session> {
  return transitionSession(await insertConversation(), 'first-message', {
    ai_assistant_type: 'claude',
  });
}

describe('sessions', () => {
  describe('getActiveSession', () => {
    test('returns the active session of the conversation asked for', async () => {
      const first = await startSession();
      const second = await startSession();

      expect(await getActiveSession(first.conversation_id)).toEqual(first);
      expect(await getActiveSession(second.conversation_id)).toEqual(second);
    });

    test('returns null when no active session', async () => {
      await startSession();

      expect(await getActiveSession(await insertConversation())).toBeNull();
    });
  });

  describe('updateSession', () => {
    test('sets and clears assistant_session_id of that session only', async () => {
      const session = await startSession();
      const other = await startSession();

      await updateSession(session.id, 'claude-session-xyz');
      expect(await getActiveSession(session.conversation_id)).toEqual({
        ...session,
        assistant_session_id: 'claude-session-xyz',
      });
      expect(await getActiveSession(other.conversation_id)).toEqual(other);

      await updateSession(session.id, null);
      expect(await getActiveSession(session.conversation_id)).toEqual(session);
    });

    test('throws SessionNotFoundError when session does not exist (updateSession)', async () => {
      const error = await updateSession('non-existent', 'new-session-id').catch(e => e);
      expect(error).toBeInstanceOf(SessionNotFoundError);
      expect(error.message).toBe('Session not found: non-existent');
    });
  });

  describe('deactivateSession', () => {
    test('ends that session only, with the time and the reason', async () => {
      const session = await startSession();
      const other = await startSession();

      await deactivateSession(session.id, 'reset-requested');

      expect(await getActiveSession(session.conversation_id)).toBeNull();
      const ended = await readSession(session.id);
      expect(ended?.ended_at).toBeTruthy();
      expect(ended?.ended_reason).toBe('reset-requested');
      expect(await getActiveSession(other.conversation_id)).toEqual(other);
    });

    test('throws SessionNotFoundError when session does not exist', async () => {
      const error = await deactivateSession('non-existent', 'reset-requested').catch(e => e);
      expect(error).toBeInstanceOf(SessionNotFoundError);
      expect(error.message).toBe('Session not found: non-existent');
    });
  });

  describe('transitionSession', () => {
    test('creates first session when no current session exists', async () => {
      const conversationId = await insertConversation();
      const codebaseId = await insertCodebase();

      const created = await transitionSession(conversationId, 'first-message', {
        codebase_id: codebaseId,
        ai_assistant_type: 'codex',
      });

      expect(created).toMatchObject({
        conversation_id: conversationId,
        codebase_id: codebaseId,
        ai_assistant_type: 'codex',
        assistant_session_id: null,
        parent_session_id: null,
        transition_reason: 'first-message',
        ended_at: null,
      });
      expect(await getActiveSession(conversationId)).toEqual(created);
    });

    test('creates new session linked to the one it replaces, which ends', async () => {
      const first = await startSession();

      const second = await transitionSession(first.conversation_id, 'plan-to-execute', {
        ai_assistant_type: 'claude',
      });

      expect(second.id).not.toBe(first.id);
      expect(second.parent_session_id).toBe(first.id);
      expect(second.transition_reason).toBe('plan-to-execute');
      expect(await getActiveSession(first.conversation_id)).toEqual(second);
      const ended = await readSession(first.id);
      expect(Boolean(ended?.active)).toBe(false);
      expect(ended?.ended_at).toBeTruthy();
      expect(ended?.ended_reason).toBe('plan-to-execute');
    });

    test('leaves the first session active and unchanged when the insert of the second fails', async () => {
      const first = await startSession();

      // The first session is ended before the foreign key refuses the insert.
      await expect(
        transitionSession(first.conversation_id, 'plan-to-execute', {
          codebase_id: 'no-such-codebase',
          ai_assistant_type: 'claude',
        })
      ).rejects.toThrow();

      expect(await getActiveSession(first.conversation_id)).toEqual(first);
    });
  });

  describe('deleteOldSessions', () => {
    const setEnd = (session: Session, active: 0 | 1, age: string) =>
      getDatabase().query(
        "UPDATE remote_agent_sessions SET active = $1, ended_at = datetime('now', $2) WHERE id = $3",
        [active, age, session.id]
      );

    test('deletes only ended sessions past the age', async () => {
      const old = await startSession();
      await setEnd(old, 0, '-40 days');
      const recent = await startSession();
      await setEnd(recent, 0, '-5 days');
      const running = await startSession();
      const activeWithOldEnd = await startSession();
      await setEnd(activeWithOldEnd, 1, '-40 days');

      expect(await deleteOldSessions(30)).toBe(1);

      expect(await readSession(old.id)).toBeUndefined();
      for (const kept of [recent, running, activeWithOldEnd]) {
        expect(await readSession(kept.id)).toBeDefined();
      }
    });

    test('deletes old sessions that other sessions name as their parent', async () => {
      const replace = (session: Session) =>
        transitionSession(session.conversation_id, 'plan-to-execute', {
          ai_assistant_type: 'claude',
        });
      const grandparent = await startSession();
      const parent = await replace(grandparent);
      const running = await replace(parent);
      await setEnd(grandparent, 0, '-50 days');
      await setEnd(parent, 0, '-40 days');
      const parentOfRecent = await startSession();
      const recent = await replace(parentOfRecent);
      await setEnd(parentOfRecent, 0, '-40 days');
      await setEnd(recent, 0, '-5 days');
      const unrelated = await startSession();
      await setEnd(unrelated, 0, '-40 days');

      expect(await deleteOldSessions(30)).toBe(4);

      for (const old of [grandparent, parent, parentOfRecent, unrelated]) {
        expect(await readSession(old.id)).toBeUndefined();
      }
      expect((await readSession(recent.id))?.parent_session_id).toBeNull();
      expect(await getActiveSession(running.conversation_id)).toEqual({
        ...running,
        parent_session_id: null,
      });
      expect((await replace(running)).parent_session_id).toBe(running.id);
    });
  });
});
