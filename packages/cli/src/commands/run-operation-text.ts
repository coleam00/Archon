/**
 * How the run operations (`workflow cancel`, `workflow pause`) read as CLI text: each run they acted on, and a
 * refusal that lists the runs to choose from. The command itself is the operator table's
 * (`./operator-operations`).
 */
import type {
  RunCancelled,
  RunCancelRefusal,
  RunPauseRefusal,
  RunPauseRequested,
  runOperationEntries,
} from '@archon/core/operations/run-operations';
import type { TargetRun } from '@archon/core/operations/run-target';
import { formatAge } from '@archon/paths/duration';
import type { OperationText } from './operator-operations';
import { runTreeCancellationWarnings } from './workflow-run-stop';

/** One line per run a refusal lists, for the operator to choose from. */
export function itemRunLine(run: TargetRun): string {
  return `  ${run.id}  ${run.status.padEnd(9)}  ${run.workflow}  (${formatAge(new Date(run.startedAt))})`;
}

const STOP_TEXT: Record<RunCancelled['stop'], (run: RunCancelled) => string[]> = {
  pending: run => [
    `Cancelled pending workflow run: ${run.runId}`,
    `Workflow: ${run.workflowName}`,
    'It was cancelled before its workflow started; no process was stopped.',
  ],
  cooperative: run => [
    `Cancelled workflow run: ${run.runId}`,
    `Workflow: ${run.workflowName}`,
    'Its executor stops at its next status check.',
  ],
  stopped: run => [
    `Cancelled detached workflow run: ${run.runId}`,
    `Workflow: ${run.workflowName}`,
    `Run owner (pid ${String(run.pid)}) stopped before run state was changed.`,
  ],
};

function cancelledLines(run: RunCancelled): string[] {
  return [
    ...STOP_TEXT[run.stop](run),
    ...run.cleanupWarnings.map(warning => `Warning: ${warning}`),
    ...runTreeCancellationWarnings(run.cascadeFailures ?? 0, run.blockedParentRunId ?? null),
  ];
}

function pauseRequestedLines(run: RunPauseRequested): string[] {
  return [
    run.alreadyRequested
      ? `A pause of run ${run.runId} (${run.workflowName}) was already requested at ${run.requestedAt}.`
      : `Pause requested for run ${run.runId} (${run.workflowName}).`,
    'It pauses before its next node starts, once the nodes running now finish; ' +
      'if no node is left, it completes instead. A paused run keeps its checkout, results, resource slot and item.',
    `Once \`archon workflow status\` shows it paused, resume it: archon workflow resume ${run.runId}`,
  ];
}

/**
 * A refusal that lists runs says which: the item's runs to choose from, or with
 * `some_refused` the runs the operation did act on (`done`, one block of lines each).
 */
function refusalText(refusal: RunCancelRefusal | RunPauseRefusal, done: string[][]): string {
  const lines = [`Error: ${refusal.message}`];
  if (refusal.code === 'no_run' || refusal.code === 'several_runs')
    lines.push(...refusal.runs.map(itemRunLine));
  for (const run of done) lines.push('', ...run);
  return lines.join('\n');
}

type RunEntries = typeof runOperationEntries;

/** What each run operation prints. */
export const RUN_OPERATION_TEXT: {
  [Name in keyof RunEntries]: OperationText<RunEntries[Name]>;
} = {
  run_cancel: {
    text: async result => result.runs.map(run => cancelledLines(run).join('\n')).join('\n\n'),
    refusal: refusal =>
      refusalText(
        refusal,
        refusal.code === 'some_refused' ? refusal.cancelled.map(cancelledLines) : []
      ),
  },
  run_pause: {
    text: async result => result.runs.map(run => pauseRequestedLines(run).join('\n')).join('\n\n'),
    refusal: refusal =>
      refusalText(
        refusal,
        refusal.code === 'some_refused' ? refusal.requested.map(pauseRequestedLines) : []
      ),
  },
};
