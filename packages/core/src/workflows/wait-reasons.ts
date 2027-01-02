/**
 * Why an open wait cannot end at the moment, across all the sources that observe it: the one
 * place that decides what is stored on the wait (`StoredItemWait.cannotEndReason`). A source
 * says why it cannot read or settle a wait (`unserved`), and a forge read that succeeded shows
 * that it can. A wait has a reason only when no source can, so a source that serves another
 * project's waits, or cannot be reached, never makes a healthy wait look stuck.
 */
import { createLogger } from '@archon/paths';
import { tellOperator } from '@archon/paths/operator-warning';
import type { ObservedItemWait, SourceObservation } from '@archon/workflows/webhook-source-plugin';
import { bindingsWaking } from './binding-reads';
import type { LoadedSource } from './event-set';
import type { ItemWaitObserverStore, OpenWait } from './open-waits';

const log = createLogger('webhook-sources');

type WaitRef = SourceObservation['unserved'][number]['wait'];

/** What one source's read showed of the waits it was handed. */
export interface HeardOfWaits {
  waits: readonly ObservedItemWait[];
  unserved: SourceObservation['unserved'];
  failedWaits: readonly WaitRef[];
  /** Those of `waits` that a forge read that succeeded was about. */
  covered: ReadonlySet<ObservedItemWait>;
}

export interface WaitReasons {
  /** Take what a read of `source` showed. */
  heard(source: Pick<LoadedSource, 'sourceInstanceId' | 'descriptions'>, read: HeardOfWaits): void;
  /** Store the reason of each wait of `open` heard of since the last call, where it changed. */
  settle(open: readonly OpenWait[]): Promise<void>;
  /** Forget the sources that are not among `observing`. */
  forgetGone(observing: ReadonlySet<string>): void;
}

/** A wait across passes and sources: a run names an event once among its waits. */
const waitKey = ({ runId, event }: ObservedItemWait): string => JSON.stringify([runId, event]);

const refKey = ({ workflowName, event, about, itemKey }: WaitRef): string =>
  JSON.stringify([workflowName, event, about, itemKey]);

/**
 * Why the source that made `read` cannot serve `wait`, null when it can, or undefined when the
 * read does not say: a failed read says nothing of the wait, whatever another read covered, and
 * silence is no proof, as the source's bindings may all be another project's.
 */
function verdictOf(
  wait: ObservedItemWait,
  { waits, unserved, failedWaits, covered }: HeardOfWaits
): string | null | undefined {
  const key = refKey(wait);
  const same = (ref: WaitRef): boolean => refKey(ref) === key;
  if (failedWaits.some(same)) return undefined;
  const why = new Set(unserved.filter(entry => same(entry.wait)).map(entry => entry.reason));
  if (why.size === 0) return covered.has(wait) ? null : undefined;
  // A source's answer names no run. Two projects can wait for the same event on items of one
  // key, and then the reason cannot be told to belong to either.
  const shared = waits.some(other => other.runId !== wait.runId && same(other));
  return shared ? undefined : [...why].join('; ');
}

export function createWaitReasons(
  store: Pick<ItemWaitObserverStore, 'recordItemWaitReason'>
): WaitReasons {
  // Each wait's latest verdict by source: why that source cannot serve it, or null when it can.
  // Kept across passes, as sources are read at different times.
  const verdicts = new Map<string, Map<string, string | null>>();
  const fresh = new Set<string>();

  return {
    heard({ sourceInstanceId, descriptions }, read) {
      for (const wait of read.waits) {
        const key = waitKey(wait);
        if (bindingsWaking({ descriptions }, wait).length === 0) {
          verdicts.get(key)?.delete(sourceInstanceId);
          continue;
        }
        const verdict = verdictOf(wait, read);
        if (verdict === undefined) continue;
        const bySource = verdicts.get(key) ?? new Map<string, string | null>();
        verdicts.set(key, bySource.set(sourceInstanceId, verdict));
        fresh.add(key);
      }
    },

    async settle(open) {
      const keys = new Set(open.map(({ wait }) => waitKey(wait)));
      for (const key of verdicts.keys()) if (!keys.has(key)) verdicts.delete(key);
      for (const { id, wait, cannotEndReason } of open) {
        const key = waitKey(wait);
        // By source id, so that two processes reading the same write the same text.
        const said = [...(verdicts.get(key) ?? [])].sort(([a], [b]) => (a < b ? -1 : 1));
        if (!fresh.has(key) || said.length === 0) continue;
        const why = said.flatMap(([, reason]) => (reason === null ? [] : [reason]));
        const reason = why.length < said.length ? null : [...new Set(why)].join('; ');
        if (reason === cannotEndReason) continue;
        try {
          await store.recordItemWaitReason(id, reason);
        } catch (error) {
          // The pass's receipts must still reach the caller, which starts their work. The next
          // read of the wait compares and writes again.
          log.error({ err: error as Error, waitId: id }, 'source_observe_wait_reason_failed');
          tellOperator(
            `Why the wait for '${wait.event}' on ${wait.itemKey} cannot end could not be recorded, and the next wake tries again: ${(error as Error).message}`
          );
        }
      }
      fresh.clear();
    },

    forgetGone(observing) {
      for (const bySource of verdicts.values())
        for (const id of bySource.keys()) if (!observing.has(id)) bySource.delete(id);
    },
  };
}
