import { finishNodeExecution } from '../../../node-execution';
import type { InvocationListings } from '../../../invocation-listings';
import { type NodeExecutionResult } from '../../../node-record-serialization';
import { type NodeFailureKind } from '../../../schemas/node-execution';
import { recordNodeState, recordedNodeError } from '../../../node-event-write';
import type { SendQueryOptions, ProviderFailure } from '@archon/provider-contract';
import type { AgentNode, EffortLevel, NamedSessionRecord } from '../../../schemas';
import { isNodeContextResume } from '../../../schemas';
import { createAttemptEventSequence } from '../../../provider-events';
import { declaredOutputPathsFromSchema } from '../../../output-ref';
import { STEP_IDLE_TIMEOUT_MS } from '../../../utils/idle-timeout';
import { safeSendMessage, type SendMessageContext } from '../../../platform-messages';
import { type TierName } from '../../../model-validation';
import { getLog } from '../../log';
import { loadNodeCommandPrompt, RunSourceUnreadableError } from '../../node-source';
import {
  aiNodeEnvironment,
  type RunLayersContext,
  type SessionCheckpoint,
  type SessionResumeIntent,
} from '../../run-context';
import { type AttemptCheckout, withNotice } from '../../attempt-checkout';
import type { ResumeFork } from '../../resume-lineage';
import { substituteLoopBodyText } from '../../loop-scope';
import { attemptSessionRequest, slotWaitRecorder } from '../../ai-turn';
import { bindAgentNode, type AgentBinding } from './agent-binding';
import { loadAgentPrompt } from './agent-prompt';
import { createAttemptState, type AgentAttemptState, type AgentPassContext } from './agent-stream';
import { createAgentMessenger } from '../../../agent-messenger';
import { runAgentTurn, type TurnFailure, type TurnVerdict } from './agent-reask';
import { createScriptTools } from './script-tools';

export async function executeAgentNode(
  ctx: RunLayersContext,
  node: AgentNode,
  reserveBudget: () => Promise<void>,
  provider: string,
  nodeOptions: SendQueryOptions | undefined,
  resumeSessionId: string | undefined,
  resolvedModel?: string,
  resolvedTier?: TierName,
  resolvedEffort?: EffortLevel,
  stepNamePrefix = '',
  iteration?: number,
  checkpointSession?: SessionCheckpoint,
  listings?: InvocationListings,
  sessionStart: SessionStart = { intent: 'ordinary' },
  checkout?: AttemptCheckout
): Promise<NodeExecutionResult> {
  const { deps, platform, conversationId, workflowRun, logDir } = ctx;
  const nodeStartTime = Date.now();
  const nodeContext: SendMessageContext = { workflowId: workflowRun.id, nodeName: node.id };
  // Persisted step_name is namespaced ('<groupId>.' prefix) for loop_group bodies;
  // '' for the top-level DAG → identical to node.id. The in-process emitter payloads
  // below stay raw (node.id) — live SSE/CLI consumers key off those. See #2090.
  const stepName = stepNamePrefix + node.id;
  const resumeIntent = sessionStart.intent;
  const session: AttemptSession = {
    resumeSessionId,
    resumeIntent,
    forkAtTurnId: sessionStart.forkAtTurnId,
    namedResumeSourceNodeId: isNodeContextResume(node.context) ? node.context.resume : undefined,
    checkpointSession,
  };
  const commandPrompt =
    node.source.kind === 'command'
      ? await loadNodeCommandPrompt(
          ctx,
          substituteLoopBodyText(node.source.name, ctx.loopBodyScopes),
          stepName
        )
      : undefined;
  const binding = await bindAgentNode(ctx, node, {
    stepName,
    provider,
    reserveBudget,
    resolvedModel,
    resolvedTier,
    resolvedEffort,
    resumeSessionId,
    resumeIntent,
    namedResumeSourceNodeId: session.namedResumeSourceNodeId,
    fork: sessionStart.fork,
    iteration,
    nodeContext,
  });
  const { execution, nodeMcp } = binding;
  const state = createAttemptState();

  const failAgentNode = (
    error: string,
    failureKind: NodeFailureKind,
    extras: { output?: string; providerFailure?: ProviderFailure; providerNotCalled?: boolean } = {}
  ): Promise<NodeExecutionResult> =>
    recordNodeState(
      { store: deps.store, logDir },
      finishNodeExecution(
        execution,
        {
          status: 'failed',
          error,
          failureKind,
          ...(extras.providerFailure !== undefined
            ? { providerFailure: extras.providerFailure }
            : {}),
        },
        {
          output: { text: extras.output ?? '' },
          tokens: state.tokens,
          tokensUnknown: state.tokensUnknown,
          costUsd: state.costUsd,
          costPartial: state.costReportMissing,
          stopReason: state.stopReason,
          numTurns: state.numTurns,
          resolvedModel: state.resolvedModel?.id,
          sessionId: state.sessionId,
          providerNotCalled: extras.providerNotCalled,
        }
      )
    );

  const prompt = loadAgentPrompt(ctx, node, stepName, commandPrompt, {
    listings,
  });
  if (!prompt.ok) {
    // The provider is bound but was never called, so the attempt records no spend rather
    // than unreported spend that would refuse a spend-limited run.
    const result = await failAgentNode(prompt.error, 'config', { providerNotCalled: true });
    if (prompt.notify) {
      await safeSendMessage(
        platform,
        conversationId,
        `Node '${node.id}' failed: ${recordedNodeError(result)}`,
        nodeContext
      );
    }
    return result;
  }

  // Per-node abort controller, for idle timeout, operator cutoff and cancellation.
  const abortController = new AbortController();
  const pc: AgentPassContext = {
    ctx,
    node,
    stepName,
    provider,
    capabilities: binding.capabilities,
    configuredMcpServers: nodeMcp.kind === 'load' ? nodeMcp.servers : new Set(),
    aiClient: binding.aiClient,
    queryOptions: {
      ...attemptQueryOptions(ctx, binding, nodeOptions, session, abortController),
      ...(checkout ? { onProcesses: checkout.onProcesses } : {}),
    },
    attemptEvents: createAttemptEventSequence(execution.attempt.id),
    nodeContext,
    streamingMode: platform.getStreamingMode(),
    abortController,
    idleTimeoutMs: node.idle_timeout ?? STEP_IDLE_TIMEOUT_MS,
    statusCheckAt: 0,
    activity: { at: 0 },
    nodeStartTime,
    earlierMiss: checkout?.missedFormat,
    staleResumeRetry: session.namedResumeSourceNodeId === undefined,
    recordSlotWait: slotWaitRecorder({
      store: deps.store,
      runId: workflowRun.id,
      stepName,
      nodeId: node.id,
      iteration,
    }),
    messenger: createAgentMessenger({
      store: deps.store,
      logDir,
      runId: workflowRun.id,
      stepName,
      attemptId: execution.attempt.id,
      provider,
      ...(iteration !== undefined ? { iteration } : {}),
      capabilities: binding.capabilities,
      policy: ctx.config.workflows,
    }),
  };

  const toolsError = await offerDeclaredTools(pc, node, execution);
  if (toolsError !== undefined) {
    return failAgentNode(toolsError, 'config', { providerNotCalled: true });
  }

  // A missing MCP config is the likely cause of whatever failed after the provider was called.
  const withMcpDiagnostic = (error: string): string =>
    nodeMcp.kind === 'missing' ? `${error}\n${nodeMcp.diagnostic}` : error;
  // A cancelled turn keeps the prose it streamed before the stop.
  const failTurn = (failure: TurnFailure): Promise<NodeExecutionResult> =>
    failure.failureKind === 'cancelled'
      ? failAgentNode(failure.error, 'cancelled', { output: state.outputText })
      : failAgentNode(withMcpDiagnostic(failure.error), failure.failureKind, {
          providerFailure: failure.providerFailure,
        });
  const verdict = await runAgentTurn(pc, state, withNotice(prompt.prompt, checkout?.notice()), {
    resumeSessionId: session.resumeSessionId,
    namedSource: session.namedResumeSourceNodeId !== undefined,
    continuesSource: session.resumeIntent === 'source-continuation',
  });
  if (verdict.kind !== 'accepted') return failTurn(verdict.failure);
  let result: NodeExecutionResult & { state: 'completed' };
  try {
    result = await completeTurn(pc, state, verdict, session);
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, nodeId: node.id }, 'dag_node_failed');
    return failAgentNode(withMcpDiagnostic(err.message), 'unknown');
  }
  const duration = Date.now() - nodeStartTime;
  getLog().info({ nodeId: node.id, durationMs: duration }, 'dag_node_completed');

  const { namedResumeSourceNodeId } = session;
  return recordNodeState(
    { store: deps.store, logDir },
    finishNodeExecution(
      execution,
      { status: 'completed' },
      {
        output: {
          text: result.output,
          structured: result.structuredOutput,
          declaredOutputPaths: result.declaredOutputPaths,
        },
        tokens: state.tokens,
        tokensUnknown: state.tokensUnknown,
        costUsd: state.costUsd,
        costPartial: state.costReportMissing,
        stopReason: state.stopReason,
        numTurns: state.numTurns,
        resolvedModel: state.resolvedModel?.id,
        sessionId: result.sessionId,
        sessionRecord: sessionStart.record,
        resumed: result.resumed,
        durationMs: duration,
        diagnostics: {
          ...execution.diagnostics,
          ...(node.output_type !== undefined ? { outputType: node.output_type } : {}),
          ...(namedResumeSourceNodeId !== undefined ? { sessionForked: !state.inPlace } : {}),
          ...(state.backgroundTasksIncomplete.length > 0
            ? { backgroundTasksIncomplete: state.backgroundTasksIncomplete }
            : {}),
        },
      }
    ),
    { resumed: result.resumed, turnId: state.turnId }
  );
}

/**
 * Add the node's `tools:` to the attempt's request. Returns why the node cannot start when
 * a tool's script cannot be resolved; an unreadable source is thrown for the run to recover.
 */
async function offerDeclaredTools(
  pc: AgentPassContext,
  node: AgentNode,
  execution: AgentBinding['execution']
): Promise<string | undefined> {
  if (!node.tools) return undefined;
  try {
    const tools = await createScriptTools(pc.ctx, node, execution);
    pc.queryOptions.nativeTools = [...(pc.queryOptions.nativeTools ?? []), ...tools];
    return undefined;
  } catch (error) {
    if (error instanceof RunSourceUnreadableError) throw error;
    return (error as Error).message;
  }
}

/**
 * How an agent node starts its session: its intent, and for a named resume, the point it
 * starts from and what the session it completes in records (`namedStart`).
 */
export interface SessionStart {
  intent: SessionResumeIntent;
  /** The turn the resumed session ended on for this node; a fork holds nothing after it. */
  forkAtTurnId?: string;
  fork?: ResumeFork;
  record?: NamedSessionRecord;
}

/** The session the attempt resumes, and what it must prove about the session it ends on. */
interface AttemptSession {
  resumeSessionId: string | undefined;
  resumeIntent: SessionResumeIntent;
  forkAtTurnId: string | undefined;
  /** The node named by `context: { resume }`, when this node resumes one. */
  namedResumeSourceNodeId: string | undefined;
  checkpointSession: SessionCheckpoint | undefined;
}

function attemptQueryOptions(
  ctx: RunLayersContext,
  { nodeMcp, nodeSkills, execution }: AgentBinding,
  nodeOptions: SendQueryOptions | undefined,
  { resumeSessionId, resumeIntent, forkAtTurnId }: AttemptSession,
  abortController: AbortController
): SendQueryOptions {
  const loadMcp = nodeMcp.kind === 'load' || nodeMcp.kind === 'missing';
  const declaredSkills = nodeSkills.names !== undefined;
  return {
    ...nodeOptions,
    env: { ...nodeOptions?.env, ...aiNodeEnvironment(ctx, execution) },
    ...(declaredSkills || loadMcp
      ? {
          nodeConfig: {
            ...nodeOptions?.nodeConfig,
            ...(declaredSkills ? { skills: nodeSkills.names } : {}),
            ...(loadMcp ? { mcp: nodeMcp.path } : {}),
          },
        }
      : {}),
    abortSignal: abortController.signal,
    ...attemptSessionRequest(resumeSessionId, resumeIntent, forkAtTurnId),
  };
}

/**
 * Completes an accepted turn: the structured payload becomes the output text, a batched reply
 * is flushed, a named resume proves its session, and the session is checkpointed.
 */
async function completeTurn(
  pc: AgentPassContext,
  state: AgentAttemptState,
  verdict: Extract<TurnVerdict, { kind: 'accepted' }>,
  session: AttemptSession
): Promise<NodeExecutionResult & { state: 'completed' }> {
  const { node } = pc;
  if (verdict.structured !== undefined) state.outputText = verdict.structured.text;

  if (pc.streamingMode === 'batch' && state.batchMessages.length > 0) {
    const batchContent =
      verdict.structured !== undefined ? state.outputText : state.batchMessages.join('\n\n');
    await safeSendMessage(pc.ctx.platform, pc.ctx.conversationId, batchContent, pc.nodeContext, {
      nodeText: { stepName: pc.stepName },
    });
  }

  if (session.namedResumeSourceNodeId !== undefined) {
    assertNamedSessionResumed(node.id, state, session, session.namedResumeSourceNodeId);
  }

  if (state.sessionId !== undefined) {
    await session.checkpointSession?.({
      sessionId: state.sessionId,
      turnId: state.turnId,
    });
  }

  // Capture the producer's declared field set so downstream `$node.output.field`
  // refs can tell a declared-optional-absent field ('') from a typo (throws).
  const declaredOutputPaths = declaredOutputPathsFromSchema(node.output_format);

  return {
    state: 'completed',
    output: state.outputText,
    sessionId: state.sessionId,
    costUsd: state.costUsd,
    ...(state.tokens !== undefined ? { tokens: state.tokens } : {}),
    // Any payload the provider returned, not only an `output_format` one, is transported
    // downstream; with `output_format` it is the validated payload.
    ...(state.structuredOutput !== undefined ? { structuredOutput: state.structuredOutput } : {}),
    ...(declaredOutputPaths !== undefined ? { declaredOutputPaths } : {}),
    ...(state.resumed !== undefined ? { resumed: state.resumed } : {}),
  };
}

function assertNamedSessionResumed(
  nodeId: string,
  state: AgentAttemptState,
  { resumeSessionId }: AttemptSession,
  sourceNodeId: string
): void {
  const newSessionId = state.sessionId;
  if (state.resumed !== true) {
    throw new Error(
      `Node '${nodeId}' could not resume the exact session from '${sourceNodeId}'. The provider reported that prior context was not restored.`
    );
  }
  if (newSessionId === undefined || newSessionId.trim() === '') {
    throw new Error(
      `Node '${nodeId}' resumed '${sourceNodeId}' but the provider returned no branch session ID.`
    );
  }
  // The accepted pass decides, not the attempt: a reask after an in-place pass is a fork.
  if (state.inPlace && newSessionId !== resumeSessionId) {
    throw new Error(
      `Node '${nodeId}' did not continue the session of '${sourceNodeId}' in place: the provider replaced the session ID.`
    );
  }
  if (!state.inPlace && newSessionId === resumeSessionId) {
    throw new Error(
      `Node '${nodeId}' did not create an immutable fork of '${sourceNodeId}': the provider reused the source session ID.`
    );
  }
}
