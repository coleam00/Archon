import { observeRunOwner } from '@archon/core/services/run-attention-watch';
import { operatorPauseLines, runAttentionLines } from '@archon/workflows/attention-text';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import type { LimitFailure } from '@archon/workflows/node-record-reader';
import { blockedParentLines, ownerElsewhereLines } from '@archon/workflows/owner-elsewhere-text';
import { ownerLostMovesText, ownerLostRun } from '@archon/workflows/owner-lost-text';
import {
  elsewhereFacts,
  unfinishedSubRuns,
  waitedOnElsewhere,
  type ElsewhereFacts,
  type UnfinishedSubRun,
} from '@archon/workflows/owner-observation';
import { needsOwnProcess } from '@archon/workflows/run-attention-resolution';
import { readChildBlock } from '@archon/workflows/schemas/child-block';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { RunOwnerObservation } from '@archon/workflows/schemas/workflow-run-listing';
import type { CliReaders } from '../utils/command-host';

export interface RunInspectContext {
  elsewhere: ElsewhereFacts | null;
  subRuns: readonly UnfinishedSubRun[];
  pausedOwnerLost: boolean;
}

/**
 * Attention lines shared by `workflow get` and `workflow status`: a quiet sub-run on another host
 * prints its `owner_elsewhere` lines (stalls give way to it, matching `workflow attention`), and
 * a paused run that lost its process uses attention's own lost-owner rule and wording.
 */
export function inspectAttentionLines(
  run: WorkflowRun,
  limit: LimitFailure | undefined,
  inspect: RunInspectContext,
  mode: 'detail' | 'status'
): string[] {
  if (inspect.elsewhere) {
    return [...operatorPauseLines(run), ...ownerElsewhereLines(inspect.elsewhere)];
  }
  if (inspect.pausedOwnerLost) {
    // Status already names the lost owner and the available commands on its Owner line.
    if (mode === 'status') return [];
    const block = readChildBlock(run);
    const paused = block === undefined ? 'Paused' : `Paused at '${block.nodeId}'`;
    return [`${paused}, but its owner is gone.`, ownerLostMovesText(ownerLostRun(run))];
  }
  return runAttentionLines(CLI_WORKFLOW_SURFACE, run, limit, block =>
    blockedParentLines(block, inspect.subRuns, mode === 'status' ? 'when_quiet' : 'always')
  );
}

/** Attention lines for `workflow status`, or an unavailable notice when the inspect read failed. */
export function statusAttentionLines(
  run: WorkflowRun,
  limit: LimitFailure | undefined,
  inspect: RunInspectContext | null
): string[] {
  return inspect === null
    ? ['Sub-run facts unavailable — see logs']
    : inspectAttentionLines(run, limit, inspect, 'status');
}

/**
 * Read the remote-owner and blocked-parent facts `workflow get` and `workflow status` need to
 * stay in agreement with `workflow attention`. When `observedOwner` is supplied (as in
 * `workflow status`), that observation is reused instead of re-probing the owner.
 */
export async function readRunInspectContext(
  host: CliReaders,
  run: WorkflowRun,
  observedOwner?: RunOwnerObservation | null
): Promise<RunInspectContext> {
  const now = Date.now();
  const found = await waitedOnElsewhere(host.deps.store, run, now);
  const elsewhere = found === null ? null : elsewhereFacts(run, found);
  const subRuns =
    readChildBlock(run) === undefined ? [] : await unfinishedSubRuns(host.deps.store, run, now);
  // A stop request withdraws the child wait, but the executor still has to record the cancel.
  const pausedOwnerLost =
    run.status === 'paused' &&
    (await needsOwnProcess(host.deps.store, run)) &&
    (observedOwner !== undefined ? observedOwner : await observeRunOwner(host.deps.store, run)) ===
      'unreachable';
  return { elsewhere, subRuns, pausedOwnerLost };
}
