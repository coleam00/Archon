/**
 * What a `run_failed` attention entry says (`attentionItemWithoutRunLines` prints it): the
 * failure, and the ways to clear it that the engine accepts now.
 */
import type { RunFailedQueueItem } from './attention-queue';
import { CLI_WORKFLOW_SURFACE, spellRunCommand, spellWorkflowCommand } from './deps';
import { oneLine } from './one-line';
import type { FailedResumeRefusal } from './schemas/workflow-run';
import type { OpenRestart, ReportedOpenRestart } from './schemas/start-acceptance';

const command = (text: string): string => spellWorkflowCommand(CLI_WORKFLOW_SURFACE, text);

/** What every restart does, said wherever one is offered: it repeats what already acted outside. */
export const RESTART_REPEATS = 'which runs every step again, the completed ones too';

/** Why a failed run cannot be resumed, in words (`failed.resumeRefusal`). */
const RESUME_REFUSAL_TEXT: Record<FailedResumeRefusal, string> = {
  files_retired: 'run-file retention removed its files',
  source_unavailable: 'its workflow source is gone or could not be used',
  no_checkout: 'it failed before its checkout was prepared',
  checkout_released: 'its worktree was removed or is being removed',
  checkout_missing:
    'its working directory does not exist on this host; if another host has it, resume it there',
};

/**
 * How a failed run goes on, the same on an item's stop and on a run's own entry. The resume
 * leads, since it repeats the least; a run it refuses (`resumeRefusal`) says why
 * instead. The restart follows, from its record, or for a run on a pull request's head from
 * its binding (`restartFrom`).
 */
export function resumeOrRestartLines(
  runId: string,
  resumeRefusal: FailedResumeRefusal | null,
  restart: RunFailedQueueItem['restart']
): string[] {
  const again =
    restart === 'record'
      ? `start it again from its record, ${RESTART_REPEATS}: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', runId)}`
      : `start it again with a new event its binding matches, ${RESTART_REPEATS}: it ran on a pull request's head, which a restart from its record cannot read`;
  return resumeRefusal === null
    ? [
        `to clear this, fix what its error names, then resume it; its completed steps are kept and not repeated, except an always_run step, one whose input changed, or the steps of a loop_group round that did not finish: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`,
        `or ${again}`,
      ]
    : [`it cannot be resumed: ${RESUME_REFUSAL_TEXT[resumeRefusal]}`, `to clear this, ${again}`];
}

/**
 * A failed run no stop shows, one that observes its item, one on no item or one that failed at
 * launch: its error, why nothing else shows it, and the ways to clear the entry
 * (`resumeOrRestartLines`, or an abandon). No other step on an item clears it. While a
 * restart of it is open (`openRestart`), it names that restart and offers neither.
 */
export function runFailedLines(item: RunFailedQueueItem): string[] {
  const {
    failedIn: { runId, workflow },
    failed: { error, resumeRefusal },
  } = item;
  return [
    `${workflow} failed${error === null ? '' : `: ${oneLine(error)}`}`,
    item.item === undefined
      ? 'it ran on no item, so nothing else shows this failure'
      : 'no stop on the item shows this failure, and no other step on it clears it',
    ...(item.openRestart === undefined
      ? [
          ...resumeOrRestartLines(runId, resumeRefusal, item.restart),
          `or abandon it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}`,
        ]
      : openRestartLines(item.openRestart, runId)),
    `show the run: ${command(`get ${runId}`)}`,
    ...(item.item === undefined ? [] : [`read the item: ${command(`runs --item-of ${runId}`)}`]),
  ];
}

/** Where an open restart stands, to follow "is", and the command that inspects it there. */
export function describeOpenRestart({ status, runId, receiptId }: OpenRestart): {
  standing: string;
  inspect: string;
} {
  if (runId === null)
    return {
      standing: `recorded as receipt ${receiptId} and waits for its host to prepare it`,
      inspect: `archon trigger inspect ${receiptId}`,
    };
  return {
    standing: `${status === 'admitted' ? 'running' : 'queued'} as ${runId}`,
    inspect: command(`get ${runId}`),
  };
}

/**
 * The restart failed run `failedRunId` already has: how to inspect it and how to drop it.
 * Abandoning the failed run only clears the entry, so its line says the restart still runs.
 */
function openRestartLines(restart: ReportedOpenRestart, failedRunId: string): string[] {
  const { standing, inspect } = describeOpenRestart(restart);
  const clears = restart.status === 'queued' ? ', which clears this once it starts' : '';
  return [
    `a restart of it is ${standing}${clears}: ${inspect}`,
    ...(restart.withdrawCommand === undefined
      ? []
      : [`to drop that restart: ${restart.withdrawCommand}`]),
    `or abandon the failed run, which clears this and leaves that restart to run: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', failedRunId)}`,
  ];
}
