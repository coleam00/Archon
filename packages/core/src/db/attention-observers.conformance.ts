/**
 * Conformance for the host attention observer's lease on the SQL stores, run by the SQLite and
 * PostgreSQL integration tests: one holder per host however takes race, another takes over
 * only after a release, a lapse, or once the holder's process is gone, and a recorded observation advances the attention sequence
 * only when it changed and only from the holder.
 */
import { expect, test } from 'bun:test';
import { hostname } from 'node:os';
import { isPidProvablyGone } from '@archon/paths/process-owner';
import { holdAttentionObserver } from '../services/attention-observer';
import { ATTENTION_SEQUENCE_READ_SQL } from './adapters/attention-sequence-sql';
import {
  recordAttentionObservation,
  releaseAttentionObserverLease,
  takeAttentionObserverLease,
} from './attention-observers';
import type { Harness } from './item-asks.conformance';

const LEASE_MS = 60_000;
/** Above every platform's pid limit, so no process has it. */
const GONE_PID = 2_000_000_000;

async function sequence(harness: Harness): Promise<number> {
  const { rows } = await harness.db.query<{ value: string | number }>(
    ATTENTION_SEQUENCE_READ_SQL[harness.db.dialect]
  );
  return Number(rows[0]?.value);
}

export function describeSqlAttentionObserverConformance(makeHarness: () => Promise<Harness>): void {
  test('racing takes on one host leave one holder; another host has its own', async () => {
    const harness = await makeHarness();
    try {
      const holders = await Promise.all(
        ['a', 'b', 'c'].map(holder =>
          takeAttentionObserverLease({ hostId: 'host-1', holder, leaseMs: LEASE_MS })
        )
      );
      // Every take answers with the one holder that won.
      expect(new Set(holders).size).toBe(1);
      expect(
        await takeAttentionObserverLease({ hostId: 'host-2', holder: 'b', leaseMs: LEASE_MS })
      ).toBe('b');
    } finally {
      await harness.close();
    }
  });

  test('a live lease stands; the holder renews it, and another takes it after a release, a lapse, or by name', async () => {
    const harness = await makeHarness();
    try {
      const a = { hostId: 'host-1', holder: 'a' };
      const b = { hostId: 'host-1', holder: 'b' };
      const take = (lease: typeof a, leaseMs = LEASE_MS, takeOverFrom?: string) =>
        takeAttentionObserverLease({ ...lease, leaseMs, takeOverFrom });
      expect(await take(a)).toBe('a');
      expect(await take(b)).toBe('a');
      expect(await take(a)).toBe('a');
      // Only the holder's release ends the lease.
      await releaseAttentionObserverLease(b);
      expect(await take(b)).toBe('a');
      await releaseAttentionObserverLease(a);
      expect(await take(b, 1)).toBe('b');
      await Bun.sleep(10);
      expect(await take(a)).toBe('a');
      // A live lease is taken over only from the holder it names.
      expect(await take(b, LEASE_MS, 'someone-else')).toBe('a');
      expect(await take(b, LEASE_MS, 'a')).toBe('b');
    } finally {
      await harness.close();
    }
  });

  test('a holder whose process exited before its release committed is taken over within a cadence', async () => {
    const harness = await makeHarness();
    // A pid no process has: the holder of a waiter that exited or was killed.
    const goneHolder = `${hostname()}:${String(GONE_PID)}:holder`;
    expect(isPidProvablyGone(GONE_PID)).toBe(true);
    await takeAttentionObserverLease({ hostId: 'host-1', holder: goneHolder, leaseMs: LEASE_MS });
    let probes = 0;
    const stop = holdAttentionObserver({
      store: harness.store,
      holder: `${hostname()}:${String(process.pid)}:live`,
      hostId: async () => 'host-1',
      observe: async () => {
        probes += 1;
        return 'seen';
      },
      cadenceMs: 50,
    });
    try {
      for (const deadline = Date.now() + 500; probes === 0 && Date.now() < deadline; )
        await Bun.sleep(5);
      expect(probes).toBeGreaterThan(0);
    } finally {
      stop();
      await Bun.sleep(20);
      await harness.close();
    }
  });

  test('an observation advances the sequence once per change, and only from the holder', async () => {
    const harness = await makeHarness();
    try {
      const a = { hostId: 'host-1', holder: 'a' };
      const b = { hostId: 'host-1', holder: 'b' };
      await takeAttentionObserverLease({ ...a, leaseMs: LEASE_MS });
      const before = await sequence(harness);
      expect(await recordAttentionObservation({ ...a, observed: 'one' })).toBe(true);
      expect(await recordAttentionObservation({ ...a, observed: 'one' })).toBe(false);
      expect(await sequence(harness)).toBe(before + 1);
      expect(await recordAttentionObservation({ ...b, observed: 'two' })).toBe(false);
      expect(await sequence(harness)).toBe(before + 1);
      // A new holder that sees what the last one saw wakes nobody.
      await releaseAttentionObserverLease(a);
      await takeAttentionObserverLease({ ...b, leaseMs: LEASE_MS });
      expect(await recordAttentionObservation({ ...b, observed: 'one' })).toBe(false);
      expect(await recordAttentionObservation({ ...b, observed: 'two' })).toBe(true);
      expect(await sequence(harness)).toBe(before + 2);
    } finally {
      await harness.close();
    }
  });
}
