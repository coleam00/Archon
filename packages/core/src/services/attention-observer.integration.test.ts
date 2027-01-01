// @archon-test-isolated
/**
 * The host's attention observer over a scratch home's SQLite database. With the probe injected:
 * a change moves the attention sequence within one cadence and an unchanged result never does,
 * two contenders on one host leave one probing, and a stop hands the lease on. With the real
 * probe: a process an ended run left moves it when a search finds it and when it is gone.
 */
import { afterAll, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processTableSupported, readOwnProcesses } from '@archon/paths/process-table';
import { removeTempTree } from '@archon/paths/test-utils';

const home = await mkdtemp(join(tmpdir(), 'attention-observer-'));
process.env.ARCHON_HOME = home;
delete process.env.DATABASE_URL;
const { closeDatabase, getDatabase } = await import('../db/connection');
const { ATTENTION_SEQUENCE_READ_SQL } = await import('../db/adapters/attention-sequence-sql');
const { createWorkflowStore } = await import('../workflows/store-adapter');
const { holdAttentionObserver } = await import('./attention-observer');
const { leftoverProcessesPath, searchLeftovers } = await import('./leftover-processes');

afterAll(async () => {
  await closeDatabase();
  await removeTempTree(home);
});

const CADENCE_MS = 50;
/** A cadence and the slack a loaded machine needs around it. */
const WITHIN_CADENCE_MS = CADENCE_MS + 450;
/** The same for the real probe, which reads files and the database. */
const WITHIN_REAL_PROBE_MS = 3000;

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

test.skipIf(!processTableSupported)(
  'a process an ended run left moves the sequence when a search finds it and when it is gone, and a repeated search does not',
  async () => {
    const store = createWorkflowStore();
    const run = await store.createWorkflowRun({ workflow_name: 'left', user_message: '' });
    await store.claimPendingWorkflowRun(run.id);
    await store.completeWorkflowRun(run.id, { duration_ms: 1 });
    // Not one of Apple's programs: macOS hides their environment, so no search finds them.
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      env: { ...process.env, WORKFLOW_ID: run.id },
      stdio: 'ignore',
    });
    const exited = once(child, 'exit');
    const before = await sequence();
    const stop = holdAttentionObserver({
      store,
      hostId: async () => 'host-leftovers',
      cadenceMs: CADENCE_MS,
    });
    const reaches = (value: number) =>
      within(WITHIN_REAL_PROBE_MS, async () => (await sequence()) === value);
    try {
      await reaches(before + 1);
      await searchLeftovers(store);
      await reaches(before + 2);

      // What may differ between two searches that find the same processes.
      const listing = await readFile(leftoverProcessesPath(), 'utf8');
      await searchLeftovers(store, () =>
        readOwnProcesses()
          .reverse()
          .map(entry => ({ ...entry, startedAt: '2027-01-01T00:00:00.000Z' }))
      );
      expect(await readFile(leftoverProcessesPath(), 'utf8')).not.toBe(listing);
      await Bun.sleep(CADENCE_MS * 6);
      expect(await sequence()).toBe(before + 2);

      child.kill('SIGKILL');
      await exited;
      await reaches(before + 3);
    } finally {
      child.kill('SIGKILL');
      await stop();
    }
  }
);
