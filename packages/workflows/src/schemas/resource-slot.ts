import { z } from 'zod';

/**
 * Where the limit admission applies to a resource comes from: the install config's
 * `concurrency.resources.<resource>`, or `start`: the slot's recorded fallback, from its starts
 * (what they declare, or the default). The record does not say which start set it or whether
 * the default did, so the source does not either.
 */
export const resourceCapacitySourceSchema = z.enum(['install_config', 'start']);
export type ResourceCapacitySource = z.infer<typeof resourceCapacitySourceSchema>;

/**
 * A resource slot as admission sees it: the limit it applies and where that limit comes
 * from, the live runs holding a slot (oldest first), the paused runs waiting to take one back, and
 * the queued starts a drain considers (a start a hold keeps is left out) in the order it admits them.
 * `waiters` gave back their slot and were refused for capacity, first at `since`. They hold no slot,
 * count against the limit like holders, go ahead of queued starts, and are listed in the order they
 * go (`capacityWaiters`). `hostId` names the host whose drain admits a queued start.
 */
export const resourceSlotInspectionSchema = z.object({
  resource: z.string(),
  limit: z.number().int(),
  source: resourceCapacitySourceSchema,
  holders: z.array(z.object({ runId: z.string(), workflowName: z.string().nullable() })),
  waiters: z.array(
    z.object({ runId: z.string(), workflowName: z.string().nullable(), since: z.string() })
  ),
  queued: z.array(
    z.object({ requestId: z.string(), hostId: z.string(), workflowName: z.string().nullable() })
  ),
});
export type ResourceSlotInspection = z.infer<typeof resourceSlotInspectionSchema>;
