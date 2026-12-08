/**
 * The forge rate limit a failed node attempt waits on. `archon forge` records every forge
 * call a run makes as an `integration_operation` event stamped with the node attempt that
 * made it; the engine reads that audit, never the node's output, to tell a node that
 * failed on a rate-limited forge call from any other failure.
 */
import { z } from 'zod';
import { forgeOperationAuditSchema, mutationOperationSchema } from '@archon/forge/operations';
import type { ForgeLimit } from './schemas/forge-limit';
import { NODE_STATE_EVENT_TYPES, type IWorkflowStore } from './store';
import type { WorkflowRun } from './schemas/workflow-run';
import { buildRunNodeStates } from './terminal-record';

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
 * Whether waiting is safe, given what the wake runs again, is {@link forgeWriteWouldRepeat}.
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
 * Whether continuing `run` would send a forge write again. A wake runs every failed step
 * again from its start, the limited node and the failed steps after it alike, so a forge
 * write any of them made, by any of its attempts, repeats unless the forge refused it. A
 * recorded call this binary cannot read may be a write, so it counts too.
 *
 * Only recorded calls are seen: a write whose audit row was never saved, and anything a
 * node changes outside `archon forge`, are not. A node that runs again after a limit must
 * be safe to rerun, as a node rerun after a provider limit must be.
 */
export async function forgeWriteWouldRepeat(
  store: Pick<IWorkflowStore, 'listEventsForRuns'>,
  run: Pick<WorkflowRun, 'id' | 'metadata'>
): Promise<boolean> {
  const events =
    (
      await store.listEventsForRuns([run.id], [...NODE_STATE_EVENT_TYPES, 'integration_operation'])
    ).get(run.id) ?? [];
  const failedSteps = new Set(
    buildRunNodeStates(
      run,
      events.filter(event => event.event_type !== 'integration_operation')
    )
      .filter(node => node.state === 'failed')
      .map(node => node.node_id)
  );
  return events.some(event => {
    if (event.event_type !== 'integration_operation') return false;
    if (!event.step_name || !failedSteps.has(event.step_name)) return false;
    const call = forgeOperationEventSchema.safeParse(event.data);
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
