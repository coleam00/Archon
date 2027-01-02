import { z } from 'zod';
import type { ResourceBlocker } from '../resource-start-store';
import { describeHolds, type Hold } from '../schemas/hold';
import { describeItemsLimit, type ItemsLimit } from '../schemas/items-limit';
import { describeRunLimit, type RunLimit } from '../schemas/run-limit';
import { statSync } from 'node:fs';
import { hostname } from 'node:os';
import { isContainerRun, type WorkflowRun, type WorkflowRunStatus } from '../schemas/workflow-run';
import { readParentRecord } from '../item-of-run';
import { startAgainOf, type RunRecord } from '../schemas/restart-from';
import { startWorkAgainWith } from '../run-failed-text';
import { spellRunCommand, CLI_WORKFLOW_SURFACE } from '../deps';
import type { IWorkflowStore } from '../store';

/**
 * A write refused because the run is missing or not in the state the write needs. Nothing was
 * written. A storage failure is never this error.
 */
export class WorkflowRunStateError extends Error {
  constructor(
    public readonly runId: string,
    message: string
  ) {
    super(message);
    this.name = 'WorkflowRunStateError';
  }
}

/** `pauseWorkflowRunForWait` refused a run that is no longer running. */
export class WorkflowRunPauseConflictError extends WorkflowRunStateError {
  constructor(runId: string) {
    super(runId, `Workflow run not found or not in running state (id: ${runId})`);
    this.name = 'WorkflowRunPauseConflictError';
  }
}

/**
 * Thrown by resumeWorkflowRun when the target run is no longer in a resumable
 * state (already running/terminal, or concurrently resumed). Callers translate
 * this into a user-facing "already being resumed" message instead of leaking
 * the raw internal error string.
 */
export class WorkflowNotResumableError extends Error {
  constructor(
    public readonly runId: string,
    /** `unknown` when the run was gone by the time its status was read again. */
    public readonly currentStatus: WorkflowRunStatus | 'unknown'
  ) {
    super(
      `Workflow run is not resumable (id: ${runId}, status: ${currentStatus}). ` +
        'It may have already been resumed, completed, or cancelled.'
    );
    this.name = 'WorkflowNotResumableError';
  }
}

/**
 * What a refused resume leaves behind: a failed run stays failed; a paused run stays
 * paused, and `waiting` means it also keeps its place as a capacity waiter.
 */
export const resumeRefusedStateSchema = z.enum(['failed', 'paused', 'waiting']);
export type ResumeRefusedState = z.infer<typeof resumeRefusedStateSchema>;

export class WorkflowResourceBusyError extends Error {
  constructor(
    public readonly runId: string,
    public readonly blocker: ResourceBlocker,
    public readonly refusal: ResumeRefusedState = 'failed'
  ) {
    const reason = `Workflow run '${runId}' cannot resume while ${blocker.kind === 'run' ? 'resource owner' : 'queued request'} '${blocker.id}' has priority.`;
    super(
      refusal === 'waiting'
        ? `${reason} It stays paused and keeps its place; a continuation host continues it once capacity frees.`
        : refusal === 'paused'
          ? `${reason} It stays paused; a continuation host continues it once its wait ends and capacity frees.`
          : reason
    );
    this.name = 'WorkflowResourceBusyError';
  }
}

/**
 * Another run of the same workflow holds the item this run is on (`holdsItem`), so this run
 * cannot be claimed or resumed now. Thrown by `claimPendingWorkflowRun` and
 * `resumeWorkflowRun`; nothing was written. A pending run that gets it waits and asks again.
 */
export class WorkflowItemHeldError extends Error {
  constructor(
    public readonly runId: string,
    public readonly holderRunId: string,
    public readonly workflow: string,
    public readonly itemKey: string
  ) {
    super(`Item '${itemKey}' is held by run ${holderRunId} of workflow '${workflow}'.`);
    this.name = 'WorkflowItemHeldError';
  }
}

/**
 * Another run holds the checkout this run would start in (`decideCheckout`). Thrown by
 * `claimPendingWorkflowRun`; nothing was written and the run is still pending.
 */
export class CheckoutHeldError extends Error {
  constructor(
    public readonly runId: string,
    public readonly holderRunId: string,
    public readonly workingPath: string
  ) {
    super(`Checkout '${workingPath}' is held by run ${holderRunId}.`);
    this.name = 'CheckoutHeldError';
  }
}

/**
 * A claim or a resume was asked to run in another directory than the run recorded. The rule
 * decides the recorded checkout, so a run works only there (`movedCheckoutRefusal`). Nothing
 * was written.
 */
export class CheckoutMovedError extends Error {
  constructor(public readonly runId: string) {
    super(`Run '${runId}' works only in the checkout it recorded, not in another directory.`);
    this.name = 'CheckoutMovedError';
  }
}

/**
 * `resumeWorkflowRun` or `recoverCancelledFanOutRun` refused a run because another run took
 * its checkout after it ended (`decideCheckout`). Nothing was written: the run keeps `status`
 * and can resume once the holder ends.
 */
export class ResumeCheckoutHeldError extends Error {
  constructor(
    public readonly runId: string,
    public readonly status: WorkflowRunStatus,
    public readonly holderRunId: string
  ) {
    super(
      `The checkout of run ${runId} is held by run ${holderRunId}. ` +
        `The run stays ${status}; resume it once that run ends.`
    );
    this.name = 'ResumeCheckoutHeldError';
  }
}

/**
 * A hold keeps the start (`keepingHolds`), so admission does not admit it. Thrown by
 * `admitPendingRun`, by `claimPendingWorkflowRun` for a top-level run nothing admitted, and by
 * `resumeWorkflowRun` for a failed top-level run; nothing was written. A hand start that gets
 * it waits and asks again. `holds` is every hold keeping it.
 */
export class StartHeldError extends Error {
  constructor(public readonly holds: readonly Hold[]) {
    super(`The start is held by ${describeHolds(holds)}.`);
    this.name = 'StartHeldError';
  }
}

/**
 * The install's run limit (`concurrency.runs`) is full and the run is not inside a tree that
 * already counts, so it is not admitted now. Thrown by `admitPendingRun`,
 * `claimPendingWorkflowRun` and `resumeWorkflowRun` (a hand start, or a failed tree's resume);
 * nothing was written. A hand start that gets it waits and asks again.
 */
export class RunLimitError extends Error {
  constructor(public readonly runLimit: RunLimit) {
    super(`The run limit is full (${describeRunLimit(runLimit)}).`);
    this.name = 'RunLimitError';
  }
}

/**
 * As many items as `resource` allows are in work there (`concurrency.items.<resource>`), and the
 * run would begin one more, so it is not admitted now. Thrown by `admitPendingRun`; nothing was
 * written. A hand start that gets it waits and asks again. A claim or a resume never meets it.
 */
export class ItemsLimitError extends Error {
  constructor(
    public readonly itemsLimit: ItemsLimit,
    public readonly resource: string
  ) {
    super(`The start waits for ${describeItemsLimit(itemsLimit, resource)}.`);
    this.name = 'ItemsLimitError';
  }
}

/**
 * A concurrency number in the install config (`concurrency.*`) is invalid, so what it
 * governs is refused, never run without the limit. Thrown before anything is written; the
 * message names the file, the key and the problem.
 */
export class ConcurrencyConfigError extends Error {
  constructor(configPath: string, detail: string, refused: string) {
    super(
      `Invalid concurrency config in '${configPath}': ${detail}. ` +
        `${refused} are refused until the config is fixed.`
    );
    this.name = 'ConcurrencyConfigError';
  }
}

/**
 * Why a still-pending run's claim was refused by its own state rather than by a wait:
 * `checkout_released`, no worktree record of the checkout it starts from is active, or one
 * is being removed; `admission_revoked`, the resource slot its start was admitted to is no
 * longer held for it.
 */
export type PendingClaimRefusal = 'checkout_released' | 'admission_revoked';

/**
 * `claimPendingWorkflowRun` refused a run that is still pending, for a `PendingClaimRefusal`;
 * nothing was written. Nothing else would start the run, so the process that tried, which is
 * the one that knows why, fails it with this message instead of leaving it pending.
 */
export class PendingClaimRefusedError extends Error {
  constructor(
    public readonly runId: string,
    public readonly reason: PendingClaimRefusal
  ) {
    super(
      reason === 'checkout_released'
        ? `Run ${runId} was not started: the worktree it starts from was released (its records are destroyed, or it is being removed) before the run could start.`
        : `Run ${runId} was not started: the resource slot it was admitted to is no longer held for it.`
    );
    this.name = 'PendingClaimRefusedError';
  }
}

/** The command that starts run `runId` again from its record (`archon workflow restart`). */
const restartRunCommand = (runId: string): string =>
  spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', runId);

/*
 * The advice names each step as the operator table's refusals do: the operation, then its CLI
 * form. This package cannot import core's operator declarations, so the names are spelled here.
 */
const abandonStep = (runId: string): string =>
  `runAbandon (on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}\`)`;
const restartStep = (runId: string): string =>
  `runRestart (on the CLI: \`${restartRunCommand(runId)}\`)`;

/** What the advice for a run that cannot resume reads of it. */
type StartAgainRun = RunRecord & Pick<WorkflowRun, 'status'>;

/** How work is started again, and the restart command the text names, if any. */
export interface StartAgainAdvice {
  text: string;
  restartCommand?: string;
}

/** What to do with `run` once its checkout is gone ({@link startAgainAdvice}). */
export const checkoutGoneAdvice = (
  run: StartAgainRun,
  parent: RunRecord | undefined,
  options?: { commands?: boolean }
): StartAgainAdvice => startAgainAdvice(run, parent, 'If the checkout is gone', options);

/**
 * How to start the work of `run`, which cannot resume, again when `condition` holds ("If ..."), by
 * the rule the restart decides by (`startAgainOf`). `parent` is the record of a sub-run's parent
 * (`readParentRecord`), undefined when it was not read: a resumed parent does not move the sub-run,
 * since it waits on a paused child again, and a failed child meets the same refusal.
 * Without `commands` its end and restart steps name no operation or command, and the parent is
 * named by its id.
 */
export function startAgainAdvice(
  run: StartAgainRun,
  parent: RunRecord | undefined,
  condition: string,
  { commands = true }: { commands?: boolean } = {}
): StartAgainAdvice {
  const { id: runId, status } = run;
  const by = stepWording(commands);
  const end = status === 'failed' ? '' : `end it${by(abandonStep(runId))}, then `;
  const again = startAgainOf(run);
  switch (again.from) {
    case 'parent': {
      const { text, ...restart } = parentStartAgain(again.parentRunId, parent, { commands });
      return {
        text:
          again.parentRunId === null
            ? `It is a workflow: sub-run, and is not restarted alone. ${condition}, ${end}${text}`
            : `It is a workflow: sub-run, and resuming its parent does not continue it. ${condition}, ${text}`,
        ...restart,
      };
    }
    case 'record':
      return {
        text: `${condition}, ${end}start ${status === 'failed' ? 'the run' : 'it'} again from its record${by(restartStep(runId))}`,
        restartCommand: restartRunCommand(runId),
      };
    case 'binding':
    case 'operator':
    case 'superseding_run':
      return {
        text: `${condition}, ${end}${startWorkAgainWith(again.from, commands ? run : undefined)}`,
      };
  }
}

const stepWording =
  (commands: boolean) =>
  (step: string): string =>
    commands ? ` with ${step}` : '';

/**
 * How the work of a sub-run is started again through its parent `parentRunId`, null once that was
 * deleted, as a clause. `restartCommand` is the parent's, set only when the record of the parent
 * lets it be restarted.
 */
export function parentStartAgain(
  parentRunId: string | null,
  parent: RunRecord | undefined,
  { commands = true }: { commands?: boolean } = {}
): StartAgainAdvice {
  if (parentRunId === null)
    return {
      text: 'start the work again from the top run if one is left, or as a new run, since its parent was deleted',
    };
  const by = stepWording(commands);
  const named = commands ? '' : ` (run ${parentRunId})`;
  const end = `end the parent${named}${by(abandonStep(parentRunId))}`;
  const top = 'if the parent is a sub-run too, do this with the top run';
  if (parent === undefined)
    return {
      text: `${end}, which names its restart when its record allows one; otherwise start its work again as it was first started (the record was not read here; ${top})`,
    };
  const again = startAgainOf(parent);
  switch (again.from) {
    case 'record':
      return {
        text: `${end}, then start it again from its record${by(restartStep(parentRunId))} (${top})`,
        restartCommand: restartRunCommand(parentRunId),
      };
    case 'binding':
    case 'operator':
    case 'superseding_run':
      return {
        text: `${end}, unless it has ended, then ${startWorkAgainWith(again.from, commands ? parent : undefined)}`,
      };
    case 'parent':
      return {
        text: `end the top run and start its work again, since the parent (run ${parentRunId}) is a sub-run too`,
      };
  }
}

/**
 * `resumeWorkflowRun` or `recoverCancelledFanOutRun` refused a run because the worktree or
 * container it runs in was released: no record of it is active (`gone`), or a worktree is being
 * removed, a claim that may still clear and leave the checkout in place. Nothing was written
 * and the run keeps `status`. Unlike `PendingClaimRefusedError`, the caller must not fail the
 * run again.
 * The store cannot see whether the checkout's directory survived, so the message says when a
 * retry can work and, for the run's status, what to do otherwise: a restart takes only
 * an ended run, so a paused or running one is abandoned first, and a sub-run belongs to its
 * parent.
 */
export class ResumeCheckoutReleasedError extends Error {
  public readonly runId: string;
  public readonly status: WorkflowRunStatus;
  /** The restart the message names, if any. */
  public readonly restartCommand: string | undefined;

  constructor(
    run: StartAgainRun,
    parent: RunRecord | undefined,
    public readonly gone: boolean
  ) {
    const { id: runId, status } = run;
    const advice = checkoutGoneAdvice(run, parent);
    const checkout = isContainerRun(run) ? 'container' : 'worktree';
    super(
      (gone
        ? `Run ${runId} cannot resume: the ${checkout} it runs in was removed. It stays ${status}. `
        : `Run ${runId} cannot resume: the ${checkout} it runs in is being removed. It stays ${status}. ` +
          'Resuming again can work if the removal fails and leaves its checkout in place. ') +
        advice.text
    );
    this.name = 'ResumeCheckoutReleasedError';
    this.runId = runId;
    this.status = status;
    this.restartCommand = advice.restartCommand;
  }
}

/** A live unknown outcome (`liveUnknownOutcomes`): its step, and whether its record was read. */
export interface LiveUnknownOutcome {
  path: string;
  /** The node's latest stored record could not be read (`readNodeRow`); a resume runs it again. */
  recordUnreadable: boolean;
}

/**
 * The words that name a run's live unknown outcomes, the one owner of that wording for every
 * message that names them: `cause` says why each outcome is unknown, `them` refers back to the
 * nodes, and `rerun` (empty when no record was unreadable) says a resume runs those nodes again.
 */
export function describeUnknownOutcomes(outcomes: readonly LiveUnknownOutcome[]): {
  cause: string;
  them: 'it' | 'they';
  rerun: string;
} {
  const named = (group: readonly LiveUnknownOutcome[]): string =>
    `node${group.length === 1 ? '' : 's'} ${group.map(({ path }) => `'${path}'`).join(', ')}`;
  const recorded = outcomes.filter(outcome => !outcome.recordUnreadable);
  const unreadable = outcomes.filter(outcome => outcome.recordUnreadable);
  const one = unreadable.length === 1;
  const causes = [
    ...(recorded.length > 0 ? [`the outcome of ${named(recorded)} is unknown`] : []),
    ...(unreadable.length > 0
      ? [
          `the outcome of ${named(unreadable)} is unknown because ${one ? 'its' : 'their'} ` +
            `stored record${one ? '' : 's'} could not be read`,
        ]
      : []),
  ];
  return {
    cause: causes.join(', and '),
    them: outcomes.length === 1 ? 'it' : 'they',
    rerun: unreadable.length > 0 ? ` Resuming runs ${named(unreadable)} again.` : '',
  };
}

/**
 * An automatic claim refused a run that holds a failure whose outcome is unknown (`outcomes`,
 * from `liveUnknownOutcomes`): nothing continues such a run by itself. Nothing was written; an
 * operator's resume by hand still claims it.
 */
export class ResumeOutcomeUnknownError extends Error {
  constructor(
    public readonly runId: string,
    public readonly status: WorkflowRunStatus,
    public readonly outcomes: readonly LiveUnknownOutcome[]
  ) {
    const { cause, them, rerun } = describeUnknownOutcomes(outcomes);
    super(
      `Run ${runId} is not continued by itself: ${cause}. It stays ${status}.${rerun} ` +
        `Check what ${them} did, then resume it by hand with ` +
        `${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}, or abandon it with ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}.`
    );
    this.name = 'ResumeOutcomeUnknownError';
  }
}

/** Why a directory that was not found may still exist, and what continues the run then. */
export const CHECKOUT_MAY_BE_ELSEWHERE =
  'The directory may be on another host or on a disk that is not mounted: a resume, or the wake pass of a due wait, continues the run where the directory exists.';

/**
 * A resume refused a run whose working path is not a directory on this host. Unlike
 * `ResumeCheckoutReleasedError`, no record says it was removed. Nothing was written and the run
 * keeps `status`. A wake pass stores the message on the run, where another host may read it, so
 * it names this one.
 */
export class ResumeCheckoutMissingError extends Error {
  public readonly runId: string;
  /** The restart the message names, as `ResumeCheckoutReleasedError.restartCommand`. */
  public readonly restartCommand: string | undefined;

  constructor(
    run: StartAgainRun,
    parent: RunRecord | undefined,
    public readonly path: string
  ) {
    const advice = checkoutGoneAdvice(run, parent);
    super(
      `Run ${run.id} cannot resume: its working directory does not exist on host ${hostname()}: ${path}. It stays ${run.status}. ` +
        `${CHECKOUT_MAY_BE_ELSEWHERE} ${advice.text}`
    );
    this.name = 'ResumeCheckoutMissingError';
    this.runId = run.id;
    this.restartCommand = advice.restartCommand;
  }
}

/**
 * Whether the recorded working path of `run` is not a directory on this host. Any stat failure but
 * absence (a permission error, a symlink loop) is the operator's to fix and is thrown as it is.
 */
export function isResumeCheckoutMissing(run: Pick<WorkflowRun, 'working_path'>): boolean {
  if (!run.working_path) return false;
  try {
    return !statSync(run.working_path).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    return true;
  }
}

/** The refusal of a resume of `run` when {@link isResumeCheckoutMissing}, or undefined. */
export async function missingResumeCheckout(
  store: Pick<IWorkflowStore, 'getWorkflowRun'>,
  run: StartAgainRun & Pick<WorkflowRun, 'working_path'>
): Promise<ResumeCheckoutMissingError | undefined> {
  if (!run.working_path || !isResumeCheckoutMissing(run)) return undefined;
  return new ResumeCheckoutMissingError(run, await readParentRecord(store, run), run.working_path);
}

/** Refuse to resume `run` when {@link missingResumeCheckout} does, before anything claims it. */
export async function assertResumeCheckoutExists(
  ...resume: Parameters<typeof missingResumeCheckout>
): Promise<void> {
  const missing = await missingResumeCheckout(...resume);
  if (missing) throw missing;
}

/**
 * A place in the priority list refused, with nothing written: the item to go before does not exist
 * (`unknown_item`), has no priority (`no_priority`), or is the item itself or `part_of` it, so it
 * always takes its place (`shares_place`).
 */
export class ItemPriorityRefusedError extends Error {
  constructor(
    readonly code: 'unknown_item' | 'no_priority' | 'shares_place',
    message: string
  ) {
    super(message);
    this.name = 'ItemPriorityRefusedError';
  }
}

/**
 * A hold or allow write refused before anything was written, with the code a caller acts on:
 * `allowed` (a hold on a scope an allow opens), `held` (an allow on a scope that is held itself)
 * `not_held` (an allow on a scope no broader hold keeps), `conditional` (an allow past a condition,
 * which no allow excepts), `unknown_item` (a condition on an awaited item that does not exist) or
 * `waits_on_itself` (a condition that would make items wait on each other).
 */
export class HoldRefusedError extends Error {
  constructor(
    readonly code:
      | 'allowed'
      | 'held'
      | 'not_held'
      | 'conditional'
      | 'unknown_item'
      | 'waits_on_itself',
    message: string
  ) {
    super(message);
    this.name = 'HoldRefusedError';
  }
}
