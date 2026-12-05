/**
 * One simulated run for `db-concurrency.ts`. The parent spawns it with the database already
 * chosen through ARCHON_HOME (SQLite) or DATABASE_URL (PostgreSQL), and talks to it over IPC:
 * the worker prepares its rows, says `ready`, waits for `go`, drives the load until the
 * window ends, and sends back its raw samples. With ARCHON_BENCH_SETUP=1 it only opens the
 * database, so the schema is created once before the workers race to open it.
 */
import type { IDatabase } from '@archon/core/db/adapters/types';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { PostgresAdapter } from '@archon/core/db/adapters/postgres';
import { isSqliteBusy } from '@archon/core/db/adapters/sqlite-busy';
import { getDatabase } from '@archon/core/db/connection';
import { persistWorkflowEvent } from '@archon/core/db/workflow-events';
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

  const result: WorkerResult = {
    busyErrors: 0,
    txReruns: 0,
    txLatenciesMs: [],
    statusLatenciesMs: [],
    eventsWritten: 0,
    failures: [],
  };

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
      send({ type: 'result', result: await run(config) });
    } catch (error) {
      send({ type: 'error', message: (error as Error).stack ?? String(error) });
    }
  }
}
