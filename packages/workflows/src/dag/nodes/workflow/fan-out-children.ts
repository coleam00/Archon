import { CANCELLED_REASON_METADATA_KEY } from '../../../schemas/run-metadata';
import type { WorkflowDeps } from '../../../deps';
import type { WorkflowNode, WorkflowRun } from '../../../schemas';
import { readSubrunMetadata, isLiveRunStatus, isTerminalRunStatus } from '../../../schemas';
import { FAN_OUT_CANCEL_REASONS } from '../../../store';
import { canonicalValueText } from '../../../output-ref';
import { getLog } from '../../log';
import { noExecutorCanWrite } from '../../../run-scratch';
import { childOutcomeFromRun, type ChildWorkflowOutcome } from '../../child-run';
import type { FanOutPass } from '../fan-out-shared';

/**
 * `metadata.cancelled_reason` values the fan-out path stamps on children it cancels
 * ITSELF (so the cancel is attributable and — unlike a user's out-of-band cancel —
 * recoverable on resume). `fan_out_orphan`: a child whose `child_index` fell out of range
 * when the item list shrank. `fan_out_checkout_check`: a child whose checkout or
 * checkout-sharing store access failed before it ran any node (executor.ts).
 *
 * `fan_out_sibling` and `fan_out_gate` are READ-ONLY legacy. `fan_out_sibling` marked an
 * in-flight sibling cancelled once an earlier revision's fail-fast sealed the node's fate;
 * `fan_out_gate` marked a child cancelled because it paused, before a paused child could
 * wait as its own run (#4044). Nothing writes either any more. They stay in the type and
 * in the recoverable set on purpose: a run from before the upgrade has rows carrying
 * them, and dropping them would make those children read as user-cancelled — terminal,
 * never re-driven, so the parent would fail every resume with no way back. Delete them
 * only once no resumable run can predate the change.
 */
const FAN_OUT_RECOVERABLE_CANCEL_REASONS: ReadonlySet<string> = new Set(FAN_OUT_CANCEL_REASONS);

/** The fan-out cancel reason stamped on a child, if any. */
function fanOutCancelReason(run: WorkflowRun): string | undefined {
  const reason = run.metadata[CANCELLED_REASON_METADATA_KEY];
  return typeof reason === 'string' ? reason : undefined;
}

/** True when a cancelled child was cancelled BY the fan-out path → recoverable on resume. */
function isFanOutRecoverableCancel(run: WorkflowRun): boolean {
  const reason = fanOutCancelReason(run);
  return reason !== undefined && FAN_OUT_RECOVERABLE_CANCEL_REASONS.has(reason);
}

/**
 * Item → child input/$ARGUMENTS (canonical value text: strings raw, objects JSON).
 * Also the pre-image for the resume item-hash (S2) — identity unchanged by #2637,
 * since canonicalValueText is byte-identical to the previous inline mapping.
 */
export function fanOutItemInput(item: unknown): string {
  return canonicalValueText(item);
}

/**
 * Cheap, dependency-free content hash (djb2) of a fan-out child's input string, stamped
 * at spawn so resume can detect a non-deterministic items producer (same index, changed
 * content) and WARN (never re-key). Collision-tolerant: a warn-only signal, not identity.
 */
export function hashFanOutItem(input: string): string {
  let h = 5381;
  for (let i = 0; i < input.length; i++) h = (h * 33) ^ input.charCodeAt(i);
  return (h >>> 0).toString(16);
}

/** Cancel needs a process that runs the child and abandon needs none; the engine cannot tell. */
const endLiveChild = (child: WorkflowRun): string =>
  `cancel run ${child.id}, or abandon it when cancel finds no process that runs it`;

/** Why a fan-out node fails on a child that lost its item while a process may still execute it. */
export function fanOutLiveOrphanMessage(node: WorkflowNode, child: WorkflowRun): string {
  return (
    `fan_out node '${node.id}': run ${child.id} of '${node.workflow}' (${child.status}) no longer has ` +
    'an item in the list, and its process may still be running it. ' +
    `End it: ${endLiveChild(child)}. Then resume the parent.`
  );
}

export async function findFanOutChildRuns(
  store: WorkflowDeps['store'],
  parentRunId: string,
  nodePath: string
): Promise<WorkflowRun[]> {
  return (await store.findChildRuns(parentRunId)).filter(
    child => readSubrunMetadata(child.metadata).parentNodeId === nodePath
  );
}

/**
 * S2: a non-deterministic items producer may have changed the item at this index between
 * attempts. Resume still re-keys by index (safe under the cached-output invariant), but
 * WARN so the content drift is visible.
 */
function warnOnItemDrift(
  child: WorkflowRun,
  index: number,
  priorHash: string | undefined,
  item: unknown,
  parentRunId: string,
  nodeId: string
): void {
  if (priorHash !== undefined && priorHash !== hashFanOutItem(fanOutItemInput(item))) {
    getLog().warn(
      { parentRunId, nodeId, childIndex: index, childRunId: child.id },
      'workflow.fan_out_item_content_changed'
    );
  }
}

/**
 * Re-entry: find THIS node's existing children (a parent may run several workflow nodes →
 * filter by parent_node_id) and index them by metadata.child_index. Empty on the first
 * run; carries the ordered instance set on resume. A child that cannot belong to an item
 * is never silently dropped: it is logged, and ended through `endOrphan` while unfinished.
 * `liveOrphan` is one whose process may still execute it, so it was not ended.
 */
export async function indexExistingChildren(
  store: WorkflowDeps['store'],
  parentRunId: string,
  node: WorkflowNode,
  stepName: string,
  items: readonly unknown[],
  endOrphan: (childId: string) => Promise<void>
): Promise<{ existingByIndex: Map<number, WorkflowRun>; liveOrphan?: WorkflowRun }> {
  const existingByIndex = new Map<number, WorkflowRun>();
  let liveOrphan: WorkflowRun | undefined;
  const endUnlessLive = async (child: WorkflowRun): Promise<void> => {
    if (!isLiveRunStatus(child.status)) return;
    if (noExecutorCanWrite(child)) await endOrphan(child.id);
    else liveOrphan ??= child;
  };
  const children = await findFanOutChildRuns(store, parentRunId, stepName);
  for (const child of children) {
    const meta = readSubrunMetadata(child.metadata as Record<string, unknown> | undefined);
    const idx = meta.childIndex;
    // A child of THIS node with no `child_index`: it was spawned when the node was a 1:1
    // sub-run (that path stamps `parent_node_id` and no index), and the node has since
    // grown a `fan_out:`. Dropping it silently left a live, billing, untracked child that
    // nothing would ever cancel — so it gets the same treatment as an out-of-range index.
    if (idx === undefined) {
      getLog().warn(
        { parentRunId, nodeId: node.id, childRunId: child.id, status: child.status },
        'workflow.fan_out_child_missing_index'
      );
      await endUnlessLive(child);
      continue;
    }
    // I2: a child_index beyond the (now-shorter) item list — the items producer shrank
    // between attempts. Never silently dropped: WARN for visibility, and end a
    // still-live orphan (tagged) so it stops billing (a terminal one no-ops).
    if (idx < 0 || idx >= items.length) {
      getLog().warn(
        {
          parentRunId,
          nodeId: node.id,
          childRunId: child.id,
          childIndex: idx,
          itemCount: items.length,
        },
        'workflow.fan_out_child_index_out_of_range'
      );
      await endUnlessLive(child);
      continue;
    }
    // S4: a duplicate child_index (two rows for one index) is anomalous — last write
    // wins (as the 1:1 precedent does), but log it rather than swallow it silently.
    if (existingByIndex.has(idx)) {
      getLog().debug(
        { parentRunId, nodeId: node.id, childIndex: idx, childRunId: child.id },
        'workflow.fan_out_duplicate_child_index'
      );
    }
    warnOnItemDrift(child, idx, meta.fanOutItemHash, items[idx], parentRunId, node.id);
    existingByIndex.set(idx, child);
  }
  return { existingByIndex, ...(liveOrphan === undefined ? {} : { liveOrphan }) };
}

/** The children a fan-out pass starts from, by item index. */
export interface FanOutChildState {
  settledByIndex: Map<number, ChildWorkflowOutcome>;
  /** Child run id of every held (non-terminal) child, by item index. */
  heldByIndex: Map<number, string>;
}

/**
 * Sort existing children into settled and held. A failed or fan-out-cancelled child is
 * settled only when the pass keeps it (`readFanOutPass`); otherwise it is re-driven, an
 * interrupted one included (`settleInterruptedChild` recorded it as failed). A child that is
 * still non-terminal is held.
 */
export function classifyExistingChildren(
  existingByIndex: ReadonlyMap<number, WorkflowRun>,
  { keepsFailure }: Pick<FanOutPass, 'keepsFailure'>
): FanOutChildState {
  const settledByIndex = new Map<number, ChildWorkflowOutcome>();
  const heldByIndex = new Map<number, string>();
  for (const [index, child] of existingByIndex) {
    switch (child.status) {
      case 'paused':
      case 'running':
      case 'pending':
        heldByIndex.set(index, child.id);
        break;
      case 'completed':
        settledByIndex.set(index, childOutcomeFromRun(child));
        break;
      case 'failed':
        if (keepsFailure(index)) settledByIndex.set(index, childOutcomeFromRun(child));
        break;
      case 'cancelled':
        // A user-cancelled child (no fan-out tag) is terminal in either mode — it fails
        // all_success and is represented in all_done.
        if (keepsFailure(index) || !isFanOutRecoverableCancel(child)) {
          settledByIndex.set(index, childOutcomeFromRun(child));
        }
        break;
    }
  }
  return { settledByIndex, heldByIndex };
}

/** Indices with neither a settled outcome nor a held child: the ones still to spawn. */
export function unclaimedIndices(itemCount: number, state: FanOutChildState): number[] {
  return Array.from({ length: itemCount }, (_, i) => i).filter(
    i => !state.settledByIndex.has(i) && !state.heldByIndex.has(i)
  );
}

/**
 * A held child may have finished while this pass ran (answered and continued in another
 * process). Take its row's outcome so its slot frees for the next round.
 */
export function settleFinishedHeldChildren(
  rows: readonly WorkflowRun[],
  state: FanOutChildState
): void {
  for (const [index, childRunId] of state.heldByIndex) {
    const row = rows.find(r => r.id === childRunId);
    if (row !== undefined && isTerminalRunStatus(row.status)) {
      state.settledByIndex.set(index, childOutcomeFromRun(row));
      state.heldByIndex.delete(index);
    }
  }
}
