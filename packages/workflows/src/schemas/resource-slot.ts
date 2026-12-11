import { z } from 'zod';

/**
 * Where the limit admission applies to a resource comes from: the install config's
 * `concurrency.resources.<resource>`, or its starts (`start`): the capacity the slot recorded
 * from them (`recordedResourceCapacity`), the last one a start declared or the default (1) when
 * none declared one. A slot records the default as it records a declared number, so the two
 * are one source.
 */
export const resourceCapacitySourceSchema = z.enum(['install_config', 'start']);
export type ResourceCapacitySource = z.infer<typeof resourceCapacitySourceSchema>;

/**
 * A resource slot as admission sees it: the limit it applies and where that limit comes
 * from, the live runs holding a slot (oldest first), and the queued starts a drain considers (a start
 * a hold keeps is left out) in the order it admits them. `hostId` names the host whose drain admits a queued start.
 */
export const resourceSlotInspectionSchema = z.object({
  resource: z.string(),
  limit: z.number().int(),
  source: resourceCapacitySourceSchema,
  holders: z.array(z.object({ runId: z.string(), workflowName: z.string().nullable() })),
  queued: z.array(
    z.object({ requestId: z.string(), hostId: z.string(), workflowName: z.string().nullable() })
  ),
});
export type ResourceSlotInspection = z.infer<typeof resourceSlotInspectionSchema>;
