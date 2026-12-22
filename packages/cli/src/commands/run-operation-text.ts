/**
 * How the run operations (`workflow run --workflow`, `workflow cancel`, `workflow abandon`,
 * `workflow pause`, `workflow resume`, `workflow restart`, `workflow end-turn`) read as CLI text: each run they acted on, and a refusal that lists the runs
 * to choose from. The command itself is the operator table's (`./operator-operations`).
 */
import { cascadeFailureWarning } from '@archon/chat-contract';
import type {
  RunAbandoned,
  RunAbandonRefusal,
  RunCancelled,
  RunCancelRefusal,
  RunPauseRefusal,
  RunPauseRequested,
  RunResumed,
  RunResumeRefusal,
  runOperationEntries,
} from '@archon/core/operations/run-operations';
import type { AttentionStart } from '@archon/core/operations/attention-operations';
import type { RunEndTurnRefusal, RunEndTurnRequested } from '@archon/core/operations/end-turn';
import type {
  RunRestarted,
  RunRestartRefusal,
} from '@archon/core/operations/run-restart-operation';
import type { RunStarted } from '@archon/core/operations/run-start-operation';
import type { TargetRun } from '@archon/core/operations/run-target';
import {
  describeAbandonOwner,
  describeReleasedWorktrees,
} from '@archon/core/operations/workflow-operations';
import { formatAge } from '@archon/paths/duration';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import type { OperationText } from './operator-operations';

/** One line per run a refusal lists, for the operator to choose from. */
export function itemRunLine(run: TargetRun): string {
  return `  ${run.id}  ${run.status.padEnd(9)}  ${run.workflow}  (${formatAge(new Date(run.startedAt))})`;
}

/** What a stop that cancelled a run's tree warns of: sub-runs left running, a parent left paused. */
function runTreeCancellationWarnings(
  cascadeFailures: number,
  blockedParentRunId: string | null
): string[] {
  const cascade = cascadeFailureWarning(cascadeFailures);
  return [
    ...(cascade ? [`Warning: ${cascade}`] : []),
    ...(blockedParentRunId
      ? [
          `Warning: parent run ${blockedParentRunId} was blocked on this sub-run and stays paused.`,
          `  Resume it so it reads this sub-run's outcome (${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', blockedParentRunId)}) or abandon it too.`,
        ]
      : []),
  ];
}

function cancelledLines(run: RunCancelled): string[] {
  const head = [`Workflow: ${run.workflowName}`];
  const warnings = run.cleanupWarnings.map(warning => `Warning: ${warning}`);
  switch (run.stop) {
    case 'pending':
      return [
        `Cancelled pending workflow run: ${run.runId}`,
        ...head,
        'It was cancelled before its workflow started; no process was stopped.',
        ...warnings,
      ];
    case 'cooperative':
      return [
        `Cancelled workflow run: ${run.runId}`,
        ...head,
        "It and its unfinished sub-runs stop at their executors' next status check.",
        ...warnings,
        ...runTreeCancellationWarnings(run.cascadeFailures ?? 0, null),
      ];
    case 'stopped':
      return [
        `Cancelled detached workflow run: ${run.runId}`,
        ...head,
        `Run owner (pid ${String(run.pid)}) stopped before run state was changed.`,
        ...warnings,
        ...runTreeCancellationWarnings(run.cascadeFailures ?? 0, run.blockedParentRunId ?? null),
      ];
  }
}

function abandonedLines(run: RunAbandoned): string[] {
  return [
    ...describeAbandonOwner(run.owner),
    ...(run.cancelled
      ? [`Abandoned workflow run: ${run.runId}`]
      : [`Retried the worktree release of cancelled workflow run: ${run.runId}`]),
    `Workflow: ${run.workflowName}`,
    ...describeReleasedWorktrees(run.releasedWorktrees),
    ...(run.restartCommand
      ? [`Start it again from its record, without its completed nodes, with: ${run.restartCommand}`]
      : []),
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
    `Once \`archon workflow status\` shows it paused, resume it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', run.runId)}`,
  ];
}

/**
 * A refusal that lists runs says which; a partial `all` (`some_refused`) prints `acted`, the
 * lines of each run it did act on, then `after`.
 */
function refusalText(
  refusal:
    | RunCancelRefusal
    | RunAbandonRefusal
    | RunPauseRefusal
    | RunResumeRefusal
    | RunRestartRefusal
    | RunEndTurnRefusal,
  acted: string[][],
  after: string[] = []
): string {
  const lines = [`Error: ${refusal.message}`];
  if (refusal.code === 'no_run' || refusal.code === 'several_runs')
    lines.push(...refusal.runs.map(itemRunLine));
  for (const run of acted) lines.push('', ...run);
  lines.push(...after);
  return lines.join('\n');
}

/** The abandon command for each refused cancel whose `next` is abandon, as the engine said. */
function cancelAbandonLines(refusal: RunCancelRefusal): string[] {
  const refused = refusal.code === 'some_refused' ? refusal.refused.map(r => r.refusal) : [refusal];
  return refused.flatMap(one =>
    'next' in one && one.next === 'abandon'
      ? [
          `Only once you have confirmed its process is gone, abandon run ${one.runId}: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', one.runId)}`,
        ]
      : []
  );
}

/** A resumed run continues in a detached owner; it says how to follow it. */
function resumedLines(run: RunResumed): string[] {
  return [
    `Resuming workflow run: ${run.runId} (was ${run.from})`,
    `Workflow: ${run.workflowName}`,
    `Follow it: archon workflow logs ${run.runId} --follow`,
  ];
}

/** Why where a recorded start stands could not be read, or undefined when it reads. */
function unreadText({ unread }: AttentionStart): string | undefined {
  return unread === undefined ? undefined : `where it stands could not be read: ${unread}.`;
}

/** A restart starts a new run, detached; it says which, and how to follow it. */
function restartedLines(run: RunRestarted): string[] {
  if (run.newRunId === null)
    return [
      `Restart of workflow run ${run.runId} recorded; ${unreadText(run.start) ?? 'its start waits for its host to prepare it.'}`,
      `Workflow: ${run.workflowName}`,
      `Inspect it: archon trigger inspect ${run.receiptId}`,
    ];
  return [
    `Restarted workflow run ${run.runId} as ${run.newRunId}`,
    `Workflow: ${run.workflowName}`,
    `Follow it: archon workflow logs ${run.newRunId} --follow`,
  ];
}

/** A start says where it stands, and how to follow the run it admitted or queued. */
function startedLines(start: RunStarted): string[] {
  const head = `Workflow: ${start.workflowName}`;
  if (start.runId === null)
    return [
      `Start recorded; ${unreadText(start.start) ?? 'it waits for its host to prepare it.'}`,
      head,
      `Inspect it: archon trigger inspect ${start.receiptId}`,
    ];
  return [
    start.status === 'queued'
      ? `Queued workflow run ${start.runId} behind the runs holding its slot`
      : `Started workflow run ${start.runId}`,
    head,
    `Follow it: archon workflow logs ${start.runId} --follow`,
  ];
}

/** An end-turn request is ended by the run's owner, not here; it says how to watch for that. */
function endTurnRequestedLines(run: RunEndTurnRequested): string[] {
  return [
    `Recorded an end-turn request for ${run.nodes.join(', ')} on run ${run.runId}. A live owner ends the observed stall if it is still active at its next status check.`,
    `Workflow: ${run.workflowName}`,
    `Check progress, or whether its owner is lost: archon workflow wait ${run.runId}`,
  ];
}

type RunEntries = typeof runOperationEntries;

/** What each run operation prints. */
export const RUN_OPERATION_TEXT: {
  [Name in keyof RunEntries]: OperationText<RunEntries[Name]>;
} = {
  runCancel: {
    text: async result => result.runs.map(run => cancelledLines(run).join('\n')).join('\n\n'),
    refusal: refusal =>
      refusalText(
        refusal,
        refusal.code === 'some_refused' ? refusal.cancelled.map(cancelledLines) : [],
        cancelAbandonLines(refusal)
      ),
  },
  runAbandon: {
    text: async result => result.runs.map(run => abandonedLines(run).join('\n')).join('\n\n'),
    refusal: refusal =>
      refusalText(
        refusal,
        refusal.code === 'some_refused' ? refusal.abandoned.map(abandonedLines) : []
      ),
  },
  runPause: {
    text: async result => result.runs.map(run => pauseRequestedLines(run).join('\n')).join('\n\n'),
    refusal: refusal =>
      refusalText(
        refusal,
        refusal.code === 'some_refused' ? refusal.requested.map(pauseRequestedLines) : []
      ),
  },
  runResume: {
    text: async result => result.runs.map(run => resumedLines(run).join('\n')).join('\n\n'),
    refusal: refusal =>
      refusalText(
        refusal,
        refusal.code === 'some_refused' ? refusal.resumed.map(resumedLines) : []
      ),
  },
  runRestart: {
    text: async result => result.runs.map(run => restartedLines(run).join('\n')).join('\n\n'),
    refusal: refusal => refusalText(refusal, []),
  },
  runStart: {
    text: async result => startedLines(result).join('\n'),
    refusal: refusal =>
      refusal.code === 'missing_inputs'
        ? `Error: ${refusal.message}\nPass each with --input ${refusal.inputs[0] ?? '<name>'}=<value>, or --input-file <name>=<path> for a file's content`
        : `Error: ${refusal.message}`,
  },
  runEndTurn: {
    text: async result =>
      result.runs.map(run => endTurnRequestedLines(run).join('\n')).join('\n\n'),
    refusal: refusal => refusalText(refusal, []),
  },
  runReleaseContainer: {
    text: async result =>
      `Removed the container of workflow run ${result.runId} (environment ${result.envId}).`,
    refusal: refusal => `Error: ${refusal.message}`,
  },
};
