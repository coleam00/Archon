/**
 * How the run operations (`workflow run --workflow`, `workflow cancel`, `workflow abandon`,
 * `workflow pause`, `workflow resume`, `workflow restart`, `workflow end-turn`, `workflow steer`) read as CLI text: each run they acted on, and a refusal that lists the runs
 * to choose from. The command itself is the operator table's (`./operator-operations`).
 */
import type { runEndProcessesOperationEntries } from '@archon/core/operations/run-end-processes-operation';
import { cascadeFailureWarning } from '@archon/chat-contract';
import type {
  RunAbandoned,
  RunAbandonRefusal,
  RunCancelled,
  RunCancelRefusal,
  RunPauseRefusal,
  RunPauseRequested,
  RunResumeRefusal,
  runOperationEntries,
} from '@archon/core/operations/run-operations';
import type { RunResumed } from '@archon/core/operations/run-resume-contract';
import type { RunEndTurnRefusal, RunEndTurnRequested } from '@archon/core/operations/end-turn';
import type { RunSteered, RunSteerRefusal } from '@archon/core/operations/run-steer-operation';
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
import { resumedOverElsewhereLines } from '@archon/workflows/owner-elsewhere-text';
import { unfinishedSubRuns } from '@archon/workflows/owner-observation';
import { describeOpenStart } from '@archon/workflows/run-failed-text';
import type { ReportedOpenRestart } from '@archon/workflows/schemas/start-acceptance';
import { inspectStartCommand, startText, withdrawCommand } from '@archon/workflows/start-commands';
import type { OperationText, OperationTextStore } from './operator-operations';
import { readWaitingStart } from '@archon/core/workflows/waiting-start-read';
import { waitingStartLines } from './queued-start-text';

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
    case 'stopping':
      return [
        `Stopping workflow run: ${run.runId}`,
        ...head,
        "It and its unfinished sub-runs stop at their executors' next status check; each executor " +
          'then ends what its nodes left running and records its run cancelled, a parent after its ' +
          'sub-runs. Until then the run keeps its status and its checkout. A run whose commands cannot be ' +
          `confirmed stopped is held (archon hold list). Follow it with: archon workflow get ${run.runId}`,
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

/** The restart an abandon left alone: where it stands, and how to drop it while it waits. */
function leftRestartLines(restart: ReportedOpenRestart): string[] {
  const { standing, inspect } = describeOpenStart(restart);
  return [
    `Its restart is ${standing}. Abandoning this run does not stop it.`,
    `Inspect it: ${inspect}`,
    ...(restart.withdrawCommand ? [`Withdraw it: ${restart.withdrawCommand}`] : []),
  ];
}

function abandonedLines(run: RunAbandoned): string[] {
  return [
    ...describeAbandonOwner(run.owner),
    ...(run.cancelled
      ? [`Abandoned workflow run: ${run.runId}`]
      : [`Retried the worktree release of cancelled workflow run: ${run.runId}`]),
    `Workflow: ${run.workflowName}`,
    ...describeReleasedWorktrees(run.releasedWorktrees),
    ...(run.openRestart ? leftRestartLines(run.openRestart) : []),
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
    'What is running now finishes: each node, loop round and list item. Then the run pauses, and no ' +
      'further node, round or item starts; if none is left, it completes instead. It cannot pause inside a ' +
      'round or an item that has started: a loop or list nested in one, and a sub-run, runs to its end first. ' +
      'A paused run keeps its checkout, results, resource slot and item.',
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
    | RunEndTurnRefusal
    | RunSteerRefusal,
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

/**
 * The sub-runs on another host the resumed run waits for. The detached owner says it only in
 * its log file. Read from the children: the resume has cleared the run's wait.
 */
async function resumedOverLines(run: RunResumed, store: OperationTextStore): Promise<string[]> {
  const parent = await store.getWorkflowRun(run.runId);
  return parent === null ? [] : resumedOverElsewhereLines(await unfinishedSubRuns(store, parent));
}

/**
 * The end of a queued start's text: what it waits for, read again in case a drain took it since,
 * and the command that answers for it now. No run exists yet, so it has no transcript to print.
 */
async function queuedLines(id: string, store: OperationTextStore): Promise<string[]> {
  const request = await store.getResourceStartRequest(id);
  return [
    ...(request?.status === 'queued'
      ? waitingStartLines(
          await readWaitingStart(store, {
            kind: 'queued',
            request,
            codebaseId: request.launch.run.codebase_id,
          })
        )
      : []),
    `Inspect it: archon workflow get ${id}`,
  ];
}

/**
 * A restart starts a new run, detached; it says which, and how to follow it once admitted. One
 * whose run was already being restarted started nothing: it names that restart instead.
 */
async function restartedLines(run: RunRestarted, store: OperationTextStore): Promise<string[]> {
  const { alreadyRequested } = run;
  const already = `Nothing was started: workflow run ${run.runId} is already being restarted`;
  if (run.newRunId === null)
    return [
      alreadyRequested
        ? `${already}, as ${startText(run)}, which waits for its host to prepare it.`
        : `Restart of workflow run ${run.runId} recorded; its start waits for its host to prepare it.`,
      `Workflow: ${run.workflowName}`,
      `Inspect it: ${inspectStartCommand(run)}`,
      ...(alreadyRequested ? [`Withdraw it: ${withdrawCommand(run)}`] : []),
    ];
  if (run.status === 'queued')
    return [
      alreadyRequested
        ? `${already} as ${run.newRunId}, which is queued.`
        : `Restart of workflow run ${run.runId} recorded as ${run.newRunId}`,
      ...(await queuedLines(run.newRunId, store)),
    ];
  return [
    alreadyRequested
      ? `${already} as ${run.newRunId}, which has not ended.`
      : `Restarted workflow run ${run.runId} as ${run.newRunId}`,
    `Workflow: ${run.workflowName}`,
    ...(alreadyRequested ? [`Inspect it: archon workflow get ${run.newRunId}`] : []),
    `Follow it: archon workflow logs ${run.newRunId} --follow`,
  ];
}

/** A start says where it stands, and how to follow the run it admitted or inspect a queued one. */
async function startedLines(start: RunStarted, store: OperationTextStore): Promise<string[]> {
  const head = `Workflow: ${start.workflowName}`;
  if (start.runId === null)
    return [
      'Start recorded; it waits for its host to prepare it.',
      head,
      `Inspect it: ${inspectStartCommand(start)}`,
    ];
  if (start.status === 'queued')
    return [`Start recorded as ${start.runId}`, ...(await queuedLines(start.runId, store))];
  return [
    `Started workflow run ${start.runId}`,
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

/** A recorded message is handed over by the run's owner, not here; it says where the outcome shows. */
function steeredText({ runId, workflowName, node, messageId }: RunSteered): string {
  return [
    `Recorded message ${messageId} for ${node} on run ${runId}. The run's owner hands it to the agent at its next check, within about ten seconds.`,
    `Workflow: ${workflowName}`,
    `See whether it was handed over: archon workflow logs ${runId} --follow --format text`,
  ].join('\n');
}

type RunEntries = typeof runOperationEntries & typeof runEndProcessesOperationEntries;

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
    text: async (result, store) => {
      const runs = await Promise.all(
        result.runs.map(async run => [
          ...resumedLines(run),
          ...(await resumedOverLines(run, store)),
        ])
      );
      return runs.map(lines => lines.join('\n')).join('\n\n');
    },
    refusal: refusal =>
      refusalText(
        refusal,
        refusal.code === 'some_refused' ? refusal.resumed.map(resumedLines) : []
      ),
  },
  runRestart: {
    text: async (result, store) => {
      const runs = await Promise.all(result.runs.map(run => restartedLines(run, store)));
      return runs.map(lines => lines.join('\n')).join('\n\n');
    },
    refusal: refusal => refusalText(refusal, []),
  },
  runStart: {
    text: async (result, store) => (await startedLines(result, store)).join('\n'),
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
  runSteer: {
    text: async result => steeredText(result),
    refusal: refusal => refusalText(refusal, []),
  },
  runEndProcesses: {
    text: async ({ runId, processes }) =>
      [
        `Processes left by workflow run ${runId}:`,
        ...processes.map(
          ({ pid, outcome, detail }) =>
            `  ${String(pid)}  ${outcome.replace('_', ' ')}${detail === undefined ? '' : `: ${detail}`}`
        ),
      ].join('\n'),
    refusal: refusal => `Error: ${refusal.message}`,
  },
  runReleaseContainer: {
    text: async result =>
      `Removed the container of workflow run ${result.runId} (environment ${result.envId}).`,
    refusal: refusal => `Error: ${refusal.message}`,
  },
};
