/**
 * The host's attention observer. Some attention items open with no write and no deadline:
 * a run whose owner process is gone (`owner_lost`, including a start nobody executes), a
 * sub-run whose process on another host was not seen for a while (`owner_elsewhere`), the
 * install's `no_waker` (work that waits for a waker while none passes), a clock time that passed
 * without a start, trigger files that do not read, and processes an ended run left
 * (`processes_left`), which a search lists in a file and which end by themselves. Only a probe
 * finds them. One process per host probes them, at
 * {@link ATTENTION_OBSERVER_CADENCE_MS}, and advances the attention sequence when what it finds
 * changes, so every waiter in every process wakes on the sequence as it does for a write, and
 * none re-reads the list on a timer.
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
 * (`observeRunOwner`), when one on another host was last seen is read from its run's row, and the waker and trigger files are this home's. It never changes a
 * run: its only writes are its own lease row and the sequence advance.
 */
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { createLogger } from '@archon/paths';
import { isPidProvablyGone } from '@archon/paths/process-owner';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import { observeElsewhere, observeLostOwners } from '@archon/workflows/owner-observation';
import { executionClaim } from '@archon/workflows/store';
import {
  recordAttentionObservation,
  releaseAttentionObserverLease,
  takeAttentionObserverLease,
} from '../db/attention-observers';
import {
  hostOwnerObserver,
  installNoWakerItems,
  installOverdueClockItems,
  unreadTriggerFiles,
} from '../operations/attention-queue';
import { eventSourceReports } from '../workflows/events-read';
import { installTriggerHost, type RecordedHostsStore } from '../workflows/trigger-host';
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
  LeftoverStore &
  RecordedHostsStore;

/**
 * A digest of what this host observes now: the runs whose owner is proven gone, the sub-runs
 * waited for whose process on another host is quiet, the install's `no_waker` item, the unread
 * trigger files, the clock times that did not start, what its event files need and the processes
 * ended runs left, by the probes the attention list runs. Only the digest is stored.
 */
export async function observeHostAttention(
  store: ObservedStore,
  now = new Date()
): Promise<string> {
  const owners = hostOwnerObserver(store);
  const runs = splitAttentionRead(await owners.runs()).values;
  const lost = await observeLostOwners(owners, runs);
  const elsewhere = await observeElsewhere(owners, runs, now.getTime());
  const { left, failure } = await readLeftovers(store);
  const observation = {
    // Which runs, never for how long: an age would read as a change on every probe.
    elsewhere: runs.flatMap((run, index) =>
      elsewhere[index] == null
        ? []
        : [[run.id, executionClaim(run.metadata), elsewhere[index] === 'unreadable']]
    ),
    lost: runs.flatMap((run, index) => {
      const owner = lost[index];
      return owner == null
        ? []
        : [[run.id, executionClaim(run.metadata), owner.start?.requestId ?? null]];
    }),
    // The digest only detects change, and the item's commands are fixed for an install. The
    // observer lease moves between processes (CLI and server) on the install's trigger host,
    // so a fixed host fact keeps a change of holder from reading as a change.
    noWaker: await installNoWakerItems(store, 'wakes_none'),
    unread: await unreadTriggerFiles(),
    overdueClock: await installOverdueClockItems(store, now),
    // Read without this process's environment, which another holder of the lease may not share.
    // A watcher records what its own environment names, and that is read here.
    events: await eventSourceReports({}),
    // Which processes, and nothing a repeated search may write differently: not when it ran, nor
    // `startedAt`, which on Linux comes from the boot time each searching process reads. Sorted,
    // since neither the process table nor the run query promises an order.
    leftovers: {
      processes: left
        .flatMap(({ run, processes }) =>
          processes.map(({ pid, start }) => `${run.id} ${String(pid)} ${start}`)
        )
        .sort(),
      failure: failure?.reason ?? null,
    },
  };
  return createHash('sha256').update(JSON.stringify(observation)).digest('hex');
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
