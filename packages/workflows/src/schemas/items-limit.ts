import { z } from 'zod';

/**
 * The items limit of a resource (`concurrency.items.<resource>`) and how many items are in work
 * there now. At `inWork >= limit` no new item begins on the resource; work underway and items
 * with priority go on, so `inWork` can be above the limit.
 */
export const itemsLimitSchema = z.object({
  limit: z.number().int().positive(),
  inWork: z.number().int().nonnegative(),
});
export type ItemsLimit = z.infer<typeof itemsLimitSchema>;

export function describeItemsLimit({ limit, inWork }: ItemsLimit, resource: string): string {
  return `the items limit of resource '${resource}' (${String(inWork)} of ${String(limit)} items in work)`;
}

/** What a store that keeps no items refuses the limit as. */
export const ITEMS_LIMIT_FEATURE = 'concurrency.items (how many items may be in work)';
