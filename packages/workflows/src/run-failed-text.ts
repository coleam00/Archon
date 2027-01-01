/**
 * What a `run_failed` attention entry says (`attentionItemWithoutRunLines` prints it): the
 * failure, and the ways to clear it that the engine accepts now. A fire that answers for a dead
 * run says the same ways (`failedRunAdvice`).
 */
import type { RunFailedQueueItem } from './attention-queue';
import { CLI_WORKFLOW_SURFACE, spellRunCommand, spellWorkflowCommand } from './deps';
import { oneLine } from './one-line';
import type { ChildLimit, FailedResumeRefusal } from './schemas/workflow-run';
import { inspectStartCommand, startText } from './start-commands';
import type { RestartFrom } from './schemas/restart-from';
import type { OpenRestart } from './schemas/start-acceptance';

const command = (text: string): string => spellWorkflowCommand(CLI_WORKFLOW_SURFACE, text);

/** What every restart does, said wherever one is offered: it repeats what already acted outside. */
export const RESTART_REPEATS = 'which runs every step again, the completed ones too';

/**
 * Why a failed run cannot be resumed, in words (`failed.resumeRefusal`), and what a restart needs
 * `first`: it reads the workflow as it is now, so it gets past a limit only once that is raised.
 */
const RESUME_REFUSAL_TEXT: Record<FailedResumeRefusal, { why: string; first?: string }> = {
  files_retired: { why: 'run-file retention removed its files' },
  source_unavailable: { why: 'its workflow source is gone or could not be used' },
  no_checkout: { why: 'it failed before its checkout was prepared' },
  checkout_released: { why: 'its worktree was removed or is being removed' },
  checkout_missing: {
    why: 'its working directory does not exist on this host; if another host has it, resume it there',
  },
  budget_refused: {
    why: 'its run budget refuses more work, and a resume keeps that budget and what the run used',
    first: 'raise or change the budget in the workflow, then ',
  },
  max_iterations: {
    why: 'a loop_group in it used all its max_iterations, and a resume starts no other round',
    first: 'raise max_iterations in the workflow, then ',
  },
  child_limit: {
    why: 'that workflow is in an installed pack, and a resume keeps the pack as it was when the run started',
  },
  child_cancelled: {
    why: 'a sub-run was cancelled, and a resume takes it as it ended and fails again',
  },
};

/** A limit a `workflow:` child used up (`failed.childLimits`): what happened, and what raises it. */
const CHILD_LIMIT_TEXT: Record<ChildLimit['limit'], { used: string; raise: string }> = {
  budget_refused: {
    used: 'its run budget refuses more work',
    raise: 'raise or change the budget',
  },
  max_iterations: {
    used: 'a loop_group in it used all its max_iterations',
    raise: 'raise max_iterations',
  },
};

/** What raises each limit, `where` the run that comes next reads the child's workflow. */
const raiseEach = (
  limits: readonly ChildLimit[],
  where: (checkout: string | undefined) => string
): string =>
  limits
    .map(
      ({ limit, workflow, checkout }) =>
        `${CHILD_LIMIT_TEXT[limit].raise} in ${workflow}${where(checkout)}`
    )
    .join(' and ');

const ON_HEAD = "it ran on a pull request's head, which a restart from its record cannot read";

/**
 * What starts a run again that `restartFrom` does not start from its record, to follow "with". The
 * record of an operator's start does not say whether a comment or a direct call made it.
 */
export const START_AGAIN_WITH: Record<Exclude<RestartFrom, 'record'>, string> = {
  binding: 'a new event its binding matches',
  operator:
    'a new request on that pull request, made as the first one was (a comment there, or runStart with pullRequest)',
};

const startAgainOnHead = (restart: Exclude<RestartFrom, 'record'>, run = 'it'): string =>
  `start ${run} again with ${START_AGAIN_WITH[restart]}, ${RESTART_REPEATS}: ${ON_HEAD}`;

/**
 * How a failed run goes on and what closes its entry, the same on an item's stop and on a run's
 * own entry. The resume leads, since it repeats the least; a run it refuses (`resumeRefusal`) says
 * why instead. A limit a child used up (`childLimits`) is raised before either. The restart
 * follows, and then the entry's `others`.
 */
export function failedRunAdvice(
  runId: string,
  {
    resumeRefusal,
    childLimits = [],
  }: Pick<RunFailedQueueItem['failed'], 'resumeRefusal' | 'childLimits'>,
  /** Where it is started again (`restartFrom`). */
  restart: RestartFrom,
  others: readonly string[],
  {
    run = 'it',
    separate = false,
  }: {
    /** What the advice calls the run: an entry that stands for several names the newest. */
    run?: string;
    /**
     * The run is on no item, so a new run that is not a restart from its record is other work and
     * does not close this entry.
     */
    separate?: boolean;
  } = {}
): string[] {
  const refusal = resumeRefusal === null ? undefined : RESUME_REFUSAL_TEXT[resumeRefusal];
  const limited = childLimits.length > 0;
  const raiseForRestart = [
    refusal?.first ?? '',
    limited
      ? `${raiseEach(childLimits, checkout => (checkout === undefined ? '' : ' in the project'))}, then `
      : '',
  ].join('');
  const fix = limited
    ? raiseEach(childLimits, checkout =>
        checkout === undefined ? '' : ` in this run's checkout (${checkout})`
      )
    : 'fix what its error names';
  const again =
    restart === 'record'
      ? `start ${run} again from its record, ${RESTART_REPEATS}, and closes this once it completes: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', runId)}`
      : separate
        ? undefined
        : startAgainOnHead(restart, run);
  const ways = [
    ...(refusal === undefined
      ? [
          `${fix}, then resume ${run}; a resume keeps its own workflow files and any installed pack as they were at its start, so a fix in those needs a new start; its completed steps are kept and not repeated, except an always_run step, one whose input changed, or the steps of a loop_group round that did not finish: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`,
        ]
      : []),
    ...(again === undefined ? [] : [`${raiseForRestart}${again}`]),
    ...others,
  ];
  return [
    ...childLimits.map(
      ({ limit, workflow }) =>
        `the limit is in ${workflow}, which it started: ${CHILD_LIMIT_TEXT[limit].used}`
    ),
    ...(refusal === undefined ? [] : [`it cannot be resumed: ${refusal.why}`]),
    ...ways.map((way, index) => `${index === 0 ? 'to clear this, ' : 'or '}${way}`),
    ...(separate && restart !== 'record'
      ? [`${ON_HEAD}; ${START_AGAIN_WITH[restart]} does its work again and leaves this listed`]
      : []),
  ];
}

/** The way on for a run whose outcome is unknown: a restart would run its work a second time. */
export const checkThenResumeText = (runId: string): string =>
  `check what it did, then resume it with ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`;

/** What starts a cancelled run again: no resume takes one. */
export const restartCancelledText = (runId: string, restart: RestartFrom): string =>
  restart === 'record'
    ? `start it again from its record, ${RESTART_REPEATS}: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', runId)}`
    : startAgainOnHead(restart);

/**
 * A failed run no stop shows, one that observes its item, one on no item or one that failed at
 * launch: its error, why nothing else shows it, and the ways to clear the entry
 * (`failedRunAdvice`). On an item, a later step that completes clears it too. A timer's failures
 * (`timer`) are one entry: how often it failed and since when, with the newest run's error and
 * commands.
 */
export function runFailedLines(item: RunFailedQueueItem): string[] {
  const {
    failedIn: { runId, workflow },
    failed,
    restart,
    timer,
  } = item;
  const said = failed.error === null ? '' : `: ${oneLine(failed.error)}`;
  const several = timer !== undefined && timer.count > 1;
  const run = several ? 'the newest run' : 'it';
  const closesAll = several ? `, which closes all ${String(timer.count)} failures` : '';
  return [
    several
      ? `${workflow} failed ${String(timer.count)} times since ${timer.firstFailedAt}, last${said}`
      : `${workflow} failed${said}`,
    whereListed(item),
    ...failedRunAdvice(
      runId,
      failed,
      restart,
      [`abandon ${run}${closesAll}: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}`],
      { run, separate: item.item === undefined }
    ),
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

/** Where an open restart stands, to follow "is", and the command that inspects it there. */
export function describeOpenRestart(restart: OpenRestart): {
  standing: string;
  inspect: string;
} {
  const { status, runId, startId, receiptId } = restart;
  if (runId === null)
    return {
      standing: `recorded as ${startText({ startId, receiptId })} and waits for its host to prepare it`,
      inspect: inspectStartCommand(restart),
    };
  return {
    standing: `${status === 'admitted' ? 'running' : 'queued'} as ${runId}`,
    inspect: command(`get ${runId}`),
  };
}
