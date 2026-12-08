import { reportedCostUsd } from '@archon/provider-contract';
import type { DagNode, NodeOutput, AgentNode, ExecNode, WorkflowRun } from '../schemas';
import type { StepRetryConfig } from '../schemas/retry';
import {
  type RetryClass,
  retryClassOf,
  effectiveRetryMaxRetries,
  getRetryDelayMs,
} from '../executor-shared';
import { safeSendMessage } from '../platform-messages';
import type { NodeExecutionResult } from '../node-record-serialization';
import {
  admitRunBudgetAttempt,
  RunBudgetRefusedError,
  runBudgetWorkUnitEvent,
  settleRunBudgetAttempt,
} from '../run-budget';
import { persistNodeEvent } from '../node-event-write';
import type { IWorkflowPlatform, WorkflowDeps } from '../deps';
import type { RunLayersContext } from './run-context';
import {
  readRunStatusAtBoundary,
  shouldContinueStreamingForStatus,
  waitForNodeRetry,
} from './run-control';
import { sumTokenUsage } from './usage';
import { getLog } from './log';

/** Default DAG node retry for TRANSIENT errors */
export const DEFAULT_NODE_MAX_RETRIES = 2;

export const DEFAULT_NODE_RETRY_DELAY_MS = 3000;

/** Which failures a node's retry policy re-runs; `transient` when `retry.on_error` is absent. */
export type RetryOnError = NonNullable<StepRetryConfig['on_error']>;

/**
 * Whether a node's `on_error` selects this retry class. The one decision both the node
 * retry loop and a `loop:` iteration's retry read, so the two cannot disagree. `on_error`
 * is a ladder: `transient` selects the transient, rate-limit and capacity classes;
 * `schema_unmet` adds a final output that did not meet its schema; `all` adds `unknown`.
 * `fatal` is never selected.
 */
export function onErrorSelects(retryClass: RetryClass, onError: RetryOnError): boolean {
  switch (retryClass) {
    case 'fatal':
      return false;
    case 'transient':
    case 'rate_limited':
    case 'overloaded':
      return true;
    case 'schema_unmet':
      return onError !== 'transient';
    case 'unknown':
      return onError === 'all';
  }
}

/**
 * Get effective retry config for a DAG node.
 */
export function getEffectiveNodeRetryConfig(node: DagNode): {
  maxRetries: number;
  delayMs: number;
  onError: RetryOnError;
} {
  if ('retry' in node && node.retry) {
    return {
      maxRetries: node.retry.max_attempts,
      delayMs: node.retry.delay_ms ?? DEFAULT_NODE_RETRY_DELAY_MS,
      onError: node.retry.on_error ?? 'transient',
    };
  }
  return {
    maxRetries: DEFAULT_NODE_MAX_RETRIES,
    delayMs: DEFAULT_NODE_RETRY_DELAY_MS,
    onError: 'transient',
  };
}

/**
 * Retry config for a deterministic (bash/script) node.
 *
 * Same field mapping as {@link getEffectiveNodeRetryConfig}, but deterministic
 * nodes get NO default: an absent `retry:` block returns `undefined` (single
 * attempt) rather than the AI-node default of {@link DEFAULT_NODE_MAX_RETRIES}
 * transient retries. Retry is strictly opt-in so side-effectful scripts (deploys,
 * `gh` mutations, external CLIs) are never silently re-run on a transient-looking
 * failure. Delegates so the two configs can't derive the retry block differently.
 */
export function getExplicitNodeRetryConfig(
  node: DagNode
): ReturnType<typeof getEffectiveNodeRetryConfig> | undefined {
  return 'retry' in node && node.retry ? getEffectiveNodeRetryConfig(node) : undefined;
}

/**
 * The retry class of a failed node output that warrants another attempt, or
 * `undefined` when it does not.
 *
 * Shared by {@link runNodeRetryLoop} for every node type so the retry decision
 * cannot drift. The class comes from {@link retryClassOf}: the kind recorded where
 * the node failed decides, never its error text, and {@link onErrorSelects} decides
 * whether the node's `on_error` re-runs it. Fatal failures (credentials, quota and
 * spend windows, config errors, cancellation) are never retried.
 */
export function retryableFailureClass(
  output: NodeOutput,
  onError: RetryOnError
): RetryClass | undefined {
  // Only failed outputs carry `error` (discriminated union); a non-failed output
  // is never retried. Callers already guard on `state === 'failed'`, but narrow
  // here too so `output.error` type-checks and the helper is safe standalone.
  if (output.state !== 'failed') return undefined;
  // A producer that diagnosed its own output (an exec contract failure, #2453) says so
  // in the type: its stdout is deterministically wrong, so no class re-runs it.
  if (output.retryable === false) return undefined;
  const retryClass = retryClassOf(output.failureKind);
  return onErrorSelects(retryClass, onError) ? retryClass : undefined;
}

/**
 * Run one governed attempt under the run budget: admit and reserve a work unit, write
 * its durable record, run the attempt, then charge its spend. The executor reserves
 * after source preparation and before recording its attempt. Admission is synchronous
 * so parallel siblings cannot share the last unit.
 */
export async function runBudgetedAttempt(
  ctx: RunLayersContext,
  node: AgentNode | ExecNode,
  attempt: (reserve: () => Promise<void>) => Promise<NodeExecutionResult>
): Promise<NodeExecutionResult> {
  const ledger = ctx.runBudget;
  if (ledger === undefined) return attempt(async () => undefined);
  const path = ctx.stepNamePrefix + node.id;
  const reserve = async (): Promise<void> => {
    const refusal = admitRunBudgetAttempt(ledger, path);
    if (refusal !== undefined) throw new RunBudgetRefusedError(refusal);
    await persistNodeEvent(ctx.deps.store, runBudgetWorkUnitEvent(ctx.workflowRun.id, path));
  };
  const executionBefore = ctx.currentExecution;
  let result: NodeExecutionResult;
  try {
    result = await attempt(reserve);
  } catch (error) {
    // An agent attempt that started and then threw never reported its cost. One that
    // threw before starting made no provider call.
    if (node.kind === 'agent' && ctx.currentExecution !== executionBefore) {
      ledger.usage.costUnavailable ??= { path, reason: 'interrupted' };
    }
    throw error;
  }
  const settlement = settleRunBudgetAttempt(ledger, node.kind, path, result.execution);
  if (settlement !== undefined) throw new RunBudgetRefusedError(settlement);
  return result;
}

/**
 * Run a node executor with the shared retry loop: exponential backoff, FATAL
 * never retried, and a platform notification before each retry. Used by both the
 * AI-node path in `dispatchAgentNode` and {@link runDeterministicNodeWithRetry} so
 * the backoff math and user-facing wording are defined once and can't drift.
 * Usage is accumulated across failed attempts so a later success still reports all
 * paid work.
 *
 * Each attempt also writes its OWN terminal event carrying only that attempt's usage,
 * so the event log and this accumulated total agree rather than double-counting: two
 * attempts costing $0.02 then $0.03 leave two rows summing to $0.05, which is what this
 * returns. That is the "money burned" reading of a run's total — every attempt counts
 * (#2654 made failed rows contribute; see getDagResumeSnapshot for what that means).
 */
export async function runNodeRetryLoop(
  node: DagNode,
  platform: IWorkflowPlatform,
  conversationId: string,
  workflowRun: WorkflowRun,
  store: Pick<WorkflowDeps['store'], 'persistWorkflowEvent' | 'getWorkflowRunStatus'>,
  stepName: string,
  retryConfig: { maxRetries: number; delayMs: number; onError: RetryOnError },
  run: () => Promise<NodeExecutionResult>,
  iteration?: number
): Promise<NodeExecutionResult> {
  let output: NodeExecutionResult;
  let usage: Pick<NodeExecutionResult, 'costUsd' | 'costPartial' | 'tokens' | 'tokensUnknown'> = {
    tokensUnknown: false,
  };
  // Once a rate-limited failure is seen, the budget widens to RATE_LIMIT_MAX_RETRIES
  // for the rest of the loop (#2706): load-shedding windows are minutes-scale, so the
  // node's own short maxRetries would exhaust before the provider recovers.
  let sawRateLimit = false;
  let attempt = 0;
  while (true) {
    if (attempt > 0) {
      const status = await readRunStatusAtBoundary(store, workflowRun.id, stepName);
      if (!shouldContinueStreamingForStatus(status)) {
        output = {
          state: 'failed',
          output: '',
          error: `Workflow ${status ?? 'deleted'}`,
          failureKind: 'cancelled',
        };
        break;
      }
    }
    output = await run();
    usage = accumulateAttemptUsage(usage, output, node.id);
    if (output.state !== 'failed') break;

    const retryClass = retryableFailureClass(output, retryConfig.onError);
    if (retryClass === 'rate_limited') sawRateLimit = true;
    const effectiveMaxRetries = effectiveRetryMaxRetries(
      retryConfig.maxRetries,
      retryClass,
      sawRateLimit
    );
    if (retryClass === undefined || attempt >= effectiveMaxRetries) break;

    await scheduleRetry(retryClass, attempt, effectiveMaxRetries, output.error);
    attempt++;
  }
  output.costUsd = usage.costUsd;
  output.costPartial = usage.costPartial;
  output.tokens = usage.tokens;
  output.tokensUnknown = usage.tokensUnknown;
  return output;

  async function scheduleRetry(
    retryClass: RetryClass,
    attempt: number,
    effectiveMaxRetries: number,
    error: string
  ): Promise<void> {
    const delayMs = getRetryDelayMs(retryClass, attempt, retryConfig.delayMs);
    getLog().warn(
      {
        nodeId: node.id,
        attempt: attempt + 1,
        maxRetries: effectiveMaxRetries,
        retryClass,
        delayMs,
        error,
      },
      'dag_node_transient_retry'
    );

    const errorKind =
      retryClass === 'overloaded'
        ? 'provider capacity error'
        : retryClass === 'schema_unmet'
          ? 'output that did not meet its schema'
          : retryClass === 'unknown'
            ? 'error'
            : 'transient error';
    await safeSendMessage(
      platform,
      conversationId,
      `⚠️ Node \`${node.id}\` failed with ${errorKind} (attempt ${String(attempt + 1)}/${String(effectiveMaxRetries + 1)}). Retrying in ${String(Math.round(delayMs / 1000))}s...`,
      { workflowId: workflowRun.id, nodeName: node.id }
    );

    // Durable: the folds read this row as the node still running, so a schedule that
    // was acted on must not be missing from the record.
    await persistNodeEvent(store, {
      workflow_run_id: workflowRun.id,
      event_type: 'node_retry_scheduled',
      step_name: stepName,
      data: {
        nodeId: node.id,
        retry_class: retryClass,
        retry_attempt: attempt + 1,
        max_retries: effectiveMaxRetries,
        delay_ms: delayMs,
        ...(iteration !== undefined ? { iteration } : {}),
      },
    });
    await waitForNodeRetry(store, workflowRun.id, node.id, delayMs);
  }
}

function accumulateAttemptUsage(
  accumulated: Pick<NodeExecutionResult, 'costUsd' | 'costPartial' | 'tokens' | 'tokensUnknown'>,
  output: NodeExecutionResult,
  nodeId: string
): Pick<NodeExecutionResult, 'costUsd' | 'costPartial' | 'tokens' | 'tokensUnknown'> {
  // The attempt's producer already warned about or marked an invalid cost; here it adds nothing.
  const attemptCost = reportedCostUsd(output.costUsd);
  const costUsd =
    attemptCost === undefined ? accumulated.costUsd : (accumulated.costUsd ?? 0) + attemptCost;
  const tokensUnknown = accumulated.tokensUnknown === true || output.tokensUnknown === true;
  let tokens = accumulated.tokens;
  if (tokensUnknown) {
    tokens = undefined;
  } else if (output.tokens !== undefined) {
    tokens = sumTokenUsage([...(tokens !== undefined ? [tokens] : []), output.tokens], { nodeId });
  }
  return {
    costUsd,
    costPartial: accumulated.costPartial === true || output.costPartial === true,
    tokens,
    tokensUnknown,
  };
}

/**
 * Run a deterministic (bash/script) node with opt-in retry.
 *
 * Deterministic nodes get exactly one attempt unless they declare an explicit
 * `retry:` block. When they do, transient/all failures are retried via the shared
 * {@link runNodeRetryLoop} (same exponential-backoff + FATAL-never-retried
 * semantics as AI nodes). The single-attempt default is preserved so scripts with
 * side effects aren't silently re-executed (#2088).
 */
export async function runDeterministicNodeWithRetry(
  node: DagNode,
  platform: IWorkflowPlatform,
  conversationId: string,
  workflowRun: WorkflowRun,
  store: Pick<WorkflowDeps['store'], 'persistWorkflowEvent' | 'getWorkflowRunStatus'>,
  stepName: string,
  run: () => Promise<NodeExecutionResult>,
  iteration?: number
): Promise<NodeExecutionResult> {
  const retryConfig = getExplicitNodeRetryConfig(node);
  // No explicit retry: preserve the single-attempt deterministic-node default.
  if (!retryConfig) {
    return run();
  }
  return runNodeRetryLoop(
    node,
    platform,
    conversationId,
    workflowRun,
    store,
    stepName,
    retryConfig,
    run,
    iteration
  );
}
