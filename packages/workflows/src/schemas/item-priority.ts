/**
 * An item's priority: a place in the install's one list of items with priority, the item's own or
 * inherited from an item it is `part_of` through active links, at any depth; of several, the
 * earliest. A queued start of an item with priority goes ahead of every one without on its
 * resource and host (`queueRankSchema`), in the order of the list. A slot already held is never
 * taken.
 */
import { z } from 'zod';
import { workflowItemSchema } from './workflow-run';

/** Where an item's priority comes from. A read is null when the item has none. */
export const itemPrioritySchema = z.object({
  /** The item records priority itself (`archon item priority-set`). */
  own: z.boolean(),
  /** The items it is `part_of` (directly or further up) that record priority, by key. */
  inheritedFrom: z.array(workflowItemSchema),
});
export type ItemPriority = z.infer<typeof itemPrioritySchema>;

export interface ItemPriorityTarget {
  projectKey: string;
  key: string;
}

/**
 * An item and where it goes in the list. With `before`, in front of that item, moved there when it
 * has a place; without it, at the end, or where it stands when it has a place.
 */
export interface ItemPriorityPlacement extends ItemPriorityTarget {
  before?: ItemPriorityTarget;
}
