import {
  buildTerminalRecord,
  observeTerminalArtifacts,
  terminalArtifactsFor,
  type TerminalArtifacts,
  type TerminalRecordEvent,
} from '@archon/workflows/terminal-record';
import type { RunTerminalStatus, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { TerminalRecord } from '@archon/workflows/schemas/terminal-record';
import { NODE_STATE_EVENT_TYPES } from '@archon/workflows/store';
import type { IDatabase } from './adapters/types';
import { getDatabase } from './connection';
import { EVENT_DATA_AS_TEXT, runEventsSql } from './run-events-sql';
import { normalizeWorkflowRun, type WorkflowRunRow } from './workflow-run-normalization';
import { getLog } from './workflow-run-shared';
import { insertWorkflowEvent, type WorkflowEventInput } from './workflow-events';

/** Walk one run's artifacts outside any transaction; a missing run observes nothing. */
export async function observeRunTerminalArtifacts(id: string): Promise<TerminalArtifacts> {
  const result = await getDatabase().query<Pick<WorkflowRun, 'id' | 'output_root'>>(
    'SELECT id, output_root FROM remote_agent_workflow_runs WHERE id = $1',
    [id]
  );
  return observeTerminalArtifacts(result.rows);
}

/**
 * The winning status update, its projection, and its event share this transaction.
 * It does database work only: the caller walks the artifacts first, because a walk
 * inside the transaction holds the SQLite write lock for its whole duration.
 */
export async function insertTerminalWorkflowEvent(
  query: IDatabase['query'],
  event: WorkflowEventInput & {
    event_type: `workflow_${RunTerminalStatus}`;
  },
  artifacts: TerminalArtifacts
): Promise<TerminalRecord> {
  const runResult = await query<WorkflowRunRow>(
    'SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE id = $1',
    [event.workflow_run_id]
  );
  const row = runResult.rows[0];
  if (!row) throw new Error(`Terminal workflow run disappeared: ${event.workflow_run_id}`);
  // The record folds only node-state rows (readNodeRecordEvent), so inside the write lock
  // the read asks for only those and leaves provider payloads in the table.
  const eventParams: unknown[] = [];
  const eventResult = await query<TerminalRecordEvent>(
    runEventsSql(
      `event_type, step_name, ${EVENT_DATA_AS_TEXT}`,
      eventParams,
      [event.workflow_run_id],
      NODE_STATE_EVENT_TYPES
    ),
    eventParams
  );
  const run = normalizeWorkflowRun(row);
  const observed = artifacts.get(run.id);
  const manifest = terminalArtifactsFor(run, observed);
  if (manifest !== observed)
    getLog().warn({ workflowRunId: run.id }, 'db.workflow_terminal_artifacts_not_observed');
  const record = buildTerminalRecord({ run, events: eventResult.rows, artifacts: manifest });
  await insertWorkflowEvent(query, { ...event, data: { ...event.data, terminal_record: record } });
  return record;
}
