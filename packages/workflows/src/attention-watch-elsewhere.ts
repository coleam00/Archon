/**
 * The attention stream's part for `owner_elsewhere` items. They open because time passes and
 * close when a process on another host is seen again, and neither commits an event, so the
 * stream reads them again whenever the attention signal moves and compares them with what it
 * holds open.
 */
import { isDeepStrictEqual } from 'node:util';
import {
  ownerElsewhereItems,
  type AttentionQueueItem,
  type AttentionQueueSource,
  type RunAttentionQueueItem,
} from './attention-queue';
import type { OwnerObserver } from './owner-observation';
import { splitAttentionRead, type AttentionRead } from './schemas/attention-degraded';

/** The part of a host's owner observer the stream reads these items with. */
export type OwnerElsewhereObserver = Pick<OwnerObserver, 'runs' | 'elsewhere'>;

type OwnerElsewhereItem = Extract<RunAttentionQueueItem, { kind: 'owner_elsewhere' }>;
export const isElsewhereItem = (item: AttentionQueueItem): item is OwnerElsewhereItem =>
  item.kind === 'owner_elsewhere';

/**
 * The open `owner_elsewhere` items, and a report for each unfinished run that did not read
 * and `reported` does not hold already; nothing without an observer.
 */
export async function readElsewhere(
  source: AttentionQueueSource,
  observer: OwnerElsewhereObserver | undefined,
  reported: readonly AttentionRead<AttentionQueueItem>[] = []
): Promise<AttentionRead<RunAttentionQueueItem>[]> {
  if (observer === undefined) return [];
  const known = new Set(splitAttentionRead(reported).degraded.map(report => report.runId));
  const { values, degraded } = splitAttentionRead(await observer.runs());
  const items = await ownerElsewhereItems(source, observer, values);
  return [...items, ...degraded.filter(report => !known.has(report.runId))];
}

/**
 * What changed between the items a stream holds `open` and `read`: the ones to close, then the
 * ones to send. Only items of this kind are compared: a stop request on the run shares the ref
 * and replaces the item by its own event. An item whose run did not read stays open.
 */
export function elsewhereChanges(
  open: ReadonlyMap<string, AttentionQueueItem>,
  read: readonly AttentionRead<RunAttentionQueueItem>[],
  inWatch: (item: AttentionQueueItem) => boolean
): { closed: OwnerElsewhereItem[]; opened: RunAttentionQueueItem[] } {
  const { values, degraded } = splitAttentionRead(read);
  const listed = values.filter(inWatch);
  const kept = new Set([
    ...listed.map(item => item.run.id),
    ...degraded.map(report => report.runId),
  ]);
  return {
    closed: [...open.values()].filter(isElsewhereItem).filter(item => !kept.has(item.run.id)),
    opened: listed.filter(item => !isDeepStrictEqual(open.get(item.ref), item)),
  };
}
