/**
 * What a `run_failed` attention entry says (`attentionItemWithoutRunLines` prints it): the
 * failure, and the ways to clear it that the engine accepts now. And what starts a failed or
 * cancelled run again, for any surface that names one (`runStartsAgainLines`).
 */
import type { RunFailedQueueItem } from './attention-queue';
import { CLI_WORKFLOW_SURFACE, spellRunCommand, spellWorkflowCommand } from './deps';
import { oneLine } from './one-line';
import type { OpenRestart, ReportedOpenRestart } from './schemas/start-acceptance';
import { restartFrom } from './schemas/start-checkout';
import { recordedResumeRefusal, resumesAfterFix, type WorkflowRun } from './schemas/workflow-run';
import { isOutcomeUnknownRun } from './unknown-outcome';

const command = (text: string): string => spellWorkflowCommand(CLI_WORKFLOW_SURFACE, text);

/** The resume that clears a run its error says to fix and resume (`failed.resumeAfterFix`). */
export const resumeAfterFixLine = (runId: string): string =>
  `fix what its error names, then resume it, which continues in its worktree with its completed steps: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`;

/** The way on for a run whose outcome is unknown: a restart would run its work a second time. */
export const checkThenResumeText = (runId: string): string =>
  `check what it did, then resume it with ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`;

/** The ways to start a run again, the first to lead with. */
function startAgainLines({
  runId,
  resumeAfterFix,
  restart,
  resumable,
}: {
  runId: string;
  resumeAfterFix: boolean;
  restart: RunFailedQueueItem['restart'];
  resumable: boolean;
}): [string, ...string[]] {
  const again =
    restart === 'record'
      ? `start it again from its record: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', runId)}`
      : "start it again with a new event its binding matches: it ran on a pull request's head, which a restart from its record cannot read";
  if (resumeAfterFix) return [resumeAfterFixLine(runId), again];
  return resumable
    ? [again, `resume it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`]
    : [again];
}

/** What starts failed or cancelled run `run` again, one way a line. Only a failed run resumes. */
export function runStartsAgainLines(run: WorkflowRun): string[] {
  if (isOutcomeUnknownRun(run)) return [checkThenResumeText(run.id)];
  const failed = run.status === 'failed';
  const [first, ...others] = startAgainLines({
    runId: run.id,
    resumeAfterFix: failed && resumesAfterFix(run),
    restart: restartFrom(run),
    resumable: failed && recordedResumeRefusal(run) === undefined,
  });
  return [first, ...others.map(line => `or ${line}`)];
}

/**
 * A failed run no stop shows, one that observes its item, one on no item or one that failed at
 * launch: its error, why nothing else shows it, and the ways to clear the entry the engine
 * accepts (`restart`, `resumable`). No other step on an item clears it. A run its error says
 * to fix and resume (`resumeAfterFix`) leads with that resume, the restart second. While a
 * restart of it is open (`openRestart`), it names that restart and offers neither.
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
      : 'no stop on the item shows this failure, and no other step on it clears it',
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
  const [first, ...others] = startAgainLines({
    runId,
    resumeAfterFix: resumeAfterFix === true,
    restart,
    resumable,
  });
  const rest = [
    ...others,
    `abandon it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}`,
  ].map(line => `or ${line}`);
  return [`to clear this, ${first}`, ...(resumeAfterFix ? rest : [rest.join(', ')])];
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
