#!/usr/bin/env bun
/**
 * Measures two database costs that may limit concurrency (#6710), each against a
 * control on the same scratch database. It fixes nothing; delete it once no
 * follow-up issue needs to rerun it.
 *
 * Section A, SQLite run completion. `insertTerminalWorkflowEvent`
 * (packages/core/src/db/workflow-terminal-event.ts) reads every event of the run
 * after the winning UPDATE, so the read and the fold run while the transaction
 * holds the SQLite write lock. The section times `completeWorkflowRun` on runs of
 * growing size, the terminal transaction from BEGIN to COMMIT, the events SELECT
 * alone, and the write latency of a second process writing events meanwhile.
 *
 * Section B, PostgreSQL event inserts. Every insert fires
 * `archon_workflow_event_order` (migrations/000_combined.sql), which takes the one
 * global advisory lock 3334 at commit. The section runs W writer processes, each
 * inserting one event per autocommit statement for its own run, with the trigger
 * as shipped and then with the trigger dropped on the scratch database (control).
 *
 * Verdict thresholds, stated before measuring:
 *   A needs work when, for a 10k-event run, the terminal transaction holds the write
 *     lock over 100 ms, or the concurrent writer's p99 during completion rises above
 *     100 ms from its baseline. (#6706: p99 stays under 80 ms under heavy load with
 *     the fixed adapter; plain writes run at a p99 of 13 ms.)
 *   B needs work when, at 32 or more writers, the trigger costs over 25% of insert
 *     throughput or more than doubles p99 insert latency against the control. Sanity
 *     bound: with the trigger, 32 writers should not fall below SQLite's 5,600
 *     events/s from #6706.
 *   A result within 10% of a threshold is reported as borderline, not rounded.
 *
 * Usage:
 *   bun run bench:db-concurrency --sqlite
 *   bun run bench:db-concurrency --pg 'postgresql:///postgres?host=/tmp/pgdir&port=5432'
 * Options: --events 1000,10000,50000,100000  --payload 256,4096  --repeats 3
 *          --writers 1,8,32,64  --seconds 10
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
const WRITER_INTERVAL_MS = 20; // the concurrent SQLite writer's 50 writes/s
const MARK = 'BENCH ';

type Sample = [start: number, ms: number];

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
const max = (values: number[]): number => (values.length === 0 ? NaN : Math.max(...values));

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

async function createRunningRun(e: Awaited<ReturnType<typeof engine>>): Promise<string> {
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
// ---------------------------------------------------------------------------

async function worker(kind: string): Promise<void> {
  const runId = flag('run') ?? '';
  const bytes = Number(flag('payload-bytes') ?? 256);
  const e = await engine();
  const db = e.connection.getDatabase();
  const query = (sql: string, params?: unknown[]): ReturnType<typeof db.query> =>
    db.query(sql, params);
  await db.query('SELECT 1'); // finish opening (and, on PostgreSQL, schema init) first
  const write = (): Promise<void> =>
    e.events.insertWorkflowEvent(query, {
      workflow_run_id: runId,
      event_type: 'provider_event',
      step_name: 'writer',
      data: payload(bytes),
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
  while (!started) await sleep(5);

  const samples: Sample[] = [];
  let errors = 0;
  if (kind === 'sqlite-writer') {
    while (!stopped) {
      const t = now();
      try {
        await write();
        samples.push([t, now() - t]);
      } catch (error) {
        if (errors++ === 0) console.error(`${kind} write failed (counted in errors):`, error);
      }
      await sleep(Math.max(0, WRITER_INTERVAL_MS - (now() - t)));
    }
  } else {
    const deadline = now() + Number(flag('seconds') ?? 10) * 1000;
    while (now() < deadline) {
      const t = now();
      try {
        await write();
        samples.push([t, now() - t]);
      } catch (error) {
        if (errors++ === 0) console.error(`${kind} write failed (counted in errors):`, error);
      }
    }
  }
  console.log(`${MARK}${JSON.stringify({ samples, errors })}`);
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

// ---------------------------------------------------------------------------
// Section A: SQLite run completion
// ---------------------------------------------------------------------------

async function sqliteSection(home: string): Promise<void> {
  const eventCounts = numbers('events', '1000,10000,50000,100000');
  const payloads = numbers('payload', '256,4096');
  const repeats = Number(flag('repeats') ?? 3);
  delete process.env.DATABASE_URL;
  const e = await engine();
  const db = e.connection.getDatabase();

  // Measurement shim: time every transaction from queueing BEGIN to COMMIT. The
  // harness issues nothing else meanwhile, so for completeWorkflowRun this is the
  // span the terminal transaction holds the write lock.
  let lastTxnMs = 0;
  const original = db.withTransaction.bind(db);
  db.withTransaction = (async fn => {
    const t = now();
    try {
      return await original(fn);
    } finally {
      lastTxnMs = now() - t;
    }
  }) as typeof db.withTransaction;

  const writerRun = await createRunningRun(e);
  const writer = spawnWorker('sqlite-writer', ['--run', writerRun], {
    ARCHON_HOME: home,
    LOG_LEVEL: 'error',
  });
  await next(writer);
  send(writer, 'go');

  interface Window {
    label: string;
    payload: number;
    t0: number;
    t1: number;
    selectMs: number;
    holdMs: number;
    totalMs: number;
  }
  const windows: Window[] = [];
  const cases: { label: string; providerEvents: number; payload: number }[] = [
    { label: `control (${NODES * 2} node events)`, providerEvents: 0, payload: 0 },
    ...eventCounts.flatMap(n =>
      payloads.map(p => ({ label: String(n), providerEvents: n - NODES * 2, payload: p }))
    ),
  ];
  for (const c of cases) {
    for (let rep = 0; rep < repeats; rep++) {
      const id = await createRunningRun(e);
      // Seeding is not measured: one bulk transaction through the event writer.
      await db.withTransaction(async query => {
        const insert = (data: Parameters<typeof e.events.insertWorkflowEvent>[1]): Promise<void> =>
          e.events.insertWorkflowEvent(query, data);
        const perNode = Math.floor(c.providerEvents / NODES);
        for (let node = 0; node < NODES; node++) {
          const step_name = `node-${node}`;
          await insert({ workflow_run_id: id, event_type: 'node_started', step_name, data: {} });
          for (let i = 0; i < perNode; i++)
            await insert({
              workflow_run_id: id,
              event_type: 'provider_event',
              step_name,
              data: payload(c.payload),
            });
          await insert({
            workflow_run_id: id,
            event_type: 'node_completed',
            step_name,
            data: { duration_ms: 1 },
          });
        }
      });
      // The events SELECT alone. A copy of the one in insertTerminalWorkflowEvent
      // (packages/core/src/db/workflow-terminal-event.ts); keep it the same text.
      let selectMs = 0;
      await db.withTransaction(async query => {
        const t = now();
        await query(
          `SELECT event_type, step_name, data FROM remote_agent_workflow_events
     WHERE workflow_run_id = $1
     ORDER BY COALESCE(event_order, 0) ASC, created_at ASC, id ASC`,
          [id]
        );
        selectMs = now() - t;
      });
      await sleep(1200); // the writer's baseline second, after seeding's lock is gone
      const t0 = now();
      const result = await e.transitions.completeWorkflowRun(id, { duration_ms: 1 });
      const t1 = now();
      if (result === null || result === undefined) throw new Error(`run ${id} did not complete`);
      windows.push({
        label: c.label,
        payload: c.payload,
        t0,
        t1,
        selectMs,
        holdMs: lastTxnMs,
        totalMs: t1 - t0,
      });
      await sleep(300);
    }
  }
  send(writer, 'stop');
  const report = (await next(writer)) as { samples: Sample[]; errors: number };
  await writer.proc.exited;
  await e.connection.closeDatabase();

  const overlapping = (from: number, to: number): number[] =>
    report.samples.filter(([s, ms]) => s <= to && s + ms >= from).map(([, ms]) => ms);
  const rows: (string | number)[][] = [];
  for (const c of cases) {
    const ws = windows.filter(w => w.label === c.label && w.payload === c.payload);
    const during = ws.flatMap(w => overlapping(w.t0, w.t1));
    const baseline = ws.flatMap(w => overlapping(w.t0 - 1000, w.t0 - 1));
    rows.push([
      c.label,
      c.payload,
      median(ws.map(w => w.selectMs)),
      median(ws.map(w => w.holdMs)),
      max(ws.map(w => w.holdMs)),
      median(ws.map(w => w.totalMs)),
      `${fmt(pct(baseline, 50))} / ${fmt(pct(baseline, 99))} / ${fmt(max(baseline))}`,
      `${fmt(pct(during, 50))} / ${fmt(pct(during, 99))} / ${fmt(max(during))} (n=${during.length})`,
    ]);
  }
  console.log(
    `\n## Section A: SQLite run completion (${repeats} runs per row, times in ms)\n` +
      `Each run: ${NODES} nodes, a node_started and node_completed per node, the rest ` +
      'provider_event rows split across the nodes, each with a `data` payload of the given bytes.\n' +
      `Writer: a second process on the same file writing one provider_event every ${WRITER_INTERVAL_MS} ms; ` +
      `${report.errors} of its writes failed.\n`
  );
  table(
    [
      'events',
      'payload B',
      'SELECT median',
      'txn hold median',
      'txn hold max',
      'completeWorkflowRun median',
      'writer baseline p50/p99/max',
      'writer during completion p50/p99/max',
    ],
    rows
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
  const bytes = numbers('payload', '256')[0] ?? 256;
  const url = scratchUrl(serverUrl);
  psql(serverUrl, `CREATE DATABASE ${SCRATCH_DB}`);
  try {
    process.env.DATABASE_URL = url;
    const e = await engine();
    const db = e.connection.getDatabase();
    const version = (await db.query<{ server_version: string }>('SHOW server_version')).rows[0];
    console.log(`\n## Section B: PostgreSQL ${version?.server_version} event inserts`);
    console.log(
      `Each writer is its own process with its own adapter and run, inserting one ${bytes}-byte ` +
        `provider_event per autocommit statement for ${seconds} s. Latency in ms.\n`
    );
    const runs: string[] = [];
    for (let i = 0; i < Math.max(...writerCounts); i++) runs.push(await createRunningRun(e));

    const triggerPresent = async (): Promise<boolean> =>
      (
        await db.query(
          "SELECT 1 FROM pg_trigger WHERE tgname = 'archon_workflow_event_order' AND NOT tgisinternal"
        )
      ).rows.length > 0;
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
      for (const w of spawned) await next(w);
      // Dropped only once every writer has opened: a worker's schema init can find the
      // schema not current and re-apply 000_combined.sql, which recreates the trigger.
      if (!trigger)
        await db.query(
          'DROP TRIGGER IF EXISTS archon_workflow_event_order ON remote_agent_workflow_events'
        );
      if ((await triggerPresent()) !== trigger) throw new Error('trigger state is not as measured');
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
      const reports = (await Promise.all(spawned.map(next))) as {
        samples: Sample[];
        errors: number;
      }[];
      sampling = false;
      await sampler;
      await Promise.all(spawned.map(w => w.proc.exited));
      if ((await triggerPresent()) !== trigger)
        throw new Error('trigger state changed while measuring');
      const latencies = reports.flatMap(r => r.samples.map(([, ms]) => ms));
      return {
        writers,
        perSecond: latencies.length / seconds,
        p50: pct(latencies, 50),
        p99: pct(latencies, 99),
        max: max(latencies),
        errors: reports.reduce((n, r) => n + r.errors, 0),
        peakAdvisory,
      };
    };

    const on: Record<string, number>[] = [];
    for (const w of writerCounts) on.push(await measure(w, true));
    const order = (
      await db.query<{ n: string; ordered: string; distinct_orders: string }>(
        `SELECT count(*) AS n, count(event_order) AS ordered,
                count(DISTINCT event_order) AS distinct_orders
         FROM remote_agent_workflow_events`
      )
    ).rows[0];
    console.log(
      'Control: DROP TRIGGER archon_workflow_event_order on the scratch database, once its ' +
        'writers have opened; each row checks the trigger state before and after.\n'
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
    const ordered =
      order !== undefined && order.n === order.ordered && order.n === order.distinct_orders;
    console.log(
      `\nOrdering after the trigger-on runs: ${order?.n} events, ${order?.ordered} with an ` +
        `event_order, ${order?.distinct_orders} distinct: ${ordered ? 'strictly ordered' : 'NOT ORDERED'}.`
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
        '       [--events 1000,10000,50000,100000] [--payload 256,4096] [--repeats 3]\n' +
        '       [--writers 1,8,32,64] [--seconds 10]'
    );
    process.exit(1);
  }
  const home = mkdtempSync(join(tmpdir(), 'archon-bench-home-'));
  process.env.ARCHON_HOME = home;
  process.env.LOG_LEVEL = 'error';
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
