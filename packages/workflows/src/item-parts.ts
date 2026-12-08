/**
 * An item's parts, the items an active `part_of` link joins to it, each with whether it is
 * done, for where the item stands (`itemStanding`).
 */
import { readHoldingItemEnd, type ItemEndStore } from './item-end';
import type { ItemLink, ItemLinkRead } from './schemas/item-link';
import type { WorkflowItem } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';

/**
 * Whether `link`, an active link read on item `itemId`, joins a part to it: a `part_of` link
 * pointing at the item.
 */
export function isPartLink(link: ItemLinkRead, itemId: string): link is ItemLink {
  return (
    !('type' in link) && link.ended === null && link.kind === 'part_of' && link.to.id === itemId
  );
}

/** Whether a linked item is done, and whether a cycle cut its reading short anywhere below. */
export interface PlacedDone {
  done: boolean;
  /**
   * An item met again inside its own links was taken as not done somewhere in this reading, so
   * the answer depends on the path it was reached by.
   */
  cut: boolean;
}

/**
 * The item's parts, each with whether it is done. A part is done when its change merged, any
 * end holds on it, as a work order counts its members (`work-order.ts`), or `placedDone` says
 * it stands `done`. `inside` is `visiting` with the item, for the part's own links. An item
 * met again inside its own links is not done, so a cycle of links ends, and the read is
 * `cut`. An unreadable link joins nothing; the item read reports it.
 *
 * What the item depends on is not read here: standing takes it from `readDependsOn`, the rule
 * the stop list reads too. A part is placed only to ask whether it stands `done`, which its
 * own parts, merge and end decide. `known` holds, by id, whether a part stands `done`, shared
 * by every placement of one read, so converging links place a part once rather than once per
 * path to it. Only an answer no cycle cut is kept: that one is the same whichever path reaches
 * the item, while a cut one depends on the items above it.
 */
export async function readParts(
  store: ItemEndStore & Pick<IWorkflowStore, 'getItemMerge'>,
  item: WorkflowItem,
  links: readonly ItemLinkRead[],
  visiting: ReadonlySet<string>,
  placedDone: (other: WorkflowItem, inside: ReadonlySet<string>) => Promise<PlacedDone>,
  known: Map<string, boolean>
): Promise<{ parts: { done: boolean }[]; cut: boolean }> {
  const inside = new Set([...visiting, item.id]);
  let cut = false;
  // An end row that does not read does not hold.
  const holdsEnd = async (id: string): Promise<boolean> => {
    const end = await readHoldingItemEnd(store, id);
    return end !== null && !('type' in end);
  };
  const done = async (other: WorkflowItem): Promise<boolean> => {
    // A merge row that does not read still says the change merged.
    if ((await store.getItemMerge(other.id)) !== null) return true;
    // Guarded by the id it is reached by, before it is placed, so a cycle ends however the
    // store resolves the item.
    if (inside.has(other.id)) {
      cut = true;
      return false;
    }
    const placed = known.get(other.id);
    if (placed !== undefined) return placed;
    const read = await placedDone(other, new Set([...inside, other.id]));
    if (read.cut) cut = true;
    else known.set(other.id, read.done);
    return read.done;
  };
  const parts: { done: boolean }[] = [];
  for (const link of links)
    if (isPartLink(link, item.id))
      parts.push({ done: (await holdsEnd(link.from.id)) || (await done(link.from)) });
  return { parts, cut };
}
