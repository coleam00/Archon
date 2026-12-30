// @archon-test-isolated
/**
 * A binding whose preparer died stays `preparing`, and nothing prepares it again. The
 * attention queue lists it once this process can prove the preparer gone, and never on a
 * guess: a live preparer, one with no record, or one on another host is not listed.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtemp, realpath } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { listAttentionQueue, readAttentionList } from '@archon/workflows/attention-queue';
import { projectRef } from '@archon/workflows/project-ref';
import { readItem } from '@archon/workflows/item-read';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { createWorkflowStore } from '../workflows/store-adapter';
import { attentionQueueSource } from '../operations/attention-queue';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-preparation-lost-')));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
  await getDatabase().query(
    `INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Test')`,
    [USER_ID]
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

/** A receipt with one binding of `workflow` on item `issue-1`, claimed for preparation. */
async function claimed(store: ReturnType<typeof createWorkflowStore>, itemKey = 'issue-1') {
  const receiptId = crypto.randomUUID();
  await store.acceptStartReceipt({
    receipt: {
      id: receiptId,
      sourceInstanceId: 'source',
      deliveryId: null,
      contentDigest: receiptId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
      itemKey,
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: 'build',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: USER_ID,
        resource: 'pool',
        capacity: 1,
        overlap: 'queue',
        launch: { cwd: root, workflowName: 'build', inputs: {}, isolation: { kind: 'in-place' } },
      },
    ],
  });
  const identity = { receiptId, bindingId: 'build', ownerId: crypto.randomUUID() };
  expect(await store.claimStartBindingPreparation(identity)).toBe(true);
  return identity;
}

async function setPreparer(receiptId: string, preparer: unknown): Promise<void> {
  await getDatabase().query(
    'UPDATE remote_agent_start_receipt_bindings SET preparation_process = $2 WHERE receipt_id = $1',
    [receiptId, preparer === null ? null : JSON.stringify(preparer)]
  );
}

/** A pid on this host that no process has any more. */
async function exitedPid(): Promise<number> {
  const child = Bun.spawn(['true']);
  await child.exited;
  return child.pid;
}

test('a binding whose preparer is gone is listed with its recovery, and only then', async () => {
  const store = createWorkflowStore();
  const source = attentionQueueSource(store, {
    findLatestByCodebaseAndWorkingPath: async () => null,
    listActive: async () => [],
  });
  const lost = async () =>
    (await listAttentionQueue(source)).filter(
      item => 'kind' in item && item.kind === 'preparation_lost'
    );
  const identity = await claimed(store);

  // Claimed by this live process: not listed.
  expect(await lost()).toEqual([]);
  // Claimed by an older binary, which records no process: unknown, not listed.
  await setPreparer(identity.receiptId, null);
  expect(await lost()).toEqual([]);
  // On another host: unknown, not listed.
  const pid = await exitedPid();
  await setPreparer(identity.receiptId, { host: `${hostname()}-other`, pid, instance: 'x' });
  expect(await lost()).toEqual([]);

  // On this host, and no process has its pid: gone.
  await setPreparer(identity.receiptId, { host: hostname(), pid, instance: 'x' });
  expect(await lost()).toEqual([
    expect.objectContaining({
      kind: 'preparation_lost',
      ref: `preparing:${identity.receiptId}:build`,
      start: {
        startId: (await store.getStartReceipt(identity.receiptId))?.bindings[0]?.startId,
        receiptId: identity.receiptId,
        bindingId: 'build',
        hostId: 'host',
        workflow: 'build',
        itemKey: 'issue-1',
        ownerId: identity.ownerId,
      },
      pausedAt: expect.any(String),
    }),
  ]);

  // The recovery it names returns the binding to pending, which closes it.
  expect(await store.resetStartBindingPreparation(identity)).toBe(true);
  expect(await lost()).toEqual([]);
  const row = await getDatabase().query<{ preparation_process: string | null }>(
    'SELECT preparation_process FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
    [identity.receiptId]
  );
  expect(row.rows[0]?.preparation_process ?? null).toBeNull();
});

test("a lost preparation whose binding does not read is in every project's list with why, until it is recovered", async () => {
  const store = createWorkflowStore();
  const source = attentionQueueSource(store, {
    findLatestByCodebaseAndWorkingPath: async () => null,
    listActive: async () => [],
  });
  const identity = await claimed(store);
  await setPreparer(identity.receiptId, {
    host: hostname(),
    pid: await exitedPid(),
    instance: 'x',
  });
  const project = projectRef('acme/widgets', null);
  const query = { scope: { kind: 'project' as const, project }, labels: {} };
  const inProject = async () =>
    (await readAttentionList(source, { ...query, order: { by: 'age' } })).items;
  // Readable, it is in its own project's list only; this one's checkout is no project's.
  expect(await listAttentionQueue(source)).toHaveLength(1);
  expect(await inProject()).toEqual([]);
  await getDatabase().query(
    "UPDATE remote_agent_start_receipt_bindings SET intent = '{' WHERE receipt_id = $1",
    [identity.receiptId]
  );
  expect(await inProject()).toMatchObject([
    {
      kind: 'preparation_lost',
      ref: `preparing:${identity.receiptId}:build`,
      start: {
        ownerId: identity.ownerId,
        unread: expect.stringContaining(
          `Unreadable start binding 'build' of receipt '${identity.receiptId}'`
        ),
      },
    },
  ]);
  expect(await store.resetStartBindingPreparation(identity)).toBe(true);
  expect(await listAttentionQueue(source)).toEqual([]);
});

test('the item read lists a binding being prepared, and stands stopped once its preparer is gone', async () => {
  const store = createWorkflowStore();
  const source = attentionQueueSource(store, {
    findLatestByCodebaseAndWorkingPath: async () => null,
    listActive: async () => [],
  });
  const codebaseId = crypto.randomUUID();
  await getDatabase().query(
    `INSERT INTO remote_agent_codebases (id, name, default_cwd, ai_assistant_type) VALUES ($1, 'test', $2, 'claude')`,
    [codebaseId, root]
  );
  const onItem = async (key: string) => {
    const run = await store.createWorkflowRun({
      workflow_name: 'plan',
      user_message: '',
      codebase_id: codebaseId,
      item_key: key,
    });
    await store.claimPendingWorkflowRun(run.id);
    await store.completeWorkflowRun(run.id, { duration_ms: 1 });
    return store.getItem(String(run.item_id));
  };
  const item = await onItem('issue-1');
  await onItem('issue-2');
  const reads = spyOn(store, 'listPreparingStarts');
  const read = async () => {
    reads.mockClear();
    const result = await readItem(source, String(item?.projectKey), 'issue-1');
    // One read of the preparing starts serves both `preparing` and the item's questions.
    expect(reads).toHaveBeenCalledTimes(1);
    return result;
  };
  const identity = await claimed(store);
  // Another item's preparation is not this item's.
  await claimed(store, 'issue-2');
  // A claim held since a known time; a rewrite of its intent under the same owner keeps it.
  const claimedAt = '2026-01-02T03:04:05.000Z';
  await getDatabase().query(
    'UPDATE remote_agent_start_receipt_bindings SET updated_at = $2 WHERE receipt_id = $1',
    [identity.receiptId, '2026-01-02 03:04:05']
  );
  expect(
    await store.replaceStartBindingIntent({
      ...identity,
      intent: {
        bindingId: 'build',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: USER_ID,
        resource: 'pool',
        capacity: 1,
        overlap: 'queue',
        launch: { cwd: root, workflowName: 'build', inputs: {}, isolation: { kind: 'in-place' } },
      },
    })
  ).toBe(true);
  const preparing = {
    receiptId: identity.receiptId,
    bindingId: 'build',
    hostId: 'host',
    workflow: 'build',
    ownerId: identity.ownerId,
    claimedAt,
  };

  // Claimed by this live process, and then by one with no record: the preparer may be alive,
  // so the start is on the item with its owner and claim time, and the item is queued.
  for (const preparer of ['live', null] as const) {
    if (preparer === null) await setPreparer(identity.receiptId, null);
    expect(await read()).toMatchObject({
      standing: { state: 'queued' },
      preparing: [preparing],
      questions: [],
    });
  }

  // Once this process can prove the preparer gone, the item's question is attention's entry.
  await setPreparer(identity.receiptId, {
    host: hostname(),
    pid: await exitedPid(),
    instance: 'x',
  });
  const [lost] = (await listAttentionQueue(source)).filter(
    entry => 'kind' in entry && entry.kind === 'preparation_lost'
  );
  if (lost === undefined || isAttentionDegraded(lost))
    throw new Error('Expected a lost preparation');
  expect(lost).toMatchObject({
    start: { receiptId: identity.receiptId, bindingId: 'build', ownerId: identity.ownerId },
  });
  const after = await read();
  expect(after).toMatchObject({ standing: { state: 'stopped' }, preparing: [preparing] });
  expect(after?.questions).toEqual([lost]);
});
