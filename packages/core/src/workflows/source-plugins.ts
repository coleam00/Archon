/**
 * The owned event sources (`event-set.ts`) and the two ways their events reach the engine. A
 * source that declares `observe` is read, over the open item waits and the labels and issues
 * its bindings start on (`createItemWaitObserver`). A webhook
 * delivery (`source-deliveries.ts`) rings a bell for the reads it says are due, which the observer
 * then makes at once, and starts by itself only the bindings no read serves. Both admit through
 * `admitSourceAcceptance`, so each event is recorded, deduplicated and matched against the waits alike.
 * Loaded by the server and by `archon workflow wake`, which is why it lives here and not in
 * the server.
 */
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import { createLogger } from '@archon/paths';
import { redactCredentialText } from '@archon/paths/credential-redaction';
import { maskRemoteCredentials } from '@archon/paths/git-remote';
import { bindingsWaking, type ObserveFailure, readBindings } from './binding-reads';
import { causeChain } from './config-problems';
import type { EventSet, LoadedSource } from './event-set';
import { admitSourceAcceptance, type SourceAdmissionStore } from './source-admission';
import { guardedOpenedLists, openedIssueReads, openedSeenMarker } from './opened-issue-reads';
import { type SourceDeliveries, sourceDeliveries } from './source-deliveries';
import { labelSeenMarker, seenMarkerAcceptance, deliveryReceiptId } from './seen-markers';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { sameWaitAbout, waitAboutText } from '@archon/workflows/schemas/item-wait';
import {
  ObservationMetNoWaitError,
  type ObservedItemWait,
  type PinnedReadOf,
  type SourceForgeReader,
  type SourceObservation,
  sourceObservationSchema,
  type UnservedBinding,
} from '@archon/workflows/webhook-source-plugin';
import type { SourceBell, SourceBellStore } from './doorbell';
import { createEventReads } from './event-reads';
import type { EventWatcherRecorder } from './event-watchers';
import { aboutIs, onBranch, onPullRequest, type SourceReads } from './named-reads';
import { freshOverdue, isTemporaryForgeFailure, nextBackoff } from './observe-read';
import type { ObservedRepos } from './observed-repos';
import {
  distinctWaits,
  type ItemWaitObserverStore,
  type OpenWait,
  readOpenWaits,
} from './open-waits';
import { createWaitReasons } from './wait-reasons';

export type { BundledSourcePlugins } from './load-source-plugin';
export type { ItemWaitObserverStore, UnservedBinding };

/** A loaded source that observes, and how often. */
export type ObservingSource = LoadedSource & { everySeconds: number };

const observes = (source: LoadedSource): source is ObservingSource =>
  source.everySeconds !== undefined;

/**
 * What one source's observation admitted: each receipt, the waits it could not read, and
 * why an acceptance could not be admitted. One failed acceptance does not hide the others,
 * so their starts are still handed on.
 */
export interface SourceObservationAdmitted {
  admitted: { receiptId: string; replay: boolean }[];
  conflicts: number;
  /** Each reason with its credentials masked: it is logged, reported and stored on the wait. */
  unserved: SourceObservation['unserved'];
  /** The events a binding could not start on, masked alike; they say nothing of the wait. */
  rejected: SourceObservation['rejected'];
  /** The waits whose read failed, also named in `failures`. */
  failedWaits: SourceObservation['failed'][number]['wait'][];
  /** Waits whose settled state was already delivered to the item and nothing else met. */
  closedReplays?: {
    key: string;
    receiptId: string;
    wait: SourceObservation['unserved'][number]['wait'];
  }[];
  /** Keys of waits met by an acceptance in this observation. */
  metKeys?: string[];
  failures: ObserveFailure[];
}

export interface WebhookSourcePluginHost extends SourceDeliveries {
  /** The set this host runs, refreshed before each observation pass. */
  readonly events: EventSet;
  hasSource(sourceInstanceId: string): boolean;
  /** The sources that observe now; a pass keeps the ones it began with. */
  readonly observing: readonly ObservingSource[];
  /** The bells rung lately for the observing sources whose deliveries ring them. */
  recentBells(): Promise<readonly SourceBell[]>;
  observe(
    source: ObservingSource,
    reads: SourceReads,
    forge: SourceForgeReader,
    pinnedRead: PinnedReadOf
  ): Promise<SourceObservationAdmitted>;
}

export interface WebhookSourceHostDependencies extends SourceAdmissionStore {
  /** A recorded receipt by id: a label read's seen marker, or a redelivered delivery's. */
  getReceipt: (id: string) => Promise<StartReceiptInspection | null>;
  /** Where a delivery rings and an observer listens, possibly in different processes. */
  bells: SourceBellStore;
}

const log = createLogger('webhook-sources');

/** Takes deliveries for the sources of `events`, and reads for those that observe. */
export function createWebhookSourceHost(
  events: EventSet,
  dependencies: WebhookSourceHostDependencies
): WebhookSourcePluginHost {
  const opened = openedIssueReads();

  const observing = (): ObservingSource[] => events.current.sources.filter(observes);

  return {
    events,
    hasSource: sourceInstanceId =>
      events.current.sources.some(source => source.sourceInstanceId === sourceInstanceId),
    ...sourceDeliveries(
      events,
      (sourceInstanceId, acceptance, keep) =>
        admitSourceAcceptance(dependencies, sourceInstanceId, acceptance, 'record', keep),
      dependencies
    ),
    get observing() {
      return observing();
    },
    recentBells: () =>
      dependencies.bells.recent(
        observing()
          .filter(source => source.bells)
          .map(source => source.sourceInstanceId)
      ),
    async observe(source, reads, forge, pinnedRead): Promise<SourceObservationAdmitted> {
      const { sourceInstanceId, plugin } = source;
      if (!plugin.observe)
        throw new Error(`Webhook source '${sourceInstanceId}' does not observe waits`);
      // A read with no marker yet is seen for the first time: what it lists is recorded,
      // and starts nothing. Once seen, a label added before the marker's time starts
      // nothing either, such as one on an issue that was closed during the first sight.
      const passStartedAt = new Date().toISOString();
      const labels = [];
      for (const read of reads.labels) {
        const marker = await dependencies.getReceipt(
          deliveryReceiptId(sourceInstanceId, labelSeenMarker(read))
        );
        labels.push({ ...read, seenSince: marker === null ? null : marker.occurredAt });
      }
      // An opened-issue read's first sight is the engine's: it records the marker and hands
      // the read on from the next pass, so an issue opened before that starts nothing.
      const openedPass = await opened.pass({
        sourceInstanceId,
        reads: reads.openedIssues,
        passStartedAt,
        forge,
        marker: read =>
          dependencies.getReceipt(deliveryReceiptId(sourceInstanceId, openedSeenMarker(read))),
      });
      let observation: SourceObservation;
      try {
        observation = sourceObservationSchema.parse(
          await plugin.observe({
            waits: reads.waits,
            labels,
            openedIssues: openedPass.handed,
            forge: openedPass.forge,
            pinnedRead,
          })
        );
      } catch (error) {
        log.error(
          { err: error as Error, sourceInstanceId, stage: 'observe' },
          'webhook_source_failed'
        );
        throw new Error(`Webhook source '${sourceInstanceId}' failed to observe waits`, {
          cause: error,
        });
      }
      const result: SourceObservationAdmitted = {
        admitted: [],
        conflicts: 0,
        unserved: observation.unserved.map(masked),
        rejected: observation.rejected.map(masked),
        failedWaits: observation.failed.map(({ wait }) => wait),
        failures: [
          ...observation.failed.map(({ wait, reason }) => ({
            bindingIds: bindingsWaking(source, wait),
            error: `wait '${wait.event}' about '${waitAboutText(wait.about)}' on item '${wait.itemKey}': ${reason}`,
          })),
          ...observation.labelFailures.map(({ bindingId, label, number, reason }) => ({
            bindingIds: [bindingId],
            error: `binding '${bindingId}' label '${label}'${number === undefined ? '' : ` on issue ${String(number)}`}: ${reason}`,
          })),
          ...observation.openedIssueFailures.map(({ bindingId, reason }) => ({
            bindingIds: [bindingId],
            error: `binding '${bindingId}' opened issues: ${reason}`,
          })),
        ],
      };
      const met = new Set<string>();
      const closeOnReplay = new Set(observation.closeOnReplay);
      const replayedCloseOnReplay: NonNullable<SourceObservationAdmitted['closedReplays']> = [];
      const record = async (acceptance: SourceReceiptAcceptance): Promise<void> => {
        const wait = observedWaitOf(acceptance);
        try {
          const admitted = await admitSourceAcceptance(
            dependencies,
            sourceInstanceId,
            acceptance,
            'throw'
          );
          if (admitted.outcome === 'conflict') result.conflicts += 1;
          else result.admitted.push({ receiptId: admitted.receiptId, replay: admitted.replay });
          if (wait !== undefined && admitted.outcome === 'accepted') {
            if (!admitted.replay) {
              met.add(wait);
            } else if (
              acceptance.receipt.deliveryId !== null &&
              closeOnReplay.has(acceptance.receipt.deliveryId)
            ) {
              const wake = acceptance.bindings[0]?.wake;
              if (wake?.observedItemKey !== undefined) {
                replayedCloseOnReplay.push({
                  key: wait,
                  receiptId: admitted.receiptId,
                  wait: {
                    workflowName: wake.workflowName,
                    event: wake.wait,
                    about: wake.about,
                    itemKey: wake.observedItemKey,
                  },
                });
              }
            }
          }
        } catch (error) {
          // One read wakes a wait once. The stage it starts sees everything the read showed, so
          // the read's other events about that wait are recorded as spent. Left unrecorded, each
          // would wake the same stage when it waits again, which a source that rings reads at
          // once. A source that only polls still delivers them one poll at a time.
          if (
            error instanceof ObservationMetNoWaitError &&
            plugin.bells !== undefined &&
            wait !== undefined &&
            met.has(wait)
          ) {
            const reason = 'another event of the same read met its wait';
            await record({
              receipt: acceptance.receipt,
              outcome: 'unmatched',
              reason,
              bindings: [],
            });
            return;
          }
          // An observation that met no wait is read again next pass, and recorded once it
          // meets one (`ObservationMetNoWaitError`).
          if (error instanceof ObservationMetNoWaitError)
            log.debug(
              {
                sourceInstanceId,
                deliveryId: acceptance.receipt.deliveryId,
                reason: error.message,
              },
              'webhook_source_observation_unmet'
            );
          else
            result.failures.push({
              bindingIds: acceptance.bindings.map(({ bindingId }) => bindingId),
              error: causeChain(error),
            });
        }
      };
      for (const acceptance of observation.acceptances) await record(acceptance);
      const closedReplays = replayedCloseOnReplay.filter(({ key }) => !met.has(key));
      if (closedReplays.length > 0) result.closedReplays = closedReplays;
      if (met.size > 0) result.metKeys = [...met];
      for (const { acceptance } of observation.labelAcceptances) await record(acceptance);
      // A read is seen after its first pass even when some of that pass's reads failed: the
      // marker's time is the cutoff, and a label added after it starts on a later pass. An
      // issue whose read failed is compared with the same cutoff when it reads, so a label
      // it already carried still starts nothing.
      const markers = [
        ...labels
          .filter(read => read.seenSince === null)
          .map(read => ({
            deliveryId: labelSeenMarker(read),
            reason: 'label binding first observed',
          })),
        ...openedPass.unseen.map(read => ({
          deliveryId: openedSeenMarker(read),
          reason: 'opened-issue binding first observed',
        })),
      ];
      for (const marker of markers)
        await record(seenMarkerAcceptance(sourceInstanceId, marker, passStartedAt));
      // A clean pass read every issue opened since each read's `since`.
      openedPass.settle(result.failures.length === 0);
      return result;
    },
  };
}

const masked = <T extends { reason: string }>(entry: T): T => ({
  ...entry,
  reason: redactCredentialText(entry.reason),
});

/** The wait an observed acceptance is for, as one key, or undefined for one that is for none. */
function observedWaitOf({ bindings }: SourceReceiptAcceptance): string | undefined {
  const wake = bindings[0]?.wake;
  return wake?.observedItemKey === undefined
    ? undefined
    : JSON.stringify([wake.workflowName, wake.wait, wake.about, wake.observedItemKey]);
}

/** One source's part of an observation pass. */
export interface ObservedSourceReport {
  source: string;
  /**
   * `interval` for the poll, which covers every open wait and declared read; `event` for a read
   * of only what a delivery or a newly opened wait named.
   */
  cause: 'interval' | 'event';
  /** The open waits passed to the source. */
  waits: number;
  /** The label reads passed to the source: one repository and label each. */
  labels: number;
  /** The opened-issue reads passed to the source: one binding and repository each. */
  openedIssues: number;
  /**
   * The forge reads the source made: a commit's checks, a branch head's checks, a pull
   * request's reviews or checks, a label's open items, when a label was added to one issue, or a
   * repository's opened issues, each. An add answered from what this process remembers of an
   * unchanged issue is not a read.
   */
  reads: number;
  /** Receipts first recorded by this pass; a replay of an earlier pass is not one. */
  receipts: string[];
  /**
   * Receipts this pass observed again that an earlier pass, or an earlier process, recorded,
   * such as a label still on its item. They start nothing new, but a start one recorded may
   * still be waiting for capacity on its host.
   */
  replayed: string[];
  conflicts: number;
  /** What was not observed: the waits no binding can meet, and the events a binding rejected. */
  unserved: SourceObservation['unserved'];
  /** The bindings the source declared it cannot observe, of any kind; none on an `event` read. */
  unservedBindings: readonly UnservedBinding[];
  /** The bindings this pass read for, each with what failed for it, if anything did. */
  bindings: { bindingId: string; error?: string }[];
  error?: string;
}

export interface ItemWaitObserver {
  /** The sources that observe now. */
  readonly observing: readonly ObservingSource[];
  /**
   * Take the owned files' changes, then observe the open waits and the label and opened-issue
   * reads through each source whose interval has passed since it last observed, and, through
   * each other source whose deliveries ring, only what a bell or a newly opened wait says to
   * read now. Calls no source, so reads nothing from the forge for it, when no wait is open and
   * its bindings name no read; such a source is reported only when it has bindings it cannot
   * observe. A source whose file or bindings
   * changed since its last poll is polled at once, unless it is backing off. A pass started
   * while another runs still takes the changes, and returns nothing.
   */
  pass(now: Date): Promise<ObservedSourceReport[]>;
  /**
   * Whether a pass now would read something a bell or a newly opened wait names, before any
   * source's interval passes. Cheap enough to ask every second, and it reads nothing at all
   * when no source's deliveries ring. False while a pass runs: ask again after it.
   */
  rung(now: Date): Promise<boolean>;
}

/**
 * The observer over the sources of `sources` that observe. One lives as long as its process:
 * what it remembers of a source holds across a change of the set, so a reload repeats no read
 * or report and loses no owed one, and goes only with the source.
 */
export function createItemWaitObserver(input: {
  sources: WebhookSourcePluginHost;
  store: ItemWaitObserverStore;
  forge: SourceForgeReader;
  /** Where this process records the set it runs and what it reads. */
  record: Pick<EventWatcherRecorder, 'runs' | 'pass'>;
}): ItemWaitObserver {
  const { sources, store, forge, record } = input;
  // When each source was last polled, and the version of it that was.
  const lastObserved = new Map<string, { at: number; version: string }>();
  // The forge's last answer naming when a label was added to an issue, with the issue's
  // `updatedAt` from the list it was read for. A later label add bumps `updatedAt`, so an
  // unchanged value means the answer is unchanged: replaying it rebuilds the same delivery,
  // which admission records as a replay. Only this process remembers, so its first pass
  // still reads every listed item. Entries leave when their item leaves the list or changes.
  // Keyed by source, repository and label, then by the item's kind and number.
  const labelAddedMemo = new Map<
    string,
    Map<string, { updatedAt: string; answer: Awaited<ReturnType<SourceForgeReader['labelAdded']>> }>
  >();
  // Each unserved wait is logged once per process, not on every pass.
  const warned = new Set<string>();
  const seenOverdue = new Set<string>();
  const waitReasons = createWaitReasons(store);
  const backoff = new Map<string, { failures: number; retryAt: number }>();
  let running = false;
  const events = createEventReads({
    sources: () => sources.observing.filter(source => source.bells !== undefined),
    recentBells: sources.recentBells,
    openWaitIds: async () => (await store.listOpenItemWaits()).map(wait => wait.id),
  });

  const backingOff = (source: ObservingSource, now: Date): boolean =>
    now.getTime() < (backoff.get(source.sourceInstanceId)?.retryAt ?? 0);

  const ready = (source: ObservingSource, now: Date): boolean => {
    if (backingOff(source, now)) return false;
    const last = lastObserved.get(source.sourceInstanceId);
    return (
      last === undefined ||
      last.version !== source.version ||
      now.getTime() - last.at >= source.everySeconds * 1000
    );
  };

  /** Forget the sources that no longer observe: one added again is a new one. */
  const forgetGone = (): void => {
    const ids = new Set(sources.observing.map(source => source.sourceInstanceId));
    for (const remembered of [lastObserved, backoff])
      for (const id of [...remembered.keys()]) if (!ids.has(id)) remembered.delete(id);
    waitReasons.forgetGone(ids);
    events.forgetGone();
  };

  const settleBackoff = (source: ObservingSource, now: Date, temporary: boolean): void => {
    if (!temporary) {
      backoff.delete(source.sourceInstanceId);
      return;
    }
    const next = nextBackoff(
      backoff.get(source.sourceInstanceId)?.failures ?? 0,
      source.everySeconds,
      now.getTime()
    );
    backoff.set(source.sourceInstanceId, next);
    log.warn(
      { sourceInstanceId: source.sourceInstanceId, retryAt: new Date(next.retryAt).toISOString() },
      'source_observe_backoff'
    );
  };

  const warnUnserved = (sourceInstanceId: string, bindings: readonly UnservedBinding[]): void => {
    for (const { bindingId, reason } of bindings) {
      const key = JSON.stringify([sourceInstanceId, bindingId, reason]);
      if (warned.has(key)) continue;
      warned.add(key);
      log.warn({ sourceInstanceId, bindingId, reason }, 'source_observe_unserved');
    }
  };

  const observeSource = async (
    source: ObservingSource,
    reads: SourceReads,
    repos: ObservedRepos,
    cause: ObservedSourceReport['cause']
  ): Promise<{
    report: ObservedSourceReport;
    temporary: boolean;
    closedReplays: NonNullable<SourceObservationAdmitted['closedReplays']>;
    metKeys: string[];
  }> => {
    const { waits, labels, openedIssues } = reads;
    // The forge is asked only about what an open wait names: the item's invariant, held
    // here at the boundary rather than trusted to each plugin. A pull request is named by a
    // wait on it (`onPullRequest`), a commit by a wait about that value, and a branch only by a
    // wait on it (`onBranch`). The wait names it where `observedRepos` lets it be read.
    const requireNamed = (
      remote: string,
      names: (wait: ObservedItemWait) => boolean,
      subject: string
    ): ObservedItemWait[] => {
      const named = waits.filter(wait => names(wait) && repos.admits(wait, remote));
      if (named.length === 0)
        throw new Error(`No open wait ${subject} of '${maskRemoteCredentials(remote)}'`);
      return named;
    };
    // The waits a forge read that succeeded was about: what shows that a wait can be read.
    const covered = new Set<ObservedItemWait>();
    // A label list must be one a declared read names, and a label-added read must be of an
    // issue or pull request such a list returned in this pass, as the kind it was listed as.
    const labelReads = new Set(
      labels.map(entry => JSON.stringify([entry.repo.host, entry.repo.path, entry.label]))
    );
    // The items each label list returned in this pass, by kind and number, with their
    // `updatedAt`. Some forges number issues and pull requests apart, so both name an item.
    const listed = new Map<string, Map<string, string | undefined>>();
    const itemOf = (kind: string, number: number): string => `${kind} ${String(number)}`;
    const read = new Set<string>();
    const listKey = (host: string, path: string, label: string): string =>
      JSON.stringify([source.sourceInstanceId, host, path, label]);
    let stopped = false;
    let temporary = false;
    const call = async <T>(
      about: readonly unknown[],
      run: () => Promise<T>,
      named: readonly ObservedItemWait[] = []
    ): Promise<T> => {
      if (stopped) throw new Error('forge reads paused after a temporary failure');
      read.add(JSON.stringify(about));
      try {
        const answer = await run();
        for (const wait of named) covered.add(wait);
        return answer;
      } catch (error) {
        if (isTemporaryForgeFailure(error)) {
          stopped = true;
          temporary = true;
        }
        throw error;
      }
    };
    const guarded: SourceForgeReader = {
      commitChecks: async request => {
        const { remote, revision } = request;
        const named = requireNamed(remote, aboutIs(revision), `names commit '${revision}'`);
        return call(['commit', remote, revision], () => forge.commitChecks(request), named);
      },
      branchChecks: async request => {
        const { remote, branch, sinceCommit } = request;
        const since = sinceCommit === undefined ? '' : ` since '${sinceCommit}'`;
        const on = `is about branch '${branch}'${since}`;
        const named = requireNamed(remote, onBranch(branch, sinceCommit), on);
        const key = ['branch', remote, branch, sinceCommit];
        return call(key, () => forge.branchChecks(request), named);
      },
      prReviews: async request => {
        const { remote, number } = request;
        const on = `is on pull request ${String(number)}`;
        const named = requireNamed(remote, onPullRequest(number), on);
        return call(['pr', remote, String(number)], () => forge.prReviews(request), named);
      },
      prChecks: async request => {
        const { remote, number, revision } = request;
        const on = `is on pull request ${String(number)}`;
        const onPr = requireNamed(remote, onPullRequest(number), on);
        requireNamed(remote, aboutIs(revision), `names commit '${revision}'`);
        const key = ['pr-checks', remote, String(number), revision];
        return call(key, () => forge.prChecks(request), onPr.filter(aboutIs(revision)));
      },
      issuesWithLabel: async request => {
        const { host, path } = request.repo;
        const named = JSON.stringify([host, path, request.label]);
        if (!labelReads.has(named))
          throw new Error(
            `No binding of this source names label '${request.label}' in '${host}/${path}'`
          );
        const result = await call(['label', host, path, request.label], () =>
          forge.issuesWithLabel({ repo: { host, path }, label: request.label })
        );
        const key = listKey(host, path, request.label);
        const items = listed.get(key) ?? new Map<string, string | undefined>();
        for (const item of result.items)
          items.set(itemOf(item.kind, item.ref.number), item.updatedAt);
        listed.set(key, items);
        const memo = labelAddedMemo.get(key);
        if (memo !== undefined)
          for (const [item, entry] of memo)
            if (items.get(item) !== entry.updatedAt) memo.delete(item);
        return result;
      },
      labelAdded: async request => {
        const { host, path } = request.repo;
        const key = listKey(host, path, request.label);
        const item = itemOf(request.kind, request.number);
        const items = listed.get(key);
        if (items?.has(item) !== true)
          throw new Error(
            `${request.kind === 'pr' ? 'Pull request' : 'Issue'} ${String(request.number)} of '${host}/${path}' was not listed with label '${request.label}' in this pass`
          );
        // A remembered answer is not a forge read, so it does not count in `reads`.
        const updatedAt = items.get(item);
        const remembered = labelAddedMemo.get(key)?.get(item);
        if (updatedAt !== undefined && remembered?.updatedAt === updatedAt)
          return remembered.answer;
        const answer = await call(['label-added', host, path, request.label, item], () =>
          forge.labelAdded({
            repo: { host, path },
            kind: request.kind,
            number: request.number,
            label: request.label,
          })
        );
        // An answer that names no add is not kept: the event can become readable after the
        // label shows in the list, with no change to `updatedAt` to say so.
        if (updatedAt !== undefined && answer.added !== null) {
          const memo = labelAddedMemo.get(key) ?? new Map();
          memo.set(item, { updatedAt, answer });
          labelAddedMemo.set(key, memo);
        }
        return answer;
      },
      issuesOpened: guardedOpenedLists(openedIssues, forge, key => read.add(key)),
    };
    const report = (
      admitted: SourceObservationAdmitted | undefined,
      error?: string
    ): ObservedSourceReport => ({
      source: source.sourceInstanceId,
      cause,
      waits: waits.length,
      labels: labels.length,
      openedIssues: openedIssues.length,
      reads: read.size,
      receipts: (admitted?.admitted ?? [])
        .filter(receipt => !receipt.replay)
        .map(receipt => receipt.receiptId),
      replayed: (admitted?.admitted ?? [])
        .filter(receipt => receipt.replay)
        .map(receipt => receipt.receiptId),
      conflicts: admitted?.conflicts ?? 0,
      unserved: [...(admitted?.unserved ?? []), ...(admitted?.rejected ?? [])],
      unservedBindings: cause === 'event' ? [] : source.unservedBindings,
      bindings: readBindings(source, reads, admitted?.failures ?? [], error),
      ...(error === undefined ? {} : { error }),
    });
    let result: ObservedSourceReport;
    let closedReplays: NonNullable<SourceObservationAdmitted['closedReplays']> = [];
    let metKeys: string[] = [];
    try {
      const admitted = await sources.observe(source, reads, guarded, repos.pinnedRead);
      waitReasons.heard(source, { waits, covered, ...admitted });
      closedReplays = admitted.closedReplays ?? [];
      metKeys = admitted.metKeys ?? [];
      result = report(
        admitted,
        admitted.failures.length === 0
          ? undefined
          : admitted.failures.map(({ error }) => error).join('; ')
      );
    } catch (error) {
      result = report(undefined, causeChain(error));
    }
    // Logged here so a server, which prints no report, still says why a wait is not met.
    const { sourceInstanceId } = source;
    if (result.error !== undefined)
      log.error({ sourceInstanceId, error: result.error }, 'source_observe_failed');
    for (const { wait, reason } of result.unserved) {
      const key = JSON.stringify([sourceInstanceId, wait, reason]);
      if (warned.has(key)) continue;
      warned.add(key);
      log.warn({ sourceInstanceId, ...wait, reason }, 'source_observe_unserved');
    }
    warnUnserved(sourceInstanceId, result.unservedBindings);
    return { report: result, temporary, closedReplays, metKeys };
  };

  const closeReplayedWaits = async (
    open: readonly OpenWait[],
    closedReplays: NonNullable<SourceObservationAdmitted['closedReplays']>,
    metWaitKeys: ReadonlySet<string>,
    closedIds: Set<string>
  ): Promise<void> => {
    for (const closed of closedReplays) {
      if (metWaitKeys.has(closed.key)) continue;
      const prior = await store.getStartReceipt?.(closed.receiptId);
      if (!prior || prior.outcome !== 'matched') continue;
      const metBindings = prior.bindings.filter(
        binding =>
          binding.refusal === undefined &&
          binding.status !== 'rejected' &&
          binding.status !== 'failed' &&
          binding.status !== 'unmatched'
      );
      if (metBindings.length === 0) continue;
      for (const entry of open) {
        if (
          closedIds.has(entry.id) ||
          entry.wait.workflowName !== closed.wait.workflowName ||
          entry.wait.event !== closed.wait.event ||
          entry.wait.itemKey !== closed.wait.itemKey ||
          !sameWaitAbout(entry.wait.about, closed.wait.about)
        )
          continue;
        const sameProject = metBindings.some(
          binding =>
            binding.codebaseId === null || binding.codebaseId === (entry.codebaseId ?? null)
        );
        if (!sameProject) continue;
        const reason = `settled checks for ${waitAboutText(entry.wait.about)} were already delivered to item '${entry.wait.itemKey}'`;
        await store.closeWaitCannotMeet?.(entry.id, reason);
        closedIds.add(entry.id);
      }
    }
  };

  /** The report of a source that is not called: only the bindings it cannot observe. */
  const unobserved = (source: ObservingSource): ObservedSourceReport => {
    warnUnserved(source.sourceInstanceId, source.unservedBindings);
    return {
      source: source.sourceInstanceId,
      cause: 'interval',
      waits: 0,
      labels: 0,
      openedIssues: 0,
      reads: 0,
      receipts: [],
      replayed: [],
      conflicts: 0,
      unserved: [],
      unservedBindings: source.unservedBindings,
      bindings: [],
    };
  };

  const readSource = async (
    source: ObservingSource,
    open: readonly OpenWait[],
    repos: ObservedRepos,
    now: Date
  ): Promise<
    | {
        report?: ObservedSourceReport;
        closedReplays: NonNullable<SourceObservationAdmitted['closedReplays']>;
        metKeys: string[];
      }
    | undefined
  > => {
    // This read covers whatever the bells heard so far name.
    await events.take(source, open, repos, now, true);
    const isOverdue = ({ deadlineAt }: OpenWait): boolean =>
      Date.parse(deadlineAt) <= now.getTime();
    const overdue = open.filter(isOverdue);
    // A wait whose binding says `readPastDeadline` is still read after its deadline, for as long
    // as it stays open: no webhook delivers its event, so a late event can only be read. Attention
    // lists it as overdue all the same. Any other overdue wait is not passed to the source and is
    // reported once as no longer polled; a delivery about it still has it read (`readEvents`).
    const wakes = source.descriptions.flatMap(({ wake }) => (wake === undefined ? [] : [wake]));
    const readPastDeadline = (wait: ObservedItemWait): boolean =>
      wakes.some(
        wake =>
          wake.readPastDeadline === true &&
          wake.workflow === wait.workflowName &&
          wake.wait === wait.event
      );
    const due = freshOverdue(
      source.sourceInstanceId,
      wakes,
      overdue.filter(({ wait }) => !readPastDeadline(wait)),
      seenOverdue
    );
    for (const { wait, deadlineAt } of due)
      log.warn({ ...wait, deadlineAt }, 'source_observe_overdue');
    const fresh = due.map(({ wait, deadlineAt }) => ({
      wait,
      reason: `deadline passed at ${deadlineAt}; polling stopped`,
    }));
    const read = [
      ...distinctWaits(open.filter(entry => !isOverdue(entry))),
      ...overdue
        .filter(({ wait }) => readPastDeadline(wait))
        .map(({ wait }) => ({ ...wait, pastDeadline: true as const })),
    ];
    const idle =
      read.length === 0 && source.labels.length === 0 && source.openedIssues.length === 0;
    if (idle && source.unservedBindings.length === 0 && fresh.length === 0) return undefined;
    lastObserved.set(source.sourceInstanceId, { at: now.getTime(), version: source.version });
    if (idle) {
      settleBackoff(source, now, false);
      const report = unobserved(source);
      if (fresh.length > 0) report.unserved = fresh;
      return { report, closedReplays: [], metKeys: [] };
    }
    const { labels, openedIssues } = source;
    const observed = await observeSource(
      source,
      { waits: read, labels, openedIssues },
      repos,
      'interval'
    );
    settleBackoff(source, now, observed.temporary);
    const report = observed.report;
    if (fresh.length > 0) report.unserved = [...report.unserved, ...fresh];
    return { report, closedReplays: observed.closedReplays, metKeys: observed.metKeys };
  };

  /**
   * Read only what `source`'s bells and newly opened waits name. Its interval is not moved, so
   * the poll still comes when it would have. A wait past its deadline is read as any other:
   * its delivery has just arrived, and an open wait is met late as well.
   */
  const readEvents = async (
    source: ObservingSource,
    open: readonly OpenWait[],
    repos: ObservedRepos,
    now: Date
  ): Promise<
    | {
        report?: ObservedSourceReport;
        closedReplays: NonNullable<SourceObservationAdmitted['closedReplays']>;
        metKeys: string[];
      }
    | undefined
  > => {
    const reads = await events.take(source, open, repos, now, false);
    if (reads.waits.length + reads.labels.length + reads.openedIssues.length === 0)
      return undefined;
    const { report, temporary, closedReplays, metKeys } = await observeSource(
      source,
      reads,
      repos,
      'event'
    );
    settleBackoff(source, now, temporary);
    // A new wait may be one this source binds nothing to.
    if (report.reads === 0 && report.error === undefined && report.unserved.length === 0)
      return { closedReplays, metKeys };
    log.info(
      {
        sourceInstanceId: source.sourceInstanceId,
        reads: report.reads,
        receipts: report.receipts.length,
        replays: report.replayed.length,
      },
      'source_observe_event'
    );
    return { report, closedReplays, metKeys };
  };

  /** The reads due now, on the set the pass began with. */
  const observeDue = async (now: Date): Promise<ObservedSourceReport[]> => {
    const { observing } = sources;
    const due = observing.filter(source => ready(source, now));
    if (due.length === 0 && !observing.some(source => source.bells)) return [];
    // Only the version last polled is read for a bell: the poll is what records the first
    // sight of a changed source's reads.
    const rung = (await events.due(now)).filter(
      source =>
        !due.some(polled => polled.sourceInstanceId === source.sourceInstanceId) &&
        lastObserved.get(source.sourceInstanceId)?.version === source.version &&
        !backingOff(source, now)
    );
    if (due.length + rung.length === 0) return [];
    const { open, repos } = await readOpenWaits(store);
    const closedIds = new Set<string>();
    const pendingClosedReplays: NonNullable<SourceObservationAdmitted['closedReplays']> = [];
    const metWaitKeys = new Set<string>();
    const reports: ObservedSourceReport[] = [];
    for (const [group, read] of [
      [due, readSource],
      [rung, readEvents],
    ] as const)
      for (const source of group) {
        const result = await read(source, open, repos, now);
        if (result !== undefined) {
          if (result.report !== undefined) reports.push(result.report);
          pendingClosedReplays.push(...result.closedReplays);
          for (const key of result.metKeys) metWaitKeys.add(key);
        }
      }
    await closeReplayedWaits(open, pendingClosedReplays, metWaitKeys, closedIds);
    // After every source of the pass: one that can read a wait outweighs one that cannot.
    await waitReasons.settle(open.filter(entry => !closedIds.has(entry.id)));
    return reports;
  };

  return {
    get observing() {
      return sources.observing;
    },
    async rung(now) {
      if (running) return false;
      const due = await events.due(now);
      return !running && due.some(source => !backingOff(source, now));
    },
    async pass(now) {
      // Before the check for a running pass: a slow forge read must not keep a delivery on
      // the old set.
      const set = await sources.events.refresh();
      await record.runs(set);
      if (running) return [];
      running = true;
      try {
        forgetGone();
        const reports = await observeDue(now);
        await record.pass(set, reports);
        return reports;
      } finally {
        running = false;
      }
    },
  };
}
