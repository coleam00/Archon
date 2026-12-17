// @archon-test-isolated
/**
 * The attention feed across two handles on one SQLite file, as two processes hold it: the feed
 * runs over the SQL store as every surface builds it (`createWorkflowStore`,
 * `attentionQueueSource`), and a write through the other handle wakes it well inside the
 * backstop, after one read when it starts and one when it is woken.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { ATTENTION_BACKSTOP_MS, readAttentionQueueItem } from '@archon/workflows/attention-queue';
import { SqliteAdapter } from './adapters/sqlite';

// The process's database is a scratch home's, opened by the store the surfaces use.
const home = await mkdtemp(join(tmpdir(), 'attention-sequence-'));
process.env.ARCHON_HOME = home;
delete process.env.DATABASE_URL;
const { closeDatabase, getDatabase, getSqliteDbPath } = await import('./connection');
const { createWorkflowStore } = await import('../workflows/store-adapter');
const { createWorkflowHostStore } = await import('../workflows/sql-host');
const { attentionQueueSource } = await import('../operations/attention-queue');
const { attentionOperationEntries } = await import('../operations/attention-operations');
const { invokeOperation } = await import('../operations/operation');

const operator = { kind: 'operator', declared: 'maintainer' } as const;

afterAll(async () => {
  await closeDatabase();
  await removeTempTree(home);
});

test('a write through another handle wakes the attention feed at once, after one read', async () => {
  const store = createWorkflowStore();
  const codebaseId = crypto.randomUUID();
  await getDatabase().query(
    "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'demo', '/demo')",
    [codebaseId]
  );
  const run = await store.createWorkflowRun({
    workflow_name: 'build',
    user_message: '',
    codebase_id: codebaseId,
    item_key: 'issue-1',
  });
  await store.claimPendingWorkflowRun(run.id);
  await store.pauseWorkflowRunForWait(
    run.id,
    {
      owner: 'node',
      nodeId: 'decide',
      kind: 'attention',
      form: 'select',
      options: [{ id: 'apply' }, { id: 'discard' }],
      pauseId: 'decide-1',
      waitingSince: new Date().toISOString(),
      message: 'Apply the changes?',
    },
    { kind: 'started', stepName: 'decide' }
  );

  let reads = 0;
  const counted = {
    ...store,
    listAttentionQueueRows: () => {
      reads += 1;
      return store.listAttentionQueueRows();
    },
  };
  const queue = attentionQueueSource(counted, {
    findLatestByCodebaseAndWorkingPath: async () => null,
    listActive: async () => [],
  });
  const deps = { queue, runTargets: { codebases: createWorkflowHostStore().codebases } };
  const feed = (input: Record<string, unknown>) =>
    invokeOperation(attentionOperationEntries.attentionFeed, deps, input, operator, 'cli');
  const first = await feed({});
  if (!first.ok) throw new Error('the feed refused');
  const item = await readAttentionQueueItem(queue, run.id);
  if (item === null || item === undefined) throw new Error('the wait is not in the queue');

  reads = 0;
  const waiting = feed({ after: first.result.cursor, timeout: 60 });
  await Bun.sleep(600);
  expect(reads).toBe(1);

  // Another process claims the question: a write that changes the item and no other row.
  const writer = new SqliteAdapter(getSqliteDbPath());
  try {
    const writtenAt = Date.now();
    await writer.query(
      "INSERT INTO remote_agent_attention_claims (ref, by_declared, lease_ends_at) VALUES ($1, 'other', '2099-01-01T00:00:00.000Z')",
      [item.ref]
    );
    const waited = await waiting;
    expect(Date.now() - writtenAt).toBeLessThan(ATTENTION_BACKSTOP_MS / 4);
    expect(waited).toMatchObject({
      ok: true,
      result: {
        outcome: 'changed',
        items: [{ ref: item.ref, claim: { by: { declared: 'other' } } }],
      },
    });
    expect(reads).toBe(2);
  } finally {
    await writer.close();
  }
});
