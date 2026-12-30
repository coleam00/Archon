/**
 * How a DAG pass ends once its layers have run: the node-outcome tally, the failure and
 * usage-limit dispositions, the write-back gate, and the completion write.
 */
import type { RunEndedStarts, WorkflowDeps } from '../deps';
import type {
  NodeOutput,
  ResolvedWorkflow,
  RunCompletedOutcome,
  WorkflowRun,
  WorkflowUsageLimitWaitContext,
} from '../schemas';
import { SUBRUN_METADATA_KEYS, subrunSummaryMetadata } from '../schemas';
import { itemCompletion, keptAsksResult, type ItemCompletion } from './item-completion';
import { CHANGE_SIZE_METADATA_KEY } from '../schemas/change-size';
import {
  RESULT_COMMIT_METADATA_KEY,
  WORKTREE_DISPOSITION_METADATA_KEY,
  type WorktreeDisposition,
} from '../schemas/terminal-record';
import { readCompletingResult, sampleResultCommit } from '../run-result';
import { measureChangeSize, measureFailedChangeSize } from '../change-size';
import { getWorkflowEventEmitter } from '../event-emitter';
import { requireTerminalStatusWrite } from '../terminal-status-write';
import { failRun } from './fail-run';
import { rootOutputFields, type DeclaredOutputPaths, type JsonValue } from '../output-ref';
import { declaredOutcome, readCompletedOutcome, runEndedFacts } from '../completed-outcome';
import { readCompletedItemFacts, type CompletedItemFacts } from '../completed-asks';
import {
  asksCheckoutMetadata,
  type AsksCheckout,
  type SourceReceiptAcceptance,
} from '../schemas/resource-start';
import { refusedStartRetryable } from '../schemas/binding-refusal';
import { offBranchPhrase } from '../schemas/start-checkout';
import type { RunExitReason } from '../schemas/run-terminal-reason';
import { keepHandedOff } from './handed-off-worktree';
import { retentionWarningText, sendRetentionWarning, wouldBeLost } from './worktree-retention';
import { inspectStartCommand, retryLine } from '../start-commands';
import { readRunStatusAtBoundary } from './run-control';
import { packWakeTakesCheckout } from '../pack-graph';
import { logNotice, logWorkflowComplete, logWorkflowError, type WorkflowUsage } from '../logger';
import { isProviderLimit, rootFailures, type ProviderLimitFailure } from '../executor-shared';
import { safeSendMessage } from '../platform-messages';
import type { ContainerRunContext } from '../container-context';
import { randomUUID } from 'node:crypto';
import { getLog } from './log';
import type { RunLayersContext } from './run-context';
import { runContainerWriteBackGate } from './container-gate';
import { type ContainerPauseReceipt, statusAfterPauseFailure } from './pause';

/** What the terminal tally reads: the run's estate, and the outputs and usage its pass left. */
export type RunTerminalContext = Pick<
  RunLayersContext,
  | 'providerLimitDeadline'
  | 'deps'
  | 'platform'
  | 'conversationId'
  | 'cwd'
  | 'returnsCheckout'
  | 'config'
  | 'baseBranch'
  | 'workflowRun'
  | 'artifactsDir'
  | 'logDir'
  | 'execContext'
  | 'nodeOutputs'
  | 'totalCostUsd'
  | 'totalTokens'
> & {
  workflow: ResolvedWorkflow;
  containerCtx: ContainerRunContext | undefined;
  /** When this pass began (`Date.now()`); the completion write records its duration. */
  startedAt: number;
  /** Observe the merge of the run's item's change (`observeItemMerge`); never throws. */
  observeItemMerge: (() => Promise<void>) | undefined;
};

type NodeCounts = { completed: number; failed: number; skipped: number; total: number };

interface TerminalOutput {
  output: string | undefined;
  structuredOutput: unknown;
  declaredOutputPaths: DeclaredOutputPaths | undefined;
}

/**
 * Settle a pass whose layers ran to the end: fail it on node failures (or pause it on a
 * provider-limit wait), refuse completion at the write-back gate, fail it when it left its
 * worktree off its own branch, or complete it. Returns the run's terminal output, the summary
 * for the parent conversation and the `workflow:` re-entry path.
 */
export async function finishRun(
  ctx: RunTerminalContext
): Promise<string | undefined | ContainerPauseReceipt> {
  const { deps, workflow, workflowRun, nodeOutputs } = ctx;
  const nodeCounts = countNodeStates(nodeOutputs, workflow.nodes.length);
  const anyCompleted = nodeCounts.completed > 0;
  const anyFailed = nodeCounts.failed > 0;
  const runTranscriptUsage: WorkflowUsage = {
    ...(ctx.totalCostUsd !== undefined ? { cost_usd: ctx.totalCostUsd } : {}),
    ...(ctx.totalTokens !== undefined ? { tokens: ctx.totalTokens } : {}),
  };

  getLog().info(
    { nodeCount: workflow.nodes.length, anyCompleted, anyFailed },
    'dag_workflow_finished'
  );

  if (!anyCompleted || anyFailed) {
    await failOnNodeOutcome(ctx, nodeCounts, runTranscriptUsage);
    return;
  }

  // Check if status was changed externally (e.g. cancelled) before marking complete.
  if (await skipIfStatusChanged(deps, workflowRun, 'dag.skip_complete_status_changed')) return;

  // Container write-back (Phase C): all nodes succeeded — before completing, present
  // the overlay diff and (unless auto) pause at the write-back attention wait. The
  // engine raises that wait itself; it has no DAG node. On the FIRST arrival it either
  // pauses (approve policy, non-empty diff) or applies (auto) / skips (empty diff). On a
  // RESUME after the wait was answered, the DAG re-ran with every node skipped and lands
  // here again with `pending_writeback` set — it applies or discards and falls through
  // to completion. A pause receipt short-circuits after the suspension attempt; other
  // outcomes fall through to completeWorkflowRun. The result is read before write-back,
  // so a returns node that broke its declared outcome or asks fails the run before
  // anyone is asked to approve its changes.
  const returned = await readReturnedResult(ctx, runTranscriptUsage);
  if (returned === undefined) return;
  const { outcome } = returned;

  if (ctx.execContext.kind === 'container' && ctx.containerCtx) {
    const gate = await runContainerWriteBackGate(
      deps,
      ctx.platform,
      ctx.conversationId,
      workflowRun.id,
      ctx.containerCtx,
      ctx.execContext
    );
    if (typeof gate === 'object') return gate;
  }

  if (!(await checkEndedBranch(ctx, runTranscriptUsage))) return;
  // Before the starts are read and written: a stage the end starts, such as one that
  // decides from whether the item merged, must find a merge made outside `pr.merge`.
  await ctx.observeItemMerge?.();
  const handOffs = await readHandOffs(ctx, returned, runTranscriptUsage);
  if (handOffs === undefined) return;
  const { starts, asksCheckout, result } = handOffs;

  const terminal = selectTerminalOutput(workflow, workflowRun, nodeOutputs);
  const item = itemCompletion(ctx, returned, result, starts.unread);
  const written = await completeRun(
    ctx,
    nodeCounts,
    terminal,
    runTranscriptUsage,
    completionResult(returned, starts, item),
    asksCheckout,
    result,
    item !== undefined && 'stop' in item ? item.stop : undefined
  );
  await reportNoOutcome(ctx, outcome);
  // The receipts the write wrote, which include those it resolved for linked starts.
  await reportUnstartedStages(ctx, written.startReceipts);
  return terminal.output;
}

/** What the completing write records beside the status, or nothing when there is none. */
function completionResult(
  returned: ReturnedResult,
  starts: RunEndedStarts,
  item: ItemCompletion | undefined
): Parameters<WorkflowDeps['store']['completeWorkflowRun']>[3] {
  const result = {
    ...returned,
    ...(starts.receipts.length > 0 ? { startReceipts: starts.receipts } : {}),
    ...(starts.linked.length > 0 ? { linkedStarts: starts.linked } : {}),
    ...(item !== undefined && 'end' in item ? { end: item.end } : {}),
  };
  return Object.keys(result).length > 0 ? result : undefined;
}

/** What the run's returns node said the engine records with the completion. */
export type ReturnedResult = CompletedItemFacts & { outcome?: RunCompletedOutcome };

/**
 * The outcome, asks and waits the run completes with, or undefined when one is not of its
 * declared form and the run was failed naming the field: no outcome is written and no
 * ask or wait is opened.
 */
async function readReturnedResult(
  ctx: RunTerminalContext,
  runTranscriptUsage: WorkflowUsage
): Promise<ReturnedResult | undefined> {
  const { workflow, workflowRun, nodeOutputs } = ctx;
  const outcome = readCompletedOutcome(workflow, nodeOutputs);
  if (outcome.kind === 'invalid') {
    await failAtCompletion(ctx, outcome.error, runTranscriptUsage, 'dag.outcome_invalid_fail');
    return undefined;
  }
  const left = readCompletedItemFacts(workflow, workflowRun, nodeOutputs);
  if (left.kind === 'invalid') {
    await failAtCompletion(ctx, left.error, runTranscriptUsage, left.site);
    return undefined;
  }
  return { ...(outcome.kind === 'outcome' ? { outcome: outcome.outcome } : {}), ...left.facts };
}

/**
 * A workflow that declares an outcome but whose returns node did not complete (a `when:`
 * can skip it) completes with none, so nothing bound to its outcome starts; say so where
 * the run ends, since the completion alone does not show why no stage followed.
 */
async function reportNoOutcome(
  ctx: RunTerminalContext,
  outcome: RunCompletedOutcome | undefined
): Promise<void> {
  const { workflow, nodeOutputs } = ctx;
  if (outcome !== undefined || workflow.returns === undefined) return;
  if (declaredOutcome(workflow) === undefined) return;
  const why =
    nodeOutputs.get(workflow.returns)?.state === 'skipped' ? 'was skipped' : 'did not complete';
  await safeSendMessage(
    ctx.platform,
    ctx.conversationId,
    `\u2139\ufe0f Workflow '${workflow.name}' completed with no outcome: its returns node '${workflow.returns}' ${why}, so nothing bound to its outcome starts.`,
    { workflowId: ctx.workflowRun.id }
  );
}

/**
 * A binding that matched this end but could not start its stage (its result pointer did
 * not resolve, or the run left no checkout to take) is recorded on its receipt; say so
 * where the run ends, so the completion does not read as a hand-off that happened.
 */
async function reportUnstartedStages(
  ctx: RunTerminalContext,
  receipts: readonly SourceReceiptAcceptance[]
): Promise<void> {
  for (const accepted of receipts) {
    if (accepted.outcome === 'matched') continue;
    const receiptId = accepted.receipt.id;
    const startIds = await recordedStartIds(ctx, receiptId);
    // The retry is offered only on a refused binding that recorded its start.
    const retries = (accepted.evaluatedBindings ?? [])
      .filter(
        binding =>
          binding.status === 'rejected' && refusedStartRetryable(binding.intent, binding.refused)
      )
      .map(binding => {
        const { bindingId } = binding;
        return `; ${retryLine({ startId: startIds.get(bindingId), receiptId, bindingId }, binding.refused)}`;
      });
    await safeSendMessage(
      ctx.platform,
      ctx.conversationId,
      `\u26a0\ufe0f The next stage was not started: ${accepted.reason ?? 'its binding was rejected'}. Receipt ${receiptId} records it (${inspectStartCommand({ receiptId })})${retries.join('')}. To start it by hand, as after a fix to the trigger file: archon trigger fire --item <key>, or for one that takes this run's checkout (on.runEnded.checkout), which a fire refuses, run '${ctx.workflow.name}' again on the item in a worktree, and its end starts the stage.`,
      { workflowId: ctx.workflowRun.id }
    );
  }
}

/**
 * The ids of the starts receipt `receiptId` recorded, by binding. The message that names them says
 * the same without them, by the receipt, so a read that fails takes nothing else from it.
 */
async function recordedStartIds(
  { deps, workflowRun }: RunTerminalContext,
  receiptId: string
): Promise<Map<string, string | null>> {
  try {
    const receipt = await deps.store.getStartReceipt(receiptId);
    return new Map(receipt?.bindings.map(({ bindingId, startId }) => [bindingId, startId]));
  } catch (error) {
    getLog().warn(
      { err: error as Error, workflowRunId: workflowRun.id, receiptId },
      'dag.unstarted_stage_receipt_unreadable'
    );
    return new Map();
  }
}

/**
 * What this end hands on, read before the write that ends the run so it commits with it:
 * the run's result, the starts its outcome causes, and the checkout its asks hand an
 * asks-settled binding with `checkout`, or its waits a wake binding with `checkout` (read now,
 * so a start gets the commit this run ended on). A trigger file that does not read fails
 * nothing: the starts name it (`unread`) for the run's stop. Undefined when the result or the
 * triggers directory could not be read and the run was failed naming why.
 */
async function readHandOffs(
  ctx: RunTerminalContext,
  { outcome, asks, waits }: ReturnedResult,
  runTranscriptUsage: WorkflowUsage
): Promise<
  | {
      starts: RunEndedStarts;
      asksCheckout: AsksCheckout | undefined;
      result: JsonValue | undefined;
    }
  | undefined
> {
  const { deps, workflow, workflowRun } = ctx;
  const startsOnEnd = outcome !== undefined && deps.runEndedStarts !== undefined;
  try {
    const result =
      startsOnEnd || asks !== undefined || workflow.result?.summary !== undefined
        ? await readCompletingResult(deps.store, workflowRun, workflow.returns)
        : undefined;
    // Read with no outcome too: such an end starts nothing, but a trigger file that does not
    // read may still have bound the asks it leaves, and its stop says so.
    const starts = !deps.runEndedStarts
      ? { receipts: [], linked: [], unread: [] }
      : await deps.runEndedStarts(
          outcome === undefined
            ? { run: workflowRun }
            : runEndedFacts(workflow, workflowRun, outcome, result)
        );
    // Only for a wake its pack declares that takes the checkout for one of these waits.
    const waitsHandOn = packWakeTakesCheckout(
      workflow,
      (waits ?? []).map(wait => wait.event)
    );
    const asksCheckout =
      asks?.length || waitsHandOn
        ? await deps.asksCheckout?.(workflowRun, { waits: waitsHandOn })
        : undefined;
    return { starts, asksCheckout, result };
  } catch (error) {
    await failAtCompletion(
      ctx,
      `Workflow '${workflow.name}' completed, but its result or triggers could not be read: ${(error as Error).message}. Fix what it names, then resume the run.`,
      runTranscriptUsage,
      'dag.completion_triggers_fail'
    );
    return undefined;
  }
}

/**
 * Whether a run that may have changed its checkout ended on its own branch; false when it did
 * not and the run was failed naming both, before anything is handed on, so the failure is this
 * run's and not the next stage's refused start. Nothing is moved. Checked again on a resume.
 */
async function checkEndedBranch(ctx: RunTerminalContext, usage: WorkflowUsage): Promise<boolean> {
  const { deps, workflow, workflowRun } = ctx;
  if (workflow.mutates_checkout === false || !deps.endedOffBranch) return true;
  // Only a known mismatch fails: the next start's hand-off refuses an unreadable checkout.
  const off = await deps.endedOffBranch(workflowRun).catch((err: unknown) => {
    getLog().warn({ err, workflowRunId: workflowRun.id }, 'dag.completion_branch_unread');
    return undefined;
  });
  if (!off) return true;
  await failAtCompletion(
    ctx,
    `Workflow '${workflow.name}' ended, and its worktree ${offBranchPhrase(off)}. Nothing was moved: put the work on '${off.branch}', switch the worktree at '${off.path}' back to it, then resume the run.`,
    usage,
    'dag.completion_off_branch_fail',
    'checkout_off_branch'
  );
  return false;
}

/**
 * Fail a run whose nodes all completed but that cannot complete: its returns node broke its
 * declared outcome, it ended off its branch, or its result or triggers could not be read.
 */
async function failAtCompletion(
  ctx: RunTerminalContext,
  failMsg: string,
  runTranscriptUsage: WorkflowUsage,
  site: string,
  exitReason: RunExitReason = 'node_error'
): Promise<void> {
  const { deps, platform, conversationId, workflow, workflowRun, logDir } = ctx;
  await logWorkflowError(logDir, workflowRun.id, failMsg, runTranscriptUsage).catch(
    (logErr: Error) => {
      getLog().error(
        { err: logErr, workflowRunId: workflowRun.id },
        'dag.workflow_error_log_write_failed'
      );
    }
  );
  await safeSendMessage(platform, conversationId, `\u274c ${failMsg}`, {
    workflowId: workflowRun.id,
  });
  await failRun(deps, workflowRun, workflow.name, failMsg, exitReason, site, {
    failedWorkflow: workflow,
  });
}

function countNodeStates(nodeOutputs: ReadonlyMap<string, NodeOutput>, total: number): NodeCounts {
  const nodeCounts = { completed: 0, failed: 0, skipped: 0, total };
  for (const o of nodeOutputs.values()) {
    if (o.state === 'completed') nodeCounts.completed++;
    else if (o.state === 'failed') nodeCounts.failed++;
    else if (o.state === 'skipped') nodeCounts.skipped++;
  }
  return nodeCounts;
}

/** Fail a pass that completed no node or had a node fail, unless it waits on a provider limit. */
async function failOnNodeOutcome(
  ctx: RunTerminalContext,
  nodeCounts: NodeCounts,
  runTranscriptUsage: WorkflowUsage
): Promise<void> {
  const { deps, platform, conversationId, workflow, workflowRun, logDir, nodeOutputs } = ctx;
  const noneCompleted = nodeCounts.completed === 0;
  const anyFailed = nodeCounts.failed > 0;
  if (await skipIfStatusChanged(deps, workflowRun, 'dag.skip_fail_status_changed')) return;
  if ((!noneCompleted || anyFailed) && (await pauseForUsageLimit(ctx))) return;

  const failMsg = noneCompleted
    ? noSuccessfulNodesMessage(workflow.name, nodeOutputs, nodeCounts.skipped)
    : partialFailureMessage(workflow.name, nodeOutputs);
  // The message sent when nothing completed leaves the errors out; the run records them, so
  // `workflow get` and a parent run read why it failed.
  const recordedError =
    noneCompleted && anyFailed
      ? `DAG workflow '${workflow.name}' failed: ${failedNodeErrors(nodeOutputs)}`
      : failMsg;
  await logWorkflowError(logDir, workflowRun.id, failMsg, runTranscriptUsage).catch(
    (logErr: Error) => {
      getLog().error(
        { err: logErr, workflowRunId: workflowRun.id },
        'dag.workflow_error_log_write_failed'
      );
    }
  );
  await safeSendMessage(platform, conversationId, `\u274c ${failMsg}`, {
    workflowId: workflowRun.id,
  });
  const changeSize = await measureFailedChangeSize(workflowRun, ctx, ctx.execContext);
  await failRun(
    deps,
    workflowRun,
    workflow.name,
    failMsg,
    // A first-node failure completes nothing, but it is still a node failure.
    noneCompleted && !anyFailed ? 'no_nodes_completed' : 'node_error',
    noneCompleted ? 'dag.no_nodes_completed_fail' : 'dag.node_failure_fail',
    { changeSize, failedWorkflow: workflow, recordedError }
  );
}

function noSuccessfulNodesMessage(
  workflowName: string,
  nodeOutputs: ReadonlyMap<string, NodeOutput>,
  skipped: number
): string {
  const failedNodes: string[] = [];
  for (const [nodeId, output] of nodeOutputs) {
    if (output.state === 'failed') failedNodes.push(`${nodeId}${kindSuffix(output)}`);
  }
  return failedNodes.length > 0
    ? `DAG workflow '${workflowName}' failed: node${failedNodes.length > 1 ? 's' : ''} ${failedNodes.join(', ')} failed. ` +
        `${skipped} downstream node${skipped !== 1 ? 's were' : ' was'} skipped.`
    : `DAG workflow '${workflowName}' completed with no successful nodes. ` +
        'Check node conditions, trigger rules, and upstream failures.';
}

/** A failed node's recorded kind, the name a `retry.on_error` policy targets, as ` (kind)`. */
function kindSuffix(output: NodeOutput): string {
  return output.state === 'failed' && output.failureKind !== undefined
    ? ` (${output.failureKind})`
    : '';
}

function partialFailureMessage(
  workflowName: string,
  nodeOutputs: ReadonlyMap<string, NodeOutput>
): string {
  return `DAG workflow '${workflowName}' completed with failures: ${failedNodeErrors(nodeOutputs)}`;
}

/** Every failed node with its kind and whole error, as `'id' (kind): error; ...`. */
function failedNodeErrors(nodeOutputs: ReadonlyMap<string, NodeOutput>): string {
  return [...nodeOutputs]
    .flatMap(([id, output]) =>
      output.state === 'failed' ? [`'${id}'${kindSuffix(output)}: ${output.error}`] : []
    )
    .join('; ');
}

/**
 * Terminal output (the run's "summary"). Computed BEFORE completeWorkflowRun so a
 * sub-run can persist it into its own metadata: a `workflow:` parent re-reads it from
 * there on auto-resume (the child's executeWorkflow return value is discarded across the
 * human gate).
 *
 * #2470: when a CHILD run's workflow declares `returns:`, its terminal output is THAT
 * node's output — even a non-sink — instead of the positional first-sink scan. Gated on
 * parent_run_id: a top-level run's summary stays the sink-scan chat/CLI affordance, not a
 * caller contract. A `returns` node that didn't complete / produced blank output threads
 * '' with a WARN and does NOT fall through to the sink scan (that would resurrect the
 * positional accident under a new name). The loop_group per-iteration terminal scan
 * (~executeLoopGroupNode) is byte-identical and DELIBERATELY unchanged — its result is
 * the iteration's, never a caller's.
 */
function selectTerminalOutput(
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun,
  nodeOutputs: ReadonlyMap<string, NodeOutput>
): TerminalOutput {
  if (workflow.returns !== undefined && workflowRun.parent_run_id) {
    const selected = nodeOutputs.get(workflow.returns);
    if (selected?.state === 'completed' && selected.output.trim().length > 0) {
      return terminalOutputFromNode(selected);
    }
    getLog().warn(
      { workflowRunId: workflowRun.id, returns: workflow.returns },
      'workflow.returns_node_blank_output'
    );
    return { output: '', structuredOutput: undefined, declaredOutputPaths: undefined };
  }
  const terminalSink = workflow.plan.sinks
    .map(nodeId => nodeOutputs.get(nodeId))
    .find(output => output?.state === 'completed' && output.output.trim().length > 0);
  return terminalOutputFromNode(terminalSink);
}

function terminalOutputFromNode(node: NodeOutput | undefined): TerminalOutput {
  // Use the node's resolved contract, including fixed wait schemas and persisted
  // resume projections, rather than reconstructing it from the workflow definition.
  return {
    output: node?.output,
    structuredOutput:
      node !== undefined && 'structuredOutput' in node ? node.structuredOutput : undefined,
    declaredOutputPaths: node?.state === 'completed' ? node.declaredOutputPaths : undefined,
  };
}

async function completeRun(
  ctx: RunTerminalContext,
  nodeCounts: NodeCounts,
  terminal: TerminalOutput,
  runTranscriptUsage: WorkflowUsage,
  result: Parameters<WorkflowDeps['store']['completeWorkflowRun']>[3],
  asksCheckout: AsksCheckout | undefined,
  returnedValue: JsonValue | undefined,
  stopped: Record<string, unknown> | undefined
): ReturnType<WorkflowDeps['store']['completeWorkflowRun']> {
  const { deps, workflow, workflowRun, logDir } = ctx;
  const duration = Date.now() - ctx.startedAt;

  // Record completion, then emit it. A reader of the live event re-reads the run for its
  // outcome, which lands only in the completion write (#5660), so the event follows the
  // write. It is still emitted when the write throws, as it was before the write could
  // throw. Terminal telemetry is reported by the run store after the write commits.
  await logWorkflowComplete(logDir, workflowRun.id, runTranscriptUsage);

  const assessed = await assessCompletedWorktree(deps, workflowRun);
  const { completedRun } = assessed;
  const worktreeDisposition = keepHandedOff(
    assessed.worktreeDisposition,
    workflowRun,
    result,
    asksCheckout
  );
  const keptPath = completedRun.working_path ?? '(unknown path)';
  const retainedWhy =
    worktreeDisposition?.disposition === 'retained' ? wouldBeLost(worktreeDisposition) : undefined;
  // Record a retained worktree's notice in the transcript before the terminal status
  // write commits, so `workflow run` and `workflow logs --follow` read it before
  // `status === 'completed'` ends the follow.
  if (retainedWhy) {
    await logNotice(logDir, workflowRun.id, retentionWarningText(keptPath, retainedWhy));
  }
  const { resultCommit, endCommit } = await sampleResultCommit(ctx, workflowRun.id);
  const changeSize = await measureChangeSize(workflowRun, ctx, endCommit);

  let written: Awaited<ReturnType<WorkflowDeps['store']['completeWorkflowRun']>>;
  try {
    written = await requireTerminalStatusWrite(
      deps.store.completeWorkflowRun(
        workflowRun.id,
        { duration_ms: duration },
        {
          node_counts: nodeCounts,
          // Cost and token totals are NOT written here — `persistRunUsage` already wrote
          // them at the run tail, before this branch was chosen (#2469). Keeping a second
          // copy here would be two writers of the same three keys, free to drift.
          // A sub-run persists its terminal summary so the parent can thread it as
          // `$<node>.output` on re-entry. Gated on parent_run_id to bound metadata
          // growth to child runs only (top-level runs return the summary directly).
          // `summary_value` is the additive logical sibling (#2637): old binaries keep
          // reading `summary`, new parents prefer the typed value when present. A null
          // value is written as a marker instead, because the merge drops a null key.
          ...(workflowRun.parent_run_id && terminal.output ? { summary: terminal.output } : {}),
          ...(workflowRun.parent_run_id &&
          terminal.output &&
          terminal.structuredOutput !== undefined
            ? subrunSummaryMetadata(terminal.structuredOutput)
            : {}),
          // The callee-owned field contract (#2453). Gated on the same terminal output as
          // the two keys above, so a blank/incomplete `returns:` node stamps no contract
          // at all rather than one nothing satisfies. `summary_declared_fields` is derived
          // from the paths and still written for older binaries, which read only it.
          ...(workflowRun.parent_run_id &&
          terminal.output &&
          terminal.declaredOutputPaths !== undefined
            ? {
                [SUBRUN_METADATA_KEYS.summaryDeclaredOutputPaths]: terminal.declaredOutputPaths,
                [SUBRUN_METADATA_KEYS.summaryDeclaredFields]: rootOutputFields(
                  terminal.declaredOutputPaths
                ),
              }
            : {}),
          ...(worktreeDisposition
            ? { [WORKTREE_DISPOSITION_METADATA_KEY]: worktreeDisposition }
            : {}),
          [RESULT_COMMIT_METADATA_KEY]: resultCommit,
          // Written even when absent, so a size an earlier failed pass left does not stay.
          [CHANGE_SIZE_METADATA_KEY]: changeSize,
          // An asks-settled binding reads the result when the asks settle, by then from
          // the row alone. Gated on the asks a top-level run declares, like the asks.
          ...keptAsksResult(result, returnedValue),
          ...(asksCheckout === undefined ? {} : asksCheckoutMetadata(asksCheckout)),
          ...stopped,
        },
        // The one write of the run's outcome (#5660): it lands with the completed status,
        // so no reader sees an outcome on a run that has not ended. The starts the end
        // causes and the asks the run leaves land in the same write.
        result
      ),
      { workflowRunId: workflowRun.id, site: 'dag_db_complete_failed' }
    );
  } finally {
    const emitter = getWorkflowEventEmitter();
    emitter.emit({
      type: 'workflow_completed',
      runId: workflowRun.id,
      workflowName: workflow.name,
      duration,
    });
    emitter.unregisterRun(workflowRun.id);
  }

  // The terminal record already carries the decision. Removing the checkout is cleanup
  // of terminal data, so a refusal or failure leaves it in place, the run completed, and
  // the run's output says what was kept.
  if (worktreeDisposition?.disposition === 'release') {
    try {
      await deps.completedRunWorktree?.release(completedRun);
      getLog().info({ workflowRunId: workflowRun.id }, 'workflow.completed_worktree_released');
    } catch (err) {
      getLog().warn(
        { err, workflowRunId: workflowRun.id },
        'workflow.completed_worktree_release_failed'
      );
      const why = `removing it failed (${(err as Error).message})`;
      await logNotice(logDir, workflowRun.id, retentionWarningText(keptPath, why));
      await sendRetentionWarning(ctx, keptPath, why);
    }
  } else if (retainedWhy) {
    await sendRetentionWarning(ctx, keptPath, retainedWhy);
  }
  return written;
}

/**
 * The wait a failed pass takes instead of failing, when every failed node with no failure
 * upstream of it ({@link rootFailures}) either hit a provider usage limit whose reset the provider
 * reported, or hit a rate limit that outlasted its retries (deadline: its reported reset
 * when still ahead, else a jittered backoff). The run cannot progress before the last of
 * those deadlines, so it waits for it if it is still ahead. An expired usage reset does not prevent waiting
 * for another node's later deadline: continuation retries both failed nodes. Any other
 * failure, a usage limit without a reported reset, no deadline still ahead,
 * `autoResumeOnQuotaReset: false`, or a container run (the continuation host does not
 * continue one) leaves the run to fail. Only the typed class says a limit is hit; the
 * error text never does.
 */
async function usageLimitWait(
  ctx: RunTerminalContext
): Promise<
  { wait: WorkflowUsageLimitWaitContext; cause: ProviderLimitFailure['class'] } | undefined
> {
  const { deps, workflowRun, config, execContext } = ctx;
  const skip = async (
    nodeId: string,
    reason: 'reset_unavailable' | 'disabled' | 'reset_passed' | 'container_unsupported'
  ): Promise<undefined> => {
    await deps.store.createWorkflowEvent({
      workflow_run_id: workflowRun.id,
      event_type: 'quota_resume_skipped',
      step_name: nodeId,
      data: { reason },
    });
    return undefined;
  };
  const now = Date.now();
  let latest:
    | { nodeId: string; resumeAt: number; cause: ProviderLimitFailure['class'] }
    | undefined;
  for (const { nodeId, output } of rootFailures(ctx.workflow.nodes, ctx.nodeOutputs)) {
    const failure = output.providerFailure;
    if (!isProviderLimit(failure)) return undefined;
    const resumeAt = ctx.providerLimitDeadline(failure, now);
    if (resumeAt === undefined) return skip(nodeId, 'reset_unavailable');
    if (latest === undefined || resumeAt > latest.resumeAt)
      latest = { nodeId, resumeAt, cause: failure.class };
  }
  if (latest === undefined) return undefined;
  if (config.workflows?.autoResumeOnQuotaReset === false) return skip(latest.nodeId, 'disabled');
  if (latest.resumeAt <= now) return skip(latest.nodeId, 'reset_passed');
  if (execContext.kind === 'container') return skip(latest.nodeId, 'container_unsupported');
  return {
    wait: {
      owner: 'node',
      nodeId: latest.nodeId,
      kind: 'quota',
      pauseId: randomUUID(),
      waitingSince: new Date(now).toISOString(),
      resumeAt: new Date(latest.resumeAt).toISOString(),
    },
    cause: latest.cause,
  };
}

/** Pause the run on a provider-limit wait. False when the pass must fail instead. */
async function pauseForUsageLimit(ctx: RunTerminalContext): Promise<boolean> {
  const { deps, workflowRun, workflow, platform, conversationId } = ctx;
  const limit = await usageLimitWait(ctx);
  if (limit === undefined) return false;
  const { wait, cause } = limit;
  try {
    await deps.store.pauseWorkflowRunForWait(workflowRun.id, wait, {
      kind: 'started',
      stepName: wait.nodeId,
    });
  } catch (pauseError) {
    // A run cancelled or paused meanwhile keeps that status, exactly as the failure
    // branches below leave it.
    const status = await statusAfterPauseFailure(deps.store, workflowRun.id, pauseError);
    if (status === 'running') throw pauseError;
    getLog().warn({ workflowRunId: workflowRun.id }, 'dag.usage_limit_wait_status_changed');
    return true;
  }
  getLog().info(
    { workflowRunId: workflowRun.id, nodeId: wait.nodeId, resumeAt: wait.resumeAt, cause },
    'dag.usage_limit_wait_started'
  );
  await safeSendMessage(
    platform,
    conversationId,
    cause === 'rate_limited'
      ? `⏸️ Workflow '${workflow.name}' hit a provider rate limit at node '${wait.nodeId}' ` +
          `and ran out of retries. It tries again at ${wait.resumeAt}; resume it to try ` +
          'sooner, or abandon it to stop it.'
      : `⏸️ Workflow '${workflow.name}' hit a provider usage limit at node '${wait.nodeId}'. ` +
          `It waits until the limit resets at ${wait.resumeAt}, then continues.`,
    { workflowId: workflowRun.id }
  );
  return true;
}

/**
 * Bail out of the final completion/failure write if the run was transitioned
 * externally. Strict `!== 'running'` check is correct here because we don't
 * want to mark a paused run as complete — the wait is still live.
 *
 * Emitter unregister is conditional: terminal states (cancelled / deleted /
 * completed / failed) unregister to release subscription resources, but
 * `paused` keeps the emitter registered so SSE stays connected while the
 * wait awaits its answer or event — crucial for resume observability.
 */
export async function skipIfStatusChanged(
  deps: WorkflowDeps,
  workflowRun: WorkflowRun,
  logEvent: string
): Promise<boolean> {
  const status = await readRunStatusAtBoundary(
    deps.store,
    workflowRun.id,
    workflowRun.workflow_name
  );
  if (status === 'running') return false;
  getLog().info({ workflowRunId: workflowRun.id, status: status ?? 'deleted' }, logEvent);
  if (status !== 'paused') {
    getWorkflowEventEmitter().unregisterRun(workflowRun.id);
  }
  return true;
}

/**
 * Decide what happens to a completed run's worktree. The check is optional cleanup, so a
 * failure leaves the disposition unset and never blocks the completion write.
 */
async function assessCompletedWorktree(
  deps: WorkflowDeps,
  workflowRun: WorkflowRun
): Promise<{ completedRun: WorkflowRun; worktreeDisposition?: WorktreeDisposition | null }> {
  if (!deps.completedRunWorktree) return { completedRun: workflowRun };
  try {
    // Read fresh: a pre-created run's `owned_worktree` proof is stamped on the row after
    // this object was loaded.
    const completedRun = (await deps.store.getWorkflowRun(workflowRun.id)) ?? workflowRun;
    return {
      completedRun,
      worktreeDisposition: await deps.completedRunWorktree.assess(completedRun),
    };
  } catch (err) {
    getLog().warn(
      { err, workflowRunId: workflowRun.id },
      'workflow.completed_worktree_assess_failed'
    );
    return { completedRun: workflowRun };
  }
}
