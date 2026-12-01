import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { RouteSuggestion } from '../schemas/route-suggestion';
import type { IDatabase } from './adapters/types';
import { getDatabase } from './connection';
import { type ConversationVisibility, visibilityWhere } from './conversation-visibility';

interface RouteScope {
  codebaseId: string;
  conversationId: string;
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
  const db = getDatabase();
  return db.withTransaction(async query => {
    // Serialize appends per miss, including callbacks arriving concurrently.
    const miss = await query<{ run_id: string | null }>(
      `SELECT m.run_id FROM remote_agent_route_misses m
       JOIN remote_agent_workflow_runs r ON r.codebase_id = m.codebase_id
         AND COALESCE(r.parent_conversation_id, r.conversation_id) = m.conversation_id
       WHERE m.id = $1 AND m.codebase_id = $2 AND m.conversation_id = $3 AND r.id = $4
       ${db.sql.rowLock()}`,
      [input.missId, input.codebaseId, input.conversationId, input.runId]
    );
    const row = miss.rows[0];
    if (!row) return false;
    // A run may belong to at most one miss, whether it was the first launch
    // or a later step. Locking its row above serializes concurrent claims.
    const claimed = await query<{ miss_id: string }>(
      'SELECT miss_id FROM remote_agent_route_miss_runs WHERE run_id = $1',
      [input.runId]
    );
    if (claimed.rows[0]) return claimed.rows[0].miss_id === input.missId;
    if (!row.run_id) {
      await query('UPDATE remote_agent_route_misses SET run_id = $2 WHERE id = $1', [
        input.missId,
        input.runId,
      ]);
    } else {
      await query(
        `INSERT INTO remote_agent_route_miss_followups (miss_id, run_id, position)
         SELECT $1, $2, COALESCE(MAX(position),1) + 1 FROM remote_agent_route_miss_followups WHERE miss_id = $1`,
        [input.missId, input.runId]
      );
    }
    return true;
  });
}

function viewerKey(visibility: ConversationVisibility): string {
  return visibility.kind === 'all' ? 'all' : `owner:${visibility.userId}`;
}

// Assemble each *whole* visible case before selecting a pattern. A deleted run
// leaves its position behind, so it cannot turn a partial history into proof.
function recoveredCases(
  db: IDatabase,
  visibility: ConversationVisibility,
  params: unknown[]
): string {
  const visible = visibilityWhere(visibility, params);
  function orderedArray(column: string): string {
    return db.dialect === 'postgres'
      ? `json_agg(${column} ORDER BY l.position)::text`
      : `json_group_array(${column} ORDER BY l.position)`;
  }
  return `WITH visible_misses AS MATERIALIZED (
    SELECT id, label, conversation_id, codebase_id FROM remote_agent_route_misses
    WHERE codebase_id = $1 AND conversation_id IN (
      SELECT id FROM remote_agent_conversations WHERE codebase_id = $1 AND deleted_at IS NULL${visible})
  ), linked AS MATERIALIZED (
    SELECT miss_id, position, run_id FROM remote_agent_route_miss_runs
    WHERE miss_id IN (SELECT id FROM visible_misses)
  ), sequences AS (
    SELECT m.id, m.conversation_id, m.label, MAX(l.position) AS steps,
           ${orderedArray('r.workflow_name')} AS workflow_names,
           ${orderedArray('l.run_id')} AS run_ids, MAX(r.completed_at) AS completed_at
    FROM visible_misses m JOIN linked l ON l.miss_id = m.id
    LEFT JOIN remote_agent_workflow_runs r ON r.id = l.run_id AND r.codebase_id = m.codebase_id
    GROUP BY m.id, m.conversation_id, m.label
    HAVING COUNT(*) = COUNT(CASE WHEN r.status = 'completed'
                 AND COALESCE(r.completed_outcome, r.outcome, 'succeeded') = 'succeeded' THEN 1 END)
       AND (COUNT(*) = 1 OR COUNT(DISTINCT r.workflow_name) > 1)
  ), eligible AS MATERIALIZED (
    SELECT s.*, last.run_id AS final_run_id, d.position AS dismissed_position FROM sequences s
    JOIN linked last ON last.miss_id = s.id AND last.position = s.steps
    LEFT JOIN remote_agent_route_miss_dismissals d ON d.miss_id = s.id AND d.viewer = $2
    WHERE (SELECT ${db.sql.jsonText('e.data', 'decision')} FROM remote_agent_workflow_events e
           WHERE e.workflow_run_id = last.run_id AND e.event_type = 'approval_received'
             AND ${db.sql.jsonText('e.data', 'gate')} IS NULL
             AND ${db.sql.jsonText('e.data', 'iteration')} IS NULL
           ORDER BY COALESCE(e.event_order, 0) DESC, e.created_at DESC, e.id DESC LIMIT 1) = 'approved'
  )`;
}

const stringArray = z.array(z.string()).min(1);

export async function getRouteSuggestion(
  codebaseId: string,
  visibility: ConversationVisibility
): Promise<RouteSuggestion | null> {
  const db = getDatabase();
  const params: unknown[] = [codebaseId, viewerKey(visibility)];
  const evidence = recoveredCases(db, visibility, params);
  const result = await db.query<{
    id: string;
    conversation_id: string;
    run_ids: string;
    label: string;
    workflow_names: string;
  }>(
    `${evidence}, suggestion AS (
       SELECT label, workflow_names FROM eligible GROUP BY label, workflow_names
       HAVING COUNT(*) >= 3 AND MAX(steps - COALESCE(dismissed_position, 0)) > 0
       ORDER BY CASE WHEN MAX(steps) > 1 THEN 0 ELSE 1 END, COUNT(*) DESC,
                MAX(completed_at) DESC, label, workflow_names LIMIT 1
     )
     SELECT e.id, e.conversation_id, e.run_ids, e.label, e.workflow_names
     FROM eligible e JOIN suggestion s ON e.label = s.label AND e.workflow_names = s.workflow_names
     ORDER BY e.completed_at DESC, e.id`,
    params
  );
  const first = result.rows[0];
  if (!first) return null;
  const workflowNames = stringArray.parse(JSON.parse(first.workflow_names));
  const cases = result.rows.map(row => ({
    missId: row.id,
    conversationId: row.conversation_id,
    runIds: stringArray.parse(JSON.parse(row.run_ids)),
  }));
  if (workflowNames.length === 1) {
    return {
      kind: 'route',
      label: first.label,
      workflowName: workflowNames[0],
      cases: cases.map(({ runIds, ...c }) => ({ ...c, runId: runIds[0] })),
    };
  }
  return { kind: 'agent', label: first.label, workflowNames, cases };
}

export async function dismissRouteSuggestion(
  codebaseId: string,
  visibility: ConversationVisibility,
  suggestion: RouteSuggestion
): Promise<void> {
  // The last run ID identifies the exact version shown, even if another step
  // has since been linked to that miss. A stale card cannot suppress it.
  const db = getDatabase();
  const workflowNames =
    suggestion.kind === 'agent' ? suggestion.workflowNames : [suggestion.workflowName];
  const lastRunIds =
    suggestion.kind === 'agent'
      ? suggestion.cases.map(c => c.runIds.at(-1))
      : suggestion.cases.map(c => c.runId);
  const params: unknown[] = [
    codebaseId,
    viewerKey(visibility),
    suggestion.label,
    JSON.stringify(workflowNames),
    JSON.stringify(lastRunIds),
  ];
  const evidence = recoveredCases(db, visibility, params);
  const samePattern =
    db.dialect === 'postgres' ? 'e.workflow_names::jsonb = $4::jsonb' : 'e.workflow_names = $4';
  const lastIds =
    db.dialect === 'postgres'
      ? 'SELECT value FROM json_array_elements_text($5::json)'
      : 'SELECT value FROM json_each($5)';
  await db.query(
    `${evidence} INSERT INTO remote_agent_route_miss_dismissals (miss_id, viewer, position)
     SELECT e.id, $2, e.steps FROM eligible e
     WHERE e.label = $3 AND ${samePattern} AND CAST(e.final_run_id AS TEXT) IN (${lastIds})
     ON CONFLICT (miss_id, viewer) DO UPDATE SET position = excluded.position
     WHERE remote_agent_route_miss_dismissals.position < excluded.position`,
    params
  );
}
