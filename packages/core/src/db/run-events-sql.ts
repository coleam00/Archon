import { sqlInList } from './sql-in-list';

/**
 * `columns` of the rows of `runIds` with one of `eventTypes`, each run's rows in durable event
 * order; both lists are pushed onto `params`. Served by idx_workflow_events_run_type, which
 * reads only the requested types of each run.
 */
export function runEventsSql(
  columns: string,
  params: unknown[],
  runIds: readonly string[],
  eventTypes: readonly string[]
): string {
  return `SELECT ${columns} FROM remote_agent_workflow_events
     WHERE workflow_run_id IN (${sqlInList(params, runIds)})
       AND event_type IN (${sqlInList(params, eventTypes)})
     ORDER BY workflow_run_id, COALESCE(event_order, 0) ASC, created_at ASC, id ASC`;
}

/**
 * The `data` column as stored text on every backend, for a read whose rows a fold decodes
 * (`decodeEventData`). PostgreSQL hands JSONB back decoded, so a JSONB string would arrive
 * looking like encoded text and be parsed a second time; as text, each row is decoded once.
 */
export const EVENT_DATA_AS_TEXT = 'CAST(data AS TEXT) AS data';
