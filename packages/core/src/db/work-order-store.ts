/**
 * The item reads the work-order rules take (`@archon/workflows/work-order`), through a caller's
 * transaction.
 */
import type { WorkOrderStore } from '@archon/workflows/work-order';
import { holdingItemEnd } from './item-ends';
import { readItemLinks } from './item-links';
import { readMerge } from './item-merges';
import type { TransactionQuery } from './resource-slots';

/** The reads through `query`. */
export function workOrderStore(query: TransactionQuery): WorkOrderStore {
  return {
    listItemLinks: (itemId, filter) => readItemLinks(query, itemId, filter),
    getItemMerge: itemId => readMerge(query, itemId),
    getHoldingItemEnd: itemId => holdingItemEnd(query, itemId),
  };
}

/** `workOrderStore` with each item's facts read once, for one read that asks about many items. */
export function workOrderStoreOnce(query: TransactionQuery): WorkOrderStore {
  const store = workOrderStore(query);
  const once = <T>(read: (itemId: string) => Promise<T>): ((itemId: string) => Promise<T>) => {
    const reads = new Map<string, Promise<T>>();
    return itemId => {
      const known = reads.get(itemId) ?? read(itemId);
      reads.set(itemId, known);
      return known;
    };
  };
  const active = once(itemId => store.listItemLinks(itemId, { active: true }));
  return {
    listItemLinks: (itemId, filter) =>
      filter?.active ? active(itemId) : store.listItemLinks(itemId),
    getItemMerge: once(store.getItemMerge),
    getHoldingItemEnd: once(store.getHoldingItemEnd),
  };
}
