// @archon-test-isolated
/**
 * The attention feed across two handles on one SQLite file, as two processes hold it: the feed
 * runs over the SQL store as every surface builds it (`createWorkflowStore`,
 * `attentionQueueSource`), and a write through the other handle wakes it at once, after one
 * read when it starts and one when it is woken. A wait going overdue, with no write at all,
 * wakes it the same way at its deadline. What only a probe finds (an unread trigger file, an
 * owner gone) wakes a blocked feed on the pass of the host's observer that records it, which
 * the waiting process runs. The observer's cadence is its own test's to prove
 * (`services/attention-observer.integration.test.ts`). A wait on one run reads the same signal.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { readAttentionQueueItem } from '@archon/workflows/attention-queue';
import { SqliteAdapter } from './adapters/sqlite';

// The process's database is a scratch home's, opened by the store the surfaces use.
const home = await mkdtemp(join(tmpdir(), 'attention-sequence-'));
process.env.ARCHON_HOME = home;
delete process.env.DATABASE_URL;
delete process.env.ARCHON_TRIGGER_HOST;
const { closeDatabase, getDatabase, getSqliteDbPath } = await import('./connection');
const { createWorkflowStore } = await import('../workflows/store-adapter');
const { createWorkflowHostStore } = await import('../workflows/sql-host');
const { attentionQueueSource, operatorAttentionQueue } = await import(
  '../operations/attention-queue'
);
const { attentionOperationEntries } = await import('../operations/attention-operations');
const { invokeOperation } = await import('../operations/operation');
const { nextAttentionDeadline } = await import('./attention-deadlines');
const { observeHostAttention } = await import('../services/attention-observer');
const { installTriggerHost } = await import('../workflows/trigger-host');
const { startRunLiveOwner } = await import('../services/run-live-owner');
const { waitForRunAttention } = await import('../services/run-attention-watch');

/** Less than the one-second poll of a store without a wake, with room for a slow machine. */
const AT_ONCE_MS = 900;

/** What this host's observer last recorded, or null before its first record. */
async function recordedObservation(hostId: string): Promise<string | null> {
  const { rows } = await getDatabase().query<{ observed: string | null }>(
    'SELECT observed FROM remote_agent_attention_observers WHERE host_id = $1',
    [hostId]
  );
  return rows[0]?.observed ?? null;
}

/**
 * Hold the signal until this host's observer has recorded what it sees now, so its first
 * record does not wake a wait a test counts the reads of. Returns that record.
 */
async function observed(
  store: ReturnType<typeof createWorkflowStore>
): Promise<{ hostId: string; digest: string }> {
  const { hostId } = await installTriggerHost(store);
  const expected = await observeHostAttention(store);
  const unsubscribe = await store.subscribeAttention?.(() => undefined);
  try {
    for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(20)) {
      if ((await recordedObservation(hostId)) === expected) return { hostId, digest: expected };
    }
    throw new Error('the observer did not record');
  } finally {
    await unsubscribe?.();
  }
}

/**
 * `store`, and a promise for the end of the next list read made over it. The claims are the
 * last thing `listAttentionQueue` reads, so a change after them is not in that read.
 */
function signalsReads(store: ReturnType<typeof createWorkflowStore>) {
  let ended = (): void => undefined;
  return {
    store: {
      ...store,
      listAttentionClaims: async () => {
        const claims = await store.listAttentionClaims();
        ended();
        return claims;
      },
    },
    nextRead: () =>
      new Promise<void>(resolve => {
        ended = resolve;
      }),
  };
}

/**
 * Resolves once `read`, the first list read of `waiting`, has ended. The wait subscribes before
 * that read (`waitForAttentionChange`), so only a wake can bring it a later change.
 */
async function blocked(waiting: Promise<unknown>, read: Promise<void>): Promise<void> {
  const answered = waiting.then(() => {
    throw new Error('the feed answered before it read the list');
  });
  await Promise.race([read, answered]);
}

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
  const signalled = signalsReads(store);
  const counted = {
    ...signalled.store,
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

  await observed(store);
  reads = 0;
  const read = signalled.nextRead();
  const waiting = feed({ after: first.result.cursor, timeout: 60 });
  await blocked(waiting, read);
  // Longer than two of the watcher's sequence reads: with no wake, the list is not read again.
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
    expect(Date.now() - writtenAt).toBeLessThan(AT_ONCE_MS);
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

/** A run on `itemKey`, claimed, in a new project. */
async function seedRun(store: ReturnType<typeof createWorkflowStore>, itemKey: string) {
  const codebaseId = crypto.randomUUID();
  await getDatabase().query(
    "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'demo', $2)",
    [codebaseId, `/demo-${codebaseId}`]
  );
  const run = await store.createWorkflowRun({
    workflow_name: 'merge',
    user_message: '',
    codebase_id: codebaseId,
    item_key: itemKey,
  });
  await store.claimPendingWorkflowRun(run.id);
  return run;
}

test('a host giving up on a run ends an open wait on it at once', async () => {
  const store = createWorkflowStore();
  const run = await seedRun(store, 'issue-given-up');
  const cursor = { nodeId: 'hold', pauseId: 'hold-1', resumeAt: '2099-01-01T00:00:00.000Z' };
  await store.pauseWorkflowRunForWait(
    run.id,
    { owner: 'node', kind: 'time', waitingSince: new Date().toISOString(), ...cursor },
    { kind: 'started', stepName: 'hold' }
  );
  // Only the give-up below may wake this wait, not the observer's first record.
  await observed(store);
  let attached = (): void => undefined;
  const open = new Promise<void>(resolve => {
    attached = resolve;
  });
  const waiting = waitForRunAttention(store, run.id, {
    deadlineMs: 4000,
    onAttached: () => attached(),
  });
  await open;

  const writtenAt = Date.now();
  await store.updateWorkflowRun(run.id, {
    metadata: {
      continuation_given_up: {
        at: new Date().toISOString(),
        attempts: 3,
        path: '/tmp/gone',
        cursor: { kind: 'wait', ...cursor },
      },
    },
  });
  expect(await waiting).toMatchObject({
    kind: 'attention',
    attention: { kind: 'unreadable', reason: 'continuation_given_up', runId: run.id },
  });
  expect(Date.now() - writtenAt).toBeLessThan(AT_ONCE_MS);
});

/** An open wait the run left on its item, due at `deadlineAt`. */
async function openWait(runId: string, deadlineAt: Date): Promise<void> {
  await getDatabase().query(
    `INSERT INTO remote_agent_item_waits
     (item_id, run_id, workflow_name, position, event, about, created_at, deadline_at)
     SELECT item_id, id, workflow_name, 0, 'checks', 'abc123', $2, $3
     FROM remote_agent_workflow_runs WHERE id = $1`,
    [runId, new Date().toISOString(), deadlineAt.toISOString()]
  );
}

test('a wait going overdue wakes the attention feed at its deadline, with no write', async () => {
  const store = createWorkflowStore();
  const run = await seedRun(store, 'issue-2');
  await observed(store);
  // Past the first poll of a store without a wake, which would show as a third read below.
  const deadline = Date.now() + 1500;
  await openWait(run.id, new Date(deadline));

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
  if (!first.ok || first.result.outcome !== 'changed') throw new Error('the feed refused');
  expect(first.result.items.some(item => item.kind === 'overdue_wait')).toBe(false);

  reads = 0;
  const waited = await feed({ after: first.result.cursor, timeout: 60 });
  expect(Date.now() - deadline).toBeLessThan(AT_ONCE_MS);
  expect(waited).toMatchObject({
    ok: true,
    result: { outcome: 'changed', items: [{ kind: 'overdue_wait', waitingIn: { runId: run.id } }] },
  });
  // One read when the wait starts, one at the deadline: no interval read came between.
  expect(reads).toBe(2);
});

test('the next attention deadline is the earliest of a wait, a claim and a usage limit', async () => {
  const store = createWorkflowStore();
  // The first test's claim lasts until 2099; only this test's sources count here.
  await getDatabase().query('DELETE FROM remote_agent_attention_claims');
  const base = Date.now() + 3_600_000;
  const waiting = await seedRun(store, 'issue-3');
  await openWait(waiting.id, new Date(base + 2000));
  await getDatabase().query(
    "INSERT INTO remote_agent_attention_claims (ref, by_declared, lease_ends_at) VALUES ('run:claimed', 'other', $1)",
    [new Date(base + 1000).toISOString()]
  );
  const limited = await seedRun(store, 'issue-4');
  await store.pauseWorkflowRunForWait(
    limited.id,
    {
      owner: 'node',
      nodeId: 'implement',
      kind: 'quota',
      pauseId: 'implement-limit',
      waitingSince: new Date().toISOString(),
      resumeAt: new Date(base + 3000).toISOString(),
    },
    { kind: 'started', stepName: 'implement' }
  );

  expect(await nextAttentionDeadline(new Date(base))).toBe(base + 1000);
  expect(await nextAttentionDeadline(new Date(base + 1000))).toBe(base + 2000);
  expect(await nextAttentionDeadline(new Date(base + 2000))).toBe(base + 3000);
  expect(await nextAttentionDeadline(new Date(base + 3000))).toBeUndefined();
});

/** The operator feed every surface runs, over the production store and its signal. */
function operatorFeed(store: ReturnType<typeof createWorkflowStore>) {
  const queue = operatorAttentionQueue(
    store,
    {
      findLatestByCodebaseAndWorkingPath: async () => null,
      listActive: async () => [],
    },
    'wakes_none'
  );
  const deps = { queue, runTargets: { codebases: createWorkflowHostStore().codebases } };
  return (input: Record<string, unknown>) =>
    invokeOperation(attentionOperationEntries.attentionFeed, deps, input, operator, 'cli');
}

/** Put a file in place whole, so the observer never records it half written. */
async function writeWhole(file: string, text: string): Promise<void> {
  const draft = join(home, 'draft');
  await writeFile(draft, text);
  await rename(draft, file);
}

/**
 * Block a feed wait on the current list, run `happen`, and return the wait's answer with the
 * observer's record before and after. `happen` makes no write, so within the feed's 30 s only
 * the observer recording a new state can wake it: `recordAttentionObservation` writes the
 * record and advances the attention sequence in one transaction. Nothing changes after
 * `happen`, so a later pass can only rewrite the same record.
 */
async function blockedThen(
  store: ReturnType<typeof createWorkflowStore>,
  happen: () => Promise<void>
) {
  const signalled = signalsReads(store);
  const feed = operatorFeed(signalled.store);
  const before = await observed(store);
  const first = await feed({ all: true });
  if (!first.ok) throw new Error('the feed refused');
  const read = signalled.nextRead();
  const waiting = feed({ after: first.result.cursor, timeout: 30, all: true });
  await blocked(waiting, read);
  await happen();
  const waited = await waiting;
  return { waited, before: before.digest, recorded: await recordedObservation(before.hostId) };
}

test("an unreadable trigger file wakes a blocked feed on the observer's pass, with no write", async () => {
  const store = createWorkflowStore();
  const { waited, before, recorded } = await blockedThen(store, async () => {
    await mkdir(join(home, 'triggers'), { recursive: true });
    await writeWhole(join(home, 'triggers', 'broken.json'), '{ not json');
  });
  expect(waited).toMatchObject({
    ok: true,
    result: { outcome: 'changed', items: [{ kind: 'unread_trigger_files' }] },
  });
  expect(recorded).not.toBe(before);
  expect(recorded).toBe(await observeHostAttention(store));
});

test("a broken event file wakes a blocked feed on the observer's pass, with no write", async () => {
  const store = createWorkflowStore();
  const file = join(home, 'events', 'bindings', 'broken.json');
  const { waited, before, recorded } = await blockedThen(store, async () => {
    await mkdir(join(home, 'events', 'bindings'), { recursive: true });
    await writeWhole(file, '{ not json');
  });
  expect(waited).toMatchObject({
    ok: true,
    result: { outcome: 'changed', items: [{ kind: 'event_sources', files: [{ file }] }] },
  });
  expect(recorded).not.toBe(before);
  expect(recorded).toBe(await observeHostAttention(store));
});

test('attention names the move command while the environment names the old sources file', async () => {
  process.env.ARCHON_WEBHOOK_SOURCES = '/srv/old-sources.json';
  try {
    const feed = await operatorFeed(createWorkflowStore())({ all: true });
    const file = { file: '/srv/old-sources.json', fix: 'archon event move' };
    expect(feed).toMatchObject({
      ok: true,
      result: {
        items: expect.arrayContaining([
          expect.objectContaining({
            kind: 'event_sources',
            files: expect.arrayContaining([expect.objectContaining(file)]),
          }),
        ]),
      },
    });
  } finally {
    process.env.ARCHON_WEBHOOK_SOURCES = '';
  }
});

test("an owner gone wakes a blocked feed on the observer's pass, with no write", async () => {
  const store = createWorkflowStore();
  const run = await seedRun(store, 'issue-5');
  const owner = await startRunLiveOwner(run.id);
  const { waited, before, recorded } = await blockedThen(store, () => owner.close());
  expect(waited).toMatchObject({
    ok: true,
    result: { outcome: 'changed', items: [{ kind: 'owner_lost', ref: run.id }] },
  });
  expect(recorded).not.toBe(before);
  expect(recorded).toBe(await observeHostAttention(store));
});

test('a sub-run on another host changes what the observer sees once, when it goes quiet', async () => {
  const store = createWorkflowStore();
  const parent = await seedRun(store, 'issue-6');
  const child = await store.createWorkflowRun({
    workflow_name: 'item',
    user_message: '',
    parent_run_id: parent.id,
  });
  await store.claimPendingWorkflowRun(child.id);
  await store.updateWorkflowRun(child.id, {
    metadata: { execution_owner: { host: 'other-host', pid: 7 } },
  });
  await store.pauseWorkflowRunForWait(
    parent.id,
    {
      owner: 'node',
      nodeId: 'each',
      kind: 'children',
      pauseId: 'each-children',
      waitingSince: new Date().toISOString(),
      childRunIds: [child.id],
    },
    { kind: 'started', stepName: 'each' }
  );
  await store.recordOwnerSeen(child.id);
  const seen = (minutes: number) =>
    observeHostAttention(store, new Date(Date.now() + minutes * 60_000));
  const healthy = await seen(0);
  expect(await seen(4)).toBe(healthy);
  const quiet = await seen(6);
  expect(quiet).not.toBe(healthy);
  expect(await seen(60)).toBe(quiet);
});
