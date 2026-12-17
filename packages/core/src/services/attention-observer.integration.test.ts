// @archon-test-isolated
/**
 * The host's attention observer over a scratch home's SQLite database, with the probe
 * injected: a change moves the attention sequence within one cadence and an unchanged result
 * never does, two contenders on one host leave one probing, and a stop hands the lease on.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';

const home = await mkdtemp(join(tmpdir(), 'attention-observer-'));
process.env.ARCHON_HOME = home;
delete process.env.DATABASE_URL;
const { closeDatabase, getDatabase } = await import('../db/connection');
const { ATTENTION_SEQUENCE_READ_SQL } = await import('../db/adapters/attention-sequence-sql');
const { createWorkflowStore } = await import('../workflows/store-adapter');
const { holdAttentionObserver } = await import('./attention-observer');

afterAll(async () => {
  await closeDatabase();
  await removeTempTree(home);
});

const CADENCE_MS = 50;
/** A cadence and the slack a loaded machine needs around it. */
const WITHIN_CADENCE_MS = CADENCE_MS + 450;

async function sequence(): Promise<number> {
  const db = getDatabase();
  const { rows } = await db.query<{ value: string | number }>(
    ATTENTION_SEQUENCE_READ_SQL[db.dialect]
  );
  return Number(rows[0]?.value);
}

/** Resolves once `check` holds, or fails after `ms`. */
async function within(ms: number, check: () => boolean | Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(5))
    if (await check()) return;
  throw new Error(`not within ${String(ms)} ms`);
}

test('a changed observation moves the sequence within a cadence; an unchanged one never does', async () => {
  let observed = 'quiet';
  const before = await sequence();
  const stop = holdAttentionObserver({
    store: createWorkflowStore(),
    hostId: async () => 'host-change',
    observe: async () => observed,
    cadenceMs: CADENCE_MS,
  });
  try {
    // The host's first record is a change from nothing.
    await within(WITHIN_CADENCE_MS, async () => (await sequence()) === before + 1);
    await Bun.sleep(CADENCE_MS * 6);
    expect(await sequence()).toBe(before + 1);
    observed = 'owner gone';
    await within(WITHIN_CADENCE_MS, async () => (await sequence()) === before + 2);
  } finally {
    await stop();
  }
});

test('two contenders on one host leave one probing; a stop hands the lease to the other', async () => {
  const probes = { a: 0, b: 0 };
  const contend = (holder: 'a' | 'b') =>
    holdAttentionObserver({
      store: createWorkflowStore(),
      holder,
      hostId: async () => 'host-contended',
      observe: async () => {
        probes[holder] += 1;
        return 'same';
      },
      cadenceMs: CADENCE_MS,
    });
  const stops = { a: contend('a'), b: contend('b') };
  try {
    await within(WITHIN_CADENCE_MS, () => probes.a + probes.b > 0);
    await Bun.sleep(CADENCE_MS * 4);
    const [holding, waiting] = probes.a > 0 ? (['a', 'b'] as const) : (['b', 'a'] as const);
    expect(probes[waiting]).toBe(0);
    await stops[holding]();
    await within(WITHIN_CADENCE_MS, () => probes[waiting] > 0);
  } finally {
    await stops.a();
    await stops.b();
  }
});
