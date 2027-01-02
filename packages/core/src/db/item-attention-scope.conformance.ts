/**
 * Conformance for one item's read of the attention queue on the SQL stores, run by the SQLite
 * and PostgreSQL integration tests. A scope may only narrow what is read: for every item of a
 * store that holds each kind of entry, `readItem`, which asks the queue for that item, equals
 * the item placed from the whole queue, as the item list and window place it. And what the read
 * costs does not grow with the other items of the install.
 */
import { expect, setSystemTime, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IsolationEnvironmentRow } from '@archon/isolation/types';
import { currentProcessOwner } from '@archon/paths/process-owner';
import { processTableSupported, readOwnProcesses } from '@archon/paths/process-table';
import { trackTempRoots } from '@archon/paths/test-utils';
import { listAttentionQueue, type AttentionQueueItem } from '@archon/workflows/attention-queue';
import {
  placeItem,
  readInstallFacts,
  readItem,
  type ItemRead,
  type ItemReadSource,
  type WindowItem,
} from '@archon/workflows/item-read';
import { observesItemMetadata } from '@archon/workflows/schemas/item-role';
import { START_PROVIDERS_METADATA_KEY } from '@archon/workflows/schemas/prepared-launch';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { deadlineWaitCursor } from '@archon/workflows/store';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';
import { operatorAttentionQueue } from '../operations/attention-queue';
import { leftoverProcessesPath } from '../services/leftover-processes';
import { minutesPastEight, placeClockFile } from '../workflows/clock-rules.test-fixture';
import { getEventsPath } from '../workflows/event-files';
import type { IDatabase } from './adapters/types';
import { ask, completeWithAsks, type Harness } from './item-asks.conformance';
import { completeOnItem, createOnItem, failOnItem } from './item-stops.conformance';
import { checks, completeWithWaits, HEAD } from './item-waits.conformance';
import { starts } from './start-limits.conformance';

/** What the host observes beside the store, as the test says it. */
interface Observed {
  /** The runs whose owner is gone. */
  lost: Set<string>;
  /** Sub-runs whose process is quiet on another host, each with the run that waits for it. */
  elsewhere: Map<string, string>;
  /** The environments still recorded active. */
  environments: IsolationEnvironmentRow[];
}

/** The queue every operator surface reads, over what the test says the host observes. */
function queueOf(harness: Harness, { lost, elsewhere, environments }: Observed): ItemReadSource {
  const source = operatorAttentionQueue(
    harness.store,
    {
      findLatestByCodebaseAndWorkingPath: async () => null,
      listActive: async () => environments,
    },
    'wakes_none'
  );
  if (source.ownerLost === undefined) throw new Error('the host observes owners');
  const quietSince = new Date('2026-12-01T00:00:00.000Z');
  return {
    ...source,
    ownerLost: {
      ...source.ownerLost,
      observe: async run => (lost.has(run.id) ? 'unreachable' : 'reachable'),
      elsewhere: async run => {
        const parentRunId = elsewhere.get(run.id);
        return parentRunId === undefined
          ? null
          : {
              owner: { host: 'elsewhere', pid: 1 },
              lastSeenAt: quietSince,
              lastActivityAt: null,
              quiet: true,
              parentRunId,
            };
      },
    },
  };
}

/** A read without its usage, which a window does not carry. */
function withoutSpend(read: WindowItem & { spend?: unknown }): unknown {
  const { spend: _usage, ...rest } = read;
  return { ...rest, runs: read.runs.map(({ spend: _spend, ...run }) => run) };
}

async function everyItem({ db }: { db: IDatabase }): Promise<WorkflowItem[]> {
  const { rows } = await db.query<{ id: string; project_key: string; key: string }>(
    'SELECT id, project_key, key FROM remote_agent_items ORDER BY project_key, key'
  );
  return rows.map(row => ({ id: String(row.id), projectKey: row.project_key, key: row.key }));
}

/**
 * Each item read for itself, after checking it against the item placed from the whole queue.
 * Keyed by project and key.
 */
async function readEachBothWays(harness: Harness, source: ItemReadSource, now = new Date()) {
  const reads = new Map<string, ItemRead>();
  // A condition says when it was read, so both reads share one time.
  setSystemTime(now);
  try {
    const install = await readInstallFacts(source);
    for (const item of await everyItem(harness)) {
      const placed = await placeItem(source, item, install);
      const scoped = await readItem(source, item.projectKey, item.key);
      if (placed === null || scoped === null) throw new Error(`item ${item.key} is gone`);
      expect(withoutSpend(scoped)).toEqual(withoutSpend(await placed.read()));
      reads.set(`${item.projectKey} ${item.key}`, scoped);
    }
  } finally {
    setSystemTime();
  }
  return reads;
}

/** The statements `read` runs, each with how many rows it returned, in or out of a transaction. */
async function counted(
  { db }: Harness,
  read: () => Promise<unknown>
): Promise<{ sql: string; rows: number }[]> {
  const ran: { sql: string; rows: number }[] = [];
  const { query: ownQuery, withTransaction: ownTransaction } = db;
  const query = ownQuery.bind(db);
  const withTransaction = ownTransaction.bind(db);
  const counting =
    (run: IDatabase['query']): IDatabase['query'] =>
    async (sql, params) => {
      const result = await run<never>(sql, params);
      ran.push({ sql: sql.replace(/\s+/g, ' '), rows: result.rows.length });
      return result;
    };
  db.query = counting(query);
  db.withTransaction = (fn, options) =>
    withTransaction(inner => fn(counting(inner as IDatabase['query'])), options);
  try {
    await read();
    return ran;
  } finally {
    db.query = ownQuery;
    db.withTransaction = ownTransaction;
  }
}

/** Run ids from creating and steering runs on items, for the kinds no other fixture leaves. */
function runsOn(harness: Harness) {
  const { store, db } = harness;
  const running = async (key: string, parent?: string): Promise<string> => {
    const { id } = await store.createWorkflowRun({
      workflow_name: 'build',
      user_message: '',
      codebase_id: CONFORMANCE_CODEBASE_ID,
      ...(parent === undefined ? { item_key: key } : { parent_run_id: parent }),
    });
    await store.claimPendingWorkflowRun(id);
    return id;
  };
  const pauseToAsk = (id: string): Promise<void> =>
    store.pauseWorkflowRunForWait(
      id,
      {
        owner: 'node',
        nodeId: 'decide',
        kind: 'attention',
        form: 'select',
        options: [{ id: 'apply' }, { id: 'discard' }],
        pauseId: `decide-${id}`,
        waitingSince: new Date().toISOString(),
        message: 'Apply the changes?',
      },
      { kind: 'started', stepName: 'decide' }
    );
  const pausedToAsk = async (key: string, parent?: string): Promise<string> => {
    const id = await running(key, parent);
    await pauseToAsk(id);
    return id;
  };
  const pausedAtLimit = async (key: string): Promise<void> => {
    const id = await running(key);
    await store.persistWorkflowEvent({
      workflow_run_id: id,
      event_type: 'node_failed',
      step_name: 'implement',
      data: { provider: 'claude', error: 'usage limit' },
    });
    const limit = {
      owner: 'node',
      nodeId: 'implement',
      kind: 'quota',
      pauseId: 'limit',
      waitingSince: new Date().toISOString(),
      // Past the time the clock rule below is read at.
      resumeAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    } as const;
    await store.pauseWorkflowRunForWait(id, limit, { kind: 'started', stepName: 'implement' });
    await store.releasePausedRunSlot(id, deadlineWaitCursor(limit));
  };
  const overdueWait = async (key: string): Promise<void> => {
    const runId = await completeWithWaits(harness, [checks(HEAD)], { item: key });
    await db.query('UPDATE remote_agent_item_waits SET deadline_at = $1 WHERE run_id = $2', [
      '2026-01-01T00:00:00.000Z',
      runId,
    ]);
  };
  /** A run whose stored origin does not read. */
  const unreadable = async (id: string): Promise<void> => {
    await db.query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [
      JSON.stringify({ conversationId: 7 }),
      id,
    ]);
  };
  return { running, pauseToAsk, pausedToAsk, pausedAtLimit, overdueWait, unreadable };
}

/** Starts on items in a checkout of the conformance project, for the kinds a start leaves. */
function startsOn(harness: Harness, cwd: string) {
  const { store, db } = harness;
  const { claimed } = starts(harness);
  const { launch } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
  const refused = async (key: string): Promise<void> => {
    await store.failStartBindingPreparation({
      ...(await claimed(key, { cwd }, null)),
      error: 'launch_preparation_failed',
      refusal: 'no_default_provider',
    });
  };
  /** Queued behind claude's usage limit, on a host this install does not drain. */
  const queued = async (key: string): Promise<string> => {
    const limited = launch();
    limited.run.metadata[START_PROVIDERS_METADATA_KEY] = ['claude'];
    const result = await store.completeStartBindingPreparation({
      ...(await claimed(key, { cwd }, null)),
      launch: limited,
    });
    if (result?.status !== 'queued') throw new Error(`Expected queued, got ${result?.status}`);
    return limited.run.id;
  };
  const preparationLost = async (key: string): Promise<void> => {
    const { receiptId } = await claimed(key, { cwd }, null);
    const gone = Bun.spawn(['true']);
    await gone.exited;
    await db.query(
      'UPDATE remote_agent_start_receipt_bindings SET preparation_process = $2 WHERE receipt_id = $1',
      [receiptId, JSON.stringify({ host: hostname(), pid: gone.pid, instance: 'x' })]
    );
  };
  const held = async (key: string) => {
    const identity = await claimed(key, { cwd }, null);
    await store.resetStartBindingPreparation(identity);
    return identity;
  };
  /** Prepare held start `identity` and begin its run; returns the run. */
  const begin = async (identity: Awaited<ReturnType<typeof held>>): Promise<string> => {
    await store.claimStartBindingPreparation(identity);
    const result = await store.completeStartBindingPreparation({ ...identity, launch: launch() });
    if (result?.status !== 'admitted') throw new Error(`Expected admitted, got ${result?.status}`);
    await store.claimPendingWorkflowRun(result.runId);
    return result.runId;
  };
  return { refused, queued, preparationLost, held, begin };
}

export function describeSqlItemAttentionScopeConformance(
  makeHarness: () => Promise<Harness>
): void {
  const trackTempRoot = trackTempRoots();
  const makeRoot = async (): Promise<string> =>
    trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'archon-item-scope-'))));

  /** A harness with a scratch home, its project's checkout at `cwd`, and the queue over it. */
  const setUp = async () => {
    const harness = await makeHarness();
    const root = await makeRoot();
    const cwd = join(root, 'checkout');
    await mkdir(cwd);
    await harness.setResourceCapacity('resource', 8);
    await harness.db.query('UPDATE remote_agent_codebases SET default_cwd = $1 WHERE id = $2', [
      cwd,
      CONFORMANCE_CODEBASE_ID,
    ]);
    const observed: Observed = { lost: new Set(), elsewhere: new Map(), environments: [] };
    const source = queueOf(harness, observed);
    return { harness, root, observed, source, ...runsOn(harness), ...startsOn(harness, cwd) };
  };
  type SetUp = Awaited<ReturnType<typeof setUp>>;

  const act = {
    via: 'cli',
    by: { declared: 'maintainer' },
    byProof: 'declared',
    fromRun: null,
  } as const;
  const linkIn =
    ({ harness }: SetUp, projectKey: string) =>
    (fromKey: string, toKey: string, kind: 'depends_on' | 'part_of') =>
      harness.store.recordItemLink({ projectKey, fromKey, toKey, kind, ...act });
  const projectOf = async ({ harness }: SetUp): Promise<string> => {
    const [item] = await everyItem(harness);
    if (item === undefined) throw new Error('no item yet');
    return item.projectKey;
  };

  /** Write `text` as file `name` of the scratch home's directory `directory`. */
  const placeFile = async (directory: string, name: string, text: string): Promise<void> => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, name), text);
  };
  const triggersOfHome = (): string => join(process.env.ARCHON_HOME ?? '', 'triggers');

  type Seed = (setup: SetUp, key: string) => Promise<unknown>;
  /**
   * How each kind comes to be, in the order they are seeded: on the item its key names, or, under
   * `namesNoItem`, as an entry that carries no item, though what it is about can be that item's. A
   * new kind fails the type-check until it is placed here.
   */
  const KINDS = {
    ask: ({ harness }, key) => completeWithAsks(harness, [ask('Keep the flag?')], { item: key }),
    usage_limit: ({ pausedAtLimit }, key) => pausedAtLimit(key),
    stalled: async ({ harness, running }, key) => {
      const at = '2026-12-01T00:00:00.000Z';
      await harness.store.setToolCallAttention(await running(key), 'stream', [
        {
          ...{ streamId: 'stream', nodeId: 'implement', provider: 'claude', toolCallId: 'call' },
          ...{ name: 'Bash', startedAt: at, lastProgressAt: at, raisedAt: at, thresholdMs: 1000 },
        },
      ]);
    },
    unreadable: async ({ harness, running }, key) =>
      harness.db.query("UPDATE remote_agent_workflow_runs SET status = 'paused' WHERE id = $1", [
        await running(key),
      ]),
    owner_lost: async ({ observed, running }, key) => observed.lost.add(await running(key)),
    owner_elsewhere: async ({ observed, running }, key) => {
      const parent = await running(key);
      observed.elsewhere.set(await running(key, parent), parent);
    },
    stopping: async ({ harness, running }, key) =>
      harness.store.requestRunStop(await running(key), {
        at: '2026-12-01T00:00:00.000Z',
        by: 'maintainer',
      }),
    overdue_wait: ({ overdueWait }, key) => overdueWait(key),
    stopped: ({ harness }, key) =>
      completeOnItem(harness, 'review', 'blocked', 'needs a human', key),
    run_failed: async ({ harness }, key) => {
      const id = await createOnItem(harness, 'watch', key, true);
      await harness.store.claimPendingWorkflowRun(id);
      await harness.store.failWorkflowRun(id, 'the watch failed');
    },
    refused_start: ({ refused }, key) => refused(key),
    preparation_lost: ({ preparationLost }, key) => preparationLost(key),
    undrained_start: ({ queued }, key) => queued(key),
    usage_limited_start: ({ queued }, key) => queued(key),
    // Last of the queued starts: nothing is decided behind a launch that does not read.
    unreadable_start: async ({ harness, queued }, key) =>
      harness.db.query(
        "UPDATE remote_agent_resource_start_requests SET launch = '{}' WHERE id = $1",
        [await queued(key)]
      ),
    unmet_hold: async (setup, key) => {
      const { store } = setup.harness;
      const projectKey = await projectOf(setup);
      const awaited = await completeOnItem(setup.harness, 'plan', 'done', undefined, 'awaited');
      await store.setCondition({
        target: { scope: 'item', projectKey, key },
        until: { kind: 'item_landed', key: 'awaited' },
        setBy: 'stage',
        reason: null,
      });
      const itemId = (await store.getWorkflowRun(awaited))?.item_id ?? '';
      await store.recordItemEnd({ itemId, key: 'awaited', reason: 'Not needed.', ...act });
    },
    // A start of the item waits on a host that fails its drains.
    drain_failed: {
      namesNoItem: async ({ harness, held }, key) => {
        const { receiptId } = await held(key);
        await harness.db.query(
          "UPDATE remote_agent_start_receipt_bindings SET host_id = 'failing' WHERE receipt_id = $1",
          [receiptId]
        );
        await harness.store.recordHostDrain({
          hostId: 'failing',
          failure: { cause: 'the disk is full' },
        });
      },
    },
    unread_trigger_files: {
      namesNoItem: () => placeFile(triggersOfHome(), 'broken.json', '{"on":'),
    },
    // Read at a later time than its file's, so its last time passed without a start.
    overdue_clock: {
      namesNoItem: () =>
        placeClockFile(process.env.ARCHON_HOME ?? '', { runAsUserId: randomUUID() }),
    },
    // No waker ever passed in the scratch home, and the clock rule above waits for one.
    no_waker: { namesNoItem: async () => undefined },
    event_sources: {
      namesNoItem: () => placeFile(join(getEventsPath(), 'sources'), 'broken.json', '{'),
    },
    container_leaked: {
      namesNoItem: async ({ harness, observed }, key) => {
        const runId = await completeOnItem(harness, 'review', 'done', undefined, key);
        observed.environments.push({
          id: randomUUID(),
          codebase_id: CONFORMANCE_CODEBASE_ID,
          workflow_type: 'task',
          workflow_id: runId,
          provider: 'container',
          working_path: '/conformance/leaked',
          branch_name: 'leaked',
          status: 'active',
          created_at: new Date(),
          created_by_platform: null,
          created_by_user_id: null,
          metadata: {
            runId,
            containerName: 'archon-leaked',
            teardownFailure: { error: 'the daemon is gone', at: '2026-12-01T00:00:00.000Z' },
          },
        });
      },
    },
    // Listed for an ended run of the item, with a process sure to be running: this one.
    processes_left: {
      namesNoItem: async ({ harness }, key) => {
        if (!processTableSupported) return;
        const runId = await completeOnItem(harness, 'review', 'done', undefined, key);
        const own = readOwnProcesses().find(({ pid }) => pid === process.pid);
        if (own === undefined) throw new Error('this process is not in the process table');
        const { pid, start, startedAt } = own;
        await writeFile(
          leftoverProcessesPath(),
          JSON.stringify({
            host: currentProcessOwner.host,
            searchedAt: startedAt,
            processes: [{ runId, pid, start, startedAt, command: 'watch', cwd: null }],
          })
        );
      },
    },
  } satisfies Record<AttentionQueueItem['kind'], Seed | { namesNoItem: Seed }>;

  test('one item read for itself equals the item placed from the whole queue, for every kind of entry', async () => {
    const setup = await setUp();
    const { harness, source } = setup;
    try {
      const onItems: string[] = [];
      const onNone: string[] = [];
      for (const [kind, seed] of Object.entries(KINDS)) {
        await ('namesNoItem' in seed ? seed.namesNoItem : seed)(setup, kind);
        ('namesNoItem' in seed ? onNone : onItems).push(kind);
      }
      // The failed drain of this host is carried by the unreadable start on it.
      await harness.store.recordHostDrain({
        hostId: 'host',
        failure: { cause: 'the disk is full' },
      });

      // After the clock rule's time has passed for an hour.
      const now = minutesPastEight(2, 60);
      setSystemTime(now);
      const whole = (await listAttentionQueue(source)).flatMap(entry =>
        'kind' in entry ? [entry] : []
      );
      // A store other machines reach never proves that no waker runs, and only some systems have
      // a process table to read.
      const impossible = [
        ...(harness.db.dialect === 'postgres' ? ['no_waker'] : []),
        ...(processTableSupported ? [] : ['processes_left']),
      ];
      expect([...new Set<string>(whole.map(entry => entry.kind))].sort()).toEqual(
        [...onItems, ...onNone].filter(kind => !impossible.includes(kind)).sort()
      );
      expect(
        whole.filter(entry => onNone.includes(entry.kind) && entry.item !== undefined)
      ).toEqual([]);

      const reads = await readEachBothWays(harness, source, now);
      const projectKey = await projectOf(setup);
      // Both reads saw each kind on its own item, so none was equal because both missed it.
      for (const kind of onItems)
        expect({
          item: kind,
          kinds: reads.get(`${projectKey} ${kind}`)?.questions.map(question => question.kind),
        }).toEqual({ item: kind, kinds: expect.arrayContaining([kind]) });
      expect(reads.get(`${projectKey} unreadable_start`)?.questions).toContainEqual(
        expect.objectContaining({
          kind: 'unreadable_start',
          drainFailed: expect.objectContaining({ cause: 'the disk is full' }),
        })
      );
    } finally {
      setSystemTime();
      await harness.close();
    }
  });

  test('one item read for itself keeps what its sub-runs, links, parts and starts put on it', async () => {
    const setup = await setUp();
    const { harness, root, observed, source } = setup;
    const { store, db } = harness;
    try {
      await setup.pausedToAsk('sub-run', await setup.running('sub-run'));
      await setup.unreadable(
        await setup.pausedToAsk('sub-run-unreadable', await setup.running('sub-run-unreadable'))
      );
      // Only the read of stops sees this one: it is not paused, and no longer runs.
      const unknownBelow = await setup.running('', await setup.running('sub-run-unknown'));
      await store.failWorkflowRun(unknownBelow, 'timed out', { exitReason: 'outcome_unknown' });
      await setup.unreadable(unknownBelow);
      await completeOnItem(harness, 'review', 'blocked', 'needs a human', 'folded');
      await setup.refused('folded');
      // Listed until resumed or abandoned, though the item has moved on to a later step.
      const unknown = await setup.running('outcome-unknown');
      await store.failWorkflowRun(unknown, 'timed out', { exitReason: 'outcome_unknown' });
      await completeOnItem(harness, 'review', 'done', undefined, 'outcome-unknown');
      await failOnItem(harness, 'build', 'failed-only');

      // A work order of a work order, whose members need someone.
      const projectKey = await projectOf(setup);
      const link = linkIn(setup, projectKey);
      await completeWithAsks(harness, [ask('Split it?')], { item: 'member-asks' });
      await setup.overdueWait('member-waits');
      observed.lost.add(await setup.running('member-lost'));
      for (const member of ['member-asks', 'member-waits', 'member-lost'])
        await link(member, 'inner-order', 'part_of');
      await link('inner-order', 'order', 'part_of');
      await link('waits-on-order', 'order', 'depends_on');
      await completeOnItem(harness, 'review', 'blocked', 'Blocked.', 'waits-on-order');
      // Only its question keeps this member open, and so the order it is part of.
      await completeWithAsks(harness, [ask('Is that all?')], { item: 'asks-last' });
      const ended = await completeOnItem(harness, 'review', 'done', undefined, 'ended-part');
      await link('ended-part', 'asks-last', 'part_of');
      await store.recordItemEnd({
        itemId: (await store.getWorkflowRun(ended))?.item_id ?? '',
        key: 'ended-part',
        reason: 'Not needed.',
        ...act,
      });
      await link('asks-last', 'almost-done', 'part_of');
      // A cycle of links, each item with something open.
      for (const [from, to] of [
        ['cycle-a', 'cycle-b'],
        ['cycle-b', 'cycle-a'],
      ] as const) {
        await link(from, to, 'part_of');
        await completeWithAsks(harness, [ask(`Keep ${from}?`)], { item: from });
      }

      // The same key in a second project, each with its own question.
      const otherCodebase = randomUUID();
      const otherCwd = join(root, 'other');
      await mkdir(otherCwd);
      await db.query(
        "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, 'other', $2)",
        [otherCodebase, otherCwd]
      );
      await completeWithAsks(harness, [ask('Here?')], { item: 'shared-key' });
      await setup.refused('shared-key');
      const elsewhere = await store.createWorkflowRun({
        workflow_name: 'watch',
        user_message: '',
        codebase_id: otherCodebase,
        item_key: 'shared-key',
        metadata: observesItemMetadata({ observes: true }),
      });
      await store.claimPendingWorkflowRun(elsewhere.id);
      await store.failWorkflowRun(elsewhere.id, 'the watch failed there');

      // A held start of the item, and one whose checkout two registered projects share.
      await completeOnItem(harness, 'review', 'done', undefined, 'held');
      await setup.held('held');
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
          cwd: join(root, 'shared'),
          stdio: 'pipe',
        });
      await mkdir(join(root, 'shared'));
      git('init', '-q');
      git('commit', '-q', '--allow-empty', '-m', 'first');
      for (const tree of ['one', 'two', 'three'])
        git('worktree', 'add', '-q', '--detach', join(root, tree));
      await completeOnItem(harness, 'review', 'done', undefined, 'held-unplaced');
      for (const tree of ['one', 'two'])
        await db.query(
          'INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, $2, $3)',
          [randomUUID(), tree, join(root, tree)]
        );
      const receiptId = randomUUID();
      await store.acceptStartReceipt({
        receipt: {
          id: receiptId,
          sourceInstanceId: 'source',
          deliveryId: null,
          contentDigest: receiptId,
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: null,
          itemKey: 'held-unplaced',
        },
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'binding',
            bindingRevision: null,
            hostId: 'host',
            runAsUserId: 'operator',
            resource: 'resource',
            overlap: 'queue',
            launch: {
              cwd: join(root, 'three'),
              workflowName: 'w',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
          },
        ],
      });

      const reads = await readEachBothWays(harness, source);
      const read = (key: string, project = projectKey) => {
        const found = reads.get(`${project} ${key}`);
        if (found === undefined) throw new Error(`no item ${key}`);
        return found;
      };
      const kindsOn = (key: string, project?: string) =>
        read(key, project).questions.map(question => question.kind);
      expect(kindsOn('sub-run')).toEqual(['ask']);
      expect(read('sub-run-unreadable').degraded).toMatchObject([{ reason: 'run_unreadable' }]);
      expect(read('sub-run-unknown').degraded).toMatchObject([
        { reason: 'run_unreadable', runId: unknownBelow },
      ]);
      expect(read('folded').questions).toMatchObject([
        { kind: 'stopped', refusedStarts: [{ reason: 'no_default_provider' }] },
      ]);
      expect(read('outcome-unknown').questions).toMatchObject([
        { kind: 'stopped', stoppedIn: { runId: unknown } },
      ]);
      expect(kindsOn('failed-only')).toEqual(['stopped']);
      expect(kindsOn('member-lost')).toEqual(['owner_lost']);
      expect(read('almost-done').standing.state).toBe('resting');
      expect(kindsOn('cycle-a')).toEqual(['ask']);
      expect(kindsOn('shared-key')).toContain('ask');
      const otherProject = (await store.getItem(elsewhere.item_id ?? ''))?.projectKey;
      expect(kindsOn('shared-key', otherProject)).toEqual(['run_failed']);
      expect(read('held').held).toHaveLength(1);
      expect(read('held-unplaced').degraded).toMatchObject([{ reason: 'held_start_unplaced' }]);
    } finally {
      await harness.close();
    }
  });

  test('a held start that begins and asks while one item is read shows its question', async () => {
    const setup = await setUp();
    const { harness, source } = setup;
    const { store } = harness;
    await completeOnItem(harness, 'review', 'done', undefined, 'moves-on');
    const projectKey = await projectOf(setup);
    const identity = await setup.held('moves-on');
    const listHeld = store.listAllHeldItemStarts;
    const reads = spyOn(store, 'listAllHeldItemStarts').mockImplementationOnce(async key => {
      await setup.pauseToAsk(await setup.begin(identity));
      return listHeld(key);
    });
    try {
      const read = await readItem(source, projectKey, 'moves-on');
      expect(read?.runs.map(run => run.status)).toEqual(['completed', 'paused']);
      expect(read?.questions.map(question => question.kind)).toEqual(['ask']);
    } finally {
      reads.mockRestore();
      await harness.close();
    }
  });

  test('reading one item reads the same rows however many other items need someone', async () => {
    const setup = await setUp();
    const { harness, source } = setup;
    try {
      // Every read of the item has something to find, so each issues its statements.
      await completeOnItem(harness, 'review', 'blocked', 'needs a human', 'order');
      await setup.refused('order');
      await setup.held('order');
      await setup.preparationLost('order');
      const projectKey = await projectOf(setup);
      const link = linkIn(setup, projectKey);
      await completeWithAsks(harness, [ask('Split it?')], { item: 'part' });
      await link('part', 'order', 'part_of');
      await setup.overdueWait('second-part');
      await link('second-part', 'order', 'part_of');
      const readOrder = () => counted(harness, () => readItem(source, projectKey, 'order'));
      // A host that fails its drains: what waits on it is read for an entry that names no item.
      await harness.store.recordHostDrain({
        hostId: 'host',
        failure: { cause: 'the disk is full' },
      });
      // Holds the starts queued below.
      await setup.pausedAtLimit('limited');
      // What stopped around its stop is read by its time, and the others stop an hour later.
      const ago =
        harness.db.dialect === 'sqlite'
          ? "datetime('now', '-1 hour')"
          : "NOW() - INTERVAL '1 hour'";
      await harness.db.query(`UPDATE remote_agent_workflow_runs SET completed_at = ${ago}`);
      await harness.db.query(
        `UPDATE remote_agent_start_receipt_bindings SET refused_at = ${ago}, updated_at = ${ago} WHERE refused_at IS NOT NULL`
      );
      // The first read of a home chooses its trigger host; each later one reads that choice.
      await readOrder();
      const alone = await readOrder();
      const before = await listAttentionQueue(source);

      for (let index = 0; index < 20; index += 1) {
        const key = (kind: string): string => `other-${kind}-${String(index)}`;
        await setup.refused(key('refused'));
        await completeWithAsks(harness, [ask('Keep it?')], { item: key('ask') });
        await setup.overdueWait(key('wait'));
        await completeOnItem(harness, 'review', 'blocked', 'needs a human', key('stopped'));
        await failOnItem(harness, 'build', key('failed'));
        await setup.held(key('held'));
        await setup.preparationLost(key('preparing'));
        // A sub-run, since a failure's repair is looked for among the live top-level runs
        // (`runsUnderRepair`), whose ids are read whole.
        const parent = await setup.running(key('paused'));
        await setup.pausedToAsk(key('paused'), parent);
        await harness.store.completeWorkflowRun(parent, { duration_ms: 1 });
        await setup.queued(key('queued'));
      }

      expect((await listAttentionQueue(source)).length).toBeGreaterThan(before.length + 20 * 8);
      expect(await readOrder()).toEqual(alone);
    } finally {
      await harness.close();
    }
  }, 30_000);
}
