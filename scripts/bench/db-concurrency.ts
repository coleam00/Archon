/**
 * Concurrent database load benchmark (#6706). Run by hand; no test suite or CI job runs it.
 *
 * Starts N `bun` processes against one scratch database. Each process is one simulated run
 * driving the real store calls through the real adapter:
 *   - claims a pending run (`claimPendingWorkflowRun`, a read-then-write transaction) every
 *     --tx-interval ms;
 *   - writes --events provider events per second (`persistWorkflowEvent`), without waiting
 *     on each, as a provider stream does;
 *   - reads its run's status (`getWorkflowRunStatus`) every 500 ms.
 * It reports busy errors (statements that failed SQLITE_BUSY), transaction reruns, p50/p99/max
 * latency of the claims and status reads, and events committed per second.
 *
 * With --waiters N, one more process holds the only slot of a cap of one and keeps N runs
 * waiting behind it for the whole window, and the report adds the write transactions those
 * waiting runs opened. --wait-path picks the wait: `provider` (a provider attempt behind a
 * provider cap) or `resource` (a hand start behind a workflow's `resource:`, through the
 * engine's own wait).
 *
 * Usage (from the repository root; --no-env-file keeps a .env DATABASE_URL out):
 *   bun --no-env-file run scripts/bench/db-concurrency.ts \
 *     [--processes 40] [--duration 15] [--tx-interval 1000] [--events 10] [--json]
 *     [--waiters 20] [--wait-path provider|resource]
 *   ... --postgres postgres://user@host:5432/postgres [--scratch-ok]
 *
 * SQLite (the default) runs on a file in a new temp directory. With --postgres, the script
 * creates a database named archon_bench_<random> on that server, runs there and drops it;
 * the URL's own database is never written. --scratch-ok instead runs in the URL's database,
 * for a scratch database you made yourself; it refuses the URL in DATABASE_URL. Temp files,
 * worker processes and the scratch database are removed on failure and Ctrl-C too.
 *
 * Numbers depend on the machine and the load is synthetic: compare runs made on one machine.
 * To compare two versions, copy this folder into a checkout of each and run it there.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { SQL, type Subprocess } from 'bun';
import type {
  ParentMessage,
  WorkerConfig,
  WorkerMessage,
  WorkerResult,
} from './db-concurrency-worker';

const WORKER = join(import.meta.dir, 'db-concurrency-worker.ts');

const { values: flags } = parseArgs({
  options: {
    processes: { type: 'string', default: '40' },
    duration: { type: 'string', default: '15' },
    'tx-interval': { type: 'string', default: '1000' },
    events: { type: 'string', default: '10' },
    postgres: { type: 'string' },
    'scratch-ok': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    waiters: { type: 'string', default: '0' },
    'wait-path': { type: 'string', default: 'provider' },
  },
});

function positive(name: string, value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number`);
  return n;
}

const processes = Math.floor(positive('processes', flags.processes));
const config: WorkerConfig = {
  durationMs: positive('duration', flags.duration) * 1000,
  txIntervalMs: positive('tx-interval', flags['tx-interval']),
  eventsPerSecond: positive('events', flags.events),
};

const waiterCount = Number(flags.waiters);
if (!Number.isInteger(waiterCount) || waiterCount < 0)
  throw new Error('--waiters must be a whole number');
const waitPath = flags['wait-path'];
if (waitPath !== 'provider' && waitPath !== 'resource')
  throw new Error('--wait-path must be provider or resource');
const waiters = waiterCount > 0 ? { count: waiterCount, path: waitPath } : undefined;

const children: Subprocess[] = [];
let tempDir: string | undefined;
let dropScratch: (() => Promise<void>) | undefined;

let cleaning: Promise<void> | undefined;

/** Kill the workers, drop the scratch database and remove the temp tree, once. */
function cleanup(): Promise<void> {
  cleaning ??= (async () => {
    for (const child of children) child.kill();
    await Promise.all(children.map(child => child.exited));
    if (dropScratch) await dropScratch();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  })();
  return cleaning;
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void cleanup().finally(() => process.exit(130));
  });
}

/** The env each worker gets: the scratch database and nothing inherited that names another. */
async function databaseEnv(): Promise<Record<string, string>> {
  tempDir = await mkdtemp(join(tmpdir(), 'archon-db-bench-'));
  // An empty DATABASE_URL selects SQLite and stops Bun's .env loading from restoring one.
  const env: Record<string, string> = { ARCHON_HOME: join(tempDir, 'home'), DATABASE_URL: '' };
  const url = flags.postgres;
  if (url === undefined) return env;

  if (flags['scratch-ok']) {
    if (process.env.DATABASE_URL && process.env.DATABASE_URL === url)
      throw new Error(
        'Refusing --scratch-ok on the URL in DATABASE_URL: that is a configured database'
      );
    return { ...env, DATABASE_URL: url };
  }
  const name = `archon_bench_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = new SQL(url);
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  dropScratch = async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.close();
  };
  const scratch = new URL(url);
  scratch.pathname = `/${name}`;
  return { ...env, DATABASE_URL: scratch.toString() };
}

function spawnWorker(
  env: Record<string, string>,
  onMessage?: (message: WorkerMessage) => void
): Subprocess {
  const child = Bun.spawn(['bun', '--no-env-file', WORKER], {
    // Not the repository: nothing there is read, and cwd is where Bun looks for a .env.
    cwd: tempDir,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', LOG_LEVEL: 'error', ...env },
    stdio: ['ignore', 'inherit', 'inherit'],
    // An open IPC channel keeps a child alive, so the setup worker gets none.
    ...(onMessage ? { ipc: (message: unknown) => onMessage(message as WorkerMessage) } : {}),
  });
  children.push(child);
  return child;
}

async function runWorkers(env: Record<string, string>): Promise<WorkerResult[]> {
  const setup = spawnWorker({ ...env, ARCHON_BENCH_SETUP: '1' });
  if ((await setup.exited) !== 0) throw new Error('The setup worker failed to open the database');

  const workerEnv = { ...env, ARCHON_BENCH_CONFIG: JSON.stringify(config) };
  const waiterEnv = { ...env, ARCHON_BENCH_CONFIG: JSON.stringify({ ...config, waiters }) };
  const total = processes + (waiters ? 1 : 0);
  const results: WorkerResult[] = [];
  let ready = 0;
  const allReady = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  // Settled by the first failure; a rejection nobody awaits yet must not end the process.
  allReady.promise.catch(() => undefined);
  done.promise.catch(() => undefined);
  const workers: Subprocess[] = [];
  for (let i = 0; i < total; i++) {
    let reported = false;
    const worker = spawnWorker(i < processes ? workerEnv : waiterEnv, message => {
      if (message.type === 'ready' && ++ready === total) allReady.resolve();
      if (message.type === 'error') done.reject(new Error(`A worker failed:\n${message.message}`));
      if (message.type === 'result') {
        reported = true;
        results.push(message.result);
        // The worker exits when the channel closes.
        worker.disconnect();
        if (results.length === total) done.resolve();
      }
    });
    workers.push(worker);
    // A worker that exits before sending its result stops the run instead of hanging it.
    void worker.exited.then(code => {
      if (reported) return;
      const error = new Error(`A worker exited with code ${String(code)} before reporting`);
      allReady.reject(error);
      done.reject(error);
    });
  }
  await allReady.promise;
  const go: ParentMessage = { type: 'go', startAt: Date.now() + 500 };
  for (const worker of workers) worker.send(go);
  await done.promise;
  await Promise.all(workers.map(worker => worker.exited));
  return results;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? NaN;
}

function latency(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    count: sorted.length,
    p50: round(percentile(sorted, 50)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted.at(-1) ?? Number.NaN),
  };
}

function summarize(results: WorkerResult[]) {
  const sum = (pick: (r: WorkerResult) => number) => results.reduce((n, r) => n + pick(r), 0);
  const commit = Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD'], { cwd: import.meta.dir });
  return {
    commit: commit.success ? commit.stdout.toString().trim() : null,
    database: flags.postgres === undefined ? 'sqlite' : 'postgresql',
    processes,
    durationSeconds: config.durationMs / 1000,
    txIntervalMs: config.txIntervalMs,
    eventsPerSecondPerProcess: config.eventsPerSecond,
    busyErrors: sum(r => r.busyErrors),
    txReruns: sum(r => r.txReruns),
    tx: latency(results.flatMap(r => r.txLatenciesMs)),
    statusRead: latency(results.flatMap(r => r.statusLatenciesMs)),
    eventsPerSecond: Math.round(sum(r => r.eventsWritten) / (config.durationMs / 1000)),
    waiters: waiters && {
      ...waiters,
      writeTx: sum(r => r.waiterWriteTx ?? 0),
      writeTxPerSecond:
        Math.round((sum(r => r.waiterWriteTx ?? 0) / (config.durationMs / 1000)) * 10) / 10,
    },
    failures: results.flatMap(r => r.failures),
  };
}

function printTable(s: ReturnType<typeof summarize>): void {
  const ms = (l: { p50: number; p99: number; max: number }) => `${l.p50} / ${l.p99} / ${l.max} ms`;
  console.log(
    `${s.database} @ ${s.commit ?? 'unknown commit'}: ${s.processes} processes, ` +
      `${s.durationSeconds} s, T=${s.txIntervalMs} ms, E=${s.eventsPerSecondPerProcess}/s`
  );
  const rows: [string, string][] = [
    ['Busy errors', String(s.busyErrors)],
    ['Transaction reruns', String(s.txReruns)],
    [`Claim tx p50 / p99 / max (n=${s.tx.count})`, ms(s.tx)],
    [`Status read p50 / p99 / max (n=${s.statusRead.count})`, ms(s.statusRead)],
    ['Events/s', String(s.eventsPerSecond)],
  ];
  if (s.waiters)
    rows.push([
      `Waiting ${s.waiters.path} runs' write tx (n=${s.waiters.count})`,
      `${s.waiters.writeTx} (${s.waiters.writeTxPerSecond}/s)`,
    ]);
  const width = Math.max(...rows.map(([k]) => k.length));
  for (const [k, v] of rows) console.log(`  ${k.padEnd(width)}  ${v}`);
}

let exitCode = 0;
try {
  const summary = summarize(await runWorkers(await databaseEnv()));
  if (flags.json) console.log(JSON.stringify(summary, null, 2));
  else printTable(summary);
  if (summary.failures.length > 0) {
    console.error(`${summary.failures.length} operations failed, first: ${summary.failures[0]}`);
    exitCode = 1;
  }
} catch (error) {
  console.error((error as Error).message);
  exitCode = 1;
} finally {
  await cleanup();
}
process.exitCode = exitCode;
