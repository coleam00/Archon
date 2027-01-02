import type { ProviderFailure, TokenUsage } from '@archon/provider-contract';
import type { NodeFailureKind } from '../../../schemas/node-execution';
import { validateNodeOutput } from '../../../structured-output';
import { canonicalValueText } from '../../../output-ref';
import { safeSendMessage } from '../../../platform-messages';
import { getLog } from '../../log';
import { sumTokenUsage } from '../../usage';
import { rejectedArtifactPointer } from '../../node-output';
import type { RetryableFailure } from '../../retry';
import {
  cutOffClause,
  formatWatchdogResetDiagnostic,
  stoppedAtOutputLimit,
  structuredOutputCorrectionBlock,
  structuredOutputMaxReasks,
  structuredOutputPass,
  unsettledTurnError,
  NodeFailure,
  type StructuredOutputPass,
  type TurnSession,
} from '../../ai-turn';
import {
  runStreamPass,
  turnLog,
  turnSubject,
  type AgentAttemptState,
  type AgentPassContext,
} from './agent-stream';

/** Why a turn failed: what retry reads (kind and opt-out), the message the record carries, and the provider's own failure. */
export interface TurnFailure extends RetryableFailure {
  failureKind: NodeFailureKind;
  providerFailure?: ProviderFailure;
}

/**
 * How a turn ended.
 * - `accepted`: `structured` is set when the node declared `output_format`: the schema-valid
 *   payload and its canonical text, which is the node's output.
 * - `failed`: the turn did not finish (a stream error, a cancellation, an unsettled or empty
 *   turn), or its output gate refused it: no schema-valid payload, an uncompilable schema, an
 *   unserialisable payload or an unaddressable artifact pointer.
 */
export type TurnVerdict =
  | { kind: 'accepted'; structured?: { payload: unknown; text: string } }
  | { kind: 'failed'; failure: TurnFailure };

type FailedTurn = Extract<TurnVerdict, { kind: 'failed' }>;

function failedTurn(failureKind: NodeFailureKind, error: string): FailedTurn {
  return { kind: 'failed', failure: { failureKind, error } };
}

/** The attempt's usage summed over every pass. */
interface AttemptUsage {
  costUsd: number | undefined;
  tokens: TokenUsage | undefined;
  numTurns: number | undefined;
}

/** Why a pass's structured output cannot be accepted, and the errors a reask feeds back. */
interface StructuredOutputMiss {
  payload: 'invalid' | 'missing';
  errors: string[];
}

/**
 * Runs one attempt's provider turn and decides how it ended. The one owner of what follows
 * the stream: the structured-output reask
 * loop and schema gate, cancellation, an unsettled or empty turn, and the artifact pointers
 * a structured payload names. It never throws for the turn's own failures; the caller
 * records the verdict and its retry loop reads the failure kind.
 */
export async function runAgentTurn(
  pc: AgentPassContext,
  state: AgentAttemptState,
  prompt: string,
  session: TurnSession
): Promise<TurnVerdict> {
  let structured: TurnVerdict | undefined;
  try {
    structured = await runUntilStructuredOutputValid(pc, state, prompt, session);
  } catch (error) {
    structured = thrownTurn(pc, state, error as Error);
  }
  // A cancellation wins over whatever the abort caused: a cancelled structured turn would
  // otherwise report a schema miss, since an aborted turn is never reasked.
  if (cancelled(pc, state)) {
    getLog().info(
      { ...turnLog(pc), durationMs: Date.now() - pc.nodeStartTime },
      'dag_node_cancelled_during_streaming'
    );
    return failedTurn('cancelled', 'Cancelled by user');
  }
  if (structured !== undefined && structured.kind !== 'accepted') {
    const { failure } = structured;
    if (pc.earlierMiss && failure.failureKind === 'schema_unmet')
      failure.error +=
        '\nThis was a fresh attempt: the answer of an earlier one did not fit the format.';
    return structured;
  }
  return (
    unsettledFailure(pc, state) ??
    emptyOutputFailure(pc, state) ??
    (await rejectedArtifactPointerTurn(pc, state)) ??
    structured ?? { kind: 'accepted' }
  );
}

/** A stream error, as a failed turn carrying the failure kind and provider failure it was thrown with. */
function thrownTurn(pc: AgentPassContext, state: AgentAttemptState, err: Error): FailedTurn {
  if (!cancelled(pc, state)) getLog().error({ err, ...turnLog(pc) }, 'dag_node_failed');
  if (!(err instanceof NodeFailure)) return failedTurn('unknown', err.message);
  return {
    kind: 'failed',
    failure: {
      failureKind: err.kind,
      error: err.message,
      ...(err.providerFailure !== undefined ? { providerFailure: err.providerFailure } : {}),
    },
  };
}

/**
 * Artifact pointers in any structured payload the turn returned, with or without
 * `output_format`, are validated before a completion is recorded, so a result naming a file it
 * may not address fails the turn instead of handing a downstream consumer a location the
 * engine never checked (#2453).
 */
async function rejectedArtifactPointerTurn(
  pc: AgentPassContext,
  state: AgentAttemptState
): Promise<FailedTurn | undefined> {
  if (state.structuredOutput === undefined) return undefined;
  const badPointer = await rejectedArtifactPointer(pc.ctx.workflowRun, state.structuredOutput);
  return badPointer === null
    ? undefined
    : failedTurn('output_contract', `${turnSubject(pc)}: ${badPointer}.`);
}

/** Cancelled by the run, not cut off by an idle timeout or an operator's end-turn request. */
function cancelled(pc: AgentPassContext, state: AgentAttemptState): boolean {
  return pc.abortController.signal.aborted && !state.cutOff;
}

// Every provider ends a turn with `settled`. Output without it means the stream was
// cut off (idle timeout, operator request, a provider that died or broke the contract), so the
// turn fails rather than completing on a turn that may not be done. Without a result, zero
// output falls through to the empty-output check.
function unsettledFailure(pc: AgentPassContext, state: AgentAttemptState): FailedTurn | undefined {
  if (state.settled) return undefined;
  if (
    !state.passSawResult &&
    state.outputText.trim() === '' &&
    state.structuredOutput === undefined
  )
    return undefined;
  getLog().error(turnLog(pc), 'dag.turn_unsettled');
  return failedTurn(
    state.cutOff ? 'timeout' : 'unknown',
    `${turnSubject(pc)} failed: ${unsettledTurnError(state.cutOff, state.backgroundTasksIncomplete, pc.provider, state.awaitingSettlement)}`
  );
}

/**
 * Zero output fails the turn: a silent non-timeout exit, and an idle timeout before the first
 * token. A structured payload is output: under grammar-constrained decoding the prose is
 * routinely empty because the whole answer arrived as the payload.
 */
function emptyOutputFailure(
  pc: AgentPassContext,
  state: AgentAttemptState
): FailedTurn | undefined {
  if (state.outputText.trim() !== '' || state.structuredOutput !== undefined) return undefined;
  const subject = turnSubject(pc);
  const emptyError =
    state.cutOff?.kind === 'operator'
      ? `${subject} ${cutOffClause()}, before producing output.`
      : state.cutOff?.kind === 'idle_timeout'
        ? `${subject} timed out with no output (idle for ${String(pc.idleTimeoutMs / 60000)} min).${formatWatchdogResetDiagnostic(state.cutOff.lastReset)} Consider increasing idle_timeout or reducing prompt size.`
        : `${subject} produced no assistant output. The provider stream closed without yielding content — likely a silent provider rejection or stream interruption.`;
  getLog().error(
    { ...turnLog(pc), durationMs: Date.now() - pc.nodeStartTime },
    'dag.node_empty_output'
  );
  return failedTurn(state.cutOff ? 'timeout' : 'transient', emptyError);
}

/**
 * Runs the attempt's stream passes. A provider that declares `structuredOutputCorrection` gets a
 * bounded validate-and-reask loop: a structured output that is missing or not accepted is
 * asked again with the errors, up to STRUCTURED_OUTPUT_MAX_REASKS times. 'fresh-session' (Pi)
 * re-runs the original prompt plus the errors in a throwaway session; 'same-session'
 * (Codex, Claude) sends only the errors into the thread the failed answer ended in, so its
 * work is kept.
 * A named `context: resume` never continues a rejected pass: every reask forks the node's fixed
 * starting point with the original prompt plus the errors, so the session a later resumer
 * continues holds no rejected answer (#6470). Every pass gets what is left of the node's
 * `maxBudgetUsd`, and none starts when nothing is left. Other providers and nodes without
 * output_format run exactly once.
 *
 * Returns the structured verdict, or `undefined` when there is none to give: no
 * `output_format`, or a turn that is not a settled answer (other than an idle timeout before
 * any result). A stream error throws.
 */
async function runUntilStructuredOutputValid(
  pc: AgentPassContext,
  state: AgentAttemptState,
  finalPrompt: string,
  session: TurnSession
): Promise<TurnVerdict | undefined> {
  const { namedSource } = session;
  const maxReasks = structuredOutputMaxReasks(pc.capabilities, !!pc.queryOptions.outputFormat);
  const total: AttemptUsage = { costUsd: undefined, tokens: undefined, numTurns: undefined };
  let reaskAttempt = 0;
  let reaskPrompt = finalPrompt;
  while (true) {
    try {
      await runStreamPass(pc, state, reaskPrompt, {
        ...structuredOutputPass(reaskAttempt, session, correctionThreadId(pc, state, namedSource)),
        ...remainingBudget(pc, state),
      });
    } finally {
      foldPassUsage(pc.node.id, state, total);
    }

    if (!gateJudgesPass(pc, state)) return undefined;

    const gate = acceptStructuredOutput(pc, state);
    if (gate.kind === 'valid') {
      return { kind: 'accepted', structured: { payload: gate.payload, text: gate.text } };
    }
    if (gate.kind === 'failed') return gate;
    if (reaskAttempt >= maxReasks || !canReask(pc, state, namedSource)) {
      return { kind: 'failed', failure: structuredOutputFailure(pc, state, gate) };
    }
    reaskAttempt++;
    reaskPrompt = correctionPrompt(pc, finalPrompt, gate.errors, namedSource);
    await emitReask(pc, reaskAttempt, maxReasks);
  }
}

/**
 * Whether the schema gate judges this pass. It judges only an answer: a settled turn that
 * carried a reply (prose or a payload), on a node that declared `output_format`. Every other
 * ending is left to the settled and empty checks, which fail it as unfinished or empty, never
 * as a schema miss, and no correction is asked of it. The one exception is an idle timeout
 * before any result, which the gate reports as the missing payload, a `timeout` that retries.
 */
function gateJudgesPass(pc: AgentPassContext, state: AgentAttemptState): boolean {
  if (!pc.queryOptions.outputFormat) return false;
  const answered =
    state.settled && (state.outputText.trim() !== '' || state.structuredOutput !== undefined);
  return answered || (state.cutOff?.kind === 'idle_timeout' && !state.passSawResult);
}

/**
 * Whether a miss may be asked again. Not after an idle timeout or an abort: those are genuine
 * failures, not validation misses, and they fall through to a cause-specific failure. Nor
 * when the node's spend cap leaves nothing for another pass.
 */
function canReask(pc: AgentPassContext, state: AgentAttemptState, namedSource: boolean): boolean {
  return (
    !state.cutOff &&
    !pc.abortController.signal.aborted &&
    (remainingBudget(pc, state).maxBudgetUsd ?? Infinity) > 0 &&
    hasSessionToCorrect(pc, state, namedSource)
  );
}

/**
 * What the attempt's finished passes leave of the node's `maxBudgetUsd`; empty without a cap. A
 * provider counts the cap per query and every pass is a new one, so without this each
 * correction could spend the whole cap again. An unknown or partial cost leaves nothing: the
 * rest cannot be told.
 */
function remainingBudget(
  pc: AgentPassContext,
  state: AgentAttemptState
): Pick<StructuredOutputPass, 'maxBudgetUsd'> {
  const cap = pc.queryOptions.maxBudgetUsd;
  if (cap === undefined) return {};
  return { maxBudgetUsd: state.costReportMissing ? 0 : cap - (state.costUsd ?? 0) };
}

/** A correction continues the rejected pass's thread: same-session providers, outside a named resume. */
function continuesRejectedThread(pc: AgentPassContext, namedSource: boolean): boolean {
  return !namedSource && pc.capabilities.structuredOutputCorrection === 'same-session';
}

/**
 * The thread a same-session correction continues. state.sessionId is the node's thread:
 * only a threading pass writes it.
 */
function correctionThreadId(
  pc: AgentPassContext,
  state: AgentAttemptState,
  namedSource: boolean
): string | undefined {
  return continuesRejectedThread(pc, namedSource) ? state.sessionId : undefined;
}

/** A same-session correction needs a session to continue; without one, the miss fails the node. */
function hasSessionToCorrect(
  pc: AgentPassContext,
  state: AgentAttemptState,
  namedSource: boolean
): boolean {
  return !continuesRejectedThread(pc, namedSource) || state.sessionId !== undefined;
}

/** Same-session: only the errors, since the thread already holds the task and its work. */
function correctionPrompt(
  pc: AgentPassContext,
  finalPrompt: string,
  errors: string[],
  namedSource: boolean
): string {
  return continuesRejectedThread(pc, namedSource)
    ? structuredOutputCorrectionBlock(errors)
    : buildReaskPrompt(finalPrompt, errors);
}

/** Adds a pass's cost, tokens and turns to the attempt's, and leaves the cumulative usage on the state even when the pass threw. */
function foldPassUsage(nodeId: string, state: AgentAttemptState, total: AttemptUsage): void {
  if (!state.passSawResult) state.costReportMissing = true;
  if (state.costUsd !== undefined) {
    total.costUsd = (total.costUsd ?? 0) + state.costUsd;
  }
  if (state.tokensUnknown) {
    total.tokens = undefined;
  } else if (state.tokens !== undefined) {
    total.tokens = sumTokenUsage(
      [...(total.tokens !== undefined ? [total.tokens] : []), state.tokens],
      { nodeId }
    );
  }
  if (state.numTurns !== undefined) {
    total.numTurns = (total.numTurns ?? 0) + state.numTurns;
  }
  state.costUsd = total.costUsd;
  state.tokens = total.tokens;
  state.numTurns = total.numTurns;
}

/**
 * Gates a pass's structured output: valid with its canonical text, a miss a reask may
 * correct, or a failed turn. Validates for EVERY provider — SDK-enforced ones still bypass
 * grammar-constrained decoding on a refusal. A pass the provider reports stopped at its
 * output-token limit is refused whatever its payload, and not asked again: a repaired cut-off
 * reply can be schema-valid with its tail dropped (a shorter findings list, a bare approval),
 * and a reask of the same prompt either hits the same limit or invites the model to drop
 * findings to fit. A provider that reports no stop reason is not covered by that check.
 * An uncompilable schema FAILS the turn (#2453): the loader compiles every declared
 * `output_format`, so reaching it here means a definition bypassed the loader — continuing
 * would let a declared contract cross the boundary unenforced, after the turn was already
 * paid for.
 */
function acceptStructuredOutput(
  pc: AgentPassContext,
  state: AgentAttemptState
):
  | { kind: 'valid'; payload: unknown; text: string }
  | ({ kind: 'miss' } & StructuredOutputMiss)
  | FailedTurn {
  const log = { ...turnLog(pc), workflowRunId: pc.ctx.workflowRun.id };
  const payload = state.structuredOutput;
  if (stoppedAtOutputLimit(state.stopReason)) {
    getLog().warn({ ...log, hadPayload: payload !== undefined }, 'dag.structured_output_cut_off');
    return failedTurn(
      'schema_unmet',
      `${turnSubject(pc)}: the provider stopped the reply at its output-token limit (stop reason max_tokens), so the reply is incomplete and its structured output was not accepted. Raise the model's output-token limit or narrow the task so the answer fits.`
    );
  }
  if (payload === undefined) {
    // No structured output at all (prose / refusal / parse miss / timeout).
    getLog().warn(log, 'dag.structured_output_missing');
    return {
      kind: 'miss',
      payload: 'missing',
      errors: ['no JSON object was found in the response'],
    };
  }
  let schemaCompileError: string | undefined;
  const validation = validateNodeOutput(pc.node, payload, compileMsg => {
    schemaCompileError = compileMsg;
  });
  if (schemaCompileError !== undefined) {
    getLog().warn(
      { ...log, compileMsg: schemaCompileError },
      'dag.structured_output_schema_uncompilable'
    );
    return failedTurn(
      'config',
      `${turnSubject(pc)}: its output_format schema cannot be compiled (${schemaCompileError}), so its declared contract cannot be enforced. Fix the schema.`
    );
  }
  if (!validation.valid) {
    getLog().warn({ ...log, errors: validation.errors }, 'dag.structured_output_invalid');
    return { kind: 'miss', payload: 'invalid', errors: validation.errors };
  }
  let text: string;
  try {
    text = canonicalValueText(payload);
  } catch (serializeErr) {
    return failedTurn(
      'output_contract',
      `${turnSubject(pc)}: failed to serialize structured_output to JSON: ${(serializeErr as Error).message}`
    );
  }
  getLog().debug({ ...log, streamingMode: pc.streamingMode }, 'dag.structured_output_override');
  return { kind: 'valid', payload, text };
}

function structuredOutputFailure(
  pc: AgentPassContext,
  state: AgentAttemptState,
  miss: StructuredOutputMiss
): TurnFailure {
  const subject = turnSubject(pc);
  if (miss.payload === 'invalid') {
    return {
      failureKind: 'schema_unmet',
      error: `${subject}: output_format declared but the provider's structured output failed schema validation: ${miss.errors.join('; ')}`,
    };
  }
  // Surface the real cause: a timeout/abort produces no structured output too,
  // and reporting it as "the model replied with prose" would mislead. A timeout
  // keeps its own kind, so it is retried like any other timeout.
  if (state.cutOff?.kind === 'idle_timeout') {
    return {
      failureKind: 'timeout',
      error: `${subject}: timed out (no output for ${String(pc.idleTimeoutMs / 60000)} min) before producing the required structured output.${formatWatchdogResetDiagnostic(state.lastWatchdogReset)}`,
    };
  }
  return {
    failureKind: 'schema_unmet',
    error:
      `${subject}: output_format declared but the provider returned no schema-valid structured output. ` +
      'The model likely replied with prose, refused, or emitted unparseable JSON.',
  };
}

// A fresh-session correction: the original prompt plus a correction block listing the
// errors. The provider still augments with the JSON schema itself (best-effort providers add
// their own JSON-only instruction), so this only appends the per-attempt feedback.
function buildReaskPrompt(finalPrompt: string, errors: string[]): string {
  return `${finalPrompt}\n\n${structuredOutputCorrectionBlock(errors)}`;
}

// Every reask is logged; the user is told once (first reask) so a provider being
// auto-corrected isn't invisible.
async function emitReask(pc: AgentPassContext, attempt: number, maxReasks: number): Promise<void> {
  const { node, ctx } = pc;
  getLog().warn(
    { ...turnLog(pc), workflowRunId: ctx.workflowRun.id, attempt, maxReasks },
    'dag.structured_output_reask'
  );
  if (attempt === 1) {
    await safeSendMessage(
      ctx.platform,
      ctx.conversationId,
      `⚠️ Node \`${node.id}\`: structured output was not accepted — asking the model to correct it (up to ${maxReasks} attempt(s)).`,
      pc.nodeContext
    );
  }
}
