import { observeRunOwner } from '@archon/core/services/run-attention-watch';
import { childBlockLines, runAttentionLines } from '@archon/workflows/attention-text';
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import type { LimitFailure } from '@archon/workflows/node-record-reader';
import { blockedParentLines, ownerElsewhereLines } from '@archon/workflows/owner-elsewhere-text';
import {
  elsewhereFacts,
  unfinishedSubRuns,
  waitedOnElsewhere,
  type ElsewhereFacts,
  type UnfinishedSubRun,
} from '@archon/workflows/owner-observation';
import { needsOwnProcess } from '@archon/workflows/run-attention-resolution';
import { readChildBlock } from '@archon/workflows/schemas/child-block';
import { describeOperatorPause, operatorPause } from '@archon/workflows/schemas/operator-pause';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { RunOwnerObservation } from '@archon/workflows/schemas/workflow-run-listing';
import type { CliReaders } from '../utils/command-host';
import { ownerLostMoves } from './workflow-attention-text';

export interface RunInspectContext {
  elsewhere: ElsewhereFacts | null;
  subRuns: readonly UnfinishedSubRun[];
  blockedParentOwnerLost: boolean;
}

const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Attention lines shared by `workflow get` and `workflow status`: a quiet sub-run on another host
 * prints its `owner_elsewhere` lines (stalls give way to it, matching `workflow attention`), and
 * a paused parent blocked on sub-runs uses attention's own lost-owner rule and wording. In
 * `status` mode, a healthy waiting parent keeps the plain `childBlockLines` text without
 * repeating sub-runs the listing already shows.
 */
export function inspectAttentionLines(
  run: WorkflowRun,
  limit: LimitFailure | undefined,
  inspect: RunInspectContext,
  mode: 'detail' | 'status' = 'detail'
): string[] {
  if (inspect.elsewhere) {
    const pause = operatorPause(run);
    const prefix = pause === null ? [] : [capitalize(describeOperatorPause(pause))];
    return [...prefix, ...ownerElsewhereLines(inspect.elsewhere)];
  }
  return runAttentionLines(CLI_WORKFLOW_SURFACE, run, limit, block => {
    if (inspect.blockedParentOwnerLost) {
      return [
        `Paused at '${block.nodeId}', but its owner is gone.`,
        ownerLostMoves(run.id, run.status, false),
      ];
    }
    const isQuiet = inspect.subRuns.some(subRun => subRun.elsewhere?.quiet === true);
    if (mode === 'status' && !isQuiet) return childBlockLines(block);
    return blockedParentLines(block, inspect.subRuns);
  });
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
  if (readChildBlock(run) === undefined) {
    return { elsewhere, subRuns: [], blockedParentOwnerLost: false };
  }
  const subRuns = await unfinishedSubRuns(host.deps.store, run, now);
  const blockedParentOwnerLost =
    (await needsOwnProcess(host.deps.store, run)) &&
    (observedOwner !== undefined ? observedOwner : await observeRunOwner(host.deps.store, run)) ===
      'unreachable';
  return { elsewhere, subRuns, blockedParentOwnerLost };
}
