/**
 * The queued requests on a host this install does not drain, as queue items for
 * `AttentionQueueSource.itemsWithoutRun`. Only a drain of a request's own host admits it, so
 * nothing here moves such a start: without this item it would wait silently. The workflows
 * package knows no Archon home, so the host wiring passes the hosts the install drains.
 */
import { undrainedStartRef } from './attention-item-refs';
import { queueItemOf, type UndrainedStartQueueItem } from './attention-queue';
import { projectRef } from './project-ref';
import type { IWorkflowStore } from './store';

/** The store reads an undrained queued request's queue item needs. */
export type UndrainedStartItemStore = Pick<
  IWorkflowStore,
  'listQueuedStartsOffHosts' | 'getItem' | 'getItemPriority'
>;

/**
 * The queued requests on a host outside `drained`, each on its item, and in that item's
 * project, when its item reads. A start on a drained host that waits for its slot is not one.
 */
export async function undrainedStartItems(
  store: UndrainedStartItemStore,
  drained: ReadonlySet<string>
): Promise<UndrainedStartQueueItem[]> {
  const items: UndrainedStartQueueItem[] = [];
  for (const start of await store.listQueuedStartsOffHosts([...drained])) {
    const { item, priority } = await queueItemOf(store, start.itemId);
    items.push({
      kind: 'undrained_start',
      ref: undrainedStartRef(start.requestId),
      project: item === null ? null : projectRef(item.projectKey, null),
      ...(item === null ? {} : { item }),
      priority,
      revision: 1,
      labels: {},
      pausedAt: start.queuedAt,
      start: {
        requestId: start.requestId,
        resource: start.resource,
        hostId: start.hostId,
        blockerRunId: start.blockerRunId,
      },
    });
  }
  return items;
}
