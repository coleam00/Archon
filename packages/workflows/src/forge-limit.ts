/**
 * The forge rate limit a failed node attempt waits on. `archon forge` records every forge
 * call a run makes as an `integration_operation` event stamped with the node attempt that
 * made it; the engine reads that audit, never the node's output, to tell a node that
 * failed on a rate-limited forge call from any other failure.
 */
import { z } from 'zod';
import { forgeOperationAuditSchema, mutationOperationSchema } from '@archon/forge/operations';
import type { ForgeLimit } from './schemas/forge-limit';
import type { IWorkflowStore } from './store';
import type { WorkflowEventRow } from './schemas/workflow-event';
import { getLog } from './dag/log';

/**
 * The data of one `integration_operation` event `archon forge` writes. `attemptId` is the
 * node attempt whose process made the call (`ARCHON_NODE_EXECUTION`), absent for a call
 * made outside a node, such as the end-of-run merge read.
 */
export const forgeOperationEventSchema = forgeOperationAuditSchema.extend({
  integration: z.literal('forge'),
  attemptId: z.string().min(1).optional(),
});
type ForgeOperationEvent = z.infer<typeof forgeOperationEventSchema>;
/** Only the stamp, so the attempt's last row is found even when the rest does not parse. */
const attemptOfEventSchema = forgeOperationEventSchema.pick({ attemptId: true });

/**
 * The forge limit a failed attempt waits on, or undefined when it failed on something else.
 *
 * The rule: the attempt failed, and the last forge call it made was refused as
 * `rate_limited`: a read, or a write whose `mutation.outcome` is `refused`. A write whose
 * outcome is unknown or unverified may have applied, so it never waits. A script that
 * caught the refusal and went on to another forge call has a later audit row, so it fails
 * as any failure does; one that caught it and completed did not fail. Only the attempt's
 * own calls count, so an earlier node, an earlier attempt or a run-level call never turns
 * a later failure into a wait. Only the typed `kind` and `retryAt` are read, never text.
 * Whether the run may wait on it at all is {@link forgeWriteRecorded}.
 */
export async function forgeLimitOfAttempt(
  store: Pick<IWorkflowStore, 'listEventsForRuns'>,
  runId: string,
  attemptId: string
): Promise<ForgeLimit | undefined> {
  const rows = (await store.listEventsForRuns([runId], ['integration_operation'])).get(runId);
  // Rows arrive in append order, so the last one of this attempt is its last forge call.
  const lastRow = (rows ?? [])
    .filter(row => attemptOfEventSchema.safeParse(row.data).data?.attemptId === attemptId)
    .at(-1);
  // A last call this binary cannot read, such as an operation a newer one added, is unknown.
  const last = lastRow && forgeOperationEventSchema.safeParse(lastRow.data).data;
  if (!last || last.result.ok || last.result.error.kind !== 'rate_limited') return undefined;
  if (isWrite(last) && !isRefused(last)) return undefined;
  const { error } = last.result;
  return {
    operation: last.operation,
    operationId: last.operationId,
    ...(error.retryAt !== undefined ? { retryAt: error.retryAt } : {}),
  };
}

/**
 * Whether the run recorded a forge write that applied or may have: one the forge did not
 * refuse, or a recorded call this binary cannot read. A forge-limit wait is admitted only
 * when there is none, whichever node made it and whatever the wake would run again: the
 * continuation reruns more than the failed nodes (an interrupted loop round, an
 * `always_run` node), so no per-node rule is attempted. A run with such a write fails on
 * the limit as before forge limits paused runs.
 *
 * An audit that cannot be read counts as one. Only recorded calls are seen: a write whose audit row was never saved, and anything a
 * node changes outside `archon forge`, are not. A node that runs again after a limit must
 * be safe to rerun, as a node rerun after a provider limit must be.
 */
export async function forgeWriteRecorded(
  store: Pick<IWorkflowStore, 'listEventsForRuns'>,
  runId: string
): Promise<boolean> {
  let rows: readonly WorkflowEventRow[] | undefined;
  try {
    rows = (await store.listEventsForRuns([runId], ['integration_operation'])).get(runId);
  } catch (err) {
    // An audit that cannot be read cannot show the rerun is safe, so the run fails as before.
    getLog().error({ err, workflowRunId: runId }, 'dag.forge_write_repeat_read_failed');
    return true;
  }
  return (rows ?? []).some(row => {
    const call = forgeOperationEventSchema.safeParse(row.data);
    return !call.success || (isWrite(call.data) && !isRefused(call.data));
  });
}

function isWrite(call: ForgeOperationEvent): boolean {
  return mutationOperationSchema.safeParse(call.operation).success;
}

/** A write the forge refused: nothing was applied. */
function isRefused(call: ForgeOperationEvent): boolean {
  return !call.result.ok && call.result.mutation?.outcome === 'refused';
}
