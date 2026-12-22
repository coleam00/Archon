/**
 * The owned event sources (`event-set.ts`) and the two ways their events reach the engine. A source that declares `observe` is read, over the open item
 * waits and the labels and issues its bindings start on (`createItemWaitObserver`). A webhook
 * delivery (`receive`) rings a bell for the reads it says are due, which the observer then
 * makes at once, and starts by itself only the bindings no read serves. Both admit through the
 * same `admit`, so each event is recorded, deduplicated and matched against the waits alike.
 * Loaded by the server and by `archon workflow wake`, which is why it lives here and not in
 * the server.
 */
import { randomUUID } from 'node:crypto';
import { SourceReceiptDigestConflictError } from '@archon/workflows/resource-start-store';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import type { IWorkflowStore } from '@archon/workflows/store';
import { createLogger } from '@archon/paths';
import { maskRemoteCredentials } from '@archon/paths/git-remote';
import type { EventSet, LoadedSource } from './event-set';
import { redeliverMappingRefusals } from './retry-start';
import { guardedOpenedLists, openedIssueReads, openedSeenMarker } from './opened-issue-reads';
import { labelSeenMarker, seenMarkerAcceptance, seenMarkerId } from './seen-markers';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { waitAboutText } from '@archon/workflows/schemas/item-wait';
import {
  type ObservedItemWait,
  type PinnedReadOf,
  type SourceForgeReader,
  type SourceObservation,
  type UnservedBinding,
  type WebhookSourceRequest,
} from '@archon/workflows/webhook-source-plugin';
import type { SourceBell, SourceBellStore } from './doorbell';
import { createEventReads } from './event-reads';
import type { EventWatcherRecorder } from './event-watchers';
import { aboutIs, onPullRequest, type SourceReads } from './named-reads';
import { freshOverdue, isTemporaryForgeFailure, nextBackoff } from './observe-read';
import type { ObservedRepos } from './observed-repos';
import {
  distinctWaits,
  type ItemWaitObserverStore,
  type OpenWait,
  readOpenWaits,
} from './open-waits';
import {
  ObservationMetNoWaitError,
  sourceObservationSchema,
  webhookSourceResultSchema,
} from '@archon/workflows/webhook-source-plugin';

export type WebhookSourceOutcome = 'accepted' | 'malformed' | 'unauthenticated' | 'conflict';

export type { BundledSourcePlugins } from './load-source-plugin';
export type { ItemWaitObserverStore, UnservedBinding };

/** A loaded source that observes, and how often. */
export type ObservingSource = LoadedSource & { everySeconds: number };

const observes = (source: LoadedSource): source is ObservingSource =>
  source.everySeconds !== undefined;

/** Why something a source read could not be used, and the bindings it was read for. */
export interface ObserveFailure {
  bindingIds: readonly string[];
  error: string;
}

/**
 * What one source's observation admitted: each receipt, the waits it could not read, and
 * why an acceptance could not be admitted. One failed acceptance does not hide the others,
 * so their starts are still handed on.
 */
export interface SourceObservationAdmitted {
  admitted: { receiptId: string; replay: boolean }[];
  conflicts: number;
  unserved: SourceObservation['unserved'];
  failures: ObserveFailure[];
}

export interface WebhookSourcePluginHost {
  /** The set this host runs, refreshed before each observation pass. */
  readonly events: EventSet;
  hasSource(sourceInstanceId: string): boolean;
  receive(sourceInstanceId: string, request: WebhookSourceRequest): Promise<WebhookSourceOutcome>;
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

export interface WebhookSourceHostDependencies {
  acceptReceipt: IWorkflowStore['acceptStartReceipt'];
  isKnownUser: (id: string) => Promise<boolean>;
  hasDeliveryReceipt: (sourceInstanceId: string, deliveryId: string) => Promise<boolean>;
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

  /**
   * Record one acceptance a source produced, delivered or observed: the identity check, the
   * run-as gate and the receipt, where the store deduplicates the delivery and resolves wakes.
   */
  const admit = async (
    sourceInstanceId: string,
    acceptance: SourceReceiptAcceptance
  ): Promise<
    { outcome: 'conflict' } | { outcome: 'accepted'; receiptId: string; replay: boolean }
  > => {
    if (acceptance.receipt.sourceInstanceId !== sourceInstanceId) {
      log.error({ sourceInstanceId, stage: 'identity' }, 'webhook_source_failed');
      throw new Error(`Webhook source '${sourceInstanceId}' returned a receipt for another source`);
    }
    // A redelivery keeps the binding snapshot of its first acceptance, so today's users
    // must not turn a recorded delivery into a failure; the store answers replay or
    // conflict for it. This lookup is the only run-as gate before persistence. It holds
    // because receipts are never deleted: retention would let a vanished receipt pass
    // here as an unvalidated first acceptance.
    const { deliveryId } = acceptance.receipt;
    const recorded =
      deliveryId !== null && (await dependencies.hasDeliveryReceipt(sourceInstanceId, deliveryId));
    for (const binding of recorded ? [] : acceptance.bindings) {
      if (!(await dependencies.isKnownUser(binding.runAsUserId))) {
        log.error({ sourceInstanceId, stage: 'run_as' }, 'webhook_source_failed');
        throw new Error(`Webhook source '${sourceInstanceId}' resolved an unknown run-as user`);
      }
    }
    try {
      return { outcome: 'accepted', ...(await dependencies.acceptReceipt(acceptance)) };
    } catch (error) {
      // Not a persistence failure: nothing was recorded, and the observing pass reads it again.
      if (error instanceof ObservationMetNoWaitError) throw error;
      if (error instanceof SourceReceiptDigestConflictError) {
        log.warn(
          { sourceInstanceId, stage: 'persist', reason: 'delivery_conflict' },
          'webhook_source_rejected'
        );
        return { outcome: 'conflict' };
      }
      log.error(
        { err: error as Error, sourceInstanceId, stage: 'persist' },
        'webhook_source_failed'
      );
      throw new Error(`Webhook source '${sourceInstanceId}' receipt persistence failed`, {
        cause: error,
      });
    }
  };

  return {
    events,
    hasSource: sourceInstanceId =>
      events.current.sources.some(source => source.sourceInstanceId === sourceInstanceId),
    get observing() {
      return observing();
    },
    async receive(sourceInstanceId, request): Promise<WebhookSourceOutcome> {
      // The delivery is handled by the set it arrived on, whatever a refresh does meanwhile.
      const plugin = events.current.sources.find(
        source => source.sourceInstanceId === sourceInstanceId
      )?.plugin;
      if (!plugin) throw new Error(`Unknown webhook source instance '${sourceInstanceId}'`);
      let result;
      try {
        result = webhookSourceResultSchema.parse(await plugin.receive(request));
      } catch (error) {
        log.error(
          { err: error as Error, sourceInstanceId, stage: 'normalize' },
          'webhook_source_failed'
        );
        throw new Error(`Webhook source '${sourceInstanceId}' failed to normalize a receipt`, {
          cause: error,
        });
      }
      if (result.status === 'rejected') {
        log.warn(
          {
            sourceInstanceId,
            stage: 'authenticate',
            reason: result.reason,
            attemptId: randomUUID(),
          },
          'webhook_source_rejected'
        );
        return 'unauthenticated';
      }
      const admitted = await admit(sourceInstanceId, result.acceptance);
      if (admitted.outcome === 'conflict') return 'conflict';
      // A replay rings too: its first ring may have failed, and a read decides anyway.
      if (result.changes?.length) await dependencies.bells.ring(sourceInstanceId, result.changes);
      if (admitted.replay)
        await redeliverMappingRefusals(
          dependencies.getReceipt,
          acceptance => admit(sourceInstanceId, acceptance),
          admitted.receiptId,
          result.acceptance
        );
      return result.acceptance.outcome === 'malformed' ? 'malformed' : 'accepted';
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
          seenMarkerId(sourceInstanceId, labelSeenMarker(read))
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
          dependencies.getReceipt(seenMarkerId(sourceInstanceId, openedSeenMarker(read))),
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
        unserved: observation.unserved,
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
      const record = async (acceptance: SourceReceiptAcceptance): Promise<void> => {
        const wait = observedWaitOf(acceptance);
        try {
          const admitted = await admit(sourceInstanceId, acceptance);
          if (admitted.outcome === 'conflict') result.conflicts += 1;
          else result.admitted.push({ receiptId: admitted.receiptId, replay: admitted.replay });
          if (wait !== undefined && admitted.outcome === 'accepted' && !admitted.replay)
            met.add(wait);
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

/** The bindings of `source` that wake this wait. */
function bindingsWaking(
  { descriptions }: LoadedSource,
  wait: { workflowName: string; event: string }
): string[] {
  return descriptions.flatMap(({ bindingId, wake }) =>
    wake?.workflow === wait.workflowName && wake.wait === wait.event ? [bindingId] : []
  );
}

/** The wait an observed acceptance is for, as one key, or undefined for one that is for none. */
function observedWaitOf({ bindings }: SourceReceiptAcceptance): string | undefined {
  const wake = bindings[0]?.wake;
  return wake?.observedItemKey === undefined
    ? undefined
    : JSON.stringify([wake.workflowName, wake.wait, wake.about, wake.observedItemKey]);
}

/** An error's message with its causes', for the operator who reads the pass's report. */
function causeChain(error: unknown): string {
  const messages: string[] = [];
  for (let current = error; current !== undefined; ) {
    messages.push(current instanceof Error ? current.message : String(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return messages.join(': ');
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
   * Take the owned files' changes, then observe the open waits and the declared label and opened-issue reads through each source
   * whose interval has passed since it last observed, and, through each other source whose
   * deliveries ring, only what a bell or a newly opened wait says to read now. Calls no source, so reads nothing from
   * the forge for it, when no wait is open and it declares no read; such a source is
   * reported only when it has bindings it cannot observe. A source whose file or bindings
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
  ): Promise<{ report: ObservedSourceReport; temporary: boolean }> => {
    const { waits, labels, openedIssues } = reads;
    // The forge is asked only about what an open wait names: the item's invariant, held
    // here at the boundary rather than trusted to each plugin. A pull request is named by a
    // wait on it (`onPullRequest`), a commit by a wait about that value, and a branch's head
    // only by a wait about that branch. The wait names it where `observedRepos` lets it be read.
    const requireNamed = (
      remote: string,
      names: (wait: ObservedItemWait) => boolean,
      subject: string
    ): void => {
      if (!waits.some(wait => names(wait) && repos.admits(wait, remote)))
        throw new Error(`No open wait ${subject} of '${maskRemoteCredentials(remote)}'`);
    };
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
    const call = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
      if (stopped) throw new Error('forge reads paused after a temporary failure');
      read.add(key);
      try {
        return await run();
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
        const key = JSON.stringify(['commit', request.remote, request.revision]);
        requireNamed(
          request.remote,
          aboutIs(request.revision),
          `names commit '${request.revision}'`
        );
        return call(key, () => forge.commitChecks(request));
      },
      branchChecks: async request => {
        requireNamed(
          request.remote,
          aboutIs({ branch: request.branch }),
          `is about branch '${request.branch}'`
        );
        return call(JSON.stringify(['branch', request.remote, request.branch]), () =>
          forge.branchChecks(request)
        );
      },
      prReviews: async request => {
        const key = JSON.stringify(['pr', request.remote, String(request.number)]);
        requireNamed(
          request.remote,
          onPullRequest(request.number),
          `is on pull request ${String(request.number)}`
        );
        return call(key, () => forge.prReviews(request));
      },
      prChecks: async request => {
        const { remote, number, revision } = request;
        const key = JSON.stringify(['pr-checks', remote, String(number), revision]);
        requireNamed(remote, onPullRequest(number), `is on pull request ${String(number)}`);
        requireNamed(remote, aboutIs(revision), `names commit '${revision}'`);
        return call(key, () => forge.prChecks(request));
      },
      issuesWithLabel: async request => {
        const { host, path } = request.repo;
        const named = JSON.stringify([host, path, request.label]);
        if (!labelReads.has(named))
          throw new Error(
            `No binding of this source names label '${request.label}' in '${host}/${path}'`
          );
        const result = await call(JSON.stringify(['label', host, path, request.label]), () =>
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
        const answer = await call(
          JSON.stringify(['label-added', host, path, request.label, item]),
          () =>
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
      unserved: admitted?.unserved ?? [],
      unservedBindings: cause === 'event' ? [] : source.unservedBindings,
      bindings: readBindings(source, reads, admitted?.failures ?? [], error),
      ...(error === undefined ? {} : { error }),
    });
    let result: ObservedSourceReport;
    try {
      const admitted = await sources.observe(source, reads, guarded, repos.pinnedRead);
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
    return { report: result, temporary };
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
  ): Promise<ObservedSourceReport | undefined> => {
    // This read covers whatever the bells heard so far name.
    await events.take(source, open, repos, now, true);
    const isOverdue = ({ deadlineAt }: OpenWait): boolean =>
      Date.parse(deadlineAt) <= now.getTime();
    const overdue = open.filter(isOverdue);
    // A wait whose binding says `readPastDeadline` is still read after its deadline, for as long as it stays open: no webhook delivers its event, so a late event
    // can only be read. Attention lists it as overdue all the same. Any other overdue wait is
    // not passed to the source and is reported once as no longer polled; a delivery about it
    // still has it read (`readEvents`).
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
      return report;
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
    return report;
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
  ): Promise<ObservedSourceReport | undefined> => {
    const reads = await events.take(source, open, repos, now, false);
    if (reads.waits.length + reads.labels.length + reads.openedIssues.length === 0)
      return undefined;
    const { report, temporary } = await observeSource(source, reads, repos, 'event');
    settleBackoff(source, now, temporary);
    // A new wait may be one this source binds nothing to.
    if (report.reads === 0 && report.error === undefined && report.unserved.length === 0)
      return undefined;
    log.info(
      {
        sourceInstanceId: source.sourceInstanceId,
        reads: report.reads,
        receipts: report.receipts.length,
        replays: report.replayed.length,
      },
      'source_observe_event'
    );
    return report;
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
    const reports: ObservedSourceReport[] = [];
    for (const [group, read] of [
      [due, readSource],
      [rung, readEvents],
    ] as const)
      for (const source of group) {
        const report = await read(source, open, repos, now);
        if (report !== undefined) reports.push(report);
      }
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

/** The bindings `reads` were made for, each with its own failure, or the whole read's. */
function readBindings(
  source: ObservingSource,
  { waits, labels, openedIssues }: SourceReads,
  failures: readonly ObserveFailure[],
  error: string | undefined
): ObservedSourceReport['bindings'] {
  const ids = new Set([
    ...[...labels, ...openedIssues].map(({ bindingId }) => bindingId),
    ...waits.flatMap(wait => bindingsWaking(source, wait)),
  ]);
  return [...ids].map(bindingId => {
    const own = failures.filter(failure => failure.bindingIds.includes(bindingId));
    const failed = failures.length > 0 ? own.map(failure => failure.error).join('; ') : error;
    return { bindingId, ...(failed ? { error: failed } : {}) };
  });
}
