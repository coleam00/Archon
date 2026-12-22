/**
 * The reads one observer makes between its polls, because a delivery rang for them or a wait
 * just opened: which sources owe one now, and exactly what it covers. The observer makes them
 * through the same `observe` as a poll, only handed less.
 */
import { createDoorbell, type SourceBell } from './doorbell';
import { readsNamedBy, type SourceReads } from './named-reads';
import type { ObservedRepos } from './observed-repos';
import { distinctWaits, type OpenWait } from './open-waits';
import type { ObservingSource } from './source-plugins';

/** `sources` answers those that ring bells now; with none, nothing here reads the store. */
export function createEventReads(input: {
  sources: () => readonly ObservingSource[];
  recentBells: () => Promise<readonly SourceBell[]>;
  openWaitIds: () => Promise<readonly string[]>;
}) {
  const { recentBells, openWaitIds } = input;
  const doorbell = createDoorbell();
  // The open waits of a source's last read. A source has an entry from its first poll in this
  // process, which must come first: it records what each label and opened-issue read saw then.
  const covered = new Map<string, ReadonlySet<string>>();
  // One look at the bells at a time, so an older answer is never heard after a newer one.
  let listening: Promise<void> | undefined;

  return {
    /**
     * Drop the sources that no longer ring. One added again is polled before it is read for a
     * bell, as a new one is.
     */
    forgetGone(): void {
      const ids = new Set(input.sources().map(source => source.sourceInstanceId));
      for (const id of [...covered.keys()]) if (!ids.has(id)) covered.delete(id);
    },
    /** The sources that owe a read now. */
    async due(now: Date): Promise<ObservingSource[]> {
      const sources = input.sources();
      if (sources.length === 0) return [];
      listening ??= recentBells()
        .then(bells => {
          doorbell.hear(bells, now);
        })
        .finally(() => {
          listening = undefined;
        });
      await listening;
      const polled = sources.filter(source => covered.has(source.sourceInstanceId));
      if (polled.length === 0) return [];
      const open = await openWaitIds();
      return polled.filter(
        ({ sourceInstanceId }) =>
          doorbell.due(sourceInstanceId, now) ||
          open.some(id => covered.get(sourceInstanceId)?.has(id) !== true)
      );
    },
    /**
     * Take what `source` owes, and owe once more each rung read that names something. A poll
     * takes every rung read, since it covers them all; otherwise only those that are due. The
     * answer is what they name, and the waits that opened since the source was last read.
     */
    async take(
      source: ObservingSource,
      open: readonly OpenWait[],
      repos: ObservedRepos,
      now: Date,
      poll: boolean
    ): Promise<SourceReads> {
      const { sourceInstanceId, bells, labels, openedIssues } = source;
      if (bells === undefined) return { waits: [], labels: [], openedIssues: [] };
      const before = covered.get(sourceInstanceId);
      covered.set(sourceInstanceId, new Set(open.map(({ id }) => id)));
      const from = { waits: open.map(({ wait }) => wait), labels, openedIssues };
      const rung = doorbell.take(sourceInstanceId, now, poll);
      const named = await Promise.all(
        rung.map(({ change }) => readsNamedBy(change, from, repos, bells.remoteAliases))
      );
      doorbell.followUp(
        sourceInstanceId,
        rung.filter((_, index) =>
          Object.values(named[index] ?? {}).some(reads => reads.length > 0)
        ),
        now
      );
      const waits = new Set(named.flatMap(reads => reads.waits));
      return {
        waits: distinctWaits(
          open.filter(({ id, wait }) => waits.has(wait) || before?.has(id) === false)
        ),
        labels: [...new Set(named.flatMap(reads => reads.labels))],
        openedIssues: [...new Set(named.flatMap(reads => reads.openedIssues))],
      };
    },
  };
}
