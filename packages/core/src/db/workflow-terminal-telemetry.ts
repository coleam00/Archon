import { createLogger, isTelemetryDisabled } from '@archon/paths';
import {
  reportRunTerminalTelemetry,
  RUN_TELEMETRY_EVENT_TYPES,
  type RunTelemetryEvent,
} from '@archon/workflows/run-terminal-telemetry';
import { pool } from './connection';
import { sqlInList } from './sql-in-list';
import { getDagResumeSnapshot } from './workflow-events';
import { normalizeWorkflowRun, type WorkflowRunRow } from './workflow-run-normalization';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.workflow-terminal-telemetry');
  return cachedLog;
}

/**
 * Report a run's committed terminal transition to anonymous telemetry. Every
 * terminal writer in this module calls it once, after its transaction commits
 * and only when its status CAS won — so each transition is reported exactly
 * once, never before the write, whichever caller ended the run.
 *
 * Best-effort: the status write is authoritative. A failure here is logged and
 * reports nothing for that run; it never fails the caller.
 */
export async function reportRunTerminal(runId: string): Promise<void> {
  if (isTelemetryDisabled()) return;
  try {
    const runResult = await pool.query<WorkflowRunRow>(
      'SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE id = $1',
      [runId]
    );
    const run = runResult.rows[0];
    if (!run) return;
    // Only the rows the projection reads: a long run's tool and activity rows would
    // otherwise be loaded, with their payloads, on every terminal write.
    const params: unknown[] = [runId];
    const events = await pool.query<RunTelemetryEvent>(
      `SELECT event_type, step_name, data, created_at FROM remote_agent_workflow_events
       WHERE workflow_run_id = $1
         AND event_type IN (${sqlInList(params, RUN_TELEMETRY_EVENT_TYPES)})
       ORDER BY COALESCE(event_order, 0) ASC, created_at ASC, id ASC`,
      params
    );
    const usage = await getDagResumeSnapshot(runId);
    reportRunTerminalTelemetry(normalizeWorkflowRun(run), events.rows, usage);
  } catch (error) {
    getLog().warn(
      { err: error as Error, workflowRunId: runId },
      'db.run_terminal_telemetry_failed'
    );
  }
}
