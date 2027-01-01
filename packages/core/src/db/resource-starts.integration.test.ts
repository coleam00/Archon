import { create as createIsolationEnvironment } from './isolation-environments';
import { pauseAtAttention } from '../test/pause-at-attention';
import { toBranchName } from '@archon/git';
// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import { removeTempTree } from '@archon/paths/test-utils';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { createWorkflowStore } from '../workflows/store-adapter';
import { SourceReceiptDigestConflictError } from '@archon/workflows/resource-start-store';
const {
  listStartReceipts,
  acceptStartReceipt,
  admitResourceStart,
  completeStartBindingPreparation,
  drainResourceStarts,
  getResourceStartRequest,
  getStartReceipt,
  withdrawQueuedResourceStart,
} = createWorkflowStore();
import { addResourceSlotHolder, liveResourceSlotHolders, lockResourceSlot } from './resource-slots';
import {
  resourceStartIntentSchema,
  type PreparedWorkflowLaunch,
  type SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import {
  claimPendingWorkflowRun,
  completeWorkflowRun,
  failWorkflowRun,
  getWorkflowRun,
  resumeWorkflowRun,
  WorkflowResourceBusyError,
} from './workflows';
import { getItemRuns } from './items';
import { acceptStartReceipt as acceptReceiptIn } from './start-receipt-writes';
import { CheckoutCodebaseAmbiguousError } from '../services/codebase-checkout-resolver';
import { shippedIntentSchema } from './shipped-intent.test-fixture';

let root = '';
const CODEBASE_ID = '33333333-3333-4333-8333-333333333333';
const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;

function launch(id: string): PreparedWorkflowLaunch {
  return {
    version: 2,
    run: {
      id,
      workflow_name: 'test',
      origin: {
        conversationId: '11111111-1111-4111-8111-111111111111',
        userId: '22222222-2222-4222-8222-222222222222',
      },
      codebase_id: CODEBASE_ID,
      user_message: '',
      metadata: {},
    },
    execution: {
      cwd: `/tmp/test/${id}`,
      conversationId: 'conversation',
      isolation: { kind: 'in-place' },
    },
  };
}

async function holdSqliteWriterLock(): Promise<ReturnType<typeof Bun.spawn>> {
  const child = Bun.spawn(
    [
      'bun',
      '-e',
      `import { SqliteAdapter } from './packages/core/src/db/adapters/sqlite.ts';
       import { join } from 'node:path';
       const db = new SqliteAdapter(join(process.env.ARCHON_HOME, 'archon.db'));
       await db.query('BEGIN IMMEDIATE');
       console.log('locked');
       await Bun.sleep(200);
       await db.query('COMMIT');
       await db.close();`,
    ],
    {
      cwd: join(import.meta.dir, '../../../..'),
      env: { ...process.env, DATABASE_URL: '', ARCHON_HOME: root },
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );
  const reader = child.stdout.getReader();
  let output = '';
  while (!output.includes('locked')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    output += new TextDecoder().decode(chunk.value);
  }
  reader.releaseLock();
  expect(output).toContain('locked');
  return child;
}

/**
 * Runs `read` while a second connection holds SQLite's writer lock, until `read` returns or a
 * second has passed. A read returns; anything that needs the lock is still waiting: `'blocked'`.
 */
async function whileWriterLocked<T>(read: () => Promise<T>): Promise<T | 'blocked'> {
  const writer = new Database(join(root, 'archon.db'));
  writer.run('BEGIN IMMEDIATE');
  try {
    return await Promise.race([read(), Bun.sleep(1000).then(() => 'blocked' as const)]);
  } finally {
    writer.run('ROLLBACK');
    writer.close();
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-resource-start-'));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
  const db = getDatabase();
  await db.query(`INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Test')`, [
    '22222222-2222-4222-8222-222222222222',
  ]);
  await db.query(
    `INSERT INTO remote_agent_codebases (id, name, default_cwd, ai_assistant_type) VALUES ($1, 'test', '/tmp/test', 'claude')`,
    [CODEBASE_ID]
  );
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, user_id)
     VALUES ($1, 'test', 'test', $2)`,
    ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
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

describe('durable resource starts', () => {
  test('receipt inspection rejects invalid limits through the SQL store', async () => {
    for (const limit of [1.5, 0, 1001])
      await expect(listStartReceipts(limit)).rejects.toThrow('Receipt limit');
    expect(await listStartReceipts(1)).toEqual([]);
    expect(await listStartReceipts(1000)).toEqual([]);
  });

  test('paused ownership skips same-resource requests while unrelated resources progress', async () => {
    const owner = crypto.randomUUID();
    const skipped = crypto.randomUUID();
    const independent = crypto.randomUUID();
    await admitResourceStart({
      resource: 'shared',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(owner),
    });
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'paused', started_at = '2000-01-01' WHERE id = $1",
      [owner]
    );
    expect(
      await admitResourceStart({
        resource: 'shared',
        capacity: 1,
        hostId: 'other-host',
        overlap: 'skip',
        launch: launch(skipped),
      })
    ).toEqual({ status: 'skipped', requestId: skipped, blocker: { kind: 'run', id: owner } });
    expect(await drainResourceStarts({ resource: 'shared', hostId: 'other-host' })).toEqual([]);
    expect(
      await admitResourceStart({
        resource: 'independent',
        capacity: 1,
        hostId: 'host',
        overlap: 'skip',
        launch: launch(independent),
      })
    ).toEqual({ status: 'admitted', requestId: independent, runId: independent });
    expect(
      (
        await getDatabase().query('SELECT id FROM remote_agent_workflow_runs WHERE id = $1', [
          skipped,
        ])
      ).rowCount
    ).toBe(0);
  });

  test('cold drain retains an admitted pending blocker and abandonment fences a delayed launcher', async () => {
    const stranded = crypto.randomUUID();
    const queued = crypto.randomUUID();
    await admitResourceStart({
      resource: 'crash',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(stranded),
    });
    await admitResourceStart({
      resource: 'crash',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(queued),
    });
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET started_at = '2000-01-01' WHERE id = $1",
      [stranded]
    );
    expect(await drainResourceStarts({ resource: 'crash', hostId: 'host' })).toEqual([]);
    expect((await getResourceStartRequest(stranded))?.runStatus).toBe('pending');
    // The operator's explicit terminal action, not elapsed time, releases ownership.
    const { cancelWorkflowRun } = await import('./workflows');
    await cancelWorkflowRun(stranded);
    expect(await claimPendingWorkflowRun(stranded)).toBeNull();
    expect(await drainResourceStarts({ resource: 'crash', hostId: 'host' })).toEqual([
      { status: 'admitted', requestId: queued, runId: queued },
    ]);
    const claims = await Promise.all([
      claimPendingWorkflowRun(queued),
      claimPendingWorkflowRun(queued),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  test('FIFO follows admission order when timestamps tie and UUIDs sort in reverse', async () => {
    const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const first = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    for (const id of [owner, first, second]) {
      await admitResourceStart({
        resource: 'fifo',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: launch(id),
      });
    }
    await getDatabase().query(
      "UPDATE remote_agent_resource_start_requests SET created_at = '2026-09-22 10:00:00'"
    );
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [owner]
    );
    expect(await drainResourceStarts({ resource: 'fifo', hostId: 'host' })).toEqual([
      { status: 'admitted', requestId: first, runId: first },
    ]);
    expect((await getResourceStartRequest(second))?.status).toBe('queued');
  });

  test('admits one run, keeps the next request out of workflow rows, then drains it', async () => {
    const firstId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const secondId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    expect(
      await admitResourceStart({
        resource: 'repo:one',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: launch(firstId),
      })
    ).toEqual({ status: 'admitted', requestId: firstId, runId: firstId });
    expect(await getResourceStartRequest(firstId)).toMatchObject({
      status: 'admitted',
      runStatus: 'pending',
    });
    expect(
      await admitResourceStart({
        resource: 'repo:one',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: launch(secondId),
      })
    ).toEqual({ status: 'queued', requestId: secondId, blocker: { kind: 'run', id: firstId } });
    expect(await getResourceStartRequest(secondId)).toMatchObject({
      blocker: { kind: 'run', id: firstId },
      blockerRunStatus: 'pending',
    });
    expect(
      (
        await getDatabase().query('SELECT id FROM remote_agent_workflow_runs WHERE id = $1', [
          secondId,
        ])
      ).rowCount
    ).toBe(0);

    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [firstId]
    );
    expect(await drainResourceStarts({ resource: 'repo:one', hostId: 'host' })).toEqual([
      { status: 'admitted', requestId: secondId, runId: secondId },
    ]);
  });

  test('drains a version-1 launch queued by an older writer with its provenance as origin', async () => {
    const blockerId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const legacyId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    for (const id of [blockerId, legacyId]) {
      await admitResourceStart({
        resource: 'repo:legacy',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: launch(id),
      });
    }
    const stored = await getDatabase().query<{ launch: string }>(
      'SELECT launch FROM remote_agent_resource_start_requests WHERE id = $1',
      [legacyId]
    );
    // New launches store only the canonical origin.
    const written = JSON.parse(stored.rows[0]?.launch ?? 'null') as Record<string, unknown>;
    expect(written).toMatchObject({ version: 2, run: { origin: launch(legacyId).run.origin } });
    expect(JSON.stringify(written)).not.toContain('conversation_id');

    const { origin: _origin, ...run } = launch(legacyId).run;
    await getDatabase().query(
      'UPDATE remote_agent_resource_start_requests SET launch = $1 WHERE id = $2',
      [
        JSON.stringify({
          ...launch(legacyId),
          version: 1,
          run: {
            ...run,
            conversation_id: '11111111-1111-4111-8111-111111111111',
            user_id: '22222222-2222-4222-8222-222222222222',
          },
        }),
        legacyId,
      ]
    );
    expect((await getResourceStartRequest(legacyId))?.launch).toEqual(launch(legacyId));

    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [blockerId]
    );
    expect(await drainResourceStarts({ resource: 'repo:legacy', hostId: 'host' })).toEqual([
      { status: 'admitted', requestId: legacyId, runId: legacyId },
    ]);
    expect(await getWorkflowRun(legacyId)).toMatchObject({
      origin: launch(legacyId).run.origin,
      conversation_id: '11111111-1111-4111-8111-111111111111',
      user_id: '22222222-2222-4222-8222-222222222222',
    });
  });

  for (const version of [1, 2] as const) {
    for (const guard of [undefined, false]) {
      test(`stored v${version} guard ${String(guard)} survives reopen and foreign-holder drain`, async () => {
        const store = createWorkflowStore();
        const capacity = launch(crypto.randomUUID());
        const queued = launch(crypto.randomUUID());
        const rootPath = '/upgrade/checkout';
        queued.execution.cwd = rootPath;
        const input = (launch: PreparedWorkflowLaunch) => ({
          resource: 'upgrade',
          capacity: 1,
          hostId: 'host',
          overlap: 'queue' as const,
          launch,
        });
        queued.run.metadata = {
          source: { anchor: 'captured' },
          subrun_inputs: { name: 'value' },
          ...(guard === undefined ? {} : { admission_checkout_guard: guard }),
        };
        await store.admitResourceStart(input(capacity));
        expect(await store.admitResourceStart(input(queued))).toMatchObject({ status: 'queued' });
        const { origin, ...run } = queued.run;
        const stored =
          version === 2
            ? queued
            : {
                ...queued,
                version: 1,
                run: { ...run, conversation_id: origin?.conversationId, user_id: origin?.userId },
              };
        await getDatabase().query(
          'UPDATE remote_agent_resource_start_requests SET launch = $1 WHERE id = $2',
          [JSON.stringify(stored), queued.run.id]
        );
        const manual = await store.createWorkflowRun({ ...queued.run, id: crypto.randomUUID() });
        await store.claimPendingWorkflowRun(manual.id, rootPath);
        await store.cancelWorkflowRun(capacity.run.id);
        await closeDatabase();
        resetDatabase();
        const reopened = createWorkflowStore();
        expect((await reopened.getResourceStartRequest(queued.run.id))?.launch).toEqual(queued);
        const drain = () =>
          reopened.drainResourceStarts({ resource: input(queued).resource, hostId: 'host' });
        if (guard === undefined) {
          expect(await drain()).toEqual([]);
          expect(await reopened.getWorkflowRun(queued.run.id)).toBeNull();
          await reopened.cancelWorkflowRun(manual.id);
        }
        expect(await drain()).toMatchObject([{ status: 'admitted', runId: queued.run.id }]);
        expect(await reopened.getWorkflowRun(queued.run.id)).toMatchObject({
          metadata: queued.run.metadata,
          origin: queued.run.origin,
        });
      });
    }
  }

  for (const { late, local } of [
    { late: false, local: false },
    { late: true, local: false },
    { late: false, local: true },
  ]) {
    test(`registered reusable-checkout holders block explicit branches, registration late=${String(late)}, local=${String(local)}`, async () => {
      const store = createWorkflowStore();
      const codebaseId = CODEBASE_ID;
      const workingPath = '/registered/checkout';
      const makeLaunch = () => launch(crypto.randomUUID());
      const register = () =>
        createIsolationEnvironment({
          codebase_id: codebaseId,
          workflow_type: 'task',
          workflow_id: 'reusable',
          working_path: workingPath,
          branch_name: toBranchName('different-git-branch'),
        });
      const input = (launch: PreparedWorkflowLaunch, capacity = late ? 1 : local ? 2 : 4) => ({
        resource: 'registered',
        capacity,
        hostId: 'host',
        overlap: 'queue' as const,
        launch,
      });
      const capacity = makeLaunch();
      if (late) await store.admitResourceStart(input(capacity));
      else await register();
      const incoming = makeLaunch();
      incoming.execution.isolation = { kind: 'worktree', branch: 'reusable' };
      if (late)
        expect(await store.admitResourceStart(input(incoming))).toMatchObject({ status: 'queued' });
      const holder = makeLaunch();
      holder.execution.cwd = workingPath;
      if (local) {
        await store.admitResourceStart(input(holder));
        expect(await store.admitResourceStart(input(incoming))).toMatchObject({
          status: 'queued',
          blocker: { kind: 'run', id: holder.run.id },
        });
      } else await store.createWorkflowRun(holder.run);
      await store.claimPendingWorkflowRun(holder.run.id, workingPath);
      if (late) {
        await register();
        await store.cancelWorkflowRun(capacity.run.id);
      } else {
        expect(await store.admitResourceStart(input(incoming))).toMatchObject({
          status: 'queued',
          blocker: { kind: 'run', id: holder.run.id },
        });
        // By the branch it was registered for, and by the one git has checked out there.
        for (const branch of ['reusable', 'different-git-branch']) {
          const skip = makeLaunch();
          skip.execution.isolation = { kind: 'worktree', branch };
          expect(await store.admitResourceStart({ ...input(skip), overlap: 'skip' })).toMatchObject(
            {
              status: 'skipped',
              blocker: { kind: 'run', id: holder.run.id },
            }
          );
        }
        for (const isolation of local
          ? []
          : [{ kind: 'worktree' as const }, { kind: 'worktree' as const, branch: 'unrelated' }]) {
          const independent = makeLaunch();
          independent.execution.isolation = isolation;
          expect(await store.admitResourceStart(input(independent))).toMatchObject({
            status: 'admitted',
          });
        }
      }
      const drain = () => store.drainResourceStarts({ resource: 'registered', hostId: 'host' });
      expect(await drain()).toEqual([]);
      expect(await store.getWorkflowRun(incoming.run.id)).toBeNull();
      expect((await store.getWorkflowRun(holder.run.id))?.status).toBe('running');
      await store.completeWorkflowRun(holder.run.id, { duration_ms: 1 });
      expect(await drain()).toMatchObject([{ runId: incoming.run.id }]);
    });
  }
  test('preparation, request, run and holder roll back together when run insertion fails', async () => {
    const store = createWorkflowStore();
    const { launch: prepared, ...identity } = await prepareBinding(store, 'rollback', 1);
    await getDatabase().query(
      `CREATE TRIGGER refuse_prepared_run BEFORE INSERT ON remote_agent_workflow_runs BEGIN SELECT RAISE(ABORT, 'run refused'); END`
    );
    await expect(
      store.completeStartBindingPreparation({ ...identity, launch: prepared })
    ).rejects.toThrow();
    expect((await store.getStartReceipt(identity.receiptId))?.bindings[0]).toMatchObject({
      status: 'preparing',
      ownerId: 'owner',
      requestStatus: null,
    });
    expect(await store.getResourceStartRequest(prepared.run.id)).toBeNull();
    expect(await store.getWorkflowRun(prepared.run.id)).toBeNull();
    expect(
      (
        await getDatabase().query(
          'SELECT * FROM remote_agent_resource_slots WHERE resource_key = $1',
          ['rollback']
        )
      ).rows
    ).toEqual([]);
    await getDatabase().query('DROP TRIGGER refuse_prepared_run');
    expect(await store.completeStartBindingPreparation({ ...identity, launch: prepared })).toEqual({
      status: 'admitted',
      requestId: prepared.run.id,
      runId: prepared.run.id,
    });
  });

  test('deduplicates trusted delivery identity and rejects digest conflicts', async () => {
    const receipt = {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      sourceInstanceId: 'github:installation:1',
      deliveryId: 'delivery-1',
      contentDigest: 'sha256:first',
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    };
    expect(await acceptStartReceipt({ receipt, outcome: 'unmatched', bindings: [] })).toEqual({
      receiptId: receipt.id,
      replay: false,
    });
    expect(
      await acceptStartReceipt({
        receipt: { ...receipt, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
        outcome: 'unmatched',
        bindings: [],
      })
    ).toEqual({ receiptId: receipt.id, replay: true });
    await expect(
      acceptStartReceipt({
        receipt: { ...receipt, contentDigest: 'sha256:other' },
        outcome: 'unmatched',
        bindings: [],
      })
    ).rejects.toBeInstanceOf(SourceReceiptDigestConflictError);
    const inspected = await getStartReceipt(receipt.id);
    expect(inspected?.deliveryId).toBe('delivery-1');
    // Stored without an occurrence time: it reads back as null, not as a string.
    expect(inspected?.occurredAt).toBeNull();
  });

  test('keeps every unkeyed receipt from one source', async () => {
    const receipt = {
      sourceInstanceId: 'timer:unkeyed',
      deliveryId: null,
      contentDigest: 'sha256:same',
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    };
    const ids = ['abababab-0000-4000-8000-000000000001', 'abababab-0000-4000-8000-000000000002'];
    for (const id of ids) {
      expect(
        await acceptStartReceipt({
          receipt: { ...receipt, id },
          outcome: 'unmatched',
          bindings: [],
        })
      ).toEqual({ receiptId: id, replay: false });
    }
    expect(
      (await listStartReceipts()).filter(row => row.sourceInstanceId === 'timer:unkeyed')
    ).toHaveLength(2);
  });

  test('a start whose checkout matches several projects is accepted without its item; with priority it is not', async () => {
    const start = (id: string, priority?: true): SourceReceiptAcceptance => ({
      receipt: {
        id,
        sourceInstanceId: 'ambiguous',
        deliveryId: null,
        contentDigest: id,
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: null,
        itemKey: 'ambiguous-1',
        ...(priority && { priority }),
      },
      outcome: 'matched',
      bindings: [
        {
          bindingId: 'binding',
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: 'operator',
          resource: 'ambiguous',
          capacity: 1,
          overlap: 'queue',
          launch: {
            cwd: root,
            workflowName: 'test',
            inputs: {},
            isolation: { kind: 'in-place' },
          },
        },
      ],
    });
    const ambiguous = async (cwd: string): Promise<never> => {
      throw new CheckoutCodebaseAmbiguousError(cwd, join(cwd, '.git'), 'a, b');
    };
    const ordinary = crypto.randomUUID();
    expect(await acceptReceiptIn(start(ordinary), ambiguous)).toEqual({
      receiptId: ordinary,
      replay: false,
    });
    const items = await getDatabase().query('SELECT key FROM remote_agent_items');
    expect(items.rows).toEqual([]);
    const urgent = crypto.randomUUID();
    await expect(acceptReceiptIn(start(urgent, true), ambiguous)).rejects.toBeInstanceOf(
      CheckoutCodebaseAmbiguousError
    );
    expect(await getStartReceipt(urgent)).toBeNull();
  });

  test('a binding with event inputs and a checkout hand-off stays readable by the v0.11.1 intent schema', async () => {
    const pr = { repo: { host: 'github.com', path: 'acme/orders' }, number: 7 };
    const receiptId = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd';
    const handoff = { runId: 'build-run', branch: 'archon/build-1', commit: 'a'.repeat(40) };
    await acceptStartReceipt({
      receipt: {
        id: receiptId,
        sourceInstanceId: 'orders',
        deliveryId: 'order-1',
        contentDigest: 'digest',
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: null,
      },
      outcome: 'matched',
      bindings: [
        {
          bindingId: 'binding',
          bindingRevision: '1',
          hostId: 'host',
          runAsUserId: '22222222-2222-4222-8222-222222222222',
          resource: 'repo:orders',
          capacity: 1,
          overlap: 'queue',
          launch: {
            cwd: '/tmp/test',
            workflowName: 'test',
            inputs: { mode: 'nightly', count: 0 },
            isolation: { kind: 'worktree', branch: 'archon/build-1' },
          },
          eventInputs: { count: 42 },
          checkoutFrom: handoff,
          checkoutPr: pr,
          startOverrides: {
            config: { path: '/srv/archon/one-off.yaml' },
            models: { tiers: { large: 'pi/sonnet' }, aliases: { '@reviewer': 'pi/haiku' } },
          },
        },
      ],
    });

    type StoredBinding = {
      intent: string;
      event_input_names: string | null;
      checkout_from: string | null;
      checkout_pr: string | null;
      start_overrides: string | null;
    };
    const readStored = (): StoredBinding | null => {
      const raw = new Database(join(root, 'archon.db'), { readonly: true });
      try {
        return raw
          .query<StoredBinding, SQLQueryBindings[]>(
            'SELECT intent, event_input_names, checkout_from, checkout_pr, start_overrides FROM remote_agent_start_receipt_bindings WHERE receipt_id = ?'
          )
          .get(receiptId);
      } finally {
        raw.close();
      }
    };
    let stored = readStored();
    // An older binary sees the merged inputs it always passed through, and the hand-off's
    // branch but not the hand-off.
    const shipped = shippedIntentSchema.parse(JSON.parse(stored?.intent ?? 'null'));
    expect(shipped.launch.inputs).toEqual({ mode: 'nightly', count: 42 });
    expect(shipped.launch.isolation).toEqual({ kind: 'worktree', branch: 'archon/build-1' });
    expect(stored?.event_input_names).toBe('["count"]');
    expect(JSON.parse(stored?.checkout_from ?? 'null')).toEqual(handoff);
    expect(shipped).not.toHaveProperty('checkoutPr');
    expect(JSON.parse(stored?.checkout_pr ?? 'null')).toEqual(pr);
    // The fire's choices are beside the intent, never in it: the frozen reader above would
    // refuse a start it cannot parse, and receipts are never deleted.
    expect(shipped).not.toHaveProperty('startOverrides');
    expect(JSON.parse(stored?.start_overrides ?? 'null')).toEqual({
      config: { path: '/srv/archon/one-off.yaml' },
      models: { tiers: { large: 'pi/sonnet' }, aliases: { '@reviewer': 'pi/haiku' } },
    });
    // This version reads the event inputs back apart from the literals.
    const restored = (await getStartReceipt(receiptId))?.bindings[0]?.intent;
    expect(restored?.launch.inputs).toEqual({ mode: 'nightly' });
    expect(restored?.eventInputs).toEqual({ count: 42 });
    expect(restored?.checkoutFrom).toEqual(handoff);
    expect(restored?.checkoutPr).toEqual(pr);
    expect(restored?.startOverrides).toEqual({
      config: { path: '/srv/archon/one-off.yaml' },
      models: { tiers: { large: 'pi/sonnet' }, aliases: { '@reviewer': 'pi/haiku' } },
    });

    // An intent rebuilt from its trigger file is stored the same way.
    const { claimStartBindingPreparation, replaceStartBindingIntent } = createWorkflowStore();
    const identity = { receiptId, bindingId: 'binding', ownerId: 'owner' };
    expect(await claimStartBindingPreparation(identity)).toBe(true);
    if (!restored) throw new Error('no intent');
    expect(
      await replaceStartBindingIntent({
        ...identity,
        intent: { ...restored, bindingRevision: '2', eventInputs: { count: 7 } },
      })
    ).toBe(true);
    stored = readStored();
    const rebuilt = shippedIntentSchema.parse(JSON.parse(stored?.intent ?? 'null'));
    expect(rebuilt.launch.inputs).toEqual({ mode: 'nightly', count: 7 });
    expect(stored?.event_input_names).toBe('["count"]');
    expect(JSON.parse(stored?.checkout_from ?? 'null')).toEqual(handoff);
    expect(JSON.parse(stored?.checkout_pr ?? 'null')).toEqual(pr);

    // The fire's choices are this start's, not its binding file's, so rewriting the intent
    // from the file leaves them alone.
    expect((await getStartReceipt(receiptId))?.bindings[0]?.intent?.startOverrides).toEqual({
      config: { path: '/srv/archon/one-off.yaml' },
      models: { tiers: { large: 'pi/sonnet' }, aliases: { '@reviewer': 'pi/haiku' } },
    });
  });

  test('a stored intent drops a future key but still refuses a malformed declared field', async () => {
    const receiptId = 'bcbcbcbc-bcbc-4cbc-8cbc-bcbcbcbcbcbc';
    const runId = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd';
    await acceptStartReceipt({
      receipt: {
        id: receiptId,
        sourceInstanceId: 'timer:history',
        deliveryId: null,
        contentDigest: 'local',
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: null,
      },
      outcome: 'matched',
      bindings: [
        {
          bindingId: 'binding',
          bindingRevision: '1',
          hostId: 'host',
          runAsUserId: '22222222-2222-4222-8222-222222222222',
          resource: 'repo:history',
          capacity: 1,
          overlap: 'queue',
          launch: {
            cwd: '/tmp/test',
            workflowName: 'test',
            inputs: {},
            isolation: { kind: 'in-place' },
          },
        },
      ],
    });
    const writeStored = (set: string): void => {
      const raw = new Database(join(root, 'archon.db'), { readwrite: true });
      try {
        raw.run(
          `UPDATE remote_agent_start_receipt_bindings SET intent = json_set(intent, ${set}) WHERE receipt_id = ?`,
          [receiptId]
        );
      } finally {
        raw.close();
      }
    };

    writeStored("'$.futureField', 'kept in history'");
    expect((await getStartReceipt(receiptId))?.bindings[0]?.intent?.bindingId).toBe('binding');
    expect((await listStartReceipts()).map(row => row.id)).toContain(receiptId);

    const { claimStartBindingPreparation } = createWorkflowStore();
    const identity = { receiptId, bindingId: 'binding', ownerId: 'owner' };
    expect(await claimStartBindingPreparation(identity)).toBe(true);
    expect(
      await completeStartBindingPreparation({ ...identity, launch: launch(runId) })
    ).toMatchObject({ status: 'admitted' });

    writeStored("'$.hostId', 42");
    expect(await getStartReceipt(receiptId)).toMatchObject({
      bindings: [],
      damagedBindings: [{ bindingId: 'binding', error: expect.stringContaining('hostId') }],
    });
  });

  test('preparation completion and admission share one commit', async () => {
    const runId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const blockerId = 'abababab-abab-4bab-8bab-abababababab';
    await admitResourceStart({
      resource: 'repo:two',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(blockerId),
    });
    const prepared = await prepareBinding(createWorkflowStore(), 'repo:two', 1, launch(runId));
    const { receiptId } = prepared;
    expect(await completeStartBindingPreparation(prepared)).toEqual({
      status: 'queued',
      requestId: runId,
      blocker: { kind: 'run', id: blockerId },
    });
    expect((await getStartReceipt(receiptId))?.bindings[0]).toMatchObject({
      status: 'complete',
      requestStatus: 'queued',
      disposition: {
        status: 'queued',
        requestId: runId,
        blocker: { kind: 'run', id: blockerId },
      },
    });

    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [blockerId]
    );
    await drainResourceStarts({ resource: 'repo:two', hostId: 'host' });
    expect((await getStartReceipt(receiptId))?.bindings[0]).toMatchObject({
      requestStatus: 'admitted',
      disposition: { status: 'admitted', requestId: runId, runId },
    });
  });

  test('queued withdrawal waits for a cross-process SQLite writer', async () => {
    const ownerId = 'abababab-abab-4bab-8bab-abababababab';
    const queuedId = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd';
    await admitResourceStart({
      resource: 'repo:contended-withdrawal',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(ownerId),
    });
    await admitResourceStart({
      resource: 'repo:contended-withdrawal',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(queuedId),
    });

    const writer = await holdSqliteWriterLock();
    try {
      expect(await withdrawQueuedResourceStart(queuedId)).toMatchObject({
        launch: { run: { id: queuedId } },
      });
    } finally {
      expect(await writer.exited).toBe(0);
    }
  });

  test('binding completion waits for a cross-process SQLite writer', async () => {
    const preparedId = 'efefefef-efef-4fef-8fef-efefefefefef';
    const prepared = await prepareBinding(
      createWorkflowStore(),
      'repo:contended-preparation',
      1,
      launch(preparedId)
    );

    const writer = await holdSqliteWriterLock();
    try {
      expect(await completeStartBindingPreparation(prepared)).toEqual({
        status: 'admitted',
        requestId: preparedId,
        runId: preparedId,
      });
    } finally {
      expect(await writer.exited).toBe(0);
    }
  });

  test('serializes same-resource admission across independent SQLite processes', async () => {
    await closeDatabase();
    const script = `
      import { createWorkflowStore } from './packages/core/src/workflows/store-adapter.ts';
      const { admitResourceStart } = createWorkflowStore();
      import { closeDatabase } from './packages/core/src/db/connection.ts';
      const disposition = await admitResourceStart(JSON.parse(process.env.TEST_START_INTENT));
      console.log(JSON.stringify(disposition));
      await closeDatabase();
    `;
    const starts = [
      {
        resource: 'repo:process',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue' as const,
        launch: launch('12121212-1212-4212-8212-121212121212'),
      },
      {
        resource: 'repo:process',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue' as const,
        launch: launch('34343434-3434-4434-8434-343434343434'),
      },
    ];
    const children = starts.map(intent =>
      Bun.spawn(['bun', '-e', script], {
        cwd: join(import.meta.dir, '../../../..'),
        env: {
          ...process.env,
          DATABASE_URL: '',
          ARCHON_HOME: root,
          TEST_START_INTENT: JSON.stringify(intent),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
    );
    const outputs = await Promise.all(
      children.map(async child => {
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(stderr).toBe('');
        expect(code).toBe(0);
        return JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as { status: string };
      })
    );
    expect(outputs.map(output => output.status).sort()).toEqual(['admitted', 'queued']);
    resetDatabase();
  });

  test('a paused owner can continue while requests queue behind its held resource', async () => {
    const owner = crypto.randomUUID();
    const queued = crypto.randomUUID();
    await admitResourceStart({
      resource: 'paused',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(owner),
    });
    await admitResourceStart({
      resource: 'paused',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(queued),
    });
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'paused' WHERE id = $1",
      [owner]
    );
    expect((await resumeWorkflowRun(owner)).status).toBe('running');
    expect((await getResourceStartRequest(queued))?.status).toBe('queued');
  });

  test('busy resume preserves its scheduled cursor and later reacquires the resource', async () => {
    const firstId = '56565656-5656-4656-8656-565656565656';
    const secondId = '78787878-7878-4878-8878-787878787878';
    await admitResourceStart({
      resource: 'repo:resume',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(firstId),
    });
    expect((await claimPendingWorkflowRun(firstId))?.status).toBe('running');
    await admitResourceStart({
      resource: 'repo:resume',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(secondId),
    });
    const scheduled = {
      reason: 'quota' as const,
      resumeAt: '2026-09-22T10:00:00.000Z',
      deadlineAt: '2026-09-22T11:00:00.000Z',
      attempt: 1,
      maxAttempts: 2,
    };
    await getDatabase().query(
      `UPDATE remote_agent_workflow_runs SET status = 'failed', metadata = $2 WHERE id = $1`,
      [firstId, JSON.stringify({ scheduled_resume: scheduled })]
    );
    await expect(
      resumeWorkflowRun(firstId, {
        kind: 'quota',
        attempt: scheduled.attempt,
        resumeAt: scheduled.resumeAt,
      })
    ).rejects.toMatchObject({ blocker: { kind: 'request', id: secondId } });
    const beforeDrain = await getDatabase().query<{ metadata: string }>(
      'SELECT metadata FROM remote_agent_workflow_runs WHERE id = $1',
      [firstId]
    );
    expect(
      JSON.parse(beforeDrain.rows[0]?.metadata ?? '{}').scheduled_resume.triggeredAt
    ).toBeUndefined();
    expect(await drainResourceStarts({ resource: 'repo:resume', hostId: 'host' })).toEqual([
      { status: 'admitted', requestId: secondId, runId: secondId },
    ]);
    expect((await claimPendingWorkflowRun(secondId))?.status).toBe('running');

    await expect(
      resumeWorkflowRun(firstId, {
        kind: 'quota',
        attempt: scheduled.attempt,
        resumeAt: scheduled.resumeAt,
      })
    ).rejects.toBeInstanceOf(WorkflowResourceBusyError);
    const stillFailed = await getDatabase().query<{ status: string; metadata: string }>(
      'SELECT status, metadata FROM remote_agent_workflow_runs WHERE id = $1',
      [firstId]
    );
    expect(stillFailed.rows[0]?.status).toBe('failed');
    expect(
      JSON.parse(stillFailed.rows[0]?.metadata ?? '{}').scheduled_resume.triggeredAt
    ).toBeUndefined();

    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [secondId]
    );
    expect(
      (
        await resumeWorkflowRun(firstId, {
          kind: 'quota',
          attempt: scheduled.attempt,
          resumeAt: scheduled.resumeAt,
        })
      ).status
    ).toBe('running');
  });

  test('a capacity-2 slot admits two holders, queues the third, and drains it on release', async () => {
    const [first, second, third] = [
      '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a',
      '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b',
      '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c',
    ];
    const admit = (id: string): ReturnType<typeof admitResourceStart> =>
      admitResourceStart({
        resource: 'pool',
        capacity: 2,
        hostId: 'host',
        overlap: 'queue',
        launch: launch(id),
      });
    expect(await admit(first)).toEqual({ status: 'admitted', requestId: first, runId: first });
    expect(await admit(second)).toEqual({ status: 'admitted', requestId: second, runId: second });
    expect(await admit(third)).toEqual({
      status: 'queued',
      requestId: third,
      blocker: { kind: 'run', id: first },
    });
    expect(await drainResourceStarts({ resource: 'pool', hostId: 'host' })).toEqual([]);

    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [second]
    );
    expect(await drainResourceStarts({ resource: 'pool', hostId: 'host' })).toEqual([
      { status: 'admitted', requestId: third, runId: third },
    ]);
    expect((await claimPendingWorkflowRun(third))?.status).toBe('running');
  });

  test('a completion writes the starts it causes in its own commit, and only once', async () => {
    const ended = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d';
    expect(
      await admitResourceStart({
        resource: 'stage-a',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: launch(ended),
      })
    ).toMatchObject({ status: 'admitted' });
    expect((await claimPendingWorkflowRun(ended))?.status).toBe('running');
    const caused = (): SourceReceiptAcceptance => ({
      receipt: {
        id: crypto.randomUUID(),
        sourceInstanceId: 'stage-b-after-a',
        deliveryId: ended,
        contentDigest: 'digest',
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: { source: 'archon-run-ended', id: ended, display: 'planned' },
        itemKey: 'item-1',
      },
      outcome: 'matched',
      bindings: [
        {
          bindingId: 'stage-b',
          bindingRevision: 'r1',
          hostId: 'host',
          runAsUserId: '22222222-2222-4222-8222-222222222222',
          resource: 'stage-b',
          overlap: 'queue',
          launch: {
            cwd: '/tmp/test',
            workflowName: 'b',
            inputs: {},
            isolation: { kind: 'in-place' },
          },
          eventInputs: { plan: 'the plan' },
        },
      ],
    });
    const first = caused();
    const outcome = { kind: 'enum', value: 'planned' } as const;
    await completeWorkflowRun(ended, { duration_ms: 1 }, undefined, {
      outcome,
      startReceipts: [first],
    });
    const receipt = await getStartReceipt(first.receipt.id);
    expect(receipt).toMatchObject({
      deliveryId: ended,
      itemKey: 'item-1',
      sourceActor: { source: 'archon-run-ended', id: ended, display: 'planned' },
      bindings: [{ bindingId: 'stage-b', status: 'pending', hostId: 'host' }],
    });
    expect(receipt?.bindings[0]?.intent?.eventInputs).toEqual({ plan: 'the plan' });
    expect((await getWorkflowRun(ended))?.completed_outcome).toBe('planned');

    // A second completion loses the change from running and writes nothing. Its receipt
    // has its own delivery identity, so only the lost compare-and-set can keep it out.
    const loser = caused();
    const second = {
      ...loser,
      receipt: { ...loser.receipt, sourceInstanceId: 'loser', deliveryId: 'loser-delivery' },
    };
    await expect(
      completeWorkflowRun(ended, { duration_ms: 1 }, undefined, {
        outcome,
        startReceipts: [second],
      })
    ).rejects.toThrow('not in running state');
    expect(await getStartReceipt(second.receipt.id)).toBeNull();
    expect((await listStartReceipts()).map(row => row.id)).toEqual([first.receipt.id]);
  });

  test('a failure writes the starts it causes in its own commit, only when it wins', async () => {
    const failed = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
    expect(
      await admitResourceStart({
        resource: 'stage-a',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: launch(failed),
      })
    ).toMatchObject({ status: 'admitted' });
    expect((await claimPendingWorkflowRun(failed))?.status).toBe('running');
    const caused = (deliveryId: string): SourceReceiptAcceptance => ({
      receipt: {
        id: crypto.randomUUID(),
        sourceInstanceId: 'stage-b-after-failure',
        deliveryId,
        contentDigest: 'digest',
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: { source: 'archon-run-failed', id: failed },
        itemKey: 'item-1',
      },
      outcome: 'matched',
      bindings: [
        {
          bindingId: 'stage-b',
          bindingRevision: 'r1',
          hostId: 'host',
          runAsUserId: '22222222-2222-4222-8222-222222222222',
          resource: 'stage-b',
          overlap: 'queue',
          launch: {
            cwd: '/tmp/test',
            workflowName: 'b',
            inputs: {},
            isolation: { kind: 'in-place' },
          },
        },
      ],
    });
    const first = caused(`${failed}:failed:1`);
    expect(await failWorkflowRun(failed, 'boom', { startReceipts: [first] })).toMatchObject({
      failed: true,
      startReceipts: [first],
    });
    expect(await getStartReceipt(first.receipt.id)).toMatchObject({
      deliveryId: `${failed}:failed:1`,
      sourceActor: { source: 'archon-run-failed', id: failed },
      bindings: [{ bindingId: 'stage-b', status: 'pending' }],
    });
    // A second failure write loses to the first and writes nothing.
    const loser = caused(`${failed}:failed:2`);
    expect(await failWorkflowRun(failed, 'again', { startReceipts: [loser] })).toEqual({
      failed: false,
    });
    expect(await getStartReceipt(loser.receipt.id)).toBeNull();
    expect((await listStartReceipts()).map(row => row.id)).toEqual([first.receipt.id]);
  });

  test('an item lists runs that started in the same second in the order they were written', async () => {
    const db = getDatabase();
    await db.query(
      "INSERT INTO remote_agent_items (project_key, key) VALUES ('acme/web', 'issue-1')"
    );
    const item = await db.query<{ id: string }>(
      "SELECT id FROM remote_agent_items WHERE key = 'issue-1'"
    );
    // Written first, but its id sorts last; both start in one SQLite second.
    const ids = ['ffffffff-ffff-4fff-8fff-ffffffffffff', '00000000-0000-4000-8000-000000000000'];
    for (const id of ids)
      await db.query(
        `INSERT INTO remote_agent_workflow_runs
           (id, conversation_id, workflow_name, user_message, status, started_at, item_id)
         VALUES ($1, '11111111-1111-4111-8111-111111111111', 'test', '', 'completed',
                 '2026-11-16 09:00:00', $2)`,
        [id, item.rows[0]?.id]
      );
    const found = await getItemRuns('acme/web', 'issue-1');
    expect(found?.runs.map(run => ('id' in run ? run.id : run.runId))).toEqual(ids);
  });

  test('the install config beats a declared capacity, which beats the default of 1', async () => {
    const decide = async (resource: string, count: number, capacity?: number) => {
      const statuses: string[] = [];
      for (let index = 0; index < count; index++) {
        // Parsed as a binding's intent is, so an omitted capacity stays undeclared.
        const decision = await admitResourceStart(
          resourceStartIntentSchema.parse({
            resource,
            ...(capacity === undefined ? {} : { capacity }),
            hostId: 'host',
            overlap: 'skip',
            launch: launch(crypto.randomUUID()),
          })
        );
        statuses.push(decision.status);
      }
      return statuses;
    };
    const admitted = (count: number) => Array<string>(count).fill('admitted');
    expect(await decide('undeclared', 2)).toEqual(['admitted', 'skipped']);
    expect(await decide('declared', 3, 2)).toEqual([...admitted(2), 'skipped']);
    await writeFile(join(root, 'config.yaml'), 'concurrency:\n  resources:\n    declared: 3\n');
    expect(await decide('declared', 2, 2)).toEqual(['admitted', 'skipped']);
  });

  test('a paused run releases its slot while the install config is broken', async () => {
    const store = createWorkflowStore();
    const id = crypto.randomUUID();
    await admitResourceStart({
      resource: 'paused-release',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(id),
    });
    await claimPendingWorkflowRun(id);
    await pauseAtAttention(store, id, { pauseId: 'p' });
    await writeFile(
      join(root, 'config.yaml'),
      'concurrency:\n  resources:\n    paused-release: 0\n'
    );
    expect(
      await store.releasePausedRunSlot(id, { kind: 'pause', nodeId: 'review', pauseId: 'p' })
    ).toEqual({ released: true });
  });
});

describe('resource slot holders', () => {
  test('a waiting hand start reads its slot as full only while live holders fill it', async () => {
    const store = createWorkflowStore();
    const holder = crypto.randomUUID();
    await admitResourceStart({
      resource: 'pool',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: launch(holder),
    });
    const pendingRun = async () =>
      (
        await store.createWorkflowRun({
          id: crypto.randomUUID(),
          workflow_name: 'test',
          user_message: '',
        })
      ).id;
    const [cancelled, waiting] = [await pendingRun(), await pendingRun()];
    const full = (runId: string) =>
      store.pendingRunSlotFull({ resource: 'pool', capacity: 1, runId });
    const setCapacity = (capacity: number) =>
      writeFile(join(root, 'config.yaml'), `concurrency:\n  resources:\n    pool: ${capacity}\n`);

    expect(await whileWriterLocked(() => full(waiting))).toBe(true);
    expect(
      await store.admitPendingRun({ resource: 'pool', capacity: 1, launch: launch(waiting) })
    ).toEqual({ kind: 'run', id: holder, holds: 'slot' });
    await setCapacity(2);
    expect(await full(waiting)).toBe(false);
    await setCapacity(1);
    expect(await full(cancelled)).toBe(true);
    await store.cancelWorkflowRun(cancelled);
    expect(await full(cancelled)).toBe(false);

    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [holder]
    );
    expect(await full(waiting)).toBe(false);
    expect(
      await store.admitPendingRun({ resource: 'pool', capacity: 1, launch: launch(waiting) })
    ).toBeNull();
  });

  test('a waiting hand start that declares no capacity reads the recorded one', async () => {
    const store = createWorkflowStore();
    const waiting = await store.createWorkflowRun({
      id: crypto.randomUUID(),
      workflow_name: 'test',
      user_message: '',
    });
    const full = () => store.pendingRunSlotFull({ resource: 'pool', runId: waiting.id });
    for (const expected of [false, true]) {
      await admitResourceStart({
        resource: 'pool',
        capacity: 2,
        hostId: 'host',
        overlap: 'queue',
        launch: launch(crypto.randomUUID()),
      });
      expect(await full()).toBe(expected);
    }
  });

  // Waiting hand starts are not queued among themselves: the first check after a slot frees takes it.
  describe('a hand start poll that overlaps a release', () => {
    /** A slot of one held by a run, with two pending hand starts already held behind it. */
    async function waitingBehind() {
      const store = createWorkflowStore();
      const holder = crypto.randomUUID();
      await admitResourceStart({
        resource: 'pool',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: launch(holder),
      });
      const waiters: string[] = [];
      for (let i = 0; i < 2; i++)
        waiters.push(
          (
            await store.createWorkflowRun({
              id: crypto.randomUUID(),
              workflow_name: 'test',
              user_message: '',
            })
          ).id
        );
      const admit = (runId: string) =>
        store.admitPendingRun({ resource: 'pool', capacity: 1, launch: launch(runId) });
      for (const id of waiters)
        expect(await admit(id)).toEqual({ kind: 'run', id: holder, holds: 'slot' });
      // A later poll, as `holdWorkflowResource` makes it: the read first, admission only if it may fit.
      const poll = async (runId: string) =>
        (await store.pendingRunSlotFull({ resource: 'pool', capacity: 1, runId }))
          ? 'full'
          : admit(runId);
      const [first, second] = waiters as [string, string];
      return { holder, first, second, admit, poll };
    }
    const endRun = "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = ?";

    test('a release counts from its commit: a poll during it waits for the next release', async () => {
      const { holder, first, second, admit, poll } = await waitingBehind();
      const other = new Database(join(root, 'archon.db'));
      try {
        other.run('BEGIN IMMEDIATE');
        other.run(endRun, [holder]);
        // The read takes no writer lock, so it returns at once and still sees the holder.
        expect(
          await Promise.race([poll(first), Bun.sleep(1000).then(() => 'blocked' as const)])
        ).toBe('full');
        other.run('COMMIT');
      } finally {
        other.close();
      }
      expect(await poll(second)).toBeNull();
      // The earlier waiter is held again and keeps waiting; nothing fails it.
      expect(await admit(first)).toEqual({ kind: 'run', id: second, holds: 'slot' });
    });
  });

  test('release follows the run state and looks the run up by its primary key', async () => {
    const live = crypto.randomUUID();
    const ended = crypto.randomUUID();
    const vanished = crypto.randomUUID();
    const db = getDatabase();
    for (const [id, status] of [
      [live, 'running'],
      [ended, 'completed'],
    ] as const) {
      await db.query(
        `INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status)
         VALUES ($1, '11111111-1111-4111-8111-111111111111', 'test', '', $2)`,
        [id, status]
      );
    }

    const statements: { sql: string; params?: unknown[] }[] = [];
    const holders = await db.withTransaction(async query => {
      await lockResourceSlot(query, 'slot');
      for (const id of [live, ended, vanished]) {
        await addResourceSlotHolder(query, 'slot', { kind: 'run', id });
      }
      const recording: typeof query = (sql, params) => {
        statements.push({ sql, params });
        return query(sql, params);
      };
      return await liveResourceSlotHolders(recording, 'slot');
    });
    expect(holders).toEqual([{ kind: 'run', id: live }]);

    // The adapter runs EXPLAIN as a mutation and drops its rows, so read the plan directly.
    const release = statements.find(statement => statement.sql.includes('DELETE'));
    if (!release) throw new Error('no release statement');
    const raw = new Database(join(root, 'archon.db'), { readonly: true });
    let plan: string[];
    try {
      plan = raw
        .query<{ detail: string }, SQLQueryBindings[]>(
          `EXPLAIN QUERY PLAN ${release.sql.replace(/\$(\d+)/g, '?$1')}`
        )
        .all(...((release.params ?? []) as SQLQueryBindings[]))
        .map(row => row.detail);
    } finally {
      raw.close();
    }
    // The runs table only grows; its lookup must use the primary-key index, not a scan.
    expect(plan).toContainEqual(expect.stringMatching(/^SEARCH w USING .*INDEX/));
    expect(plan).not.toContainEqual(expect.stringMatching(/^SCAN w\b/));
  });
});

for (const branchFirst of [false, true]) {
  test(`drains registered checkout aliases one at a time, branch first=${String(branchFirst)}`, async () => {
    const store = createWorkflowStore();
    const workingPath = '/registered/checkout';
    const makeLaunch = () => launch(crypto.randomUUID());
    await createIsolationEnvironment({
      codebase_id: CODEBASE_ID,
      workflow_type: 'task',
      workflow_id: 'reusable',
      working_path: workingPath,
      branch_name: toBranchName('different-git-branch'),
    });

    const inPlace = makeLaunch();
    inPlace.execution.cwd = workingPath;
    const branch = makeLaunch();
    branch.execution.isolation = { kind: 'worktree', branch: 'reusable' };
    const queued = branchFirst ? [branch, inPlace] : [inPlace, branch];
    const input = (launch: PreparedWorkflowLaunch) => ({
      resource: 'alias-drain',
      capacity: 2,
      hostId: 'host',
      overlap: 'queue' as const,
      launch,
    });
    const holder = await store.createWorkflowRun(makeLaunch().run);
    await store.claimPendingWorkflowRun(holder.id, workingPath);
    for (const launch of queued)
      expect(await store.admitResourceStart(input(launch))).toMatchObject({
        status: 'queued',
        blocker: { kind: 'run', id: holder.id },
      });
    const drain = () => store.drainResourceStarts({ resource: 'alias-drain', hostId: 'host' });
    expect(await drain()).toEqual([]);
    await store.completeWorkflowRun(holder.id, { duration_ms: 1 });
    expect(await drain()).toEqual([
      { status: 'admitted', requestId: queued[0]!.run.id, runId: queued[0]!.run.id },
    ]);
    expect(await store.getResourceStartRequest(queued[1]!.run.id)).toMatchObject({
      status: 'queued',
    });
    expect(await store.getWorkflowRun(queued[1]!.run.id)).toBeNull();
    expect(await drain()).toEqual([]);
    // The admitted start records no path yet, and still keeps a hand start out of it.
    const byHand = await store.createWorkflowRun(makeLaunch().run);
    await expect(store.claimPendingWorkflowRun(byHand.id, workingPath)).rejects.toMatchObject({
      name: 'CheckoutHeldError',
      holderRunId: queued[0]!.run.id,
    });
    await store.claimPendingWorkflowRun(queued[0]!.run.id, workingPath);
    await store.completeWorkflowRun(queued[0]!.run.id, { duration_ms: 1 });
    expect(await drain()).toEqual([
      { status: 'admitted', requestId: queued[1]!.run.id, runId: queued[1]!.run.id },
    ]);
  });
}

test('a persisted malformed guard stays inspectable without stalling independent queued work', async () => {
  const holder = launch(crypto.randomUUID());
  const malformed = launch(crypto.randomUUID());
  malformed.execution.cwd = holder.execution.cwd;
  const independent = launch(crypto.randomUUID());
  for (const prepared of [holder, malformed, independent])
    await admitResourceStart({
      resource: 'resource',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: prepared,
    });
  malformed.run.metadata.admission_checkout_guard = 'false';
  await getDatabase().query(
    'UPDATE remote_agent_resource_start_requests SET launch = $2 WHERE id = $1',
    [malformed.run.id, JSON.stringify(malformed)]
  );
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
    [holder.run.id]
  );
  expect(await drainResourceStarts({ resource: 'resource', hostId: 'host' })).toMatchObject([
    { runId: independent.run.id },
  ]);
  expect(await getResourceStartRequest(malformed.run.id)).toMatchObject({
    status: 'queued',
    launch: { run: { metadata: { admission_checkout_guard: 'false' } } },
  });
  expect(await getWorkflowRun(malformed.run.id)).toBeNull();
  expect(await withdrawQueuedResourceStart(malformed.run.id)).toMatchObject({
    launch: { run: { id: malformed.run.id } },
  });
});

for (const corruptLaunch of ['{', '{}']) {
  test(`foreign launch corruption is confined to its persisted checkout: ${corruptLaunch}`, async () => {
    const store = createWorkflowStore();
    const foreign = launch(crypto.randomUUID());
    const local = launch(crypto.randomUUID());
    const independent = launch(crypto.randomUUID());
    const input = (prepared: PreparedWorkflowLaunch, resource = 'local') => ({
      resource,
      capacity: 1,
      hostId: 'host',
      overlap: 'queue' as const,
      launch: prepared,
    });
    await admitResourceStart(input(foreign, 'foreign'));
    await store.claimPendingWorkflowRun(foreign.run.id, foreign.execution.cwd);
    await admitResourceStart(input(local));
    await store.claimPendingWorkflowRun(local.run.id, local.execution.cwd);
    expect(await admitResourceStart(input(independent))).toMatchObject({ status: 'queued' });
    await getDatabase().query(
      'UPDATE remote_agent_resource_start_requests SET launch = $2 WHERE id = $1',
      [foreign.run.id, corruptLaunch]
    );
    await createIsolationEnvironment({
      codebase_id: CODEBASE_ID,
      workflow_type: 'task',
      workflow_id: 'foreign-branch',
      working_path: foreign.execution.cwd,
      branch_name: toBranchName('foreign-branch'),
    });
    const blocked = launch(crypto.randomUUID());
    blocked.execution.cwd = foreign.execution.cwd;
    expect(await admitResourceStart(input(blocked, 'blocked'))).toMatchObject({
      status: 'queued',
      blocker: { kind: 'run', id: foreign.run.id },
    });
    const skipped = launch(crypto.randomUUID());
    skipped.execution.cwd = foreign.execution.cwd;
    expect(
      await admitResourceStart({ ...input(skipped, 'blocked'), overlap: 'skip' })
    ).toMatchObject({ status: 'skipped', blocker: { kind: 'run', id: foreign.run.id } });
    const alias = launch(crypto.randomUUID());
    alias.execution.isolation = { kind: 'worktree', branch: 'foreign-branch' };
    expect(await admitResourceStart(input(alias, 'alias'))).toMatchObject({
      status: 'queued',
      blocker: { kind: 'run', id: foreign.run.id },
    });
    const readOnly = launch(crypto.randomUUID());
    readOnly.execution.cwd = foreign.execution.cwd;
    readOnly.run.metadata.admission_checkout_guard = false;
    expect(await admitResourceStart(input(readOnly, 'read-only'))).toMatchObject({
      status: 'admitted',
    });
    await store.claimPendingWorkflowRun(readOnly.run.id, readOnly.execution.cwd, {
      mutatesCheckout: false,
    });
    await store.completeWorkflowRun(readOnly.run.id, { duration_ms: 1 });
    await store.completeWorkflowRun(local.run.id, { duration_ms: 1 });
    expect(await drainResourceStarts({ resource: 'local', hostId: 'host' })).toMatchObject([
      { runId: independent.run.id },
    ]);
    expect(await drainResourceStarts({ resource: 'blocked', hostId: 'host' })).toEqual([]);
    await store.completeWorkflowRun(foreign.run.id, { duration_ms: 1 });
    expect(await drainResourceStarts({ resource: 'blocked', hostId: 'host' })).toMatchObject([
      { runId: blocked.run.id },
    ]);
  });
}

for (const corruptLaunch of ['{', '{}', 'missing']) {
  test(`unknown foreign checkout only blocks potentially conflicting starts: ${corruptLaunch}`, async () => {
    const foreign = launch(crypto.randomUUID());
    const local = launch(crypto.randomUUID());
    const guarded = launch(crypto.randomUUID());
    const readOnly = launch(crypto.randomUUID());
    readOnly.run.metadata.admission_checkout_guard = false;
    const branchless = launch(crypto.randomUUID());
    branchless.execution.isolation = { kind: 'worktree' };
    const input = (prepared: PreparedWorkflowLaunch, resource = 'local') => ({
      resource,
      capacity: 1,
      hostId: 'host',
      overlap: 'queue' as const,
      launch: prepared,
    });
    await admitResourceStart(input(foreign, 'foreign'));
    for (const prepared of [local, guarded, readOnly, branchless])
      await admitResourceStart(input(prepared));
    if (corruptLaunch === 'missing') {
      await getDatabase().query('DELETE FROM remote_agent_resource_start_requests WHERE id = $1', [
        foreign.run.id,
      ]);
    } else {
      await getDatabase().query(
        'UPDATE remote_agent_resource_start_requests SET launch = $2 WHERE id = $1',
        [foreign.run.id, corruptLaunch]
      );
    }
    for (const template of [readOnly, branchless]) {
      const independent = { ...template, run: { ...template.run, id: crypto.randomUUID() } };
      expect(await admitResourceStart(input(independent, independent.run.id))).toMatchObject({
        status: 'admitted',
      });
      const prepared = await prepareBinding(createWorkflowStore(), crypto.randomUUID(), 1, {
        ...template,
        run: { ...template.run, id: crypto.randomUUID() },
      });
      expect(await completeStartBindingPreparation(prepared)).toMatchObject({ status: 'admitted' });
    }
    for (const isolation of [
      { kind: 'in-place' as const },
      { kind: 'worktree' as const, branch: 'explicit' },
    ]) {
      for (const overlap of ['queue', 'skip'] as const) {
        const incoming = launch(crypto.randomUUID());
        incoming.execution.isolation = isolation;
        expect(
          await admitResourceStart({ ...input(incoming, incoming.run.id), overlap })
        ).toMatchObject({
          status: overlap === 'queue' ? 'queued' : 'skipped',
          blocker: { kind: 'run', id: foreign.run.id },
        });
      }
    }
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'failed' WHERE id = $1",
      [local.run.id]
    );
    await expect(resumeWorkflowRun(local.run.id)).rejects.toBeInstanceOf(WorkflowResourceBusyError);
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'paused' WHERE id = $1",
      [local.run.id]
    );
    expect((await resumeWorkflowRun(local.run.id)).status).toBe('running');
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [local.run.id]
    );
    const drain = () => drainResourceStarts({ resource: 'local', hostId: 'host' });
    expect(await drain()).toMatchObject([{ runId: readOnly.run.id }]);
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [readOnly.run.id]
    );
    expect(await drain()).toMatchObject([{ runId: branchless.run.id }]);
    expect(await getResourceStartRequest(guarded.run.id)).toMatchObject({ status: 'queued' });
    expect(await getWorkflowRun(guarded.run.id)).toBeNull();
    expect((await getWorkflowRun(foreign.run.id))?.status).toBe('pending');
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'failed' WHERE id = $1",
      [branchless.run.id]
    );
    expect((await resumeWorkflowRun(branchless.run.id)).status).toBe('running');
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id IN ($1, $2)",
      [foreign.run.id, branchless.run.id]
    );
    expect(await drain()).toMatchObject([{ runId: guarded.run.id }]);
  });
}

/** Accept a matched receipt whose one binding starts `prepared`, and claim its preparation. */
async function prepareBinding(
  store: ReturnType<typeof createWorkflowStore>,
  resource = 'local',
  capacity = 2,
  prepared = launch(crypto.randomUUID())
) {
  const receiptId = crypto.randomUUID();
  const identity = { receiptId, bindingId: 'binding', ownerId: 'owner' };
  await store.acceptStartReceipt({
    receipt: {
      id: receiptId,
      sourceInstanceId: 'local-membership',
      deliveryId: null,
      contentDigest: 'local',
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: 'binding',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: '22222222-2222-4222-8222-222222222222',
        resource,
        capacity,
        overlap: 'queue',
        launch: {
          cwd: prepared.execution.cwd,
          workflowName: 'test',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
    ],
  });
  expect(await store.claimStartBindingPreparation(identity)).toBe(true);
  return { ...identity, launch: prepared };
}

for (const damage of ['missing', 'queued', 'skipped', 'withdrawn'] as const) {
  test(`local SQL membership refuses a ${damage} request until repair or terminal release`, async () => {
    const store = createWorkflowStore();
    const holder = launch(crypto.randomUUID());
    const waiting = launch(crypto.randomUUID());
    const resuming = launch(crypto.randomUUID());
    waiting.execution.cwd = holder.execution.cwd;
    const input = (prepared: PreparedWorkflowLaunch) => ({
      resource: 'local',
      capacity: 2,
      hostId: 'host',
      overlap: 'queue' as const,
      launch: prepared,
    });
    await store.admitResourceStart(input(holder));
    await store.admitResourceStart(input(waiting));
    await store.admitResourceStart(input(resuming));
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'paused' WHERE id = $1",
      [resuming.run.id]
    );
    const incomingBinding = await prepareBinding(store);
    if (damage === 'missing') {
      await getDatabase().query('DELETE FROM remote_agent_resource_start_requests WHERE id = $1', [
        holder.run.id,
      ]);
    } else {
      await getDatabase().query(
        'UPDATE remote_agent_resource_start_requests SET status = $2 WHERE id = $1',
        [holder.run.id, damage]
      );
    }
    for (const workingPath of [holder.execution.cwd, null]) {
      await getDatabase().query(
        'UPDATE remote_agent_workflow_runs SET working_path = $2 WHERE id = $1',
        [holder.run.id, workingPath]
      );
      for (const guard of [true, false]) {
        const incoming = launch(crypto.randomUUID());
        incoming.execution.cwd = holder.execution.cwd;
        incoming.run.metadata.admission_checkout_guard = guard;
        for (const overlap of ['queue', 'skip'] as const)
          await expect(store.admitResourceStart({ ...input(incoming), overlap })).rejects.toThrow();
      }
      await expect(
        store.drainResourceStarts({ resource: 'local', hostId: 'host' })
      ).rejects.toThrow();
      await expect(store.resumeWorkflowRun(resuming.run.id)).rejects.toThrow(
        'no matching admitted request'
      );
      await expect(store.completeStartBindingPreparation(incomingBinding)).rejects.toThrow(
        'no matching admitted request'
      );
    }
    expect((await store.getWorkflowRun(holder.run.id))?.status).toBe('pending');
    if (damage === 'queued')
      await getDatabase().query('DELETE FROM remote_agent_resource_start_requests WHERE id = $1', [
        holder.run.id,
      ]);
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [holder.run.id]
    );
    expect(await store.drainResourceStarts({ resource: 'local', hostId: 'host' })).toMatchObject([
      { runId: waiting.run.id },
    ]);
  });
}

for (const damagedLaunch of ['{', '{}', 'mismatched-id']) {
  test(`SQL host drains valid predecessors before queued damage: ${damagedLaunch}`, async () => {
    const { createSqlWorkflowHost } = await import('../workflows/sql-host');
    const { drainResourceStartHost } = await import('../workflows/resource-start-host');
    const { ResourceStartDrainError } = await import('../workflows/resource-start-drain-error');
    const host = createSqlWorkflowHost();
    const queue: string[] = [];
    const holders: string[] = [];
    for (const resource of ['a', 'z']) {
      for (let index = 0; index < (resource === 'a' ? 4 : 2); index++) {
        const prepared = launch(crypto.randomUUID());
        prepared.execution.cwd = `/${resource}`;
        await host.deps.store.admitResourceStart({
          resource,
          capacity: 1,
          hostId: 'host',
          overlap: 'queue',
          launch: prepared,
        });
        if (index === 0) holders.push(prepared.run.id);
        else queue.push(prepared.run.id);
      }
    }
    for (const id of holders)
      await getDatabase().query(
        "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
        [id]
      );
    await getDatabase().query(
      'UPDATE remote_agent_resource_start_requests SET launch = $2 WHERE id = $1',
      [
        queue[1]!,
        damagedLaunch === 'mismatched-id'
          ? JSON.stringify(launch(crypto.randomUUID()))
          : damagedLaunch,
      ]
    );
    const started: string[] = [];
    const error = await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: async id => {
        started.push(id);
        return null;
      },
    }).catch((error: unknown) => error);
    expect(started).toEqual([queue[0]!, queue[3]!]);
    expect(error).toBeInstanceOf(ResourceStartDrainError);
    expect(await getWorkflowRun(queue[1]!)).toBeNull();
    expect(await getWorkflowRun(queue[2]!)).toBeNull();
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [queue[0]!]
    );
    expect(await host.deps.store.drainResourceStarts({ resource: 'a', hostId: 'host' })).toEqual(
      []
    );
    expect(await getWorkflowRun(queue[2]!)).toBeNull();
  });
}

for (const damagedLaunch of ['{', '{}', 'mismatched-id']) {
  test(`SQL host drains independent resources after queued launch corruption: ${damagedLaunch}`, async () => {
    const { createSqlWorkflowHost } = await import('../workflows/sql-host');
    const { drainResourceStartHost } = await import('../workflows/resource-start-host');
    const { ResourceStartDrainError } = await import('../workflows/resource-start-drain-error');
    const host = createSqlWorkflowHost();
    const queued: string[] = [];
    for (const resource of ['a', 'z']) {
      const holder = launch(crypto.randomUUID());
      const waiting = launch(crypto.randomUUID());
      const input = (prepared: PreparedWorkflowLaunch) => ({
        resource,
        capacity: 1,
        hostId: 'host',
        overlap: 'queue' as const,
        launch: prepared,
      });
      await host.deps.store.admitResourceStart(input(holder));
      await host.deps.store.admitResourceStart(input(waiting));
      queued.push(waiting.run.id);
      await getDatabase().query(
        "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
        [holder.run.id]
      );
    }
    const preparing = await prepareBinding(host.deps.store, 'a', 1);
    const receiptId = crypto.randomUUID();
    await acceptStartReceipt({
      receipt: {
        id: receiptId,
        sourceInstanceId: 'older',
        deliveryId: null,
        contentDigest: 'older',
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: null,
      },
      outcome: 'unmatched',
      bindings: [],
    });
    await getDatabase().query(
      'UPDATE remote_agent_resource_start_requests SET launch = $2, receipt_id = $3 WHERE id = $1',
      [
        queued[0]!,
        damagedLaunch === 'mismatched-id'
          ? JSON.stringify(launch(crypto.randomUUID()))
          : damagedLaunch,
        receiptId,
      ]
    );
    expect(await host.deps.store.drainResourceStarts({ resource: 'a', hostId: 'host' })).toEqual(
      []
    );
    await expect(
      host.deps.store.admitResourceStart({
        resource: 'a',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: launch(crypto.randomUUID()),
      })
    ).rejects.toThrow();
    await expect(host.deps.store.completeStartBindingPreparation(preparing)).rejects.toThrow();
    for (const status of ['paused', 'failed']) {
      const resuming = await host.deps.store.createWorkflowRun(launch(crypto.randomUUID()).run);
      await getDatabase().query(
        `INSERT INTO remote_agent_resource_start_requests
          (id, resource_key, host_id, overlap_policy, status, launch)
          VALUES ($1, 'a', 'host', 'queue', 'admitted', $2)`,
        [resuming.id, JSON.stringify(launch(resuming.id))]
      );
      await getDatabase().query('UPDATE remote_agent_workflow_runs SET status = $2 WHERE id = $1', [
        resuming.id,
        status,
      ]);
      await expect(host.deps.store.resumeWorkflowRun(resuming.id)).rejects.toThrow();
      await host.deps.store.cancelWorkflowRun(resuming.id);
    }
    const inspections = await host.deps.store.listQueuedResourceStartsForHost('host');
    expect(inspections.find(row => row.id === queued[0])).toMatchObject({
      error: expect.any(Error),
    });
    const started: string[] = [];
    const error = await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: async id => {
        started.push(id);
        return null;
      },
    }).catch((error: unknown) => error);
    expect(started).toEqual([queued[1]!]);
    expect(error).toBeInstanceOf(ResourceStartDrainError);
    if (!(error instanceof ResourceStartDrainError)) throw new Error('expected drain failure');
    expect(error.failures[0]?.receiptId).toBe(receiptId);
    expect(await host.deps.store.getWorkflowRun(queued[0]!)).toBeNull();
  });
}

/**
 * 201 pending bindings on 'host': 101 receipts, so their ids span two pages, and the first
 * has 101 bindings, so the first page of ids holds more pending bindings than one read
 * returns. Their run-as user does not exist: preparation ends at its first step, which
 * keeps them cheap and still takes each binding out of pending.
 */
async function acceptPagesOfPendingBindings(
  host: ReturnType<typeof import('../workflows/sql-host').createSqlWorkflowHost>
): Promise<string[]> {
  const receiptIds = Array.from({ length: 101 }, () => crypto.randomUUID());
  const binding = (index: number) => ({
    bindingId: `binding-${String(index)}`,
    bindingRevision: null,
    hostId: 'host',
    runAsUserId: '99999999-9999-4999-8999-999999999999',
    resource: 'pool',
    overlap: 'skip' as const,
    launch: {
      cwd: '/tmp/test',
      workflowName: 'test',
      inputs: {},
      isolation: { kind: 'in-place' as const },
    },
  });
  for (const [index, receiptId] of receiptIds.entries())
    await host.deps.store.acceptStartReceipt({
      receipt: {
        id: receiptId,
        sourceInstanceId: `caused-${String(index)}`,
        deliveryId: null,
        contentDigest: 'digest',
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: null,
      },
      outcome: 'matched',
      bindings: [
        binding(0),
        ...Array.from({ length: index === 0 ? 100 : 0 }, (_, more) => binding(more + 1)),
      ],
    });
  return receiptIds;
}

async function expectAllBindingsPrepared(error: unknown): Promise<void> {
  const { ResourceStartDrainError } = await import('../workflows/resource-start-drain-error');
  if (!(error instanceof ResourceStartDrainError)) throw new Error('expected drain failure');
  expect(error.failures).toHaveLength(201);
  expect(
    (
      await getDatabase().query(
        'SELECT preparation_status AS status, COUNT(*) AS count FROM remote_agent_start_receipt_bindings GROUP BY preparation_status'
      )
    ).rows
  ).toEqual([{ status: 'rejected', count: 201 }]);
}

for (const handOff of ['handed_off', 'hand_off_failed', 'uncertain'] as const) {
  test(`a drain records how it handed an admitted start over on the pending run: ${handOff}`, async () => {
    const { createSqlWorkflowHost } = await import('../workflows/sql-host');
    const { drainResourceStartHost } = await import('../workflows/resource-start-host');
    const { HandOffUncertainError } = await import('../workflows/start-executor');
    const host = createSqlWorkflowHost();
    const [holder, next] = [launch(crypto.randomUUID()), launch(crypto.randomUUID())];
    for (const prepared of [holder, next])
      await host.deps.store.admitResourceStart({
        resource: 'resource',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue',
        launch: prepared,
      });
    await getDatabase().query(
      "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
      [holder.run.id]
    );

    const drained = await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: async () => {
        if (handOff === 'hand_off_failed') throw new Error('spawn failed');
        if (handOff === 'uncertain') throw new HandOffUncertainError('relay lost');
        return { pid: 4242 };
      },
    }).catch((error: unknown) => error);

    const run = await getWorkflowRun(next.run.id);
    expect(run?.status).toBe('pending');
    if (handOff === 'handed_off') {
      expect(drained).toBeUndefined();
      expect(run?.metadata.start_executor).toMatchObject({
        kind: handOff,
        host: hostname(),
        pid: 4242,
      });
    } else {
      // The hand-off's own failure is still reported to the drain's caller.
      expect(drained).toBeInstanceOf(Error);
      // A hand-off that may have started its executor proves nothing, so nothing is recorded.
      expect(run?.metadata.start_executor).toEqual(
        handOff === 'uncertain' ? undefined : { kind: handOff }
      );
    }
  });
}

test('a drain re-dispatches unowned admitted starts for its host and leaves unknown or foreign starts alone', async () => {
  const { createSqlWorkflowHost } = await import('../workflows/sql-host');
  const { drainResourceStartHost } = await import('../workflows/resource-start-host');
  const { HandOffUncertainError } = await import('../workflows/start-executor');
  const host = createSqlWorkflowHost();
  const uid = process.getuid?.();
  // No process has this id, so signal 0 reports ESRCH.
  const gonePid = 2147483646;

  const admitPending = async (
    resource: string,
    hostId: string,
    startExecutor?: Record<string, unknown>
  ): Promise<string> => {
    const prepared = launch(crypto.randomUUID());
    await host.deps.store.admitResourceStart({
      resource,
      capacity: 1,
      hostId,
      overlap: 'queue',
      launch: prepared,
    });
    if (startExecutor !== undefined) {
      await host.deps.store.updateWorkflowRunMetadataIfPending(prepared.run.id, {
        start_executor: startExecutor,
      });
    }
    return prepared.run.id;
  };

  const failedId = await admitPending('res-failed', 'host', { kind: 'hand_off_failed' });
  const deadPidId = await admitPending('res-dead-pid', 'host', {
    kind: 'handed_off',
    host: hostname(),
    pid: gonePid,
    ...(uid === undefined ? {} : { uid }),
  });
  const unrecordedId = await admitPending('res-unrecorded', 'host');
  const livePidId = await admitPending('res-live-pid', 'host', {
    kind: 'handed_off',
    host: hostname(),
    pid: process.pid,
    ...(uid === undefined ? {} : { uid }),
  });
  const remoteHostId = await admitPending('res-remote-host', 'host', {
    kind: 'handed_off',
    host: 'other-host.invalid',
    pid: gonePid,
    ...(uid === undefined ? {} : { uid }),
  });
  const foreignHostId = await admitPending('res-foreign-host', 'other-host', {
    kind: 'hand_off_failed',
  });

  const dispatched: string[] = [];
  await drainResourceStartHost({
    ...host,
    hostId: 'host',
    startAdmitted: async requestId => {
      dispatched.push(requestId);
      return { pid: process.pid };
    },
  });

  expect([...dispatched].sort()).toEqual([failedId, deadPidId].sort());
  for (const id of [failedId, deadPidId]) {
    const run = await getWorkflowRun(id);
    expect(run?.metadata.start_executor).toMatchObject({
      kind: 'handed_off',
      host: hostname(),
      pid: process.pid,
    });
  }
  // A second drain sees the live pid (unknown) and dispatches nothing further.
  dispatched.length = 0;
  await drainResourceStartHost({
    ...host,
    hostId: 'host',
    startAdmitted: async requestId => {
      dispatched.push(requestId);
      return { pid: process.pid };
    },
  });
  expect(dispatched).toEqual([]);
  // Untouched runs keep their original metadata.
  expect((await getWorkflowRun(unrecordedId))?.metadata.start_executor).toBeUndefined();
  expect((await getWorkflowRun(livePidId))?.metadata.start_executor).toMatchObject({
    kind: 'handed_off',
    pid: process.pid,
  });
  expect((await getWorkflowRun(remoteHostId))?.metadata.start_executor).toMatchObject({
    kind: 'handed_off',
    host: 'other-host.invalid',
    pid: gonePid,
  });
  expect((await getWorkflowRun(foreignHostId))?.metadata.start_executor).toEqual({
    kind: 'hand_off_failed',
  });

  // An uncertain re-dispatch clears the stale absence proof so later drains treat it as unknown.
  const uncertainId = await admitPending('res-uncertain', 'host', { kind: 'hand_off_failed' });
  const err = await drainResourceStartHost({
    ...host,
    hostId: 'host',
    startAdmitted: async requestId => {
      dispatched.push(requestId);
      throw new HandOffUncertainError('relay lost');
    },
  }).catch((caught: unknown) => caught);
  expect(err).toBeInstanceOf(Error);
  expect(dispatched).toEqual([uncertainId]);
  expect((await getWorkflowRun(uncertainId))?.metadata.start_executor).toBeUndefined();

  dispatched.length = 0;
  await drainResourceStartHost({
    ...host,
    hostId: 'host',
    startAdmitted: async requestId => {
      dispatched.push(requestId);
      return { pid: process.pid };
    },
  });
  expect(dispatched).toEqual([]);
});

test('a drain does not re-dispatch a start whose hand-off failed in the same pass', async () => {
  const { createSqlWorkflowHost } = await import('../workflows/sql-host');
  const { drainResourceStartHost } = await import('../workflows/resource-start-host');
  const host = createSqlWorkflowHost();
  const [holder, next] = [launch(crypto.randomUUID()), launch(crypto.randomUUID())];
  for (const prepared of [holder, next])
    await host.deps.store.admitResourceStart({
      resource: 'resource',
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: prepared,
    });
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
    [holder.run.id]
  );

  const attempts: string[] = [];
  const err = await drainResourceStartHost({
    ...host,
    hostId: 'host',
    startAdmitted: async requestId => {
      attempts.push(requestId);
      throw new Error('spawn failed');
    },
  }).catch((caught: unknown) => caught);

  expect(err).toBeInstanceOf(Error);
  expect(attempts).toEqual([next.run.id]);
});

test('a drain retries a repeatedly failing or dying unowned start once, then leaves it listed for trigger execute', async () => {
  const { createSqlWorkflowHost } = await import('../workflows/sql-host');
  const { drainResourceStartHost } = await import('../workflows/resource-start-host');
  const { UNOWNED_REDISPATCH_METADATA_KEY } = await import(
    '@archon/workflows/schemas/start-executor'
  );
  const { hostOwnerObserver } = await import('../operations/attention-queue');
  const { observeLostOwners } = await import('@archon/workflows/owner-observation');
  const host = createSqlWorkflowHost();
  const uid = process.getuid?.();
  const gonePid = 2147483646;

  const admitWith = async (resource: string, startExecutor: Record<string, unknown>) => {
    const prepared = launch(crypto.randomUUID());
    await host.deps.store.admitResourceStart({
      resource,
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: prepared,
    });
    await host.deps.store.updateWorkflowRunMetadataIfPending(prepared.run.id, {
      start_executor: startExecutor,
    });
    return prepared.run.id;
  };

  const failTwiceId = await admitWith('res-fail-twice', { kind: 'hand_off_failed' });
  const deadTwiceId = await admitWith('res-dead-twice', {
    kind: 'handed_off',
    host: hostname(),
    pid: gonePid,
    ...(uid === undefined ? {} : { uid }),
  });

  // First drain: both unowned starts are handed over once; both fail/die again.
  const firstPass: string[] = [];
  const firstErr = await drainResourceStartHost({
    ...host,
    hostId: 'host',
    startAdmitted: async requestId => {
      firstPass.push(requestId);
      if (requestId === failTwiceId) throw new Error('spawn failed again');
      return { pid: gonePid };
    },
  }).catch((caught: unknown) => caught);
  expect(firstErr).toBeInstanceOf(Error);
  expect([...firstPass].sort()).toEqual([failTwiceId, deadTwiceId].sort());

  // Both keep their unowned start_executor record AND carry the single-retry mark.
  const failRun = await getWorkflowRun(failTwiceId);
  const deadRun = await getWorkflowRun(deadTwiceId);
  expect(failRun?.metadata[UNOWNED_REDISPATCH_METADATA_KEY]).toBe(true);
  expect(failRun?.metadata.start_executor).toMatchObject({ kind: 'hand_off_failed' });
  expect(deadRun?.metadata[UNOWNED_REDISPATCH_METADATA_KEY]).toBe(true);
  expect(deadRun?.metadata.start_executor).toMatchObject({ kind: 'handed_off', pid: gonePid });

  // Second drain: neither is retried automatically again.
  const secondPass: string[] = [];
  await drainResourceStartHost({
    ...host,
    hostId: 'host',
    startAdmitted: async requestId => {
      secondPass.push(requestId);
      return { pid: process.pid };
    },
  });
  expect(secondPass).toEqual([]);

  // Both remain listed as owner_lost (unowned) for operator trigger execute.
  const { isAttentionDegraded } = await import('@archon/workflows/schemas/attention-degraded');
  const observer = hostOwnerObserver(host.deps.store);
  const runs = (await observer.runs()).flatMap(r => (isAttentionDegraded(r) ? [] : [r]));
  const lost = await observeLostOwners(observer, runs);
  expect(lost.map(item => item?.start?.requestId).sort()).toEqual(
    [failTwiceId, deadTwiceId].sort()
  );

  // Operator trigger execute (claiming the pending run directly) still works regardless of the retry mark.
  const claimed = await host.deps.store.claimPendingWorkflowRun(failTwiceId, '/tmp/operator');
  expect(claimed?.status).toBe('running');
});

test('concurrent drains racing on the same unowned start dispatch exactly once and stale proof never overwrites newer proof', async () => {
  const { createSqlWorkflowHost } = await import('../workflows/sql-host');
  const { drainResourceStartHost } = await import('../workflows/resource-start-host');
  const { UNOWNED_REDISPATCH_METADATA_KEY } = await import(
    '@archon/workflows/schemas/start-executor'
  );
  const host = createSqlWorkflowHost();

  const prepared = launch(crypto.randomUUID());
  const staleProof = { kind: 'hand_off_failed' };
  await host.deps.store.admitResourceStart({
    resource: 'res-race',
    capacity: 1,
    hostId: 'host',
    overlap: 'queue',
    launch: prepared,
  });
  await host.deps.store.updateWorkflowRunMetadataIfPending(prepared.run.id, {
    start_executor: staleProof,
  });

  // Barrier: hold both concurrent drains right after observing the unowned start so both race to claim.
  let arrived = 0;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>(resolve => {
    releaseBarrier = resolve;
  });
  const baseStore = host.deps.store;
  const barrierStore = {
    ...baseStore,
    claimUnownedStartForRedispatch: async (id: string, expected: unknown) => {
      arrived += 1;
      if (arrived === 2) releaseBarrier();
      await barrier;
      return baseStore.claimUnownedStartForRedispatch(id, expected);
    },
  };

  const dispatched: string[] = [];
  const runDrain = () =>
    drainResourceStartHost({
      ...host,
      deps: { ...host.deps, store: barrierStore },
      hostId: 'host',
      startAdmitted: async requestId => {
        dispatched.push(requestId);
        return { pid: process.pid };
      },
    });

  await Promise.all([runDrain(), runDrain()]);
  expect(dispatched).toEqual([prepared.run.id]);
  const afterRace = await getWorkflowRun(prepared.run.id);
  expect(afterRace?.metadata[UNOWNED_REDISPATCH_METADATA_KEY]).toBe(true);
  expect(afterRace?.metadata.start_executor).toMatchObject({
    kind: 'handed_off',
    host: hostname(),
    pid: process.pid,
  });

  // Stale-proof replacement: if a newer start_executor proof was recorded before claim, claim returns false
  // and preserves the newer proof without setting unowned_redispatched.
  const replaced = launch(crypto.randomUUID());
  await host.deps.store.admitResourceStart({
    resource: 'res-stale',
    capacity: 1,
    hostId: 'host',
    overlap: 'queue',
    launch: replaced,
  });
  const newerProof = { kind: 'handed_off', host: hostname(), pid: process.pid };
  await host.deps.store.updateWorkflowRunMetadataIfPending(replaced.run.id, {
    start_executor: newerProof,
  });
  expect(await baseStore.claimUnownedStartForRedispatch(replaced.run.id, staleProof)).toBe(false);
  const afterStale = await getWorkflowRun(replaced.run.id);
  expect(afterStale?.metadata.start_executor).toEqual(newerProof);
  expect(afterStale?.metadata[UNOWNED_REDISPATCH_METADATA_KEY]).toBeUndefined();
});

test('a claim whose hand-off never happens leaves the start listed and does not retry it again', async () => {
  const { createSqlWorkflowHost } = await import('../workflows/sql-host');
  const { drainResourceStartHost } = await import('../workflows/resource-start-host');
  const { UNOWNED_REDISPATCH_METADATA_KEY } = await import(
    '@archon/workflows/schemas/start-executor'
  );
  const { hostOwnerObserver } = await import('../operations/attention-queue');
  const { observeLostOwners } = await import('@archon/workflows/owner-observation');
  const host = createSqlWorkflowHost();
  const proof = { kind: 'hand_off_failed' };

  const prepared = launch(crypto.randomUUID());
  await host.deps.store.admitResourceStart({
    resource: 'res-claim-no-handoff',
    capacity: 1,
    hostId: 'host',
    overlap: 'queue',
    launch: prepared,
  });
  await host.deps.store.updateWorkflowRunMetadataIfPending(prepared.run.id, {
    start_executor: proof,
  });

  // The drain claims its one retry, then stops before it hands the start over.
  let claimed = false;
  const dyingStore = {
    ...host.deps.store,
    claimUnownedStartForRedispatch: async (id: string, expected: unknown) => {
      claimed = await host.deps.store.claimUnownedStartForRedispatch(id, expected);
      throw new Error('drain stopped after the claim');
    },
  };
  const dispatched: string[] = [];
  await drainResourceStartHost({
    ...host,
    deps: { ...host.deps, store: dyingStore },
    hostId: 'host',
    startAdmitted: async requestId => {
      dispatched.push(requestId);
      return { pid: process.pid };
    },
  }).catch((caught: unknown) => caught);
  expect(claimed).toBe(true);
  expect(dispatched).toEqual([]);

  // The old proof stays, with the retry mark, so the start is still provably unowned.
  const afterClaim = await getWorkflowRun(prepared.run.id);
  expect(afterClaim?.status).toBe('pending');
  expect(afterClaim?.metadata[UNOWNED_REDISPATCH_METADATA_KEY]).toBe(true);
  expect(afterClaim?.metadata.start_executor).toEqual(proof);
  const { isAttentionDegraded } = await import('@archon/workflows/schemas/attention-degraded');
  const observer = hostOwnerObserver(host.deps.store);
  const runs = (await observer.runs()).flatMap(r => (isAttentionDegraded(r) ? [] : [r]));
  const lost = await observeLostOwners(observer, runs);
  expect(lost.map(item => item?.start?.requestId)).toContain(prepared.run.id);

  // A later drain does not hand it over again; an operator still can.
  const laterPass: string[] = [];
  await drainResourceStartHost({
    ...host,
    hostId: 'host',
    startAdmitted: async requestId => {
      laterPass.push(requestId);
      return { pid: process.pid };
    },
  });
  expect(laterPass).toEqual([]);
  const claimedByOperator = await host.deps.store.claimPendingWorkflowRun(
    prepared.run.id,
    '/tmp/operator'
  );
  expect(claimedByOperator?.status).toBe('running');
});

test('a claim that fails is reported and the pass goes on with the next unowned start', async () => {
  const { createSqlWorkflowHost } = await import('../workflows/sql-host');
  const { drainResourceStartHost } = await import('../workflows/resource-start-host');
  const host = createSqlWorkflowHost();
  const ids: string[] = [];
  for (const resource of ['res-claim-1', 'res-claim-2']) {
    const prepared = launch(crypto.randomUUID());
    await host.deps.store.admitResourceStart({
      resource,
      capacity: 1,
      hostId: 'host',
      overlap: 'queue',
      launch: prepared,
    });
    await host.deps.store.updateWorkflowRunMetadataIfPending(prepared.run.id, {
      start_executor: { kind: 'hand_off_failed' },
    });
    ids.push(prepared.run.id);
  }

  let broken: string | undefined;
  const store = {
    ...host.deps.store,
    claimUnownedStartForRedispatch: async (id: string, expected: unknown) => {
      broken ??= id;
      if (id === broken) throw new Error('damaged log');
      return host.deps.store.claimUnownedStartForRedispatch(id, expected);
    },
  };
  const dispatched: string[] = [];
  const err = await drainResourceStartHost({
    ...host,
    deps: { ...host.deps, store },
    hostId: 'host',
    startAdmitted: async requestId => {
      dispatched.push(requestId);
      return { pid: process.pid };
    },
  }).catch((caught: unknown) => caught);

  expect(err).toBeInstanceOf(Error);
  expect(dispatched).toEqual(ids.filter(id => id !== broken));
  expect(dispatched).toHaveLength(1);
});

test('a run end prepares every start it caused, past one page of receipts and one page of bindings', async () => {
  const { createSqlWorkflowHost } = await import('../workflows/sql-host');
  const { startReceiptBindings } = await import('../workflows/resource-start-host');
  const host = createSqlWorkflowHost();
  const receiptIds = await acceptPagesOfPendingBindings(host);

  await expectAllBindingsPrepared(
    await startReceiptBindings(
      { ...host, hostId: 'host', startAdmitted: async () => null },
      new Set(receiptIds)
    ).catch((caught: unknown) => caught)
  );
});

// A withdrawn hold drains each host once; a CLI-only host has no later pass to pick up the rest.
test('a host pass prepares every pending binding of its host, past one page', async () => {
  const { createSqlWorkflowHost } = await import('../workflows/sql-host');
  const { drainResourceStartHost } = await import('../workflows/resource-start-host');
  const host = createSqlWorkflowHost();
  await acceptPagesOfPendingBindings(host);

  await expectAllBindingsPrepared(
    await drainResourceStartHost({
      ...host,
      hostId: 'host',
      startAdmitted: async () => null,
    }).catch((caught: unknown) => caught)
  );
});

for (const phase of ['admission', 'drain'] as const) {
  for (const guarded of [false, true]) {
    test(`foreign SQL membership wins over a local request during ${phase}, guarded=${guarded}`, async () => {
      const store = createWorkflowStore();
      const foreign = launch(crypto.randomUUID());
      const reader = launch(crypto.randomUUID());
      reader.execution.cwd = foreign.execution.cwd;
      reader.run.metadata.admission_checkout_guard = guarded;
      const input = (prepared: PreparedWorkflowLaunch, resource = 'local') => ({
        resource,
        capacity: 1,
        hostId: 'host',
        overlap: 'queue' as const,
        launch: prepared,
      });
      await store.admitResourceStart(input(foreign, 'foreign'));
      await store.claimPendingWorkflowRun(foreign.run.id, foreign.execution.cwd);
      if (phase === 'drain') {
        const capacity = launch(crypto.randomUUID());
        await store.admitResourceStart(input(capacity));
        expect(await store.admitResourceStart(input(reader))).toMatchObject({ status: 'queued' });
        await store.cancelWorkflowRun(capacity.run.id);
      }
      await getDatabase().withTransaction(query => lockResourceSlot(query, 'local', 1));
      await getDatabase().query(
        'UPDATE remote_agent_resource_start_requests SET resource_key = $2 WHERE id = $1',
        [foreign.run.id, 'local']
      );
      if (phase === 'admission') {
        expect(await store.admitResourceStart(input(reader))).toMatchObject({
          status: guarded ? 'queued' : 'admitted',
          ...(guarded ? { blocker: { kind: 'run', id: foreign.run.id } } : {}),
        });
      } else {
        expect(
          await store.drainResourceStarts({ resource: 'local', hostId: 'host' })
        ).toMatchObject(guarded ? [] : [{ runId: reader.run.id }]);
      }
      expect((await store.getWorkflowRun(foreign.run.id))?.status).toBe('running');
      if (guarded) {
        await store.cancelWorkflowRun(foreign.run.id);
        expect(
          await store.drainResourceStarts({ resource: 'local', hostId: 'host' })
        ).toMatchObject([{ runId: reader.run.id }]);
      }
    });
  }
}

for (const operation of ['admission', 'preparation', 'drain'] as const) {
  for (const damage of ['valid', 'missing', 'corrupt'] as const) {
    test(`an admitted foreign pending run blocks ${operation} at any age with ${damage} launch`, async () => {
      const store = createWorkflowStore();
      const foreign = launch(crypto.randomUUID());
      const incoming = launch(crypto.randomUUID());
      incoming.execution.cwd = foreign.execution.cwd;
      const input = (prepared: PreparedWorkflowLaunch, resource = 'local') => ({
        resource,
        capacity: 1,
        hostId: 'host',
        overlap: 'queue' as const,
        launch: prepared,
      });
      await store.admitResourceStart(input(foreign, 'foreign'));
      await getDatabase().withTransaction(query => lockResourceSlot(query, 'local', 1));
      if (operation === 'drain')
        expect(await store.admitResourceStart(input(incoming))).toMatchObject({ status: 'queued' });
      const preparing =
        operation === 'preparation' ? await prepareBinding(store, 'local', 1) : null;
      if (preparing) preparing.launch.execution.cwd = foreign.execution.cwd;
      await getDatabase().query(
        "UPDATE remote_agent_workflow_runs SET started_at = datetime('now', '-10 minutes') WHERE id = $1",
        [foreign.run.id]
      );
      await getDatabase().query(
        'UPDATE remote_agent_resource_start_requests SET resource_key = $2 WHERE id = $1',
        [foreign.run.id, 'local']
      );
      if (damage === 'missing')
        await getDatabase().query(
          'DELETE FROM remote_agent_resource_start_requests WHERE id = $1',
          [foreign.run.id]
        );
      if (damage === 'corrupt')
        await getDatabase().query(
          'UPDATE remote_agent_resource_start_requests SET launch = $2 WHERE id = $1',
          [foreign.run.id, '{']
        );
      const drain = () => store.drainResourceStarts({ resource: 'local', hostId: 'host' });
      const blocked = { status: 'queued', blocker: { kind: 'run', id: foreign.run.id } };
      if (operation === 'admission')
        expect(await store.admitResourceStart(input(incoming))).toMatchObject(blocked);
      else if (preparing)
        expect(await store.completeStartBindingPreparation(preparing)).toMatchObject(blocked);
      expect(await drain()).toEqual([]);
      expect((await store.getWorkflowRun(foreign.run.id))?.status).toBe('pending');
      await store.cancelWorkflowRun(foreign.run.id);
      expect(await drain()).toMatchObject([{ runId: (preparing?.launch ?? incoming).run.id }]);
    });
  }
}

test.each(['fresh pending', 'running', 'paused', 'expired local pending'] as const)(
  '%s SQL holders retain checkout or capacity ownership',
  async state => {
    const store = createWorkflowStore();
    const holder = launch(crypto.randomUUID());
    const incoming = launch(crypto.randomUUID());
    incoming.execution.cwd = holder.execution.cwd;
    const input = (prepared: PreparedWorkflowLaunch, resource = 'local') => ({
      resource,
      capacity: 1,
      hostId: 'host',
      overlap: 'queue' as const,
      launch: prepared,
    });
    const local = state === 'expired local pending';
    await store.admitResourceStart(input(holder, local ? 'local' : 'foreign'));
    if (state === 'running' || state === 'paused') {
      await store.claimPendingWorkflowRun(holder.run.id, holder.execution.cwd);
      if (state === 'paused') await store.updateWorkflowRun(holder.run.id, { status: 'paused' });
    }
    if (local) {
      incoming.execution.cwd = '/independent';
      await getDatabase().query(
        "UPDATE remote_agent_workflow_runs SET started_at = datetime('now', '-10 minutes') WHERE id = $1",
        [holder.run.id]
      );
    } else {
      await getDatabase().withTransaction(query => lockResourceSlot(query, 'local', 1));
      await getDatabase().query(
        'UPDATE remote_agent_resource_start_requests SET resource_key = $2 WHERE id = $1',
        [holder.run.id, 'local']
      );
    }
    expect(await store.admitResourceStart(input(incoming))).toMatchObject({
      status: 'queued',
      blocker: { kind: 'run', id: holder.run.id },
    });
  }
);
