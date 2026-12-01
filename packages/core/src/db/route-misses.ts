import { randomUUID } from 'node:crypto';
import { getDatabase } from './connection';
import { type ConversationVisibility, visibilityWhere } from './conversation-visibility';

interface RouteScope {
  codebaseId: string;
  conversationId: string;
}

export interface RouteSuggestion {
  label: string;
  workflowName: string;
  cases: { missId: string; conversationId: string; runId: string }[];
}

export async function recordRouteMiss(
  input: RouteScope & { turnId: string; label: string }
): Promise<string | null> {
  const label = input.label.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!label || label.length > 80 || !input.turnId) return null;
  const result = await getDatabase().query<{ id: string }>(
    `INSERT INTO remote_agent_route_misses (id, codebase_id, conversation_id, turn_id, label)
     SELECT $1, codebase_id, id, $4, $5 FROM remote_agent_conversations
     WHERE codebase_id = $2 AND id = $3 AND deleted_at IS NULL
     ON CONFLICT (codebase_id, conversation_id, turn_id) DO UPDATE SET turn_id = excluded.turn_id
     RETURNING id`,
    [randomUUID(), input.codebaseId, input.conversationId, input.turnId, label]
  );
  return result.rows[0]?.id ?? null;
}

export async function linkRouteMiss(
  input: RouteScope & { missId: string; runId: string }
): Promise<boolean> {
  const result = await getDatabase().query(
    `UPDATE remote_agent_route_misses SET run_id = $4
     WHERE id = $1 AND codebase_id = $2 AND conversation_id = $3
       AND (run_id IS NULL OR run_id = $4)
       AND EXISTS (SELECT 1 FROM remote_agent_workflow_runs
                   WHERE id = $4 AND codebase_id = $2 AND COALESCE(parent_conversation_id, conversation_id) = $3)
       AND NOT EXISTS (SELECT 1 FROM remote_agent_route_misses WHERE run_id = $4 AND id <> $1)`,
    [input.missId, input.codebaseId, input.conversationId, input.runId]
  );
  return result.rowCount === 1;
}

function viewerKey(visibility: ConversationVisibility): string {
  return visibility.kind === 'all' ? 'all' : `owner:${visibility.userId}`;
}

export async function getRouteSuggestion(
  codebaseId: string,
  visibility: ConversationVisibility
): Promise<RouteSuggestion | null> {
  const db = getDatabase();
  const params: unknown[] = [codebaseId, viewerKey(visibility)];
  const visible = visibilityWhere(visibility, params);
  // A launch or successful exit alone says nothing about acceptance. Look for the
  // ordinary approval gate, excluding permission to write back and loop feedback.
  const result = await db.query<{
    id: string;
    conversation_id: string;
    run_id: string;
    label: string;
    workflow_name: string;
  }>(
    `WITH eligible AS (
       SELECT m.id, m.conversation_id, m.run_id, m.label, r.workflow_name, r.completed_at,
              d.miss_id AS dismissed
       FROM remote_agent_route_misses m
       JOIN remote_agent_workflow_runs r ON r.id = m.run_id AND r.codebase_id = m.codebase_id
       LEFT JOIN remote_agent_route_miss_dismissals d ON d.miss_id = m.id AND d.viewer = $2
       WHERE m.codebase_id = $1 AND m.conversation_id IN (
         SELECT id FROM remote_agent_conversations WHERE codebase_id = $1 AND deleted_at IS NULL${visible})
         AND r.status = 'completed' AND COALESCE(r.completed_outcome, r.outcome, 'succeeded') = 'succeeded'
         AND (SELECT ${db.sql.jsonText('e.data', 'decision')} FROM remote_agent_workflow_events e
                     WHERE e.workflow_run_id = r.id AND e.event_type = 'approval_received'
                       AND ${db.sql.jsonText('e.data', 'gate')} IS NULL
                       AND ${db.sql.jsonText('e.data', 'iteration')} IS NULL
                     ORDER BY COALESCE(e.event_order, 0) DESC, e.created_at DESC, e.id DESC LIMIT 1) = 'approved'
     ), suggestion AS (
       SELECT label, workflow_name FROM eligible GROUP BY label, workflow_name
       HAVING COUNT(*) >= 3 AND COUNT(dismissed) < COUNT(*)
       ORDER BY COUNT(*) DESC, MAX(completed_at) DESC, label, workflow_name LIMIT 1
     )
     SELECT e.id, e.conversation_id, e.run_id, e.label, e.workflow_name
     FROM eligible e JOIN suggestion s ON e.label = s.label AND e.workflow_name = s.workflow_name
     ORDER BY e.completed_at DESC, e.id`,
    params
  );
  const first = result.rows[0];
  if (!first) return null;
  return {
    label: first.label,
    workflowName: first.workflow_name,
    cases: result.rows.map(row => ({
      missId: row.id,
      runId: row.run_id,
      conversationId: row.conversation_id,
    })),
  };
}

export async function dismissRouteSuggestion(
  codebaseId: string,
  visibility: ConversationVisibility,
  suggestion: RouteSuggestion
): Promise<void> {
  // Dismiss only evidence presented to this viewer. A new case arriving while
  // the card is open must still surface on the next read.
  const db = getDatabase();
  const params: unknown[] = [
    codebaseId,
    viewerKey(visibility),
    suggestion.label,
    suggestion.workflowName,
    JSON.stringify(suggestion.cases.map(c => c.missId)),
  ];
  const visible = visibilityWhere(visibility, params);
  const caseIds =
    db.dialect === 'postgres'
      ? 'SELECT value::uuid FROM json_array_elements_text($5::json) AS cases(value)'
      : 'SELECT value FROM json_each($5)';
  await db.query(
    `INSERT INTO remote_agent_route_miss_dismissals (miss_id, viewer)
     SELECT m.id, $2 FROM remote_agent_route_misses m
     JOIN remote_agent_workflow_runs r ON r.id = m.run_id AND r.codebase_id = m.codebase_id
     WHERE m.codebase_id = $1 AND m.label = $3 AND r.workflow_name = $4
       AND m.id IN (${caseIds}) AND m.conversation_id IN (
         SELECT id FROM remote_agent_conversations WHERE codebase_id = $1 AND deleted_at IS NULL${visible})
     ON CONFLICT (miss_id, viewer) DO NOTHING`,
    params
  );
}
