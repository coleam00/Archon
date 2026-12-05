#!/usr/bin/env bun
/**
 * Measures two database costs that may limit concurrency (#6710), each against a
 * control on the same scratch database. It fixes nothing; delete it once no
 * follow-up issue needs to rerun it.
 *
 * Section A, SQLite run completion. `insertTerminalWorkflowEvent`
 * (packages/core/src/db/workflow-terminal-event.ts) reads every event of the run
 * after the winning UPDATE, so the read and the fold run while the transaction
 * holds the SQLite write lock. The section completes runs of growing size through
 * `completeWorkflowRun` twice: alone (isolated), and under the #6706 load, where
 * LOAD_PROCESSES processes each run one read-then-write transaction a second and
 * insert ten events a second. For each completion it reports, from the real
 * completion path:
 *   - transaction latency: the `withTransaction` call until it resolves, including
 *     any wait for another connection's lock and any busy retry;
 *   - write to commit: from the end of the transaction's first write statement (the
 *     winning UPDATE, when SQLite has granted the write lock) until COMMIT returns, on
 *     the attempt that committed. An upper bound on the write-lock hold: in WAL mode
 *     COMMIT can also run an automatic checkpoint after it has released the lock;
 *   - event read: the SELECTs on remote_agent_workflow_events the transaction ran.
 *     They run between the first write and COMMIT, so a lower bound on the hold;
 * and, under load, the load's insert latency in the second before each completion and
 * while it ran. That latency is descriptive only: under this load the adapter's busy
 * retries (#6706) set the tail, so it cannot attribute a stall to the completion.
 *
 * Section B, PostgreSQL event inserts. Every insert fires
 * `archon_workflow_event_order` (migrations/000_combined.sql), which takes the one
 * global advisory lock 3334 at commit. The section runs W writer processes, each
 * inserting one event per autocommit statement for its own run, with the trigger
 * as shipped and then with the trigger dropped on the scratch database (control). A
 * row is reported only if the trigger was enabled before and after it and its counter
 * row advanced to the highest event_order, or, in the control, the trigger was absent
 * and the counter did not move.
 *
 * Verdict thresholds, stated before measuring:
 *   A needs work when, for any run of 10k events or more, the terminal transaction
 *     holds the write lock over 100 ms (median of the row, alone or under load). Every
 *     other writer waits that long. (#6706: p99 stays under 80 ms under heavy load with
 *     the fixed adapter; plain writes run at a p99 of 13 ms.) The hold lies between the
 *     event read and write to commit, so a row is over when its event read exceeds
 *     100 ms, under when its write to commit stays below it, and undetermined otherwise.
 *   B needs work when, at 32 or more writers, the trigger costs over 25% of insert
 *     throughput or more than doubles p99 insert latency against the control. Sanity
 *     bound: with the trigger, 32 writers should not fall below SQLite's 5,600
 *     events/s from #6706.
 *   A result within 10% of a threshold is reported as borderline, not rounded.
 *
 * Usage:
 *   bun run bench:db-concurrency --sqlite
 *   bun run bench:db-concurrency --pg 'postgresql:///postgres?host=/tmp/pgdir'
 * Options: --events 1000,10000,50000,100000  --payload 256,4096  --repeats 5
 *          --load-processes 40  --writers 1,8,32,64  --seconds 10
 * --payload lists sizes for --sqlite. With --pg it takes one size (default 256), so
 * measure SQLite and PostgreSQL in separate runs to vary it.
 * Any option changes the workload, and the output then labels itself a smoke run.
 *
 * Scratch data only. The script sets ARCHON_HOME to a new temporary directory before
 * loading @archon/core, so the SQLite half never opens the operator's database. The
 * Postgres half runs only against a server named with --pg: it creates its own
 * database there, `archon_bench_db_concurrency`, and drops it at the end; it never
 * writes to the database the URL names. The package script passes `--no-env-file`,
 * so a DATABASE_URL in `.env` is not picked up.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { cpus, platform, release, tmpdir } from 'os';
import { join } from 'path';

const SCRATCH_DB = 'archon_bench_db_concurrency';
/** Node-record events per run: one node_started and one node_completed per node. */
const NODES = 20;
/** The #6706 load: per process, one read-then-write transaction and ten inserts a second. */
const LOAD_TXN_INTERVAL_MS = 1000;
const LOAD_INSERT_INTERVAL_MS = 100;
const MARK = 'BENCH ';
const WORKLOAD_FLAGS = ['events', 'payload', 'repeats', 'load-processes', 'writers', 'seconds'];

type Sample = [start: number, ms: number];
interface WorkerReport {
  inserts: Sample[];
  txns: Sample[];
  errors: number;
}

const now = (): number => performance.timeOrigin + performance.now();
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

function pct(values: number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? NaN;
}
const median = (values: number[]): number => pct(values, 50);
const fmt = (n: number): string =>
  !Number.isFinite(n) ? '-' : Number.isInteger(n) ? String(n) : n.toFixed(n >= 100 ? 0 : 1);
/** A loop, not Math.max(...values): a long run records more samples than a call takes arguments. */
const max = (values: number[]): number =>
  values.reduce((highest, v) => (v > highest ? v : highest), values.length === 0 ? NaN : -Infinity);

function table(headers: string[], rows: (string | number)[][]): void {
  const cells = [headers, ...rows.map(r => r.map(c => (typeof c === 'number' ? fmt(c) : c)))];
  const widths = headers.map((_, i) => Math.max(...cells.map(r => String(r[i]).length)));
  const line = (r: (string | number)[]): string =>
    `| ${r.map((c, i) => String(c).padEnd(widths[i] ?? 0)).join(' | ')} |`;
  console.log(line(cells[0] ?? []));
  console.log(`|${widths.map(w => '-'.repeat(w + 2)).join('|')}|`);
  for (const r of cells.slice(1)) console.log(line(r));
}

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}
const numbers = (name: string, fallback: string): number[] =>
  (flag(name) ?? fallback).split(',').map(Number);

function workloadLabel(): string {
  const changed = WORKLOAD_FLAGS.filter(name => flag(name) !== undefined);
  return changed.length === 0
    ? 'Reference workload.'
    : `SMOKE RUN: --${changed.join(', --')} changed, so this is not the reference workload.`;
}

function payload(bytes: number): Record<string, unknown> {
  return { type: 'assistant', text: 'x'.repeat(bytes) };
}

/** Load the engine only after the environment names the scratch database. */
async function engine(): Promise<{
  connection: typeof import('@archon/core/db/connection');
  transitions: typeof import('@archon/core/db/workflow-run-transitions');
  events: typeof import('@archon/core/db/workflow-events');
}> {
  return {
    connection: await import('@archon/core/db/connection'),
    transitions: await import('@archon/core/db/workflow-run-transitions'),
    events: await import('@archon/core/db/workflow-events'),
  };
}
type Engine = Awaited<ReturnType<typeof engine>>;

async function createRunningRun(e: Engine): Promise<string> {
  const run = await e.transitions.createWorkflowRun({
    workflow_name: 'bench-db-concurrency',
    user_message: 'bench',
  });
  // The terminal fold seeds its node map from this graph (RUN_GRAPH_METADATA_KEY).
  const graph = { node_ids: Array.from({ length: NODES }, (_, i) => `node-${i}`) };
  await e.connection
    .getDatabase()
    .query(
      "UPDATE remote_agent_workflow_runs SET status = 'running', metadata = $2 WHERE id = $1",
      [run.id, JSON.stringify({ terminal_graph: graph })]
    );
  return run.id;
}

// ---------------------------------------------------------------------------
// Workers. Each is this script run again with --worker, reporting on stdout
// lines that start with MARK, and taking "go" and "stop" on stdin.
//   sqlite-load: the #6706 load for one run until "stop".
//   pg-writer: back-to-back event inserts for one run for --seconds.
// ---------------------------------------------------------------------------

async function worker(kind: string): Promise<void> {
  const runId = flag('run') ?? '';
  const bytes = Number(flag('payload-bytes') ?? 256);
  const e = await engine();
  const db = e.connection.getDatabase();
  const query = (sql: string, params?: unknown[]): ReturnType<typeof db.query> =>
    db.query(sql, params);
  await db.query('SELECT 1'); // finish opening (and, on PostgreSQL, schema init) first
  const insert = (): Promise<void> =>
    e.events.insertWorkflowEvent(query, {
      workflow_run_id: runId,
      event_type: 'provider_event',
      step_name: 'writer',
      data: payload(bytes),
    });
  // Read-then-write, like the admission checks #6706 names: scan, then write.
  const readThenWrite = (): Promise<void> =>
    db.withTransaction(async q => {
      await q("SELECT count(*) AS n FROM remote_agent_workflow_runs WHERE status = 'running'");
      await q(
        `UPDATE remote_agent_workflow_runs SET last_activity_at = ${e.connection.getDialect().now()} WHERE id = $1`,
        [runId]
      );
    });

  let started = false;
  let stopped = false;
  void (async () => {
    for await (const line of console) {
      if (line === 'go') started = true;
      if (line === 'stop') stopped = true;
    }
    stopped = true;
  })();
  console.log(`${MARK}${JSON.stringify({ ready: true })}`);
  while (!started && !stopped) await sleep(5);
  if (!started) {
    // Told to stop, or the parent went away, before the measurement began.
    await e.connection.closeDatabase();
    process.exit(0);
  }

  const report: WorkerReport = { inserts: [], txns: [], errors: 0 };
  const timed = async (into: Sample[], op: () => Promise<void>): Promise<void> => {
    const t = now();
    try {
      await op();
      into.push([t, now() - t]);
    } catch (error) {
      if (report.errors++ === 0) console.error(`${kind} write failed (counted in errors):`, error);
    }
  };
  if (kind === 'sqlite-load') {
    const paced = async (intervalMs: number, into: Sample[], op: () => Promise<void>) => {
      while (!stopped) {
        const t = now();
        await timed(into, op);
        await sleep(Math.max(0, intervalMs - (now() - t)));
      }
    };
    await Promise.all([
      paced(LOAD_INSERT_INTERVAL_MS, report.inserts, insert),
      paced(LOAD_TXN_INTERVAL_MS, report.txns, readThenWrite),
    ]);
  } else {
    const deadline = now() + Number(flag('seconds') ?? 10) * 1000;
    while (now() < deadline) await timed(report.inserts, insert);
  }
  console.log(`${MARK}${JSON.stringify(report)}`);
  await e.connection.closeDatabase();
  process.exit(0);
}

interface Spawned {
  proc: ReturnType<typeof Bun.spawn<'pipe', 'pipe', 'inherit'>>;
  messages: AsyncIterator<Record<string, unknown>>;
}

function spawnWorker(kind: string, args: string[], env: Record<string, string>): Spawned {
  const proc = Bun.spawn(
    ['bun', '--no-env-file', 'run', import.meta.path, '--worker', kind, ...args],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', env: { ...process.env, ...env } }
  );
  async function* read(): AsyncGenerator<Record<string, unknown>> {
    const decoder = new TextDecoder();
    let buffered = '';
    const reader = proc.stdout.getReader();
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      buffered += decoder.decode(chunk.value, { stream: true });
      let nl: number;
      while ((nl = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (line.startsWith(MARK)) yield JSON.parse(line.slice(MARK.length));
      }
    }
  }
  return { proc, messages: read() };
}

async function next(w: Spawned): Promise<Record<string, unknown>> {
  const r = await w.messages.next();
  if (r.done) throw new Error(`worker exited early with code ${await w.proc.exited}`);
  return r.value;
}

function send(w: Spawned, line: string): void {
  w.proc.stdin.write(`${line}\n`);
  void w.proc.stdin.flush();
}

/** Collect every worker's report, refusing a result in which any worker did no work. */
async function collect(spawned: Spawned[], kinds: (keyof WorkerReport)[]): Promise<WorkerReport[]> {
  const reports = (await Promise.all(spawned.map(next))) as unknown as WorkerReport[];
  await Promise.all(spawned.map(w => w.proc.exited));
  for (const kind of kinds) {
    const idle = reports.filter(r => (r[kind] as Sample[]).length === 0).length;
    if (idle > 0)
      throw new Error(`${idle} of ${spawned.length} workers recorded no successful ${kind}`);
  }
  return reports;
}

/**
 * Run `body` with `spawned` workers, and on any failure stop each one by its own process
 * handle and wait for it, so no worker outlives the scratch data it writes to.
 */
async function withWorkers<T>(spawned: Spawned[], body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    for (const w of spawned) w.proc.kill();
    await Promise.all(spawned.map(w => w.proc.exited));
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Section A: SQLite run completion
// ---------------------------------------------------------------------------

interface TxnTiming {
  latencyMs: number;
  lockHeldMs: number;
  eventReadMs: number;
  attempts: number;
}

/**
 * Times every transaction on `db` from the real path, without copying its SQL.
 * The adapter may run the callback more than once (busy retry); each run resets the
 * marks, so the figures describe the attempt that committed. Statements are told
 * apart by their own SQL text, which this harness reads only to time them.
 */
function instrumentTransactions(
  db: ReturnType<Engine['connection']['getDatabase']>
): () => TxnTiming {
  let last: TxnTiming = { latencyMs: NaN, lockHeldMs: NaN, eventReadMs: NaN, attempts: 0 };
  const original = db.withTransaction.bind(db);
  db.withTransaction = (async fn => {
    const called = now();
    let attempts = 0;
    let lockedAt = NaN;
    let eventReadMs = 0;
    try {
      return await original(query => {
        attempts++;
        lockedAt = NaN;
        eventReadMs = 0;
        const timed = (async (sql: string, params?: unknown[]) => {
          const t = now();
          const result = await query(sql, params);
          const end = now();
          // A deferred transaction takes the write lock at its first write; when that
          // statement returns, SQLite has granted it.
          if (Number.isNaN(lockedAt) && /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) lockedAt = end;
          if (/^\s*SELECT\b[\s\S]*\bFROM\s+remote_agent_workflow_events\b/i.test(sql))
            eventReadMs += end - t;
          return result;
        }) as typeof query;
        return fn(timed);
      });
    } finally {
      const end = now();
      last = { latencyMs: end - called, lockHeldMs: end - lockedAt, eventReadMs, attempts };
    }
  }) as typeof db.withTransaction;
  return () => last;
}

interface Case {
  label: string;
  events: number;
  payload: number;
}
interface Completion extends TxnTiming {
  t0: number;
  t1: number;
  totalMs: number;
}
const MODES = ['isolated', 'under load'] as const;
const caseKey = (mode: string, c: Case): string => `${mode}|${c.label}|${c.payload}`;

/**
 * One running run holding exactly `c.events` events. Seeding is not measured: one bulk
 * transaction through the event writer, then a count, so a row reports only the
 * workload it names.
 */
async function seedRun(e: Engine, c: Case): Promise<string> {
  const db = e.connection.getDatabase();
  const id = await createRunningRun(e);
  const providerEvents = c.events - NODES * 2;
  await db.withTransaction(async query => {
    type EventType = Parameters<typeof e.events.insertWorkflowEvent>[1]['event_type'];
    const insert = (event_type: EventType, step_name: string, data: Record<string, unknown>) =>
      e.events.insertWorkflowEvent(query, { workflow_run_id: id, event_type, step_name, data });
    for (let node = 0; node < NODES; node++) {
      const step = `node-${node}`;
      const forNode = Math.floor(providerEvents / NODES) + (node < providerEvents % NODES ? 1 : 0);
      await insert('node_started', step, {});
      for (let i = 0; i < forNode; i++) await insert('provider_event', step, payload(c.payload));
      await insert('node_completed', step, { duration_ms: 1 });
    }
  });
  const counted = await db.query<{ n: number }>(
    'SELECT count(*) AS n FROM remote_agent_workflow_events WHERE workflow_run_id = $1',
    [id]
  );
  if (Number(counted.rows[0]?.n) !== c.events)
    throw new Error(`run ${id} holds ${counted.rows[0]?.n} events, expected ${c.events}`);
  return id;
}

async function sqliteSection(home: string): Promise<void> {
  const eventCounts = numbers('events', '1000,10000,50000,100000');
  const payloads = numbers('payload', '256,4096');
  const repeats = Number(flag('repeats') ?? 5);
  const loadProcesses = Number(flag('load-processes') ?? 40);
  delete process.env.DATABASE_URL;
  const e = await engine();
  const cases: Case[] = [
    { label: `control (${NODES * 2} node events)`, events: NODES * 2, payload: 0 },
    ...eventCounts.flatMap(n => payloads.map(p => ({ label: String(n), events: n, payload: p }))),
  ];
  const seeded = new Map<string, string[]>();
  for (const mode of MODES)
    for (const c of cases) {
      const ids: string[] = [];
      for (let rep = 0; rep < repeats; rep++) ids.push(await seedRun(e, c));
      seeded.set(caseKey(mode, c), ids);
    }

  const lastTxn = instrumentTransactions(e.connection.getDatabase());
  const results = new Map<string, Completion[]>();
  const completeAll = async (mode: (typeof MODES)[number], pace: boolean): Promise<void> => {
    for (const c of cases)
      for (const id of seeded.get(caseKey(mode, c)) ?? []) {
        if (pace) await sleep(1200); // this completion's baseline second
        const t0 = now();
        const result = await e.transitions.completeWorkflowRun(id, { duration_ms: 1 });
        const t1 = now();
        if (result == null) throw new Error(`run ${id} did not complete`);
        results.set(caseKey(mode, c), [
          ...(results.get(caseKey(mode, c)) ?? []),
          { ...lastTxn(), t0, t1, totalMs: t1 - t0 },
        ]);
        if (pace) await sleep(300);
      }
  };
  await completeAll('isolated', false);

  const loadRuns: string[] = [];
  for (let i = 0; i < loadProcesses; i++) loadRuns.push(await createRunningRun(e));
  const load = loadRuns.map(run =>
    spawnWorker('sqlite-load', ['--run', run], { ARCHON_HOME: home, LOG_LEVEL: 'error' })
  );
  const reports = await withWorkers(load, async () => {
    for (const w of load) await next(w);
    for (const w of load) send(w, 'go');
    await sleep(3000); // let the load settle before the first baseline second
    await completeAll('under load', true);
    for (const w of load) send(w, 'stop');
    return collect(load, ['inserts', 'txns']);
  });
  await e.connection.closeDatabase();
  printSqliteResults(cases, results, reports, { repeats, loadProcesses });
}

function printSqliteResults(
  cases: Case[],
  results: Map<string, Completion[]>,
  reports: WorkerReport[],
  { repeats, loadProcesses }: { repeats: number; loadProcesses: number }
): void {
  console.log(
    `\n## Section A: SQLite run completion (${repeats} runs per row, times in ms)\n${workloadLabel()}\n` +
      `Each run: ${NODES} nodes, a node_started and node_completed per node, the rest ` +
      'provider_event rows split across the nodes, each with a `data` payload of the given bytes. ' +
      'Every run is counted before it is completed.\n' +
      'Txn latency: the terminal transaction from the call until COMMIT returns, waits and ' +
      'retries included. Write to commit: from the end of its first write until COMMIT returns, ' +
      'on the attempt that committed; an upper bound on the write-lock hold, because COMMIT may ' +
      'also run an automatic WAL checkpoint after releasing the lock. Event read: its SELECTs on ' +
      'the events table, which run between the first write and COMMIT, so a lower bound on the hold.\n'
  );
  const figures = (cs: Completion[]): (string | number)[] => [
    median(cs.map(r => r.latencyMs)),
    median(cs.map(r => r.lockHeldMs)),
    max(cs.map(r => r.lockHeldMs)),
    median(cs.map(r => r.eventReadMs)),
    max(cs.map(r => r.attempts)),
    median(cs.map(r => r.totalMs)),
  ];
  const timingHeaders = [
    'txn latency median',
    'write to commit median',
    'write to commit max',
    'event read median',
    'attempts max',
    'completeWorkflowRun median',
  ];
  console.log('### Isolated: no other process on the database\n');
  table(
    ['events', 'payload B', ...timingHeaders],
    cases.map(c => [c.events, c.payload, ...figures(results.get(caseKey('isolated', c)) ?? [])])
  );

  const errors = reports.reduce((n, r) => n + r.errors, 0);
  console.log(
    `\n### Under the #6706 load: ${loadProcesses} processes, each one read-then-write ` +
      `transaction every ${LOAD_TXN_INTERVAL_MS} ms and one provider_event insert every ` +
      `${LOAD_INSERT_INTERVAL_MS} ms; ${errors} load operations failed\n` +
      'Load insert p50: the median latency of the load inserts that started in the second ' +
      'before each completion -> of those that started while it ran, over all runs of the row, ' +
      "with each side's sample count. Descriptive only: under this load a busy retry can last " +
      "seconds (#6706), so the load's tail belongs to the adapter, not to the completion.\n"
  );
  const startedIn = (from: number, to: number): number[] =>
    reports.flatMap(r => r.inserts.filter(([s]) => s >= from && s <= to).map(([, ms]) => ms));
  const insertsAround = (cs: Completion[]): string => {
    const before = cs.flatMap(r => startedIn(r.t0 - 1000, r.t0));
    const during = cs.flatMap(r => startedIn(r.t0, r.t1));
    return `${fmt(median(before))} (n=${before.length}) -> ${fmt(median(during))} (n=${during.length})`;
  };
  table(
    ['events', 'payload B', ...timingHeaders, 'load insert p50'],
    cases.map(c => {
      const cs = results.get(caseKey('under load', c)) ?? [];
      return [c.events, c.payload, ...figures(cs), insertsAround(cs)];
    })
  );
}

// ---------------------------------------------------------------------------
// Section B: PostgreSQL event insert throughput
// ---------------------------------------------------------------------------

function psql(url: string, sql: string): string {
  const r = spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-At', '-d', url, '-c', sql], {
    encoding: 'utf8',
  });
  if (r.error) throw new Error(`psql could not be executed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`psql failed: ${r.stderr}`);
  return r.stdout.trim();
}

function scratchUrl(serverUrl: string): string {
  const u = new URL(serverUrl);
  u.pathname = `/${SCRATCH_DB}`;
  // A `dbname` parameter overrides the path in libpq and node-postgres.
  u.searchParams.delete('dbname');
  return u.toString();
}

async function postgresSection(serverUrl: string, home: string): Promise<void> {
  const writerCounts = numbers('writers', '1,8,32,64');
  const seconds = Number(flag('seconds') ?? 10);
  const payloads = numbers('payload', '256');
  if (payloads.length !== 1)
    throw new Error('--pg measures one payload size: pass a single --payload value with it');
  const bytes = payloads[0] ?? 256;
  const url = scratchUrl(serverUrl);
  psql(serverUrl, `CREATE DATABASE ${SCRATCH_DB}`);
  try {
    process.env.DATABASE_URL = url;
    const e = await engine();
    const db = e.connection.getDatabase();
    const version = (await db.query<{ server_version: string }>('SHOW server_version')).rows[0];
    console.log(`\n## Section B: PostgreSQL ${version?.server_version} event inserts`);
    console.log(
      `${workloadLabel()}\nEach writer is its own process with its own adapter and run, inserting ` +
        `one ${bytes}-byte provider_event per autocommit statement for ${seconds} s. Every writer ` +
        'must record successful inserts for a row to be reported. Latency in ms.\n'
    );
    const runs: string[] = [];
    for (let i = 0; i < Math.max(...writerCounts); i++) runs.push(await createRunningRun(e));

    // Whether the trigger exists on the events table and fires for a session like the
    // writers' (same database, user and defaults as this one): null when it is absent.
    const triggerFires = async (): Promise<boolean | null> => {
      const r = await db.query<{ fires: boolean }>(
        `SELECT tgenabled = 'A' OR (tgenabled = 'O'
                  AND current_setting('session_replication_role') <> 'replica') AS fires
         FROM pg_trigger
         WHERE tgrelid = 'remote_agent_workflow_events'::regclass
           AND tgname = 'archon_workflow_event_order'`
      );
      return r.rows[0]?.fires ?? null;
    };
    const expectTrigger = async (trigger: boolean, when: string): Promise<void> => {
      const fires = await triggerFires();
      if (fires !== (trigger ? true : null))
        throw new Error(
          `${when}: archon_workflow_event_order is ${fires === null ? 'absent' : fires ? 'firing' : 'disabled'}, ` +
            `but this row measures it ${trigger ? 'on' : 'dropped'}`
        );
    };
    // The trigger is the only writer of the counter row, and it stores the order it gives
    // each event in both. event_order alone proves nothing: the column defaults to the
    // same sequence, so rows are numbered whether or not the trigger ran.
    const counts = async (): Promise<{ counter: number; maxOrder: number }> => {
      const r = await db.query<{ counter: string; max_order: string }>(
        `SELECT (SELECT value FROM remote_agent_workflow_event_sequence WHERE id = 1) AS counter,
                (SELECT max(event_order) FROM remote_agent_workflow_events) AS max_order`
      );
      return { counter: Number(r.rows[0]?.counter), maxOrder: Number(r.rows[0]?.max_order) };
    };
    const measure = async (writers: number, trigger: boolean): Promise<Record<string, number>> => {
      const spawned = runs
        .slice(0, writers)
        .map(run =>
          spawnWorker(
            'pg-writer',
            ['--run', run, '--seconds', String(seconds), '--payload-bytes', String(bytes)],
            { ARCHON_HOME: home, DATABASE_URL: url, LOG_LEVEL: 'error' }
          )
        );
      if (spawned.length !== writers) throw new Error(`only ${spawned.length} runs for ${writers}`);
      return withWorkers(spawned, async () => {
        for (const w of spawned) await next(w);
        // Dropped only once every writer has opened: a worker's schema init can find the
        // schema not current and re-apply 000_combined.sql, which recreates the trigger.
        if (!trigger)
          await db.query(
            'DROP TRIGGER IF EXISTS archon_workflow_event_order ON remote_agent_workflow_events'
          );
        await expectTrigger(trigger, 'before the row');
        const start = await counts();
        for (const w of spawned) send(w, 'go');
        let peakAdvisory = 0;
        let sampling = true;
        const sampler = (async () => {
          while (sampling) {
            const r = await db.query<{ n: string }>(
              // pg_advisory_xact_lock(3334) is the bigint form: classid 0, objid 3334, objsubid 1.
              `SELECT count(*) AS n FROM pg_locks
             WHERE locktype = 'advisory' AND NOT granted
               AND classid = 0 AND objid = 3334 AND objsubid = 1
               AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
            );
            peakAdvisory = Math.max(peakAdvisory, Number(r.rows[0]?.n ?? 0));
            await sleep(500);
          }
        })();
        let reports: WorkerReport[];
        try {
          reports = await collect(spawned, ['inserts']);
        } finally {
          sampling = false;
          await sampler;
        }
        await expectTrigger(trigger, 'after the row');
        const end = await counts();
        const ranForRow = trigger
          ? end.counter > start.counter && end.counter === end.maxOrder
          : end.counter === start.counter;
        if (!ranForRow)
          throw new Error(
            `trigger ${trigger ? 'on' : 'off'}: the counter went ${start.counter} -> ${end.counter} ` +
              `with the highest event_order at ${end.maxOrder}, so the trigger did not run as this row claims`
          );
        const latencies = reports.flatMap(r => r.inserts.map(([, ms]) => ms));
        return {
          writers,
          perSecond: latencies.length / seconds,
          p50: pct(latencies, 50),
          p99: pct(latencies, 99),
          max: max(latencies),
          errors: reports.reduce((n, r) => n + r.errors, 0),
          peakAdvisory,
        };
      });
    };

    const on: Record<string, number>[] = [];
    for (const w of writerCounts) on.push(await measure(w, true));
    console.log(
      'Control: DROP TRIGGER archon_workflow_event_order on the scratch database, once its ' +
        'writers have opened. A trigger-on row requires the trigger enabled before and after it ' +
        'and the counter advanced to the highest event_order; a control row requires the ' +
        'trigger absent and the counter unmoved.\n'
    );
    const off: Record<string, number>[] = [];
    for (const w of writerCounts) off.push(await measure(w, false));
    await e.connection.closeDatabase();

    table(
      [
        'writers',
        'trigger',
        'events/s',
        'p50',
        'p99',
        'max',
        'errors',
        'peak waits on lock 3334',
        'on/off events/s',
        'on/off p99',
      ],
      writerCounts.flatMap((w, i) => {
        const a = on[i] ?? {};
        const b = off[i] ?? {};
        const row = (r: Record<string, number>, trigger: string): (string | number)[] => [
          w,
          trigger,
          r.perSecond ?? NaN,
          r.p50 ?? NaN,
          r.p99 ?? NaN,
          r.max ?? NaN,
          r.errors ?? NaN,
          r.peakAdvisory ?? NaN,
        ];
        return [
          [
            ...row(a, 'on'),
            ((a.perSecond ?? NaN) / (b.perSecond ?? NaN)).toFixed(2),
            ((a.p99 ?? NaN) / (b.p99 ?? NaN)).toFixed(2),
          ],
          [...row(b, 'off (control)'), '', ''],
        ];
      })
    );
  } finally {
    psql(serverUrl, `DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`);
  }
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const kind = flag('worker');
  if (kind) return worker(kind);

  const sqlite = process.argv.includes('--sqlite');
  const pg = flag('pg');
  if (!sqlite && !pg) {
    console.error(
      'usage: bun run bench:db-concurrency [--sqlite] [--pg <url of a server you started>]\n' +
        '       [--events 1000,10000,50000,100000] [--payload 256,4096] [--repeats 5]\n' +
        '       [--load-processes 40] [--writers 1,8,32,64] [--seconds 10]'
    );
    process.exit(1);
  }
  const home = mkdtempSync(join(tmpdir(), 'archon-bench-home-'));
  process.env.ARCHON_HOME = home;
  process.env.LOG_LEVEL = 'error';
  // Synthetic runs must not be reported, and the terminal telemetry would add work to
  // the completions being timed. Workers inherit this through process.env.
  process.env.ARCHON_TELEMETRY_DISABLED = '1';
  const cpu = cpus();
  console.log(
    `Machine: ${platform()} ${release()}, ${cpu.length} CPUs (${cpu[0]?.model}), Bun ${Bun.version}`
  );
  try {
    if (sqlite) await sqliteSection(home);
    if (pg) await postgresSection(pg, home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

await main();
