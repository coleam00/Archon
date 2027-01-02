/**
 * The attention feed's cursor, what changed since one, and how a reader waits for a change. A
 * cursor is a short digest of each item a caller was handed, so nothing is stored: the next read
 * is compared with it, every kind of item included, also the kinds that open with no event
 * (`stalled`, `usage_limit`, `owner_lost`, `no_waker`). It never grows too old; at worst an item
 * is delivered again. Its seed is what makes the id of a change (`feedChangeId`) the same on a
 * replay and new when an item returns to an earlier state.
 *
 * A cursor is bound to the install by an HMAC under a subkey of the install key
 * (`getEncryptionKey`), which every process of an install shares, so a cursor from another
 * install, or one that was altered, is refused rather than compared.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  attentionQueueItemSchema,
  heldRunOf,
  leftByRun,
  type AttentionList,
  type AttentionQueueItem,
} from '@archon/workflows/attention-queue';
import { withoutStopFacts } from '@archon/workflows/schemas/stop-facts';
import type { AttentionSignal } from '@archon/workflows/store';
import { z } from 'zod';
import { getEncryptionKey } from '../utils/token-crypto';

/** One item as a cursor remembers it: its ref, a digest of it, and the run it reads from. */
export interface FeedEntry {
  ref: string;
  digest: string;
  /** The run the item reads from, so an item of a run that does not read is not taken as closed. */
  runId?: string;
}

/** What a caller was handed: the open items as it knows them. */
export interface FeedCursor {
  /**
   * Names this cursor among every cursor of the feed: a hash of the cursor before it and of its
   * own entries, so two cursors with the same entries but another history have other seeds.
   */
  seed: string;
  entries: readonly FeedEntry[];
}

const VERSION = 'af2';
const TAG_BYTES = 16;
const DIGEST_BYTES = 8;

/** The body as encoded: the seed, and `[ref, digest]` or `[ref, digest, runId]` per item. */
const bodySchema = z.object({
  seed: z.string().min(1),
  entries: z.array(
    z.union([
      z.tuple([z.string().min(1), z.string().min(1)]),
      z.tuple([z.string().min(1), z.string().min(1), z.string().min(1)]),
    ])
  ),
});

function digestOf(text: string): string {
  return createHash('sha256').update(text).digest().subarray(0, DIGEST_BYTES).toString('base64url');
}

/** An entry as the body holds it. */
function encodedEntry({ ref, digest, runId }: FeedEntry): string[] {
  return runId === undefined ? [ref, digest] : [ref, digest, runId];
}

/** The cursor that follows the one seeded `seed`, holding `entries`. */
function cursorAfter(seed: string, entries: readonly FeedEntry[]): FeedCursor {
  return { seed: digestOf(JSON.stringify([seed, entries.map(encodedEntry)])), entries };
}

/**
 * An empty set in place of `text`, a cursor that does not decode: every open item is new since
 * it. Its seed comes from `text`, so a replay from the same text gives the same ids.
 */
export function cursorInPlaceOf(text: string): FeedCursor {
  return { seed: digestOf(text), entries: [] };
}

/**
 * `item` as a cursor remembers it. The digest is over the item as it is delivered (the
 * schema's output, in its key order), so any change to the item changes it, without relying on a
 * revision counter. What is only beside it does not (`withoutStopFacts`): one more failure in a
 * burst would hand over every other stop of it again.
 */
export function feedEntry(item: AttentionQueueItem): FeedEntry {
  const digest = digestOf(JSON.stringify(withoutStopFacts(attentionQueueItemSchema.parse(item))));
  return { ref: item.ref, digest, ...readFromRun(item) };
}

/** The run `item` reads from, as an entry that remembers the item holds it (`isHeldOpen`). */
export function readFromRun(item: AttentionQueueItem): { runId?: string } {
  const runId = heldRunOf(item)?.id ?? leftByRun(item)?.runId;
  return runId === undefined ? {} : { runId };
}

/** Whether a remembered entry that `list` lacks is not closed by that: its run did not read. */
export function isHeldOpen(
  { runId }: { runId?: string },
  list: Pick<AttentionList, 'unreadableRunIds'>
): boolean {
  return runId !== undefined && list.unreadableRunIds.has(runId);
}

/** The key cursors are signed with on this install. Never log it. */
export function feedCursorKey(): Buffer {
  return createHmac('sha256', getEncryptionKey())
    .update('archon attention feed cursor v1')
    .digest();
}

function tagOf(signed: string, key: Buffer): Buffer {
  return createHmac('sha256', key).update(signed).digest().subarray(0, TAG_BYTES);
}

/** `cursor` signed with `key`: `af2.<body>.<tag>`, all base64url. */
export function encodeFeedCursor({ seed, entries }: FeedCursor, key: Buffer): string {
  const body = Buffer.from(JSON.stringify({ seed, entries: entries.map(encodedEntry) })).toString(
    'base64url'
  );
  const signed = `${VERSION}.${body}`;
  return `${signed}.${tagOf(signed, key).toString('base64url')}`;
}

/**
 * The cursor `text` encodes, or undefined when it is not a cursor this install signed: another
 * version, another install's key, an altered body, or text that does not parse.
 */
export function decodeFeedCursor(text: string, key: Buffer): FeedCursor | undefined {
  const parts = text.split('.');
  if (parts.length !== 3 || parts[0] !== VERSION) return undefined;
  const [version, body, tag] = parts as [string, string, string];
  const given = Buffer.from(tag, 'base64url');
  const expected = tagOf(`${version}.${body}`, key);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) return undefined;
  return {
    seed: parsed.data.seed,
    entries: parsed.data.entries.map(([ref, digest, runId]) => ({
      ref,
      digest,
      ...(runId === undefined ? {} : { runId }),
    })),
  };
}

/** One change since a cursor: an item it lacks, one that differs from it, or one that closed. */
export type FeedChange =
  | { change: 'opened' | 'changed'; item: AttentionQueueItem; entry: FeedEntry }
  | { change: 'closed'; entry: FeedEntry };

/**
 * The id of `change` since `cursor`: the same whenever that cursor is read again and shows the
 * same change, and another one when the item returns to a state it had before, which a digest
 * alone would not tell apart.
 */
export function feedChangeId(cursor: FeedCursor, { change, entry }: FeedChange): string {
  const became = change === 'closed' ? 'closed' : entry.digest;
  return digestOf(JSON.stringify([cursor.seed, entry.ref, became]));
}

/** What a read shows against a cursor. */
export interface FeedBatch {
  /** No cursor was given, an item is new or changed, or an item of the cursor closed. */
  differs: boolean;
  /** What closed, then what opened or changed in list order; every item without a cursor. */
  changes: FeedChange[];
  /** Every ref still open: a cursor ref missing here closed. */
  open: string[];
  /** The next cursor: the one given, when nothing differs. */
  next: FeedCursor;
}

/**
 * `list` against `cursor`. An entry whose item is not listed, but whose run did not read, is
 * held open with its old digest: an unreadable item is never reported closed. Degraded
 * reports do not by themselves make a batch differ, or a row that stays unreadable would wake
 * the caller on every read.
 */
export function feedBatch(list: AttentionList, cursor: FeedCursor | undefined): FeedBatch {
  const read = list.items.map(item => ({ item, entry: feedEntry(item) }));
  const listed = new Set(read.map(({ entry }) => entry.ref));
  const before = cursor?.entries ?? [];
  const missing = before.filter(entry => !listed.has(entry.ref));
  const held = missing.filter(entry => isHeldOpen(entry, list));
  const known = new Map(before.map(entry => [entry.ref, entry.digest]));
  const changes: FeedChange[] = [
    ...missing
      .filter(entry => !isHeldOpen(entry, list))
      .map(entry => ({ change: 'closed' as const, entry })),
    ...read
      .filter(({ entry }) => known.get(entry.ref) !== entry.digest)
      .map(({ item, entry }) => ({
        change: known.has(entry.ref) ? ('changed' as const) : ('opened' as const),
        item,
        entry,
      })),
  ];
  const entries = [...read.map(({ entry }) => entry), ...held];
  const differs = cursor === undefined || changes.length > 0;
  return {
    differs,
    changes,
    open: entries.map(entry => entry.ref),
    next: differs ? cursorAfter(cursor?.seed ?? randomUUID(), entries) : cursor,
  };
}

/** Some of a batch's changes, and the cursor a caller that was handed only those holds. */
export interface FeedPage {
  changes: FeedChange[];
  next: FeedCursor;
  hasMore: boolean;
}

/** The first `limit` changes of `batch`, which was read against `cursor`. */
export function feedPage(cursor: FeedCursor, batch: FeedBatch, limit: number): FeedPage {
  if (batch.changes.length <= limit)
    return { changes: batch.changes, next: batch.next, hasMore: false };
  const changes = batch.changes.slice(0, limit);
  const entries = new Map(cursor.entries.map(entry => [entry.ref, entry]));
  for (const { change, entry } of changes) {
    if (change === 'closed') entries.delete(entry.ref);
    else entries.set(entry.ref, entry);
  }
  return { changes, next: cursorAfter(cursor.seed, [...entries.values()]), hasMore: true };
}

/** Whether attention moved since it was last cleared, over one subscription to the signal. */
export interface AttentionLatch {
  /** Aborted once attention moved; replaced by `clear`. */
  readonly moved: AbortSignal;
  /** Count a move the signal did not report. */
  mark(): void;
  /** Forget the moves so far. Clear before a read, so a change during it still counts. */
  clear(): void;
  /** End the subscription. */
  close(): Promise<void>;
}

/** A latch subscribed to `signal`; without one, only `mark` moves it. */
export async function openAttentionLatch(
  signal: AttentionSignal | undefined
): Promise<AttentionLatch> {
  let controller = new AbortController();
  const mark = (): void => {
    controller.abort();
  };
  const unsubscribe = await signal?.(mark);
  return {
    get moved() {
      return controller.signal;
    },
    mark,
    clear: () => {
      controller = new AbortController();
    },
    close: async () => {
      await unsubscribe?.();
    },
  };
}

/**
 * How long a wait lasts and what wakes it; `now` and `sleep` are a test's to replace. `sleep`
 * resolves early when `wake` aborts. A store with an attention signal wakes the wait on it
 * alone; one with none (`everyMs`) is read again on that interval.
 */
export interface FeedWaitTiming {
  deadlineAt: number;
  wake: { signal: AttentionSignal } | { everyMs: number };
  now?: () => number;
  sleep?: (ms: number, wake: AbortSignal) => Promise<void>;
}

/**
 * Read until the list differs from `cursor`, then return that read and its batch, as
 * `changed`; or as `timeout` once a read at the deadline still shows nothing new. After a read
 * that shows nothing new, the next one runs when the signal wakes the wait or at the deadline,
 * whichever comes first; a wake during a read runs the next read at once. A wait that may
 * block subscribes before its first read, so a change committed after that read wakes it.
 * The signal carries every kind: a write, a deadline that opens an item with no write, and
 * what the host's observer finds (`services/attention-observer.ts`).
 */
export async function waitForAttentionChange(
  read: () => Promise<AttentionList>,
  cursor: FeedCursor | undefined,
  timing: FeedWaitTiming
): Promise<{ kind: 'changed' | 'timeout'; list: AttentionList; batch: FeedBatch }> {
  const now = timing.now ?? Date.now;
  const sleep = timing.sleep ?? ((ms, wake) => untilWoken([wake], ms));
  const latch = await openAttentionLatch(
    timing.deadlineAt > now() && 'signal' in timing.wake ? timing.wake.signal : undefined
  );
  const everyMs = 'everyMs' in timing.wake ? timing.wake.everyMs : Number.POSITIVE_INFINITY;
  try {
    for (;;) {
      latch.clear();
      const list = await read();
      const batch = feedBatch(list, cursor);
      if (batch.differs) return { kind: 'changed', list, batch };
      const left = timing.deadlineAt - now();
      if (left <= 0) return { kind: 'timeout', list, batch };
      await sleep(Math.min(everyMs, left), latch.moved);
    }
  } finally {
    await latch.close();
  }
}

/** Resolves once any of `wakes` aborts, or after `ms` when given. */
export function untilWoken(wakes: readonly AbortSignal[], ms?: number): Promise<void> {
  return new Promise(resolve => {
    const done = (): void => {
      clearTimeout(timer);
      for (const wake of wakes) wake.removeEventListener('abort', done);
      resolve();
    };
    const timer = ms === undefined ? undefined : setTimeout(done, ms);
    if (wakes.some(wake => wake.aborted)) done();
    else for (const wake of wakes) wake.addEventListener('abort', done, { once: true });
  });
}
