/** The summary a run declared as it completed (`returns.summary`), on its row. */
import { ITEM_STOPPED_SUMMARY_MAX, readItemStopped } from './run-metadata';

/**
 * Kept when the run recorded no stop, whose `summary` holds it: a run that left asks or waits, ended
 * its item or only observes it. A run it starts is shown with it (`../stop-facts.ts`). Older
 * binaries ignore the key.
 */
const RETURNED_SUMMARY_METADATA_KEY = 'returned_summary';

export const returnedSummaryMetadata = (summary: string): Record<string, string> => ({
  [RETURNED_SUMMARY_METADATA_KEY]: summary.slice(0, ITEM_STOPPED_SUMMARY_MAX),
});

/** The summary a run declared as it completed, or null when it recorded none. */
export function readRunSummary(metadata: Record<string, unknown>): string | null {
  const returned = metadata[RETURNED_SUMMARY_METADATA_KEY];
  return typeof returned === 'string' ? returned : (readItemStopped(metadata)?.summary ?? null);
}
