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
import { RESTART_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { listStoppedItemRuns } from './item-stops';
import { listTrackerCandidateRuns, listTrackerResultsOwed } from './item-tracker';
import { answeredBy, type RefusedStartRow } from './replaced-starts';
import { listNotifiedTerminalRuns, settleNotifiedRuns } from './push-notice-runs';
import { listFailedRunMarks, listStoredRefusedStartMarks } from './stop-marks';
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

test('what stopped around a time is read from its window alone', async () => {
  const spans = [{ codebaseId: crypto.randomUUID(), from: new Date(0), to: new Date() }];
  const runs = await planOf(() => listFailedRunMarks(spans));
  expect(runs).toMatch(
    /^SEARCH r USING INDEX idx_workflow_runs_ended_failed \(<expr>>\? AND <expr><\?\)/m
  );
  const starts = await planOf(() => listStoredRefusedStartMarks(spans));
  expect(starts).toMatch(
    /SEARCH b USING INDEX idx_start_binding_refused \(refused_at>\? AND refused_at<\?\)/
  );
  expect(starts).toMatch(
    /SEARCH b USING INDEX idx_start_binding_status_updated \(preparation_status=\? AND updated_at>\? AND updated_at<\?\)/
  );
});

test('the queue order finds the items of queued starts by resource, not among every start', async () => {
  const plan = await planOf(() => listQueuedStartsOffHosts([]));
  expect(plan).toMatch(
    /^SEARCH queued USING INDEX idx_resource_start_queue \(resource_key=\? AND status=\?\)/m
  );
});

test.each([
  ['a refused start', 0],
  ['one an older binary recorded', null],
])('the run that answers %s finds each receipt by its key', async (_name, item_ends_seen) => {
  const db = getDatabase();
  const now = new Date().toISOString();
  const refused: RefusedStartRow = {
    receipt_id: crypto.randomUUID(),
    binding_id: 'b',
    start_id: null,
    codebase_id: null,
    host_id: null,
    intent: { launch: { cwd: '/c', workflowName: 'plan' } },
    item_key: 'issue-1',
    refusal: null,
    runs_seen_recorded: 1,
    item_ends_seen,
    replaced_at: null,
    replaced_by: null,
    updated_at: now,
    source_instance_id: RESTART_SOURCE_ACTOR,
    source_actor: JSON.stringify({ source: RESTART_SOURCE_ACTOR, id: crypto.randomUUID() }),
    delivery_id: null,
    fired_source: null,
    received_at: now,
  };
  const plan = await planOf(() =>
    answeredBy((sql, params) => db.query(sql, params), refused, crypto.randomUUID())
  );
  expect(plan).toMatch(/^SEARCH sibling USING .*\(id=\?\)/m);
  expect(plan).not.toMatch(/^SCAN s$/m);
});
