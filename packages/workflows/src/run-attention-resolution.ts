/**
 * Resolve what a run's sub-run tree needs now, without waiting: the attention a waiter
 * would report, or whether the tree still needs a live owner. A parent blocked on
 * children is never an item of its own; the walk reports the child that is. Shared by
 * `workflow wait` (`waitForRunAttention`, @archon/core) and the attention queue's list and
 * single read, so they cannot disagree about which run an answer belongs to.
 */
import { hostname } from 'node:os';
import {
  isApprovalContext,
  isFanOutBlockReleased,
  isTerminalRunStatus,
  readExecutionOwner,
  runAttention,
  type ExecutionOwnerRecord,
  type RunAttention,
  type WorkflowRun,
} from './schemas/workflow-run';
import type { IWorkflowStore } from './store';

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
type BlockedAttention = Extract<RunAttention, { kind: 'blocked_on_child' | 'blocked_on_children' }>;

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
function isSameExecutor(a: ExecutionOwnerRecord, b: ExecutionOwnerRecord): boolean {
  return a.pid === b.pid && a.uid === b.uid;
}

/** The process that executes a run: its record, and the runs whose endpoint it may answer at. */
export interface RunExecutor {
  /** The run's own record, or its nearest ancestor's: an unclaimed child runs in its parent's process. */
  recordedOwner: ExecutionOwnerRecord | undefined;
  /** The run first, then its ancestors, then the finished sub-runs under them, read only when reached. */
  endpointRunIds(): AsyncIterable<string>;
}

/**
 * Find the process that executes `run`: the one rule attention, `workflow wait` and
 * `workflow resume` judge an owner by. A process publishes one endpoint, for the run it was
 * started on, and executes other runs of the tree without one: the sub-runs it starts, and,
 * once the sub-run it was started on has ended, the parent it continues with that parent's
 * later sub-runs. So the endpoint of an ancestor, or of a finished sub-run, answers for `run`
 * when both record the same process. An unfinished sub-run's endpoint answers for that
 * sub-run alone. An ancestor with no record cannot be told apart, so it counts. For a finished
 * sub-run the question is who continues its parent, which the parent's own process can do too
 * (`continueReleasedFanOutParent`), so the parent counts whatever it records.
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
  const recordedOwner = owners.find(owner => owner !== undefined);
  const executes = (owner: ExecutionOwnerRecord | undefined): boolean =>
    owner !== undefined && recordedOwner !== undefined && isSameExecutor(owner, recordedOwner);
  return {
    recordedOwner,
    async *endpointRunIds(): AsyncGenerator<string> {
      const own = isTerminalRunStatus(run.status) ? 1 : 0;
      const ids = new Set(
        chain
          .filter(
            (_, index) => index <= own || owners[index] === undefined || executes(owners[index])
          )
          .map(({ id }) => id)
      );
      yield* ids;
      // No sub-run can match a process nobody recorded.
      if (recordedOwner === undefined) return;
      // Grows while it is walked: a finished sub-run's own finished sub-runs count too. Every
      // one is asked, however many there are: stopping early would read a live owner as gone.
      for (const parentId of ids)
        for (const child of await store.findChildRuns(parentId))
          if (
            !ids.has(child.id) &&
            isTerminalRunStatus(child.status) &&
            executes(readExecutionOwner(child.metadata))
          ) {
            ids.add(child.id);
            yield child.id;
          }
    },
  };
}

/**
 * Whether `run` itself waits on a process, so that a lost owner is reported under its id: the
 * run a resume or abandon moves. A running run does, and so does a pending one. A paused
 * parent does only once its children released it and one of their processes has to continue
 * it. While a child is unfinished the child is the one reported: resuming the parent would
 * only pause it on that child again.
 */
export async function needsOwnProcess(
  store: RunAttentionReadStore,
  run: WorkflowRun
): Promise<boolean> {
  if (run.status !== 'paused') return !isTerminalRunStatus(run.status);
  const attention = runAttention(run);
  if (attention?.kind !== 'blocked_on_child' && attention?.kind !== 'blocked_on_children')
    return false;
  const resolution = await resolveRunAttention(store, run);
  return (
    resolution.kind === 'owner_required' &&
    resolution.activeRuns.every(
      active => active.parent_run_id === run.id && isTerminalRunStatus(active.status)
    )
  );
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
  current: WorkflowRun,
  rootId: string,
  visited: Set<string>
): Promise<RunResolution> {
  const attention = runAttention(current);
  if (attention?.kind === 'blocked_on_child' || attention?.kind === 'blocked_on_children') {
    return resolveBlockedRun(store, current, attention, rootId, visited);
  }
  const isRoot = current.id === rootId;
  // A terminal child's hook is expected to continue its parent, in the child's process.
  if (attention?.kind === 'terminal' && !isRoot) {
    return { kind: 'owner_required', activeRuns: [current] };
  }
  if (attention) return { kind: 'attention', attention };
  // A pending top-level run waits for its start; a pending sub-run for the process that made it.
  if (
    current.status === 'running' ||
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
  const released = isBlockReleased(current, attention, children);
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
  const childRunIds =
    attention.kind === 'blocked_on_child' ? [attention.childRunId] : attention.childRunIds;
  const children: WorkflowRun[] = [];
  for (const childRunId of childRunIds) {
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
 * A finished fan-out child's hook stands down until the gate is released, so until then
 * nothing owns that child.
 */
function isBlockReleased(
  current: WorkflowRun,
  attention: BlockedAttention,
  children: readonly WorkflowRun[]
): boolean {
  if (attention.kind === 'blocked_on_child') return true;
  const approval = current.metadata?.approval;
  return (
    isApprovalContext(approval) &&
    isFanOutBlockReleased(approval, id => children.find(child => child.id === id)?.status)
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
