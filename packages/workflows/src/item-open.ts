/**
 * What may be open on an item: the unprepared and preparing binding starts and the attention
 * queue, of which `placeItem` takes the item's own. A read of many items reads them whole, once;
 * a read of one reads them for that item alone, and for each item placed with it.
 */
import { listAttentionQueue } from './attention-queue';
import type { ItemAttentionScope } from './attention-scope';
import { itemRunTree } from './item-answers';
import type { ItemReadSource } from './item-read';
import { splitAttentionRead } from './schemas/attention-degraded';
import type { WorkflowItem } from './schemas/workflow-run';

/**
 * Read whole, or narrowed to one item, when each list may still hold more than the item's.
 * `scope` reads the item's run tree after the starts: in the order a start moves through, one
 * that moves on between two reads shows twice, never in neither.
 */
async function readOpenEntries(
  source: ItemReadSource,
  itemKey?: string,
  scope?: () => Promise<ItemAttentionScope>
) {
  const held = await source.store.listAllHeldItemStarts(itemKey);
  const preparing = await source.store.listPreparingStarts(itemKey);
  const { itemsWithoutRun } = source;
  // The one queue reader, so a question here reads as `workflow attention` lists it,
  // `owner_lost` included: a run whose owner is gone is the item's to decide on. Its lost
  // preparations come from the same read of the preparing starts as `preparing`.
  const queue = await listAttentionQueue(
    {
      ...source,
      ...(itemsWithoutRun === undefined
        ? {}
        : { itemsWithoutRun: of => itemsWithoutRun(of, { preparing }) }),
    },
    { item: await scope?.() }
  );
  return { held, preparing, queue: splitAttentionRead(queue) };
}

/**
 * What may be open on an item. `placeItem` asks it before it reads the item's queued starts and
 * runs, for the reason `readOpenEntries` gives.
 */
export type OpenOn = (item: WorkflowItem) => ReturnType<typeof readOpenEntries>;

/** For many items: what is open in the whole install, read once now. */
export async function openInInstall(source: ItemReadSource): Promise<OpenOn> {
  const open = await readOpenEntries(source);
  return async () => open;
}

/** For one item and those placed with it: each read for that item alone, once. */
export function openPerItem(
  source: ItemReadSource,
  runsOf: (item: WorkflowItem) => Promise<Parameters<typeof itemRunTree>[0] | null>
): OpenOn {
  const opened = new Map<string, ReturnType<OpenOn>>();
  return item => {
    const open =
      opened.get(item.id) ??
      readOpenEntries(source, item.key, async () => {
        const found = await runsOf(item);
        return { item, runs: found === null ? [] : itemRunTree(found) };
      });
    opened.set(item.id, open);
    return open;
  };
}
