/**
 * What a `run_failed` attention entry says (`attentionItemWithoutRunLines` prints it): the
 * failure, and the ways to clear it that the engine accepts now.
 */
import type { RunFailedQueueItem } from './attention-queue';
import { CLI_WORKFLOW_SURFACE, spellRunCommand, spellWorkflowCommand } from './deps';
import { oneLine } from './one-line';
import type { OpenRestart } from './schemas/start-acceptance';

const command = (text: string): string => spellWorkflowCommand(CLI_WORKFLOW_SURFACE, text);

/** The resume that clears a run its error says to fix and resume (`failed.resumeAfterFix`). */
export const resumeAfterFixLine = (runId: string): string =>
  `fix what its error names, then resume it, which continues in its worktree with its completed steps: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`;

/**
 * A failed run no stop shows, one that observes its item, one on no item or one that failed at
 * launch: its error, why nothing else shows it, and the ways to clear the entry the engine
 * accepts (`restart`, `resumable`). On an item, a later step that completes clears it too. A
 * timer's failures (`timer`) are one entry: how often it failed and since when, with the newest
 * run's error and commands. A run its error says to fix and resume (`resumeAfterFix`) leads with
 * that resume, the restart second.
 */
export function runFailedLines(item: RunFailedQueueItem): string[] {
  const {
    failedIn: { runId, workflow },
    failed: { error },
    timer,
  } = item;
  const said = error === null ? '' : `: ${oneLine(error)}`;
  return [
    timer === undefined || timer.count === 1
      ? `${workflow} failed${said}`
      : `${workflow} failed ${String(timer.count)} times since ${timer.firstFailedAt}, last${said}`,
    whereListed(item),
    ...clearFailureLines(item),
    `show the run: ${command(`get ${runId}`)}`,
    ...(item.item === undefined ? [] : [`read the item: ${command(`runs --item-of ${runId}`)}`]),
  ];
}

/** Why nothing else shows the failure, and what clears it without a command. */
function whereListed({ item, timer }: RunFailedQueueItem): string {
  if (item !== undefined)
    return 'no stop on the item shows this failure; a later step on it that completes clears it';
  return timer === undefined
    ? 'it ran on no item, so nothing else shows this failure and no other run of its workflow clears it'
    : `timer ${timer.bindingId} started it on no item, so nothing else shows this failure; the timer's next run that completes clears it`;
}

/** The ways to clear a failed run's entry that the engine accepts. */
function clearFailureLines({
  failedIn: { runId },
  failed: { resumeAfterFix },
  restart,
  resumable,
  item,
  timer,
}: RunFailedQueueItem): string[] {
  const all = timer !== undefined && timer.count > 1;
  const abandon = `abandon it${all ? `, which closes all ${String(timer.count)} failures` : ''}: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}`;
  const onHead = "it ran on a pull request's head, which a restart from its record cannot read";
  // On no item, the run a new event starts is separate work, which does not clear this one.
  const separate = restart === 'binding' && item === undefined;
  const again = separate
    ? []
    : restart === 'record'
      ? [
          `start it again from its record: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', runId)}`,
        ]
      : [`start it again with a new event its binding matches: ${onHead}`];
  const resume = `resume it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`;
  const ways = resumeAfterFix
    ? [resumeAfterFixLine(runId), ...again, abandon]
    : [...again, resumable ? `${resume}, or ${abandon}` : abandon];
  return [
    ...ways.map((way, index) => `${index === 0 ? 'to clear this, ' : 'or '}${way}`),
    ...(separate
      ? [`${onHead}; a new event its binding matches does its work again and leaves this listed`]
      : []),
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
