// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { listTrackerResultsOwed } from './item-tracker';

const PROJECT = 'proj';
const DESTINATION = 'tracker:proj/repo';
const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root = '';

const RUN = (n: number): string => `a0000000-0000-4000-8000-00000000000${String(n)}`;
const CONVERSATION = '11111111-1111-4111-8111-111111111111';

interface LedgerRow {
  run: string;
  /** The ledger rows for this run, in the order they were recorded. */
  keys: string[];
  /** Defaults to the tracker's own destination. */
  destination?: string;
}

/** One item of `project`, with the runs on it and their ledger rows. */
async function addItem(
  key: string,
  project: string,
  runs: { id: string; status: string }[],
  ledger: LedgerRow[]
): Promise<void> {
  const db = getDatabase();
  const itemId = crypto.randomUUID();
  await db.query(`INSERT INTO remote_agent_items (id, project_key, key) VALUES ($1, $2, $3)`, [
    itemId,
    project,
    key,
  ]);
  for (const run of runs) {
    await db.query(
      `INSERT INTO remote_agent_workflow_runs
         (id, conversation_id, workflow_name, user_message, status, item_id)
       VALUES ($1, $2, 'test', '', $3, $4)`,
      [run.id, CONVERSATION, run.status, itemId]
    );
  }
  // The `assign_order` trigger decides which ledger row is newest, so insert order is
  // the order. A row written before the column existed keeps a NULL order, and every
  // such row ties at the bottom — the shape two ended runs of one item tie in.
  for (const row of ledger) {
    for (const written of row.keys) {
      await db.query(
        `INSERT INTO remote_agent_workflow_events (workflow_run_id, event_type, data)
         VALUES ($1, 'attention_notice_sent', $2)`,
        [
          row.run,
          JSON.stringify({
            destination: row.destination ?? DESTINATION,
            key: written,
          }),
        ]
      );
    }
  }
}

async function seed(): Promise<void> {
  await getDatabase().query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ($1, 'test', 'test')`,
    [CONVERSATION]
  );
  // Two owed items, deliberately: a read that lost its item filter would answer the
  // first of them, and the caller takes the first row.
  await addItem(
    'issue-owed-first',
    PROJECT,
    [{ id: RUN(1), status: 'completed' }],
    [{ run: RUN(1), keys: ['started:0', 'terminal:0'] }]
  );
  await addItem(
    'issue-owed-second',
    PROJECT,
    [{ id: RUN(2), status: 'completed' }],
    [{ run: RUN(2), keys: ['terminal:0'] }]
  );
  // The result was posted after the terminal row, so nothing is owed.
  await addItem(
    'issue-posted',
    PROJECT,
    [{ id: RUN(3), status: 'completed' }],
    [{ run: RUN(3), keys: ['terminal:0', 'result'] }]
  );
  // The result waits for the live run on the item.
  await addItem(
    'issue-live',
    PROJECT,
    [
      { id: RUN(4), status: 'completed' },
      { id: RUN(5), status: 'running' },
    ],
    [{ run: RUN(4), keys: ['terminal:0'] }]
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-tracker-owed-'));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
  await seed();
});

afterEach(async () => {
  await closeDatabase();
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await removeTempTree(root);
});

describe('the tracker read of owed results', () => {
  test('a result is owed until a result row follows its terminal row', async () => {
    // The read has no order; the caller uses only membership.
    const owed = (await listTrackerResultsOwed(PROJECT, DESTINATION)).sort(
      (a, b) => a.itemKey.localeCompare(b.itemKey) || a.runId.localeCompare(b.runId)
    );
    expect(owed).toEqual([
      { itemKey: 'issue-live', runId: RUN(4), waits: true },
      { itemKey: 'issue-owed-first', runId: RUN(1), waits: false },
      { itemKey: 'issue-owed-second', runId: RUN(2), waits: false },
    ]);
  });

  test('the keyed read returns only the item it names', async () => {
    // Two items are owed; a read that lost its item filter would answer the first.
    expect(await listTrackerResultsOwed(PROJECT, DESTINATION, 'issue-owed-second')).toEqual([
      { itemKey: 'issue-owed-second', runId: RUN(2), waits: false },
    ]);
    expect(await listTrackerResultsOwed(PROJECT, DESTINATION, 'issue-posted')).toEqual([]);
  });

  test('the ledger of an item whose runs are all settled is never read', async () => {
    const db = getDatabase();
    await db.query(
      `UPDATE remote_agent_workflow_runs
          SET completed_at = '2027-01-01 00:00:00', tracker_settled_end = '2027-01-01 00:00:00'
        WHERE id = $1`,
      [RUN(3)]
    );
    // A row that is no JSON fails any read that looks into it.
    await db.query(
      "UPDATE remote_agent_workflow_events SET data = '{' WHERE workflow_run_id = $1 AND event_type = 'attention_notice_sent'",
      [RUN(3)]
    );
    const owed = await listTrackerResultsOwed(PROJECT, DESTINATION);
    expect(owed.map(row => row.runId).sort()).toEqual([RUN(1), RUN(2), RUN(4)]);
  });

  test('two ended runs of one item tie, and both results stay owed', async () => {
    await addItem(
      'issue-tied',
      PROJECT,
      [
        { id: RUN(6), status: 'completed' },
        { id: RUN(7), status: 'completed' },
      ],
      [
        { run: RUN(6), keys: ['terminal:0'] },
        { run: RUN(7), keys: ['terminal:0'] },
      ]
    );
    await getDatabase().query(
      `UPDATE remote_agent_workflow_events SET event_order = NULL
        WHERE workflow_run_id IN ($1, $2)`,
      [RUN(6), RUN(7)]
    );
    const owed = await listTrackerResultsOwed(PROJECT, DESTINATION, 'issue-tied');
    expect(owed.map(row => row.runId).sort()).toEqual([RUN(6), RUN(7)]);
  });

  test('another project’s item key and another destination’s result do not mix in', async () => {
    await addItem(
      'issue-owed-first',
      'other-project',
      [{ id: RUN(8), status: 'completed' }],
      [{ run: RUN(8), keys: ['terminal:0'] }]
    );
    // A result recorded later on a different destination says nothing about this one.
    await getDatabase().query(
      `INSERT INTO remote_agent_workflow_events (workflow_run_id, event_type, data)
       VALUES ($1, 'attention_notice_sent', $2)`,
      [RUN(1), JSON.stringify({ destination: 'tracker:elsewhere/repo', key: 'result' })]
    );
    expect(await listTrackerResultsOwed(PROJECT, DESTINATION, 'issue-owed-first')).toEqual([
      { itemKey: 'issue-owed-first', runId: RUN(1), waits: false },
    ]);
    expect(await listTrackerResultsOwed('other-project', DESTINATION)).toEqual([
      { itemKey: 'issue-owed-first', runId: RUN(8), waits: false },
    ]);
  });
});
