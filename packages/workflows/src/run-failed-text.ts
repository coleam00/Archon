/**
 * What a `run_failed` attention entry says (`attentionItemWithoutRunLines` prints it): the
 * failure, and the ways to clear it that the engine accepts now.
 */
import type { RunFailedQueueItem } from './attention-queue';
import { CLI_WORKFLOW_SURFACE, spellRunCommand, spellWorkflowCommand } from './deps';
import { oneLine } from './one-line';
import type { OpenRestart, ReportedOpenRestart } from './schemas/start-acceptance';

const command = (text: string): string => spellWorkflowCommand(CLI_WORKFLOW_SURFACE, text);

/** The resume that clears a run its error says to fix and resume (`failed.resumeAfterFix`). */
export const resumeAfterFixLine = (runId: string): string =>
  `fix what its error names, then resume it, which continues in its worktree with its completed steps: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`;

/**
 * A failed run no stop shows, one that observes its item, one on no item or one that failed at
 * launch: its error, why nothing else shows it, and the ways to clear the entry the engine
 * accepts (`restart`, `resumable`). On an item, a later step that completes clears it too. A run
 * its error says to fix and resume (`resumeAfterFix`) leads with that resume, the restart second.
 * While a restart of one on no item is open (`openRestart`), it names that restart and offers
 * neither; one on an item is not listed then.
 */
export function runFailedLines(item: RunFailedQueueItem): string[] {
  const {
    failedIn: { runId, workflow },
    failed: { error },
  } = item;
  return [
    `${workflow} failed${error === null ? '' : `: ${oneLine(error)}`}`,
    item.item === undefined
      ? 'it ran on no item, so nothing else shows this failure'
      : 'no stop on the item shows this failure; a later step on it that completes clears it',
    ...(item.openRestart === undefined
      ? clearFailureLines(item)
      : openRestartLines(item.openRestart, runId)),
    `show the run: ${command(`get ${runId}`)}`,
    ...(item.item === undefined ? [] : [`read the item: ${command(`runs --item-of ${runId}`)}`]),
  ];
}

/** The ways to clear a failed run's entry that the engine accepts, while no restart is open. */
function clearFailureLines({
  failedIn: { runId },
  failed: { resumeAfterFix },
  restart,
  resumable,
}: RunFailedQueueItem): string[] {
  const abandon = `abandon it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}`;
  const again =
    restart === 'record'
      ? `start it again from its record: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', runId)}`
      : "start it again with a new event its binding matches: it ran on a pull request's head, which a restart from its record cannot read";
  return resumeAfterFix
    ? [`to clear this, ${resumeAfterFixLine(runId)}`, `or ${again}`, `or ${abandon}`]
    : [
        `to clear this, ${again}`,
        resumable
          ? `or resume it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}, or ${abandon}`
          : `or ${abandon}`,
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
