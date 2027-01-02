import { withdrawHoldCommand, type Hold } from '@archon/workflows/schemas/hold';
import { RerunRefusedError } from '@archon/workflows/rerun';
import type { WorkflowRequirement } from '@archon/workflows/schemas/workflow';
import { ResumeRequirementUnmetError } from '@archon/workflows/utils/workflow-requirements';
import { RunFilesRetiredError } from '@archon/workflows/schemas/workflow-run';
import { CapturedWorkflowLoadError } from '@archon/workflows/workflow-source';
import {
  StartHeldError,
  ResumeCheckoutHeldError,
  ResumeCheckoutMissingError,
  ResumeCheckoutReleasedError,
  ResumeOutcomeUnknownError,
  RunLimitError,
  WorkflowItemHeldError,
  WorkflowNotResumableError,
  WorkflowResourceBusyError,
  type LiveUnknownOutcome,
  type ResumeRefusedState,
} from '@archon/workflows/store';
import { RunLiveOwnerAlreadyOwnedError } from '../../services/run-live-owner';
import {
  ResumeCheckoutUnlinkedError,
  ResumeCheckoutUnverifiedError,
} from '../../workflows/run-worktree';
import { ResumeAiNotReadyError } from '../../workflows/resume-ai';

/**
 * Why a resume did not continue the run, as the engine decides it. An operator reads it through
 * the `runResume` operation, whose one exhaustive projection (`resumeStateRefusal`) gives it
 * its refusal code and whether it is final; the engine's own paths (wake, chat, dispatch) read
 * it here. `message` is the reason as an operator reads it.
 *
 * `not_resumable`: the run's status or record cannot continue. `restartCommand` is set when
 *   the refusal is final and the message ends with the command that starts the run again.
 * `awaiting_answer`: the run is paused at an attention wait that needs an answer.
 * `live_owner`: a process on this host holds the run's live-owner endpoint: it executes the
 *   run, or it paused or stopped the run and has not let go of it yet, or it is another resume
 *   of the run starting. Nothing tells those apart, so this resume did not continue the run.
 *   The holder closes the endpoint when its execution of the run settles, which for a server
 *   is not when its process exits.
 * `owner_unreachable`: nobody here can tell whether the owner is gone: it is recorded on
 *   another host or user, or its endpoint did not answer in time.
 * `already_continuing`: this resume lost the store's claim to a run that is now `running`.
 * `resource_busy`: the run's resource is full; `state` says what the run stays as.
 * `item_held`: another run of the same workflow holds the run's item.
 * `checkout_held`: another run took the run's checkout after it failed.
 * `run_limit_full`: the install's run limit is full.
 * `held`: holds keep the run (`holds`), and a failed run starts its work again only after they
 *   are withdrawn or an allow excepts them. A paused run, and a child, are never held.
 * `run_files_retired`: retention retired the run's source snapshot, artifacts and log.
 * `checkout_released`: the run's worktree or container was removed (`gone`), or its worktree is
 *   being removed, which may still clear; once it is gone the run's work can only be started again.
 *   `restartCommand` is the restart its message names: for a sub-run, its parent's; none when
 *   the record of that run refuses a restart (`startAgainOf`).
 * `checkout_missing`: the run's working path does not exist on this host, though no record
 *   says it was removed. `restartCommand` as for `checkout_released`.
 * `checkout_unlinked`: git does not link the run's worktree to the project's repository, because
 *   the project's folder moved, the link broke, or the project names another clone. It clears
 *   once an operator repairs that.
 * `checkout_unverified`: whether it is linked could not be checked, as when git timed out. A
 *   later resume asks again.
 * `ai_not_ready`: the AI configuration the run recorded cannot be restored, or a login it needs is
 *   missing. It clears once an operator repairs that.
 * `workflow_not_loadable`: the workflow the run started with is intact, and this version no longer
 *   loads it, as after an upgrade that removed a form it uses. The run can only be abandoned and
 *   its work started again from a changed workflow.
 * `outcome_unknown`: an automatic claim found a failure whose outcome is unknown (`nodes`);
 *   only a resume by hand continues the run, so `runResume` never returns it.
 * `source_unavailable`: the run's stored workflow source (its store entry or its link to it) is
 *   gone. The one refusal after which the run is not unchanged: the resume failed a paused or
 *   running run with stop reason `source_unavailable`, or dropped a failed run's scheduled
 *   resume (`failOnGoneSource`). `restartCommand` as for `not_resumable`.
 * `other_home`: another Archon home on this database stored the run's workflow files, so only that
 *   home continues it. `host` is where the run last ran, when it says.
 * `source_home_unknown`: the run's workflow files are not in this home, and the run is from before
 *   homes were recorded, so nobody here can tell gone files from another home's.
 * `requirement_unmet`: the run's workflow requires a connection (`requirement`) that `userId`,
 *   the user the run runs as, does not have. It clears once that user connects.
 * `rerun_refused`: the resume named a finished step (`step`) whose work a fresh pass would not
 *   repeat (`planRerun`). A resume that does not name it can still continue the run.
 */
export type ResumeRefusal =
  | {
      kind: 'not_resumable';
      message: string;
      restartCommand?: string;
      /** Set when the run had already ended, or moved on, before the claim: which run, in what status. */
      lostClaim?: { runId: string; status: string };
    }
  | { kind: 'awaiting_answer'; message: string }
  | { kind: 'live_owner'; message: string }
  | { kind: 'owner_unreachable'; message: string }
  | { kind: 'already_continuing'; message: string }
  | {
      kind: 'resource_busy';
      message: string;
      blocker: WorkflowResourceBusyError['blocker'];
      state: ResumeRefusedState;
    }
  | { kind: 'item_held'; message: string; holderRunId: string }
  | { kind: 'checkout_held'; message: string; holderRunId: string }
  | { kind: 'run_limit_full'; message: string }
  | { kind: 'held'; message: string; holds: readonly Hold[] }
  | { kind: 'run_files_retired'; message: string }
  | { kind: 'checkout_released'; gone: boolean; message: string; restartCommand?: string }
  | { kind: 'checkout_missing'; path: string; message: string; restartCommand?: string }
  | { kind: 'checkout_unlinked'; message: string }
  | { kind: 'checkout_unverified'; message: string }
  | { kind: 'ai_not_ready'; message: string }
  | { kind: 'workflow_not_loadable'; message: string }
  | { kind: 'outcome_unknown'; outcomes: readonly LiveUnknownOutcome[]; message: string }
  | { kind: 'source_unavailable'; message: string; restartCommand?: string }
  | { kind: 'other_home'; message: string; host?: string }
  | { kind: 'source_home_unknown'; message: string }
  | {
      kind: 'requirement_unmet';
      message: string;
      requirement: WorkflowRequirement;
      userId: string;
    }
  | { kind: 'rerun_refused'; step: string; message: string };

/** The refusals `resumeWorkflow` decides from the run's record before anything is claimed. */
export type PrecheckRefusal = Extract<
  ResumeRefusal,
  {
    kind:
      | 'not_resumable'
      | 'awaiting_answer'
      | 'live_owner'
      | 'owner_unreachable'
      | 'source_unavailable'
      | 'other_home'
      | 'source_home_unknown';
  }
>;

/** `resumeWorkflow` refused; the run is unchanged, except as `source_unavailable` says. */
export class ResumeRefusedError extends Error {
  constructor(readonly refusal: PrecheckRefusal) {
    super(refusal.message);
    this.name = 'ResumeRefusedError';
  }
}

/** The errors whose refusal is their message and nothing more. */
const MESSAGE_ONLY_REFUSALS = [
  [RunLimitError, 'run_limit_full'],
  [RunFilesRetiredError, 'run_files_retired'],
  [ResumeCheckoutUnlinkedError, 'checkout_unlinked'],
  [ResumeCheckoutUnverifiedError, 'checkout_unverified'],
  [ResumeAiNotReadyError, 'ai_not_ready'],
  [CapturedWorkflowLoadError, 'workflow_not_loadable'],
] as const;

/**
 * The refusal a resume attempt threw, or undefined when the error is not a refusal. A caller
 * rethrows an undefined result: an unexpected failure stays an error on every surface.
 */
export function resumeRefusalOf(
  error: ResumeCheckoutReleasedError | ResumeCheckoutMissingError | CapturedWorkflowLoadError
): ResumeRefusal;
export function resumeRefusalOf(error: unknown): ResumeRefusal | undefined;
export function resumeRefusalOf(error: unknown): ResumeRefusal | undefined {
  if (error instanceof ResumeRefusedError) return error.refusal;
  if (error instanceof WorkflowNotResumableError) return lostClaimRefusal(error);
  // The endpoint is held, but its holder may be an owner that paused the run and has not let
  // go of it yet: only a claim lost to a `running` row proves another process is executing it.
  if (error instanceof RunLiveOwnerAlreadyOwnedError)
    return {
      kind: 'live_owner',
      message: `Run ${error.runId} was not continued: another process on this host still holds it. It may be executing, pausing or ending the run, or starting it itself. Resume it again once that process no longer holds the run, unless the run has completed or been cancelled by then; the process need not exit.`,
    };
  if (error instanceof WorkflowResourceBusyError)
    return {
      kind: 'resource_busy',
      message: error.message,
      blocker: error.blocker,
      state: error.refusal,
    };
  if (error instanceof WorkflowItemHeldError)
    return { kind: 'item_held', message: error.message, holderRunId: error.holderRunId };
  if (error instanceof ResumeCheckoutHeldError)
    return { kind: 'checkout_held', message: error.message, holderRunId: error.holderRunId };
  if (error instanceof StartHeldError)
    return {
      kind: 'held',
      message: `${error.message} The run stays failed; resume it once no hold keeps it: holdWithdraw or holdAllow (on the CLI: ${error.holds.map(hold => `\`${withdrawHoldCommand(hold)}\``).join(', ')} or \`archon hold allow --project <p>\`).`,
      holds: error.holds,
    };
  if (error instanceof ResumeCheckoutReleasedError)
    return {
      kind: 'checkout_released',
      gone: error.gone,
      message: error.message,
      restartCommand: error.restartCommand,
    };
  if (error instanceof ResumeCheckoutMissingError)
    return {
      kind: 'checkout_missing',
      path: error.path,
      message: error.message,
      restartCommand: error.restartCommand,
    };
  if (error instanceof ResumeRequirementUnmetError)
    return {
      kind: 'requirement_unmet',
      message: error.message,
      requirement: error.requirement,
      userId: error.userId,
    };
  if (error instanceof ResumeOutcomeUnknownError)
    return { kind: 'outcome_unknown', outcomes: error.outcomes, message: error.message };
  if (error instanceof RerunRefusedError)
    return { kind: 'rerun_refused', step: error.step, message: error.message };
  const plain = MESSAGE_ONLY_REFUSALS.find(([type]) => error instanceof type);
  return plain && error instanceof Error ? { kind: plain[1], message: error.message } : undefined;
}

/** The store's compare-and-swap lost: a `running` row means another process claimed it. */
function lostClaimRefusal(error: WorkflowNotResumableError): ResumeRefusal {
  return error.currentStatus === 'running'
    ? alreadyContinuing(error.runId)
    : {
        kind: 'not_resumable',
        message: error.message,
        lostClaim: { runId: error.runId, status: error.currentStatus },
      };
}

/** The refusal for a run whose claim another process won: the row is `running`. */
export function alreadyContinuing(runId: string): ResumeRefusal {
  return {
    kind: 'already_continuing',
    message: `Run ${runId} is already continuing in another process.`,
  };
}
