import { tellOperator } from '@archon/paths/operator-warning';
import { ISOLATION_ENV_ID_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { hostname } from 'node:os';
import { readRunEndUsage } from '@archon/workflows/run-end-usage';
import { releaseEndedRun } from '@archon/workflows/run-scratch';
import {
  CANCELLATION_NOOP_WORKFLOW_STATUSES,
  isContainerRun,
  isRunBlockedOnChild,
  readExecutionOwner,
} from '@archon/workflows/schemas/workflow-run';
import type { ExecutionOwnerRecord, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { ReleasedWorktree } from '../../services/cleanup/run-worktree';
import {
  DetachedRunOwnerUnavailableError,
  type DetachedRunStopTarget,
} from '../../services/run-owner-stop';
import { unprovenOwnerAdvice } from '../../services/run-owner-endpoint';
import { z } from 'zod';
import { holdUnconfirmed } from '@archon/workflows/run-hold';
import { describeHold, type Hold } from '@archon/workflows/schemas/hold';
import {
  inheritedStopRequest,
  type RunStopRequest,
} from '@archon/workflows/schemas/run-stop-request';
import type { RunActor } from '../run-authorization';
import { getLog, type OperationContext } from './context';
import { executorRefusal, probeRunExecutor } from './run-executor-probe';

/**
 * What abandon found at the run's live-owner endpoint before it recorded `cancelled`.
 *
 * `stopped`: an owner answered and its process was stopped. `unconfirmed` names each node
 * process tree, or output holder, the stop could not confirm gone, and `hold` is the run hold
 * set for them.
 * `no_owner_answered`: nothing is listening at the endpoint on this host. Recording
 * `cancelled` is then the operator's explicit call that the run is dead, so the
 * recorded facts travel with the result for every surface to show.
 */
export type AbandonOwnerOutcome =
  | { kind: 'stopped'; pid: number; unconfirmed: string[]; hold?: Hold }
  | {
      kind: 'no_owner_answered';
      /** The connection error that showed nothing answered. */
      detail: string;
      /** Host and pid of the process that last executed the run; absent on older runs. */
      recordedOwner: ExecutionOwnerRecord | undefined;
      lastActivityAt: Date | null;
      /** The host abandon ran on, which is the only host whose endpoint it could ask. */
      thisHost: string;
      /** The user abandon ran as; its endpoint directory is scoped to this uid on POSIX. */
      thisUid: number | undefined;
      /** Set when a sub-run of the run is held: it works on the run's slots. */
      hold?: Hold;
    };

/**
 * The owner outcome as every surface carries it: `AbandonOwnerOutcome` with the stop's
 * warnings left to the result's own `cleanupWarnings`, and the facts serializable.
 */
export const abandonOwnerSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('stopped'), pid: z.number() }),
  z.object({
    outcome: z.literal('no_owner_answered'),
    /** The connection error that showed nothing answered. */
    detail: z.string(),
    /** The host abandon ran on, the only host whose endpoint it could ask. */
    thisHost: z.string(),
    /** The user abandon ran as; null where the platform has no uid. */
    thisUid: z.number().nullable(),
    /** The process that last executed the run; null on runs that predate owner recording. */
    recordedOwner: z
      .object({ host: z.string(), pid: z.number(), uid: z.number().optional() })
      .nullable(),
    lastActivityAt: z.string().nullable(),
  }),
]);
export type AbandonOwner = z.infer<typeof abandonOwnerSchema>;

export function abandonOwnerFacts(outcome: AbandonOwnerOutcome): AbandonOwner {
  if (outcome.kind === 'stopped') return { outcome: 'stopped', pid: outcome.pid };
  const recorded = outcome.recordedOwner;
  return {
    outcome: 'no_owner_answered',
    detail: outcome.detail,
    thisHost: outcome.thisHost,
    thisUid: outcome.thisUid ?? null,
    recordedOwner: recorded
      ? {
          host: recorded.host,
          pid: recorded.pid,
          ...(recorded.uid === undefined ? {} : { uid: recorded.uid }),
        }
      : null,
    lastActivityAt: outcome.lastActivityAt?.toISOString() ?? null,
  };
}

/**
 * Operator-facing lines describing the owner outcome, shared by cancel's refusal and every
 * abandon surface so none of them words the cross-host warning differently.
 */
export function describeAbandonOwner(owner: AbandonOwner): string[] {
  if (owner.outcome === 'stopped')
    return [`Stopped the run's live owner process (pid ${String(owner.pid)}) first.`];
  const lines = [
    `No live owner answered for this run on this host (${owner.thisHost}; ${owner.detail}).`,
  ];
  const recorded = owner.recordedOwner;
  lines.push(
    recorded
      ? `Recorded owner: host ${recorded.host}, pid ${String(recorded.pid)}.`
      : 'Recorded owner: none (the run predates owner recording).'
  );
  lines.push(`Last activity: ${owner.lastActivityAt ?? 'none recorded'}.`);
  if (recorded && recorded.host !== owner.thisHost) {
    lines.push(
      `The recorded owner is on another host (${recorded.host}). Abandon cannot reach or stop a process there; ` +
        'if it is still running, it keeps running after this run is marked cancelled.'
    );
  } else if (
    recorded?.uid !== undefined &&
    owner.thisUid !== null &&
    recorded.uid !== owner.thisUid
  ) {
    lines.push(
      `The recorded owner ran as another user (uid ${String(recorded.uid)}), and abandon runs as ` +
        `uid ${String(owner.thisUid)}. Abandon can only reach owners running as its own user; ` +
        'if it is still running, it keeps running after this run is marked cancelled.'
    );
  }
  return lines;
}

export interface AbandonWorkflowResult {
  run: WorkflowRun;
  /** Whether this call won the state transition to `cancelled`. */
  cancelled: boolean;
  /**
   * Number of sub-run descendants that could not be recorded cancelled (best-effort;
   * failures are also logged). Non-zero means part of the tree may still be alive.
   */
  cascadeFailures: number;
  cleanupWarnings?: string[];
  /** Worktrees removed because their run was abandoned; `branchDeleted` says whether its branch went too. */
  releasedWorktrees?: ReleasedWorktree[];
  /**
   * When the abandoned run was itself a `workflow:` sub-run and its parent is
   * paused blocked on it: the parent's run id. Nothing auto-resumes that parent
   * (the hook only fires from inside the child's own execution) — the user should
   * resume it (it reads this sub-run's outcome) or abandon it too.
   */
  blockedParentRunId: string | null;
}

export interface AbandonAttemptResult extends AbandonWorkflowResult {
  cancelledDescendants: WorkflowRun[];
}

/**
 * A live owner that could not be stopped. `next` is `'abandon'` only where `message` advises
 * abandoning the run once its process is confirmed gone; one switch writes both, so they agree.
 */
export interface OwnerNotStopped {
  kind: 'not_stopped';
  message: string;
  next?: 'abandon';
}

function ownerNotStopped(
  runId: string,
  error: DetachedRunOwnerUnavailableError & { reason: 'unproven' | undefined }
): OwnerNotStopped {
  switch (error.reason) {
    case 'unproven':
      return {
        kind: 'not_stopped',
        message:
          `Run ${runId}'s process could not be reached, and it may still be running ` +
          `(${error.detail}). The run was not changed. ${unprovenOwnerAdvice(runId)}`,
      };
    case undefined:
      return {
        kind: 'not_stopped',
        message:
          `Could not ask run ${runId}'s owner endpoint whether an owner is live ` +
          `(${error.detail}). The run was not changed. Try again; if the endpoint keeps failing, ` +
          "confirm the run's process is gone before you abandon the run.",
        next: 'abandon',
      };
  }
}

/**
 * Record one stopped sub-run `cancelled` and release what it used; `warnings` says what could not
 * be released. A lost cancel whose re-read shows the child already settled (completed or
 * cancelled meanwhile) is not a failure, and releases nothing: whoever recorded the end does.
 */
async function recordSubrunCancelled(
  ctx: OperationContext,
  child: WorkflowRun
): Promise<
  { kind: 'cancelled'; run: WorkflowRun; warnings: string[] } | { kind: 'completed' | 'failed' }
> {
  const childId = child.id;
  try {
    if ((await cancelByOperator(ctx, childId)).cancelled)
      return { kind: 'cancelled', run: child, warnings: await releaseEndedRun(ctx, childId) };
    const current = await ctx.store.getWorkflowRun(childId);
    if (current?.status === 'cancelled') return { kind: 'cancelled', run: current, warnings: [] };
    if (current && CANCELLATION_NOOP_WORKFLOW_STATUSES.includes(current.status))
      return { kind: 'completed' };
    getLog().warn({ childId }, 'operations.workflow_abandon_cascade_cancel_failed');
    tellOperator(
      `Sub-run ${childId} was not cancelled: its status is '${current?.status ?? 'missing'}'.`
    );
  } catch (err) {
    getLog().warn({ err, childId }, 'operations.workflow_abandon_cascade_cancel_failed');
    tellOperator(`Sub-run ${childId} was not cancelled: ${(err as Error).message}`);
  }
  return { kind: 'failed' };
}

/**
 * If `run` is a `workflow:` sub-run whose PARENT is currently paused blocked on it —
 * a 1:1 child, or one of the children a fan-out waits on — return the parent's run
 * id. Abandoning the child strands that parent (nothing re-fires the auto-resume hook
 * for a terminal-via-abandon child), so callers must tell the user to resume it (it
 * reads this child's outcome) or abandon the parent too.
 * Best-effort: lookup failures are logged and read as "no blocked parent".
 */
export async function findParentBlockedOn(
  ctx: OperationContext,
  run: WorkflowRun
): Promise<string | null> {
  if (!run.parent_run_id) return null;
  try {
    const parent = await ctx.store.getWorkflowRun(run.parent_run_id);
    // Shared invariant (isRunBlockedOnChild, over readChildBlock) — the same reader the
    // auto-resume hook uses, so the two can't drift.
    if (parent && isRunBlockedOnChild(parent, run.id)) return parent.id;
    return null;
  } catch (err) {
    getLog().warn(
      { err, runId: run.id, parentRunId: run.parent_run_id },
      'operations.workflow_abandon_parent_lookup_failed'
    );
    tellOperator(
      `Whether run ${run.parent_run_id} waits on run ${run.id} could not be read: ${(err as Error).message}`
    );
    return null;
  }
}

/** Reclaim a container owned by a run this process successfully cancelled. */
export async function reclaimCancelledRunContainer(
  ctx: OperationContext,
  run: WorkflowRun
): Promise<string[]> {
  if (!isContainerRun(run) || typeof run.metadata?.[ISOLATION_ENV_ID_METADATA_KEY] !== 'string') {
    return [];
  }
  try {
    await ctx.reclaimContainerEnv(
      run.metadata[ISOLATION_ENV_ID_METADATA_KEY],
      ctx.hostStore.isolation
    );
  } catch (err) {
    getLog().warn({ err, runId: run.id }, 'operations.workflow_abandon_container_reclaim_failed');
    tellOperator(`The container of run ${run.id} could not be removed: ${(err as Error).message}`);
    return [
      `Could not reclaim container environment ${run.metadata[ISOLATION_ENV_ID_METADATA_KEY]} for run ${run.id}; resources may remain allocated. Inspect the managed containers before retrying cleanup.`,
    ];
  }
  return [];
}

/**
 * Record the run `cancelled` by its operator, with its unfinished sub-runs. The caller has
 * stopped the owners of all of them (`stopRunTree`): when that left process trees unconfirmed
 * the runs are already held, so their slots and checkout stay occupied and nothing of the run
 * tree's scratch or resources is released (`nothingCanWrite`): its commands may still write
 * there. A run already cancelled has only its sub-runs left to record.
 */
export async function cancelRunAndCleanup(
  ctx: OperationContext,
  run: WorkflowRun,
  { owner, runs }: StoppedRunTree
): Promise<AbandonAttemptResult> {
  const alreadyCancelled = run.status === 'cancelled';
  let cancelled = false;
  try {
    if (!alreadyCancelled)
      ({ cancelled } = await cancelByOperator(
        ctx,
        run.id,
        owner.kind === 'stopped' ? owner.unconfirmed : []
      ));
  } catch (error) {
    const err = error as Error;
    getLog().error(
      { err, errorType: err.constructor.name, runId: run.id },
      'operations.workflow_abandon_failed'
    );
    throw new Error(`Failed to abandon workflow run ${run.id}: ${err.message}`);
  }

  const cascade =
    cancelled || alreadyCancelled
      ? await recordSubrunsCancelled(ctx, run, runs)
      : { failures: 0, cancelledDescendants: [], warnings: [] };
  const blockedParentRunId = cancelled ? await findParentBlockedOn(ctx, run) : null;

  // Reclaim only when our cancel won the CAS. A miss means another lifecycle
  // owner now controls the run and its environment.
  const cleanupWarnings = [
    ...cascade.warnings,
    ...holdLines(owner),
    ...(cancelled ? await reclaimCancelledRunContainer(ctx, run) : []),
  ];
  return {
    run,
    cancelled,
    cancelledDescendants: cascade.cancelledDescendants,
    cascadeFailures: cascade.failures,
    blockedParentRunId,
    ...(cleanupWarnings.length > 0 ? { cleanupWarnings } : {}),
  };
}

/** Record the stopped sub-runs of `root` cancelled (`recordSubrunCancelled`). */
async function recordSubrunsCancelled(
  ctx: OperationContext,
  root: WorkflowRun,
  runs: readonly WorkflowRun[]
): Promise<{ failures: number; cancelledDescendants: WorkflowRun[]; warnings: string[] }> {
  const cancelledDescendants = runs.filter(row => row.id !== root.id && row.status === 'cancelled');
  const warnings: string[] = [];
  let failures = 0;
  for (const child of unfinishedSubruns(root, runs)) {
    const outcome = await recordSubrunCancelled(ctx, child);
    if (outcome.kind === 'failed') failures++;
    if (outcome.kind !== 'cancelled') continue;
    cancelledDescendants.push(outcome.run);
    warnings.push(...outcome.warnings);
  }
  return { failures, cancelledDescendants, warnings };
}

/** The hold the stop set, as a cleanup warning names it. */
export function holdLines(owner: AbandonOwnerOutcome): string[] {
  return owner.hold ? [`Set ${describeHold(owner.hold)}`] : [];
}

/** No process executes the run on this host; the recorded facts say who last did. */
export type OwnerlessRun = Extract<AbandonOwnerOutcome, { kind: 'no_owner_answered' }>;

/** What a run's own endpoint said to a stop. A lease has stopped nothing yet. */
type OwnerLease =
  | { kind: 'leased'; target: DetachedRunStopTarget }
  /** A live owner that cannot be stopped from outside: this process, a server, a foreground run. */
  | { kind: 'answers' }
  | OwnerlessRun
  | OwnerNotStopped;

async function leaseOwner(ctx: OperationContext, run: WorkflowRun): Promise<OwnerLease> {
  if (ctx.isRunOwnedByThisProcess(run.id)) return { kind: 'answers' };
  try {
    return { kind: 'leased', target: await ctx.requestDetachedRunStop(run.id) };
  } catch (error) {
    if (!(error instanceof DetachedRunOwnerUnavailableError)) throw error;
    if (error.reason === 'not_detached') return { kind: 'answers' };
    if (error.reason === 'unreachable')
      return {
        kind: 'no_owner_answered',
        detail: error.detail,
        recordedOwner: readExecutionOwner(run.metadata),
        lastActivityAt: run.last_activity_at,
        thisHost: hostname(),
        thisUid: process.getuid?.(),
      };
    return ownerNotStopped(run.id, error as typeof error & { reason: 'unproven' | undefined });
  }
}

/** Stop the owner `target` leases. What it left is not held yet: the caller does that. */
async function stopLeasedOwner(
  run: WorkflowRun,
  target: DetachedRunStopTarget
): Promise<Extract<AbandonOwnerOutcome, { kind: 'stopped' }> | OwnerNotStopped> {
  try {
    const { warnings } = await target.stop();
    return { kind: 'stopped', pid: target.pid, unconfirmed: warnings };
  } catch (error) {
    return {
      kind: 'not_stopped',
      message:
        `Could not stop the live owner of run ${run.id} (pid ${String(target.pid)}): ` +
        `${(error as Error).message}. The run was not changed. Try again. If it fails again, ` +
        "check that the run's owner and the processes it started are still this run's before you act on them.",
    };
  }
}

/** Hold `run` for what stopping its owner could not confirm gone, before anyone records it. */
async function withHold(
  ctx: OperationContext,
  run: WorkflowRun,
  outcome: AbandonOwnerOutcome
): Promise<AbandonOwnerOutcome> {
  const hold = await holdUnconfirmed(
    ctx.store,
    run,
    outcome.kind === 'stopped' ? outcome.unconfirmed : []
  );
  return hold ? { ...outcome, hold } : outcome;
}

/**
 * Stop the run's live owner through the shared stop path, or report that none answered. A
 * process tree the stop could not confirm gone holds the run here, before any caller records
 * it ended or releases what it used.
 * `not_stopped` means an owner answered but could not be stopped, or the endpoint could
 * not be asked; nothing about the run has changed.
 */
export async function stopLiveOwner(
  ctx: OperationContext,
  run: WorkflowRun
): Promise<AbandonOwnerOutcome | OwnerNotStopped> {
  const lease = await leaseOwner(ctx, run);
  if (lease.kind === 'answers')
    return {
      kind: 'not_stopped',
      message: executorRefusal(run, {
        kind: 'answers',
        endpointRunId: run.id,
        recordedOwners: [readExecutionOwner(run.metadata)],
      }),
    };
  if (lease.kind !== 'leased') return lease;
  const outcome = await stopLeasedOwner(run, lease.target);
  return outcome.kind === 'stopped' ? withHold(ctx, run, outcome) : outcome;
}

/** A stopped run tree: every live owner is stopped, and its run held if that is unconfirmed. */
export interface StoppedRunTree {
  kind: 'tree_stopped';
  /** Every run of the tree, the root first, as read before the stop. */
  runs: readonly WorkflowRun[];
  owner: AbandonOwnerOutcome;
  /** What each run of the tree that was asked answered, by run id; the root's is `owner`. */
  outcomes: ReadonlyMap<string, AbandonOwnerOutcome>;
}

/** Whether a run's process may be killed, or must be left to record the end of its runs itself. */
type TreeProcess =
  | { kind: 'gone' | 'killable' }
  /** `unproven`: something listens that could not be asked, so it may be live. */
  | { kind: 'keeps' | 'unproven'; refusal: OwnerNotStopped };

interface TreeMember {
  run: WorkflowRun;
  lease: OwnerLease;
  process: TreeProcess;
}

/** A run whose process stays, and why. */
interface KeptRun {
  run: WorkflowRun;
  refusal: OwnerNotStopped;
}

/** Every live executor of the tree was asked to stop. */
interface AskedRunTree {
  kind: 'asked';
  /** How many sub-runs could be neither asked nor recorded cancelled. */
  failures: number;
  /** What the sub-runs recorded cancelled here could not release. */
  warnings: string[];
}

/**
 * End `root` with every unfinished sub-run under it, at any depth: the one way cancel and
 * abandon stop a run. It asks each live process, never a row: a gate pauses a run's row while
 * the nodes beside it still run. It also judges processes, not runs, since one process may
 * execute several runs of the tree.
 *
 * - A detached process that executes nothing above the run it was started on may be killed. When
 *   every live process of the tree is one, all are stopped, each run is held for what its stop
 *   left unconfirmed, and the caller records the tree.
 * - Any other live process keeps its runs and records their end itself: a server, a foreground
 *   run, or the process of a finished sub-run that went on to continue its parent. With `ask`
 *   (cancel), every live run gets that stop request instead and nothing is killed; `root`'s
 *   executor waits for its sub-runs before it records its own end (`withOwnRun`). Without it
 *   (abandon) the call is refused, naming the run and the command that ends it.
 *
 * Every process has answered before anything is stopped or asked, so a refusal changes nothing.
 * With `ask`, `root` comes back as `no_owner_answered` when no process executes it and none under
 * it has to stay, and as `ended` when it ended before the request. A sub-run's process that has to
 * stay refuses the call when no process executes `root`: nothing there could honour the request.
 */
export async function stopRunTree(
  ctx: OperationContext,
  root: WorkflowRun
): Promise<StoppedRunTree | OwnerNotStopped>;
export async function stopRunTree(
  ctx: OperationContext,
  root: WorkflowRun,
  ask: RunStopRequest
): Promise<StoppedRunTree | OwnerNotStopped | OwnerlessRun | AskedRunTree | { kind: 'ended' }>;
export async function stopRunTree(
  ctx: OperationContext,
  root: WorkflowRun,
  ask?: RunStopRequest
): Promise<StoppedRunTree | OwnerNotStopped | OwnerlessRun | AskedRunTree | { kind: 'ended' }> {
  const judged = await judgeRunTree(ctx, root);
  if (judged.kind === 'not_stopped') return judged;
  const { runs, members, kept, release } = judged;
  const [{ lease, process: rootProcess }] = members;
  if (kept === undefined) {
    if (!ask || rootProcess.kind !== 'gone' || lease.kind !== 'no_owner_answered')
      return stopMembers(ctx, root, runs, members);
    release();
    return lease;
  }
  try {
    // Only an executor of `root` can honour a request on it.
    if (!ask || rootProcess.kind === 'gone' || rootProcess.kind === 'unproven')
      return keptRefusal(root, kept);
    return await askMembers(ctx, members, ask);
  } finally {
    release();
  }
}

/**
 * Why abandon would refuse `root` now, with what ends the process in the way; undefined when
 * abandon would take it. Stops nothing. Another refusal that would send the operator to abandon
 * asks this first.
 */
export async function abandonObstacle(
  ctx: OperationContext,
  root: WorkflowRun
): Promise<string | undefined> {
  const judged = await judgeRunTree(ctx, root);
  if (judged.kind === 'not_stopped') return judged.message;
  judged.release();
  return judged.kept?.refusal.message;
}

/** The runs of a tree a stop would end, each with its process. Nothing is stopped yet. */
interface JudgedRunTree {
  kind: 'judged';
  /** Every run of the tree, the root first. */
  runs: readonly WorkflowRun[];
  /** The root, then each unfinished sub-run. */
  members: TreeMember[];
  /** The first member whose process must stay, or could not be asked. */
  kept: KeptRun | undefined;
  /** Give up every leased owner. Owed by a caller that does not stop `members`. */
  release: () => void;
}

/** Find the process of `root` and of each unfinished sub-run, and whether each may be stopped. */
async function judgeRunTree(
  ctx: OperationContext,
  root: WorkflowRun
): Promise<JudgedRunTree | OwnerNotStopped> {
  const { runs, unread } = await collectRunTree(ctx, root);
  if (unread[0] !== undefined) return unreadSubruns(root, unread[0]);
  const leases: OwnerLeases = new Map();
  const release = (): void => {
    for (const { lease } of leases.values()) if (lease.kind === 'leased') lease.target.release();
  };
  try {
    for (const run of [root, ...unfinishedSubruns(root, runs)])
      leases.set(run.id, { run, lease: await leaseOwner(ctx, run) });
    const members = await findProcesses(ctx, leases);
    const [kept] = members.flatMap(({ run, process }) =>
      'refusal' in process ? [{ run, refusal: process.refusal }] : []
    );
    return { kind: 'judged', runs, members, kept, release };
  } catch (error) {
    release();
    throw error;
  }
}

/** What each run of a tree answered to a stop, by run id, the root first. */
type OwnerLeases = Map<string, { run: WorkflowRun; lease: OwnerLease }>;

/** The process of each leased run, by the one rule for who executes a run (`runExecutor`). */
async function findProcesses(ctx: OperationContext, leases: OwnerLeases): Promise<TreeMember[]> {
  // An endpoint that answered the lease is not asked again.
  const asked = {
    store: ctx.store,
    probeRunOwner: async (runId: string) => {
      const lease = leases.get(runId)?.lease;
      if (lease === undefined) return ctx.probeRunOwner(runId);
      if (lease.kind === 'no_owner_answered') return 'absent';
      return lease.kind === 'not_stopped' ? 'unproven' : 'answers';
    },
  };
  /** Whether the process started on `run` executes the run above it: it finished `run` first. */
  const continuesParent = async (run: WorkflowRun): Promise<boolean> => {
    const parent = run.parent_run_id && (await ctx.store.getWorkflowRun(run.parent_run_id));
    if (!parent) return false;
    const executor = await probeRunExecutor(asked, parent);
    return executor.kind === 'answers' && executor.endpointRunId === run.id;
  };
  const processOf = async (run: WorkflowRun, lease: OwnerLease): Promise<TreeProcess> => {
    if (lease.kind === 'not_stopped') return { kind: 'unproven', refusal: lease };
    const executor = await probeRunExecutor(asked, run);
    if (executor.kind === 'absent') return { kind: 'gone' };
    const at = leases.get(executor.endpointRunId);
    if (at?.lease.kind === 'leased' && !(await continuesParent(at.run)))
      return { kind: 'killable' };
    return {
      kind: executor.kind === 'answers' ? 'keeps' : 'unproven',
      refusal: { kind: 'not_stopped', message: executorRefusal(run, executor) },
    };
  };
  const members: TreeMember[] = [];
  for (const { run, lease } of leases.values())
    members.push({ run, lease, process: await processOf(run, lease) });
  return members;
}

/**
 * Leave `ask` on every live run of the tree, the root first and inherited by the sub-runs: the
 * root's executor stops those a request has not reached yet. A sub-run nobody executes is
 * recorded cancelled here, which releases what it used, except one whose row reads running: only
 * abandon calls that dead.
 */
async function askMembers(
  ctx: OperationContext,
  [root, ...subruns]: TreeMember[],
  ask: RunStopRequest
): Promise<AskedRunTree | { kind: 'ended' }> {
  if ((await ctx.store.requestRunStop(root.run.id, ask)) === undefined) return { kind: 'ended' };
  let failures = 0;
  const warnings: string[] = [];
  for (const { run, process } of subruns) {
    try {
      if (run.status === 'pending' && (await cancelPending(ctx, run.id))) continue;
      const idle = process.kind === 'gone' && run.status === 'paused';
      if (!idle && (await ctx.store.requestRunStop(run.id, inheritedStopRequest(ask)))) continue;
    } catch (err) {
      getLog().warn({ err, childId: run.id }, 'operations.workflow_subrun_stop_request_failed');
      tellOperator(`Sub-run ${run.id} could not be asked to stop: ${(err as Error).message}`);
      failures++;
      continue;
    }
    const outcome = await recordSubrunCancelled(ctx, run);
    if (outcome.kind === 'failed') failures++;
    if (outcome.kind === 'cancelled') warnings.push(...outcome.warnings);
  }
  return { kind: 'asked', failures, warnings };
}

/** Withdraw a run that has not started; false once an executor claimed it. */
async function cancelPending(ctx: OperationContext, runId: string): Promise<boolean> {
  const { cancelled } = await ctx.store.cancelWorkflowRun(
    runId,
    { cancel_reason: 'operator' },
    { pendingOnly: true }
  );
  return cancelled;
}

/** Stop every leased owner, and hold each run for what its stop could not confirm gone. */
async function stopMembers(
  ctx: OperationContext,
  root: WorkflowRun,
  runs: readonly WorkflowRun[],
  members: readonly TreeMember[]
): Promise<StoppedRunTree | OwnerNotStopped> {
  const stopped = await Promise.all(
    members.map(async ({ run, lease }) => ({
      run,
      outcome: lease.kind === 'leased' ? await stopLeasedOwner(run, lease.target) : lease,
    }))
  );
  // Deepest first, so a held sub-run holds the runs above it: they are admitted to its slots.
  const outcomes = new Map<string, AbandonOwnerOutcome>();
  let refusal: OwnerNotStopped | undefined;
  for (const { run, outcome } of stopped.reverse()) {
    if (outcome.kind === 'not_stopped') refusal = keptRefusal(root, { run, refusal: outcome });
    else if (outcome.kind !== 'answers') outcomes.set(run.id, await withHold(ctx, run, outcome));
  }
  if (refusal) return refusal;
  const owner = outcomes.get(root.id);
  if (owner === undefined) throw new Error(`The stop of run ${root.id} has no outcome`);
  return { kind: 'tree_stopped', runs, owner, outcomes };
}

/** The sub-runs of `runs` a stop of `root` ends too. */
function unfinishedSubruns(root: WorkflowRun, runs: readonly WorkflowRun[]): WorkflowRun[] {
  return runs.filter(
    run => run.id !== root.id && !CANCELLATION_NOOP_WORKFLOW_STATUSES.includes(run.status)
  );
}

/** The refusal to stop `root` for the run whose process stays, with what ends that one. */
function keptRefusal(root: WorkflowRun, { run, refusal }: KeptRun): OwnerNotStopped {
  if (run.id === root.id) return refusal;
  return {
    kind: 'not_stopped',
    message:
      `Run ${root.id} was not changed, because its sub-run ${run.id} (${run.status}) could not be ` +
      `stopped from here. ${refusal.message} Then try run ${root.id} again.`,
  };
}

/** A run whose sub-runs could not be read, and the read's error. */
interface UnreadRun {
  runId: string;
  detail: string;
}

/**
 * The refusal to act on `root` when a run of its tree has sub-runs nobody could read. Every
 * operation on that run reads them the same way, so it names no other command.
 */
export function unreadSubruns(root: WorkflowRun, { runId, detail }: UnreadRun): OwnerNotStopped {
  return {
    kind: 'not_stopped',
    message:
      `Run ${root.id} was not changed, because the sub-runs of run ${runId} could not be read ` +
      `(${detail}), so a process may still execute one. Try again once the run store can read them.`,
  };
}

/**
 * `root` and every run under it, parents before children. `unread` names each run whose
 * sub-runs could not be read.
 */
export async function collectRunTree(
  ctx: OperationContext,
  root: WorkflowRun
): Promise<{ runs: WorkflowRun[]; unread: UnreadRun[] }> {
  const runs = [root];
  const seen = new Set([root.id]);
  const unread: UnreadRun[] = [];
  // Grows while it is walked.
  for (const run of runs) {
    try {
      for (const child of await ctx.store.findChildRuns(run.id)) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        runs.push(child);
      }
    } catch (err) {
      getLog().warn({ err, runId: run.id }, 'operations.workflow_run_tree_lookup_failed');
      unread.push({ runId: run.id, detail: (err as Error).message });
    }
  }
  return { runs, unread };
}

/** The top of `runId`'s `parent_run_id` chain; undefined when no ancestor row remains. */
export async function rootRunIdOf(
  ctx: OperationContext,
  runId: string
): Promise<string | undefined> {
  return (await ctx.store.getRunAncestry(runId)).at(-1)?.id;
}

/**
 * Every cancel and abandon here is an operator's request, whichever surface sent it. No process
 * runs the run's nodes any more, so what it has spent is read here and stored with its end.
 */
async function cancelByOperator(
  ctx: OperationContext,
  runId: string,
  warnings: string[] = []
): Promise<{ cancelled: boolean }> {
  const usage = (await readRunEndUsage(ctx.store, [runId])).get(runId);
  return ctx.store.cancelWorkflowRun(
    runId,
    {
      cancel_reason: 'operator',
      ...(warnings.length ? { reason: warnings.join('\n'), warnings } : {}),
    },
    { usage }
  );
}

/** The stop request an operator's cancel leaves on a run its executor must end. */
export function operatorStopRequest(actor: RunActor): RunStopRequest {
  return { at: new Date().toISOString(), by: actorName(actor) };
}

/** Who a stop request records as asking: a user's id, or the name an operator declared. */
function actorName(actor: RunActor): string | null {
  if (actor.kind === 'user') return actor.userId;
  return actor.kind === 'operator' ? (actor.declared ?? null) : null;
}
