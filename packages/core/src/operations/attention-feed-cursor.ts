/**
 * The attention feed's cursor and what changed since one. A cursor is a short digest of each
 * item a caller was handed, so nothing is stored: the next read is compared with it, every
 * kind of item included, also the kinds that open with no event (`stalled`, `usage_limit`,
 * `owner_lost`, `no_waker`). It never grows too old; at worst an item is delivered again.
 *
 * A cursor is bound to the install by an HMAC under a subkey of the install key
 * (`getEncryptionKey`), which every process of an install shares, so a cursor from another
 * install, or one that was altered, is refused rather than compared.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  attentionQueueItemSchema,
  heldRunOf,
  leftByRun,
  type AttentionList,
  type AttentionQueueItem,
} from '@archon/workflows/attention-queue';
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

const VERSION = 'af1';
const TAG_BYTES = 16;
const DIGEST_BYTES = 8;

/** The body as encoded: `[ref, digest]` or `[ref, digest, runId]` per item. */
const bodySchema = z.array(
  z.union([
    z.tuple([z.string().min(1), z.string().min(1)]),
    z.tuple([z.string().min(1), z.string().min(1), z.string().min(1)]),
  ])
);

/**
 * `item` as a cursor remembers it. The digest is over the item as it is delivered (the
 * schema's output, in its key order), so any change a caller can see changes it, without
 * relying on a revision counter.
 */
export function feedEntry(item: AttentionQueueItem): FeedEntry {
  const digest = createHash('sha256')
    .update(JSON.stringify(attentionQueueItemSchema.parse(item)))
    .digest()
    .subarray(0, DIGEST_BYTES)
    .toString('base64url');
  const runId = heldRunOf(item)?.id ?? leftByRun(item)?.runId;
  return { ref: item.ref, digest, ...(runId === undefined ? {} : { runId }) };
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

/** `entries` as a cursor signed with `key`: `af1.<body>.<tag>`, all base64url. */
export function encodeFeedCursor(entries: readonly FeedEntry[], key: Buffer): string {
  const body = Buffer.from(
    JSON.stringify(
      entries.map(({ ref, digest, runId }) =>
        runId === undefined ? [ref, digest] : [ref, digest, runId]
      )
    )
  ).toString('base64url');
  const signed = `${VERSION}.${body}`;
  return `${signed}.${tagOf(signed, key).toString('base64url')}`;
}

/**
 * The entries `text` holds, or undefined when it is not a cursor this install signed: another
 * version, another install's key, an altered body, or text that does not parse.
 */
export function decodeFeedCursor(text: string, key: Buffer): FeedEntry[] | undefined {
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
  return parsed.data.map(([ref, digest, runId]) => ({
    ref,
    digest,
    ...(runId === undefined ? {} : { runId }),
  }));
}

/** What a read shows against a cursor. */
export interface FeedBatch {
  /** No cursor was given, an item is new or changed, or an item of the cursor closed. */
  differs: boolean;
  /** The items new or changed since the cursor; every item without one. */
  changed: AttentionQueueItem[];
  /** Every ref still open: a cursor ref missing here closed. */
  open: string[];
  /** The entries of the next cursor. */
  next: FeedEntry[];
}

/**
 * `list` against `cursor`. An entry whose item is not listed, but whose run did not read, is
 * held open with its old digest: an unreadable item is never reported closed. Degraded
 * reports do not by themselves make a batch differ, or a row that stays unreadable would wake
 * the caller on every read.
 */
export function feedBatch(
  list: AttentionList,
  cursor: readonly FeedEntry[] | undefined
): FeedBatch {
  const key = (entry: FeedEntry) => `${entry.ref}\n${entry.digest}`;
  const read = list.items.map(item => ({ item, entry: feedEntry(item) }));
  const listed = new Set(read.map(({ entry }) => entry.ref));
  const held = (cursor ?? []).filter(
    entry =>
      !listed.has(entry.ref) && entry.runId !== undefined && list.unreadableRunIds.has(entry.runId)
  );
  const known = new Set((cursor ?? []).map(key));
  const changed = read.filter(({ entry }) => !known.has(key(entry))).map(({ item }) => item);
  const next = [...read.map(({ entry }) => entry), ...held];
  const open = next.map(entry => entry.ref);
  const stillOpen = new Set(open);
  const closed = (cursor ?? []).some(entry => !stillOpen.has(entry.ref));
  return { differs: cursor === undefined || changed.length > 0 || closed, changed, open, next };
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
  cursor: readonly FeedEntry[] | undefined,
  timing: FeedWaitTiming
): Promise<{ kind: 'changed' | 'timeout'; list: AttentionList; batch: FeedBatch }> {
  const now = timing.now ?? Date.now;
  const sleep = timing.sleep ?? sleepUnlessWoken;
  let wake = new AbortController();
  const unsubscribe =
    timing.deadlineAt > now() && 'signal' in timing.wake
      ? await timing.wake.signal(() => wake.abort())
      : undefined;
  const everyMs = 'everyMs' in timing.wake ? timing.wake.everyMs : Number.POSITIVE_INFINITY;
  try {
    for (;;) {
      wake = new AbortController();
      const list = await read();
      const batch = feedBatch(list, cursor);
      if (batch.differs) return { kind: 'changed', list, batch };
      const left = timing.deadlineAt - now();
      if (left <= 0) return { kind: 'timeout', list, batch };
      await sleep(Math.min(everyMs, left), wake.signal);
    }
  } finally {
    await unsubscribe?.();
  }
}

function sleepUnlessWoken(ms: number, wake: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = (): void => {
      clearTimeout(timer);
      wake.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (wake.aborted) done();
    else wake.addEventListener('abort', done, { once: true });
  });
}
