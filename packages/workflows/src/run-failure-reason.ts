/** Why a run failed, in short: the one order the attention queue and the ended-run list read. */
import { createLogger } from '@archon/paths';
import { readRunStopReason } from './schemas/run-metadata';
import { launchFailureReason } from './schemas/run-terminal-reason';
import type { TerminalRecord } from './schemas/terminal-record';
import type { WorkflowRun } from './schemas/workflow-run';
import { shortError } from './short-error';
import { getTerminalRecord, terminalReason, type TerminalRecordEvent } from './terminal-record';

/**
 * Why `run` failed, from its terminal event among `events`: for a failed run the first failed
 * node's error, and for one that completed with a failed outcome what its `returns:` node said
 * (`terminalReason`). A failed run whose record is missing or unreadable falls back to the error
 * the run recorded, shortened the same way (`shortError`). A launch failure reads as
 * `launchFailureReason` says; `workflow get` keeps the full error. Empty when none is recorded.
 */
export function runFailureReason(
  run: Pick<WorkflowRun, 'id' | 'status' | 'metadata'>,
  events: readonly TerminalRecordEvent[]
): string[] {
  // A completed run may still carry what an earlier attempt of it failed on.
  const failed = run.status === 'failed';
  const { error } = run.metadata;
  const launch = failed ? launchFailureReason(readRunStopReason(run.metadata), error) : undefined;
  if (launch !== undefined) return [launch];
  let record: TerminalRecord | null = null;
  try {
    record = getTerminalRecord(run.status, events);
  } catch (err) {
    createLogger('workflow.run_failure').warn(
      { err: err as Error, runId: run.id },
      'workflow.run_terminal_record_unreadable'
    );
  }
  const reason = terminalReason(record);
  if (reason.length > 0) return reason;
  return failed && typeof error === 'string' && error.trim() !== ''
    ? [shortError(error, run.id)]
    : [];
}
