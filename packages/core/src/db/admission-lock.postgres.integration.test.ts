// @archon-test-isolated
/**
 * How long each kind of admission holds the install-wide admission lock (`ADMISSION_LOCK_KEY`)
 * on a real PostgreSQL server, and how many statements it sends while it does. Every admission
 * on every machine of an install waits behind that lock, so each statement under it costs every
 * machine the database's round trip.
 *
 * `pg`'s client is wrapped: each statement can wait an injected round trip before it is sent,
 * and the statements from a client's first admission lock to its COMMIT or ROLLBACK are counted
 * with the bytes of the rows they return. The first block asserts the statement bounds at no
 * injected latency. The second prints the hold per admission at the round trip
 * ARCHON_ADMISSION_LOCK_RTT_MS names (40 for a database across a region).
 *
 * Opt-in via ARCHON_TEST_PG_URL (postgres://user:pass@host:port/db). Each block creates and
 * drops its own scratch database; the database named in the URL is only used to reach the server.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Pool } from 'pg';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';
import type { IWorkflowStore } from '@archon/workflows/store';
import { makeSqlConformanceHarness } from './workflow-store.conformance-harness';
import { PostgresAdapter, postgresDialect } from './adapters/postgres';
import { ADMISSION_LOCK_KEY } from './resource-slots';
import * as configFile from '../config/config-file';

const baseUrl = process.env.ARCHON_TEST_PG_URL;

interface Hold {
  /** Statements sent after the lock was granted, the COMMIT or ROLLBACK included. */
  statements: number;
  ms: number;
  /** JSON bytes of the rows those statements returned. */
  bytes: number;
}

interface Measured {
  holds: Hold[];
  /** Pool connections taken while a lock was held. */
  connects: number;
  /** Config file reads made while a lock was held. */
  configReads: number;
}

/** Wraps `pg`'s client for the life of a describe block (`install`), and measures one action. */
function lockMeter() {
  let rttMs = 0;
  const open = new Map<object, Hold & { started: number }>();
  let measuring: Measured | undefined;
  const lockStatement = new RegExp(`pg_advisory_xact_lock(_shared)?\\(${ADMISSION_LOCK_KEY}\\)`);
  const original = Client.prototype.query;
  const wait = (): Promise<void> =>
    rttMs > 0 ? new Promise(resolve => setTimeout(resolve, rttMs)) : Promise.resolve();
  const observe = (client: object, text: string, rows: unknown): void => {
    const hold = open.get(client);
    if (hold) {
      hold.statements += 1;
      hold.bytes += rows === undefined ? 0 : JSON.stringify(rows).length;
      if (text === 'COMMIT' || text === 'ROLLBACK') {
        open.delete(client);
        measuring?.holds.push({
          statements: hold.statements,
          ms: Math.round(performance.now() - hold.started),
          bytes: hold.bytes,
        });
      }
    } else if (lockStatement.test(text)) {
      open.set(client, { statements: 0, bytes: 0, ms: 0, started: performance.now() });
    }
  };
  function query(this: object, ...args: unknown[]): unknown {
    const first = args[0];
    const text =
      typeof first === 'string' ? first : String((first as { text?: string } | null)?.text ?? '');
    const last = args.at(-1);
    if (typeof last === 'function') {
      // The pool's own `query` passes a callback.
      void wait().then(() =>
        original.apply(this, [
          ...args.slice(0, -1),
          (error: unknown, result: { rows?: unknown } | undefined) => {
            if (!error) observe(this, text, result?.rows);
            (last as (error: unknown, result: unknown) => void)(error, result);
          },
        ] as never)
      );
      return undefined;
    }
    return wait().then(async () => {
      // The promise form: the callback form returned above.
      const result = await (original.apply(this, args as never) as unknown as Promise<{
        rows?: unknown;
      }>);
      observe(this, text, result.rows);
      return result;
    });
  }
  const connect = Pool.prototype.connect;
  return {
    install(): void {
      Client.prototype.query = query as typeof Client.prototype.query;
      Pool.prototype.connect = function (this: Pool, ...args: unknown[]) {
        if (measuring && open.size > 0) measuring.connects += 1;
        return connect.apply(this, args as never);
      } as typeof Pool.prototype.connect;
      spyOn(configFile, 'readConfigFileAt').mockImplementation(((
        ...args: Parameters<typeof configFile.readConfigFileAt>
      ) => {
        if (measuring && open.size > 0) measuring.configReads += 1;
        return readConfigFileAt(...args);
      }) as typeof configFile.readConfigFileAt);
    },
    uninstall(): void {
      Client.prototype.query = original;
      Pool.prototype.connect = connect;
    },
    setRtt(ms: number): void {
      rttMs = ms;
    },
    async measure(action: () => Promise<unknown>): Promise<Measured> {
      const measured: Measured = { holds: [], connects: 0, configReads: 0 };
      measuring = measured;
      try {
        await action();
      } finally {
        measuring = undefined;
      }
      return measured;
    },
  };
}

const readConfigFileAt = configFile.readConfigFileAt;

interface Scenario {
  name: string;
  /**
   * The statements the admission may send while it holds the lock, against the live runs
   * `seedBackground` writes. A drain over a second resource adds that slot's own rows only.
   */
  statements: number;
  /** Untimed setup; returns the admission to measure. */
  prepare(): Promise<() => Promise<unknown>>;
}

/** The admissions an install makes, each set up beside the same background of live runs. */
function scenarios(
  store: IWorkflowStore,
  db: PostgresAdapter,
  setRunLimit: (runs: number | undefined) => Promise<void>
): Scenario[] {
  const { launch, start } = resourceStartFixtures(
    CONFORMANCE_CODEBASE_ID,
    CONFORMANCE_CONVERSATION_ID
  );
  const resourceStart = (resource: string, capacity = 50, hostId = 'host') => ({
    ...start('queue', hostId, capacity),
    resource,
  });
  const setStatus = (id: string, status: string) =>
    db.query('UPDATE remote_agent_workflow_runs SET status = $2 WHERE id = $1', [id, status]);
  const hand = (extra: { item_key?: string; parent_run_id?: string } = {}) =>
    store.createWorkflowRun({
      workflow_name: 'measured',
      user_message: '',
      codebase_id: CONFORMANCE_CODEBASE_ID,
      ...extra,
    });
  return [
    {
      name: 'claim, shared (no item, no limit, mutates_checkout: false)',
      statements: 6,
      prepare: async () => {
        await setRunLimit(undefined);
        const run = await hand();
        return () => store.claimPendingWorkflowRun(run.id, undefined, { mutatesCheckout: false });
      },
    },
    {
      name: 'claim, exclusive (item, checkout, run limit)',
      statements: 16,
      prepare: async () => {
        await setRunLimit(1000);
        const run = await hand({ item_key: `item-${randomUUID()}` });
        return () => store.claimPendingWorkflowRun(run.id, `/claims/${run.id}`);
      },
    },
    {
      name: 'bound start, no run limit',
      statements: 20,
      prepare: async () => {
        await setRunLimit(undefined);
        return () => store.admitResourceStart(resourceStart('measured'));
      },
    },
    {
      name: 'bound start, run limit',
      statements: 22,
      prepare: async () => {
        await setRunLimit(1000);
        return () => store.admitResourceStart(resourceStart('measured'));
      },
    },
    {
      name: 'drain, 2 resources queued for the host, run limit',
      statements: 25,
      prepare: async () => {
        await setRunLimit(1000);
        const holders: string[] = [];
        for (const resource of ['drain-a', 'drain-b']) {
          // A host of its own: the start left queued would be ahead of the later scenarios'.
          const first = resourceStart(resource, 1, 'drain-host');
          await store.admitResourceStart(first);
          holders.push(first.launch.run.id);
          await store.admitResourceStart(resourceStart(resource, 1, 'drain-host'));
        }
        for (const id of holders) await setStatus(id, 'completed');
        return () => store.drainResourceStarts({ resource: 'drain-a', hostId: 'drain-host' });
      },
    },
    {
      name: 'hand start into a slot (admitPendingRun)',
      statements: 16,
      prepare: async () => {
        await setRunLimit(undefined);
        const prepared = launch();
        await store.createWorkflowRun({
          id: prepared.run.id,
          workflow_name: prepared.run.workflow_name,
          user_message: '',
          codebase_id: CONFORMANCE_CODEBASE_ID,
        });
        return () =>
          store.admitPendingRun({ resource: 'measured', capacity: 50, launch: prepared });
      },
    },
    {
      name: 'resume of a failed run, run limit',
      statements: 23,
      prepare: async () => {
        await setRunLimit(1000);
        const intent = resourceStart('measured');
        await store.admitResourceStart(intent);
        await setStatus(intent.launch.run.id, 'failed');
        return () => store.resumeWorkflowRun(intent.launch.run.id);
      },
    },
    {
      name: 'hold set',
      statements: 5,
      prepare: async () => {
        await setRunLimit(undefined);
        return () =>
          store.setHold({ target: { scope: 'install' }, setBy: 'measure', reason: null });
      },
    },
    {
      name: 'hold withdraw',
      statements: 6,
      prepare: async () => {
        await setRunLimit(undefined);
        await store.setHold({ target: { scope: 'install' }, setBy: 'measure', reason: null });
        return () => store.withdrawHold({ scope: 'install' });
      },
    },
    {
      name: 'sub-run creation, run limit',
      statements: 6,
      prepare: async () => {
        await setRunLimit(1000);
        const parent = await hand();
        await store.claimPendingWorkflowRun(parent.id, `/parents/${parent.id}`);
        return () => hand({ parent_run_id: parent.id });
      },
    },
    {
      name: 'run-limit report (getRunLimit; not an admission)',
      statements: 15,
      prepare: async () => {
        await setRunLimit(1000);
        return () => store.getRunLimit();
      },
    },
  ];
}

/** Live runs beside every measured admission: running and paused, on two resources. */
async function seedBackground(store: IWorkflowStore, db: PostgresAdapter): Promise<void> {
  const { start } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
  const notes = 'x'.repeat(2000);
  for (let i = 0; i < 20; i += 1) {
    const intent = { ...start('queue', 'background', 50), resource: i % 2 ? 'bg-a' : 'bg-b' };
    await store.admitResourceStart(intent);
    await db.query(
      `UPDATE remote_agent_workflow_runs SET status = $2,
         metadata = metadata || jsonb_build_object('notes', $3::text) WHERE id = $1`,
      [intent.launch.run.id, i % 4 === 0 ? 'paused' : 'running', notes]
    );
  }
}

async function withScratch(
  body: (context: {
    store: IWorkflowStore;
    db: PostgresAdapter;
    setRunLimit: (runs: number | undefined) => Promise<void>;
  }) => Promise<void>
): Promise<void> {
  const admin = new Pool({ connectionString: baseUrl });
  const name = `archon_admission_lock_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE DATABASE "${name}"`);
  const url = new URL(baseUrl!);
  url.pathname = `/${name}`;
  const db = new PostgresAdapter(url.toString());
  const previousHome = process.env.ARCHON_HOME;
  const home = await mkdtemp(join(tmpdir(), 'archon-admission-lock-'));
  process.env.ARCHON_HOME = home;
  const setRunLimit = (runs: number | undefined) =>
    writeFile(
      join(home, 'config.yaml'),
      runs === undefined ? '{}\n' : `concurrency:\n  runs: ${String(runs)}\n`
    );
  try {
    const harness = await makeSqlConformanceHarness(db, postgresDialect, 'postgresql', () =>
      db.close()
    );
    try {
      await setRunLimit(undefined);
      await seedBackground(harness.store, db);
      await body({ store: harness.store, db, setRunLimit });
    } finally {
      await harness.close();
    }
  } finally {
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
    await removeTempTree(home);
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

describe.skipIf(!baseUrl)('admission lock hold, no injected latency', () => {
  const meter = lockMeter();
  beforeAll(() => meter.install());
  afterAll(() => meter.uninstall());

  test('each admission stays within its statements under the lock', async () => {
    await withScratch(async ({ store, db, setRunLimit }) => {
      const rows: Record<string, unknown>[] = [];
      const offenders: string[] = [];
      for (const scenario of scenarios(store, db, setRunLimit)) {
        const action = await scenario.prepare();
        const measured = await meter.measure(action);
        const statements = measured.holds.reduce((sum, hold) => sum + hold.statements, 0);
        rows.push({
          admission: scenario.name,
          transactions: measured.holds.length,
          statements,
          bound: scenario.statements,
          bytes: measured.holds.reduce((sum, hold) => sum + hold.bytes, 0),
          connects: measured.connects,
          configReads: measured.configReads,
        });
        // One transaction under the lock, within its statements. A second pooled connection
        // while the lock is held can wait for one the lock's waiters hold, and a config read is
        // file I/O the lock waits behind.
        if (
          measured.holds.length !== 1 ||
          statements > scenario.statements ||
          measured.connects > 0 ||
          measured.configReads > 0
        )
          offenders.push(scenario.name);
      }
      console.table(rows);
      expect(offenders).toEqual([]);
    });
  }, 60_000);
});

const rttMs = Number(process.env.ARCHON_ADMISSION_LOCK_RTT_MS ?? 0);
// A measurement, not a check: run it by hand with ARCHON_ADMISSION_LOCK_RTT_MS=40.
describe.skipIf(!baseUrl || !rttMs)('admission lock hold, injected round trip', () => {
  const meter = lockMeter();
  beforeAll(() => meter.install());
  afterAll(() => meter.uninstall());

  test('prints the hold of each admission', async () => {
    await withScratch(async ({ store, db, setRunLimit }) => {
      const rows: Record<string, unknown>[] = [];
      for (const scenario of scenarios(store, db, setRunLimit)) {
        const action = await scenario.prepare();
        meter.setRtt(rttMs);
        const measured = await meter.measure(action);
        meter.setRtt(0);
        rows.push({
          admission: scenario.name,
          transactions: measured.holds.length,
          'hold ms': measured.holds.reduce((sum, hold) => sum + hold.ms, 0),
          statements: measured.holds.reduce((sum, hold) => sum + hold.statements, 0),
          bytes: measured.holds.reduce((sum, hold) => sum + hold.bytes, 0),
        });
      }
      console.table(rows);
    });
  }, 300_000);
});
