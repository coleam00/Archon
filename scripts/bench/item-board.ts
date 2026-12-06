/**
 * Console board load benchmark (#6723). Run by hand; no test suite or CI job runs it.
 *
 * Seeds one project with --items items on a scratch SQLite database, then times the window
 * reads the console board makes, through the same source the server builds
 * (`attentionQueueSource` over the real store and adapter):
 *   a. one page: `states` = every standing state, since 1970, limit 100;
 *   b. a full paged load: that page, then every `next` cursor to the end (the board before #6723);
 *   c. a full load in one answer: the same read with `all` (the board after #6723).
 * Each item gets one to four runs of mixed status spread over a year; a share of the runs have
 * child runs, some two levels deep, and a few items are linked, so standings vary.
 *
 * Usage (from the repository root; --no-env-file keeps a .env DATABASE_URL out):
 *   bun --no-env-file run scripts/bench/item-board.ts [--items 2000] [--reads a,b,c] [--json]
 *
 * The database is a file in a new temp directory, removed at the end, on failure and on Ctrl-C.
 * Numbers depend on the machine and the data is synthetic: compare runs made on one machine.
 * To compare two versions, copy this folder into a checkout of each and run it there; a
 * checkout without `all` answers (c) with one page, so pass `--reads a,b` there.
 */
import { Database } from 'bun:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values: flags } = parseArgs({
  options: {
    items: { type: 'string', default: '2000' },
    reads: { type: 'string', default: 'a,b,c' },
    json: { type: 'boolean', default: false },
  },
});

const itemCount = Number(flags.items);
if (!Number.isInteger(itemCount) || itemCount < 1)
  throw new Error('--items must be a positive whole number');
const reads = new Set(flags.reads.split(','));
for (const read of reads)
  if (!['a', 'b', 'c'].includes(read)) throw new Error(`--reads takes a, b and c, not ${read}`);

const tempDir = await mkdtemp(join(tmpdir(), 'archon-item-board-bench-'));
const cleanup = (): Promise<void> => rm(tempDir, { recursive: true, force: true });
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    void cleanup().finally(() => process.exit(130));
  });

// Set before the first import of @archon/core, which reads them when it opens the database.
// An empty DATABASE_URL selects SQLite.
process.env.ARCHON_HOME = join(tempDir, 'home');
process.env.DATABASE_URL = '';

const PROJECT = 'bench/board';

// A fixed-seed generator, so two checkouts seed the same data.
let seed = 6723;
function random(): number {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}

function sqliteTime(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

/** Write the items, their runs and child runs, and a few links, in one transaction. */
function seedItems(file: string): { runs: number } {
  const db = new Database(file);
  db.run('PRAGMA busy_timeout = 5000');
  let runs = 0;
  db.transaction(() => {
    db.run(
      "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ('bench', 'cli', 'bench')"
    );
    const item = db.prepare(
      'INSERT INTO remote_agent_items (id, project_key, key) VALUES (?, ?, ?)'
    );
    const run = db.prepare(
      `INSERT INTO remote_agent_workflow_runs
         (id, conversation_id, workflow_name, user_message, status, completed_outcome,
          started_at, completed_at, last_activity_at, item_id, parent_run_id)
       VALUES (?, 'bench', ?, '', ?, ?, ?, ?, ?, ?, ?)`
    );
    const link = db.prepare(
      "INSERT INTO remote_agent_item_links (from_item_id, to_item_id, kind, via) VALUES (?, ?, ?, 'cli')"
    );
    const start = Date.parse('2025-01-01T00:00:00Z');
    const year = 365 * 24 * 60 * 60 * 1000;
    const addRun = (
      id: string,
      itemId: string | null,
      parent: string | null,
      startedAt: number,
      depth: number
    ): void => {
      const pick = random();
      const status =
        pick < 0.6 ? 'completed' : pick < 0.8 ? 'failed' : pick < 0.9 ? 'running' : 'cancelled';
      const ended = status === 'running' ? null : sqliteTime(startedAt + 30 * 60 * 1000);
      run.run(
        id,
        random() < 0.5 ? 'build' : 'review',
        status,
        status === 'completed' ? 'approved' : null,
        sqliteTime(startedAt),
        ended,
        ended ?? sqliteTime(startedAt),
        itemId,
        parent
      );
      runs += 1;
      if (depth < 2 && random() < 0.3) {
        const children = 1 + Math.floor(random() * 3);
        for (let c = 0; c < children; c++)
          addRun(`${id}-c${String(c)}`, null, id, startedAt + 60_000, depth + 1);
      }
    };
    for (let i = 0; i < itemCount; i++) {
      const itemId = `item-${String(i).padStart(6, '0')}`;
      item.run(itemId, PROJECT, `issue-${String(i)}`);
      const own = 1 + Math.floor(random() * 4);
      let at = start + Math.floor(random() * year);
      for (let r = 0; r < own; r++) {
        addRun(`${itemId}-r${String(r)}`, itemId, null, at, 0);
        at += 60 * 60 * 1000 * (1 + Math.floor(random() * 48));
      }
      // One item in fifty is part of the one before it, one in fifty depends on it.
      if (i > 0 && i % 50 === 0)
        link.run(itemId, `item-${String(i - 1).padStart(6, '0')}`, 'part_of');
      if (i > 0 && i % 50 === 25)
        link.run(itemId, `item-${String(i - 1).padStart(6, '0')}`, 'depends_on');
    }
  })();
  db.close();
  return { runs };
}

async function timed<T>(read: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const began = performance.now();
  const value = await read();
  return { ms: Math.round(performance.now() - began), value };
}

try {
  const { closeDatabase, getDatabase, getSqliteDbPath } = await import(
    '@archon/core/db/connection'
  );
  const { attentionQueueSource } = await import('@archon/core/operations/attention-queue');
  const { createWorkflowHostStore } = await import('@archon/core/workflows/sql-host');
  const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
  const { readItemWindow } = await import('../../packages/workflows/src/item-window');
  const { ITEM_STANDING_STATES } = await import('../../packages/workflows/src/item-standing');

  // Opening the database creates the schema the seed writes into.
  await getDatabase().query('SELECT 1');
  const seeded = seedItems(getSqliteDbPath());
  const source = attentionQueueSource(createWorkflowStore(), createWorkflowHostStore().isolation);
  const query = { since: '1970-01-01', states: ITEM_STANDING_STATES };

  const results: Record<string, { ms: number; items: number; requests: number }> = {};
  let totals: unknown = null;
  if (reads.has('a')) {
    const page = await timed(() => readItemWindow(source, PROJECT, { ...query, limit: 100 }));
    results.a = { ms: page.ms, items: page.value.items.length, requests: 1 };
    totals = page.value.totals;
  }
  if (reads.has('b')) {
    const full = await timed(async () => {
      let page = await readItemWindow(source, PROJECT, { ...query, limit: 100 });
      let items = page.items.length;
      let requests = 1;
      while (page.next !== null) {
        page = await readItemWindow(source, PROJECT, {
          states: query.states,
          after: page.next,
          limit: 100,
        });
        items += page.items.length;
        requests += 1;
      }
      return { items, requests };
    });
    results.b = { ms: full.ms, ...full.value };
  }
  if (reads.has('c')) {
    const whole = await timed(() => readItemWindow(source, PROJECT, { ...query, all: true }));
    results.c = { ms: whole.ms, items: whole.value.items.length, requests: 1 };
  }
  await closeDatabase();

  if (flags.json) console.log(JSON.stringify({ items: itemCount, ...seeded, totals, results }));
  else {
    console.log(`${String(itemCount)} items, ${String(seeded.runs)} runs`);
    if (totals !== null) console.log(`standing: ${JSON.stringify(totals)}`);
    const label = { a: 'one page (limit 100)', b: 'full paged load', c: 'full load, all' };
    for (const [read, result] of Object.entries(results))
      console.log(
        `${read}. ${label[read as keyof typeof label].padEnd(22)} ${String(result.ms).padStart(8)} ms  ${String(result.items)} items in ${String(result.requests)} request(s)`
      );
  }
} finally {
  await cleanup();
}
