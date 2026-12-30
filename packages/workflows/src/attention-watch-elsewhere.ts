/**
 * The attention stream's part for `owner_elsewhere` items. They open because time passes and
 * close when a process on another host is seen again, and neither commits an event, so the
 * stream reads them again whenever the attention signal moves and compares them with what it
 * holds open.
 */
import { isDeepStrictEqual } from 'node:util';
import {
  ownerElsewhereItems,
  stallsGiveWay,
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
 * The open `owner_elsewhere` items, and a report for each unfinished run that did not read;
 * nothing without an observer.
 */
async function readElsewhere(
  source: AttentionQueueSource,
  observer: OwnerElsewhereObserver | undefined
): Promise<AttentionRead<RunAttentionQueueItem>[]> {
  if (observer === undefined) return [];
  const { values, degraded } = splitAttentionRead(await observer.runs());
  return [...(await ownerElsewhereItems(source, observer, values)), ...degraded];
}

/** `listed` with the open `owner_elsewhere` items, for a snapshot. A run is reported once. */
export async function withElsewhere(
  source: AttentionQueueSource,
  observer: OwnerElsewhereObserver | undefined,
  listed: readonly AttentionRead<AttentionQueueItem>[]
): Promise<AttentionRead<AttentionQueueItem>[]> {
  const { values, degraded } = splitAttentionRead(await readElsewhere(source, observer));
  const known = new Set(splitAttentionRead(listed).degraded.map(report => report.runId));
  return [
    ...stallsGiveWay(listed, values),
    ...values,
    ...degraded.filter(report => !known.has(report.runId)),
  ];
}

/** What a stream does with a change of these items, one line at a time. */
interface ElsewhereMoves {
  close(item: OwnerElsewhereItem): Promise<void>;
  send(item: RunAttentionQueueItem): Promise<void>;
  /** Compare the run's other items again: a stall gives way to an open item, and comes back. */
  refresh(runId: string): Promise<void>;
}

/**
 * Read the items again and bring what a stream holds `open` in line. Only items of this kind
 * are compared: a stop request on the run shares the ref and replaces the item by its own
 * event. An item whose run did not read stays open.
 */
export async function reconcileElsewhere(
  source: AttentionQueueSource,
  observer: OwnerElsewhereObserver | undefined,
  open: ReadonlyMap<string, AttentionQueueItem>,
  inWatch: (item: AttentionQueueItem) => boolean,
  moves: ElsewhereMoves
): Promise<void> {
  const { values, degraded } = splitAttentionRead(await readElsewhere(source, observer));
  const listed = values.filter(inWatch);
  const kept = new Set([...listed.map(item => item.run.id), ...degraded.map(({ runId }) => runId)]);
  for (const item of [...open.values()].filter(isElsewhereItem)) {
    if (kept.has(item.run.id)) continue;
    await moves.close(item);
    await moves.refresh(item.run.id);
  }
  for (const item of listed) {
    if (isDeepStrictEqual(open.get(item.ref), item)) continue;
    await moves.send(item);
    await moves.refresh(item.run.id);
  }
}
