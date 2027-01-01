/**
 * A start on an item from a trigger's binding that is not yet prepared (held), as the item
 * read lists it, and as the read of many items lists the held starts that name an item.
 */
import { z } from 'zod';
import type { HeldStart, PreparingStart } from '../resource-start-store';
import { preparationRetrySchema } from './preparation-retry';
import { startIdSchema } from './start-id';
import type { WorkflowItem } from './workflow-run';

/** A held `trigger` start on one item, as the item read lists it. */
export type HeldItemStart = Pick<
  Extract<HeldStart, { kind: 'trigger' }>,
  'startId' | 'receiptId' | 'bindingId' | 'hostId' | 'workflow' | 'receivedAt' | 'problem' | 'retry'
>;

/**
 * A held start that names an item, as the read of many items lists it: with the project its
 * checkout is in, or, when that checkout matches more than one registered project, with
 * `unplaced`, the reason it could not be placed. An unplaced start belongs to no item's
 * standing; every item with its key reports it as degraded.
 */
export type ItemNamingHeldStart = HeldItemStart & { itemKey: string } & (
    | { projectKey: string }
    | { projectKey: null; unplaced: string }
  );

/**
 * A start on the item from a trigger's binding that is not yet prepared, so it has no
 * request or run. Under the install hold it waits for the withdrawal; otherwise for the next
 * drain of its host (`hostId`), which prepares it and admits, queues or skips it by its
 * binding's `overlap`. `workflow` is null when the stored binding does not read.
 */
export const itemHeldStartSchema = z.object({
  startId: startIdSchema,
  receiptId: z.string(),
  bindingId: z.string(),
  hostId: z.string().nullable(),
  workflow: z.string().nullable(),
  receivedAt: z.string(),
  /** The fault that stopped its last preparation; null when none did. */
  problem: z.string().nullable(),
  /** When it is prepared again after that fault; null when no time is set. */
  retry: preparationRetrySchema.nullable(),
});
export type ItemHeldStart = z.infer<typeof itemHeldStartSchema>;

/**
 * A start on the item withdrawn before it ran (`archon start withdraw`): before it was
 * prepared, or from its queue. `workflow` is null when its stored launch does not read.
 */
export const itemWithdrawnStartSchema = itemHeldStartSchema.omit({
  hostId: true,
  problem: true,
  retry: true,
});
export type WithdrawnItemStart = z.infer<typeof itemWithdrawnStartSchema>;

/**
 * A held start naming the item's key whose checkout matches more than one registered project,
 * so it could not be placed in any (`ItemNamingHeldStart`). It is not in `held` and does not
 * count toward `standing`; every item with its key reports it, since its project is unknown.
 * `message` says why.
 */
export const heldStartUnplacedSchema = z.object({
  type: z.literal('degraded'),
  reason: z.literal('held_start_unplaced'),
  startId: startIdSchema,
  receiptId: z.string(),
  workflow: z.string().nullable(),
  message: z.string(),
});

/** The `held_start_unplaced` reports of the unplaced starts naming `itemKey`. */
export function unplacedHeldStarts(
  held: readonly ItemNamingHeldStart[],
  itemKey: string
): z.infer<typeof heldStartUnplacedSchema>[] {
  return held.flatMap(start =>
    start.projectKey === null && start.itemKey === itemKey
      ? [
          {
            type: 'degraded' as const,
            reason: 'held_start_unplaced' as const,
            startId: start.startId,
            receiptId: start.receiptId,
            workflow: start.workflow,
            message: start.unplaced,
          },
        ]
      : []
  );
}

/**
 * A start on the item from a trigger's binding that a process is preparing (`preparing`),
 * owned by `ownerId` since `claimedAt`. Nothing else prepares it until that process finishes.
 * If that process stopped, `archon start recover-preparation --start <startId> --owner <ownerId>
 * --yes` returns it to pending; attention lists it as `preparation_lost`
 * only when this process can prove the preparer gone.
 */
export const itemPreparingStartSchema = z.object({
  startId: startIdSchema,
  receiptId: z.string(),
  bindingId: z.string(),
  hostId: z.string().nullable(),
  workflow: z.string().nullable(),
  ownerId: z.string(),
  claimedAt: z.string(),
});
export type ItemPreparingStart = z.infer<typeof itemPreparingStartSchema>;

/** The held starts placed on `item`, as its read lists them. */
export function heldStartsOn(
  held: readonly ItemNamingHeldStart[],
  item: Pick<WorkflowItem, 'projectKey' | 'key'>
): ItemHeldStart[] {
  return held
    .filter(start => start.projectKey === item.projectKey && start.itemKey === item.key)
    .map(({ startId, receiptId, bindingId, hostId, workflow, receivedAt, problem, retry }) => ({
      startId,
      receiptId,
      bindingId,
      hostId,
      workflow,
      receivedAt,
      problem,
      retry,
    }));
}

/** The starts on `item` a process is preparing, as its read lists them. */
export function preparingStartsOn(
  preparing: readonly PreparingStart[],
  item: Pick<WorkflowItem, 'id'>
): ItemPreparingStart[] {
  return preparing
    .filter(start => start.item?.id === item.id)
    .map(({ startId, receiptId, bindingId, hostId, workflow, ownerId, claimedAt }) => ({
      startId,
      receiptId,
      bindingId,
      hostId,
      workflow,
      ownerId,
      claimedAt,
    }));
}
