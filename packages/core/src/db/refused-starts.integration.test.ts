// @archon-test-isolated
/**
 * A start no run caused (a fire, a schedule, a webhook, a label) that is refused records why
 * on its binding row, and attention lists it while it is its item's newest step.
 */
import { observesItemMetadata } from '@archon/workflows/schemas/item-role';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { reportItemMetrics } from '@archon/workflows/item-metrics';
import { DEFAULT_WORKFLOW_SOURCE_CONFIG } from '@archon/workflows/workflow-source';
import { readItem } from '@archon/workflows/item-read';
import { resourceStartFixtures } from '@archon/workflows/store-conformance';
import type { MappingFault } from '@archon/workflows/schemas/mapping-fault';
import { readItemStopped } from '@archon/workflows/schemas/run-metadata';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import {
  OPERATOR_START_SOURCE_ACTOR,
  RUN_ENDED_SOURCE_ACTOR,
  TIMER_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import * as projectDb from './codebase-project-key';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { createWorkflowStore } from '../workflows/store-adapter';
import { withdrawStart } from '../workflows/withdraw-start';
import { attentionQueueSource } from '../operations/attention-queue';
import { refusalStanding } from './refused-starts';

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
async function claimed(
  binding: ResourceStartBindingIntent,
  actor: unknown = null,
  receipt: { itemKey?: string; sourceInstanceId?: string; retries?: string } = {
    itemKey: 'issue-1',
  }
) {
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
      ...(actor === null ? { firedSource: { file: '/build.json', fix: 'fix' } } : {}),
      ...receipt,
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

test('a start refused at its limit lists its item with the limit until a step starts on it, in the same second too', async () => {
  const limit = { limit: { name: 'rounds', starts: 1 } };
  const first = await claimed(intent(limit));
  const admitted = await store().completeStartBindingPreparation({ ...first, launch: launch() });
  if (admitted?.status !== 'admitted') throw new Error('the first round was not admitted');
  await store().claimPendingWorkflowRun(admitted.runId);
  await store().completeWorkflowRun(admitted.runId, { duration_ms: 1 });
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
  await store().createWorkflowRun({
    workflow_name: 'shadow',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-1',
    metadata: observesItemMetadata({ observes: true }),
  });
  expect(await refused()).toHaveLength(1);
  // One of its own workflow holds it back while live, as work on the item does, and moves
  // nothing on once it ends.
  const same = await store().createWorkflowRun({
    workflow_name: 'build',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-1',
    metadata: observesItemMetadata({ observes: true }),
  });
  expect(await refused()).toEqual([]);
  await store().cancelWorkflowRun(same.id);
  expect(await refused()).toHaveLength(1);
  // No clock decides: a step created in the refusal's own second is work it did not see.
  await store().createWorkflowRun({
    workflow_name: 'build',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-1',
  });
  expect(await refused()).toEqual([]);
});

test('a run-caused stop names each refusal by its own standing: one held refusal leaves the other on the stop', async () => {
  const limit = { limit: { name: 'rounds', starts: 1 } };
  const round = await claimed(intent(limit));
  const admitted = await store().completeStartBindingPreparation({ ...round, launch: launch() });
  if (admitted?.status !== 'admitted') throw new Error('the round was not admitted');
  await store().claimPendingWorkflowRun(admitted.runId);
  await store().completeWorkflowRun(admitted.runId, { duration_ms: 1 });
  const causing = await store().createWorkflowRun({
    workflow_name: 'plan',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-1',
  });
  await store().claimPendingWorkflowRun(causing.id);
  await store().completeWorkflowRun(causing.id, { duration_ms: 1 });
  // The run's end caused two starts: build, refused at its limit, and report, refused in
  // preparation. Both are recorded on its stop.
  const byEnd = { source: RUN_ENDED_SOURCE_ACTOR, id: causing.id };
  const build = await claimed(intent(limit), byEnd);
  expect(
    await store().completeStartBindingPreparation({ ...build, launch: launch() })
  ).toMatchObject({ status: 'refused' });
  const report = await claimed(
    intent({
      bindingId: 'report',
      launch: { cwd: root, workflowName: 'report', inputs: {}, isolation: { kind: 'in-place' } },
    }),
    byEnd
  );
  await store().failStartBindingPreparation({
    ...report,
    error: 'launch_preparation_failed',
    refusal: 'no_default_provider',
  });
  const source = attentionQueueSource(store(), {
    findLatestByCodebaseAndWorkingPath: async () => null,
    listActive: async () => [],
  });
  const stop = async () => {
    const stops = (await listAttentionQueue(source)).filter(
      item => 'kind' in item && item.kind === 'stopped'
    );
    if (stops.length > 1) throw new Error('more than one stop');
    const [only] = stops as {
      stoppedIn: { runId: string };
      limit?: unknown;
      refused?: unknown[];
    }[];
    return only === undefined
      ? null
      : {
          runId: only.stoppedIn.runId,
          limit: only.limit !== undefined,
          refused: only.refused?.length ?? 0,
        };
  };
  expect(await stop()).toEqual({ runId: causing.id, limit: true, refused: 1 });
  const observe = (workflow: string) =>
    store().createWorkflowRun({
      workflow_name: workflow,
      user_message: '',
      codebase_id: CODEBASE_ID,
      item_key: 'issue-1',
      metadata: observesItemMetadata({ observes: true }),
    });
  // A run of report that observes the item holds only report's refusal: build's limit stays.
  const reporting = await observe('report');
  expect(await stop()).toEqual({ runId: causing.id, limit: true, refused: 0 });
  // With build held too, nothing on the stop still asks for a decision.
  const building = await observe('build');
  expect(await stop()).toBeNull();
  await store().cancelWorkflowRun(reporting.id);
  await store().cancelWorkflowRun(building.id);
  expect(await stop()).toEqual({ runId: causing.id, limit: true, refused: 1 });
});

test('refusalStanding, the stop list and the item read agree on a refusal before, during and after each blocker', async () => {
  const causing = await store().createWorkflowRun({
    workflow_name: 'plan',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-1',
  });
  await store().claimPendingWorkflowRun(causing.id);
  await store().completeWorkflowRun(causing.id, { duration_ms: 1 });
  const itemId = String(causing.item_id);
  const projectKey = String((await store().getItem(itemId))?.projectKey);
  const report = await claimed(
    intent({
      bindingId: 'report',
      launch: { cwd: root, workflowName: 'report', inputs: {}, isolation: { kind: 'in-place' } },
    }),
    { source: RUN_ENDED_SOURCE_ACTOR, id: causing.id }
  );
  await store().failStartBindingPreparation({
    ...report,
    error: 'launch_preparation_failed',
    refusal: 'no_default_provider',
  });
  const source = attentionQueueSource(store(), {
    findLatestByCodebaseAndWorkingPath: async () => null,
    listActive: async () => [],
  });
  const db = getDatabase();
  /** What each reader says: the refusal's state, the stop listed, the item read's stop. */
  const readers = async () => {
    const isStop = (item: object) => 'kind' in item && item.kind === 'stopped';
    const [listed] = (await listAttentionQueue(source)).filter(isStop) as { refused?: unknown[] }[];
    const read = await readItem(source, projectKey, 'issue-1');
    const [onItem] = (read?.questions ?? []).filter(isStop) as { refused?: unknown[] }[];
    const standing = await refusalStanding(db.query.bind(db), {
      ...report,
      itemId,
      workflow: 'report',
    });
    return {
      state: standing.state,
      listed: listed?.refused?.length ?? 0,
      onItem: onItem?.refused?.length ?? 0,
    };
  };
  const stands = { state: 'outstanding', listed: 1, onItem: 1 } as const;
  expect(await readers()).toEqual(stands);

  // An open item it depends on holds it in every reader; ending that item releases it.
  const blocker = await store().createWorkflowRun({
    workflow_name: 'plan',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-2',
  });
  const act = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
  await store().recordItemLink({
    projectKey,
    fromKey: 'issue-1',
    toKey: 'issue-2',
    kind: 'depends_on',
    ...act,
  });
  expect(await readers()).toEqual({ state: 'held', listed: 0, onItem: 0 });
  await store().cancelWorkflowRun(blocker.id);
  await store().recordItemEnd({
    itemId: String(blocker.item_id),
    key: 'issue-2',
    reason: 'Done.',
    ...act,
  });
  expect(await readers()).toEqual(stands);

  // A start in preparation holds nothing: its project is not known inside a transaction, so
  // the refusal stands until the start's step runs.
  const next = await claimed(intent());
  expect(await readers()).toEqual(stands);
  expect(
    await store().completeStartBindingPreparation({ ...next, launch: launch() })
  ).toMatchObject({ status: 'admitted' });
  expect(await readers()).toEqual({ state: 'replaced', listed: 0, onItem: 0 });
});

test('an item with an open part reads resting only when attention lists no stop for it', async () => {
  const step = async (workflow: string, key = 'issue-1') => {
    const run = await store().createWorkflowRun({
      workflow_name: workflow,
      user_message: '',
      codebase_id: CODEBASE_ID,
      item_key: key,
    });
    await store().claimPendingWorkflowRun(run.id);
    return run;
  };
  // issue-2 is a part of issue-1 and stays open.
  await step('build', 'issue-2');
  const first = await step('plan');
  await store().completeWorkflowRun(first.id, { duration_ms: 1 });
  const projectKey = String((await store().getItem(String(first.item_id)))?.projectKey);
  await store().recordItemLink({
    projectKey,
    fromKey: 'issue-2',
    toKey: 'issue-1',
    kind: 'part_of',
    via: 'cli',
    by: null,
    byProof: null,
    fromRun: null,
  });
  const source = attentionQueueSource(store(), {
    findLatestByCodebaseAndWorkingPath: async () => null,
    listActive: async () => [],
  });
  /** The stops attention lists on issue-1, and where the item read stands it. */
  const readers = async () => {
    const listed = (await listAttentionQueue(source))
      .filter(
        item =>
          'kind' in item &&
          (item.kind === 'stopped' || item.kind === 'refused_start') &&
          item.item?.key === 'issue-1'
      )
      .map(item => {
        if (!('kind' in item)) return '';
        if (item.kind !== 'stopped') return item.kind;
        if (item.failed !== undefined) return 'failed';
        return item.refused === undefined ? 'stopped' : 'refused';
      });
    const read = await readItem(source, projectKey, 'issue-1');
    return { listed, standing: read?.standing.state };
  };

  // A quiet stop: its work goes on in its part, so attention lists none and it rests.
  expect(await readers()).toEqual({ listed: [], standing: 'resting' });

  // A step whose run-caused next start was refused before launch: listed, so stopped.
  const causing = await step('plan');
  await store().completeWorkflowRun(causing.id, { duration_ms: 1 });
  const report = await claimed(
    intent({
      bindingId: 'report',
      launch: { cwd: root, workflowName: 'report', inputs: {}, isolation: { kind: 'in-place' } },
    }),
    { source: RUN_ENDED_SOURCE_ACTOR, id: causing.id }
  );
  await store().failStartBindingPreparation({
    ...report,
    error: 'launch_preparation_failed',
    refusal: 'no_default_provider',
  });
  expect(await readers()).toEqual({ listed: ['refused'], standing: 'stopped' });

  // A start refused at its start limit: listed, so stopped.
  const limit = { limit: { name: 'rounds', starts: 1 } };
  const round = await claimed(intent(limit));
  const admitted = await store().completeStartBindingPreparation({ ...round, launch: launch() });
  if (admitted?.status !== 'admitted') throw new Error('the first round was not admitted');
  await store().claimPendingWorkflowRun(admitted.runId);
  await store().completeWorkflowRun(admitted.runId, { duration_ms: 1 });
  const over = await claimed(intent(limit));
  expect(
    await store().completeStartBindingPreparation({ ...over, launch: launch() })
  ).toMatchObject({ status: 'refused' });
  expect(await readers()).toEqual({ listed: ['refused_start'], standing: 'stopped' });

  // A failed step: listed, so failed.
  const failing = await step('build');
  await store().failWorkflowRun(failing.id, 'boom');
  expect(await readers()).toEqual({ listed: ['failed'], standing: 'failed' });
});

test('the refused-start list and the retry read one standing while a dependency that recorded its merge still runs', async () => {
  const limit = { limit: { name: 'rounds', starts: 1 } };
  const first = await claimed(intent(limit));
  const admitted = await store().completeStartBindingPreparation({ ...first, launch: launch() });
  if (admitted?.status !== 'admitted') throw new Error('the first round was not admitted');
  await store().claimPendingWorkflowRun(admitted.runId);
  await store().completeWorkflowRun(admitted.runId, { duration_ms: 1 });
  const second = await claimed(intent(limit));
  expect(
    await store().completeStartBindingPreparation({ ...second, launch: launch() })
  ).toMatchObject({ status: 'refused' });
  const itemId = String((await store().getWorkflowRun(admitted.runId))?.item_id);
  const projectKey = String((await store().getItem(itemId))?.projectKey);
  // The landing run of the item issue-1 depends on records its merge while it runs.
  const landing = await store().createWorkflowRun({
    workflow_name: 'land',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'landing',
  });
  await store().claimPendingWorkflowRun(landing.id);
  const act = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
  await store().recordItemLink({
    projectKey,
    fromKey: 'issue-1',
    toKey: 'landing',
    kind: 'depends_on',
    ...act,
  });
  await store().recordItemMerge({
    projectKey,
    key: 'landing',
    change: 'https://example.test/pull/1',
    commit: null,
    at: new Date().toISOString(),
    ...act,
  });
  const readers = async () => ({
    listed: (await store().listRefusedStarts()).map(start => start.receiptId),
    retry: (await store().refusedStartStanding(second.receiptId, 'build'))?.standing.state,
  });
  expect(await readers()).toEqual({ listed: [], retry: 'held' });
  await store().completeWorkflowRun(landing.id, { duration_ms: 1 });
  expect(await readers()).toEqual({ listed: [second.receiptId], retry: 'outstanding' });
});

test('a start refused in preparation names its reason and detail, and leaves attention while a start of a step waits behind an observer', async () => {
  const failed = await claimed(intent());
  const fileSetting = { setting: 'policy', path: '/p/docs/policy.md', origin: 'project' } as const;
  await store().failStartBindingPreparation({
    ...failed,
    error: 'launch_preparation_failed',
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

  // The same binding starting a workflow that observes the item leaves it listed. A start of a
  // step queued behind that observer holds it back: the item waits for that start.
  const observer = await claimed(intent());
  const base = launch();
  await store().completeStartBindingPreparation({
    ...observer,
    launch: { ...base, run: { ...base.run, metadata: observesItemMetadata({ observes: true }) } },
  });
  expect(await refused()).toHaveLength(1);
  const next = await claimed(intent());
  expect(
    await store().completeStartBindingPreparation({ ...next, launch: launch() })
  ).toMatchObject({ status: 'queued' });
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
  await store().createWorkflowRun({
    workflow_name: 'build',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-1',
  });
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
    "UPDATE remote_agent_workflow_runs SET started_at = datetime(started_at, '-30 days'), active_phase_started_at = NULL, completed_at = datetime(started_at, '-30 days') WHERE id = $1",
    [causing.id]
  );
  expect((await store().deleteOldWorkflowRuns(7, { limit: 100 })).runs.map(run => run.id)).toEqual([
    causing.id,
  ]);
  expect(await refused()).toEqual([listed()]);

  // The same binding preparing a step on the item later clears it: its run is work the
  // refusal did not see.
  const next = await claimed(intent());
  await store().completeStartBindingPreparation({ ...next, launch: launch() });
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

test('a start a run caused is shown on that run, and a source rejection on no item only when it names its fault', async () => {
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
    refusal: 'launch_preparation_failed',
  });
  const reject = async (fault?: MappingFault) => {
    const id = crypto.randomUUID();
    await store().acceptStartReceipt({
      receipt: {
        id,
        sourceInstanceId: 'labels',
        deliveryId: null,
        contentDigest: id,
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
          ...(fault === undefined ? {} : { fault }),
        },
      ],
    });
    return id;
  };
  const receiptId = await reject();
  // The run-caused one shows on its run's stop. The rejection names no fault, as one an older
  // binary stored or the engine made for a wake does: only trigger list shows it.
  expect(await refused()).toEqual([]);
  // The rejection still records why, for the read that will name it once it has an item.
  const stored = await getDatabase().query<{ refusal: string | null }>(
    'SELECT refusal FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1',
    [receiptId]
  );
  expect(JSON.parse(String(stored.rows[0]?.refusal))).toEqual({
    reason: 'rejected_by_source',
    problem: "Input 'issue': missing",
  });

  const fault = { kind: 'input', input: 'issue', field: '/issue', problem: 'missing' } as const;
  const named = await reject(fault);
  const [listed] = await refused();
  expect(listed).toMatchObject({
    messages: { source: 'labels', count: 1 },
    start: { receiptId: named, fault },
  });
});

test('a source rejection that names its item is listed on it in its launch project, naming its workflow, with no retry', async () => {
  const receiptId = crypto.randomUUID();
  const deliveryId = 'observe:label:github.com/owner/repo#8:555:triage';
  await store().acceptStartReceipt({
    receipt: {
      id: receiptId,
      sourceInstanceId: 'labels',
      deliveryId,
      contentDigest: receiptId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'unmatched',
    bindings: [],
    route: { kind: 'readd_label', label: 'triage' },
    evaluatedBindings: [
      {
        bindingId: 'triage',
        bindingRevision: null,
        status: 'rejected',
        reason: "Input 'labelId': missing",
        itemKey: 'issue-8',
        // The binding's template, as the GitHub source keeps it: its checkout places it.
        intent: intent({
          bindingId: 'triage',
          launch: { ...intent().launch, workflowName: 'triage' },
        }),
      },
    ],
  });
  expect(await refused()).toEqual([
    expect.objectContaining({
      ref: `refused:${receiptId}:triage`,
      project: expect.objectContaining({ codebaseId: CODEBASE_ID }),
      start: expect.objectContaining({
        itemKey: 'issue-8',
        workflow: 'triage',
        reason: 'rejected_by_source',
        route: { kind: 'readd_label', label: 'triage' },
        problem: "Input 'labelId': missing",
        // Refused while mapping: its template is no recorded start for a retry to start again.
        retryable: false,
      }),
    }),
  ]);
});

test("a timer's start on no item is listed once per binding as its newest refusal, until a later start of the binding", async () => {
  const TICK = { source: TIMER_SOURCE_ACTOR, id: 'build' };
  const refuse = async (receipt: { sourceInstanceId?: string; retries?: string } = {}) => {
    const start = await claimed(intent(), TICK, receipt);
    await store().failStartBindingPreparation({
      ...start,
      error: 'launch_preparation_failed',
      refusal: 'item_missing',
    });
    // Receipts of one binding are ordered by when they were received.
    await Bun.sleep(5);
    return start;
  };
  // A timer refused on two ticks shows once, as the second, in its binding's project.
  await refuse();
  const second = await refuse();
  const listed = await refused();
  expect(listed).toEqual([
    expect.objectContaining({
      ref: `refused:${second.receiptId}:build`,
      project: expect.objectContaining({ codebaseId: CODEBASE_ID }),
      start: expect.objectContaining({
        bindingId: 'build',
        workflow: 'build',
        itemKey: null,
        reason: 'item_missing',
        retryable: true,
        timer: true,
      }),
    }),
  ]);
  expect(listed[0]).not.toHaveProperty('item');
  // A later start of the binding that is not refused clears it.
  const third = await claimed(intent(), TICK, {});
  await store().completeStartBindingPreparation({ ...third, launch: launch() });
  expect(await refused()).toEqual([]);

  // A retry of a refusal is a later start of its binding: refused again, it takes its place.
  const fourth = await refuse();
  expect((await refused()).map(item => item.ref)).toEqual([`refused:${fourth.receiptId}:build`]);
  const retry = await refuse({ retries: fourth.receiptId });
  expect((await refused()).map(item => item.ref)).toEqual([`refused:${retry.receiptId}:build`]);

  // An operator's start on no item with no answer owed to its caller is not listed, and takes no
  // binding's place.
  await refuse({ sourceInstanceId: OPERATOR_START_SOURCE_ACTOR });
  expect((await refused()).map(item => item.ref)).toEqual([`refused:${retry.receiptId}:build`]);

  // A later event the source rejected is no start of the binding: neither listed nor replacing.
  const rejected = crypto.randomUUID();
  await store().acceptStartReceipt({
    receipt: {
      id: rejected,
      sourceInstanceId: 'source',
      deliveryId: null,
      contentDigest: rejected,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'unmatched',
    bindings: [],
    evaluatedBindings: [
      {
        bindingId: 'build',
        bindingRevision: null,
        status: 'rejected',
        reason: "Input 'x': missing",
      },
    ],
  });
  expect((await refused()).map(item => item.ref)).toEqual([`refused:${retry.receiptId}:build`]);
});

// A stored path older versions could write: `code/broken` keeps the key `_local/broken`; `.`
// names no directory, so its project has no key.
test.each([
  ['code/broken', '_local/broken'],
  ['.', null],
])(
  "what a project stored at '%s' left is listed, and other projects' attention and item metrics still read",
  async (stored, key) => {
    const brokenId = '55555555-5555-4555-8555-555555555555';
    await getDatabase().query(
      `INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'broken', $2)`,
      [brokenId, join(root, 'broken')]
    );
    const failed = async (codebaseId: string, itemKey?: string) => {
      const run = await store().createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: codebaseId,
        ...(itemKey === undefined ? {} : { item_key: itemKey }),
      });
      await store().claimPendingWorkflowRun(run.id);
      await store().failWorkflowRun(run.id, 'boom');
      return run.id;
    };
    await failed(brokenId);
    const stopping = await failed(brokenId, 'issue-0');
    // Its own checkout names no project, so the refused start is placed in the causing run's.
    const gone = intent({ launch: { ...intent().launch, cwd: join(root, 'gone') } });
    const start = await claimed(gone, { source: RUN_ENDED_SOURCE_ACTOR, id: stopping });
    await store().failStartBindingPreparation({
      ...start,
      error: 'launch_preparation_failed',
      refusal: 'no_default_provider',
    });
    await failed(CODEBASE_ID, 'issue-9');
    await getDatabase().query(
      'UPDATE remote_agent_codebases SET default_cwd = $1, storage_key = NULL WHERE id = $2',
      [stored, brokenId]
    );

    const source = attentionQueueSource(store(), {
      findLatestByCodebaseAndWorkingPath: async () => null,
      listActive: async () => [],
    });
    const listed = (await listAttentionQueue(source)).flatMap(item =>
      'kind' in item ? [`${item.kind} ${String(item.project?.key ?? null)}`] : []
    );
    expect(listed.sort()).toEqual(
      [
        `refused_start ${String(key)}`,
        `run_failed ${String(key)}`,
        `stopped ${String(key)}`,
        `stopped _local/${basename(root)}`,
      ].sort()
    );
    const nowhere = join(root, 'no-packs');
    const metrics = await reportItemMetrics(
      source,
      {
        kind: 'live',
        config: { ...DEFAULT_WORKFLOW_SOURCE_CONFIG, load_default_workflows: false },
        project: null,
        globalWorkflows: nowhere,
        globalCommands: nowhere,
        globalScripts: nowhere,
        bundledWorkflows: nowhere,
        installed: { kind: 'receipts', pluginsDir: nowhere },
      },
      `_local/${basename(root)}`,
      {
        since: new Date(Date.now() - 86_400_000).toISOString(),
        until: new Date(Date.now() + 60_000).toISOString(),
      }
    );
    expect(metrics.items).toBe(1);
  }
);

test('withdrawing a refused start on no item takes it off the stop of the run that caused it, which stays', async () => {
  const causing = await store().createWorkflowRun({
    workflow_name: 'deliver',
    user_message: '',
    codebase_id: CODEBASE_ID,
    item_key: 'issue-0',
  });
  await store().claimPendingWorkflowRun(causing.id);
  await store().completeWorkflowRun(causing.id, { duration_ms: 1 });
  const actor = { source: RUN_ENDED_SOURCE_ACTOR, id: causing.id };
  const { receiptId, bindingId, ...owned } = await claimed(intent(), actor, {});
  await store().failStartBindingPreparation({
    ...{ receiptId, bindingId, ...owned },
    error: 'launch_preparation_failed',
    refusal: 'no_default_provider',
  });
  const stop = async () => {
    const [run] = await store().listStoppedItemRuns();
    if (run === undefined || 'type' in run) throw new Error('the causing run stopped no item');
    return [run.id, readItemStopped(run.metadata)?.refused?.map(entry => entry.receiptId)];
  };
  expect(await stop()).toEqual([causing.id, [receiptId]]);
  const act = { via: 'cli', by: null, byProof: null, fromRun: null };
  expect(await withdrawStart(store(), act, receiptId)).toMatchObject({ from: 'refused' });
  expect(await stop()).toEqual([causing.id, undefined]);
  expect(await refused()).toEqual([]);
});

test('a refused start on an item is not withdrawn when its project cannot be looked up', async () => {
  const { receiptId, ...owned } = await claimed(intent());
  await store().failStartBindingPreparation({
    ...{ receiptId, ...owned },
    error: 'launch_preparation_failed',
    refusal: 'no_default_provider',
  });
  const before = await store().getStartReceipt(receiptId);
  const lookup = spyOn(projectDb, 'getProjectIdentity').mockRejectedValue(
    new Error('the database went away')
  );
  try {
    const act = { via: 'cli', by: null, byProof: null, fromRun: null };
    await expect(withdrawStart(store(), act, receiptId)).rejects.toThrow('went away');
  } finally {
    lookup.mockRestore();
  }
  expect(await store().getStartReceipt(receiptId)).toEqual(before);
});

test('one listing reads a project once, however many starts in it are preparing or refused', async () => {
  for (const itemKey of ['issue-1', 'issue-2']) await claimed(intent(), null, { itemKey });
  for (const itemKey of ['issue-3', 'issue-4'])
    await store().failStartBindingPreparation({
      ...(await claimed(intent(), null, { itemKey })),
      error: 'launch_preparation_failed',
      refusal: 'file_setting_missing',
      fileSetting: { setting: 'policy', path: '/p/docs/policy.md', origin: 'project' },
    });
  const resolved = spyOn(projectDb, 'getProjectIdentity');
  try {
    expect(await store().listPreparingStarts()).toHaveLength(2);
    expect(resolved).toHaveBeenCalledTimes(1);
    expect(await store().listRefusedStarts()).toHaveLength(2);
    expect(resolved).toHaveBeenCalledTimes(2);
  } finally {
    resolved.mockRestore();
  }
});
