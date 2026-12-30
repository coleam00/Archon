/**
 * A queued start's captured source, and the rule that it goes once the start leaves the queue
 * without running: `withdrawQueuedStart` for an operator's withdrawal (`trigger withdraw`, a
 * `--no-queue` start that queued), `releaseQueuedLaunchSource` for a start a host drain took
 * back to prepare again.
 */
import { rm } from 'node:fs/promises';
import type { QueuedWithdrawal } from '@archon/workflows/resource-start-store';
import type { IWorkflowStore } from '@archon/workflows/store';
import { readWorkflowSourceState } from '@archon/workflows/schemas/workflow-run';

/**
 * Remove the source a queued start's launch captured, once its request no longer runs it. A
 * launch that captured none leaves nothing. Throws when its source record does not read:
 * what to remove cannot be known, so storage needs inspecting.
 */
export async function releaseQueuedLaunchSource(launch: {
  run: { metadata?: Record<string, unknown> };
}): Promise<void> {
  const source = readWorkflowSourceState(launch.run.metadata);
  if (source.kind === 'recorded') await rm(source.record.root, { recursive: true, force: true });
  if (source.kind === 'unreadable')
    throw new Error(
      `its source record is unreadable (${source.detail}); inspect storage before cleanup.`
    );
}

/**
 * What became of a withdrawn start's source: `released` (or it captured none), `unreadable_launch`
 * when the stored launch did not read so no source could be found, or `left` with why the
 * release failed.
 */
export type WithdrawnSource =
  | { source: 'released' }
  | { source: 'unreadable_launch' }
  | { source: 'left'; problem: string };

/**
 * Take queued request `requestId` off its queue and release the source its launch captured.
 * A request that is not queued is left alone and what it is returned; null when no request has
 * the id. The request is withdrawn before its source is touched, so a failed release is a
 * result, never a throw: the queue behind it has already moved on.
 */
export async function withdrawQueuedStart(
  store: Pick<IWorkflowStore, 'withdrawQueuedResourceStart'>,
  requestId: string
): Promise<WithdrawnSource | Extract<QueuedWithdrawal, { status: unknown }> | null> {
  const withdrawn = await store.withdrawQueuedResourceStart(requestId);
  if (withdrawn === null || 'status' in withdrawn) return withdrawn;
  if (withdrawn.launch === null) return { source: 'unreadable_launch' };
  try {
    await releaseQueuedLaunchSource(withdrawn.launch);
    return { source: 'released' };
  } catch (error) {
    return { source: 'left', problem: (error as Error).message };
  }
}
