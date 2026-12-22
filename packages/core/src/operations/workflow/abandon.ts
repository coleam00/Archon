import { hostname } from 'node:os';
import { releaseRunScratch } from '@archon/workflows/run-scratch';
import { readExecutionOwner, readOwnedWorktree } from '@archon/workflows/schemas/workflow-run';
import type {
  ExecutionOwnerRecord,
  OwnedWorktree,
  WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import {
  isOwnedWorktreeReleased,
  type ReleasedWorktree,
  type RunWorktreeRelease,
} from '../../services/cleanup/run-worktree';
import type { RunActor } from '../run-authorization';
import { getLog, releaseRunResources, type OperationContext } from './context';
import { executorRefusal, isCancellableRun, probeRunExecutor } from './run-executor-probe';
import {
  cancelRunAndCleanup,
  collectRunTree,
  findParentBlockedOn,
  holdLines,
  isSubrun,
  reclaimCancelledRunContainer,
  stopLiveOwner,
  stopRunTree,
  type AbandonAttemptResult,
  type AbandonOwnerOutcome,
  type AbandonWorkflowResult,
  type StoppedRunTree,
} from './teardown';

/** Report each removed worktree with the branch that keeps its committed work. */
export function describeReleasedWorktrees(released: readonly ReleasedWorktree[] = []): string[] {
  return released.map(
    worktree =>
      `Removed worktree ${worktree.path} with any uncommitted changes; ${
        worktree.branchDeleted
          ? `branch ${worktree.branch} had no commits and was deleted`
          : `branch ${worktree.branch} is kept`
      }.`
  );
}

/**
 * Why abandon left a run unchanged.
 *
 * `not_running`: the run is completed, or cancelled with no worktree left to release (its
 *   isolation record says destroyed and the checkout is gone), or its state changed while
 *   abandon was recording.
 * `not_stopped`: a live owner answered, or its endpoint could not be asked, and abandon
 *   could not stop it; or the run's executor answers, or cannot be asked, at another run's
 *   endpoint (`runExecutor`), which abandon does not stop; or, for `/reset` only, a run it
 *   would cancel has a pending or running sub-run, or its sub-runs could not all be read.
 *
 * The message states the reason and what the operator can do; surfaces show it as is.
 */
export type AbandonRefusal = 'not_running' | 'not_stopped';

export class AbandonRefusedError extends Error {
  constructor(
    readonly reason: AbandonRefusal,
    message: string
  ) {
    super(message);
    this.name = 'AbandonRefusedError';
  }
}

const ABANDON_TAKES =
  'Abandon takes a pending, running, paused or failed run, or a cancelled run whose worktree is not yet released';

/** Refuse, before any side effect, a run abandon has nothing to do for. */
async function assertAbandonable(ctx: OperationContext, run: WorkflowRun): Promise<void> {
  if (run.status === 'completed') {
    throw new AbandonRefusedError(
      'not_running',
      `Cannot abandon run ${run.id}: it is completed. ${ABANDON_TAKES}.`
    );
  }
  if (
    run.status === 'cancelled' &&
    (!readOwnedWorktree(run.metadata) ||
      (await isOwnedWorktreeReleased(run, ctx.hostStore.isolation, ctx.store.getCodebase)))
  ) {
    throw new AbandonRefusedError(
      'not_running',
      `Cannot abandon run ${run.id}: it is cancelled and has no worktree left to release. ${ABANDON_TAKES}; abandon a cancelled sub-run that still holds a worktree by its own id.`
    );
  }
}

export interface AbandonConversationRunsResult {
  /** Runs this call actually took to 'cancelled'. */
  abandoned: number;
  cleanupWarnings?: string[];
  releasedWorktrees?: ReleasedWorktree[];
  /**
   * First cancelled run that left a parent outside the conversation-scoped
   * mutation paused blocked-on-child (stranded parent id), or null. The user
   * must resume or abandon that parent to unstick the tree.
   */
  blockedParentRunId: string | null;
}

/**
 * Abandon a workflow run (marks it as cancelled).
 *
 * Pending, running, paused and failed runs can be abandoned. A `failed` run is terminal
 * per TERMINAL_WORKFLOW_STATUSES but remains resumable, so the user must be able
 * to discard it — hence the inline check here intentionally diverges from that
 * constant. A cancelled run whose owned worktree is not yet released allows a cleanup-only
 * retry.
 *
 * `cancelled` releases the run's worktree lock and resource slot, so its live owner and those
 * of its unfinished sub-runs are stopped first (`stopRunTree`), whatever their rows say. An executor that answers for the run at another run's endpoint (a sub-run
 * inside its root's process, or a parent a finished sub-run's process continues) is not
 * stopped: abandon refuses. When nothing answers, the result carries the recorded owner
 * facts; no timer, age, or PID decides that the run is dead.
 */
export async function abandonWorkflow(
  ctx: OperationContext,
  runId: string,
  actor: RunActor
): Promise<AbandonWorkflowResult & { owner: AbandonOwnerOutcome }> {
  const run = await ctx.getRunOrThrow(runId, 'operations.workflow_abandon_lookup_failed');
  await ctx.assertMayAct(run, actor, 'abandon');
  await assertAbandonable(ctx, run);
  const tree = await stopRunTree<never>(ctx, run, async () => {
    await assertNoExecutorElsewhere(ctx, run);
    return undefined;
  });
  if (tree.kind === 'not_stopped') throw new AbandonRefusedError('not_stopped', tree.message);
  const { owner } = tree;
  const result = await recordAbandonment(ctx, run, tree);
  const { warnings, releasedWorktrees } = await releaseAbandonedWorktrees(ctx, run, result, tree);
  if (result.cancelled) {
    await releaseRunScratch(ctx.store, run);
    warnings.push(...(await releaseRunResources(ctx, run.id)));
  }
  return {
    run,
    cancelled: result.cancelled,
    cascadeFailures: result.cascadeFailures,
    blockedParentRunId: result.blockedParentRunId,
    owner,
    ...(warnings.length ? { cleanupWarnings: warnings } : {}),
    ...(releasedWorktrees.length ? { releasedWorktrees } : {}),
  };
}

/**
 * Nothing answered at the run's own endpoint, but its executor may answer at another run's
 * (`runExecutor`): a sub-run inside its root's process, or a parent a finished sub-run's
 * process continues. For a finished (failed or cancelled) sub-run that is the process that
 * may still continue its parent from this sub-run's outcome. Abandon records a run dead and
 * releases its checkout, so it refuses while that process answers or cannot be asked.
 */
async function assertNoExecutorElsewhere(ctx: OperationContext, run: WorkflowRun): Promise<void> {
  const executor = await probeRunExecutor(ctx, run, { except: new Set([run.id]) });
  if (executor.kind !== 'absent')
    throw new AbandonRefusedError('not_stopped', executorRefusal(run, executor));
}

/**
 * Record the stopped tree cancelled. A run already cancelled gets here with a worktree not yet
 * released: its retry also records the sub-runs an earlier abandonment left unfinished.
 */
async function recordAbandonment(
  ctx: OperationContext,
  run: WorkflowRun,
  tree: StoppedRunTree
): Promise<AbandonAttemptResult> {
  const result = await cancelRunAndCleanup(ctx, run, tree);
  if (run.status === 'cancelled') {
    const warnings = result.cleanupWarnings ?? [];
    return {
      ...result,
      cleanupWarnings: [...warnings, ...(await persistCleanupWarnings(ctx, run, warnings))],
    };
  }
  if (!result.cancelled)
    throw new AbandonRefusedError(
      'not_running',
      `Run ${run.id} changed before abandonment; no worktree was released. Inspect its current status.`
    );
  return result;
}

/**
 * Release the worktrees of the abandoned tree, deepest descendants first and the root
 * last. The root's checkout is retained while any descendant is unaccounted for.
 */
async function releaseAbandonedWorktrees(
  ctx: OperationContext,
  run: WorkflowRun,
  result: AbandonAttemptResult,
  tree: StoppedRunTree
): Promise<{ warnings: string[]; releasedWorktrees: ReleasedWorktree[] }> {
  const warnings = [...(result.cleanupWarnings ?? [])];
  const releasedWorktrees: ReleasedWorktree[] = [];
  const released: ReturnType<typeof readOwnedWorktree>[] = [];
  const ownerChecks = await checkBatchWorktreeOwners(ctx, [run, ...result.cancelledDescendants], {
    run,
    ...tree,
  });
  const retainRoot =
    result.cascadeFailures > 0 || ownerChecks.some(check => check.run.id !== run.id && !check.safe);
  const rootProof = readOwnedWorktree(run.metadata);
  if (retainRoot) {
    warnings.push(
      `Retained checkout for run ${run.id}: descendants could not all be accounted for. Abandon or stop each remaining descendant first, then abandon this run again to retry worktree removal.`
    );
  }
  for (const { run: row, ...ownerCheck } of ownerChecks.reverse()) {
    const proof = readOwnedWorktree(row.metadata);
    if (released.some(other => sameWorktreeProof(other, proof))) continue;
    warnings.push(...(await persistCleanupWarnings(ctx, row, ownerCheck.warnings)));
    warnings.push(...ownerCheck.warnings);
    const isRootCheckout = row.id === run.id || sameWorktreeProof(rootProof, proof);
    if (!ownerCheck.safe || (retainRoot && isRootCheckout)) continue;
    const release = await releaseRunWorktree(ctx, row);
    warnings.push(...release.warnings);
    if (release.released) {
      releasedWorktrees.push(release.released);
      released.push(proof);
    }
  }
  return { warnings, releasedWorktrees };
}

interface WorktreeOwnerCheck {
  safe: boolean;
  warnings: string[];
}

/** The run abandon was given, with what stopping its tree found; `/reset` stops no tree. */
type AbandonedRoot = { run: WorkflowRun } & Pick<StoppedRunTree, 'owner' | 'outcomes'>;

async function checkWorktreeOwner(
  ctx: OperationContext,
  row: WorkflowRun,
  root?: AbandonedRoot
): Promise<WorktreeOwnerCheck> {
  if (!readOwnedWorktree(row.metadata) && !(root && readOwnedWorktree(root.run.metadata)))
    return { safe: true, warnings: [] };
  const recorded = readExecutionOwner(row.metadata);
  const reason = unreachableOwnerReason(row, recorded, root);
  if (reason)
    return {
      safe: false,
      warnings: [
        `Retained checkout ${row.working_path ?? ''} for run ${row.id}: ${reason}; stop that owner and retry abandonment from its host and user.`,
      ],
    };
  if (root && isSubrun(root.run) && root.owner.kind === 'no_owner_answered')
    return retainUnresolvedSubrunCheckout(row, root.run);
  if (root?.run.id === row.id) return { safe: root.owner.hold === undefined, warnings: [] };
  const stopped = root?.outcomes.get(row.id);
  return stopped === undefined
    ? checkOwnerStopForRelease(ctx, row)
    : ownerOutcomeForRelease(row, stopped);
}

/** Stop the owner of a run no tree stop covered: one `/reset` cancelled, or cancelled before. */
async function checkOwnerStopForRelease(
  ctx: OperationContext,
  row: WorkflowRun
): Promise<WorktreeOwnerCheck> {
  let outcome: Awaited<ReturnType<typeof stopLiveOwner>>;
  try {
    outcome = await stopLiveOwner(ctx, row);
  } catch (err) {
    getLog().warn({ err, runId: row.id }, 'operations.workflow_abandon_child_owner_check_failed');
    return {
      safe: false,
      warnings: [
        `Retained checkout ${row.working_path ?? ''} for run ${row.id}: could not check or stop its owner: ${(err as Error).message}. Inspect the owner before retrying abandonment.`,
      ],
    };
  }
  if (outcome.kind === 'not_stopped')
    return { safe: false, warnings: [`Retained checkout for run ${row.id}: ${outcome.message}`] };
  return ownerOutcomeForRelease(row, outcome);
}

function ownerOutcomeForRelease(
  row: WorkflowRun,
  outcome: AbandonOwnerOutcome
): WorktreeOwnerCheck {
  if (isSubrun(row) && outcome.kind === 'no_owner_answered')
    return retainUnresolvedSubrunCheckout(row, row);
  const warnings = holdLines(outcome);
  return { safe: warnings.length === 0, warnings };
}

function retainUnresolvedSubrunCheckout(row: WorkflowRun, target: WorkflowRun): WorktreeOwnerCheck {
  return {
    safe: false,
    warnings: [
      `Retained checkout ${row.working_path ?? ''} for run ${row.id}: no owner answered for sub-run ${target.id} (parent ${target.parent_run_id ?? 'parent record deleted'}); its enclosing execution may still be using this checkout. Cancellation is recorded, but removal was skipped. Inspect the owning execution and stop or abandon it only if you intend to stop its whole scope. Repeating abandonment of this silent sub-run alone may continue retaining the checkout.`,
    ],
  };
}

async function persistCleanupWarnings(
  ctx: OperationContext,
  run: WorkflowRun,
  warnings: string[]
): Promise<string[]> {
  if (!warnings.length) return [];
  try {
    await ctx.store.persistWorkflowEvent({
      workflow_run_id: run.id,
      event_type: 'workflow_cleanup_warning',
      data: { warnings },
    });
    return [];
  } catch (err) {
    getLog().warn({ err, runId: run.id }, 'operations.workflow_cleanup_warning_persist_failed');
    return [
      `Could not persist cleanup warnings for run ${run.id}: ${(err as Error).message}. The run remains cancelled.`,
    ];
  }
}

/** Why abandon cannot account for `row`'s execution owner from here, or undefined when it can. */
function unreachableOwnerReason(
  row: WorkflowRun,
  recorded: ExecutionOwnerRecord | undefined,
  root: AbandonedRoot | undefined
): string | undefined {
  if (!recorded)
    return root?.run.id === row.id && root.owner.kind === 'stopped'
      ? undefined
      : 'execution owner is unaccounted for';
  if (recorded.host !== hostname()) return `execution owner belongs to host ${recorded.host}`;
  return process.getuid && recorded.uid !== process.getuid()
    ? `execution owner belongs to uid ${String(recorded.uid)}`
    : undefined;
}

export async function releaseRunWorktree(
  ctx: OperationContext,
  row: WorkflowRun
): Promise<RunWorktreeRelease> {
  try {
    return await ctx.reclaimRunWorktree(row, ctx.hostStore.isolation);
  } catch (err) {
    getLog().warn({ err, runId: row.id }, 'operations.workflow_abandon_worktree_reclaim_failed');
    return { warnings: [`${(err as Error).message} The run remains cancelled.`] };
  }
}

/**
 * Abandon every RESUMABLE run belonging to a conversation.
 *
 * Backs `/reset`: with these gone, the resume lookups find nothing, so the next
 * message starts fresh instead of continuing a stale run.
 *
 * Reset judges ownership the way single abandon does: each run's executor is probed
 * (`probeRunExecutor`) before anything is written, and one that answers or cannot be
 * asked refuses the whole reset. Reset stops no owner, so the run's own endpoint counts
 * too. A partial reset would leave a run the next message resumes. Probing is network
 * I/O, so it runs outside the store's lock; the lock's callback refuses when the locked
 * snapshot is not the set that was probed.
 *
 * Reset also refuses while a run it would cancel has a pending or running sub-run:
 * cancelling the parent would leave that sub-run running under it, and reset stops no
 * owner. Explicit `workflow abandon` of the parent cascades to its descendants and is the
 * way to stop the whole tree. Sub-runs carry their parent's origin (`createChildRun`), so
 * every row of a tree belongs to this conversation; a tree row can only turn pending or
 * running after this check by a probed row changing status or a new resumable row
 * appearing, and `assertSnapshotProbed` refuses both.
 *
 * The DB owns selection and cancellation in one transaction, and the bulk mutation
 * returns exactly the rows it cancelled, so counts and final parent diagnostics come
 * from one operation-wide outcome.
 */
export async function abandonResumableRunsForConversation(
  ctx: OperationContext,
  conversationId: string,
  actor: RunActor
): Promise<AbandonConversationRunsResult> {
  const role = actor.kind === 'user' ? await ctx.getUserRole(actor.userId) : undefined;
  const probed = await ctx.store.listResumableRunsForConversation(conversationId);
  for (const run of probed) ctx.assertAuthorized(run, actor, 'abandon', role);
  await assertNoLiveDescendant(ctx, probed);
  await assertNoExecutorAnswers(ctx, probed);
  const runs = await ctx.store.cancelResumableRunsForConversation(conversationId, locked => {
    for (const run of locked) ctx.assertAuthorized(run, actor, 'abandon', role);
    assertSnapshotProbed(probed, locked);
  });
  let blockedParentRunId: string | null = null;
  const cleanupWarnings: string[] = [];
  const releasedWorktrees: ReleasedWorktree[] = [];
  const ownerChecks = await checkBatchWorktreeOwners(ctx, runs);
  for (const { run, ...ownerCheck } of ownerChecks) {
    cleanupWarnings.push(...(await persistCleanupWarnings(ctx, run, ownerCheck.warnings)));
    cleanupWarnings.push(...(await reclaimCancelledRunContainer(ctx, run)));
    cleanupWarnings.push(...ownerCheck.warnings);
    if (ownerCheck.safe) {
      const release = await releaseRunWorktree(ctx, run);
      cleanupWarnings.push(...release.warnings);
      if (release.released) releasedWorktrees.push(release.released);
      await releaseRunScratch(ctx.store, run);
      cleanupWarnings.push(...(await releaseRunResources(ctx, run.id)));
    }
    const blocked = await findParentBlockedOn(ctx, run);
    if (blockedParentRunId === null) blockedParentRunId = blocked;
  }
  if (runs.length > 0) {
    getLog().info(
      { conversationId, abandoned: runs.length, blockedParentRunId },
      'operations.workflow_abandon_for_conversation_completed'
    );
  }
  return {
    abandoned: runs.length,
    blockedParentRunId,
    ...(cleanupWarnings.length > 0 ? { cleanupWarnings } : {}),
    ...(releasedWorktrees.length > 0 ? { releasedWorktrees } : {}),
  };
}

const RESET_REFUSED =
  'Reset refused; no run was changed and the session and workspace binding were kept.';

/**
 * Refuse the whole reset, naming each sub-run, while a run it would cancel has a pending or
 * running descendant (a row reset leaves alone), or its descendants could not all be read.
 */
async function assertNoLiveDescendant(ctx: OperationContext, runs: WorkflowRun[]): Promise<void> {
  const refusals: string[] = [];
  const named = new Set<string>();
  for (const run of runs) {
    const tree = await collectRunTree(ctx, run);
    for (const row of tree.runs) {
      if (row.id === run.id || named.has(row.id) || !isCancellableRun(row)) continue;
      named.add(row.id);
      refusals.push(
        `Run ${run.id} (${run.status}) has sub-run ${row.id} still ${row.status}; reset never stops a running run. Abandon run ${run.id} to stop its whole tree (archon workflow abandon --run ${run.id}), or wait for sub-run ${row.id} to end, then retry /reset.`
      );
    }
    if (tree.unread.length > 0)
      refusals.push(
        `The sub-runs of run ${run.id} could not all be read; retry /reset, or abandon run ${run.id} to stop its whole tree.`
      );
  }
  if (refusals.length > 0)
    throw new AbandonRefusedError('not_stopped', `${RESET_REFUSED} ${refusals.join(' ')}`);
}

/** Refuse the whole reset, naming each run, while any run's executor answers or cannot be asked. */
async function assertNoExecutorAnswers(ctx: OperationContext, runs: WorkflowRun[]): Promise<void> {
  const refusals: string[] = [];
  for (const run of runs) {
    const executor = await probeRunExecutor(ctx, run);
    if (executor.kind !== 'absent') refusals.push(executorRefusal(run, executor));
  }
  if (refusals.length > 0)
    throw new AbandonRefusedError('not_stopped', `${RESET_REFUSED} ${refusals.join(' ')}`);
}

/**
 * Refuse when the locked snapshot is not the set reset probed. Status counts too: a run that
 * went paused -> running -> failed since the probe had a live executor.
 */
function assertSnapshotProbed(probed: WorkflowRun[], locked: WorkflowRun[]): void {
  const probedStatus = new Map(probed.map(run => [run.id, run.status]));
  if (
    locked.length !== probed.length ||
    locked.some(run => probedStatus.get(run.id) !== run.status)
  )
    throw new AbandonRefusedError(
      'not_running',
      "The conversation's resumable runs changed while reset checked them; no run was changed. Retry /reset."
    );
}

async function checkBatchWorktreeOwners(
  ctx: OperationContext,
  runs: WorkflowRun[],
  root?: AbandonedRoot
) {
  const ownerChecks: {
    run: WorkflowRun;
    proof: ReturnType<typeof readOwnedWorktree>;
    check: Awaited<ReturnType<typeof checkWorktreeOwner>>;
  }[] = [];
  for (const run of runs) {
    const proof = readOwnedWorktree(run.metadata);
    ownerChecks.push({
      run,
      proof,
      check: await checkWorktreeOwner(ctx, run, root),
    });
  }
  return ownerChecks.map(({ run, proof, check }) => {
    const sharedChecks = proof
      ? ownerChecks.filter(other => sameWorktreeProof(other.proof, proof)).map(other => other.check)
      : [check];
    return {
      run,
      safe: sharedChecks.every(other => other.safe),
      warnings: [...new Set(sharedChecks.flatMap(other => other.warnings))],
    };
  });
}

function sameWorktreeProof(
  left: OwnedWorktree | undefined,
  right: OwnedWorktree | undefined
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.envId === right.envId &&
    left.creationId === right.creationId
  );
}
