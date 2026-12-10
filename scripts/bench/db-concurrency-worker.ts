/**
 * One simulated run for `db-concurrency.ts`. The parent spawns it with the database already
 * chosen through ARCHON_HOME (SQLite) or DATABASE_URL (PostgreSQL), and talks to it over IPC:
 * the worker prepares its rows, says `ready`, waits for `go`, drives the load until the
 * window ends, and sends back its raw samples. With ARCHON_BENCH_SETUP=1 it only opens the
 * database, so the schema is created once before the workers race to open it.
 *
 * A worker whose config names `waiters` is not a simulated run: it holds one slot of a cap of
 * one and keeps that many runs waiting behind it, polling as the engine does, and reports
 * the write transactions they opened during the window.
 */
import type { IDatabase } from '@archon/core/db/adapters/types';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { PostgresAdapter } from '@archon/core/db/adapters/postgres';
import { isSqliteBusy } from '@archon/core/db/adapters/sqlite-busy';
import { getDatabase } from '@archon/core/db/connection';
import { persistWorkflowEvent } from '@archon/core/db/workflow-events';
import { tryAdmitProviderAttempt } from '@archon/core/db/provider-attempts';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
// Not a package export: the bench drives the engine's own wait for a hand start.
import { holdWorkflowResource } from '../../packages/workflows/src/resource-hold';

type HoldArgs = Parameters<typeof holdWorkflowResource>;
type Launch = Parameters<ReturnType<typeof createWorkflowStore>['admitResourceStart']>[0]['launch'];
import {
  claimPendingWorkflowRun,
  createWorkflowRun,
  getWorkflowRunStatus,
} from '@archon/core/db/workflows';

export interface WorkerConfig {
  durationMs: number;
  /** Milliseconds between claim transactions. */
  txIntervalMs: number;
  /** Events written per second. */
  eventsPerSecond: number;
  /**
   * Set on the one worker that holds waiting runs: how many, and which wait they make.
   * `provider` polls `tryAdmitProviderAttempt` once a second, as provider admission does;
   * `resource` runs hand starts through `holdWorkflowResource`.
   */
  waiters?: { count: number; path: 'provider' | 'resource' };
}

export type ParentMessage = { type: 'go'; startAt: number };

export type WorkerMessage =
  | { type: 'ready' }
  | { type: 'result'; result: WorkerResult }
  | { type: 'error'; message: string };

export interface WorkerResult {
  /** Statements that failed SQLITE_BUSY, each one retried or rolled back by the adapter. */
  busyErrors: number;
  /** Transaction blocks run beyond the first, per withTransaction call. */
  txReruns: number;
  txLatenciesMs: number[];
  statusLatenciesMs: number[];
  eventsWritten: number;
  /** Operations that threw; the parent reports them and fails the run. */
  failures: string[];
  /** On the waiters' worker: transactions its waiting runs opened during the window. */
  waiterWriteTx?: number;
}

type TransactionQuery = Parameters<Parameters<IDatabase['withTransaction']>[0]>[0];

const STATUS_INTERVAL_MS = 500;

const counts = { busyErrors: 0, txCalls: 0, txBlocks: 0 };

/**
 * Count busy errors and transaction reruns from outside the adapters, so the same worker
 * measures any version of them. `execute` is private; every statement passes through it.
 */
function instrument(): void {
  const sqlite = SqliteAdapter.prototype as unknown as {
    execute: (this: SqliteAdapter, ...args: unknown[]) => Promise<unknown>;
  };
  const execute = sqlite.execute;
  sqlite.execute = async function (...args) {
    try {
      return await execute.apply(this, args);
    } catch (error) {
      if (isSqliteBusy(error)) counts.busyErrors++;
      throw error;
    }
  };
  // Each block entry past the first in one call is a rerun after a rollback.
  for (const proto of [SqliteAdapter.prototype, PostgresAdapter.prototype] as IDatabase[]) {
    const withTransaction = proto.withTransaction;
    proto.withTransaction = function <T>(
      this: IDatabase,
      fn: (query: TransactionQuery) => Promise<T>,
      options?: Parameters<IDatabase['withTransaction']>[1]
    ): Promise<T> {
      counts.txCalls++;
      return withTransaction.call<
        IDatabase,
        Parameters<typeof proto.withTransaction<T>>,
        Promise<T>
      >(
        this,
        query => {
          counts.txBlocks++;
          return fn(query);
        },
        options
      );
    };
  }
}

function send(message: WorkerMessage): void {
  process.send?.(message);
}

function waitForGo(): Promise<number> {
  return new Promise(resolve => {
    process.on('message', (message: ParentMessage) => {
      if (message.type === 'go') resolve(message.startAt);
    });
  });
}

/** Run `op` every `intervalMs` until `endAt`; a slow op delays the next, as a real poll does. */
async function every(intervalMs: number, endAt: number, op: () => Promise<void>): Promise<void> {
  let next = Date.now();
  while (next < endAt) {
    await op();
    next += intervalMs;
    const wait = next - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    else next = Date.now();
  }
}

async function timed(samples: number[], failures: string[], op: () => Promise<unknown>) {
  const started = performance.now();
  try {
    await op();
    samples.push(performance.now() - started);
  } catch (error) {
    failures.push((error as Error).message);
  }
}

function emptyResult(): WorkerResult {
  return {
    busyErrors: 0,
    txReruns: 0,
    txLatenciesMs: [],
    statusLatenciesMs: [],
    eventsWritten: 0,
    failures: [],
  };
}

const WAIT_POLL_MS = 1000;

/** Hold the provider slot, then poll it as provider admission does until `endAt`. */
async function providerWaiters(count: number) {
  const slot = { provider: 'bench', capacity: 1 };
  await tryAdmitProviderAttempt({ ...slot, attemptId: 'bench-holder' });
  return {
    wait: (endAt: number) =>
      Promise.all(
        Array.from({ length: count }, (_, i) =>
          every(WAIT_POLL_MS, endAt, async () => {
            await tryAdmitProviderAttempt({ ...slot, attemptId: `bench-waiter-${String(i)}` });
          })
        )
      ),
    stop: async () => undefined,
  };
}

/** Hold the resource slot with one run, then wait `count` hand starts behind it. */
async function resourceWaiters(count: number) {
  const store = createWorkflowStore();
  const codebaseId = crypto.randomUUID();
  await getDatabase().query(
    "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'bench', '/bench')",
    [codebaseId]
  );
  const resource = { name: 'bench-pool', capacity: 1 };
  const launch = (id: string): Launch => ({
    version: 2,
    run: { id, workflow_name: 'bench', codebase_id: codebaseId, user_message: '', metadata: {} },
    execution: { cwd: `/bench/${id}`, conversationId: id, isolation: { kind: 'in-place' } },
  });
  await store.admitResourceStart({
    resource: resource.name,
    capacity: resource.capacity,
    hostId: 'bench',
    overlap: 'queue',
    launch: launch(crypto.randomUUID()),
  });
  const runs: HoldArgs[5][] = [];
  for (let i = 0; i < count; i++)
    runs.push(
      await store.createWorkflowRun({
        workflow_name: 'bench',
        user_message: '',
        codebase_id: codebaseId,
      })
    );
  const deps = { store } as unknown as HoldArgs[0];
  const platform = {
    sendMessage: async () => undefined,
    getPlatformType: () => 'cli',
  } as unknown as HoldArgs[1];
  const workflow = { name: 'bench', resource, mutates_checkout: false } as HoldArgs[4];
  return {
    // The wait ends on its own only when a slot frees; `stop` cancels the runs instead.
    wait: () =>
      Promise.all(
        runs.map(run =>
          holdWorkflowResource(deps, platform, run.id, `/bench/${run.id}`, workflow, run, false)
        )
      ),
    stop: async () => {
      for (const run of runs) await store.cancelWorkflowRun(run.id);
    },
  };
}

async function runWaiters(
  config: WorkerConfig,
  waiters: NonNullable<WorkerConfig['waiters']>
): Promise<WorkerResult> {
  getDatabase();
  const held = await (waiters.path === 'provider'
    ? providerWaiters(waiters.count)
    : resourceWaiters(waiters.count));
  send({ type: 'ready' });
  const startAt = await waitForGo();
  await Bun.sleep(Math.max(0, startAt - Date.now()));
  const endAt = startAt + config.durationMs;
  counts.busyErrors = 0;
  counts.txCalls = 0;
  const waiting = held.wait(endAt);
  await Bun.sleep(Math.max(0, endAt - Date.now()));
  const result = { ...emptyResult(), waiterWriteTx: counts.txCalls };
  await held.stop();
  await waiting;
  result.busyErrors = counts.busyErrors;
  return result;
}

async function run(config: WorkerConfig): Promise<WorkerResult> {
  getDatabase();
  // The run whose events and status the load writes and reads, running as a real one is.
  const main = await createWorkflowRun({ workflow_name: 'bench', user_message: 'bench' });
  await claimPendingWorkflowRun(main.id);
  // One pending run per claim the window can make, created before it starts.
  const claims = Math.ceil(config.durationMs / config.txIntervalMs) + 2;
  const pending: string[] = [];
  for (let i = 0; i < claims; i++)
    pending.push((await createWorkflowRun({ workflow_name: 'bench', user_message: 'bench' })).id);

  send({ type: 'ready' });
  const startAt = await waitForGo();
  await Bun.sleep(Math.max(0, startAt - Date.now()));
  const endAt = startAt + config.durationMs;
  counts.busyErrors = 0;
  counts.txCalls = 0;
  counts.txBlocks = 0;

  const result = emptyResult();

  // Events are written without waiting, as a provider stream writes them; the adapter
  // queues them. Only those committed inside the window count.
  const inFlight = new Set<Promise<void>>();
  let seq = 0;
  const events = every(1000 / config.eventsPerSecond, endAt, async () => {
    const write = persistWorkflowEvent({
      workflow_run_id: main.id,
      event_type: 'provider_event',
      step_name: 'bench',
      data: { attemptId: 'bench', seq: seq++, event: { type: 'heartbeat' } },
    }).then(
      () => {
        if (Date.now() <= endAt) result.eventsWritten++;
      },
      (error: unknown) => {
        result.failures.push((error as Error).message);
      }
    );
    inFlight.add(write);
    void write.finally(() => inFlight.delete(write));
  });

  const claimsLoop = every(config.txIntervalMs, endAt, async () => {
    const id = pending.shift();
    if (id === undefined) return;
    await timed(result.txLatenciesMs, result.failures, () => claimPendingWorkflowRun(id));
  });

  const statusLoop = every(STATUS_INTERVAL_MS, endAt, () =>
    timed(result.statusLatenciesMs, result.failures, () => getWorkflowRunStatus(main.id))
  );

  await Promise.all([events, claimsLoop, statusLoop]);
  await Promise.all(inFlight);
  result.busyErrors = counts.busyErrors;
  result.txReruns = counts.txBlocks - counts.txCalls;
  return result;
}

if (import.meta.main) {
  // The parent disconnects once it has the result, or it is gone and nothing will collect it.
  process.on('disconnect', () => process.exit(0));
  if (process.env.ARCHON_BENCH_SETUP === '1') {
    await getDatabase().close();
  } else {
    instrument();
    const config = JSON.parse(process.env.ARCHON_BENCH_CONFIG ?? '') as WorkerConfig;
    try {
      const result = config.waiters ? await runWaiters(config, config.waiters) : await run(config);
      send({ type: 'result', result });
    } catch (error) {
      send({ type: 'error', message: (error as Error).stack ?? String(error) });
    }
  }
}
