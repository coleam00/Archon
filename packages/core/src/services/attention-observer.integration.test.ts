// @archon-test-isolated
/**
 * The host's attention observer over a scratch home's SQLite database. With the probe injected:
 * a change moves the attention sequence within one cadence and an unchanged result never does,
 * two contenders on one host leave one probing, and a stop hands the lease on. With the real
 * probe: a process an ended run left moves it once it has stayed and when it is gone, a start's
 * preparer moves it once when it dies, and so does a host this install stops draining.
 */
import { afterAll, expect, setSystemTime, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { processTableSupported, readOwnProcesses } from '@archon/paths/process-table';
import { removeTempTree } from '@archon/paths/test-utils';
import { getTriggerHostPath } from '@archon/paths/archon-paths';
import { listAttentionQueue } from '@archon/workflows/attention-queue';

const home = await mkdtemp(join(tmpdir(), 'attention-observer-'));
process.env.ARCHON_HOME = home;
delete process.env.DATABASE_URL;
process.env.ARCHON_TRIGGER_HOST = '';
const { closeDatabase, getDatabase } = await import('../db/connection');
const { ATTENTION_SEQUENCE_READ_SQL } = await import('../db/adapters/attention-sequence-sql');
const { attentionQueueSource } = await import('../operations/attention-queue');
const { createWorkflowStore } = await import('../workflows/store-adapter');
const { holdAttentionObserver, observeHostAttention } = await import('./attention-observer');
const { LEFTOVER_STAYS_MS, leftoverProcessesPath, searchLeftovers } = await import(
  './leftover-processes'
);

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
  'a process an ended run left moves the sequence once it has stayed and when it is gone; one that ends before, and a repeated search, do not',
  async () => {
    const store = createWorkflowStore();
    const run = await store.createWorkflowRun({ workflow_name: 'left', user_message: '' });
    await store.claimPendingWorkflowRun(run.id);
    await store.completeWorkflowRun(run.id, { duration_ms: 1 });
    // Not one of Apple's programs: macOS hides their environment, so no search finds them.
    const leave = () => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        env: { ...process.env, WORKFLOW_ID: run.id },
        stdio: 'ignore',
      });
      return { child, exited: once(child, 'exit') };
    };
    const stays = leave();
    const brief = leave();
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
      const found = await readFile(leftoverProcessesPath(), 'utf8');
      for (const { child } of [stays, brief]) expect(found).toContain(`"pid":${String(child.pid)}`);
      await Bun.sleep(CADENCE_MS * 6);
      brief.child.kill('SIGKILL');
      await brief.exited;
      await Bun.sleep(CADENCE_MS * 6);
      expect(await sequence()).toBe(before + 1);

      // No write and no search: the time alone.
      setSystemTime(Date.now() + 2 * LEFTOVER_STAYS_MS);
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

      stays.child.kill('SIGKILL');
      await stays.exited;
      await reaches(before + 3);
    } finally {
      setSystemTime();
      for (const { child } of [stays, brief]) child.kill('SIGKILL');
      await stop();
    }
  }
);

/** What attention lists of `kind`. */
async function listed(store: ReturnType<typeof createWorkflowStore>, kind: string) {
  const source = attentionQueueSource(store, {
    findLatestByCodebaseAndWorkingPath: async () => null,
    listActive: async () => [],
  });
  return (await listAttentionQueue(source)).filter(item => 'kind' in item && item.kind === kind);
}

/**
 * Hold the observer with its real probe, and run `happen`, which makes no database write: the
 * sequence moves once for the host's first record and once for what happened, and stays over
 * several cadences after each.
 */
async function movesOnceWhen(
  store: ReturnType<typeof createWorkflowStore>,
  hostId: string,
  happen: () => Promise<unknown>
): Promise<void> {
  const before = await sequence();
  const stop = holdAttentionObserver({ store, hostId: async () => hostId, cadenceMs: CADENCE_MS });
  const settlesAt = async (value: number): Promise<void> => {
    await within(WITHIN_REAL_PROBE_MS, async () => (await sequence()) === value);
    await Bun.sleep(CADENCE_MS * 6);
    expect(await sequence()).toBe(value);
  };
  try {
    await settlesAt(before + 1);
    await happen();
    await settlesAt(before + 2);
  } finally {
    await stop();
  }
}

test("a start's preparer moves the sequence once when it dies, and never while it lives", async () => {
  const store = createWorkflowStore();
  const userId = crypto.randomUUID();
  await getDatabase().query(
    "INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Test')",
    [userId]
  );
  const receiptId = crypto.randomUUID();
  await store.acceptStartReceipt({
    receipt: {
      id: receiptId,
      sourceInstanceId: 'source',
      deliveryId: null,
      contentDigest: receiptId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: 'build',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: userId,
        resource: 'preparing',
        capacity: 1,
        overlap: 'queue',
        launch: { cwd: home, workflowName: 'build', inputs: {}, isolation: { kind: 'in-place' } },
      },
    ],
  });
  const identity = { receiptId, bindingId: 'build', ownerId: crypto.randomUUID() };
  expect(await store.claimStartBindingPreparation(identity)).toBe(true);
  const preparer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  const exited = once(preparer, 'exit');
  /** An age in the observation would differ a minute later, and wake every waiter again. */
  const sameAMinuteLater = async (): Promise<void> => {
    const now = Date.now();
    const observed = await observeHostAttention(store, new Date(now));
    expect(await observeHostAttention(store, new Date(now + 60_000))).toBe(observed);
  };
  try {
    await getDatabase().query(
      'UPDATE remote_agent_start_receipt_bindings SET preparation_process = $2 WHERE receipt_id = $1',
      [receiptId, JSON.stringify({ host: hostname(), pid: preparer.pid, instance: 'x' })]
    );
    await movesOnceWhen(store, 'host-preparing', async () => {
      expect(await listed(store, 'preparation_lost')).toEqual([]);
      await sameAMinuteLater();
      preparer.kill('SIGKILL');
      await exited;
    });
    expect(await listed(store, 'preparation_lost')).toMatchObject([{ start: { receiptId } }]);
    await sameAMinuteLater();
  } finally {
    preparer.kill('SIGKILL');
  }
});

test('a host this install stops draining moves the sequence once, and its queued start is listed', async () => {
  const store = createWorkflowStore();
  const writeHosts = async (fileHostIds: string[]): Promise<void> => {
    // Put in place whole, so no probe reads it half written.
    const draft = join(home, 'trigger-host.draft');
    await writeFile(draft, JSON.stringify({ hostId: 'here', adoptedHostIds: [], fileHostIds }));
    await rename(draft, getTriggerHostPath());
  };
  await writeHosts(['elsewhere']);
  const codebaseId = crypto.randomUUID();
  await getDatabase().query(
    "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'test', $2)",
    [codebaseId, home]
  );
  // The first start takes the pool's one slot, and the second queues behind it.
  let queued = '';
  for (const hostId of ['here', 'elsewhere']) {
    queued = crypto.randomUUID();
    await store.admitResourceStart({
      resource: 'pool',
      capacity: 1,
      hostId,
      overlap: 'queue',
      launch: {
        version: 2,
        run: {
          id: queued,
          workflow_name: 'test',
          codebase_id: codebaseId,
          user_message: '',
          metadata: {},
        },
        execution: {
          cwd: join(home, queued),
          conversationId: queued,
          isolation: { kind: 'in-place' },
        },
      },
    });
  }
  await movesOnceWhen(store, 'host-draining', async () => {
    expect(await listed(store, 'undrained_start')).toEqual([]);
    await writeHosts([]);
  });
  expect(await listed(store, 'undrained_start')).toMatchObject([{ start: { requestId: queued } }]);
});
