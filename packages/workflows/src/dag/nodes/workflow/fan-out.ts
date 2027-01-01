import { isWorkflowExecutionInterruption } from '../../../execution-interruption';
import { reportedChildUsage, unreportedChildUsage } from '../../child-usage';
import { randomUUID } from 'node:crypto';
import { runOrStagePause, pauseWaitRespectingExternalTransition } from '../../pause';
import { finishNodeExecution } from '../../../node-execution';
import {
  serializeNodeStateRecord,
  serializeNodeOutput,
  type NodeExecutionResult,
} from '../../../node-record-serialization';
import {
  type ExecutionDiagnostics,
  type NodeExecutionRecord,
  type NodeFailureKind,
} from '../../../schemas/node-execution';
import { describeUnfinishedFanOut, type FanOutOutcome } from '../../../schemas/fan-out-outcome';
import {
  recordDerivedExecution,
  recordNodeState,
  recordedNodeError,
} from '../../../node-event-write';
import { WorkflowSourceUnavailableError } from '../../../workflow-source';
import { withMaskedError } from '../../../failure-text';
import { spellWorkflowCommand, spellRunCommand } from '../../../deps';
import type { TokenUsage } from '@archon/provider-contract';
import type {
  WorkflowChildrenWaitContext,
  WorkflowNode,
  FanOutConfig,
  WorkflowRun,
} from '../../../schemas';
import {
  TerminalStatusWriteError,
  requireTerminalStatusWrite,
} from '../../../terminal-status-write';
import { type JsonValue } from '../../../output-ref';
import { readRunEndUsage } from '../../../run-end-usage';
import { mapWithHeldSlots } from '../../../utils/map-with-limit';
import { safeSendMessage } from '../../../platform-messages';
import { getLog } from '../../log';
import { sumReportedCost, sumFanOutTokens } from '../../usage';
import { type ChildWorkflowOutcome, type RunChildWorkflowFn } from '../../child-run';
import { RunSourceUnreadableError, settledValuesOrThrow } from '../../node-source';
import { type RunLayersContext } from '../../run-context';
import {
  readFanOutPass,
  resolveFanOutItems,
  resolveFanOutStaticInputs,
  suspendedFanOut,
  unfinishedFanOutNotice,
} from '../fan-out-shared';
import {
  classifyExistingChildren,
  fanOutItemInput,
  fanOutLiveOrphanMessage,
  findFanOutChildRuns,
  hashFanOutItem,
  indexExistingChildren,
  settleFinishedHeldChildren,
  unclaimedIndices,
  type FanOutChildState,
} from './fan-out-children';
import { settleInterruptedChildren } from './interrupted-child';
import { joinAllSuccess, joinFanOutOutcomes } from './fan-out-join';
import { buildFanOutOutcome } from './fan-out-outcome';

/**
 * Spawn or re-drive every unsettled index through a `max_parallel` window, recording each
 * outcome in `state`. Returns the store error when a held-child lookup between rounds
 * fails.
 *
 * The window bounds UNFINISHED children, not only executing ones: a child that pauses
 * keeps its slot (#4044 D2), because it may hold half-done edits in a shared checkout,
 * and `max_parallel: 1` promises the children run one at a time. Items past a full
 * window get no run row until a held child finishes and the parent continues. An operator's
 * pause request closes the window: the running children finish and no further item starts.
 */
async function driveChildWindow(
  itemCount: number,
  maxParallel: number,
  state: FanOutChildState,
  spawn: (index: number) => Promise<ChildWorkflowOutcome>,
  findChildren: () => Promise<WorkflowRun[]>,
  { workflowRun: { id: parentRunId }, operatorPause }: RunLayersContext
): Promise<{ lookupError: unknown } | undefined> {
  for (
    let waiting = unclaimedIndices(itemCount, state);
    waiting.length > 0 && state.heldByIndex.size < maxParallel && !operatorPause?.reached;
    waiting = unclaimedIndices(itemCount, state)
  ) {
    const settled = await mapWithHeldSlots(waiting, maxParallel - state.heldByIndex.size, spawn, {
      holdsSlot: outcome => outcome.status === 'paused',
      stop: async () => operatorPause?.stopsHere(),
    });
    const claimed = settled.flatMap((result, k) =>
      result === undefined ? [] : [{ index: waiting[k], result }]
    );
    const outcomes = settledValuesOrThrow(
      claimed.map(c => c.result),
      parentRunId
    );
    claimed.forEach(({ index }, k) => {
      const outcome = outcomes[k];
      if (outcome.status === 'paused') state.heldByIndex.set(index, outcome.childRunId);
      else state.settledByIndex.set(index, outcome);
    });

    if (state.heldByIndex.size === 0) break;
    let rows: WorkflowRun[];
    try {
      rows = await findChildren();
    } catch (lookupError) {
      return { lookupError };
    }
    settleFinishedHeldChildren(rows, state);
  }
  return undefined;
}

/**
 * Some children are unfinished: pause the parent on a `children` wait listing them. Each
 * child is its own run and attention item; the engine never ends one for pausing. The
 * parent continues through `maybeResumeParentRun` once `isChildBlockReleased` holds,
 * re-enters as a continuation, and joins when no child is held. The node's
 * `node_suspended` row commits with the pause, because re-entry reads it to tell a
 * continuation from a recovery.
 */
async function suspendOnHeldChildren(
  node: WorkflowNode,
  ctx: RunLayersContext,
  execution: NodeExecutionRecord,
  stepName: string,
  state: FanOutChildState,
  itemCount: number,
  notify: (text: string) => Promise<void>
): Promise<NodeExecutionResult> {
  const held = [...state.heldByIndex.entries()].sort(([a], [b]) => a - b);
  const itemsLeft = unclaimedIndices(itemCount, state);
  const unspawnedItems = itemsLeft.length;
  const wait: WorkflowChildrenWaitContext = {
    owner: 'node',
    nodeId: stepName,
    kind: 'children',
    pauseId: randomUUID(),
    waitingSince: new Date().toISOString(),
    childRunIds: held.map(([, id]) => id),
    unspawnedItems,
  };
  const summary =
    `fan_out node '${node.id}' is waiting on ${String(held.length)} unfinished sub-run(s) of ` +
    `'${node.workflow}': ${held.map(([i, id]) => `item ${String(i)}: run ${id}`).join(', ')}` +
    (unspawnedItems > 0 ? `; ${String(unspawnedItems)} item(s) not started yet` : '') +
    `. Each that needs someone is its own attention item, which \`${spellWorkflowCommand(ctx.platform, 'attention <sub-run-id>')}\` reads. ` +
    // A held sub-run may still be marked running; it is never ended on a guess.
    `One still running whose process stopped continues with \`${spellRunCommand(ctx.platform, 'resume', '<sub-run-id>')}\`. ` +
    'This run continues by itself when they finish.';
  const suspended = suspendedFanOut(execution, itemsLeft);
  return runOrStagePause(
    ctx,
    async () => {
      const paused = await pauseWaitRespectingExternalTransition(
        ctx.deps,
        ctx.workflowRun.id,
        wait,
        { kind: 'started', stepName, nodeEvent: serializeNodeStateRecord(suspended) },
        ctx.containerPause
      );
      if (!paused) return serializeNodeOutput(execution);
      await recordDerivedExecution({ logDir: ctx.logDir }, suspended);
      await notify(
        `⏸ **Waiting on sub-runs** (node \`${node.id}\`): ${summary} ` +
          `See them with \`${spellWorkflowCommand(ctx.platform, 'status')}\`.`
      );
      return serializeNodeOutput(suspended);
    },
    () => serializeNodeOutput(execution)
  );
}

/**
 * Execute a fan-out `workflow:` node (#2121 slice 2, PR-C): expand the node into N
 * governed child runs over a data-driven item list, bound by a `max_parallel` sliding
 * window, and reduce the N child outcomes into one node outcome via the declared
 * `join`. This is the slice-1 1:1 sub-run re-entry table generalized to 1:N, keyed by
 * `metadata.child_index`:
 *   - resolve `fan_out.items` → a JSON array (fail closed on non-array/malformed);
 *   - re-inspect existing children (findChildRuns by parent_node_id) by child_index, so
 *     re-entry skips completed instances. A recovery (resuming a failed node) re-drives
 *     failed and fan-out-cancelled children; a continuation (`readFanOutPass`) threads
 *     every settled child as it is, except one the suspended pass had still to run;
 *   - spawn/re-drive the unsettled indices through a `max_parallel` window in which a
 *     paused child keeps its slot (mapWithHeldSlots);
 *   - a child that PAUSES stays paused as its own run and queue item (#4044). While any
 *     child is unfinished, the parent pauses on a `children` wait listing them, and
 *     re-enters here when they finish. On a recovery, a child whose process is gone or
 *     that never started is re-driven like a failed one, or settled as cancelled when it was
 *     itself asked to stop (`settleInterruptedChild`); one a process may still run is held;
 *   - an operator's pause request with items left suspends the node once the running
 *     children end; the resume continues with the next item;
 *   - otherwise EVERY index is spawned and every child runs to its own terminal state — no
 *     child's outcome ends another's — and only then does the join reduce: `all_success` (any
 *     failed/cancelled child fails the node) / `all_done` (aggregate all terminal if a
 *     child run exists; failed/cancelled entries represented);
 *   - aggregate `$<id>.output` = JSON array in item order; cost/tokens = Σ children.
 *
 * Execution failures return a failed NodeExecutionResult; lifecycle persistence
 * rejection escapes to the run failure boundary. `node_completed` is written ONLY when the join is
 * satisfied, so a paused or failed fan-out node re-runs and re-inspects its children on
 * re-entry against the durable child-run rows.
 */
export async function executeFanOutWorkflowNode(
  node: WorkflowNode,
  ctx: RunLayersContext,
  fanOut: FanOutConfig,
  runChild: RunChildWorkflowFn,
  execution: NodeExecutionRecord
): Promise<NodeExecutionResult> {
  const { deps, platform, conversationId, cwd, workflowRun: parentRun } = ctx;
  const msgContext = { workflowId: parentRun.id, nodeName: node.id };
  const stepName = ctx.stepNamePrefix + node.id;
  let tokensUnknown = false;
  let childUsage: ExecutionDiagnostics['childUsage'];

  // node_failed writer (mirrors executeWorkflowNode.failResult) — a fan-out failure may
  // still carry accumulated cost/tokens so spend over already-run children is tracked.
  const failResult = async (
    error: string,
    failureKind: NodeFailureKind,
    costUsd?: number,
    tokens?: TokenUsage,
    diagnostics: Omit<ExecutionDiagnostics, 'fanOut'> = {}
  ): Promise<NodeExecutionResult> => {
    return recordNodeState(
      { store: deps.store, logDir: ctx.logDir },
      finishNodeExecution(
        execution,
        { status: 'failed', error, failureKind },
        {
          output: { text: '' },
          costUsd,
          tokens,
          tokensUnknown,
          diagnostics: { fanOut: true, childUsage, ...diagnostics },
        }
      )
    );
  };

  // node_completed writer (mirrors executeWorkflowNode.asCompleted) — written ONLY when
  // the join is satisfied, so getCompletedDagNodeOutputs skips a finished fan-out node
  // on resume but re-runs an unfinished one (which re-inspects children by child_index).
  const writeCompleted = async (
    output: string,
    costUsd?: number,
    tokens?: TokenUsage,
    structured?: unknown,
    fanOutOutcome?: FanOutOutcome
  ): Promise<NodeExecutionResult> => {
    return recordNodeState(
      { store: deps.store, logDir: ctx.logDir },
      finishNodeExecution(
        execution,
        { status: 'completed' },
        {
          output: { text: output, ...(structured !== undefined ? { structured } : {}) },
          costUsd,
          tokens,
          tokensUnknown,
          diagnostics: {
            fanOut: true,
            childUsage,
            ...(fanOutOutcome !== undefined ? { fanOutOutcome } : {}),
          },
        }
      )
    );
  };

  // Notify the platform immediately of a fan-out failure or pause (S3). Every early-failure
  // branch uses this — items resolution, the child-lookup errors, the live-orphan
  // check and the join — so a fan-out failure never reaches the user through the
  // end-of-run digest alone.
  const notify = async (text: string): Promise<void> => {
    await safeSendMessage(platform, conversationId, text, msgContext);
  };

  /** Record the failure, then tell the chat what was recorded. */
  const failAndNotify: typeof failResult = async (...failure) => {
    const failed = await failResult(...failure);
    await notify(`❌ **Fan-out failed** (node \`${node.id}\`): ${recordedNodeError(failed)}`);
    return failed;
  };

  const failChildLookup = async (error: unknown): Promise<NodeExecutionResult> => {
    if (isWorkflowExecutionInterruption(error)) throw error;
    const msg = `Failed to look up fan-out child runs for node '${node.id}': ${(error as Error).message}`;
    return failAndNotify(msg, 'unknown');
  };

  // End a child whose item is gone and whose executor has exited, stamping WHY (C2/I4) so the
  // cancel is attributable AND, unlike a user's out-of-band cancel, recoverable on resume.
  const endOrphan = async (childId: string): Promise<void> => {
    const usage = (await readRunEndUsage(deps.store, [childId])).get(childId);
    await requireTerminalStatusWrite(
      deps.store.cancelFanOutRun(childId, 'fan_out_orphan', { usage }),
      { workflowRunId: childId, site: 'dag.fan_out_cancel' }
    );
  };

  // A child a process may still execute is not this node's to end: fail, naming it.
  const failOnChild = async (child: WorkflowRun, message: string): Promise<NodeExecutionResult> => {
    const failed = await failResult(message, 'unknown', undefined, undefined, {
      blockedOnChildRunId: child.id,
    });
    await notify(
      `⚠️ **Fan-out blocked** (node \`${node.id}\`): ${recordedNodeError(failed)} ` +
        `Cancel: \`${spellRunCommand(platform, 'cancel', child.id)}\` ` +
        `Abandon: \`${spellRunCommand(platform, 'abandon', child.id)}\``
    );
    return failed;
  };

  // 1. Resolve the item list and the static `with:` inputs.
  const resolvedItems = resolveFanOutItems(node, ctx, fanOut);
  if ('error' in resolvedItems) return failAndNotify(resolvedItems.error, 'config');
  const { items } = resolvedItems;
  const staticInputs = resolveFanOutStaticInputs(node, ctx);
  if ('error' in staticInputs) return failAndNotify(staticInputs.error, 'config');

  // 2. Empty array → a valid zero-width expansion (#977 acceptance): complete with '[]'.
  if (items.length === 0) {
    getLog().info({ parentRunId: parentRun.id, nodeId: node.id }, 'workflow.fan_out_empty');
    return writeCompleted('[]', undefined, undefined, []);
  }

  // 3. Re-entry: index this node's existing children by child_index. A RECOVERY, unlike a
  //    CONTINUATION (`readFanOutPass`), records the end of the children a crash interrupted.
  const pass = readFanOutPass(ctx, stepName);
  let indexed: Awaited<ReturnType<typeof indexExistingChildren>>;
  try {
    indexed = await indexExistingChildren(
      deps.store,
      parentRun.id,
      node,
      stepName,
      items,
      endOrphan
    );
    if (!pass.continuing) await settleInterruptedChildren(deps, indexed.existingByIndex);
  } catch (err) {
    // Notify like every other early-failure branch — this one was the odd one out, so a
    // store error was the single fan-out failure that reached the user only via the
    // end-of-run digest.
    return failChildLookup(err);
  }
  const { existingByIndex, liveOrphan } = indexed;
  if (liveOrphan !== undefined)
    return failOnChild(liveOrphan, fanOutLiveOrphanMessage(node, liveOrphan));

  // 4. Classify the existing children (#4044 D3). A continuation threads every child the
  //    suspended pass settled as it is, so one that failed in it gets no free re-drive
  //    because of a pause. A recovery re-drives failed and fan-out-cancelled children, as
  //    resume-through-parent always did, the interrupted ones step 3 recorded as failed
  //    included; a continuation goes on with those a paused recovery left. A paused child is
  //    HELD in either mode: it keeps waiting for its own answer and keeps its `max_parallel`
  //    slot. So does a `running`/`pending` child in a continuation, whose host may be driving
  //    it after an answer, and in a recovery one whose process may still be alive.
  const state = classifyExistingChildren(existingByIndex, pass);

  if (ctx.priorCompletedNodes !== undefined && existingByIndex.size === 0) {
    await notify(
      `Re-driving fan_out node '${node.id}': no child run rows exist for its ${String(items.length)} children. ` +
        'Resume uses the captured parent source; changes to that source require a fresh launch.'
    );
  }

  // 5. Spawn or re-drive every unsettled index through a `max_parallel` window. A failed
  //    or fan-out-cancelled existing child is re-driven in a recovery; a missing index
  //    spawns fresh.
  //
  //    No child's outcome terminates another's. Every child runs to its OWN terminal state
  //    before the join reduces — a fan-out is N independent governed runs that happen to
  //    be siblings, not a competition. An earlier revision fail-fasted here, deciding one
  //    child's fate from another's, which is not the engine's call to make.
  //
  //    `max_parallel` bounds concurrency, not total spend — a wide fan-out whose first
  //    child fails still runs every remaining child. The workflow `budget:` does not cover
  //    fan-out yet; a budgeted workflow rejects it at load (#2815).
  let childCancellationFailure: TerminalStatusWriteError | undefined;
  const spawn = async (i: number): Promise<ChildWorkflowOutcome> => {
    // A rolled-back cancellation has not released the child's checkout.
    // Let claimed siblings settle, but do not start another child against that lock.
    if (childCancellationFailure) throw childCancellationFailure;
    const item = items[i];
    const existing = existingByIndex.get(i);
    const input = fanOutItemInput(item);
    // Per-child $INPUTS (#2470): the static `with:` map plus the per-item `fan_out.as`
    // channel (the item value under `$INPUTS.<as>`). `as` is load-time guaranteed not to
    // collide with a `with:` key, so this spread order is unambiguous. The item travels
    // LOGICALLY under `as` (#2637 — an object item stays an object for the child);
    // `fanOutItemInput`'s text form remains the `$ARGUMENTS`/item-hash channel.
    const childInputs: Record<string, JsonValue> = {
      ...staticInputs.inputs,
      ...(fanOut.as !== undefined ? { [fanOut.as]: item } : {}),
    };
    const resumeChild =
      existing?.status === 'failed'
        ? ({ kind: 'failed', run: existing } as const)
        : existing?.status === 'cancelled'
          ? ({ kind: 'fan-out-cancelled', run: existing } as const)
          : undefined;
    return runChild({
      parentRun,
      nodeId: stepName,
      childWorkflowName: node.workflow,
      input,
      cwd,
      conversationId,
      userId: parentRun.user_id ?? undefined,
      codebaseId: parentRun.codebase_id ?? undefined,
      isolation: node.isolation,
      childIndex: i,
      itemHash: hashFanOutItem(input),
      ...(Object.keys(childInputs).length > 0 ? { inputs: childInputs } : {}),
      ...(resumeChild ? { resumeChild } : {}),
    }).catch((error: unknown) => {
      if (error instanceof WorkflowSourceUnavailableError)
        throw new RunSourceUnreadableError(stepName, error);
      if (error instanceof TerminalStatusWriteError) childCancellationFailure = error;
      throw error;
    });
  };

  const windowFailure = await driveChildWindow(
    items.length,
    fanOut.max_parallel === 'all' ? items.length : fanOut.max_parallel,
    state,
    spawn,
    () => findFanOutChildRuns(deps.store, parentRun.id, stepName),
    ctx
  );
  if (windowFailure !== undefined) return failChildLookup(windowFailure.lookupError);

  // 6. An operator paused the run with items left. Asked here too, because held children can
  //    fill the window without anyone claiming. This comes before the children wait: under
  //    that wait a child's answer would continue the parent and start the next item, which is
  //    the operator's to do.
  const itemsLeft = unclaimedIndices(items.length, state);
  if (itemsLeft.length > 0 && (await ctx.operatorPause?.stopsHere())) {
    return recordNodeState(
      { store: deps.store, logDir: ctx.logDir },
      suspendedFanOut(execution, itemsLeft)
    );
  }

  // 7. Some children are unfinished: pause the parent on them.
  if (state.heldByIndex.size > 0) {
    return suspendOnHeldChildren(node, ctx, execution, stepName, state, items.length, notify);
  }

  const outcomes = items.map((_, i) => {
    const outcome = state.settledByIndex.get(i);
    if (outcome === undefined) {
      throw new Error(`fan_out node '${node.id}': item ${String(i)} has no settled outcome`);
    }
    return withMaskedError(outcome);
  });

  childUsage = outcomes.map(reportedChildUsage);
  const unreported = outcomes.map(outcome =>
    unreportedChildUsage(outcome, ctx.reportedChildUsage, outcome.childRunId)
  );
  const usage = {
    costUsd: sumReportedCost(unreported),
    tokens: sumFanOutTokens(unreported),
    tokensUnknown: unreported.some(outcome => outcome.tokensUnknown === true),
  };
  const totalCostUsd = usage.costUsd;
  const totalTokens = usage.tokens;
  tokensUnknown = usage.tokensUnknown === true;

  return joinSettledChildren(node, ctx, fanOut.join, stepName, outcomes, {
    notify,
    fail: (error, failureKind, diagnostics) =>
      failAndNotify(error, failureKind, totalCostUsd, totalTokens, diagnostics),
    complete: (elements, fanOutOutcome) =>
      writeCompleted(JSON.stringify(elements), totalCostUsd, totalTokens, elements, fanOutOutcome),
  });
}

/** How a settled fan-out reports: the node's own writers, bound to its spend. */
interface SettledFanOutWriters {
  notify: (text: string) => Promise<void>;
  /** Records the failure and tells the chat. */
  fail: (
    error: string,
    failureKind: NodeFailureKind,
    diagnostics?: { fanOutOutcome: FanOutOutcome }
  ) => Promise<NodeExecutionResult>;
  complete: (elements: JsonValue[], fanOutOutcome: FanOutOutcome) => Promise<NodeExecutionResult>;
}

/**
 * Every child is terminal: classify each slot from its durable child row, reduce through
 * the join, and write the node's outcome with its slot record. A read failure fails the
 * node without leaving a live child owned, because no child is live any more.
 */
async function joinSettledChildren(
  node: WorkflowNode,
  ctx: RunLayersContext,
  join: FanOutConfig['join'],
  stepName: string,
  outcomes: readonly ChildWorkflowOutcome[],
  writers: SettledFanOutWriters
): Promise<NodeExecutionResult> {
  const parentRunId = ctx.workflowRun.id;
  const built = await buildFanOutOutcome(ctx.deps.store, parentRunId, stepName, outcomes);
  if ('lookupError' in built) {
    const msg = `Failed to look up settled fan-out child runs for node '${node.id}': ${(built.lookupError as Error).message}`;
    // `all_success` names its failing child without the slot record, so a read failure
    // must not replace that child-attributed failure with an anonymous one.
    const joined = join === 'all_success' ? joinAllSuccess(parentRunId, node, outcomes) : undefined;
    if (joined?.status === 'failed') {
      return writers.fail(`${joined.error} (${msg})`, joined.failureKind);
    }
    return writers.fail(msg, 'unknown');
  }
  const { outcome: fanOutOutcome } = built;
  const { tally } = fanOutOutcome;

  const joined = joinFanOutOutcomes(parentRunId, node, join, outcomes, fanOutOutcome.slots);
  if (joined.status === 'failed') {
    if (tally.not_started > 0) {
      getLog().warn(
        { parentRunId, nodeId: node.id, ...tally },
        'workflow.fan_out_slots_not_started'
      );
    }
    return writers.fail(joined.error, joined.failureKind, { fanOutOutcome });
  }
  const completed = await writers.complete(joined.elements, fanOutOutcome);
  // The node completed by its join; the qualification goes out only after that durable
  // write, through a notifier that never throws, so delivery cannot fail completed work.
  // Gate on the durable tally that writes the text, not the join's in-memory count: a child
  // whose read-back failed after it completed is a failed outcome but a completed slot.
  if (tally.completed < tally.total) {
    getLog().warn(
      { parentRunId, nodeId: node.id, ...tally },
      'workflow.fan_out_completed_with_unfinished_children'
    );
    await writers.notify(
      unfinishedFanOutNotice(
        { title: 'Fan-out', nodeId: node.id },
        'children',
        describeUnfinishedFanOut(tally),
        `Each slot's outcome is in the console run view and \`archon workflow get ${parentRunId}\`.`
      )
    );
  }
  return completed;
}
