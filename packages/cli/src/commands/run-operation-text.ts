/**
 * How the run operations (`workflow cancel`, `workflow resume`) read as CLI text: each run they
 * acted on, and a refusal that lists the runs to choose from. The command itself is the operator table's
 * (`./operator-operations`).
 */
import type {
  RunCancelled,
  RunCancelRefusal,
  RunResumed,
  RunResumeRefusal,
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

/** A refusal that lists runs says which. */
function refusalText(refusal: RunCancelRefusal): string {
  const lines = [`Error: ${refusal.message}`];
  if (refusal.code === 'no_run' || refusal.code === 'several_runs')
    lines.push(...refusal.runs.map(itemRunLine));
  if (refusal.code === 'some_refused')
    for (const run of refusal.cancelled) lines.push('', ...cancelledLines(run));
  return lines.join('\n');
}

/** A resumed run continues in a detached owner; it says how to follow it. */
function resumedLines(run: RunResumed): string[] {
  return [
    `Resuming workflow run: ${run.runId} (was ${run.from})`,
    `Workflow: ${run.workflowName}`,
    `Follow it: archon workflow logs ${run.runId} --follow`,
  ];
}

function resumeRefusalText(refusal: RunResumeRefusal): string {
  const lines = [`Error: ${refusal.message}`];
  if (refusal.code === 'no_run' || refusal.code === 'several_runs')
    lines.push(...refusal.runs.map(itemRunLine));
  if (refusal.code === 'some_refused')
    for (const run of refusal.resumed) lines.push('', ...resumedLines(run));
  return lines.join('\n');
}

type RunEntries = typeof runOperationEntries;

/** What each run operation prints. */
export const RUN_OPERATION_TEXT: {
  [Name in keyof RunEntries]: OperationText<RunEntries[Name]>;
} = {
  run_cancel: {
    text: async result => result.runs.map(run => cancelledLines(run).join('\n')).join('\n\n'),
    refusal: refusalText,
  },
  run_resume: {
    text: async result => result.runs.map(run => resumedLines(run).join('\n')).join('\n\n'),
    refusal: resumeRefusalText,
  },
};
