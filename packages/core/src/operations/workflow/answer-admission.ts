import { childBlockLines } from '@archon/workflows/attention-text';
import { recordSurfaceSchema, type RecordSurface } from '@archon/workflows/schemas/record-surface';
import {
  pausedAttentionWait,
  removedPauseRefusal,
  runAttention,
  workflowWaitStepName,
} from '@archon/workflows/schemas/workflow-run';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { runStopRequest, type RunStopRequest } from '@archon/workflows/schemas/run-stop-request';
import {
  CLI_WORKFLOW_SURFACE,
  spellRunCommand,
  spellWorkflowCommand,
} from '@archon/workflows/deps';
import { claimText, type AttentionClaim } from '@archon/workflows/schemas/attention-claim';
import { getLog, type OperationContext } from './context';

/** The pause an answer is meant for: the wait's step and its occurrence. */
export interface ExpectedPause {
  nodeId: string;
  pauseId: string;
}

/**
 * Where an answer came from, recorded with it for audit. `via` names the surface the
 * answer arrived through: `cli`, `api`, `chat_tool` (the chat agent's operation tools), `mcp`
 * (the server's MCP tools), or a chat platform's id. Nothing
 * routes, restricts or branches on it, and it never names who answered. `expectedPause`
 * refuses an answer meant for an earlier pause of the same run.
 */
export interface AnswerOrigin {
  via: RecordSurface;
  expectedPause?: ExpectedPause;
}

/**
 * A parent blocked on sub-runs has no decision of its own: each sub-run is its own
 * attention item, answered by its ref, and the parent continues by itself once they
 * finish. Typed so a surface can report it as a refusal; its text is `childBlockLines`,
 * the one wording of a blocked parent.
 */
export class ChildRunRedirectError extends Error {
  constructor(
    readonly parentRunId: string,
    readonly childRunIds: readonly string[],
    readonly nodeId: string
  ) {
    super(
      [
        `Run ${parentRunId} has no decision of its own.`,
        ...childBlockLines({ nodeId, childRunIds }),
      ].join('\n')
    );
    this.name = 'ChildRunRedirectError';
  }
}

const LOST_PAUSE_MESSAGE = (runId: string): string =>
  `Workflow run ${runId} was already answered or is no longer paused at the expected pause.`;

/**
 * An answer named an occurrence that is not the run's open one. Typed so a surface can
 * report it as a conflict rather than a server failure.
 */
export class StalePauseAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StalePauseAnswerError';
  }
}

/**
 * Another operator holds the pause an answer named (`IAttentionClaimStore`); the store
 * refused it as it committed. Typed so a surface can report it as `claim_held`.
 */
export class ClaimHeldError extends Error {
  constructor(
    runId: string,
    readonly claim: AttentionClaim
  ) {
    super(`Run ${runId}'s attention wait is ${claimText(claim)}.`);
    this.name = 'ClaimHeldError';
  }
}

/**
 * Why a run asked to stop takes no answer, and the command that works on it: abandon once its
 * owner is known gone, else wait, which returns when the run ends and names abandon when it
 * finds no owner.
 */
export function stoppingRunRefusal(
  runId: string,
  stop: RunStopRequest,
  owner: 'lost' | 'not_known_lost'
): string {
  const next =
    owner === 'lost'
      ? `no live owner carries the stop out, so end it with runAbandon (on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}\`)`
      : `wait for it to end (on the CLI: \`${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `wait ${runId}`)}\`)`;
  return `Run ${runId} was asked to stop at ${stop.at}, so it takes no answer; ${next}.`;
}

/** The refusal for an answer whose occurrence is not the run's open one, naming the one it is at now. */
function stalePauseError(runId: string, current: WorkflowRun | null): StalePauseAnswerError {
  const stop = current ? runStopRequest(current) : undefined;
  if (stop !== undefined)
    return new StalePauseAnswerError(stoppingRunRefusal(runId, stop, 'not_known_lost'));
  const attention = current ? runAttention(current) : null;
  return new StalePauseAnswerError(
    attention?.kind === 'attention'
      ? `${LOST_PAUSE_MESSAGE(runId)} It is now awaiting occurrence '${attention.occurrence}'.`
      : `${LOST_PAUSE_MESSAGE(runId)} It is not awaiting an answer now.`
  );
}

/**
 * The checks every answer and label write passes before anything else judges it: the
 * surface id is well formed, the run is not at a pause an older version recorded in a
 * removed shape (`removedPauseRefusal`), it was not asked to stop, and a named occurrence is
 * the run's open one. The occurrence goes before the answer itself
 * so an answer prepared for an earlier pause is reported as stale, not as an invalid
 * answer for a pause its sender never saw. The store checks the occurrence again as it
 * commits. Read-only, so the CLI's detached pre-flight runs it too.
 */
export function assertAnswerAdmissible(run: WorkflowRun, origin: AnswerOrigin): void {
  recordSurfaceSchema.parse(origin.via);
  const removed = removedPauseRefusal(run);
  if (removed !== undefined) throw new Error(removed);
  if (runStopRequest(run) !== undefined) throw stalePauseError(run.id, run);
  const expected = origin.expectedPause;
  if (expected === undefined) return;
  const open = openPause(run);
  if (open?.nodeId !== expected.nodeId || open.pauseId !== expected.pauseId)
    throw stalePauseError(run.id, run);
}

/** The unanswered attention wait a run is paused at, by its step and `pauseId`. */
function openPause(run: WorkflowRun): ExpectedPause | undefined {
  const wait = pausedAttentionWait(run);
  return wait?.answer === undefined && wait?.pauseId !== undefined
    ? { nodeId: workflowWaitStepName(wait), pauseId: wait.pauseId }
    : undefined;
}

/**
 * The expected pause for an occurrence id as run-attention reports it: the wait the run
 * is paused at now, with that occurrence. An occurrence that is not the wait's own
 * `pauseId` (an earlier pause, or an id this build no longer mints) is refused as stale.
 */
export function expectedPauseForOccurrence(run: WorkflowRun, occurrence: string): ExpectedPause {
  const wait = pausedAttentionWait(run);
  return { nodeId: wait === undefined ? '' : workflowWaitStepName(wait), pauseId: occurrence };
}

/**
 * A lost compare-and-swap for a named occurrence remains a conflict even when the
 * diagnostic lookup cannot read the current pause.
 */
export async function lostPauseError(
  ctx: OperationContext,
  runId: string,
  expected: ExpectedPause
): Promise<Error> {
  let current: WorkflowRun | null;
  try {
    current = await ctx.store.getWorkflowRun(runId);
  } catch (err) {
    getLog().warn(
      { err, runId, pauseId: expected.pauseId },
      'operations.workflow_pause_occurrence_lookup_failed'
    );
    return new StalePauseAnswerError(LOST_PAUSE_MESSAGE(runId));
  }
  return stalePauseError(runId, current);
}

/** The text an operation failure reports on every surface. */
export function workflowOperationErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
