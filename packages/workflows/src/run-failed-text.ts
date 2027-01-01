/**
 * What a `run_failed` attention entry says (`attentionItemWithoutRunLines` prints it): the
 * failure, and the ways to clear it that the engine accepts now. One failed run read on its own
 * says the same ways (`failedRunWayOnLines`).
 */
import { hostname } from 'node:os';
import type { RunFailedQueueItem } from './attention-queue';
import { CLI_WORKFLOW_SURFACE, spellRunCommand, spellWorkflowCommand } from './deps';
import { oneLine } from './one-line';
import type { ChildLimit, FailedResumeRefusal } from './schemas/workflow-run';
import { inspectStartCommand, startText } from './start-commands';
import type { RestartFrom } from './schemas/restart-from';
import type { OpenRestart, RunRepair } from './schemas/start-acceptance';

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
  other_home: {
    why: 'only the Archon home that has its workflow files can resume it',
  },
  source_home_unknown: {
    why: 'its workflow files are not on this machine and it does not record which one has them; resume it on the machine that started it',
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

/** Whether a failed run can be resumed, and its children's used-up limits (`readFailedResume`). */
export type FailedResume = Pick<
  RunFailedQueueItem['failed'],
  'resumeRefusal' | 'resumeHost' | 'childLimits'
>;

/** What a run's text calls the other Archon home it belongs to, last run on `host`. */
export function otherHomeName(host: string | undefined): string {
  if (host === undefined) return 'the Archon home on another machine';
  return host === hostname()
    ? `another Archon home on this machine (${host})`
    : `the Archon home on host ${host}`;
}

/** The limits the run's children used up, then why it cannot be resumed when it cannot. */
const limitsAndRefusal = ({ resumeRefusal, childLimits = [] }: FailedResume): string[] => [
  ...childLimits.map(
    ({ limit, workflow }) =>
      `the limit is in ${workflow}, which it started: ${CHILD_LIMIT_TEXT[limit].used}`
  ),
  ...(resumeRefusal === null
    ? []
    : [`it cannot be resumed: ${RESUME_REFUSAL_TEXT[resumeRefusal].why}`]),
];

/** Each used-up limit that a new run meets again until it is raised, to lead what starts one. */
const raiseFirst = ({ resumeRefusal, childLimits = [] }: FailedResume): string =>
  [
    resumeRefusal === null ? '' : (RESUME_REFUSAL_TEXT[resumeRefusal].first ?? ''),
    childLimits.length === 0
      ? ''
      : `${raiseEach(childLimits, checkout => (checkout === undefined ? '' : ' in the project'))}, then `,
  ].join('');

/** Resumes the run, once what failed it is fixed or the limits its children used up are raised. */
function resumeText(runId: string, { childLimits = [] }: FailedResume, run: string): string {
  const fix =
    childLimits.length > 0
      ? raiseEach(childLimits, checkout =>
          checkout === undefined ? '' : ` in this run's checkout (${checkout})`
        )
      : 'fix what its error names';
  return `${fix}, then resume ${run}; a resume keeps its own workflow files and any installed pack as they were at its start, so a fix in those needs a new start; its completed steps are kept and not repeated, except an always_run step, one whose input changed, or the steps of a loop_group round that did not finish: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`;
}

/** The resume of a failed run, here or in the home that can make it; none when nothing can. */
function resumeWays(runId: string, resume: FailedResume, run: string): string[] {
  switch (resume.resumeRefusal) {
    case null:
      return [resumeText(runId, resume, run)];
    case 'other_home':
      return [`in ${otherHomeName(resume.resumeHost)}, ${resumeText(runId, resume, run)}`];
    default:
      return [];
  }
}

/** Gives the run up, the last way of every failure; an entry for several runs names the newest. */
export const abandonFailedText = (runId: string, run = 'the run', closes = 'this'): string =>
  `abandon ${run}, which closes ${closes} and removes its worktree if it has one: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}`;

const waysToClear = (ways: readonly string[]): string[] =>
  ways.map((way, index) => `${index === 0 ? 'to clear this, ' : 'or '}${way}`);

/**
 * How a failed run goes on and what closes its entry, the same on an item's stop and on a run's
 * own entry. The resume leads, since it repeats the least; a run it refuses (`resumeRefusal`) says
 * why first, and keeps the resume only when another Archon home can make it. A limit a child used
 * up (`childLimits`) is raised before either. The restart follows, and then the entry's `others`.
 */
export function failedRunAdvice(
  runId: string,
  resume: FailedResume,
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
  const again =
    restart === 'record'
      ? `start ${run} again from its record, ${RESTART_REPEATS}, and closes this once it completes: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', runId)}`
      : separate
        ? undefined
        : startAgainOnHead(restart, run);
  const ways = [
    ...resumeWays(runId, resume, run),
    ...(again === undefined ? [] : [`${raiseFirst(resume)}${again}`]),
    ...others,
  ];
  return [
    ...limitsAndRefusal(resume),
    ...waysToClear(ways),
    ...(separate && restart !== 'record'
      ? [
          `${ON_HEAD}; ${raiseFirst(resume)}${START_AGAIN_WITH[restart]} does its work again and leaves this listed`,
        ]
      : []),
  ];
}

/**
 * The way on for a run whose outcome is unknown, and why it cannot be resumed when it cannot. It
 * names no restart, which would run its work a second time.
 */
export function unknownOutcomeAdvice(runId: string, resume: FailedResume): string[] {
  const abandon = `abandon it with ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}`;
  const refusal = resume.resumeRefusal === null ? [] : limitsAndRefusal(resume);
  if (resume.resumeRefusal !== null && resume.resumeRefusal !== 'other_home')
    return [...refusal, `check what it did, then ${abandon}`];
  const where = resume.resumeRefusal === null ? '' : ` in ${otherHomeName(resume.resumeHost)}`;
  return [
    ...refusal,
    `check what it did, then resume it${where} with ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}, or ${abandon}`,
  ];
}

/** How the work of a failed run goes on; `readFailedRunWayOn` decides it. */
export type FailedRunWay =
  | { way: 'unknown_outcome' }
  /** A `workflow:` sub-run; `parentRunId` is null once its parent was deleted. */
  | { way: 'sub_run'; parentRunId: string | null }
  /** Something does its work again, or waits to. */
  | { way: 'repaired'; repair: RunRepair }
  /** Nothing is left to do: its work was done later, a person closed it, or its item is done. */
  | { way: 'closed' }
  /** Run `runId` did its work again and failed too, so what is left is that run's. */
  | { way: 'carried_on'; runId: string }
  /** `separate` as `failedRunAdvice` takes it. */
  | { way: 'start_again'; restart: RestartFrom; separate: boolean };

/** Whether a failed run can be resumed, and how its work goes on. */
export interface FailedRunWayOn {
  resume: FailedResume;
  /** What does the run's work again, or waits to, whatever the way on is; null when nothing does. */
  repair: RunRepair | null;
  on: FailedRunWay;
}

/** What a failed run says once nothing is left to do for it. */
export const FAILURE_CLOSED_TEXT =
  'nothing is left to do for this failure: later work took its place, someone closed it, or its item is done';

/** What does the work of failed run `runId` again, or waits to. */
function repairLine(runId: string, repair: RunRepair): string {
  switch (repair.by) {
    case 'run':
      return `run ${repair.runId} is already doing its work again: ${command(`get ${repair.runId}`)}`;
    case 'start': {
      const { standing, inspect } = describeOpenStart(repair.start);
      return `a superseding start will do its work again, and is ${standing}: ${inspect}`;
    }
    case 'restart': {
      const { standing, inspect } = describeOpenStart(repair.restart);
      return `${repair.of === runId ? 'its restart' : 'a later restart'} does its work again, and is ${standing}: ${inspect}`;
    }
  }
}

/**
 * A sub-run goes on from its parent, whose own read says whether the work is done, under way or to
 * be resumed. A resume of the sub-run could repeat what the parent's restart did, and abandoning
 * it makes the parent's resume fail, so only one whose parent was deleted names them.
 */
function subRunLines(runId: string, resume: FailedResume, parentRunId: string | null): string[] {
  const ways = resumeWays(runId, resume, 'it');
  const resumable = ways.length > 0;
  if (resumable && parentRunId === null) return waysToClear([...ways, abandonFailedText(runId)]);
  // Where a limit is raised for a resume, the parent's read says: it may be in its checkout.
  const first = resumable ? '' : raiseFirst(resume);
  const parent = parentRunId === null ? '' : `: ${command(`get ${parentRunId}`)}`;
  return [
    `${first}go on from the run that started it, since a sub-run is not restarted alone${parent}`,
  ];
}

/**
 * What a failed run says of itself: why it cannot be resumed when it cannot, and the way on. The
 * console's `page` shows the abandon and whatever repairs the run beside these lines, so they
 * leave both out there.
 */
export function failedRunWayOnLines(
  runId: string,
  { resume, on }: FailedRunWayOn,
  { page = false }: { page?: boolean } = {}
): string[] {
  const why = limitsAndRefusal(resume);
  switch (on.way) {
    case 'unknown_outcome':
      return unknownOutcomeAdvice(runId, resume);
    case 'sub_run':
      return [...why, ...subRunLines(runId, resume, on.parentRunId)];
    case 'repaired':
      return page ? why : [...why, repairLine(runId, on.repair)];
    case 'closed':
      return [...why, FAILURE_CLOSED_TEXT];
    case 'carried_on':
      return [
        ...why,
        ...waysToClear([
          `go on from run ${on.runId}, which did its work again and failed too: ${command(`get ${on.runId}`)}`,
          ...resumeWays(runId, resume, 'this run'),
        ]),
      ];
    case 'start_again':
      return failedRunAdvice(runId, resume, on.restart, page ? [] : [abandonFailedText(runId)], {
        separate: on.separate,
      });
  }
}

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
  return [
    several
      ? `${workflow} failed ${String(timer.count)} times since ${timer.firstFailedAt}, last${said}`
      : `${workflow} failed${said}`,
    whereListed(item),
    ...failedRunAdvice(
      runId,
      failed,
      restart,
      [
        several
          ? abandonFailedText(runId, run, `all ${String(timer.count)} failures`)
          : abandonFailedText(runId),
      ],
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

/**
 * Where an open restart or a waiting superseding start stands, to follow "is", and the command
 * that inspects it there.
 */
export function describeOpenStart(start: OpenRestart): {
  standing: string;
  inspect: string;
} {
  const { status, runId, startId, receiptId } = start;
  if (runId === null)
    return {
      standing: `recorded as ${startText({ startId, receiptId })} and waits for its host to prepare it`,
      inspect: inspectStartCommand(start),
    };
  return {
    standing: `${status === 'admitted' ? 'running' : 'queued'} as ${runId}`,
    inspect: command(`get ${runId}`),
  };
}
