/**
 * The host's attention observer. Some attention items open or close with no write and no
 * deadline, for example because a process ended or a file changed: the kinds `ATTENTION_WAKES`
 * (`db/attention-wakes.ts`) declares as probed. Only a probe finds that. One process per host
 * probes, at {@link ATTENTION_OBSERVER_CADENCE_MS}, and advances the attention sequence when what
 * it finds changes, so every waiter in every process wakes on the sequence as it does for a
 * write, and none re-reads the list on a timer.
 *
 * Which process probes is a lease per host (`db/attention-observers.ts`). Every process
 * contends while it has an attention waiter: the process's attention watcher holds the
 * observer while it has a subscriber (`workflows/store-adapter.ts`). So a host where anyone
 * waits has an observer, and an idle install probes nothing. With no server, a blocked CLI
 * waiter holds it itself. A holder releases the lease before its last waiter returns; one
 * whose process is killed is taken over by the next contender on its machine, which can prove
 * its pid gone. Only a holder no contender can judge (another
 * machine sharing the host id) waits for its lease to lapse ({@link ATTENTION_OBSERVER_LEASE_MS});
 * until then an observed item waits, and a waiter's timeout still returns the current list, so
 * a missed observation delays an item and never loses it.
 *
 * It probes only its own host: an owner on another host or user reads as `unknown`
 * (`observeRunOwner`), when one on another host was last seen is read from its run's row, and the
 * waker and trigger files are this home's. It never changes a run: it writes its own lease row
 * and the sequence advance, and, as a read of the attention list does, `trigger-host.json` when a
 * file names a new host (`rememberFileHosts`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { createLogger } from '@archon/paths';
import { isPidProvablyGone } from '@archon/paths/process-owner';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import { observeElsewhere, observeLostOwners } from '@archon/workflows/owner-observation';
import {
  preparationLostItems,
  type PreparingItemStore,
} from '@archon/workflows/queue-items-without-run';
import { executionClaim } from '@archon/workflows/store';
import {
  recordAttentionObservation,
  releaseAttentionObserverLease,
  takeAttentionObserverLease,
} from '../db/attention-observers';
import type { ProbedKind } from '../db/attention-wakes';
import {
  hostOwnerObserver,
  installNoWakerItems,
  installOverdueClockItems,
  installWakeJobFailingItems,
  unreadTriggerFiles,
} from '../operations/attention-queue';
import { eventSourceReports } from '../workflows/events-read';
import {
  installTriggerHost,
  knownDrainedHosts,
  type RecordedHostsStore,
} from '../workflows/trigger-host';
import { readLeftovers, type LeftoverStore } from './leftover-processes';

/** How often the holder probes: the re-read every waiter made before, so no faster. */
export const ATTENTION_OBSERVER_CADENCE_MS = 2000;
/** How long a lease runs unrenewed: longer than a slow owner probe, so holders do not thrash. */
export const ATTENTION_OBSERVER_LEASE_MS = 30_000;

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('attention.observer');
  return cachedLog;
}

/** What the observer reads: the probes' stores, and the host id's. */
export type ObservedStore = Parameters<typeof hostOwnerObserver>[0] &
  Parameters<typeof installNoWakerItems>[0] &
  Parameters<typeof installOverdueClockItems>[0] &
  PreparingItemStore &
  LeftoverStore &
  RecordedHostsStore;

/**
 * What this host observes now of each probed kind, by the probes the attention list runs. No
 * field may hold an age or a time that differs between two probes of the same state: it would
 * wake every waiter on every probe.
 */
export async function readProbedKinds(
  store: ObservedStore,
  now = new Date()
): Promise<Record<ProbedKind, unknown>> {
  const owners = hostOwnerObserver(store);
  const runs = splitAttentionRead(await owners.runs()).values;
  const lost = await observeLostOwners(owners, runs);
  const elsewhere = await observeElsewhere(owners, runs, now.getTime());
  const drained = await knownDrainedHosts(store);
  const { left, failure } = await readLeftovers(store, now);
  return {
    // Which runs, never for how long.
    owner_elsewhere: runs.flatMap((run, index) =>
      elsewhere[index] == null
        ? []
        : [[run.id, executionClaim(run.metadata), elsewhere[index] === 'unreadable']]
    ),
    owner_lost: runs.flatMap((run, index) => {
      const owner = lost[index];
      return owner == null
        ? []
        : [[run.id, executionClaim(run.metadata), owner.start?.requestId ?? null]];
    }),
    // Sorted: the store orders by when a row was last updated, which is no change here.
    preparation_lost: (await preparationLostItems(store))
      .map(({ start: { receiptId, bindingId, ownerId, unread } }) =>
        JSON.stringify([receiptId, bindingId, ownerId, unread !== undefined])
      )
      .sort(),
    // The hosts, not the starts queued off them: a queued start is a counted write already.
    undrained_start: { hosts: [...drained.hostIds].sort(), complete: drained.complete },
    // The digest only detects change, and the item's commands are fixed for an install. The
    // observer lease moves between processes (CLI and server) on the install's trigger host,
    // so a fixed host fact keeps a change of holder from reading as a change.
    no_waker: await installNoWakerItems(store, 'wakes_none'),
    unread_trigger_files: await unreadTriggerFiles(),
    overdue_clock: await installOverdueClockItems(store, now),
    // Not the cause: a failing job can name another one on every pass.
    wake_job_failing: (await installWakeJobFailingItems(now)).map(({ state, since }) => [
      state,
      since,
    ]),
    // Read without this process's environment, which another holder of the lease may not share.
    // A watcher records what its own environment names, and that is read here.
    event_sources: await eventSourceReports({}),
    // Which processes, and nothing a repeated search may write differently: not when it ran, nor
    // `startedAt`, which on Linux comes from the boot time each searching process reads. Sorted,
    // since neither the process table nor the run query promises an order.
    processes_left: {
      processes: left
        .flatMap(({ run, processes }) =>
          processes.map(({ pid, start }) => `${run.id} ${String(pid)} ${start}`)
        )
        .sort(),
      failure: failure?.reason ?? null,
    },
  };
}

/** An observation as the lease row stores it: only whether it changed matters there. */
export function observationDigest(observation: Record<ProbedKind, unknown>): string {
  return createHash('sha256').update(JSON.stringify(observation)).digest('hex');
}

/** The digest of what this host observes now ({@link readProbedKinds}). */
export async function observeHostAttention(
  store: ObservedStore,
  now = new Date()
): Promise<string> {
  return observationDigest(await readProbedKinds(store, now));
}

/**
 * This process's name on a lease: one per process, so a watcher that stops and starts again
 * renews the lease it held. It leads with the machine and the pid, so a contender on the same
 * machine can prove a holder's process gone (`holderGone`).
 */
const PROCESS_HOLDER = `${hostname()}:${String(process.pid)}:${randomUUID()}`;

/** True only when `holder` names a process on this machine that no longer exists. */
function holderGone(holder: string): boolean {
  const [machine, pid] = holder.split(':');
  return machine === hostname() && /^\d+$/.test(pid ?? '') && isPidProvablyGone(Number(pid));
}

export interface AttentionObserverOptions {
  store: ObservedStore;
  /** The name this observer holds the lease under; this process's by default. */
  holder?: string;
  /** The host the lease is keyed on; the install's trigger host by default. */
  hostId?: () => Promise<string>;
  /** What is observed, as a digest; {@link observeHostAttention} by default. */
  observe?: () => Promise<string>;
  cadenceMs?: number;
  leaseMs?: number;
}

/**
 * Contend for this host's observer lease until the returned stop is called; while it holds
 * the lease, probe every cadence and record the result. A tick starts `cadenceMs` after the
 * last one ended, on a timer that keeps no process alive. It never throws: a failure is
 * logged and the next tick tries again.
 */
export function holdAttentionObserver(options: AttentionObserverOptions): () => Promise<void> {
  const {
    store,
    holder = PROCESS_HOLDER,
    hostId = async (): Promise<string> => (await installTriggerHost(store)).hostId,
    observe = (): Promise<string> => observeHostAttention(store),
    cadenceMs = ATTENTION_OBSERVER_CADENCE_MS,
    leaseMs = ATTENTION_OBSERVER_LEASE_MS,
  } = options;
  let lease: { hostId: string; holder: string } | undefined;
  let holding = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The host lookup or the tick now running; the stop waits for it. */
  let inFlight: Promise<void> = Promise.resolve();

  const tick = async (held: { hostId: string; holder: string }): Promise<void> => {
    let current = await takeAttentionObserverLease({ ...held, leaseMs });
    // A holder that exited before its release committed, or was killed, holds nothing.
    if (current !== held.holder && holderGone(current))
      current = await takeAttentionObserverLease({ ...held, leaseMs, takeOverFrom: current });
    const taken = current === held.holder;
    if (taken !== holding) {
      holding = taken;
      getLog().info(
        { hostId: held.hostId, pid: process.pid },
        taken ? 'attention.observer_taken' : 'attention.observer_lost'
      );
    }
    if (!taken || stopped) return;
    const observed = await observe();
    if (!stopped) await recordAttentionObservation({ ...held, observed });
  };

  const loop = async (held: { hostId: string; holder: string }): Promise<void> => {
    try {
      await tick(held);
    } catch (err) {
      getLog().warn({ err, hostId: held.hostId }, 'attention.observer_tick_failed');
    }
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = loop(held);
    }, cadenceMs);
    timer.unref?.();
  };

  inFlight = (async (): Promise<void> => {
    try {
      lease = { hostId: await hostId(), holder };
    } catch (err) {
      // This process does not contend; another waiting process on the host may.
      getLog().warn({ err }, 'attention.observer_host_unresolved');
      return;
    }
    if (!stopped) await loop(lease);
  })();

  // Resolves once no tick runs and the lease is released, so nothing of this observer
  // touches the database after its caller goes on (a CLI command closing it, or exiting).
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await inFlight;
    if (!holding || lease === undefined) return;
    await releaseAttentionObserverLease(lease).catch((err: unknown) => {
      getLog().warn({ err, hostId: lease?.hostId }, 'attention.observer_release_failed');
    });
  };
}
