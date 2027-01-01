import { awaitingTurnSettlement, reportedCostUsd } from '@archon/provider-contract';
import { DEFAULT_TOOL_CALL_ATTENTION_MS } from '../../../schemas/run-config';
import type {
  IAgentProvider,
  MessageChunk,
  ProviderAdmissionEvent,
  ProviderCapabilities,
  ProviderStopReason,
  ResolvedModel,
  ResultChunk,
  SendQueryOptions,
  TokenUsage,
} from '@archon/provider-contract';
import { sessionPreview } from '@archon/provider-contract';
import type { AgentNode, LoopNode } from '../../../schemas';
import {
  createProviderEventHandler,
  type AttemptEventSequence,
  type ProviderEventHandler,
} from '../../../provider-events';
import { createWatchdogResetRecorder } from '../../../logger';
import { withIdleTimeout } from '../../../utils/idle-timeout';
import { withStaleResumeRetry } from '../../../stale-resume';
import { isEndTurnRequested } from '../../../end-turn-request';
import type { createStallMessenger, StallMessagePass } from '../../../stall-message';
import { safeSendMessage, type SendMessageContext } from '../../../platform-messages';
import { getLog } from '../../log';
import { sumTokenUsage } from '../../usage';
import type { RunLayersContext } from '../../run-context';
import {
  shouldContinueStreamingForStatus,
  CANCEL_CHECK_INTERVAL_MS,
  ACTIVITY_HEARTBEAT_INTERVAL_MS,
} from '../../run-control';
import {
  type TurnCutOff,
  type WatchdogReset,
  type StructuredOutputPass,
  providerReportedFailure,
  admissionWait,
  assertResultBeforeSettlement,
  isProviderEvent,
} from '../../ai-turn';

/**
 * What every stream pass of one attempt reads. An agent node and a `loop:` iteration run
 * their provider turns through the same passes; `loopIteration` marks the latter.
 */
export interface AgentPassContext {
  ctx: RunLayersContext;
  node: AgentNode | LoopNode;
  /** Set when the turn is one iteration of a `loop:` node; failures and logs name it. */
  loopIteration?: number;
  stepName: string;
  provider: string;
  capabilities: ProviderCapabilities;
  /** The MCP servers the node itself configured. A loop node takes no `mcp:`, so none. */
  configuredMcpServers: ReadonlySet<string>;
  aiClient: IAgentProvider;
  /** What `sendQuery` receives: the node options (output_format and the budget cap are read here) plus the attempt's env, MCP file, abort signal and fork mode. */
  queryOptions: SendQueryOptions;
  /** Every pass of the attempt (a structured-output reask is a second pass) numbers its provider events from one sequence. */
  attemptEvents: AttemptEventSequence;
  nodeContext: SendMessageContext;
  /**
   * How the turn's text reaches the conversation: as it streams, or buffered for the caller
   * to send once. `silent` sends nothing: a loop iteration on a batch platform, whose
   * iterations are not node replies.
   */
  streamingMode: 'stream' | 'batch' | 'silent';
  abortController: AbortController;
  idleTimeoutMs: number;
  /** When this turn last read the run status, for throttling. */
  statusCheckAt: number;
  /**
   * When run activity was last written, for throttling. A loop shares one across all its
   * turns, so short iterations do not each write the run row.
   */
  activity: { at: number };
  nodeStartTime: number;
  /** An earlier attempt of this step missed its output format; a failure for the same reason says so. */
  earlierMiss: boolean | undefined;
  /** False for a named resume, which never falls back to a fresh session. */
  staleResumeRetry: boolean;
  /** Tells the conversation that a stale session was replaced by a fresh one. */
  onStaleResume?: () => Promise<void>;
  /** The attempt's messages to a stalled session; each pass opens its own channel. */
  stallMessenger: ReturnType<typeof createStallMessenger>;
  /** Records the attempt's waits for a provider slot (`slotWaitRecorder`). */
  recordSlotWait: (event: ProviderAdmissionEvent) => void;
}

/**
 * One attempt's mutable state. Stream passes write it, and the node record reads it on every
 * exit, including a pass that throws, so usage spent before a failure still lands.
 */
export interface AgentAttemptState {
  tokens: TokenUsage | undefined;
  tokensUnknown: boolean;
  costUsd: number | undefined;
  /** Attempt-wide: some pass ended without a result, or a result without a finite cost, so `costUsd` is at most a floor. */
  costReportMissing: boolean;
  passSawResult: boolean;
  awaitingSettlement: boolean;
  /** The current pass's: the structured-output gate refuses a pass that stopped at `max_tokens`. */
  stopReason: ProviderStopReason | undefined;
  numTurns: number | undefined;
  resolvedModel: ResolvedModel | undefined;
  sessionId: string | undefined;
  /** The turn `sessionId` ended on; written only together with it. */
  turnId: string | undefined;
  /** Whether the current pass continues the session it resumes instead of forking it. */
  inPlace: boolean;
  resumed: boolean | undefined;
  /** Always accumulated, whatever the streaming mode. */
  outputText: string;
  structuredOutput: unknown;
  batchMessages: string[];
  /** What cut the last pass off before it settled, if anything did. */
  cutOff: TurnCutOff | undefined;
  lastWatchdogReset: WatchdogReset | undefined;
  /**
   * Task ids still live when the stream ended abnormally (idle timeout / operator cutoff / subprocess death),
   * recorded on the node_completed event so an incomplete node never masquerades as a clean
   * success (#2083).
   */
  backgroundTasksIncomplete: string[];
  /** Whether the last pass ended on the provider's `settled`. Output without it means the turn was cut off, not finished. */
  settled: boolean;
  /** The run status that stopped the stream, when the run stopped streaming mid-turn. */
  stopStatus: string | undefined;
}

/** How failures name the turn: the node, or the loop iteration. */
export function turnSubject(pc: AgentPassContext): string {
  return pc.loopIteration === undefined
    ? `Node '${pc.node.id}'`
    : `Loop '${pc.node.id}' iteration ${String(pc.loopIteration)}`;
}

/** The turn's log context: the node id, and the iteration for a loop turn. */
export function turnLog(pc: AgentPassContext): { nodeId: string; iteration?: number } {
  return pc.loopIteration === undefined
    ? { nodeId: pc.node.id }
    : { nodeId: pc.node.id, iteration: pc.loopIteration };
}

/** The id a turn's watchdog resets are recorded under. */
function watchdogId(pc: AgentPassContext): string {
  return pc.loopIteration === undefined
    ? pc.node.id
    : `${pc.node.id}-iteration-${String(pc.loopIteration)}`;
}

export function createAttemptState(): AgentAttemptState {
  return {
    tokens: undefined,
    tokensUnknown: false,
    costUsd: undefined,
    costReportMissing: false,
    passSawResult: false,
    awaitingSettlement: false,
    stopReason: undefined,
    numTurns: undefined,
    resolvedModel: undefined,
    sessionId: undefined,
    turnId: undefined,
    inPlace: false,
    resumed: undefined,
    outputText: '',
    structuredOutput: undefined,
    batchMessages: [],
    cutOff: undefined,
    lastWatchdogReset: undefined,
    backgroundTasksIncomplete: [],
    settled: false,
    stopStatus: undefined,
  };
}

function passChunks(
  pc: AgentPassContext,
  prompt: string,
  pass: StructuredOutputPass,
  stallMessages: StallMessagePass,
  onAdmission: (event: ProviderAdmissionEvent) => void
): AsyncGenerator<MessageChunk> {
  const queryOptions: SendQueryOptions = {
    ...pc.queryOptions,
    onAdmission,
    ...(stallMessages.turnMessages ? { turnMessages: stallMessages.turnMessages } : {}),
  };
  // A same-session correction continues the thread this attempt wrote seconds ago, and a named
  // resume may continue its source; neither is a fork. A stale-resume fallback would start a
  // fresh session without the conversation, so a failed resume here surfaces as the error it is.
  if (pass.inPlace) {
    const { forkAtTurnId: _forkOnly, ...inPlaceOptions } = queryOptions;
    return pc.aiClient.sendQuery(prompt, pc.ctx.cwd, pass.resumeSessionId, {
      ...inPlaceOptions,
      forkSession: false,
    });
  }
  const send = (id: string | undefined): AsyncGenerator<MessageChunk> =>
    pc.aiClient.sendQuery(prompt, pc.ctx.cwd, id, queryOptions);
  if (!pc.staleResumeRetry) return send(pass.resumeSessionId);
  return withStaleResumeRetry(send, pass.resumeSessionId, {
    logContext: { workflowRunId: pc.ctx.workflowRun.id, ...turnLog(pc) },
    ...(pc.onStaleResume ? { onRetry: pc.onStaleResume } : {}),
  });
}

/**
 * One sendQuery stream pass. Resets the per-pass state first, so a prior reask pass's output,
 * batch buffer, cost and cutoff cause never leak into this one, then streams. Throws on an
 * SDK error or the budget cap; those failures are never reasked.
 */
export async function runStreamPass(
  pc: AgentPassContext,
  state: AgentAttemptState,
  prompt: string,
  pass: StructuredOutputPass
): Promise<void> {
  resetPass(state, pass);
  const stallMessages = pc.stallMessenger.openPass();
  const providerEvents = createPassEventHandler(pc, state, stallMessages);
  const shouldStopStream = stopCheck(pc, state, providerEvents, stallMessages);
  const admission = admissionWait(pc.recordSlotWait);
  const watchdogResets = createWatchdogResetRecorder(
    pc.ctx.logDir,
    pc.ctx.workflowRun.id,
    watchdogId(pc)
  );
  try {
    for await (const msg of withIdleTimeout(
      passChunks(pc, prompt, pass, stallMessages, admission.onAdmission),
      pc.idleTimeoutMs,
      () => onIdleTimeout(pc, state),
      (msg, resetAt) => {
        const type = msg.type;
        state.lastWatchdogReset = { type, at: resetAt };
        watchdogResets.observe(type, resetAt);
      },
      () =>
        !state.awaitingSettlement &&
        (providerEvents.hasOpenTools() ||
          (pc.capabilities.backgroundWork === 'reported' &&
            providerEvents.liveSubtaskIds().length > 0))
          ? Infinity
          : admission.heldUntil(),
      () => shouldStopStream()
    )) {
      state.awaitingSettlement = awaitingTurnSettlement(state.awaitingSettlement, msg);
      assertResultBeforeSettlement(msg, state.awaitingSettlement, pc.provider);
      const tickNow = Date.now();

      if (msg.type === 'result') recordResult(pc, state, pass, msg);
      else if (isProviderEvent(msg)) await providerEvents.handle(msg);
      const stopped = await shouldStopStream(acceptsReply(msg));
      if (msg.type === 'result' && (!stopped || state.cutOff)) throwOnResultError(pc, msg);
      if (stopped) break;

      await heartbeat(pc, tickNow);

      if (msg.type === 'settled') {
        state.settled =
          pc.capabilities.backgroundWork !== 'reported' ||
          providerEvents.liveSubtaskIds().length === 0;
        break;
      }
    }
  } finally {
    stallMessages.close();
    await providerEvents.clearAttention();
    await watchdogResets.flush();
  }

  // Stream ended with subtasks still live: the SDK subprocess died, the idle
  // timeout fired mid-wait, or the operator ended the turn, so the tasks' artifacts may be missing (#2083).
  // Record them for the audit trail. The operator hears about it once, from the
  // node's failure: a stream that produced output and never settled fails the node
  // and names these tasks (see unsettledTurnError).
  if (providerEvents.liveSubtaskIds().length > 0) {
    state.backgroundTasksIncomplete = providerEvents.liveSubtaskIds();
    getLog().warn(
      {
        ...turnLog(pc),
        taskIds: state.backgroundTasksIncomplete,
        cutOff: state.cutOff,
        cancelled: pc.abortController.signal.aborted && !state.cutOff,
      },
      'dag.node_stream_ended_with_live_background_tasks'
    );
  }
}

/**
 * A result and the settlement that accepts it are checked against the run status at once:
 * a run stopped since the last throttled check must not have this turn's reply accepted.
 */
function acceptsReply(msg: MessageChunk): boolean {
  return msg.type === 'result' || msg.type === 'settled';
}

function resetPass(state: AgentAttemptState, pass: StructuredOutputPass): void {
  state.outputText = '';
  state.structuredOutput = undefined;
  // A same-session correction stays in the thread: its id and the node's resumed origin carry over.
  if (pass.threadsSession && !pass.continuesThread) {
    state.sessionId = undefined;
    state.turnId = undefined;
    state.resumed = undefined;
  }
  state.inPlace = pass.inPlace;
  state.batchMessages.length = 0; // else a failed attempt's prose flushes during reask
  state.costUsd = undefined;
  state.numTurns = undefined;
  state.passSawResult = false;
  state.awaitingSettlement = false;
  state.stopReason = undefined;
  state.tokens = undefined;
  state.cutOff = undefined;
  state.lastWatchdogReset = undefined;
  state.settled = false;
  state.backgroundTasksIncomplete = [];
  state.stopStatus = undefined;
}

function createPassEventHandler(
  pc: AgentPassContext,
  state: AgentAttemptState,
  stallMessages: StallMessagePass
): ProviderEventHandler {
  const { ctx, nodeContext } = pc;
  const { platform, conversationId } = ctx;
  // Marks the sends that relay this node's text; see `WorkflowMessageMetadata.nodeText`.
  const nodeText = { nodeText: { stepName: pc.stepName } };
  return createProviderEventHandler({
    toolAttention: ctx.toolAttention.createStream({
      nodeId: pc.stepName,
      reportedBackgroundWork: pc.capabilities.backgroundWork === 'reported',
      provider: pc.provider,
      thresholdMs: ctx.config.workflows?.toolCallAttentionMs ?? DEFAULT_TOOL_CALL_ATTENTION_MS,
      env: {
        ...(ctx.execContext.kind === 'host' ? process.env : {}),
        ...pc.queryOptions.env,
      },
      protectedEnvKeys: ctx.config.protectedEnvKeys,
      protectedCredentialValues: ctx.config.protectedCredentialValues,
    }),
    store: ctx.deps.store,
    platform,
    conversationId,
    messageContext: nodeContext,
    logDir: ctx.logDir,
    runId: ctx.workflowRun.id,
    nodeId: pc.node.id,
    stepName: pc.stepName,
    attempt: pc.attemptEvents,
    stallMessages,
    configuredMcpServers: pc.configuredMcpServers,
    onMessageText: async text => {
      state.outputText += text; // ALWAYS capture for $node_id.output
      if (pc.streamingMode === 'stream') {
        if (text) await safeSendMessage(platform, conversationId, text, nodeContext, nodeText);
      } else if (pc.streamingMode === 'batch') {
        state.batchMessages.push(text);
      }
    },
    // A warning goes out at once (a Pi extension's review URL must reach the user
    // before the node blocks), so the batched reply before it goes out first. A
    // structured-output node is left alone: its batch is replaced by the parsed output.
    beforeWarning: async () => {
      if (state.batchMessages.length === 0 || pc.queryOptions.outputFormat) return;
      await safeSendMessage(
        platform,
        conversationId,
        state.batchMessages.join('\n\n'),
        nodeContext,
        nodeText
      );
      state.batchMessages.length = 0;
    },
  });
}

/**
 * Refreshes tool attention, messages a stalled session, and, throttled, aborts the stream
 * once the run is no longer streaming or the operator ended this stream's stalled turn.
 */
function stopCheck(
  pc: AgentPassContext,
  state: AgentAttemptState,
  providerEvents: ProviderEventHandler,
  stallMessages: StallMessagePass
): (force?: boolean) => Promise<boolean> {
  const { ctx } = pc;
  return async (force = false) => {
    await ctx.toolAttention.refresh();
    await providerEvents.refreshAttention();
    await stallMessages.check(providerEvents.stall());
    const tickNow = Date.now();
    if (force || tickNow - pc.statusCheckAt > CANCEL_CHECK_INTERVAL_MS) {
      pc.statusCheckAt = tickNow;
      try {
        const streamStatus = await ctx.deps.store.getWorkflowRunStatus(ctx.workflowRun.id);
        if (!shouldContinueStreamingForStatus(streamStatus)) {
          state.stopStatus = streamStatus ?? 'deleted';
          getLog().info(
            { workflowRunId: ctx.workflowRun.id, ...turnLog(pc), status: state.stopStatus },
            'dag.stop_detected_during_streaming'
          );
          pc.abortController.abort();
          return true;
        }
        if (await operatorEndedTurn(pc, providerEvents)) {
          state.cutOff = { kind: 'operator' };
          pc.abortController.abort();
          return true;
        }
      } catch (cancelCheckErr) {
        getLog().warn(
          { err: cancelCheckErr as Error, workflowRunId: ctx.workflowRun.id, ...turnLog(pc) },
          'dag.status_check_failed'
        );
      }
    }

    return false;
  };
}

function onIdleTimeout(pc: AgentPassContext, state: AgentAttemptState): void {
  state.cutOff = {
    kind: 'idle_timeout',
    timeoutMs: pc.idleTimeoutMs,
    lastReset: state.lastWatchdogReset,
  };
  const lastReset = state.lastWatchdogReset;
  getLog().warn(
    {
      ...turnLog(pc),
      timeoutMs: pc.idleTimeoutMs,
      ...(lastReset
        ? { lastResetType: lastReset.type, lastResetAt: new Date(lastReset.at).toISOString() }
        : {}),
    },
    'dag_node_idle_timeout_reached'
  );
  pc.abortController.abort();
}

/** Whether the operator ended this pass's turn while it had stalled calls raised. */
async function operatorEndedTurn(
  pc: AgentPassContext,
  providerEvents: ProviderEventHandler
): Promise<boolean> {
  const stall = providerEvents.stall();
  if (stall === undefined) return false;
  const runId = pc.ctx.workflowRun.id;
  if (!(await isEndTurnRequested(pc.ctx.deps.store, runId, stall))) return false;
  getLog().warn({ workflowRunId: runId, ...turnLog(pc) }, 'dag.turn_ended_by_operator');
  return true;
}

/**
 * Run activity heartbeat (`last_activity_at`), throttled to every 60s. Run status, the
 * console's progress and tool-call attention, and a fan-out parent's orphan check read it.
 */
async function heartbeat(pc: AgentPassContext, tickNow: number): Promise<void> {
  if (tickNow - pc.activity.at <= ACTIVITY_HEARTBEAT_INTERVAL_MS) return;
  pc.activity.at = tickNow;
  const workflowRunId = pc.ctx.workflowRun.id;
  try {
    await pc.ctx.deps.store.updateWorkflowActivity(workflowRunId);
  } catch (e) {
    getLog().warn({ err: e as Error, workflowRunId }, 'dag.activity_update_failed');
  }
}

function recordResult(
  pc: AgentPassContext,
  state: AgentAttemptState,
  pass: StructuredOutputPass,
  msg: ResultChunk
): void {
  if (pass.threadsSession) {
    state.sessionId = msg.sessionId;
    state.turnId = msg.turnId;
    // A correction's resume is Archon's, not the node's: it must not record a fresh node as resumed.
    if (msg.resumed !== undefined && !pass.continuesThread) state.resumed = msg.resumed;
  }
  recordResultUsage(pc, state, msg);
  if (msg.stopReason !== undefined) state.stopReason = msg.stopReason;
  if (msg.numTurns !== undefined) state.numTurns = msg.numTurns;
  // Assigned UNCONDITIONALLY. A guarded assignment cannot CLEAR a stale value:
  // Pi's reask loop yields several result chunks, and Pi omits resolvedModel
  // when its later assistant message has no responseModel — so an earlier attempt's
  // model would be persisted as the final attempt's answer. Fabricated attribution
  // is the exact defect #2314 exists to prevent; absence must stay absence.
  state.resolvedModel = msg.resolvedModel;
  if (msg.text !== undefined) {
    state.outputText = msg.text;
    // Only a batch turn sends its buffer; the other modes never fill it.
    if (pc.streamingMode === 'batch') {
      state.batchMessages.splice(0, state.batchMessages.length, msg.text);
    }
  }
  state.structuredOutput = msg.structuredOutput;
}

/**
 * Folds a result's usage into the pass. A cost that is missing, non-finite or negative is
 * never added and marks the cost partial, so the recorded cost is only a floor.
 */
function recordResultUsage(pc: AgentPassContext, state: AgentAttemptState, msg: ResultChunk): void {
  state.tokensUnknown ||= msg.tokensUnknown === true;
  if (state.tokensUnknown) {
    state.tokens = undefined;
  } else if (msg.tokens !== undefined) {
    state.tokens = sumTokenUsage(
      [...(state.tokens ? [state.tokens] : []), msg.tokens],
      turnLog(pc)
    );
  }
  state.passSawResult = true;
  const cost = reportedCostUsd(msg.cost);
  if (cost === undefined) state.costReportMissing = true;
  if (msg.cost === undefined) return;
  if (cost !== undefined) {
    state.costUsd = (state.costUsd ?? 0) + cost;
  } else {
    getLog().warn({ ...turnLog(pc), costUsd: msg.cost }, 'dag_node.usage_cost_invalid_ignored');
  }
}

function throwOnResultError(pc: AgentPassContext, msg: ResultChunk): void {
  if (msg.failure !== undefined) {
    throw providerReportedFailure(turnSubject(pc), msg.failure, pc.queryOptions.maxBudgetUsd, {
      ...turnLog(pc),
      durationMs: Date.now() - pc.nodeStartTime,
    });
  }
  // Fail loudly on any other SDK error result. Previously we broke out of
  // the stream silently, producing empty/partial output without signaling
  // failure — which let failed iterations masquerade as successes.
  // Exception: errorSubtype === 'success' is the Claude SDK's marker for a
  // clean stop_sequence termination. The Claude provider already filters
  // this out, but the guard here keeps a third-party IAgentProvider that
  // forwards the SDK pair raw from producing a "SDK returned success"
  // false failure.
  if (!msg.isError || msg.errorSubtype === 'success') return;
  const subtype = msg.errorSubtype ?? 'unknown';
  const errorsDetail = msg.errors?.length ? ` — ${msg.errors.join('; ')}` : '';
  getLog().error(
    {
      ...turnLog(pc),
      errorSubtype: subtype,
      errors: msg.errors,
      ...(msg.sessionId ? { sessionIdPreview: sessionPreview(msg.sessionId) } : {}),
      stopReason: msg.stopReason,
      durationMs: Date.now() - pc.nodeStartTime,
    },
    'dag.node_sdk_error_result'
  );
  throw new Error(`${turnSubject(pc)} failed: SDK returned ${subtype}${errorsDetail}`);
}
