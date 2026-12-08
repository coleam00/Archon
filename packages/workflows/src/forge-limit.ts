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

/**
 * The data of one `integration_operation` event `archon forge` writes. `attemptId` is the
 * node attempt whose process made the call (`ARCHON_NODE_EXECUTION`), absent for a call
 * made outside a node, such as the end-of-run merge read.
 */
export const forgeOperationEventSchema = forgeOperationAuditSchema.extend({
  integration: z.literal('forge'),
  attemptId: z.string().min(1).optional(),
});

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
 */
export async function forgeLimitOfAttempt(
  store: Pick<IWorkflowStore, 'listEventsForRuns'>,
  runId: string,
  attemptId: string
): Promise<ForgeLimit | undefined> {
  const rows = (await store.listEventsForRuns([runId], ['integration_operation'])).get(runId);
  // Rows arrive in append order, so the last one of this attempt is its last forge call.
  const last = (rows ?? [])
    .map(row => forgeOperationEventSchema.safeParse(row.data))
    .flatMap(parsed => (parsed.success && parsed.data.attemptId === attemptId ? [parsed.data] : []))
    .at(-1);
  if (last === undefined || last.result.ok) return undefined;
  const { error, mutation } = last.result;
  if (error.kind !== 'rate_limited') return undefined;
  const write = mutationOperationSchema.safeParse(last.operation).success;
  if (write && mutation?.outcome !== 'refused') return undefined;
  return {
    operation: last.operation,
    operationId: last.operationId,
    ...(error.retryAt !== undefined ? { retryAt: error.retryAt } : {}),
  };
}
