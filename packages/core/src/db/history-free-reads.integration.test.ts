// @archon-test-isolated
/**
 * The reads a background pass repeats all day find what they need through an index that holds no
 * settled run, so an old install pays what a new one does. Each is explained as it ships.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { listStoppedItemRuns } from './item-stops';
import { listTrackerCandidateRuns, listTrackerResultsOwed } from './item-tracker';
import { laterWorkOn } from './replaced-starts';
import { listNotifiedTerminalRuns, settleNotifiedRuns } from './push-notice-runs';
import { listQueuedStartsOffHosts } from './undrained-queue';

const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root = '';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-history-free-'));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
});

afterEach(async () => {
  await closeDatabase();
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await removeTempTree(root);
});

/** The plan of the last statement `read` ran. */
async function planOf(read: () => Promise<unknown>): Promise<string> {
  const query = spyOn(getDatabase(), 'query');
  let sql: string;
  let params: unknown[];
  try {
    await read();
    const last = query.mock.calls.at(-1);
    if (last === undefined) throw new Error('the read ran no statement');
    [sql, params = []] = last;
  } finally {
    query.mockRestore();
  }
  // The adapter runs EXPLAIN as a mutation and drops its rows, so read the plan directly.
  const raw = new Database(join(root, 'archon.db'), { readonly: true });
  try {
    return raw
      .query<{ detail: string }, SQLQueryBindings[]>(
        `EXPLAIN QUERY PLAN ${sql.replace(/\$(\d+)/g, '?$1')}`
      )
      .all(...(params as SQLQueryBindings[]))
      .map(row => row.detail)
      .join('\n');
  } finally {
    raw.close();
  }
}

/** A read of every run by its status, or of every event of one type. */
const READS_HISTORY = /idx_workflow_runs_status_started|idx_workflow_events_type|^SCAN r$/m;

test.each([
  [
    'the stops of the whole install',
    () => listStoppedItemRuns(),
    ['idx_workflow_runs_open_failures', 'idx_workflow_runs_outcome_unknown'],
  ],
  [
    'the runs the item tracker shows',
    () => listTrackerCandidateRuns('acme/app', 'tracker:acme/app'),
    ['idx_workflow_runs_tracker_unsettled (item_id=?)'],
  ],
  [
    'the results the item tracker owes',
    () => listTrackerResultsOwed('acme/app', 'tracker:acme/app'),
    ['idx_workflow_runs_tracker_unsettled (item_id=?)'],
  ],
  [
    'the finish notices push owes',
    () => listNotifiedTerminalRuns(),
    ['idx_workflow_runs_push_unsettled'],
  ],
  [
    'the finished runs push has not settled',
    () => settleNotifiedRuns(),
    ['idx_workflow_runs_push_unsettled'],
  ],
])('%s are read without the settled runs', async (_name, read, indexes) => {
  const plan = await planOf(read);
  for (const index of indexes) expect(plan).toContain(index);
  expect(plan).not.toMatch(READS_HISTORY);
});

test('the queue order finds the items of queued starts by resource, not among every start', async () => {
  const plan = await planOf(() => listQueuedStartsOffHosts([]));
  expect(plan).toMatch(
    /^SEARCH queued USING INDEX idx_resource_start_queue \(resource_key=\? AND status=\?\)/m
  );
});

test('later work on a refused start finds each receipt by its key', async () => {
  const db = getDatabase();
  const refusal = { receiptId: crypto.randomUUID(), bindingId: 'b' };
  const plan = await planOf(() =>
    laterWorkOn((sql, params) => db.query(sql, params), refusal, crypto.randomUUID())
  );
  expect(plan).toMatch(/^SEARCH sibling USING .*\(id=\?\)/m);
});
