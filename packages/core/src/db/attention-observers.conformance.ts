/**
 * Conformance for the host attention observer's lease on the SQL stores, run by the SQLite and
 * PostgreSQL integration tests: one holder per host however takes race, another takes over
 * only after a release or a lapse, and a recorded observation advances the attention sequence
 * only when it changed and only from the holder.
 */
import { expect, test } from 'bun:test';
import { ATTENTION_SEQUENCE_READ_SQL } from './adapters/attention-sequence-sql';
import {
  recordAttentionObservation,
  releaseAttentionObserverLease,
  takeAttentionObserverLease,
} from './attention-observers';
import type { Harness } from './item-asks.conformance';

const LEASE_MS = 60_000;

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
      const taken = await Promise.all(
        ['a', 'b', 'c'].map(holder =>
          takeAttentionObserverLease({ hostId: 'host-1', holder, leaseMs: LEASE_MS })
        )
      );
      expect(taken.filter(Boolean)).toHaveLength(1);
      expect(
        await takeAttentionObserverLease({ hostId: 'host-2', holder: 'b', leaseMs: LEASE_MS })
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });

  test('a live lease stands; the holder renews it, and another takes it after a release or a lapse', async () => {
    const harness = await makeHarness();
    try {
      const a = { hostId: 'host-1', holder: 'a' };
      const b = { hostId: 'host-1', holder: 'b' };
      expect(await takeAttentionObserverLease({ ...a, leaseMs: LEASE_MS })).toBe(true);
      expect(await takeAttentionObserverLease({ ...b, leaseMs: LEASE_MS })).toBe(false);
      expect(await takeAttentionObserverLease({ ...a, leaseMs: LEASE_MS })).toBe(true);
      // Only the holder's release ends the lease.
      await releaseAttentionObserverLease(b);
      expect(await takeAttentionObserverLease({ ...b, leaseMs: LEASE_MS })).toBe(false);
      await releaseAttentionObserverLease(a);
      expect(await takeAttentionObserverLease({ ...b, leaseMs: 1 })).toBe(true);
      await Bun.sleep(10);
      expect(await takeAttentionObserverLease({ ...a, leaseMs: LEASE_MS })).toBe(true);
    } finally {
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
