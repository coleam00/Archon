/**
 * Why a stuck run is stuck and which moves are open on it: the answer an `unreadable` and an
 * `owner_lost` attention item carry (`wayOutFields`), which every surface shows. The moves of a
 * lost owner are `ownerLostMoves`; those of an unreadable run are decided here, with its text.
 */
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from './deps';
import { givenUpCause } from './given-up-attention';
import {
  OWNER_LOST_ABANDON_WHEN,
  ownerLostMoves,
  ownerLostReason,
  type OwnerLostRun,
} from './owner-lost-text';
import { readContinuationGiveUp } from './schemas/continuation-give-up';
import {
  isRemovedPauseReason,
  takesOnlyAbandon,
  type RunAttention,
  type RunAttentionUnreadableReason,
} from './schemas/run-attention';
import { isContainerRun } from './schemas/run-metadata';
import type { RunRecord } from './schemas/restart-from';
import type { RunMove } from './schemas/run-move';
import type { WorkflowRun } from './schemas/workflow-run';
import { CHECKOUT_MAY_BE_ELSEWHERE, checkoutGoneAdvice } from './store/errors';
import { executeStartCommand } from './start-commands';
import { connectForResumeText } from './utils/workflow-requirements';

interface WayOut {
  cause: string;
  moves: RunMove[];
}

type UnreadableMove = 'resume' | 'abandon';

/**
 * The moves open on an unreadable run, in the order to offer them. `checkoutGone` says a give-up
 * was over a removed worktree: the store refuses every resume of such a run.
 */
function unreadableMoves(
  reason: RunAttentionUnreadableReason,
  checkoutGone = false
): readonly UnreadableMove[] {
  // A resume would run it from a workflow that no longer loads.
  if (takesOnlyAbandon(reason)) return ['abandon'];
  switch (reason) {
    // The run is running and nothing proves its process gone, so a resume is refused.
    case 'malformed_tool_call_attention':
      return ['abandon'];
    // A resume is refused for as long as the directory is missing. Once it is back, a wake pass
    // continues the run.
    case 'checkout_missing':
      return ['abandon'];
    // A resume from here is refused; the cause says to make it on the machine with the files.
    case 'source_home_unknown':
      return ['abandon'];
    case 'continuation_given_up':
      return checkoutGone ? ['abandon'] : ['resume', 'abandon'];
    case 'paused_without_wait':
    case 'source_release_not_continued':
    case 'requirement_unmet':
    case 'checkout_unlinked':
    case 'ai_not_ready':
    case 'child_run_missing':
    case 'child_chain_too_deep':
      return ['resume', 'abandon'];
  }
}

/** The moves open on `run`, which is unreadable for `reason`. */
export function unreadableRunMoves(
  run: WorkflowRun,
  reason: RunAttentionUnreadableReason
): RunMove[] {
  const checkoutGone = readContinuationGiveUp(run.metadata)?.reason === 'checkout_gone';
  return unreadableMoves(reason, checkoutGone).map(action => runMove(run, action));
}

/**
 * The answer for `run`, which `attention` reports unreadable. `parent` as `startAgainAdvice`
 * takes it.
 */
export function unreadableAnswer(
  run: WorkflowRun,
  attention: Extract<RunAttention, { kind: 'unreadable' }>,
  parent: RunRecord | undefined
): WayOut {
  return {
    cause: unreadableCause(run, attention, parent),
    moves: unreadableRunMoves(run, attention.reason),
  };
}

/** The answer for `run`, whose owner is gone, from what `lost` says of it. */
export function ownerLostAnswer(
  run: Pick<WorkflowRun, 'id' | 'metadata'>,
  lost: Omit<OwnerLostRun, 'id'>
): WayOut {
  const reason = ownerLostReason(lost);
  return {
    cause:
      lost.stopRequested === undefined
        ? reason
        : `${reason}; it can be ended ${OWNER_LOST_ABANDON_WHEN}`,
    moves: ownerLostMoves(lost).map(move =>
      move.move === 'execute'
        ? {
            action: 'execute',
            via: 'terminal',
            command: executeStartCommand(move.requestId, move.hostId),
          }
        : runMove(run, move.move)
    ),
  };
}

function unreadableCause(
  run: WorkflowRun,
  { reason, detail }: Extract<RunAttention, { kind: 'unreadable' }>,
  parent: RunRecord | undefined
): string {
  if (isRemovedPauseReason(reason)) return removedPauseText(detail);
  switch (reason) {
    // The details of these name commands.
    case 'continuation_given_up':
      return givenUpCause(run, parent) ?? detail;
    case 'requirement_unmet':
      return connectForResumeText(run.user_id);
    case 'source_home_unknown':
      return 'its workflow files were not found on the host that last tried to continue it, and it does not record which machine has them. Resume it on the machine that started it, or abandon it if the files are gone';
    case 'checkout_missing':
      return `its working directory (${run.working_path ?? 'not recorded'}) was not found on the host that last tried to continue it. ${CHECKOUT_MAY_BE_ELSEWHERE} ${checkoutGoneAdvice(run, parent, { commands: false }).text}`;
    default:
      return detail;
  }
}

/** What a pause this build removed says, from its attention's detail. */
const removedPauseText = (detail: string): string => `${detail}; this version cannot continue it`;

/** The server resumes no container run (`resumeRunContinuation`): only its machine's CLI does. */
function runMove(run: Pick<WorkflowRun, 'id' | 'metadata'>, action: UnreadableMove): RunMove {
  return {
    action,
    via: action === 'resume' && isContainerRun(run) ? 'terminal' : 'server',
    command: spellRunCommand(CLI_WORKFLOW_SURFACE, action, run.id),
  };
}

interface UnreadableFacts {
  reason: RunAttentionUnreadableReason;
  detail: string;
}

/** What an unreadable run's text says first. */
export const unreadableLead = ({ reason, detail }: UnreadableFacts): string =>
  isRemovedPauseReason(reason)
    ? `Needs the operator: ${removedPauseText(detail)}.`
    : `Needs a look: ${detail}`;

const MOVE_LABEL: Record<RunMove['action'], string> = {
  resume: 'Resume',
  abandon: 'Abandon',
  execute: 'Start',
};

/** One move as text, with the command that makes it. */
export const moveLine = ({ action, command }: Pick<RunMove, 'action' | 'command'>): string =>
  `${MOVE_LABEL[action]}: \`${command}\``;
