import { noDefaultProviderMessage } from '@archon/provider-contract';
import { providerRegistry } from '@archon/providers';
import type {
  ConversationBinding,
  ConversationCheckout,
  ProjectSelection,
  UpdateConversationInput,
} from '../schemas/conversation';
/**
 * Database operations for conversations
 */
import { lockConversationOwnership } from './conversation-ownership';
import { listConversationDetachBlockers } from './workflows';
import { pool, getDialect, getDatabase } from './connection';
import { visibilityWhere, type ConversationVisibility } from './conversation-visibility';
import type { Codebase, Conversation } from '../types';
import { ConversationNotFoundError } from '../types';
import { createLogger } from '@archon/paths';
import {
  assertPublicConversation,
  assertPublicConversationIdentity,
  notOriginAnchor,
} from './workflow-origin-anchor';
import { loadConfig } from '../config/config-loader';
import { resolveProjectAssistant } from '../config/project-assistant';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.conversations');
  return cachedLog;
}

/**
 * Get a conversation by its database ID
 */
export async function getConversationById(id: string): Promise<Conversation | null> {
  assertPublicConversation(id);
  const result = await pool.query<Conversation>(
    'SELECT * FROM remote_agent_conversations WHERE id = $1',
    [id]
  );
  return result.rows[0] ?? null;
}

/**
 * Find a conversation by platform_conversation_id only (no platform_type filter).
 * Rejects IDs shared by multiple platforms rather than selecting an arbitrary row.
 * Used by the Web UI API to load conversations from any platform.
 */
export async function findConversationByPlatformId(
  platformId: string
): Promise<Conversation | null> {
  const result = await pool.query<Conversation>(
    `SELECT * FROM remote_agent_conversations WHERE platform_conversation_id = $1 AND ${notOriginAnchor('id')}`,
    [platformId]
  );
  if (result.rows.length > 1) throw new Error('Ambiguous conversation platform ID');
  return result.rows[0] ?? null;
}

/**
 * Get a conversation by platform type and platform ID
 * Returns null if not found (unlike getOrCreate which creates)
 */
export async function getConversationByPlatformId(
  platformType: string,
  platformId: string
): Promise<Conversation | null> {
  const result = await pool.query<Conversation>(
    `SELECT * FROM remote_agent_conversations WHERE platform_type = $1 AND platform_conversation_id = $2 AND ${notOriginAnchor('id')}`,
    [platformType, platformId]
  );
  return result.rows[0] ?? null;
}

export async function getOrCreateConversation(
  platformType: string,
  platformId: string,
  codebaseId?: string,
  parentConversationId?: string,
  userId?: string
): Promise<Conversation> {
  assertPublicConversationIdentity(platformType, platformId);
  const existing = await pool.query<Conversation>(
    'SELECT * FROM remote_agent_conversations WHERE platform_type = $1 AND platform_conversation_id = $2',
    [platformType, platformId]
  );

  if (existing.rows[0]) {
    // First-user-wins: do not overwrite user_id on subsequent messages in the
    // same thread from a different user. Per-message attribution lives on
    // workflow_runs/messages instead.
    return existing.rows[0];
  }

  // Check if we should inherit from a parent conversation (e.g., a chat thread inheriting from its parent channel)
  let inheritedCodebaseId: string | null = null;
  let inheritedCwd: string | null = null;
  let assistantType: string | undefined;

  if (parentConversationId) {
    const parent = await pool.query<Conversation>(
      `SELECT * FROM remote_agent_conversations WHERE platform_type = $1 AND platform_conversation_id = $2 AND ${notOriginAnchor('id')}`,
      [platformType, parentConversationId]
    );
    if (parent.rows[0]) {
      inheritedCodebaseId = parent.rows[0].codebase_id;
      inheritedCwd = parent.rows[0].cwd;
      assistantType = parent.rows[0].ai_assistant_type;
      getLog().debug(
        { inheritedCodebaseId, inheritedCwd },
        'db.conversation_parent_context_inherited'
      );
    }
  }

  // Use provided codebase or inherited codebase
  const finalCodebaseId = codebaseId ?? inheritedCodebaseId;

  // An explicitly scoped project overrides the parent conversation provider.
  if (codebaseId) {
    const codebase = await pool.query<Pick<Codebase, 'ai_assistant_type' | 'default_cwd'>>(
      'SELECT ai_assistant_type, default_cwd FROM remote_agent_codebases WHERE id = $1',
      [codebaseId]
    );
    if (codebase.rows[0]) {
      assistantType = await resolveProjectAssistant(codebase.rows[0]);
    }
  }

  // Personal defaults are applied per turn, so shared conversations store only
  // the project choice or configured default. Configuration errors must surface
  // rather than recording a different provider that could spend on later turns.
  if (assistantType === undefined) {
    assistantType = (await loadConfig()).assistant;
  }

  if (assistantType === undefined) throw new Error(noDefaultProviderMessage(providerRegistry));

  const created = await pool.query<Conversation>(
    'INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id, ai_assistant_type, codebase_id, cwd, user_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
    [platformType, platformId, assistantType, finalCodebaseId, inheritedCwd, userId ?? null]
  );

  return created.rows[0];
}

/** Update a conversation; throws `ConversationNotFoundError` when it does not exist. */
export async function updateConversation(
  id: string,
  updates: UpdateConversationInput
): Promise<void> {
  assertPublicConversation(id);
  const set = assignments(updates);
  if (set === undefined) return;
  const result = await pool.query(
    `UPDATE remote_agent_conversations SET ${set.sql} WHERE id = $${String(set.values.length + 1)}`,
    [...set.values, id]
  );
  if (result.rowCount > 0) return;
  getLog().error({ conversationId: id, updates }, 'db.conversation_update_not_found');
  throw new ConversationNotFoundError(id);
}

/**
 * Select the conversation's project and return the selection. `clear` always drops the
 * conversation's checkout binding (an operator's project switch); `keep-same-project` keeps it
 * when the conversation already names `project` (a start attaching the project it runs on).
 * Every selection that drops the binding starts a new generation, so a start that captured an
 * earlier selection can no longer bind its checkout over it, even after a switch away and back.
 */
export async function selectConversationProject(
  id: string,
  project: string,
  binding: 'clear' | 'keep-same-project'
): Promise<ProjectSelection> {
  assertPublicConversation(id);
  return getDatabase().withTransaction(async query => {
    const current = await query<{ codebase_id: string | null; binding_generation: number }>(
      `SELECT codebase_id, binding_generation FROM remote_agent_conversations WHERE id = $1${getDialect().rowLock()}`,
      [id]
    );
    const row = current.rows[0];
    if (!row) {
      getLog().error({ conversationId: id, project }, 'db.conversation_update_not_found');
      throw new ConversationNotFoundError(id);
    }
    const generation = Number(row.binding_generation);
    if (binding === 'keep-same-project' && row.codebase_id === project) {
      return { project, generation };
    }
    await query(
      `UPDATE remote_agent_conversations SET codebase_id = $1, cwd = NULL, isolation_env_id = NULL, binding_generation = $2, updated_at = ${getDialect().now()} WHERE id = $3`,
      [project, generation + 1, id]
    );
    return { project, generation: generation + 1 };
  });
}

/**
 * Bind a start's checkout to its conversation, only while the conversation still holds
 * `selection`, the project selection the start captured; `true` when the binding was written.
 *
 * A start binds its checkout long after the message that started it, by which time the
 * conversation may have been switched to another project, or away and back, and that switch's
 * binding must stand. The selection test and the write are one UPDATE, so no switch lands
 * between them. A conversation that does not exist is reported as skipped too: this write
 * cannot tell the two apart without a second read, and neither leaves a binding to keep.
 */
export async function bindConversationCheckout(
  id: string,
  selection: ProjectSelection,
  checkout: ConversationCheckout
): Promise<boolean> {
  assertPublicConversation(id);
  const set = assignments(checkout);
  if (set === undefined) return true;
  const n = set.values.length;
  const result = await pool.query(
    `UPDATE remote_agent_conversations SET ${set.sql} WHERE id = $${String(n + 1)} AND codebase_id = $${String(n + 2)} AND binding_generation = $${String(n + 3)}`,
    [...set.values, id, selection.project, selection.generation]
  );
  if (result.rowCount > 0) return true;
  getLog().info({ conversationId: id, selection }, 'db.conversation_update_skipped');
  return false;
}

/**
 * The checkout the conversation holds now under `selection`: none when it has since been
 * switched, so a start never takes a checkout another selection bound.
 */
export async function getConversationCheckoutFor(
  id: string,
  selection: ProjectSelection
): Promise<ConversationBinding> {
  assertPublicConversation(id);
  const result = await pool.query<{
    codebase_id: string | null;
    isolation_env_id: string | null;
    binding_generation: number;
  }>(
    'SELECT codebase_id, isolation_env_id, binding_generation FROM remote_agent_conversations WHERE id = $1',
    [id]
  );
  const row = result.rows[0];
  if (!row) throw new ConversationNotFoundError(id);
  const held =
    row.codebase_id === selection.project &&
    Number(row.binding_generation) === selection.generation;
  return { conversationId: id, selection, isolationEnvId: held ? row.isolation_env_id : null };
}

/** The SET clause for `updates` with `updated_at`, its values numbered from $1. */
function assignments(
  updates: UpdateConversationInput
): { sql: string; values: (string | number | null)[] } | undefined {
  const fields: string[] = [];
  const values: (string | number | null)[] = [];
  const set = (column: string, value: string | number | null): void => {
    values.push(value);
    fields.push(`${column} = $${String(values.length)}`);
  };
  if (updates.codebase_id !== undefined) set('codebase_id', updates.codebase_id);
  if (updates.cwd !== undefined) set('cwd', updates.cwd);
  if (updates.isolation_env_id !== undefined) set('isolation_env_id', updates.isolation_env_id);
  if (updates.hidden !== undefined) set('hidden', updates.hidden ? 1 : 0);
  if (fields.length === 0) return undefined;
  fields.push(`updated_at = ${getDialect().now()}`);
  return { sql: fields.join(', '), values };
}

/**
 * List the conversations `visibility` lets the caller reach, ordered by recent activity.
 * `userId` is a narrowing filter on every platform, unlike `visibility`, which
 * leaves chat and forge rows reachable by everyone.
 */
export async function listConversations(
  visibility: ConversationVisibility,
  filter: {
    limit?: number;
    platformType?: string;
    codebaseId?: string;
    excludeEmpty?: boolean;
    userId?: string;
  } = {}
): Promise<readonly Conversation[]> {
  const { limit = 50, platformType, codebaseId, excludeEmpty = false, userId } = filter;
  const params: unknown[] = [];
  let sql =
    'SELECT * FROM remote_agent_conversations WHERE deleted_at IS NULL AND (hidden IS NULL OR hidden = false)';

  if (excludeEmpty) {
    sql +=
      ' AND (title IS NOT NULL OR EXISTS (SELECT 1 FROM remote_agent_messages WHERE conversation_id = remote_agent_conversations.id LIMIT 1))';
  }

  if (platformType) {
    params.push(platformType);
    sql += ` AND platform_type = $${String(params.length)}`;
  }

  if (codebaseId) {
    params.push(codebaseId);
    sql += ` AND codebase_id = $${String(params.length)}`;
  }

  if (userId) {
    params.push(userId);
    sql += ` AND user_id = $${String(params.length)}`;
  }

  sql += visibilityWhere(visibility, params);

  sql += ' ORDER BY last_activity_at DESC NULLS LAST';
  params.push(limit);
  sql += ` LIMIT $${String(params.length)}`;

  const result = await pool.query<Conversation>(sql, params);
  return result.rows;
}

/**
 * Update last_activity_at for staleness tracking
 */
export async function touchConversation(id: string): Promise<void> {
  assertPublicConversation(id);
  const dialect = getDialect();
  await pool.query(
    `UPDATE remote_agent_conversations SET last_activity_at = ${dialect.now()} WHERE id = $1`,
    [id]
  );
}

/**
 * Update conversation title
 */
export async function updateConversationTitle(id: string, title: string): Promise<void> {
  assertPublicConversation(id);
  const dialect = getDialect();
  const result = await pool.query(
    `UPDATE remote_agent_conversations SET title = $1, updated_at = ${dialect.now()} WHERE id = $2`,
    [title, id]
  );
  if (result.rowCount === 0) {
    throw new ConversationNotFoundError(id);
  }
}

/**
 * Soft delete a conversation (sets deleted_at timestamp)
 */
export async function softDeleteConversation(id: string): Promise<void> {
  assertPublicConversation(id);
  const dialect = getDialect();
  const result = await pool.query(
    `UPDATE remote_agent_conversations SET deleted_at = ${dialect.now()}, updated_at = ${dialect.now()} WHERE id = $1`,
    [id]
  );
  if (result.rowCount === 0) {
    throw new ConversationNotFoundError(id);
  }
}

export type ConversationDetachResult =
  | { status: 'detached'; projectName: string }
  | {
      status: 'refused';
      reason: 'parent-bound' | 'parent-changed' | 'neutral' | 'name';
    }
  | {
      status: 'blocked';
      runs: Awaited<ReturnType<typeof listConversationDetachBlockers>>;
      environmentId: string | null;
    };

export async function detachConversationProject(input: {
  conversationId: string;
  projectName: string;
  platformType: string;
  parentPlatformId?: string;
}): Promise<ConversationDetachResult> {
  return getDatabase().withTransaction(async query => {
    const findParent = async (): Promise<Conversation | undefined> => {
      if (!input.parentPlatformId) return undefined;
      const result = await query<Conversation>(
        `SELECT * FROM remote_agent_conversations WHERE platform_type = $1 AND platform_conversation_id = $2 AND ${notOriginAnchor('id')}`,
        [input.platformType, input.parentPlatformId]
      );
      return result.rows[0];
    };
    const parent = await findParent();
    await lockConversationOwnership(query, [input.conversationId, ...(parent ? [parent.id] : [])]);
    const currentParent = await findParent();
    if (currentParent?.id !== parent?.id) return { status: 'refused', reason: 'parent-changed' };
    if (currentParent?.codebase_id) return { status: 'refused', reason: 'parent-bound' };
    const result = await query<Conversation>(
      'SELECT * FROM remote_agent_conversations WHERE id = $1',
      [input.conversationId]
    );
    const conversation = result.rows[0];
    if (!conversation) throw new ConversationNotFoundError(input.conversationId);
    if (!conversation.codebase_id) return { status: 'refused', reason: 'neutral' };
    if (!input.projectName.trim()) return { status: 'refused', reason: 'name' };
    const projects = await query<{ id: string; name: string }>(
      'SELECT id, name FROM remote_agent_codebases WHERE name = $1',
      [input.projectName]
    );
    // Both dialects compare names byte-for-byte, so case-only mismatches already miss here.
    if (projects.rows.length !== 1 || projects.rows[0].id !== conversation.codebase_id) {
      return { status: 'refused', reason: 'name' };
    }
    const runs = await listConversationDetachBlockers(query, conversation.id);
    if (runs.length || conversation.isolation_env_id !== null) {
      return { status: 'blocked', runs, environmentId: conversation.isolation_env_id };
    }
    await query(
      `UPDATE remote_agent_sessions
       SET active = false, ended_at = ${getDialect().now()}, ended_reason = 'project-changed'
       WHERE conversation_id = $1 AND active = true`,
      [conversation.id]
    );
    const cleared = await query(
      `UPDATE remote_agent_conversations
       SET codebase_id = NULL, cwd = NULL, isolation_env_id = NULL, updated_at = ${getDialect().now()}
       WHERE id = $1`,
      [conversation.id]
    );
    if (cleared.rowCount !== 1) throw new ConversationNotFoundError(conversation.id);
    return { status: 'detached', projectName: projects.rows[0].name };
  });
}
