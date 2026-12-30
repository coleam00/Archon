import { observeRunOwner } from '@archon/core/services/run-attention-watch';
import { runAttentionLines } from '@archon/workflows/attention-text';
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
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { RunOwnerObservation } from '@archon/workflows/schemas/workflow-run-listing';
import type { CliReaders } from '../utils/command-host';
import { getLog } from './workflow-shared';

export interface RunInspectContext {
  elsewhere: ElsewhereFacts | null;
  subRuns: readonly UnfinishedSubRun[];
  blockedParentOwnerLost: boolean;
}

/**
 * Attention lines shared by `workflow get` and `workflow status`: a quiet sub-run on another host
 * prints its `owner_elsewhere` lines (stalls give way to it, matching `workflow attention`), and
 * a paused parent blocked on sub-runs delegates to `blockedParentLines`.
 */
export function inspectAttentionLines(
  run: WorkflowRun,
  limit: LimitFailure | undefined,
  inspect?: Partial<RunInspectContext>
): string[] {
  if (inspect?.elsewhere) return ownerElsewhereLines(inspect.elsewhere);
  const ownerLost = inspect?.blockedParentOwnerLost ? { runId: run.id } : undefined;
  return runAttentionLines(CLI_WORKFLOW_SURFACE, run, limit, block =>
    blockedParentLines(block, inspect?.subRuns ?? [], ownerLost)
  );
}

/**
 * Read the remote-owner and blocked-parent facts `workflow get` and `workflow status` need to
 * stay in agreement with `workflow attention`. When `observedOwner` is supplied (as in
 * `workflow status`), that observation is reused instead of re-probing the owner.
 */
export async function readRunInspectContext(
  host: CliReaders,
  run: WorkflowRun,
  now: number = Date.now(),
  observedOwner?: RunOwnerObservation | null
): Promise<RunInspectContext> {
  let elsewhere: ElsewhereFacts | null = null;
  try {
    const found = await waitedOnElsewhere(host.deps.store, run, now);
    if (found !== null) elsewhere = elsewhereFacts(run, found);
  } catch (error) {
    getLog().warn({ err: error, runId: run.id }, 'cli.workflow_inspect_elsewhere_unreadable');
  }
  if (readChildBlock(run) === undefined) {
    return { elsewhere, subRuns: [], blockedParentOwnerLost: false };
  }
  let subRuns: readonly UnfinishedSubRun[] = [];
  let blockedParentOwnerLost = false;
  try {
    subRuns = await unfinishedSubRuns(host.deps.store, run, now);
    if (subRuns.length === 0 && (await needsOwnProcess(host.deps.store, run))) {
      const owner =
        observedOwner !== undefined ? observedOwner : await observeRunOwner(host.deps.store, run);
      blockedParentOwnerLost = owner === 'unreachable';
    }
  } catch (error) {
    getLog().warn({ err: error, runId: run.id }, 'cli.workflow_inspect_subruns_unreadable');
  }
  return { elsewhere, subRuns, blockedParentOwnerLost };
}
