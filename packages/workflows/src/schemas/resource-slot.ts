import { z } from 'zod';
import { workflowItemSchema } from './workflow-run';

/**
 * Where the limit admission applies to a resource comes from: the install config's
 * `concurrency.resources.<resource>`, or `start`: the slot's recorded fallback, from its starts
 * (what they declare, or the default). The record does not say which start set it or whether
 * the default did, so the source does not either.
 */
export const resourceCapacitySourceSchema = z.enum(['install_config', 'start']);
export type ResourceCapacitySource = z.infer<typeof resourceCapacitySourceSchema>;

/**
 * Where a queued start stands in its resource's queue, in queue order: on an item with
 * `priority`, its own or inherited; on an item already `underway` on the resource; or `new`.
 * Priority starts go in the order of the priority list; starts of one place in it, and those
 * underway or new, go oldest first. Which rank a start has is the store's to read.
 */
export const queueRankSchema = z.enum(['priority', 'underway', 'new']);
export type QueueRank = z.infer<typeof queueRankSchema>;

const QUEUE_RANK_NUMBERS = {
  underway: Number.MAX_SAFE_INTEGER - 1,
  new: Number.MAX_SAFE_INTEGER,
} as const satisfies Record<Exclude<QueueRank, 'priority'>, number>;

/**
 * A rank as the number SQL orders by and admission compares, lower first. A start on an item with
 * priority has its item's position in the priority list instead, from 1: below both of these.
 */
export function queueRankNumber(rank: keyof typeof QUEUE_RANK_NUMBERS): number {
  return QUEUE_RANK_NUMBERS[rank];
}

/** The rank `number` stands for: a position in the priority list, or `queueRankNumber`'s. */
export function queueRankAt(number: number): QueueRank {
  if (number < QUEUE_RANK_NUMBERS.underway) return 'priority';
  return number === QUEUE_RANK_NUMBERS.underway ? 'underway' : 'new';
}

/**
 * A resource slot as admission sees it: the limit it applies and where that limit comes
 * from, the live runs holding a slot (oldest first), the paused runs waiting to take one back, and
 * the queued starts a drain considers (a start a hold keeps is left out) in the order it admits them.
 * `waiters` gave back their slot and were refused for capacity, first at `since`. They hold no slot,
 * count against the limit like holders, go ahead of queued starts, and are listed in the order they
 * go (`capacityWaiters`). `hostId` names the host whose drain admits a queued start. `items` is the
 * resource's items limit with every item that counts against it, oldest first, and its newest run
 * there; null without a limit, and in a store that keeps no items.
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
    z.object({
      requestId: z.string(),
      hostId: z.string(),
      workflowName: z.string().nullable(),
      rank: queueRankSchema,
    })
  ),
  items: z
    .object({
      limit: z.number().int(),
      inWork: z.array(workflowItemSchema.extend({ runId: z.string() })),
    })
    .nullable(),
});
export type ResourceSlotInspection = z.infer<typeof resourceSlotInspectionSchema>;
