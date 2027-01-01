import { type NodeFailureKind } from '../schemas/node-execution';
import type {
  MessageChunk,
  ProviderAdmissionEvent,
  ProviderCapabilities,
  ProviderEvent,
  ProviderStopReason,
  SendQueryOptions,
} from '@archon/provider-contract';
import type { SessionResumeIntent } from './run-context';
import { providerEventSchema, type ProviderFailure } from '@archon/provider-contract';
import { nodeFailureKindOf } from '../executor-shared';
import { getLog } from './log';
import type { IWorkflowStore } from '../store';
import { PROVIDER_SLOT_WAIT_EVENT_TYPE } from '../store/event-types';
import type { ProviderSlotWaitEventData } from '../schemas/workflow-event';

export function assertResultBeforeSettlement(
  chunk: MessageChunk,
  awaitingSettlement: boolean,
  provider: string
): void {
  if (chunk.type === 'settled' && !awaitingSettlement) {
    throw new NodeFailure('unknown', `provider '${provider}' sent settled before result`);
  }
}

const PROVIDER_EVENT_TYPES: ReadonlySet<MessageChunk['type']> = new Set(
  providerEventSchema.options.map(schema => schema.shape.type.value)
);

/**
 * Whether a chunk is an event the node records. `result`, `settled` and `session` are turn
 * metadata the stream loop reads itself; a new non-event chunk is skipped by default.
 */
export function isProviderEvent(chunk: MessageChunk): chunk is ProviderEvent {
  return PROVIDER_EVENT_TYPES.has(chunk.type);
}

/**
 * One stream pass's provider-admission wait. A capped provider's sendQuery waits for a slot
 * before the provider starts; that wait is queue time, not silence, so the idle watchdog holds
 * while it lasts and counts silence only from the moment the pass proceeds. A stale-resume
 * retry inside the pass takes a new slot and reports `waiting` again through the same observer.
 */
export function admissionWait(record?: (event: ProviderAdmissionEvent) => void): {
  onAdmission: (event: ProviderAdmissionEvent) => void;
  /** The watchdog hold: `Infinity` while waiting, else when the last wait ended (0 if none). */
  heldUntil: () => number;
} {
  let heldUntil = 0;
  return {
    onAdmission: event => {
      record?.(event);
      if (event.state === 'waiting') heldUntil = Infinity;
      else if (heldUntil === Infinity) heldUntil = Date.now();
    },
    heldUntil: () => heldUntil,
  };
}

/**
 * The run's record of a node's provider-slot waits (`provider_slot_wait`), so a queued node reads
 * as queued from the run's events alone. Only an attempt that waited is recorded: its `waiting`,
 * then its `admitted`. Writes are chained, so they land in the order the slot reported them, and
 * they are observability: a failed write is logged by the store and never stops the node.
 */
export function slotWaitRecorder(target: {
  store: Pick<IWorkflowStore, 'createWorkflowEvent'>;
  runId: string;
  stepName: string;
  nodeId: string;
  /** The loop iteration, or undefined outside a loop. */
  iteration: number | undefined;
}): (event: ProviderAdmissionEvent) => void {
  const waited = new Set<string>();
  let writes = Promise.resolve();
  return event => {
    if (event.state === 'waiting') waited.add(event.attemptId);
    else if (event.state !== 'admitted' || !waited.delete(event.attemptId)) return;
    const data: ProviderSlotWaitEventData = {
      state: event.state,
      nodeId: target.nodeId,
      provider: event.provider,
      attemptId: event.attemptId,
      capacity: event.capacity,
      ...(target.iteration !== undefined ? { iteration: target.iteration } : {}),
    };
    writes = writes.then(() =>
      target.store.createWorkflowEvent({
        workflow_run_id: target.runId,
        event_type: PROVIDER_SLOT_WAIT_EVENT_TYPE,
        step_name: target.stepName,
        data,
      })
    );
  };
}

export interface WatchdogReset {
  type: MessageChunk['type'];
  at: number;
}

export function formatWatchdogResetDiagnostic(lastReset: WatchdogReset | undefined): string {
  return lastReset
    ? ` Last watchdog reset: ${new Date(lastReset.at).toISOString()} from chunk type '${lastReset.type}'.`
    : ' No provider chunk reset the watchdog after the stream opened.';
}

/**
 * Max validate-and-reask attempts for a provider that declares `structuredOutputCorrection`,
 * when its structured output is missing or fails schema validation (separate from the
 * retries in dag/retry.ts, which start the node again). A provider that declares none is not
 * asked again in the attempt: Claude's SDK retries an invalid answer itself, so a miss that
 * reaches Archon ends the attempt.
 */
export const STRUCTURED_OUTPUT_MAX_REASKS = 3;

/** Whether the provider cut the reply off at its output-token limit, so it is incomplete. */
export function stoppedAtOutputLimit(stopReason: string | undefined): boolean {
  return stopReason === ('max_tokens' satisfies ProviderStopReason);
}

/** How many times a node's structured output may be asked again on this provider. */
export function structuredOutputMaxReasks(
  capabilities: ProviderCapabilities,
  wantsStructured: boolean
): number {
  return wantsStructured && capabilities.structuredOutputCorrection !== undefined
    ? STRUCTURED_OUTPUT_MAX_REASKS
    : 0;
}

/** The schema errors a correction feeds back, with nothing else around them. */
export function structuredOutputCorrectionBlock(errors: readonly string[]): string {
  return (
    '--- CORRECTION ---\n' +
    `Your previous response did not satisfy the required JSON schema: ${errors.join('; ')}. ` +
    'Respond again with ONLY a JSON object matching the schema — no prose, no code fences.'
  );
}

/** The session an attempt's turn starts from. */
export interface TurnSession {
  resumeSessionId: string | undefined;
  /** The node names its source with `context: { resume }`. */
  namedSource: boolean;
  /** The attempt took the session and continues it in place on its first pass. */
  continuesSource: boolean;
}

export interface StructuredOutputPass {
  resumeSessionId: string | undefined;
  /** Whether the session this pass ends in becomes the node's thread. */
  threadsSession: boolean;
  /** The pass adds its turn to the session it resumes instead of forking it. */
  inPlace: boolean;
  /**
   * A same-session correction: the pass continues the thread an earlier pass of this
   * attempt ended in. It never forks and never falls back to a fresh session, and it is
   * not the node's own resume, so it does not change whether the node counts as resumed.
   */
  continuesThread: boolean;
}

/**
 * The session one structured-output pass resumes, and whether the session it ends in
 * becomes the node's thread.
 *
 * A 'fresh-session' correction (`correctionThreadId` undefined) runs in a throwaway
 * session so an invalid turn is never carried forward. That session holds one repaired
 * turn and none of the node's work, so it never becomes the thread: attempt 0's session
 * stays the one the next iteration, the next node, and the node record continue (#2563,
 * #3584). A named `context: resume` is the exception: every pass starts from the node's
 * fixed starting point and must prove that on its own. Each pass forks it, except the first
 * of an attempt that took the session (`continuesSource`), which continues it in place.
 *
 * A 'same-session' correction (`correctionThreadId` set) continues the thread the failed
 * answer ended in, so the agent's work is kept and the thread stays the node's. A named
 * resume never sets it: a later resumer continues the node's session, so every correction
 * forks the fixed starting point instead of keeping a rejected answer (#6470).
 */
export function structuredOutputPass(
  reaskAttempt: number,
  { resumeSessionId, namedSource, continuesSource }: TurnSession,
  correctionThreadId?: string
): StructuredOutputPass {
  if (reaskAttempt > 0 && correctionThreadId !== undefined) {
    return {
      resumeSessionId: correctionThreadId,
      threadsSession: true,
      continuesThread: true,
      inPlace: true,
    };
  }
  const threadsSession = namedSource || reaskAttempt === 0;
  return {
    resumeSessionId: threadsSession ? resumeSessionId : undefined,
    threadsSession,
    continuesThread: false,
    inPlace: continuesSource && reaskAttempt === 0,
  };
}

/**
 * How an attempt asks for the session it resumes, for an agent node and a loop iteration
 * alike. A resume forks the session, so the attempt never changes the session it started
 * from: a retry resumes that session exactly as the first attempt did, without the failed
 * attempt's work or correction. An owner continuation (`context: same` in its own earlier
 * round) is the exception: it continues its session in place by contract, so a retry there
 * continues after the failed attempt. A provider that cannot fork (`sessionFork` absent)
 * may also resume in place; the contract leaves that to the provider. A `source-continuation`
 * asks for a fork too: its first pass alone continues in place (`StructuredOutputPass`).
 * `forkAtTurnId` is the turn the session ended on for this node, when it is known.
 */
export function attemptSessionRequest(
  resumeSessionId: string | undefined,
  intent: SessionResumeIntent,
  forkAtTurnId?: string
): Pick<SendQueryOptions, 'forkSession' | 'forkAtTurnId'> {
  if (intent === 'owner-continuation') return { forkSession: false };
  if (resumeSessionId === undefined) return {};
  return { forkSession: true, ...(forkAtTurnId !== undefined ? { forkAtTurnId } : {}) };
}

export type TurnCutOff =
  | { kind: 'operator' }
  | { kind: 'idle_timeout'; timeoutMs: number; lastReset: WatchdogReset | undefined };

export function cutOffClause(): string {
  return 'was ended by the operator after its tool call or reported work stalled';
}

/**
 * Why a turn that produced output is not finished: its provider never sent `settled`.
 * A cut-off says what ended the stream; otherwise the stream simply ended.
 * The caller names the node or iteration in front of it.
 */
export function unsettledTurnError(
  cutOff: TurnCutOff | undefined,
  liveTaskIds: readonly string[],
  provider: string,
  awaitingSettlement: boolean
): string {
  const cause =
    cutOff?.kind === 'idle_timeout'
      ? `timed out after ${String(cutOff.timeoutMs / 60000)} min without an event while waiting for ${awaitingSettlement ? 'turn settlement after result' : 'result'} from provider '${provider}', before the provider signalled that its turn settled.${formatWatchdogResetDiagnostic(cutOff.lastReset)}`
      : cutOff !== undefined
        ? `${cutOffClause()}, before the provider signalled that its turn settled.`
        : 'the provider stream ended without signalling that its turn settled.';
  const tasks =
    liveTaskIds.length > 0 ? ` Subtask(s) still running: ${liveTaskIds.join(', ')}.` : '';
  return `${cause}${tasks} Its work may be incomplete.`;
}

/** A node failure whose cause the engine detected itself, carried to the failure record. */
export class NodeFailure extends Error {
  constructor(
    readonly kind: NodeFailureKind,
    message: string,
    /** The provider's typed failure, recorded unchanged on the failed node. */
    readonly providerFailure?: ProviderFailure
  ) {
    super(message);
  }
}

/**
 * A provider's typed failure on its result chunk. The kind comes from the class, so retry
 * never reads the evidence text, which stays in the message for the operator.
 */
export function providerReportedFailure(
  subject: string,
  failure: ProviderFailure,
  maxBudgetUsd: number | undefined,
  logContext: Record<string, unknown>
): NodeFailure {
  let message: string;
  switch (failure.class) {
    case 'budget_exceeded':
      getLog().warn({ ...logContext, maxBudgetUsd }, 'dag.node_budget_cap_exceeded');
      message = `${subject} exceeded cost cap${maxBudgetUsd !== undefined ? ` of $${maxBudgetUsd.toFixed(2)}` : ''}.`;
      break;
    case 'misconfigured':
      message = `${subject} failed: the provider's configuration must be fixed before it can run; retrying will not help: ${failure.evidence}`;
      break;
    case 'quota_exhausted':
      // With a reported reset the run usually waits for it and continues by itself, so the
      // text gives no resume advice: resuming before the reset spends a provider call.
      message =
        failure.resetAt !== undefined
          ? `${subject} failed: the provider's usage or credit limit is used up until ${failure.resetAt}: ${failure.evidence}`
          : `${subject} failed: the provider's usage or credit limit is used up. Resume the run once it reopens: ${failure.evidence}`;
      break;
    default:
      message = `${subject} failed: provider reported ${failure.class}: ${failure.evidence}`;
  }
  return new NodeFailure(nodeFailureKindOf(failure), message, failure);
}
