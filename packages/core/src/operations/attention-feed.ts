/**
 * The attention feed's one read, for each of its callers: the `attentionFeed` operation, which
 * answers one batch, and an open stream of changes (`openAttentionStream`), which a surface
 * pushes to its client. Both read the same list in the same scope and compare it with the same
 * cursor (`./attention-feed-cursor`), so a cursor from one goes on in the other.
 */
import {
  readAttentionList,
  type AttentionList,
  type AttentionQueueSource,
} from '@archon/workflows/attention-queue';
import type { AttentionQueueScope } from '@archon/workflows/attention-query';
import type { AttentionSignal } from '@archon/workflows/store';
import { attentionLabelsSchema } from '@archon/workflows/schemas/wait-node';
import { z } from 'zod';
import {
  cursorInPlaceOf,
  decodeFeedCursor,
  encodeFeedCursor,
  feedBatch,
  feedChangeId,
  feedCursorKey,
  feedPage,
  openAttentionLatch,
  untilWoken,
  type FeedChange,
  type FeedCursor,
} from './attention-feed-cursor';
import { resolveTargetProject, type RunTargetDeps } from './run-target';

export interface AttentionFeedDeps {
  queue: AttentionQueueSource;
  runTargets: Pick<RunTargetDeps['runTargets'], 'codebases'>;
}

/** Which items a feed covers: one project or the whole install, and the labels they must have. */
export const feedSelectionSchema = z.strictObject({
  project: z
    .string()
    .min(1)
    .optional()
    .describe('One project, by id, name or key; without it, the whole install'),
  label: attentionLabelsSchema.optional().describe('Exact label matches; every one must hold'),
});
export type FeedSelection = z.infer<typeof feedSelectionSchema>;

type ProjectRefused = Extract<Awaited<ReturnType<typeof resolveTargetProject>>, { ok: false }>;

/** The read of the list a feed over `selection` compares, or why its project names none. */
export async function attentionFeedRead(
  deps: AttentionFeedDeps,
  { project, label = {} }: FeedSelection
): Promise<{ ok: true; read: () => Promise<AttentionList> } | ProjectRefused> {
  let scope: AttentionQueueScope = { kind: 'all' };
  if (project !== undefined) {
    const resolved = await resolveTargetProject(deps.runTargets.codebases, project);
    if (!resolved.ok) return resolved;
    scope = { kind: 'project', project: resolved.project };
  }
  return {
    ok: true,
    read: () => readAttentionList(deps.queue, { scope, labels: label, order: { by: 'age' } }),
  };
}

/** What a stream hands its caller at once. */
export interface AttentionStreamPage {
  /** Each with an id that is the same when a replay from the same cursor shows it again. */
  changes: (FeedChange & { id: string })[];
  /** The cursor a caller that took these changes goes on from. */
  cursor: string;
  /** More changes are waiting; the next call returns them at once. */
  hasMore: boolean;
  /** The cursor given was not one this install handed out, so every open item is `opened`. */
  truncated: boolean;
}

/** An open stream of attention changes. It holds one subscription to the signal until closed. */
export interface AttentionStream {
  /**
   * The next changes since `cursor`, at most `limit`. The first call reads at once and may
   * return none; every later one blocks until something in the selection differs, and reads
   * only when attention moved. Without a cursor there are no changes, only the cursor of
   * everything open now. Throws when `signal` aborts.
   */
  next(cursor: string | null, limit: number, signal: AbortSignal): Promise<AttentionStreamPage>;
  /** Have the next call read at once: what the last one returned was not delivered. */
  retry(): void;
  close(): Promise<void>;
}

/** Open a stream over `selection`, woken by `signal` and by nothing else. */
export async function openAttentionStream(
  deps: AttentionFeedDeps,
  signal: AttentionSignal,
  selection: FeedSelection
): Promise<{ ok: true; stream: AttentionStream } | ProjectRefused> {
  const feed = await attentionFeedRead(deps, selection);
  if (!feed.ok) return feed;
  const latch = await openAttentionLatch(signal);
  latch.mark();
  let opening = true;

  /** Read once, against `since`. */
  const readPage = async (since: FeedCursor | undefined, limit: number) => {
    latch.clear();
    const batch = feedBatch(await feed.read(), since);
    if (since === undefined) return { changes: [], next: batch.next, hasMore: false };
    const page = feedPage(since, batch, limit);
    return {
      ...page,
      changes: page.changes.map(change => ({ ...change, id: feedChangeId(since, change) })),
    };
  };

  return {
    ok: true,
    stream: {
      next: async (cursor, limit, until) => {
        const key = feedCursorKey();
        const known = cursor === null ? undefined : decodeFeedCursor(cursor, key);
        const truncated = cursor !== null && known === undefined;
        const since = truncated ? cursorInPlaceOf(cursor) : known;
        for (;;) {
          await untilWoken([latch.moved, until]);
          until.throwIfAborted();
          const { changes, next, hasMore } = await readPage(since, limit);
          if (changes.length === 0 && !opening) continue;
          opening = false;
          if (hasMore) latch.mark();
          return { changes, cursor: encodeFeedCursor(next, key), hasMore, truncated };
        }
      },
      retry: latch.mark,
      close: latch.close,
    },
  };
}
