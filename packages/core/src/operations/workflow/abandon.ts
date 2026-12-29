import { hostname } from 'node:os';
import { shellWord } from '@archon/paths/shell-word';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { releaseEndedRun } from '@archon/workflows/run-scratch';
import { readExecutionOwner, readOwnedWorktree } from '@archon/workflows/schemas/workflow-run';
import type {
  ExecutionOwnerRecord,
  OwnedWorktree,
  WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import {
  isOwnedWorktreeReleased,
  readOwnedWorktreeBranch,
  type ReleasedWorktree,
  type RunWorktreeRelease,
} from '../../services/cleanup/run-worktree';
import { joinReplies, PublicMessageError, type ReplyText } from '../../utils/public-message';
import { operatorDeclarations } from '../operator-declarations';
import { resolveRunActorRole, type RunActor } from '../run-authorization';
import { getLog, type OperationContext } from './context';
import { executorRefusal, isCancellableRun, probeRunExecutor } from './run-executor-probe';
import {
  abandonObstacle,
  cancelRunAndCleanup,
  collectRunTree,
  findParentBlockedOn,
  holdLines,
  isSubrun,
  reclaimCancelledRunContainer,
  stopLiveOwner,
  stopRunTree,
  unreadSubruns,
  type AbandonAttemptResult,
  type AbandonOwnerOutcome,
  type AbandonWorkflowResult,
  type StoppedRunTree,
} from './teardown';

/** Report each removed worktree with the branch that keeps its committed work. */
export function describeReleasedWorktrees(released: readonly ReleasedWorktree[] = []): ReplyText[] {
  return released.map(({ path, branch, branchDeleted }) => {
    const rest = `with any uncommitted changes; ${
      branchDeleted ? `branch ${branch} had no commits and was deleted` : `branch ${branch} is kept`
    }.`;
    return {
      message: `Removed worktree ${path} ${rest}`,
      publicMessage: `Removed a worktree ${rest}`,
    };
  });
}

/**
 * Why abandon left a run unchanged.
 *
 * `not_running`: the run is completed, or cancelled with no worktree left to release (its
 *   isolation record says destroyed and the checkout is gone), or its state changed while
 *   abandon was recording.
 * `not_stopped`: a process that executes the run or an unfinished sub-run may not be killed, could
 *   not be asked, or could not be stopped; or, for `/reset` only, a run it
 *   would cancel has a pending or running sub-run, or its sub-runs could not all be read.
 *
 * The message states the reason and what the operator can do; private surfaces show it as is.
 * The refusals `/reset` can give also say what may be shown in public.
 */
export type AbandonRefusal = 'not_running' | 'not_stopped';

export class AbandonRefusedError extends PublicMessageError {
  constructor(
    readonly reason: AbandonRefusal,
    message: string,
    publicMessage?: string
  ) {
    super(message, { publicMessage });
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
 * `cancelled` releases the run's worktree lock and resource slot, so its process and those of
 * its unfinished sub-runs are stopped first, whatever their rows say. A process that must not be
 * killed (`stopRunTree`) refuses the abandon, which names the run to cancel instead. When nothing
 * answers, the result carries the recorded owner facts; no timer, age, or PID decides that the
 * run is dead.
 */
export async function abandonWorkflow(
  ctx: OperationContext,
  runId: string,
  actor: RunActor
): Promise<AbandonWorkflowResult & { owner: AbandonOwnerOutcome }> {
  const run = await ctx.getRunOrThrow(runId, 'operations.workflow_abandon_lookup_failed');
  await ctx.assertMayAct(run, actor, 'abandon');
  await assertAbandonable(ctx, run);
  const tree = await stopRunTree(ctx, run);
  if (tree.kind === 'not_stopped') throw new AbandonRefusedError('not_stopped', tree.message);
  const { owner } = tree;
  const result = await recordAbandonment(ctx, run, tree);
  const { warnings, releasedWorktrees } = await releaseAbandonedWorktrees(ctx, run, result, tree);
  if (result.cancelled) warnings.push(...(await releaseEndedRun(ctx, run.id)));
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

/** Release the checkouts of the abandoned tree, deepest descendants first and the root's last. */
async function releaseAbandonedWorktrees(
  ctx: OperationContext,
  run: WorkflowRun,
  result: AbandonAttemptResult,
  tree: StoppedRunTree
): Promise<CheckoutRelease> {
  const checkouts = groupByCheckout([run, ...result.cancelledDescendants]);
  await checkCheckoutOwners(ctx, checkouts, {
    run,
    ...tree,
    cascadeFailures: result.cascadeFailures,
  });
  const { warnings, releasedWorktrees } = await releaseCheckouts(ctx, checkouts.reverse());
  return { warnings: [...(result.cleanupWarnings ?? []), ...warnings], releasedWorktrees };
}

interface CheckoutRelease {
  warnings: string[];
  releasedWorktrees: ReleasedWorktree[];
}

/**
 * Release each checkout nothing keeps, and report each one kept. Any run whose proof names a
 * checkout can release it; without a proof one run reports it, and nothing is removed.
 */
async function releaseCheckouts(
  ctx: OperationContext,
  checkouts: readonly Checkout[]
): Promise<CheckoutRelease> {
  const warnings: string[] = [];
  const releasedWorktrees: ReleasedWorktree[] = [];
  for (const checkout of checkouts) {
    warnings.push(...(await reportCheckout(ctx, checkout)));
    if (checkout.causes.length > 0) continue;
    const { runs, proven } = checkout;
    for (const row of proven.length > 0 ? [...proven].reverse() : runs.slice(0, 1)) {
      const release = await releaseRunWorktree(ctx, row);
      warnings.push(...release.warnings);
      if (!release.released) continue;
      releasedWorktrees.push(release.released);
      break;
    }
  }
  return { warnings, releasedWorktrees };
}

/** Why a checkout is kept, with the run that could not be accounted for. */
type RetentionCause = { run: WorkflowRun } & (
  | { kind: 'silent_subrun' | 'no_owner_recorded' | 'held' }
  /** `where` is the host or the user the owner ran as. */
  | { kind: 'owner_elsewhere'; where: string }
  /** `detail` is one or more whole sentences. */
  | { kind: 'check_failed'; detail: string }
  /** `count` sub-runs of `run` are still unfinished. */
  | { kind: 'subruns_not_recorded'; count: number }
);

/** What asking a run's owner found: its checkout may go only when there is no cause. */
interface WorktreeOwnerCheck {
  causes: RetentionCause[];
  /** The holds the check set, which are the run's own and not about its checkout. */
  holds: string[];
}

const ACCOUNTED_FOR: WorktreeOwnerCheck = { causes: [], holds: [] };

/** The run abandon was given, with what stopping its tree found; `/reset` stops no tree. */
type AbandonedRoot = { run: WorkflowRun } & Pick<StoppedRunTree, 'owner' | 'outcomes'> &
  Pick<AbandonAttemptResult, 'cascadeFailures'>;

async function checkWorktreeOwner(
  ctx: OperationContext,
  row: WorkflowRun,
  root?: AbandonedRoot
): Promise<WorktreeOwnerCheck> {
  const unreachable = unreachableOwner(row, readExecutionOwner(row.metadata), root);
  if (unreachable) return { causes: [unreachable], holds: [] };
  if (root && isSubrun(root.run) && root.owner.kind === 'no_owner_answered')
    return { causes: [{ kind: 'silent_subrun', run: root.run }], holds: [] };
  // The cancellation already returned and stored the root's own hold.
  if (root?.run.id === row.id)
    return { causes: root.owner.hold ? [{ kind: 'held', run: row }] : [], holds: [] };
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
  const failed = (detail: string): WorktreeOwnerCheck => ({
    causes: [{ kind: 'check_failed', run: row, detail }],
    holds: [],
  });
  let outcome: Awaited<ReturnType<typeof stopLiveOwner>>;
  try {
    outcome = await stopLiveOwner(ctx, row);
  } catch (err) {
    getLog().warn({ err, runId: row.id }, 'operations.workflow_abandon_child_owner_check_failed');
    return failed(`${(err as Error).message}.`);
  }
  return outcome.kind === 'not_stopped'
    ? failed(outcome.message)
    : ownerOutcomeForRelease(row, outcome);
}

/**
 * What keeps a run's checkout once its owner was stopped or did not answer. A sub-run can execute
 * inside an enclosing run without an endpoint of its own, so its silence does not show that
 * execution stopped: it keeps the checkout under abandon and `/reset` alike.
 */
function ownerOutcomeForRelease(
  row: WorkflowRun,
  outcome: AbandonOwnerOutcome
): WorktreeOwnerCheck {
  if (isSubrun(row) && outcome.kind === 'no_owner_answered')
    return { causes: [{ kind: 'silent_subrun', run: row }], holds: [] };
  return outcome.hold
    ? { causes: [{ kind: 'held', run: row }], holds: holdLines(outcome) }
    : ACCOUNTED_FOR;
}

/** What to say of a checkout: stored on each of its runs, returned once. */
async function reportCheckout(ctx: OperationContext, checkout: Checkout): Promise<string[]> {
  const lines = [...checkout.holds];
  if (checkout.causes.length > 0) lines.push(await describeKeptCheckout(ctx, checkout));
  const unstored: string[] = [];
  for (const run of checkout.runs)
    unstored.push(...(await persistCleanupWarnings(ctx, run, lines)));
  return [...unstored, ...lines];
}

/** A kept checkout in one message: its path, every cause, and the step that removes it. */
async function describeKeptCheckout(ctx: OperationContext, checkout: Checkout): Promise<string> {
  const { proven, causes } = checkout;
  // The run whose repeated abandon walks the whole tree.
  const run = proven.find(row => !isSubrun(row)) ?? proven[0];
  return [
    `Retained checkout ${run.working_path ?? '(missing)'} of run ${run.id}:`,
    ...causes.map(describeCause),
    await nextStep(ctx, run, causes),
  ].join(' ');
}

function describeCause(cause: RetentionCause): string {
  const { run } = cause;
  const named = isSubrun(run)
    ? `sub-run ${run.id} (${run.parent_run_id === null ? 'parent record deleted' : `parent ${run.parent_run_id}`})`
    : `run ${run.id}`;
  switch (cause.kind) {
    case 'silent_subrun':
      return `No owner answered for ${named}, so the execution that encloses it may still use this checkout.`;
    case 'no_owner_recorded':
      return `No execution owner is recorded for ${named}.`;
    case 'owner_elsewhere':
      return `The execution owner belongs to ${cause.where} for ${named}.`;
    case 'check_failed':
      return `The owner of ${named} could not be checked or stopped: ${cause.detail}`;
    case 'held':
      return `Not every process of ${named} is confirmed stopped, so it is held.`;
    case 'subruns_not_recorded':
      return `${String(cause.count)} sub-run(s) of ${named} could not be recorded cancelled.`;
  }
}

/**
 * The step that removes a kept checkout. Abandoning again is advised only where it can succeed:
 * it asks each owner again, and a sub-run no process answers for stays silent.
 */
async function nextStep(
  ctx: OperationContext,
  run: WorkflowRun,
  causes: readonly RetentionCause[]
): Promise<string> {
  const again = `run ${run.id} again with runAbandon (on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}\`)`;
  if (causes.some(({ kind }) => kind === 'subruns_not_recorded' || kind === 'check_failed'))
    return `Abandon ${again}; its answer says what is left.`;
  const held = causes.some(({ kind }) => kind === 'held');
  const elsewhere = causes.filter(({ kind }) => kind === 'owner_elsewhere');
  const withdraw = 'Stop what still runs and withdraw the hold.';
  if (!causes.some(({ kind, run }) => kind === 'no_owner_recorded' || isSubrun(run)))
    return [
      ...(held ? [withdraw] : []),
      elsewhere.length > 0
        ? // Only the host of this run's own owner can account for it.
          `Stop that owner, then abandon ${again}${elsewhere.some(cause => cause.run.id === run.id) ? ' from its host and user' : ''}.`
        : `Then abandon ${again}.`,
    ].join(' ');
  return [
    'Cancellation is recorded, and abandoning again does not remove this checkout.',
    'Inspect the owning execution and make sure it has ended; stop it only if you intend to stop its whole scope.',
    ...(held ? [withdraw] : []),
    ...(elsewhere.length > 0 ? ["Do this from that owner's host and user."] : []),
    await completeStep(ctx, run),
  ].join(' ');
}

/** How to remove the checkout `run` created once nothing uses it, by the branch on its record. */
async function completeStep(ctx: OperationContext, run: WorkflowRun): Promise<string> {
  const { isolationComplete, isolationList } = operatorDeclarations;
  const list = `${isolationList.name} (on the CLI: \`archon ${isolationList.cli.command.join(' ')}\`)`;
  let branch: string | undefined;
  try {
    branch = await readOwnedWorktreeBranch(run, ctx.hostStore.isolation);
  } catch (err) {
    getLog().warn({ err, runId: run.id }, 'operations.workflow_abandon_branch_read_failed');
    return `Its isolation record could not be read (${(err as Error).message}). Find its branch with ${list}, then remove it with ${isolationComplete.name}.`;
  }
  if (branch === undefined)
    return `No active isolation record matches this checkout, so inspect the directory and ${list} before you remove it by hand.`;
  return `Then remove the checkout and its local branch with ${isolationComplete.name} (on the CLI: \`archon ${isolationComplete.cli.command.join(' ')} --branch ${shellWord(branch)}\`), which refuses, and says why, while the checkout holds work not saved elsewhere or a run can still claim it.`;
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

/** Why abandon cannot ask `row`'s execution owner from here, or undefined when it can. */
function unreachableOwner(
  row: WorkflowRun,
  recorded: ExecutionOwnerRecord | undefined,
  root: AbandonedRoot | undefined
): RetentionCause | undefined {
  if (!recorded)
    return root?.run.id === row.id && root.owner.kind === 'stopped'
      ? undefined
      : { kind: 'no_owner_recorded', run: row };
  if (recorded.host !== hostname())
    return { kind: 'owner_elsewhere', run: row, where: `host ${recorded.host}` };
  return process.getuid && recorded.uid !== process.getuid()
    ? { kind: 'owner_elsewhere', run: row, where: `uid ${String(recorded.uid)}` }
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
 * owner. The refusal names what does: abandon of the parent, which cascades to its
 * descendants, or, while a process under it has to stay, what ends that process. Sub-runs
 * carry their parent's origin (`createChildRun`), so every row of a tree belongs to this
 * conversation; a tree row can only turn pending or running after this check by a probed
 * row changing status or a new resumable row appearing, and `assertSnapshotProbed` refuses
 * both.
 *
 * A sub-run cancelled before this reset can still work in a checkout reset would release, so its
 * owner is checked too. It counts for nothing else here.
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
  const role = await resolveRunActorRole(actor, ctx.getUserRole);
  const probed = await ctx.store.listResumableRunsForConversation(conversationId);
  for (const run of probed) ctx.assertAuthorized(run, actor, 'abandon', role);
  const cancelledBefore = await readCancelledSubruns(ctx, probed);
  await assertNoExecutorAnswers(ctx, probed);
  const runs = await ctx.store.cancelResumableRunsForConversation(conversationId, locked => {
    for (const run of locked) ctx.assertAuthorized(run, actor, 'abandon', role);
    assertSnapshotProbed(probed, locked);
  });
  // A checkout only sub-runs cancelled before work in is not this reset's to release.
  const checkouts = groupByCheckout([...runs, ...cancelledBefore]).filter(checkout =>
    checkout.runs.some(run => runs.includes(run))
  );
  await checkCheckoutOwners(ctx, checkouts);
  const cleanupWarnings: string[] = [];
  let blockedParentRunId: string | null = null;
  for (const run of runs) {
    cleanupWarnings.push(...(await reclaimCancelledRunContainer(ctx, run)));
    const blocked = await findParentBlockedOn(ctx, run);
    if (blockedParentRunId === null) blockedParentRunId = blocked;
  }
  const { warnings, releasedWorktrees } = await releaseCheckouts(ctx, checkouts);
  cleanupWarnings.push(...warnings);
  // What keeps a checkout may still write the scratch of the runs that created it.
  const kept = new Set(
    checkouts.flatMap(({ causes, proven }) => (causes.length > 0 ? proven : []))
  );
  for (const run of runs)
    if (!kept.has(run)) cleanupWarnings.push(...(await releaseEndedRun(ctx, run.id)));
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

const RUNS_CHANGED =
  "The conversation's resumable runs changed while reset checked them; no run was changed. Retry /reset.";

/** The refusal of a whole reset, with why for each run it judged. */
function resetRefused(refusals: readonly ReplyText[]): AbandonRefusedError {
  const { message, publicMessage } = joinReplies([
    {
      message: 'Reset refused; no run was changed and the session and workspace binding were kept.',
    },
    ...refusals,
  ]);
  return new AbandonRefusedError('not_stopped', message, publicMessage);
}

/**
 * The sub-runs already cancelled under the runs reset would cancel, each once.
 *
 * Refuses the whole reset, naming each sub-run, while a run it would cancel has a pending or
 * running descendant (a row reset leaves alone), or its descendants could not all be read. It
 * advises abandoning the run only when abandon would take it now (`abandonObstacle`).
 */
async function readCancelledSubruns(
  ctx: OperationContext,
  runs: WorkflowRun[]
): Promise<WorkflowRun[]> {
  const cancelled = new Map<string, WorkflowRun>();
  const refusals: ReplyText[] = [];
  const named = new Set<string>();
  for (const run of runs) {
    const tree = await collectRunTree(ctx, run);
    if (tree.unread[0] !== undefined) {
      refusals.push({
        message: unreadSubruns(run, tree.unread[0]).message,
        publicMessage: `The sub-runs of run ${tree.unread[0].runId} could not be read, so a process may still execute one. Try again once the run store can read them.`,
      });
      continue;
    }
    for (const row of tree.runs) if (row.status === 'cancelled') cancelled.set(row.id, row);
    const live = tree.runs.filter(
      row => row.id !== run.id && !named.has(row.id) && isCancellableRun(row)
    );
    if (live.length === 0) continue;
    for (const { id } of live) named.add(id);
    const obstacle = await abandonObstacle(ctx, run);
    const running =
      `Run ${run.id} (${run.status}) has ${live.map(row => `sub-run ${row.id} still ${row.status}`).join(', ')}; ` +
      'reset never stops a running run. ';
    refusals.push(
      obstacle === undefined
        ? {
            message: `${running}Abandon run ${run.id} with runAbandon (on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}\`) to stop its whole tree, or wait for its sub-runs to end, then retry /reset.`,
          }
        : {
            message: `${running}${obstacle} Then retry /reset.`,
            // The obstacle can repeat the words of a failed read.
            publicMessage: `${running}Wait for its sub-runs to end, then retry /reset.`,
          }
    );
  }
  if (refusals.length > 0) throw resetRefused(refusals);
  return [...cancelled.values()];
}

/** Refuse the whole reset, naming each run, while any run's executor answers or cannot be asked. */
async function assertNoExecutorAnswers(ctx: OperationContext, runs: WorkflowRun[]): Promise<void> {
  const refusals: ReplyText[] = [];
  for (const run of runs) {
    const executor = await probeRunExecutor(ctx, run);
    if (executor.kind !== 'absent') refusals.push({ message: executorRefusal(run, executor) });
  }
  if (refusals.length > 0) throw resetRefused(refusals);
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
    throw new AbandonRefusedError('not_running', RUNS_CHANGED, RUNS_CHANGED);
}

/** One checkout of the runs being abandoned, with every run of them that works in it. */
interface Checkout {
  runs: WorkflowRun[];
  /** The runs whose creation proof names it: only they can release it; any of `runs` can keep it. */
  proven: WorkflowRun[];
  /** Why it is kept; empty when it may be released. */
  causes: RetentionCause[];
  holds: string[];
}

/**
 * Group the runs by checkout, in the order of `runs`. A creation proof decides the checkout, so
 * one path created twice is two checkouts; a run without a proof works in the checkout of the
 * first proven run on its path, or shares an unproven one with the other runs there.
 */
function groupByCheckout(runs: readonly WorkflowRun[]): Checkout[] {
  const checkouts = new Map<WorkflowRun, Checkout>();
  for (const run of runs) {
    const onPath = runs.filter(
      other => run.working_path !== null && other.working_path === run.working_path
    );
    const own = readOwnedWorktree(run.metadata);
    const proof = own ?? onPath.map(other => readOwnedWorktree(other.metadata)).find(Boolean);
    const first = proof
      ? runs.find(other => sameWorktreeProof(readOwnedWorktree(other.metadata), proof))
      : onPath[0];
    const key = first ?? run;
    const checkout = checkouts.get(key) ?? { runs: [], proven: [], causes: [], holds: [] };
    checkouts.set(key, checkout);
    checkout.runs.push(run);
    if (own) checkout.proven.push(run);
  }
  return [...checkouts.values()];
}

/**
 * Ask the owner of every run that works in a checkout and record what keeps it: any of its runs
 * can, with a creation proof or without. The checkout of a proven `root` is also kept while any
 * descendant, wherever it works, is unaccounted for or not recorded cancelled. Nothing removes a
 * checkout without a proven run, so its owners are asked only when they can keep the root's.
 */
async function checkCheckoutOwners(
  ctx: OperationContext,
  checkouts: readonly Checkout[],
  root?: AbandonedRoot
): Promise<void> {
  const rootCheckout = root && checkouts.find(({ proven }) => proven.includes(root.run));
  if (rootCheckout && root.cascadeFailures > 0)
    addCauses(rootCheckout, [
      { kind: 'subruns_not_recorded', run: root.run, count: root.cascadeFailures },
    ]);
  for (const checkout of checkouts) {
    const removable = checkout.proven.length > 0;
    if (!removable && !rootCheckout) continue;
    for (const run of checkout.runs) {
      const { causes, holds } = await checkWorktreeOwner(ctx, run, root);
      checkout.holds.push(...holds);
      if (removable) addCauses(checkout, causes);
      if (rootCheckout) addCauses(rootCheckout, causes);
    }
  }
}

/** Add each cause once: runs of one tree can share one, such as a silent selected sub-run. */
function addCauses({ causes }: Checkout, added: readonly RetentionCause[]): void {
  for (const cause of added)
    if (!causes.some(({ kind, run }) => kind === cause.kind && run.id === cause.run.id))
      causes.push(cause);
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
