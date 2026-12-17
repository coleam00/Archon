// @archon-test-isolated
/**
 * A start no run caused (a fire, a schedule, a webhook, a label) that is refused records why
 * on its binding row, and attention lists it while it is its item's newest step.
 */
import { observesItemMetadata } from '@archon/workflows/schemas/item-role';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { readItem } from '@archon/workflows/item-read';
import { resourceStartFixtures } from '@archon/workflows/store-conformance';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import { RUN_ENDED_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { createWorkflowStore } from '../workflows/store-adapter';
import { attentionQueueSource } from '../operations/attention-queue';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const CODEBASE_ID = '33333333-3333-4333-8333-333333333333';
const CONVERSATION_ID = '44444444-4444-4444-8444-444444444444';
const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-refused-starts-')));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
  await getDatabase().query(
    `INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Test')`,
    [USER_ID]
  );
  await getDatabase().query(
    `INSERT INTO remote_agent_codebases (id, name, default_cwd, ai_assistant_type) VALUES ($1, 'project', $2, 'claude')`,
    [CODEBASE_ID, root]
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

const store = () => createWorkflowStore();
const { launch } = resourceStartFixtures(CODEBASE_ID, CONVERSATION_ID);

function intent(extra: Partial<ResourceStartBindingIntent> = {}): ResourceStartBindingIntent {
  return {
    bindingId: 'build',
    bindingRevision: null,
    hostId: 'host',
    runAsUserId: USER_ID,
    resource: 'pool',
    capacity: 5,
    overlap: 'queue',
    launch: { cwd: root, workflowName: 'build', inputs: {}, isolation: { kind: 'in-place' } },
    ...extra,
  };
}

/** A receipt of one binding on `issue-1`, claimed for preparation; a fire's unless `actor`. */
async function claimed(binding: ResourceStartBindingIntent, actor: unknown = null) {
  const receiptId = crypto.randomUUID();
  await store().acceptStartReceipt({
    receipt: {
      id: receiptId,
      sourceInstanceId: 'source',
      deliveryId: null,
      contentDigest: receiptId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: actor as null,
      itemKey: 'issue-1',
    },
    outcome: 'matched',
    bindings: [binding],
  });
  const identity = { receiptId, bindingId: binding.bindingId, ownerId: crypto.randomUUID() };
  expect(await store().claimStartBindingPreparation(identity)).toBe(true);
  return identity;
}

const refused = async () =>
  (
    await listAttentionQueue(
      attentionQueueSource(store(), {
        findLatestByCodebaseAndWorkingPath: async () => null,
        listActive: async () => [],
      })
    )
  ).filter(item => 'kind' in item && item.kind === 'refused_start');

/** Move every run's start a minute later, so it follows a refusal in the same second. */
async function runsLater(): Promise<void> {
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET started_at = datetime(started_at, '+1 minute')"
  );
}

test('a start refused at its limit lists its item with the limit until a run starts on it', async () => {
  const limit = { limit: { name: 'rounds', starts: 1 } };
  const first = await claimed(intent(limit));
  expect(
    await store().completeStartBindingPreparation({ ...first, launch: launch() })
  ).toMatchObject({ status: 'admitted' });
  const second = await claimed(intent(limit));
  expect(
    await store().completeStartBindingPreparation({ ...second, launch: launch() })
  ).toMatchObject({ status: 'refused' });

  expect(await refused()).toEqual([
    expect.objectContaining({
      ref: `refused:${second.receiptId}:build`,
      project: expect.objectContaining({ codebaseId: CODEBASE_ID }),
      item: expect.objectContaining({ key: 'issue-1' }),
      start: expect.objectContaining({
        workflow: 'build',
        itemKey: 'issue-1',
        reason: 'start_limit',
        limit: expect.objectContaining({ name: 'rounds', starts: 1, used: 1, bindingId: 'build' }),
      }),
    }),
  ]);

  // A run that observes the item after the refusal moves nothing on; a step does.
  const shadow = await store().createWorkflowRun({
    workflow_name: 'shadow',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-1',
    metadata: observesItemMetadata({ observes: true }),
  });
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET started_at = datetime(started_at, '+1 minute') WHERE id = $1",
    [shadow.id]
  );
  expect(await refused()).toHaveLength(1);
  await store().createWorkflowRun({
    workflow_name: 'build',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-1',
  });
  await runsLater();
  expect(await refused()).toEqual([]);
});

test('a start refused in preparation names its reason and detail until the binding starts on the item', async () => {
  const failed = await claimed(intent());
  const fileSetting = { setting: 'policy', path: '/p/docs/policy.md', origin: 'project' } as const;
  await store().failStartBindingPreparation({
    ...failed,
    error: 'launch_preparation_failed',
    retryable: false,
    refusal: 'file_setting_missing',
    fileSetting,
  });
  expect(await refused()).toEqual([
    expect.objectContaining({
      // A fire records the start it would have made, so a retry can start it again.
      start: expect.objectContaining({
        reason: 'file_setting_missing',
        fileSetting,
        retryable: true,
      }),
    }),
  ]);
  expect(JSON.stringify(await refused())).not.toContain('checkoutHeld');

  // The same binding starting a workflow that observes the item leaves it listed; starting a
  // step on the item later closes it.
  await getDatabase().query(
    "UPDATE remote_agent_start_receipt_bindings SET updated_at = datetime(updated_at, '-1 minute')"
  );
  const observer = await claimed(intent());
  const base = launch();
  await store().completeStartBindingPreparation({
    ...observer,
    launch: { ...base, run: { ...base.run, metadata: observesItemMetadata({ observes: true }) } },
  });
  expect(await refused()).toHaveLength(1);
  const next = await claimed(intent());
  await store().completeStartBindingPreparation({ ...next, launch: launch() });
  expect(await refused()).toEqual([]);
});

test('a linked start refused before launch also stops its own item, naming the run that caused it, until a step starts there', async () => {
  const source = attentionQueueSource(store(), {
    findLatestByCodebaseAndWorkingPath: async () => null,
    listActive: async () => [],
  });
  // The linked item exists: a run already worked it.
  const earlier = await store().createWorkflowRun({
    workflow_name: 'plan',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-1',
  });
  await store().claimPendingWorkflowRun(earlier.id);
  await store().completeWorkflowRun(earlier.id, { duration_ms: 1 });
  const projectKey = String((await store().getItem(String(earlier.item_id)))?.projectKey);
  // A run on another item ends, and the start it caused on issue-1 is refused in preparation.
  const causing = await store().createWorkflowRun({
    workflow_name: 'deliver',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-0',
  });
  await store().claimPendingWorkflowRun(causing.id);
  await store().completeWorkflowRun(causing.id, { duration_ms: 1 });
  const linked = await claimed(intent(), { source: RUN_ENDED_SOURCE_ACTOR, id: causing.id });
  await store().failStartBindingPreparation({
    ...linked,
    error: 'launch_preparation_failed',
    retryable: false,
    refusal: 'no_default_provider',
  });

  const onTarget = expect.objectContaining({
    kind: 'refused_start',
    item: expect.objectContaining({ key: 'issue-1' }),
    start: expect.objectContaining({
      reason: 'no_default_provider',
      causedBy: { runId: causing.id, workflow: 'deliver' },
    }),
  });
  expect(await refused()).toEqual([onTarget]);
  const read = await readItem(source, projectKey, 'issue-1');
  expect(read?.standing.state).toBe('stopped');
  expect(read?.questions).toEqual([onTarget]);
  // The causing run still shows it on its own item.
  const stops = (await listAttentionQueue(source)).filter(
    item => 'kind' in item && item.kind === 'stopped'
  );
  expect(stops).toEqual([
    expect.objectContaining({ stoppedIn: expect.objectContaining({ runId: causing.id }) }),
  ]);

  // A step started on issue-1 since the refusal clears it there; the causing run's own stop
  // on issue-0 is not what clears it.
  const step = await store().createWorkflowRun({
    workflow_name: 'build',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-1',
  });
  // The refusal and the step share a second on SQLite; the step follows it.
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET started_at = datetime(started_at, '+1 minute') WHERE id = $1",
    [step.id]
  );
  expect(await refused()).toEqual([]);
});

test('a linked refusal outlives the causing stop, keeps no cause once that run is deleted, and clears when its binding starts a step there', async () => {
  const runOn = async (workflow: string, itemKey: string) => {
    const run = await store().createWorkflowRun({
      workflow_name: workflow,
      user_message: '',
      codebase_id: CODEBASE_ID,
      item_key: itemKey,
    });
    await store().claimPendingWorkflowRun(run.id);
    await store().completeWorkflowRun(run.id, { duration_ms: 1 });
    return run;
  };
  await runOn('plan', 'issue-1');
  const causing = await runOn('deliver', 'issue-0');
  const linked = await claimed(intent(), { source: RUN_ENDED_SOURCE_ACTOR, id: causing.id });
  await store().failStartBindingPreparation({
    ...linked,
    error: 'launch_preparation_failed',
    retryable: false,
    refusal: 'no_default_provider',
  });
  const listed = (causedBy?: unknown) =>
    expect.objectContaining({
      item: expect.objectContaining({ key: 'issue-1' }),
      start:
        causedBy === undefined
          ? expect.not.objectContaining({ causedBy: expect.anything() })
          : expect.objectContaining({ causedBy }),
    });

  // A later step on the causing run's own item closes that run's stop, not this listing.
  const later = await runOn('deliver', 'issue-0');
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET started_at = datetime(started_at, '+1 minute') WHERE id = $1",
    [later.id]
  );
  expect(await refused()).toEqual([listed({ runId: causing.id, workflow: 'deliver' })]);

  // Cleaning up the causing run, the only old one, drops only the cause.
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET started_at = datetime(started_at, '-30 days'), active_phase_started_at = NULL WHERE id = $1",
    [causing.id]
  );
  expect((await store().deleteOldWorkflowRuns(7)).runs.map(run => run.id)).toEqual([causing.id]);
  expect(await refused()).toEqual([listed()]);

  // The same binding preparing a step on the item later clears it by itself: the run it
  // launched is dated before the refusal, so no step started on the item since.
  await getDatabase().query(
    "UPDATE remote_agent_start_receipt_bindings SET updated_at = datetime(updated_at, '-1 minute') WHERE receipt_id = $1",
    [linked.receiptId]
  );
  const next = await claimed(intent());
  await store().completeStartBindingPreparation({ ...next, launch: launch() });
  await getDatabase().query(
    "UPDATE remote_agent_workflow_runs SET started_at = datetime(started_at, '-1 hour')"
  );
  expect(await refused()).toEqual([]);
});

test('a linked refusal with no stored intent is placed in its causing run project, and leaves when its item ends', async () => {
  const runOn = async (workflow: string, itemKey: string) => {
    const run = await store().createWorkflowRun({
      workflow_name: workflow,
      user_message: '',
      codebase_id: CODEBASE_ID,
      item_key: itemKey,
    });
    await store().claimPendingWorkflowRun(run.id);
    await store().completeWorkflowRun(run.id, { duration_ms: 1 });
    return run;
  };
  const plan = await runOn('plan', 'issue-1');
  const causing = await runOn('deliver', 'issue-0');
  const linked = await claimed(intent(), { source: RUN_ENDED_SOURCE_ACTOR, id: causing.id });
  await store().failStartBindingPreparation({
    ...linked,
    error: 'launch_preparation_failed',
    retryable: false,
    refusal: 'checkout_refused',
  });
  // An older binary recorded a hand-off refusal with no intent, so no checkout to place it by.
  await getDatabase().query(
    'UPDATE remote_agent_start_receipt_bindings SET intent = NULL WHERE receipt_id = $1',
    [linked.receiptId]
  );

  // While its item is live it stays, in the causing run's project and on its item.
  expect(await refused()).toEqual([
    expect.objectContaining({
      ref: `refused:${linked.receiptId}:build`,
      project: expect.objectContaining({ codebaseId: CODEBASE_ID }),
      item: expect.objectContaining({ key: 'issue-1' }),
    }),
  ]);

  await store().recordItemEnd({
    itemId: plan.item_id ?? '',
    key: 'issue-1',
    reason: 'Landed.',
    via: 'cli',
    by: { declared: 'maintainer' },
    byProof: 'declared',
    fromRun: null,
  });
  expect(await refused()).toEqual([]);
});

test('a corrupt stored intent rolls back, while a schema fault still records the rejection', async () => {
  const failed = await claimed(intent());
  const writeIntent = (stored: string) =>
    getDatabase().query(
      'UPDATE remote_agent_start_receipt_bindings SET intent = $1 WHERE receipt_id = $2',
      [stored, failed.receiptId]
    );
  const refuse = () =>
    store().failStartBindingPreparation({
      ...failed,
      error: 'launch_preparation_failed',
      retryable: false,
      refusal: 'launch_preparation_failed',
    });
  const status = async () => {
    const row = await getDatabase().query<{ preparation_status: string }>(
      'SELECT preparation_status FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
      [failed.receiptId]
    );
    return row.rows[0]?.preparation_status;
  };

  // Malformed JSON is outside the fallback: the rejection and its item stop both roll back.
  await writeIntent('{');
  await expect(refuse()).rejects.toThrow();
  expect(await status()).toBe('preparing');

  // A schema fault is the fallback's subject: the rejection stands without its item stop.
  await writeIntent('{"bindingId":"build"}');
  expect(await refuse()).toBe(true);
  expect(await status()).toBe('rejected');
});

test('a start a run caused is shown on that run, and a source rejection with no item nowhere', async () => {
  const run = await store().createWorkflowRun({
    workflow_name: 'plan',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-1',
  });
  const caused = await claimed(intent(), { source: RUN_ENDED_SOURCE_ACTOR, id: run.id });
  await store().failStartBindingPreparation({
    ...caused,
    error: 'launch_preparation_failed',
    retryable: false,
    refusal: 'launch_preparation_failed',
  });
  const receiptId = crypto.randomUUID();
  await store().acceptStartReceipt({
    receipt: {
      id: receiptId,
      sourceInstanceId: 'labels',
      deliveryId: null,
      contentDigest: receiptId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'unmatched',
    bindings: [],
    evaluatedBindings: [
      {
        bindingId: 'triage',
        bindingRevision: null,
        status: 'rejected',
        reason: "Input 'issue': missing",
      },
    ],
  });
  expect(await refused()).toEqual([]);
  // The rejection still records why, for the read that will name it once it has an item.
  const stored = await getDatabase().query<{ refusal: string | null }>(
    'SELECT refusal FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
    [receiptId]
  );
  expect(JSON.parse(String(stored.rows[0]?.refusal))).toEqual({ reason: 'rejected_by_source' });
});

test('a source rejection that names its item is listed on it, with no project to read it in', async () => {
  const receiptId = crypto.randomUUID();
  await store().acceptStartReceipt({
    receipt: {
      id: receiptId,
      sourceInstanceId: 'labels',
      deliveryId: 'observe:label:github.com/owner/repo#8:555:triage',
      contentDigest: receiptId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'unmatched',
    bindings: [],
    evaluatedBindings: [
      {
        bindingId: 'triage',
        bindingRevision: null,
        status: 'rejected',
        reason: "Input 'labelId': missing",
        itemKey: 'issue-8',
      },
    ],
  });
  expect(await refused()).toEqual([
    expect.objectContaining({
      ref: `refused:${receiptId}:triage`,
      project: null,
      start: expect.objectContaining({
        itemKey: 'issue-8',
        workflow: null,
        reason: 'rejected_by_source',
        // Refused while mapping: no start was recorded for a retry to start again.
        retryable: false,
      }),
    }),
  ]);
});
