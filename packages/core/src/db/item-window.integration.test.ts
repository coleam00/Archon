// @archon-test-isolated
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTempTree } from '@archon/paths/test-utils';
import { heldRunOf } from '@archon/workflows/attention-queue';
import { ITEM_STANDING_STATES } from '@archon/workflows/item-standing';
import { readItemWindow } from '@archon/workflows/item-window';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { createWorkflowStore } from '../workflows/store-adapter';
import { attentionQueueSource } from '../operations/attention-queue';
import { createWorkflowRun, getWorkflowRun } from './workflows';

/**
 * The board's read (`readItemWindow` with `all`) over the real store: an item stands by the
 * questions of every run below its own, found by `getItemRuns`' recursive walk.
 */

const store = createWorkflowStore();
const CODEBASE_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '22222222-2222-4222-8222-222222222222';
let root = '';
const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-item-window-'));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
  await getDatabase().query(
    `INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Test')`,
    [USER_ID]
  );
  await getDatabase().query(
    `INSERT INTO remote_agent_codebases (id, name, default_cwd, ai_assistant_type) VALUES ($1, 'test', '/tmp/test', 'claude')`,
    [CODEBASE_ID]
  );
});

afterEach(async () => {
  await closeDatabase();
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await removeTempTree(root);
});

async function run(fields: { item_key?: string; parent_run_id?: string }): Promise<string> {
  const created = await createWorkflowRun({
    id: crypto.randomUUID(),
    workflow_name: fields.item_key === undefined ? 'sub' : 'build',
    codebase_id: CODEBASE_ID,
    user_message: '',
    origin: { userId: USER_ID },
    ...fields,
  });
  return created.id;
}

async function set(id: string, status: string, metadata: Record<string, unknown> = {}) {
  await getDatabase().query(
    'UPDATE remote_agent_workflow_runs SET status = $1, metadata = $2 WHERE id = $3',
    [status, JSON.stringify(metadata), id]
  );
}

test("a grandchild run's open question places its item as waiting on the board's read", async () => {
  // The item's own run ended; only a run two levels below it still asks.
  const own = await run({ item_key: 'issue-1' });
  const child = await run({ parent_run_id: own });
  const grandchild = await run({ parent_run_id: child });
  await set(own, 'completed');
  await set(child, 'completed');
  await set(grandchild, 'paused', {
    wait: {
      owner: 'node',
      nodeId: 'review',
      kind: 'attention',
      pauseId: 'review-1',
      waitingSince: '2026-01-01T00:00:00.000Z',
      message: 'Approve?',
    },
  });

  const item = await store.getItem(String((await getWorkflowRun(own))?.item_id));
  const projectKey = String(item?.projectKey);
  const source = attentionQueueSource(store, {
    findLatestByCodebaseAndWorkingPath: async () => null,
    listActive: async () => [],
  });
  const board = await readItemWindow(source, projectKey, {
    since: '1970-01-01',
    states: ITEM_STANDING_STATES,
    all: true,
  });
  expect(board.items.map(read => [read.item.key, read.standing.state])).toEqual([
    ['issue-1', 'waiting'],
  ]);
  expect(board.items[0]?.questions.map(question => heldRunOf(question)?.id)).toEqual([grandchild]);
  expect(board.totals?.waiting).toBe(1);
  expect((await store.getItemRuns(projectKey, 'issue-1'))?.descendantIds.sort()).toEqual(
    [child, grandchild].sort()
  );
});
