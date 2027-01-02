/** Why a run failed, in short: the one order the attention queue and the ended-run list read. */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import { readRunStopReason } from './schemas/run-metadata';
import { launchFailureReason } from './schemas/run-terminal-reason';
import type { TerminalRecord } from './schemas/terminal-record';
import type { WorkflowRun } from './schemas/workflow-run';
import { shortError } from './short-error';
import type { IWorkflowStore } from './store';
import { getTerminalRecord, terminalReason, type TerminalRecordEvent } from './terminal-record';

/**
 * The record of `run`'s terminal event among `events`, or null when it has none or it cannot be
 * read. One unreadable record is logged, and must not fail a read over many runs.
 */
export function readTerminalRecord(
  run: Pick<WorkflowRun, 'id' | 'status'>,
  events: readonly TerminalRecordEvent[]
): TerminalRecord | null {
  try {
    return getTerminalRecord(run.status, events);
  } catch (err) {
    createLogger('workflow.run_failure').warn(
      { err: err as Error, runId: run.id },
      'workflow.run_terminal_record_unreadable'
    );
    tellOperator(`How run ${run.id} ended could not be read: ${(err as Error).message}`);
    return null;
  }
}

/**
 * What failed a run that could not launch, such as its worktree setup: the error it recorded,
 * shortened (`shortError`). Null for any other run. `runFailureReason` names only that the launch
 * failed, since attention is sent to other places; a list row carries the whole error already.
 */
export function launchError(run: Pick<WorkflowRun, 'id' | 'status' | 'metadata'>): string | null {
  const { error } = run.metadata;
  return run.status === 'failed' &&
    readRunStopReason(run.metadata)?.reason === 'launch_failed' &&
    typeof error === 'string'
    ? shortError(error, run.id)
    : null;
}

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
  const reason = terminalReason(readTerminalRecord(run, events));
  if (reason.length > 0) return reason;
  return failed && typeof error === 'string' && error.trim() !== ''
    ? [shortError(error, run.id)]
    : [];
}

/** Why each of `runs` failed (`runFailureReason`), by its id, from one read of their events. */
export async function readFailureReasons(
  store: Pick<IWorkflowStore, 'listEventsForRuns'>,
  runs: readonly Pick<WorkflowRun, 'id' | 'status' | 'metadata'>[]
): Promise<Map<string, string[]>> {
  if (runs.length === 0) return new Map();
  const events = await store.listEventsForRuns(
    runs.map(run => run.id),
    ['workflow_failed', 'workflow_completed']
  );
  return new Map(runs.map(run => [run.id, runFailureReason(run, events.get(run.id) ?? [])]));
}
