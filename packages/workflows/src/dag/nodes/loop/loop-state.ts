import type {
  IAgentProvider,
  ProviderCapabilities,
  ProviderFailure,
  ResolvedModel,
  SendQueryOptions,
  TokenUsage,
} from '@archon/provider-contract';
import { finishNodeExecution, observeExecutionSpend } from '../../../node-execution';
import {
  serializeDeferredNodeUsage,
  type NodeExecutionResult,
} from '../../../node-record-serialization';
import type { NodeExecutionRecord, NodeFailureKind } from '../../../schemas/node-execution';
import { persistNodeEvent, recordNodeState } from '../../../node-event-write';
import type { LoopNode } from '../../../schemas';
import type { AttemptEventSequence } from '../../../provider-events';
import type { getEffectiveNodeRetryConfig } from '../../retry';
import { getLog } from '../../log';
import type { SavedLoopCheckpoint } from '../../loop-checkpoint';
import type { RunLayersContext, SessionCheckpoint } from '../../run-context';

/** What one loop node execution holds fixed across its iterations. */
export interface LoopRun {
  ctx: RunLayersContext;
  node: LoopNode;
  /** Namespaced persisted step_name ('' prefix → node.id at top level, #2090). */
  stepName: string;
  msgContext: { workflowId: string; nodeName: string };
  workflowProvider: string;
  resolvedOptions: SendQueryOptions | undefined;
  aiClient: IAgentProvider;
  capabilities: ProviderCapabilities;
  iterationEnv: Record<string, string>;
  /** Iterations share the loop's attempt, so they share its provider-event sequence. */
  attemptEvents: AttemptEventSequence;
  promptTemplate: string;
  retryConfig: ReturnType<typeof getEffectiveNodeRetryConfig>;
  checkpointSession: SessionCheckpoint | undefined;
  /** When run activity was last written; every iteration's turn shares it. */
  activity: { at: number };
}

/** What a loop node accumulates across iterations; its failure and completion records read it. */
export interface LoopState {
  execution: NodeExecutionRecord;
  lastStartedIteration: number;
  /** Whether this invocation dispatched a call. */
  providerCalled: boolean;
  sessionId: string | undefined;
  stopReason: string | undefined;
  numTurns: number | undefined;
  /**
   * Concrete model the provider resolved to (#2314). Last-seen wins, like stopReason:
   * every iteration runs on the same resolved provider and model, so the final
   * iteration's report is the node's report.
   */
  resolvedModel: ResolvedModel | undefined;
  costUsd: number | undefined;
  /** Every consumed attempt and result reported finite nonnegative cost. */
  costKnown: boolean;
  tokens: TokenUsage | undefined;
  tokensUnknown: boolean;
  /**
   * The previous iteration's output: $LOOP_PREV_OUTPUT, until_bash's LOOP_PREV_OUTPUT and,
   * after the loop ends, the node's output.
   */
  lastOutput: string;
  lastStructuredOutput: unknown;
  /**
   * Union of task ids still live when ANY iteration's stream ended abnormally
   * (idle timeout / operator cutoff / subprocess death) — #2083. Union rather than last-iteration:
   * a mid-loop iteration that lost its background tasks may have produced
   * incomplete artifacts even when a later iteration finishes cleanly and
   * signals completion — last-iteration-only reporting would hide that.
   * Recorded on the node_completed event so an incomplete node never
   * masquerades as a clean success (mirrors the AI-node path in
   * executeAgentNode).
   */
  backgroundTasksIncomplete: Set<string>;
}

export interface LoopFailureExtras {
  failureKind: NodeFailureKind;
  providerFailure?: ProviderFailure;
  output?: string;
  costUsd?: number;
  tokens?: TokenUsage;
  tokensUnknown?: boolean;
  loopIterations?: number;
  data?: Pick<
    NonNullable<NodeExecutionRecord['diagnostics']>,
    'command' | 'iteration' | 'status' | 'maxIterations'
  >;
}

/** The loop's failed execution record, with the spend it has consumed so far. */
export function loopFailureRecord(
  state: LoopState,
  error: string,
  extras: LoopFailureExtras
): NodeExecutionRecord {
  const { execution } = state;
  return finishNodeExecution(
    execution,
    {
      status: 'failed',
      error,
      failureKind: extras.failureKind,
      ...(extras.providerFailure !== undefined ? { providerFailure: extras.providerFailure } : {}),
    },
    {
      output: { text: extras.output ?? '' },
      tokens: extras.tokens,
      tokensUnknown:
        (execution.spend.tokens.source === 'unavailable' &&
          execution.spend.tokens.reason === 'incomplete') ||
        extras.tokensUnknown,
      costUsd: extras.costUsd,
      costPartial: !state.costKnown,
      stopReason: state.stopReason,
      numTurns: state.numTurns,
      resolvedModel: state.resolvedModel?.id,
      sessionId: state.sessionId,
      providerNotCalled: !state.providerCalled,
      diagnostics: { ...extras.data, loopIterations: extras.loopIterations },
    }
  );
}

export async function failLoopNode(
  ctx: RunLayersContext,
  nodeId: string,
  state: LoopState,
  error: string,
  extras: LoopFailureExtras
): Promise<NodeExecutionResult> {
  getLog().error({ nodeId, error, ...extras.data }, 'loop_node.failed');
  return recordNodeState(
    { store: ctx.deps.store, logDir: ctx.logDir },
    loopFailureRecord(state, error, extras)
  );
}

/**
 * Keep the spend of a loop that stops without a terminal row, as a usage-only row
 * (`node_deferred_usage`), which never changes the node's state. A loop interrupted by a
 * failed status read, one stopped during an iteration's retry backoff, and one an operator
 * paused end this way: the node stays unresolved, as an agent node between attempts does.
 */
export async function preserveInterruptedLoopUsage(run: LoopRun, state: LoopState): Promise<void> {
  const { ctx } = run;
  try {
    await persistNodeEvent(
      ctx.deps.store,
      serializeDeferredNodeUsage({
        ...state.execution,
        spend: observeExecutionSpend(state.execution.spend, {
          ...loopSpend(state),
          tokensUnknown: state.tokensUnknown,
          costPartial: !state.costKnown,
        }),
      })
    );
  } catch (usageError) {
    getLog().error(
      { err: usageError, workflowRunId: ctx.workflowRun.id, nodeId: run.node.id },
      'loop_node.interrupted_usage_write_failed'
    );
  }
}

/**
 * Stop the loop before round `nextIteration` for an operator's pause. The spend row goes
 * first: a suspended row's own spend is never counted, so a crash between the two loses none.
 */
export async function suspendLoop(
  run: LoopRun,
  state: LoopState,
  nextIteration: number
): Promise<NodeExecutionResult> {
  await preserveInterruptedLoopUsage(run, state);
  const { sessionId } = state;
  return recordNodeState(
    { store: run.ctx.deps.store, logDir: run.ctx.logDir },
    finishNodeExecution(
      state.execution,
      { status: 'suspended', point: 'iteration' },
      {
        output: { text: state.lastOutput, structured: state.lastStructuredOutput },
        ...loopSpend(state),
        costPartial: !state.costKnown,
        diagnostics: {
          loopIterations: nextIteration - 1,
          ...(state.backgroundTasksIncomplete.size > 0
            ? { backgroundTasksIncomplete: [...state.backgroundTasksIncomplete] }
            : {}),
        },
        loopCheckpoint: {
          nextIteration,
          ...(sessionId !== undefined
            ? { session: { sessionId, provider: run.workflowProvider } }
            : {}),
        },
      }
    )
  );
}

/**
 * Put back what the finished rounds left for the next one. Their spend stays in the row
 * {@link suspendLoop} wrote, so the resumed loop reports only its own. A session of another
 * provider is not continued.
 */
export function restoreCheckpoint(
  state: LoopState,
  { record, session, nextIteration }: SavedLoopCheckpoint,
  provider: string
): void {
  state.lastStartedIteration = nextIteration - 1;
  state.lastOutput = record.node_output ?? '';
  state.lastStructuredOutput = record.structured_output;
  state.backgroundTasksIncomplete = new Set(record.background_tasks_incomplete);
  if (session?.provider === provider) state.sessionId = session.sessionId;
}

/** The usage the loop has consumed so far, as a failure record reports it. */
export function loopSpend(
  state: LoopState
): Pick<LoopFailureExtras, 'costUsd' | 'tokens' | 'tokensUnknown'> {
  return {
    costUsd: state.costUsd,
    ...(state.tokens !== undefined ? { tokens: state.tokens } : {}),
    ...(state.tokensUnknown ? { tokensUnknown: true } : {}),
  };
}

export function logIterationEventError(nodeId: string, err: Error, iteration: number): void {
  getLog().error({ err, nodeId, iteration }, 'loop_node.iteration_event_failed');
}
