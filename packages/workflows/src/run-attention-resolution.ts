/**
 * Resolve what a run's sub-run tree needs now, without waiting: the attention a waiter
 * would report, or whether the tree still needs a live owner. A parent blocked on
 * children is never an item of its own; the walk reports the child that is. Each run is read
 * through `rowQueuedAttention`, so a run the hosts gave up on is one that needs someone, and as
 * `withLoadRefusal` gives it, so one whose workflow no longer loads is too. Shared by
 * `workflow wait` (`waitForRunAttention`, @archon/core) and the attention queue's list and
 * single read, so they cannot disagree about which run an answer belongs to.
 */
import { hostname } from 'node:os';
import {
  isChildBlockReleased,
  isTerminalRunStatus,
  readChildBlock,
  readExecutionOwner,
  runAttention,
  type ExecutionOwnerRecord,
  type RunAttention,
  type WorkflowRun,
} from './schemas/workflow-run';
import { runStopRequest } from './schemas/run-stop-request';
import type { IWorkflowStore } from './store';
import { rowQueuedAttention } from './given-up-attention';
import { withLoadRefusal } from './captured-workflow-load';
import { readParentRecord } from './item-of-run';
import { readContinuationGiveUp } from './schemas/continuation-give-up';

export type RunAttentionReadStore = Pick<IWorkflowStore, 'getWorkflowRun'>;

// Persisted child and parent links are not trusted to be acyclic. Bounds the rows one
// sub-run tree walk visits, and the parent walk toward the process-entry ancestor.
const MAX_CHAIN_RUNS = 500;

/** What finding the process that executes a run reads. */
export type RunExecutorReadStore = Pick<IWorkflowStore, 'getWorkflowRun' | 'findChildRuns'>;

export type RunResolution =
  | { kind: 'attention'; attention: RunAttention }
  | {
      kind: 'owner_required';
      /** The runs whose process moves the tree on: one, or every finished child that released it. */
      activeRuns: readonly WorkflowRun[];
    }
  | { kind: 'ownerless' };

type OwnerRequired = Extract<RunResolution, { kind: 'owner_required' }>;
type AttentionResolution = Extract<RunResolution, { kind: 'attention' }>;
type BlockedAttention = Extract<RunAttention, { kind: 'blocked_on_children' }>;

function unreadable(
  runId: string,
  reason: 'child_run_missing' | 'child_chain_too_deep',
  detail: string
): RunAttention {
  return { kind: 'unreadable', runId, reason, detail };
}

/**
 * The live-owner endpoint sits in a host-local, per-uid directory, so a missing endpoint
 * proves the owner gone only when the recorded owner shares this host and user.
 */
export function isOwnerEndpointLocal(owner: ExecutionOwnerRecord | undefined): boolean {
  if (!owner || owner.host !== hostname()) return false;
  const uid = process.getuid?.();
  return uid === undefined || owner.uid === uid;
}

/**
 * Whether two records name one process. The host is left out: it can be renamed while the
 * process runs, and an endpoint that answers here is on this host anyway.
 */
function isSameExecutor(
  a: ExecutionOwnerRecord | undefined,
  b: ExecutionOwnerRecord | undefined
): boolean {
  return a !== undefined && b !== undefined && a.pid === b.pid && a.uid === b.uid;
}

/** The processes that may execute a run: their records, and the runs whose endpoints they may answer at. */
export interface RunExecutor {
  /**
   * One entry per executor searched, the run's own first: the record of the run or of its
   * nearest ancestor that has one (an unclaimed child runs in its parent's process).
   * Undefined when that executor has no record. A finished run adds its parent's executor.
   */
  recordedOwners: readonly (ExecutionOwnerRecord | undefined)[];
  /**
   * The run first, then the ancestors each executor runs, then the finished sub-runs under
   * them, read only when reached.
   */
  endpointRunIds(): AsyncIterable<string>;
}

/**
 * Find the processes that may execute `run`: the one rule attention, `workflow wait`, and
 * `workflow resume`, `cancel`, `pause` and `abandon` (through core's `probeRunExecutor`) judge
 * an owner by. A process publishes one endpoint, for the run it was
 * started on, and executes other runs of the tree without one: the sub-runs it starts, and,
 * once the sub-run it was started on has ended, the parent it continues with that parent's
 * later sub-runs. So the endpoint of an ancestor, or of a finished sub-run, answers for `run`
 * when both record the same process. An unfinished sub-run's endpoint answers for that
 * sub-run alone. An ancestor with no record cannot be told apart, so it counts.
 * For a finished run the question is who continues its parent: its own process, or the
 * parent's own executor (`continueReleasedBlockedParent`), found by the same rule from the
 * parent up. Both are searched.
 */
export async function runExecutor(
  store: RunExecutorReadStore,
  run: WorkflowRun
): Promise<RunExecutor> {
  const chain = [run];
  for (let current = run; current.parent_run_id && chain.length <= MAX_CHAIN_RUNS; ) {
    const parent = await store.getWorkflowRun(current.parent_run_id);
    if (!parent) break;
    chain.push(parent);
    current = parent;
  }
  const owners = chain.map(({ metadata }) => readExecutionOwner(metadata));
  /** The executor of `chain[start]`: its record, and the runs of the chain from there it runs. */
  const executorFrom = (
    start: number
  ): { recordedOwner: ExecutionOwnerRecord | undefined; ids: string[] } => {
    const recordedOwner = owners.slice(start).find(owner => owner !== undefined);
    const ids = chain
      .filter(
        (_, index) =>
          index >= start &&
          (owners[index] === undefined || isSameExecutor(owners[index], recordedOwner))
      )
      .map(({ id }) => id);
    return { recordedOwner, ids };
  };
  const executors =
    isTerminalRunStatus(run.status) && chain.length > 1
      ? [executorFrom(0), executorFrom(1)]
      : [executorFrom(0)];
  const recorded = executors.flatMap(({ recordedOwner }) => recordedOwner ?? []);
  return {
    recordedOwners: executors.map(({ recordedOwner }) => recordedOwner),
    async *endpointRunIds(): AsyncGenerator<string> {
      const ids = new Set(executors.flatMap(executor => executor.ids));
      yield* ids;
      // No sub-run can match a process nobody recorded.
      if (recorded.length === 0) return;
      // Grows while it is walked: a finished sub-run's own finished sub-runs count too. Every
      // one is asked, however many there are: stopping early would read a live owner as gone.
      for (const parentId of ids)
        for (const child of await store.findChildRuns(parentId))
          if (
            !ids.has(child.id) &&
            isTerminalRunStatus(child.status) &&
            recorded.some(owner => isSameExecutor(readExecutionOwner(child.metadata), owner))
          ) {
            ids.add(child.id);
            yield child.id;
          }
    },
  };
}

/**
 * Whether `run` itself waits on a process, so that a lost owner is reported under its id: the
 * run a resume or abandon moves. A running run does, and so does a pending one, and a paused
 * run asked to stop, which its executor has to record cancelled. A paused
 * parent does only once its children released it and one of their processes has to continue
 * it. While a child is unfinished the child is the one reported: it is what has to move, and
 * its process continues the parent when it ends.
 */
export async function needsOwnProcess(
  store: RunAttentionReadStore,
  run: WorkflowRun
): Promise<boolean> {
  if (run.status !== 'paused' || runStopRequest(run) !== undefined)
    return !isTerminalRunStatus(run.status);
  const attention = runAttention(run);
  if (attention?.kind !== 'blocked_on_children') return false;
  const resolution = await resolveRunAttention(store, run);
  return (
    resolution.kind === 'owner_required' &&
    resolution.activeRuns.every(
      active => active.parent_run_id === run.id && isTerminalRunStatus(active.status)
    )
  );
}

/**
 * The run in the tree under `run` that a lost process is reported under: the first one that waits
 * on a process itself (`needsOwnProcess`), a finished sub-run standing for the parent it continues.
 * `run` when none does.
 */
export async function runNeedingProcess(
  store: RunAttentionReadStore,
  run: WorkflowRun
): Promise<WorkflowRun> {
  if (await needsOwnProcess(store, run)) return run;
  const resolution = await resolveRunAttention(store, run);
  if (resolution.kind !== 'owner_required') return run;
  for (const active of resolution.activeRuns) {
    const waiting =
      isTerminalRunStatus(active.status) && active.parent_run_id !== null
        ? await store.getWorkflowRun(active.parent_run_id)
        : active;
    if (waiting !== null && (await needsOwnProcess(store, waiting))) return waiting;
  }
  return run;
}

/**
 * Resolve the sub-run tree under `run` while retaining whether its current state needs a
 * live process. A parent blocked on children is never its own item: the walk goes depth
 * first through the children in item order. The first child that has attention wins;
 * failing that, the first that needs an owner (any finished child's, once the gate is
 * released); otherwise nobody is needed.
 */
export async function resolveRunAttention(
  store: RunAttentionReadStore,
  run: WorkflowRun
): Promise<RunResolution> {
  return resolveFrom(store, run, run.id, new Set([run.id]));
}

async function resolveFrom(
  store: RunAttentionReadStore,
  row: WorkflowRun,
  rootId: string,
  visited: Set<string>
): Promise<RunResolution> {
  const current = await withLoadRefusal(row);
  // The queue has no item for a run that ended, one blocked on children, or one running with an
  // unreadable record of stalled calls. The walk needs all three, so it falls back to them.
  // Only a give-up names the parent's way on, and few runs hold one.
  const parent =
    readContinuationGiveUp(current.metadata) === undefined
      ? undefined
      : await readParentRecord(store, current);
  const attention = rowQueuedAttention(current, parent) ?? runAttention(current);
  if (attention?.kind === 'blocked_on_children') {
    return resolveBlockedRun(store, current, attention, rootId, visited);
  }
  const isRoot = current.id === rootId;
  // A terminal child's hook is expected to continue its parent, in the child's process.
  if (attention?.kind === 'terminal' && !isRoot) {
    return { kind: 'owner_required', activeRuns: [current] };
  }
  if (attention) return { kind: 'attention', attention };
  // A pending top-level run waits for its start; a pending sub-run for the process that made it.
  // A paused run asked to stop waits for the executor that records it cancelled.
  if (
    current.status === 'running' ||
    runStopRequest(current) !== undefined ||
    (current.status === 'pending' && (!isRoot || current.parent_run_id !== null))
  ) {
    return { kind: 'owner_required', activeRuns: [current] };
  }
  return { kind: 'ownerless' };
}

async function resolveBlockedRun(
  store: RunAttentionReadStore,
  current: WorkflowRun,
  attention: BlockedAttention,
  rootId: string,
  visited: Set<string>
): Promise<RunResolution> {
  const read = await readBlockingChildren(store, attention, rootId, visited);
  if (read.kind === 'attention') return read;
  const { children } = read;
  const released = isBlockReleased(current, children);
  const ownerNeeded: OwnerRequired[] = [];
  for (const child of children) {
    if (!released && isTerminalRunStatus(child.status)) continue;
    const resolution = await resolveFrom(store, child, rootId, visited);
    if (resolution.kind === 'attention') return resolution;
    if (resolution.kind === 'owner_required') ownerNeeded.push(resolution);
  }
  return mergeOwnerNeeded(ownerNeeded, released);
}

async function readBlockingChildren(
  store: RunAttentionReadStore,
  attention: BlockedAttention,
  rootId: string,
  visited: Set<string>
): Promise<{ kind: 'children'; children: WorkflowRun[] } | AttentionResolution> {
  const children: WorkflowRun[] = [];
  for (const childRunId of attention.childRunIds) {
    if (visited.has(childRunId) || visited.size >= MAX_CHAIN_RUNS) {
      // Names the walk's root: the budget and the revisit are properties of this walk,
      // and a walk started from the run below would read that run's tree fine.
      return {
        kind: 'attention',
        attention: unreadable(
          rootId,
          'child_chain_too_deep',
          `sub-run tree is larger than ${String(MAX_CHAIN_RUNS)} runs or revisits a run`
        ),
      };
    }
    visited.add(childRunId);
    const child = await store.getWorkflowRun(childRunId);
    if (!child) {
      return {
        kind: 'attention',
        attention: unreadable(
          attention.runId,
          'child_run_missing',
          `blocked on sub-run ${childRunId}, which has no row`
        ),
      };
    }
    children.push(child);
  }
  return { kind: 'children', children };
}

/**
 * A finished child's hook stands down until the block is released, so until then
 * nothing owns that child.
 */
function isBlockReleased(current: WorkflowRun, children: readonly WorkflowRun[]): boolean {
  const block = readChildBlock(current);
  return (
    block !== undefined &&
    isChildBlockReleased(block, id => children.find(child => child.id === id)?.status)
  );
}

function mergeOwnerNeeded(ownerNeeded: readonly OwnerRequired[], released: boolean): RunResolution {
  const [first] = ownerNeeded;
  if (!first) return { kind: 'ownerless' };
  // Once released, whichever child finished last continues the parent and the rows do
  // not record which one that is, so any of their owners proves the parent owned, and
  // the parent is proven lost only when every recorded owner is checkable from here.
  return released
    ? { kind: 'owner_required', activeRuns: ownerNeeded.flatMap(needed => needed.activeRuns) }
    : first;
}
