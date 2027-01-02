/**
 * What a `run_failed` attention entry says (`attentionItemWithoutRunLines` prints it): the
 * failure, and the ways to clear it that the engine accepts now. One failed run read on its own
 * says the same ways (`failedRunWayOnLines`).
 */
import { hostname } from 'node:os';
import { shellWord } from '@archon/paths/shell-word';
import type { RunFailedQueueItem } from './attention-queue';
import { CLI_WORKFLOW_SURFACE, spellRunCommand, spellWorkflowCommand } from './deps';
import { getItemCommand } from './item-get-command';
import { oneLine } from './one-line';
import type { ChildLimit, FailedResumeRefusal } from './schemas/workflow-run';
import { inspectStartCommand, startText } from './start-commands';
import { stopFactsLines } from './stop-facts-text';
import { projectFlag } from './schemas/registered-project';
import {
  restartValueOf,
  type RestartFrom,
  type RunRecord,
  type StartAgain,
} from './schemas/restart-from';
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
  checkout_released: { why: 'its worktree or container was removed or is being removed' },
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
    why: 'a loop in it used all its max_iterations, and a resume starts no other round, unless it does a step before the loop again (--rerun <step>), which starts the loop from round one, where that step can be done again',
    first: 'raise max_iterations in the workflow, then ',
  },
  child_limit: {
    why: 'that workflow is in an installed pack, and a resume keeps the pack as it was when the run started',
  },
  child_cancelled: {
    why: 'a sub-run was cancelled, and a resume takes it as it ended and fails again',
  },
  workflow_not_loadable: {
    why: 'this version of Archon no longer loads the workflow it started with',
    first:
      'change the workflow until it loads (`archon validate workflows` shows how, a loop in an old form included), then ',
  },
};

/** A limit a `workflow:` child used up (`failed.childLimits`): what happened, and what raises it. */
const CHILD_LIMIT_TEXT: Record<ChildLimit['limit'], { used: string; raise: string }> = {
  budget_refused: {
    used: 'its run budget refuses more work',
    raise: 'raise or change the budget',
  },
  max_iterations: {
    used: 'a loop in it used all its max_iterations',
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

/** What starts a top-level run again when its record does not (`startAgainOf`). */
export type NotFromRecord = Exclude<StartAgain['from'], 'record' | 'parent'>;

const ON_HEAD = "it ran on a pull request's head, which a restart from its record cannot read";

/** Why a restart from a run's record is refused. */
const WHY_NOT_FROM_RECORD: Record<NotFromRecord, string> = {
  binding: ON_HEAD,
  operator: ON_HEAD,
  superseding_run:
    'its recorded workflow source cannot be read, so a restart from its record is refused',
};

/**
 * What starts a run again that `startAgainOf` does not start from its record, to follow "with". The
 * record of an operator's start does not say whether a comment or a direct call made it.
 */
export const START_AGAIN_WITH: Record<NotFromRecord, string> = {
  binding: 'a new event its binding matches',
  operator:
    'a new request on that pull request, made as the first one was (a comment there, or runStart with pullRequest)',
  superseding_run: 'a new run of its workflow that supersedes it',
};

/** Starts a run of `workflow` that supersedes run `runId`; `inProject` is a `projectFlag`. */
export const supersedeCommand = (runId: string, workflow: string, inProject: string): string =>
  command(`run --workflow ${shellWord(workflow)} ${inProject} --supersedes ${runId}`);

const supersedeRunCommand = (run: RunRecord): string =>
  supersedeCommand(
    run.id,
    run.workflow_name,
    projectFlag({ project: { codebaseId: run.codebase_id } })
  );

/**
 * What `supersedeCommand` leaves to the reader: a superseding start takes over the inputs, and the
 * files sent with the message only with the input that message filled (`takenOver` in core). So a
 * message given again would lose them. A chat or MCP caller reads it in a refusal, so it names
 * operations and labels their CLI forms.
 */
const supersedeLeavesMessage = (runId: string): string =>
  `the new run takes over the inputs of run ${runId}; if its message filled one (an input with \`from: message\`), give no message, and the new run has that input and the files sent with it; if not, its message is not taken over: if it came with files, send it with them again in the chat, else read it with runGet (on the CLI: \`${command(`get ${runId} --json`)}\`) and give it again as message (on the CLI: --message <text>)`;

/** `START_AGAIN_WITH.superseding_run` for `run`, with the operation and its CLI form. */
export const supersedingStart = (run: RunRecord): string =>
  `${START_AGAIN_WITH.superseding_run}, by runStart with supersedes (on the CLI: \`${supersedeRunCommand(run)}\`); ${supersedeLeavesMessage(run.id)}`;

/**
 * What starts the work of a run that cannot resume again, as a clause. With `run`, a superseding
 * start names its operation and command.
 */
export const startWorkAgainWith = (from: NotFromRecord, run?: RunRecord): string =>
  from === 'superseding_run'
    ? `start its work again (${WHY_NOT_FROM_RECORD[from]}) with ${run === undefined ? START_AGAIN_WITH[from] : supersedingStart(run)}`
    : `start its work again with ${START_AGAIN_WITH[from]}`;

/**
 * Where a failed or cancelled top-level run is started again: `restartValueOf`, or the command of
 * the run that supersedes it when its source record does not read.
 */
export type RestartWay = RestartFrom | { supersede: string };

export const restartWayOf = (run: RunRecord): RestartWay =>
  restartValueOf(run) ?? { supersede: supersedeRunCommand(run) };

/** Starts a run again; `closes` follows a start that closes the run's entry, when it has one. */
function startAgainText(runId: string, restart: RestartWay, run = 'it', closes = ''): string {
  if (restart === 'record')
    return `start ${run} again from its record, ${RESTART_REPEATS}${closes}: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', runId)}`;
  if (typeof restart === 'object')
    return `supersede ${run} with a new run of its workflow (${WHY_NOT_FROM_RECORD.superseding_run}), ${RESTART_REPEATS}${closes}; ${supersedeLeavesMessage(runId)}: ${restart.supersede}`;
  return `start ${run} again with ${START_AGAIN_WITH[restart]}, ${RESTART_REPEATS}: ${WHY_NOT_FROM_RECORD[restart]}`;
}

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
  return `${fix}, then resume ${run}; a resume keeps its own workflow files and any installed pack as they were at its start, so a fix in those needs a new start; its completed steps are kept and not repeated, except an always_run step, one whose input changed, one you name with --rerun <step> because what it recorded is out of date, or the steps of a loop round that did not finish: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`;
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
  `abandon ${run}, which closes ${closes} and removes its worktree or container if it has one: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}`;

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
  restart: RestartWay,
  others: readonly string[],
  {
    run = 'it',
    separate = false,
  }: {
    /** What the advice calls the run: an entry that stands for several names the newest. */
    run?: string;
    /**
     * The run is on no item, so a new run that neither restarts nor supersedes it is other work
     * and does not close this entry.
     */
    separate?: boolean;
  } = {}
): string[] {
  const unlinked =
    separate && (restart === 'binding' || restart === 'operator') ? restart : undefined;
  const again =
    unlinked === undefined
      ? startAgainText(runId, restart, run, ', and closes this once it completes')
      : undefined;
  const ways = [
    ...resumeWays(runId, resume, run),
    ...(again === undefined ? [] : [`${raiseFirst(resume)}${again}`]),
    ...others,
  ];
  return [
    ...limitsAndRefusal(resume),
    ...waysToClear(ways),
    ...(unlinked === undefined
      ? []
      : [
          `${WHY_NOT_FROM_RECORD[unlinked]}; ${raiseFirst(resume)}${START_AGAIN_WITH[unlinked]} does its work again and leaves this listed`,
        ]),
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
  /** `restart` and `separate` as `failedRunAdvice` takes them. */
  | { way: 'start_again'; restart: RestartWay; separate: boolean };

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

/** What does the work of failed run `runId` again, or waits to, and the command that shows it. */
export function describeRepair(
  runId: string,
  repair: RunRepair
): { says: string; inspect: string } {
  switch (repair.by) {
    case 'run':
      return {
        says: `run ${repair.runId} is already doing its work again`,
        inspect: command(`get ${repair.runId}`),
      };
    case 'start': {
      const { standing, inspect } = describeOpenStart(repair.start);
      return { says: `a superseding start will do its work again, and is ${standing}`, inspect };
    }
    case 'restart': {
      const { standing, inspect } = describeOpenStart(repair.restart);
      const restart = repair.of === runId ? 'its restart' : 'a later restart';
      return { says: `${restart} does its work again, and is ${standing}`, inspect };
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
    case 'repaired': {
      const { says, inspect } = describeRepair(runId, on.repair);
      return page ? why : [...why, `${says}: ${inspect}`];
    }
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

/** What starts cancelled top-level run `run` again: no resume takes one. */
export const restartCancelledText = (run: RunRecord): string =>
  startAgainText(run.id, restartWayOf(run));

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
    ...stopFactsLines(item.facts, item),
    whereListed(item),
    ...failedRunAdvice(
      runId,
      failed,
      restart ?? { supersede: supersedeCommand(runId, workflow, projectFlag(item)) },
      [
        several
          ? abandonFailedText(runId, run, `all ${String(timer.count)} failures`)
          : abandonFailedText(runId),
      ],
      { run, separate: item.item === undefined }
    ),
    `show the run: ${command(`get ${runId}`)}`,
    ...(item.item === undefined ? [] : [`read the item: ${getItemCommand({ run: runId })}`]),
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
