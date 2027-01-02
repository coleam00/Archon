// @archon-test-isolated
/**
 * `start retry` refused: what it names as the cause, with secrets masked. The tests write to the SQL store
 * of a scratch `ARCHON_HOME`, set before anything opens the database, so they run in their own
 * process.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { StartRetryDeps } from './start-retry';

const SECRET = 'ghp_retrysecret0123456789abcdefABCDEF';
// An untyped error, as a failed fetch throws it, whose text holds a credential.
const failure = new Error(
  `git fetch failed: https://x-access-token:${SECRET}@github.com/acme/widgets`
);

let home: string;
let store: IWorkflowStore;
let deps: StartRetryDeps;

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'archon-trigger-retry-')));
  process.env.ARCHON_HOME = home;
  process.env.DATABASE_URL = '';
  // Loaded only now, so the database they open is the scratch home's.
  const { createWorkflowDeps, createWorkflowStore } = await import('../workflows/store-adapter');
  const { createWorkflowHostStore } = await import('../workflows/sql-host');
  const { startRetryDeps } = await import('./start-retry');
  store = createWorkflowStore();
  // Stands in for a surface whose preparation of the retried start failed, as the CLI's
  // `startWrittenStarts` records it: the binding is refused at the launch stage.
  const started = async (written: readonly SourceReceiptAcceptance[]): Promise<void> => {
    for (const { receipt } of written) await failLaunchPreparation(receipt.id);
  };
  deps = {
    ...startRetryDeps(
      { deps: { ...createWorkflowDeps(), store }, records: createWorkflowHostStore() },
      {},
      started
    ),
    hostWaking: 'wakes_none',
    drainsHost: () => false,
  };
});

afterAll(async () => {
  const { closeDatabase } = await import('../db/connection');
  await closeDatabase();
  await removeTempTree(home);
});

/** Refuse binding `build` of `receiptId` in launch preparation with `failure`, as a host records it. */
async function failLaunchPreparation(receiptId: string): Promise<void> {
  const { preparationRefusal, preparationStageFailure } = await import(
    '../workflows/preparation-refusal'
  );
  const identity = { receiptId, bindingId: 'build', ownerId: crypto.randomUUID() };
  if (!(await store.claimStartBindingPreparation(identity)))
    throw new Error('the start was not claimed');
  await store.failStartBindingPreparation({
    ...identity,
    error: preparationStageFailure('launch_preparation'),
    ...preparationRefusal(failure, 'launch_preparation'),
  });
}

/** A fired start of binding `build`, refused in launch preparation. */
async function refusedFire(): Promise<string> {
  const id = crypto.randomUUID();
  await store.acceptStartReceipt({
    receipt: {
      id,
      sourceInstanceId: 'fire',
      deliveryId: id,
      contentDigest: id,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
      itemKey: `retry-${id}`,
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: 'build',
        bindingRevision: 'r1',
        hostId: 'host',
        runAsUserId: 'operator',
        resource: 'build',
        capacity: 1,
        overlap: 'queue',
        launch: {
          cwd: home,
          workflowName: 'build',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
    ],
  });
  await failLaunchPreparation(id);
  return id;
}

/** `start retry` of `start`, as every surface calls it. */
async function retry(start: string) {
  const { invokeOperation } = await import('./operation');
  const { startOperationEntries } = await import('./start-operations');
  return invokeOperation(
    startOperationEntries.startRetry,
    { ...deps, userOf: async () => null },
    { start },
    { kind: 'operator' },
    'test'
  );
}

test('a retry its preparation refuses again names what failed, masked as trigger fire names it', async () => {
  const { drainFailureReasons } = await import('./queued-start-drain');
  const refusedId = await refusedFire();

  const outcome = await retry(refusedId);

  if (outcome.ok || outcome.refusal.code !== 'refused_again')
    throw new Error(`the retry was not refused again: ${JSON.stringify(outcome)}`);
  const { refusal } = outcome;
  // The cause `trigger fire` gives for this failure, from the function it gives it with.
  const cause = drainFailureReasons([failure]);
  expect(refusal.refusal).toEqual({ reason: 'launch_preparation_failed', problem: cause });
  expect(refusal.reason).toContain(cause);
  expect(refusal.message.endsWith(`The cause: ${refusal.reason}`)).toBe(true);
  // The retry's own receipt, linked to the refused one.
  expect(refusal.receiptId).not.toBe(refusedId);
  expect((await store.getStartReceipt(refusal.receiptId))?.retries).toBe(refusedId);
  expect(JSON.stringify(outcome)).not.toContain(SECRET);
});

test('a retry of a start its source refused says why, with a login masked', async () => {
  const id = crypto.randomUUID();
  await store.acceptStartReceipt({
    receipt: {
      id,
      sourceInstanceId: 'mail',
      deliveryId: id,
      contentDigest: id,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'unmatched',
    bindings: [],
    evaluatedBindings: [
      {
        bindingId: 'label',
        bindingRevision: null,
        status: 'rejected',
        reason: 'could not read https://user:hunter2@example.com/x',
      },
    ],
  });

  const outcome = await retry(id);
  expect(JSON.stringify(outcome)).not.toContain('hunter2');
  expect(outcome).toMatchObject({
    ok: false,
    refusal: {
      code: 'not_retryable',
      message: expect.stringContaining('(could not read https://***@example.com/x)'),
    },
  });
});
