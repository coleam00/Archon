/**
 * How the cleanups remove event rows: a store method that deletes one bounded batch, repeated to
 * its end. Each batch is one short transaction, so a cleanup of millions of rows lets others
 * write between batches.
 */
import type { RunEventRetention, RunEventRetentionBatch } from '@archon/workflows/store';
import { pauseBetweenWrites } from '../../db/write-pause';
import type { EventRemoval } from './reports';

/** Rows a batch examines. */
const EVENT_BATCH = 2000;

/** What a cleanup would remove, from the store's own count. */
export function countedEvents(counted: RunEventRetention): EventRemoval {
  return counted.kind === 'append_only'
    ? { kept: 'append_only_store' }
    : { removed: counted.events };
}

/** Run every batch; a batch that fails ends it, and `events` is what went before. */
export async function removeEventsInBatches(
  deleteBatch: (batch: { after: string | null; limit: number }) => Promise<RunEventRetentionBatch>
): Promise<{ events: EventRemoval; failure?: Error }> {
  let removed = 0;
  let after: string | null = null;
  try {
    do {
      const batch: RunEventRetentionBatch = await deleteBatch({ after, limit: EVENT_BATCH });
      if (batch.kind === 'append_only') return { events: { kept: 'append_only_store' } };
      removed += batch.events;
      after = batch.next;
      if (after !== null) await pauseBetweenWrites();
    } while (after !== null);
  } catch (error) {
    return {
      events: { removed },
      failure: error instanceof Error ? error : new Error(String(error)),
    };
  }
  return { events: { removed } };
}
