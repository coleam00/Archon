// @archon-test-isolated
// @archon-test-postgres
import { pauseAtAttention } from '../test/pause-at-attention';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { resourceStartFixtures } from '@archon/workflows/store-conformance';
import { RunListCursorError, type RunPosition } from '@archon/workflows/run-list';
import { executionClaim, type IWorkflowStore } from '@archon/workflows/store';
import {
  describeWorkflowStoreConformance,
  CONFORMANCE_CONVERSATION_ID,
  CONFORMANCE_CODEBASE_ID,
} from '@archon/workflows/store-conformance';
import {
  makeSqlConformanceHarness,
  describeSqlStatusReadConformance,
} from './workflow-store.conformance-harness';
import { describeInstallHoldResumeConformance } from './install-hold-resume.conformance';
import { describeRunItemListingConformance } from './workflow-run-listing.conformance-harness';
import { describeItemLandingConformance } from './item-landings.conformance-harness';
import { describeItemRunConfigConformance } from './item-run-configs.conformance-harness';
import { describeItemChangeConformance } from './item-changes.conformance-harness';
import { describeItemPriorityConformance } from './item-priorities.conformance-harness';
import { describeItemsInWorkConformance } from './items-in-work.conformance-harness';
import { describeHoldConformance } from './holds.conformance-harness';
import { describeAwaitedPullRequestConformance } from './awaited-pull-requests.conformance-harness';
import { describeItemLinkConformance } from './item-links.conformance-harness';
import {
  describeLinkedStartConformance,
  link,
  reviews,
  WAIT,
} from './linked-starts.conformance-harness';
import { describeSqlItemAskStartConformance } from './item-ask-starts.conformance';
import { describeSqlItemAskConformance } from './item-asks.conformance';
import { describeSqlAttentionClaimConformance } from './attention-claims.conformance';
import { describeSqlAttentionObserverConformance } from './attention-observers.conformance';
import { describeSqlAttentionRuleConformance } from './attention-rules.conformance';
import { describeSqlClockRuleConformance } from './clock-rules.conformance';
import { describeSqlAttentionSequenceConformance } from './attention-sequence.conformance';
import {
  describeSqlRunEventRetentionConformance,
  replyChunk,
} from './run-event-retention.conformance';
import {
  describeSqlItemStopConformance,
  expectHandedOnOnce,
  incompleteHandOff,
} from './item-stops.conformance';
import { describeSqlItemStopPreservationConformance } from './item-stop-preservation.conformance';
import { describeSqlItemStopHandOffConformance } from './item-stop-handoff.conformance';
import { describeSqlRefusedRestartStopConformance } from './refused-restart-stops.conformance';
import { describeSqlFoldedRefusedStartConformance } from './folded-refused-starts.conformance';
import { describeSqlStartProjectConformance } from './start-project.conformance';
import { describeSqlDerivedItemStopConformance } from './item-derived-stops.conformance';
import { describeSqlUsageHistoryConformance } from './usage-history.conformance';
import { describeSqlMetricRecordConformance } from './metric-records.conformance';
import { describeSqlCheckoutGoneWakeConformance } from './checkout-gone-wake.conformance';
import { describeSqlOtherHomeRunConformance } from './other-home-runs.conformance';
import { describeSqlItemFailureConformance } from './item-failures.conformance';
import { describeSqlNoItemFailureConformance } from './no-item-failures.conformance';
import { describeSqlRunFailureConformance } from './run-failures.conformance';
import { describeSqlRunWriteFailureConformance } from './run-write-failures.conformance';
import {
  describeSqlRunReadConformance,
  describeSqlRunReadFailureConformance,
} from './workflow-run-reads.conformance';
import { describeSqlItemAttentionScopeConformance } from './item-attention-scope.conformance';
import { describeSqlItemStopScopeConformance } from './item-stop-scopes.conformance';
import { describeSqlStopFactsConformance } from './stop-facts.conformance';
import { itemScopedReads } from './item-scoped-reads.test-fixture';
import { runFailuresSql, stoppedItemRunsSql } from './item-stops';
import { refusedStartBindingsSql } from './refused-starts';
import { receiptBindingsSql } from './start-receipt-reads';
import { listItemLinksSql } from './item-links';
import {
  OBSERVES_ITEM_METADATA_KEY,
  RUN_FAILED_METADATA_KEY,
} from '@archon/workflows/schemas/item-role';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import { RefusedStartWithdrawnError } from '@archon/workflows/schemas/start-acceptance';
import {
  describePostgresItemEndOverlap,
  describeSqlItemEndConformance,
} from './item-ends.conformance';
import { describePostgresItemTurnConformance } from './item-turns.conformance';
import { describeSqlGuardedStartConformance } from './guarded-starts.conformance';
import { describeSqlStartLimitConformance } from './start-limits.conformance';
import { describeKeptMessageConformance } from './kept-messages.conformance';
import { describeRefusalStandingConformance } from './refused-starts.conformance';
import {
  describeReplacedStartConformance,
  expectOverlappingRetryStands,
} from './replaced-starts.conformance';
import { describeSqlLaunchRecordConformance } from './launch-records.conformance';
import { describeSqlEventSignalCandidateConformance } from './event-signal-candidates.conformance';
import { describeSqlAdmissionOrderConformance } from './admission-order.conformance';
import { describeSqlAdmissionReportConformance } from './admission-reports.conformance';
import { ADMISSION_LOCK_KEY } from './resource-slots';
import { describeEngineResumeCheckoutConformance } from '../workflows/engine-resume-checkout.conformance';
import { describeSqlChildItemRefusalConformance } from './child-item-refusal.conformance';
import {
  HEAD,
  accept,
  checks,
  completeWithWaits,
  describeSqlItemWaitConformance,
  projectKey,
  readReceipt,
  wakeReceipt,
} from './item-waits.conformance';
import { endedRunsSql, listRunsSql } from './workflow-run-lists';
import { PostgresAdapter, postgresDialect } from './adapters/postgres';
import { liveAdmissionRunsSql } from './live-admission-runs';
import { getSchemaSQL } from './bundled-schema';
import { emptiedPostgres, type CaseDatabase } from '../test/emptied-postgres';
import { endPgPool } from '../test/end-pg-pool';
import { lockWaiters } from '../test/lock-waiters';
import type { ItemAsk } from '@archon/workflows/schemas/item-ask';

const baseUrl = process.env.ARCHON_TEST_PG_URL;
describe.skipIf(!baseUrl)('scratch PostgreSQL', () => {
  let databases: ReturnType<typeof emptiedPostgres>;
  beforeAll(() => {
    databases = emptiedPostgres(baseUrl!);
  });
  afterAll(async () => {
    await databases?.close();
  });
  const harnessOn = async ({ url, release }: CaseDatabase) => {
    const db = new PostgresAdapter(url);
    const close = async () => {
      try {
        await db.close();
      } finally {
        await release();
      }
    };
    // Admission's lock, held in a transaction on a connection of its own.
    const holdAdmission = async () => {
      const holder = new Pool({ connectionString: url, max: 1 });
      const client = await holder.connect();
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(${ADMISSION_LOCK_KEY})`);
      return {
        held: async () =>
          (
            await db.query<{ held: boolean }>(
              `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted
                   AND objid = ${ADMISSION_LOCK_KEY} AND pid <> pg_backend_pid()) AS held`
            )
          ).rows[0]?.held === true,
        release: async () => {
          try {
            await client.query('ROLLBACK');
          } finally {
            client.release();
            await endPgPool(holder);
          }
        },
      };
    };
    try {
      const harness = await makeSqlConformanceHarness(db, postgresDialect, 'postgresql', close);
      return { ...harness, db, url, holdAdmission };
    } catch (error) {
      await close();
      throw error;
    }
  };
  /** On the file's shared database, emptied when the harness closes. */
  const makeHarness = async () => harnessOn(await databases.shared());
  /**
   * On a new database of the case's own. For a case that changes the schema, which the shared
   * database refuses, and for one that reads a query plan: plans depend on table sizes and
   * statistics that emptying leaves behind, and nothing catches that.
   */
  const makeOwnHarness = async () => harnessOn(await databases.own());
  describeWorkflowStoreConformance('PostgreSQL', makeHarness);
  // PostgreSQL uses a partial index only when the query implies its predicate, so this holds the
  // read's `stepRun` term and the index's to one expression.
  test("the stopped-item read seeks an item's steps through the steps index", async () => {
    const harness = await makeOwnHarness();
    try {
      // The indexes hold what the reads ask for and nothing more: steps, and active links. A
      // broader predicate would still be chosen and read the rest.
      const predicate = async (index: string): Promise<string | undefined> =>
        (
          await harness.db.query<{ predicate: string }>(
            'SELECT pg_get_expr(indpred, indrelid) AS predicate FROM pg_index WHERE indexrelid = $1::regclass',
            [index]
          )
        ).rows[0]?.predicate;
      expect(await predicate('idx_workflow_runs_item_steps')).toBe(
        `((item_id IS NOT NULL) AND ((metadata ->> '${OBSERVES_ITEM_METADATA_KEY}'::text) IS NULL))`
      );
      expect(await predicate('idx_item_links_active_to')).toBe('(ended_at IS NULL)');

      /** The plan node that reads `alias`, with its conditions and filters. */
      const node = (plan: string[], alias: string): string => {
        const at = plan.findIndex(line => new RegExp(` on \\S+ ${alias}(\\s|$)`).test(line));
        if (at === -1) throw new Error(`no node reads ${alias}: ${plan.join('\n')}`);
        const depth = plan[at]?.search(/\S/) ?? 0;
        const details = plan
          .slice(at + 1)
          .findIndex(line => line.search(/\S/) <= depth || line.trimStart().startsWith('->'));
        return plan.slice(at, details === -1 ? undefined : at + 1 + details).join('\n');
      };
      const explain = (sql: string, params: unknown[]): Promise<string[]> =>
        harness.db.withTransaction(async query => {
          // A tiny table is cheapest to scan; disabling that choice leaves the planner a
          // scan only when the predicate cannot use the index at all.
          await query('SET LOCAL enable_seqscan = off');
          const explained = await query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, params);
          return explained.rows.map(row => row['QUERY PLAN']);
        });
      const ids = (): string[] => [randomUUID(), randomUUID()];
      for (const scope of [undefined, { runs: ids(), items: ids() }]) {
        const params: unknown[] = [];
        const plan = await explain(stoppedItemRunsSql(params, scope), params);
        // The seek for an item's newest step reads only steps: it filters no observing run out
        // after the lookup.
        const newest = node(plan, 'l');
        expect(newest).toContain('using idx_workflow_runs_item_steps');
        expect(newest).not.toContain(OBSERVES_ITEM_METADATA_KEY);
      }
      // Both reads of failures take each named item's open ones from the index of those alone.
      const scopedFailures: typeof stoppedItemRunsSql = (params, scope) =>
        runFailuresSql(params, ids(), scope);
      for (const read of [stoppedItemRunsSql, scopedFailures]) {
        const params: unknown[] = [];
        const plan = await explain(read(params, { runs: ids(), items: ids() }), params);
        const open = node(plan, 'f');
        expect(open).toContain('using idx_workflow_runs_open_failures');
        expect(open).not.toContain(RUN_FAILED_METADATA_KEY);
      }
      // On no item, the whole read visits open failures only, and a scoped one those of the named
      // runs' timers.
      for (const scope of [undefined, { runs: ids(), items: [] }]) {
        const params: unknown[] = [];
        const plan = (await explain(runFailuresSql(params, [], scope), params)).join('\n');
        expect(plan).toContain('idx_workflow_runs_open_failures_no_item');
      }
      // An item's active links are read from each side's partial index, so its ended link
      // history costs nothing.
      const links = (await explain(listItemLinksSql({ active: true }), [randomUUID()])).join('\n');
      expect(links).toContain('idx_item_links_active on remote_agent_item_links l');
      expect(links).toContain('idx_item_links_active_to on remote_agent_item_links l');
      expect(links).not.toMatch(/Filter: .*ended_at/);
    } finally {
      await harness.close();
    }
  });
  test("one item's read of the attention queue is answered from the indexes on its item and runs", async () => {
    const harness = await makeOwnHarness();
    try {
      // An install where many starts and runs of other items have the statuses the reads ask for:
      // the planner weighs the item's index against the status's by what each would read.
      await harness.db.query(
        `INSERT INTO remote_agent_start_receipts
           (id, source_instance_id, content_digest, received_at, outcome, item_key)
         SELECT gen_random_uuid(), 'source', 'digest', now(), 'matched', 'issue-' || n
           FROM generate_series(1, 2000) n`
      );
      await harness.db.query(
        `INSERT INTO remote_agent_start_receipt_bindings
           (receipt_id, binding_id, preparation_status, preparation_owner, refusal, item_key)
         SELECT id, 'binding', (ARRAY['rejected', 'pending', 'preparing'])[1 + n % 3], 'owner', '{}',
                CASE WHEN n % 2 = 0 THEN item_key END
           FROM (SELECT id, item_key, row_number() OVER () AS n FROM remote_agent_start_receipts) r`
      );
      await harness.db.query(
        `INSERT INTO remote_agent_workflow_runs (workflow_name, user_message, status)
         SELECT 'build', '', 'paused' FROM generate_series(1, 2000)`
      );
      for (const table of ['start_receipts', 'start_receipt_bindings', 'workflow_runs'])
        await harness.db.query(`ANALYZE remote_agent_${table}`);
      for (const { sql, params, seeks } of itemScopedReads()) {
        const plan = await harness.db.withTransaction(async query => {
          // The asks and waits tables are empty, and an empty table is cheapest to scan.
          await query('SET LOCAL enable_seqscan = off');
          const explained = await query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, params);
          return explained.rows.map(row => row['QUERY PLAN']).join('\n');
        });
        // Sought by its column: a partial index that leads with another is still chosen, and walked.
        for (const [index, column] of Object.entries(seeks))
          expect(plan).toMatch(new RegExp(`${index}\\b.*\\n\\s*Index Cond: \\(+${column} = `));
        expect(plan).not.toMatch(/Index Cond: .*status/);
        expect(plan).not.toMatch(
          /Seq Scan on remote_agent_(workflow_runs|start_receipts|start_receipt_bindings|item_asks|item_waits)\b/
        );
      }
    } finally {
      await harness.close();
    }
  });
  test('refusal and receipt reads seek retries by their original receipt', async () => {
    const harness = await makeOwnHarness();
    try {
      // Give the planner ordinary delivery history and only a handful of retries.
      await harness.db.query(
        `WITH deliveries AS (
           INSERT INTO remote_agent_start_receipts
             (id, source_instance_id, content_digest, received_at, outcome)
           SELECT gen_random_uuid(), 'source', 'digest', now(), 'matched'
             FROM generate_series(1, 1000)
           RETURNING id
         )
         INSERT INTO remote_agent_start_receipts
           (id, source_instance_id, content_digest, received_at, outcome, retries_receipt_id)
         SELECT gen_random_uuid(), 'source', 'retry', now(), 'matched', id FROM deliveries LIMIT 10`
      );
      await harness.db.query(
        `INSERT INTO remote_agent_start_receipt_bindings (receipt_id, binding_id, preparation_status)
         SELECT id, 'binding', 'complete' FROM remote_agent_start_receipts`
      );
      await harness.db.query('ANALYZE remote_agent_start_receipts');
      await harness.db.query('ANALYZE remote_agent_start_receipt_bindings');
      for (const [sql, params] of [
        [refusedStartBindingsSql([]), []],
        [receiptBindingsSql, [randomUUID()]],
      ] as const) {
        const plan = await harness.db.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, [
          ...params,
        ]);
        const details = plan.rows.map(row => row['QUERY PLAN']).join('\n');
        expect(details).toContain('using idx_start_receipts_retries_receipt_id');
        expect(details).toContain('Index Cond: (retries_receipt_id = b.receipt_id)');
      }
    } finally {
      await harness.close();
    }
  });
  test('the ended-run list reads its page and counts through its own indexes', async () => {
    const harness = await makeOwnHarness();
    try {
      for (const [ending, index] of [
        [{ kind: 'failed' }, 'idx_workflow_runs_ended_failed'],
        [{ kind: 'named', outcome: 'replan' }, 'idx_workflow_runs_ended_named'],
      ] as const) {
        const { page, total, named } = endedRunsSql({ since: new Date(), limit: 20, ending });
        for (const [{ sql, params }, by] of [
          [page, index],
          [total, index],
          [named, 'idx_workflow_runs_ended_named'],
        ] as const) {
          const plan = await harness.db.withTransaction(async query => {
            // An empty table is cheapest to scan; the index is used only if it can serve the read.
            await query('SET LOCAL enable_seqscan = off');
            const explained = await query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, [...params]);
            return explained.rows.map(row => row['QUERY PLAN']).join('\n');
          });
          expect(plan).toMatch(new RegExp(`${by}[\\s\\S]*Index Cond: \\(+COALESCE\\(`));
        }
      }
    } finally {
      await harness.close();
    }
  });
  test('the run list pages by the microsecond through its own indexes, and refuses a foreign place', async () => {
    const harness = await makeOwnHarness();
    try {
      const { db, store } = harness;
      const ids: string[] = [];
      for (const start of [
        '10:00:00.000001',
        '10:00:00.000002',
        '10:00:00.000002',
        '10:00:00.0009',
      ]) {
        const { id } = await store.createWorkflowRun({ workflow_name: 'build', user_message: '' });
        await db.query('UPDATE remote_agent_workflow_runs SET started_at = $1 WHERE id = $2', [
          `2026-12-01T${start}Z`,
          id,
        ]);
        ids.push(id);
      }
      const [first = '', a = '', b = '', newest = ''] = ids;
      const walked: string[] = [];
      let after: RunPosition | undefined;
      for (;;) {
        const [run] = await store.listRuns({ after, limit: 1 });
        if (run === undefined) break;
        walked.push(run.position.id);
        after = run.position;
      }
      expect(walked).toEqual([newest, ...[a, b].sort().reverse(), first]);

      for (const foreign of [
        { startedAt: 'some time', id: first },
        { startedAt: '2026-12-01T10:00:00Z', id: 'not-a-uuid' },
      ])
        await expect(store.listRuns({ after: foreign, limit: 1 })).rejects.toBeInstanceOf(
          RunListCursorError
        );

      for (const [query, index] of [
        [{}, 'idx_workflow_runs_started'],
        [{ statuses: ['failed'] }, 'idx_workflow_runs_status_started'],
      ] as const) {
        const { sql, params } = listRunsSql({ ...query, after, limit: 20 });
        const plan = await db.withTransaction(async query => {
          // An empty table is cheapest to scan; the index is used only if it can serve the read.
          await query('SET LOCAL enable_seqscan = off');
          await query('SET LOCAL enable_bitmapscan = off');
          const explained = await query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, params);
          return explained.rows.map(row => row['QUERY PLAN']).join('\n');
        });
        expect(plan).toMatch(new RegExp(`Index Only Scan Backward using ${index} on`));
      }
    } finally {
      await harness.close();
    }
  });
  test('a pre-phase schema upgrades legacy rows and accepts old-style inserts', async () => {
    const harness = await makeOwnHarness();
    try {
      const { db, store } = harness;
      const run = await store.createWorkflowRun({ workflow_name: 'legacy', user_message: '' });
      await store.failWorkflowRun(run.id, 'failure');
      await harness.backdate(run.id, { started_at: new Date('2020-01-01') });
      await db.query('ALTER TABLE remote_agent_workflow_runs DROP COLUMN active_phase_started_at');
      await db.query(getSchemaSQL());
      expect((await store.getWorkflowRun(run.id))?.active_phase_started_at).toBeNull();
      const resumed = await store.resumeWorkflowRun(run.id);
      expect(resumed.started_at).toEqual(new Date('2020-01-01'));
      expect(resumed.active_phase_started_at).toBeInstanceOf(Date);
      const id = randomUUID();
      await db.query(
        "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message) VALUES ($1, $2, 'old-writer', '')",
        [id, CONFORMANCE_CONVERSATION_ID]
      );
      expect((await store.getWorkflowRun(id))?.active_phase_started_at).toBeNull();
    } finally {
      await harness.close();
    }
  });
  test('foreign slot membership blocks guarded starts after its request is lost', async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      const { start } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
      const holder = { ...start('queue', 'host', 1), resource: 'foreign' };
      expect((await store.admitResourceStart(holder)).status).toBe('admitted');
      await db.query('DELETE FROM remote_agent_resource_start_requests WHERE id = $1', [
        holder.launch.run.id,
      ]);
      const guarded = start('queue', 'host', 1);
      expect(await store.admitResourceStart(guarded)).toMatchObject({
        status: 'queued',
        blocker: { kind: 'run', id: holder.launch.run.id },
      });
      expect(
        await store.admitResourceStart({ ...start('skip', 'host', 1), resource: 'skip' })
      ).toMatchObject({
        status: 'skipped',
        blocker: { kind: 'run', id: holder.launch.run.id },
      });
      const reader = { ...start('queue', 'host', 1), resource: 'reader' };
      reader.launch.run.metadata.admission_checkout_guard = false;
      expect((await store.admitResourceStart(reader)).status).toBe('admitted');
      const privateStart = { ...start('queue', 'host', 1), resource: 'private' };
      privateStart.launch.execution.isolation = { kind: 'worktree' };
      expect((await store.admitResourceStart(privateStart)).status).toBe('admitted');
      expect(
        await store.drainResourceStarts({ resource: guarded.resource, hostId: 'host' })
      ).toEqual([]);
      expect((await store.getWorkflowRun(holder.launch.run.id))?.status).toBe('pending');
      await db.query("UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1", [
        holder.launch.run.id,
      ]);
      expect(
        await store.drainResourceStarts({ resource: guarded.resource, hostId: 'host' })
      ).toMatchObject([{ runId: guarded.launch.run.id }]);
    } finally {
      await harness.close();
    }
  });
  test.each(['missing', 'withdrawn'] as const)(
    'local slot membership refuses a %s request until terminal release',
    async damage => {
      const harness = await makeHarness();
      try {
        const { store, db } = harness;
        const { start } = resourceStartFixtures(
          CONFORMANCE_CODEBASE_ID,
          CONFORMANCE_CONVERSATION_ID
        );
        const holder = start('queue', 'host', 2);
        await store.admitResourceStart(holder);
        const waiting = start('queue', 'host', 2, { cwd: holder.launch.execution.cwd });
        expect(await store.admitResourceStart(waiting)).toMatchObject({ status: 'queued' });
        if (damage === 'missing')
          await db.query('DELETE FROM remote_agent_resource_start_requests WHERE id = $1', [
            holder.launch.run.id,
          ]);
        else
          await db.query(
            "UPDATE remote_agent_resource_start_requests SET status = 'withdrawn' WHERE id = $1",
            [holder.launch.run.id]
          );
        for (const guard of [false, true]) {
          const incoming = start('queue', 'host', 2);
          incoming.launch.run.metadata.admission_checkout_guard = guard;
          await expect(store.admitResourceStart(incoming)).rejects.toThrow(
            'no matching admitted request'
          );
        }
        await expect(
          store.drainResourceStarts({ resource: holder.resource, hostId: 'host' })
        ).rejects.toThrow('no matching admitted request');
        expect((await store.getWorkflowRun(holder.launch.run.id))?.status).toBe('pending');
        await db.query("UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1", [
          holder.launch.run.id,
        ]);
        expect(
          await store.drainResourceStarts({ resource: holder.resource, hostId: 'host' })
        ).toMatchObject([{ runId: waiting.launch.run.id }]);
      } finally {
        await harness.close();
      }
    }
  );
  for (const firstMode of ['admit', 'drain'] as const) {
    for (const secondMode of ['admit', 'drain'] as const) {
      test(`checkout reservations serialize across resources: ${firstMode}/${secondMode}`, async () => {
        const harness = await makeHarness();
        const { store, db } = harness;
        const { start } = resourceStartFixtures(
          CONFORMANCE_CODEBASE_ID,
          CONFORMANCE_CONVERSATION_ID
        );
        const first = start('queue', 'first', 2, { cwd: '/shared' });
        const second = { ...start('queue', 'second', 2, { cwd: '/shared' }), resource: 'other' };
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let firstOperation: Promise<unknown> | undefined;
        let secondOperation: Promise<unknown> | undefined;
        let interception: ReturnType<typeof spyOn> | undefined;
        try {
          const holder = await store.createWorkflowRun({
            ...first.launch.run,
            id: randomUUID(),
            working_path: '/shared',
          });
          await store.claimPendingWorkflowRun(holder.id);
          for (const [mode, intent] of [
            [firstMode, first],
            [secondMode, second],
          ] as const)
            if (mode === 'drain')
              expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'queued' });
          await store.cancelWorkflowRun(holder.id);
          const transaction = db.withTransaction.bind(db);
          let intercepted = false;
          interception = spyOn(db, 'withTransaction').mockImplementation(callback =>
            transaction(query =>
              callback(async <T>(sql: string, params?: unknown[]) => {
                const result = await query<T>(sql, params);
                if (!intercepted && sql === liveAdmissionRunsSql()) {
                  intercepted = true;
                  entered.resolve();
                  await release.promise;
                }
                return result;
              })
            )
          );
          const perform = (mode: 'admit' | 'drain', intent: typeof first) =>
            mode === 'admit'
              ? store.admitResourceStart(intent)
              : store.drainResourceStarts({ resource: intent.resource, hostId: intent.hostId });
          firstOperation = perform(firstMode, first);
          await entered.promise;
          secondOperation = perform(secondMode, second);
          let blocked = false;
          for (let attempt = 0; attempt < 1000 && !blocked; attempt++) {
            const result = await db.query<{ blocked: boolean }>(
              `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock') AS blocked`
            );
            blocked = result.rows[0]?.blocked ?? false;
          }
          expect(blocked).toBe(true);
          release.resolve();
          await Promise.all([firstOperation, secondOperation]);
          expect(await store.getResourceStartRequest(first.launch.run.id)).toMatchObject({
            status: 'admitted',
          });
          expect(await store.getResourceStartRequest(second.launch.run.id)).toMatchObject({
            status: 'queued',
          });
          expect(await store.getWorkflowRun(second.launch.run.id)).toBeNull();
          await store.cancelWorkflowRun(first.launch.run.id);
          expect(
            await store.drainResourceStarts({ resource: second.resource, hostId: second.hostId })
          ).toMatchObject([{ runId: second.launch.run.id }]);
        } finally {
          release.resolve();
          await Promise.allSettled([firstOperation, secondOperation]);
          interception?.mockRestore();
          await harness.close();
        }
      });
    }
  }

  describeSqlStatusReadConformance(makeHarness);
  describeInstallHoldResumeConformance(makeHarness);
  describeRunItemListingConformance(makeHarness);
  describeItemLinkConformance(makeHarness);
  describeItemLandingConformance(makeHarness);
  describeItemRunConfigConformance(makeHarness);
  describeItemChangeConformance(makeHarness);
  describeItemPriorityConformance(makeHarness);
  describeItemsInWorkConformance(makeHarness);
  describeHoldConformance(makeHarness);
  describeAwaitedPullRequestConformance(makeHarness);
  describeLinkedStartConformance(makeHarness);
  test('a linked start and an unlink of its link are ordered: the unlink waits for the completion', async () => {
    const harness = await makeHarness();
    let interception: ReturnType<typeof spyOn> | undefined;
    let unlink: Promise<unknown> | undefined;
    const release = Promise.withResolvers<void>();
    try {
      const { db, store } = harness;
      const linkId = await link(harness, 'waiter', 'dependency', 'depends_on');
      const { start, finish } = reviews(harness);
      const runId = await start('dependency');
      // Pause the completion right after it found the waiter, end the link from another
      // connection, and see whether that end can commit before the completion does.
      const found = Promise.withResolvers<void>();
      const transaction = db.withTransaction.bind(db);
      interception = spyOn(db, 'withTransaction').mockImplementation(callback =>
        transaction(query =>
          callback(async <T>(sql: string, params?: unknown[]) => {
            const result = await query<T>(sql, params);
            if (sql.includes('JOIN remote_agent_items i ON i.id = l.')) {
              found.resolve();
              await release.promise;
            }
            return result;
          })
        )
      );
      const completion = finish(runId, 'dependency', 'approved', WAIT);
      await found.promise;
      interception.mockRestore();
      interception = undefined;
      let ended = false;
      unlink = store
        .withdrawItemLink({ linkId, via: 'cli', by: null, byProof: null, fromRun: null })
        .then(() => {
          ended = true;
        });
      let waiting = false;
      for (let attempt = 0; attempt < 200 && !waiting && !ended; attempt++) {
        const result = await db.query<{ waiting: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock') AS waiting`
        );
        waiting = result.rows[0]?.waiting ?? false;
        if (!waiting) await Bun.sleep(10);
      }
      expect(ended).toBe(false);
      expect(waiting).toBe(true);
      release.resolve();
      // The link was active when the run completed, so the start stands; the end follows.
      expect((await completion).written.map(receipt => receipt.receipt.itemKey)).toEqual([
        'waiter',
      ]);
      await unlink;
      const after = await db.query<{ ended_at: unknown }>(
        'SELECT ended_at FROM remote_agent_item_links WHERE id = $1',
        [linkId]
      );
      expect(after.rows[0]?.ended_at).not.toBeNull();
    } finally {
      release.resolve();
      interception?.mockRestore();
      await unlink?.catch(() => undefined);
      await harness.close();
    }
  });
  describeSqlItemAskConformance(makeHarness);
  describeSqlAttentionClaimConformance(makeHarness);
  describeSqlAttentionObserverConformance(makeHarness);
  describeSqlClockRuleConformance(makeHarness);
  describeSqlAttentionRuleConformance(makeHarness);
  describeSqlAttentionSequenceConformance(makeHarness);
  describeSqlItemWaitConformance(makeHarness);
  describeSqlItemStopConformance(makeHarness);
  describeSqlItemStopPreservationConformance(makeHarness);
  describeSqlItemStopHandOffConformance(makeHarness);
  describeSqlRefusedRestartStopConformance(makeHarness);
  describeSqlFoldedRefusedStartConformance(makeHarness);
  describeSqlStartProjectConformance(makeHarness);
  describeSqlDerivedItemStopConformance(makeHarness);
  describeSqlCheckoutGoneWakeConformance(makeHarness);
  describeSqlOtherHomeRunConformance(makeHarness);
  describeSqlItemStopScopeConformance(makeHarness);
  describeSqlStopFactsConformance(makeHarness);
  describeSqlItemAttentionScopeConformance(makeHarness);
  describeSqlItemFailureConformance(makeHarness);
  describeSqlRunFailureConformance(makeHarness);
  describeSqlRunWriteFailureConformance(makeOwnHarness);
  describeSqlRunReadConformance(makeHarness);
  describeSqlRunReadFailureConformance(makeOwnHarness);
  describeSqlNoItemFailureConformance(makeHarness);
  describeSqlItemEndConformance(makeHarness);
  describePostgresItemEndOverlap(makeHarness);
  describePostgresItemTurnConformance(makeHarness);
  describeSqlItemAskStartConformance(makeHarness);
  describeSqlRunEventRetentionConformance(makeHarness);
  describeSqlUsageHistoryConformance(makeHarness);
  describeSqlMetricRecordConformance(makeHarness);
  describeSqlGuardedStartConformance(makeHarness);
  describeSqlStartLimitConformance(makeHarness);
  describeRefusalStandingConformance(makeHarness);
  describeReplacedStartConformance(makeHarness);
  describeKeptMessageConformance(makeHarness);
  test('a hand start release counts from its commit: a poll during it reads the last commit', async () => {
    const harness = await makeHarness();
    const other = new Pool({ connectionString: harness.url, max: 1 });
    try {
      const { store } = harness;
      const { launch, start } = resourceStartFixtures(
        CONFORMANCE_CODEBASE_ID,
        CONFORMANCE_CONVERSATION_ID
      );
      const holder = start();
      const holderId = holder.launch.run.id;
      expect(await store.admitResourceStart(holder)).toMatchObject({ status: 'admitted' });
      const [first, second] = [launch(), launch()];
      const admit = (waiter: typeof first) =>
        store.admitPendingRun({ resource: 'resource', capacity: 1, launch: waiter });
      for (const waiter of [first, second]) {
        await store.createWorkflowRun({ ...waiter.run, working_path: waiter.execution.cwd });
        expect(await admit(waiter)).toEqual({ kind: 'run', id: holderId, holds: 'slot' });
      }
      // A later poll, as `holdWorkflowResource` makes it: the read first, admission if it may fit.
      const poll = async (waiter: typeof first) =>
        (await store.pendingRunSlotFull({
          resource: 'resource',
          capacity: 1,
          runId: waiter.run.id,
        }))
          ? 'full'
          : admit(waiter);

      // The release runs on another connection and holds the slot's lock, as a release does.
      const release = await other.connect();
      let overlapping: Promise<unknown> | undefined;
      try {
        await release.query('BEGIN');
        await release.query(
          "UPDATE remote_agent_resource_slots SET resource_key = resource_key WHERE resource_key = 'resource'"
        );
        await release.query(
          "UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1",
          [holderId]
        );
        overlapping = poll(first);
        // The read does not wait on the open release: it sees the holder at once.
        expect(
          await Promise.race([overlapping, Bun.sleep(1000).then(() => 'blocked' as const)])
        ).toBe('full');
        await release.query('COMMIT');
      } finally {
        await release.query('ROLLBACK').catch(() => undefined);
        release.release();
        await overlapping?.catch(() => undefined);
      }
      expect(await poll(second)).toBeNull();
      // The earlier waiter is held again and keeps waiting; nothing fails it.
      expect(await admit(first)).toEqual({ kind: 'run', id: second.run.id, holds: 'slot' });
    } finally {
      await endPgPool(other);
      await harness.close();
    }
  });
  // Each retry locks the run row before it reads the stop, so two that overlap serialize there:
  // the second reads the stop the first left and replays it. A gate holds the row until both
  // wait on it, so they really overlap.
  test('two retries of one incomplete hand-off that overlap: one writes its start, the other replays it', async () => {
    const harness = await makeHarness();
    const gate = new Pool({ connectionString: harness.url, max: 1 });
    let gateOpen = false;
    try {
      const { runId, file, handOn } = await incompleteHandOff(harness);
      await gate.query('BEGIN');
      gateOpen = true;
      await gate.query('SELECT 1 FROM remote_agent_workflow_runs WHERE id = $1 FOR UPDATE', [
        runId,
      ]);
      const raced = Promise.all([
        harness.store.completeHandOff(handOn),
        harness.store.completeHandOff(handOn),
      ]);
      for (let tries = 0; ; tries++) {
        const waiting = await harness.db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`
        );
        if ((waiting.rows[0]?.n ?? 0) >= 2) break;
        if (tries > 200) throw new Error('Expected both retries to wait on the run row');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      await gate.query('COMMIT');
      gateOpen = false;
      await expectHandedOnOnce(harness, await raced, runId, file);
    } finally {
      if (gateOpen) await gate.query('ROLLBACK');
      await endPgPool(gate);
      await harness.close();
    }
  });
  // A retry never writes the refused row, so only the turn both take (`takeRefusedStartTurn`)
  // makes it see a withdrawal under way. A gate holds the row until both wait: the withdrawal on
  // the row with the turn taken, the retry on the turn.
  test('a retry that overlaps the withdrawal of its refused start is refused and writes nothing', async () => {
    const harness = await makeHarness();
    const gate = new Pool({ connectionString: harness.url, max: 1 });
    let gateOpen = false;
    const waitOnLocks = async (count: number, who: string) => {
      for (let tries = 0; ; tries++) {
        const waiting = await harness.db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`
        );
        if ((waiting.rows[0]?.n ?? 0) >= count) return;
        if (tries > 200) throw new Error(`Expected ${who} to wait on a lock`);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    };
    try {
      const { store } = harness;
      const received = (extra: { deliveryId: string | null; retries?: string }) => ({
        receipt: {
          id: randomUUID(),
          sourceInstanceId: 'source',
          contentDigest: 'digest',
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: null,
          ...extra,
        },
        outcome: 'matched' as const,
        bindings: [
          {
            bindingId: 'binding',
            bindingRevision: null,
            hostId: 'host',
            runAsUserId: 'operator',
            resource: 'resource',
            overlap: 'queue' as const,
            launch: {
              cwd: '/conformance',
              workflowName: 'conformance',
              inputs: {},
              isolation: { kind: 'in-place' as const },
            },
          },
        ] as [ResourceStartBindingIntent],
      });
      const first = received({ deliveryId: null });
      await store.acceptStartReceipt(first);
      const refused = { receiptId: first.receipt.id, bindingId: 'binding' };
      await store.claimStartBindingPreparation({ ...refused, ownerId: 'owner' });
      await store.failStartBindingPreparation({
        ...refused,
        ownerId: 'owner',
        error: 'launch_preparation_failed',
        refusal: 'no_default_provider',
      });
      const retry = received({
        deliveryId: `${refused.receiptId}:binding`,
        retries: refused.receiptId,
      });

      await gate.query('BEGIN');
      gateOpen = true;
      await gate.query(
        'SELECT 1 FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1 FOR UPDATE',
        [refused.receiptId]
      );
      const act = { via: 'cli', by: null, byProof: null, fromRun: null };
      const withdrawal = store.withdrawStartBinding({ ...refused, from: 'refused', act });
      await waitOnLocks(1, 'the withdrawal');
      const raced = Promise.allSettled([withdrawal, store.acceptStartReceipt(retry)]);
      await waitOnLocks(2, 'the retry too');
      await gate.query('COMMIT');
      gateOpen = false;

      expect(await raced).toEqual([
        { status: 'fulfilled', value: true },
        { status: 'rejected', reason: expect.any(RefusedStartWithdrawnError) },
      ]);
      expect(await store.getStartReceipt(retry.receipt.id)).toBeNull();
    } finally {
      if (gateOpen) await gate.query('ROLLBACK');
      await endPgPool(gate);
      await harness.close();
    }
  });
  test('a retry that overlaps the write that replaces its refused start stands', async () => {
    const harness = await makeHarness();
    try {
      await expectOverlappingRetryStands(harness);
    } finally {
      await harness.close();
    }
  });
  describeSqlLaunchRecordConformance(makeHarness);
  describeSqlEventSignalCandidateConformance(makeHarness);
  describeSqlChildItemRefusalConformance(makeHarness);
  describeSqlAdmissionOrderConformance(makeHarness);
  describeSqlAdmissionReportConformance(makeHarness);
  describeEngineResumeCheckoutConformance(makeHarness);
  // Each claim locks the rows it selects, so a resume committed while it waits leaves the
  // row failing the claim's guards and nothing is claimed.
  test.each([
    {
      claim: 'age cleanup',
      start: (store: IWorkflowStore) =>
        store.deleteOldWorkflowRuns(7, { limit: 100 }).then(({ runs }) => runs.map(run => run.id)),
    },
    {
      claim: 'run-file retirement',
      start: (store: IWorkflowStore, id: string) =>
        store.retireRunFiles([id], 7).then(({ runIds }) => runIds),
    },
  ])('$claim does not claim a run that resumes while it selects it', async ({ start }) => {
    const harness = await makeHarness();
    const gate = new Pool({ connectionString: harness.url, max: 1 });
    let gateOpen = false;
    try {
      const { db, store } = harness;
      const run = await store.createWorkflowRun({ workflow_name: 'old', user_message: '' });
      await store.claimPendingWorkflowRun(run.id);
      await store.failWorkflowRun(run.id, 'failed');
      const old = new Date(Date.now() - 10 * 86_400_000);
      await harness.backdate(run.id, {
        started_at: old,
        active_phase_started_at: old,
        completed_at: old,
      });
      const events = await store.listWorkflowEvents(run.id);
      expect(events.length).toBeGreaterThan(0);

      // A resume that has written its row but not committed, as cleanup starts.
      await gate.query('BEGIN');
      gateOpen = true;
      await gate.query("UPDATE remote_agent_workflow_runs SET status = 'running' WHERE id = $1", [
        run.id,
      ]);
      const claimed = start(store, run.id);
      for (let tries = 0; ; tries++) {
        const waiting = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`
        );
        if ((waiting.rows[0]?.n ?? 0) >= 1) break;
        if (tries > 200) throw new Error('Expected the claim to wait on the resumed row');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      await gate.query('COMMIT');
      gateOpen = false;

      expect(await claimed).toEqual([]);
      const after = await store.getWorkflowRun(run.id);
      expect(after?.status).toBe('running');
      expect(after?.files_retired_at).toBeNull();
      expect(await store.listWorkflowEvents(run.id)).toEqual(events);
    } finally {
      if (gateOpen) await gate.query('ROLLBACK');
      await endPgPool(gate);
      await harness.close();
    }
  });
  test('event retention removes nothing from a run that resumes while retention selects it', async () => {
    const harness = await makeHarness();
    const gate = new Pool({ connectionString: harness.url, max: 1 });
    let gateOpen = false;
    try {
      const { db, store } = harness;
      const run = await store.createWorkflowRun({ workflow_name: 'old', user_message: '' });
      await store.claimPendingWorkflowRun(run.id);
      await store.createWorkflowEvent(replyChunk(run.id));
      await store.failWorkflowRun(run.id, 'failed');
      const old = new Date(Date.now() - 10 * 86_400_000);
      await harness.backdate(run.id, {
        started_at: old,
        active_phase_started_at: old,
        completed_at: old,
      });
      const events = await store.listWorkflowEvents(run.id);
      expect(await store.countRunEventsPastRetention(7)).toEqual({ kind: 'events', events: 1 });

      // A resume that has written its row but not committed, as retention starts.
      await gate.query('BEGIN');
      gateOpen = true;
      await gate.query("UPDATE remote_agent_workflow_runs SET status = 'running' WHERE id = $1", [
        run.id,
      ]);
      const retention = store.deleteRunEventsPastRetention(7, { after: null, limit: 100 });
      for (let tries = 0; ; tries++) {
        const waiting = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`
        );
        if ((waiting.rows[0]?.n ?? 0) >= 1) break;
        if (tries > 200) throw new Error('Expected retention to wait on the resumed row');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      await gate.query('COMMIT');
      gateOpen = false;

      expect(await retention).toMatchObject({ kind: 'events', events: 0 });
      expect(await store.listWorkflowEvents(run.id)).toEqual(events);
    } finally {
      if (gateOpen) await gate.query('ROLLBACK');
      await endPgPool(gate);
      await harness.close();
    }
  });
  test('two event retention passes that overlap count each removed row once', async () => {
    const harness = await makeHarness();
    const gate = new Pool({ connectionString: harness.url, max: 1 });
    let gateOpen = false;
    try {
      const { db, store } = harness;
      const run = await store.createWorkflowRun({ workflow_name: 'old', user_message: '' });
      await store.claimPendingWorkflowRun(run.id);
      for (let n = 1; n <= 3; n++) await store.createWorkflowEvent(replyChunk(run.id, n));
      await store.completeWorkflowRun(run.id, { duration_ms: 1 });
      const old = new Date(Date.now() - 10 * 86_400_000);
      await harness.backdate(run.id, {
        started_at: old,
        active_phase_started_at: old,
        completed_at: old,
      });

      // Hold the run row until both passes have selected its rows and wait on it.
      await gate.query('BEGIN');
      gateOpen = true;
      await gate.query('SELECT id FROM remote_agent_workflow_runs WHERE id = $1 FOR UPDATE', [
        run.id,
      ]);
      const passes = [
        store.deleteRunEventsPastRetention(7, { after: null, limit: 100 }),
        store.deleteRunEventsPastRetention(7, { after: null, limit: 100 }),
      ];
      for (let tries = 0; ; tries++) {
        const waiting = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`
        );
        if ((waiting.rows[0]?.n ?? 0) >= 2) break;
        if (tries > 200) throw new Error('Expected both passes to wait on the run row');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      await gate.query('COMMIT');
      gateOpen = false;

      const removed = (await Promise.all(passes)).map(pass =>
        pass.kind === 'events' ? pass.events : -1
      );
      expect(removed.reduce((sum, events) => sum + events, 0)).toBe(3);
      expect(await store.countRunEventsPastRetention(7)).toEqual({ kind: 'events', events: 0 });
    } finally {
      if (gateOpen) await gate.query('ROLLBACK');
      await endPgPool(gate);
      await harness.close();
    }
  });
  test('two completions of one workflow on one item that overlap leave one open set: the later one', async () => {
    const harness = await makeHarness();
    // Holding the item row FOR UPDATE parks the first completion at its ask insert, whose
    // foreign-key check needs the row, and the second at the item's turn (`takeItemTurn`).
    // Without the turn both are parked after their replace has already run, so neither sees
    // the other's set.
    const gate = new Pool({ connectionString: harness.url, max: 1 });
    let gateOpen = false;
    try {
      const { db, store } = harness;
      const start = async () => {
        const run = await store.createWorkflowRun({
          workflow_name: 'plan',
          user_message: '',
          codebase_id: CONFORMANCE_CODEBASE_ID,
          item_key: 'issue-1',
        });
        return run.id;
      };
      const first = await start();
      const second = await start();
      await store.claimPendingWorkflowRun(first);
      // The claim refuses a second run of `plan` on the item while the first holds it, so the
      // overlap is written directly: an older binary, which has no item hold, can leave it.
      await db.query("UPDATE remote_agent_workflow_runs SET status = 'running' WHERE id = $1", [
        second,
      ]);
      const itemRow = await db.query<{ item_id: string }>(
        'SELECT item_id FROM remote_agent_workflow_runs WHERE id = $1',
        [first]
      );
      const itemId = itemRow.rows[0]?.item_id;
      if (itemId === undefined) throw new Error('Missing item fixture');
      const askOf = (question: string): ItemAsk => ({
        question,
        context: 'Two runs end together.',
        options: [
          { id: 'keep', does: 'Keep the flag.', cost: 'One more flag.' },
          { id: 'drop', does: 'Drop the flag.', cost: 'Older configs break.' },
        ],
        recommendation: { option: 'keep', why: 'Nothing depends on dropping it.' },
        artifacts: [],
      });
      await gate.query('BEGIN');
      gateOpen = true;
      await gate.query('SELECT id FROM remote_agent_items WHERE id = $1 FOR UPDATE', [itemId]);
      // The first is parked before the second starts, so the second commits later.
      const firstDone = store.completeWorkflowRun(first, { duration_ms: 1 }, undefined, {
        asks: [askOf('First?')],
      });
      await lockWaiters(db, 1);
      const secondDone = store.completeWorkflowRun(second, { duration_ms: 1 }, undefined, {
        asks: [askOf('Second?')],
      });
      await lockWaiters(db, 2);
      await gate.query('COMMIT');
      gateOpen = false;
      await Promise.all([firstDone, secondDone]);

      const rows = await db.query<{
        run_id: string;
        closed_as: string | null;
        replaced_by_run_id: string | null;
      }>(
        'SELECT run_id, closed_as, replaced_by_run_id FROM remote_agent_item_asks WHERE item_id = $1',
        [itemId]
      );
      expect(rows.rows.filter(row => row.closed_as === null).map(row => row.run_id)).toEqual([
        second,
      ]);
      expect(rows.rows.filter(row => row.run_id === first)).toEqual([
        { run_id: first, closed_as: 'replaced', replaced_by_run_id: second },
      ]);
    } finally {
      if (gateOpen) await gate.query('ROLLBACK');
      await endPgPool(gate);
      await harness.close();
    }
  });
  test('a redelivery that waits on the first one replays and leaves later waits open', async () => {
    const harness = await makeHarness();
    // The gate stands for a first delivery still in flight: its receipt row is written but
    // not committed. The same delivery arriving now must wait for it and replay; it must
    // not meet the wait opened since (a stage that waited again) for a receipt that is
    // never recorded.
    const gate = new Pool({ connectionString: harness.url, max: 1 });
    let gateOpen = false;
    try {
      await completeWithWaits(harness, [checks(HEAD)]);
      const project = await projectKey(harness);
      const redelivery = wakeReceipt(HEAD, { deliveryId: 'delivery-a' });
      const firstId = randomUUID();
      await gate.query('BEGIN');
      gateOpen = true;
      await gate.query(
        `INSERT INTO remote_agent_start_receipts
         (id, source_instance_id, delivery_id, content_digest, received_at, outcome)
         VALUES ($1, $2, $3, $4, $5, 'unmatched')`,
        [
          firstId,
          redelivery.receipt.sourceInstanceId,
          redelivery.receipt.deliveryId,
          redelivery.receipt.contentDigest,
          redelivery.receipt.receivedAt,
        ]
      );
      const { acceptStartReceipt } = await import('./start-receipt-writes');
      const accepted = acceptStartReceipt(redelivery, async () => ({
        id: CONFORMANCE_CODEBASE_ID,
        key: project,
      }));
      for (let tries = 0; tries < 200; tries++) {
        const waiting = await harness.db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`
        );
        if ((waiting.rows[0]?.n ?? 0) >= 1) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      await gate.query('COMMIT');
      gateOpen = false;
      expect(await accepted).toEqual({ receiptId: firstId, replay: true });
      expect((await harness.store.listOpenItemWaits()).map(wait => wait.about)).toEqual([HEAD]);
    } finally {
      if (gateOpen) await gate.query('ROLLBACK');
      await endPgPool(gate);
      await harness.close();
    }
  });

  test('two deliveries for one wait that overlap start one stage', async () => {
    const harness = await makeHarness();
    // Holding the wait's row FOR UPDATE parks both acceptances on it, so they overlap: the
    // one that takes the row second must see the set met and start nothing.
    const gate = new Pool({ connectionString: harness.url, max: 1 });
    let gateOpen = false;
    try {
      await completeWithWaits(harness, [checks(HEAD)]);
      const project = await projectKey(harness);
      const waiters = async (count: number) => {
        for (let tries = 0; tries < 200; tries++) {
          const waiting = await harness.db.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`
          );
          if ((waiting.rows[0]?.n ?? 0) >= count) return;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error(`Expected ${count} acceptances waiting on a lock`);
      };
      await gate.query('BEGIN');
      gateOpen = true;
      await gate.query('SELECT id FROM remote_agent_item_waits FOR UPDATE');
      const accepted = ['delivery-a', 'delivery-b'].map(deliveryId =>
        accept(wakeReceipt(HEAD, { deliveryId }), project)
      );
      await waiters(2);
      await gate.query('COMMIT');
      gateOpen = false;
      const ids = await Promise.all(accepted);
      const outcomes = await Promise.all(
        ids.map(async id => (await readReceipt(harness, id)).outcome)
      );
      expect(outcomes.sort()).toEqual(['matched', 'unmatched']);
    } finally {
      if (gateOpen) await gate.query('ROLLBACK');
      await endPgPool(gate);
      await harness.close();
    }
  });
  test('SQL attention reads report unreadable origins without losing valid rows or writing state', async () => {
    const harness = await makeHarness();
    try {
      const { db, store } = harness;
      const { listAttentionQueueRows } = await import('./workflow-run-lists');
      const valid = await store.createWorkflowRun({ workflow_name: 'valid', user_message: '' });
      const bad = await store.createWorkflowRun({ workflow_name: 'bad', user_message: '' });
      await db.query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [
        '[]',
        bad.id,
      ]);
      for (const id of [valid.id, bad.id]) {
        await db.query(
          "UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $1 WHERE id = $2",
          [
            JSON.stringify({
              wait: {
                owner: 'node',
                nodeId: 'review',
                kind: 'attention',
                pauseId: 'review-1',
                waitingSince: '2026-01-01T00:00:00.000Z',
                message: 'Approve?',
              },
            }),
            id,
          ]
        );
      }
      const snapshot = async () => ({
        rows: (await db.query('SELECT * FROM remote_agent_workflow_runs ORDER BY id')).rows,
        events: (await db.query('SELECT * FROM remote_agent_workflow_events ORDER BY id')).rows,
      });
      const before = await snapshot();
      for (const read of [listAttentionQueueRows, () => store.listAttentionQueueRows()]) {
        const { values, degraded } = splitAttentionRead(await read());
        expect(values.map(run => run.id)).toEqual([valid.id]);
        expect(degraded).toEqual([{ type: 'degraded', reason: 'run_unreadable', runId: bad.id }]);
        expect(JSON.stringify(degraded)).not.toContain('private-origin-sentinel');
      }
      expect(await snapshot()).toEqual(before);
    } finally {
      await harness.close();
    }
  });
  test.each([false, true])(
    'source suspension excludes a resume on another connection (resumed=%s)',
    async resumed => {
      const harness = await makeHarness();
      const { store, db } = harness;
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      let releasing: Promise<unknown> | undefined;
      let resuming: Promise<unknown> | undefined;
      try {
        let run = await store.createWorkflowRun({ workflow_name: 'source-lock', user_message: '' });
        await store.claimPendingWorkflowRun(run.id);
        if (resumed) {
          await pauseAtAttention(store, run.id);
          run = await store.resumeWorkflowRun(run.id);
        }
        const order: string[] = [];
        releasing = store.releaseRunForUnreadableSource(
          run.id,
          {
            claimId: executionClaim(run.metadata),
            nodeId: 'source',
            error: 'EACCES',
            retryAt: new Date().toISOString(),
          },
          async () => {
            entered.resolve();
            await finish.promise;
            order.push('stopped');
          }
        );
        await entered.promise;
        resuming = store.resumeWorkflowRun(run.id).then(next => {
          order.push('resumed');
          return next;
        });
        // Observe the real row-lock waiter before allowing Docker to finish.
        let blocked = false;
        for (let attempt = 0; attempt < 1000 && !blocked; attempt++) {
          const result = await db.query<{ blocked: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock') AS blocked`
          );
          blocked = result.rows[0]?.blocked ?? false;
        }
        expect(blocked).toBe(true);
        expect(order).toEqual([]);
        finish.resolve();
        expect(await releasing).toEqual({ released: true });
        expect(await resuming).toMatchObject({ status: 'running' });
        expect(order).toEqual(['stopped', 'resumed']);
      } finally {
        finish.resolve();
        await Promise.allSettled([releasing, resuming]);
        await harness.close();
      }
    }
  );
  test('a write bound to a live attempt waits for the row that ends it, then is refused', async () => {
    const harness = await makeHarness();
    try {
      const { db, store } = harness;
      const run = await store.createWorkflowRun({ workflow_name: 'steer-race', user_message: '' });
      await store.claimPendingWorkflowRun(run.id);
      const row = { workflow_run_id: run.id, step_name: 'build', data: {} };
      await store.persistWorkflowEvent({ ...row, event_type: 'node_started' });
      const [started] = (await store.listEventsForRuns([run.id], ['node_started'])).get(run.id)!;
      let write: Promise<unknown> | undefined;
      await db.withTransaction(async query => {
        await query(
          "INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, step_name) VALUES ($1, $2, 'node_completed', 'build')",
          [randomUUID(), run.id]
        );
        write = store.persistWorkflowEventIfRunning(
          { ...row, event_type: 'operator_message' },
          { liveAttemptEventId: started!.id }
        );
        await lockWaiters(db, 1);
      });
      expect(await write).toEqual({ persisted: false });
    } finally {
      await harness.close();
    }
  });
  test('an event removed before commit retains final commit order in the archive', async () => {
    const harness = await makeHarness();
    try {
      const { db, store } = harness;
      const run = await store.createWorkflowRun({
        workflow_name: 'removed-before-commit',
        user_message: '',
      });
      const id = randomUUID();
      let head = await store.getWorkflowEventHead();
      await db.withTransaction(async query => {
        await query(
          "INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type) VALUES ($1, $2, 'workflow_started')",
          [id, run.id]
        );
        await query('DELETE FROM remote_agent_workflow_events WHERE id = $1', [id]);
        await store.persistWorkflowEvent({
          workflow_run_id: run.id,
          event_type: 'workflow_started',
        });
        head = await store.getWorkflowEventHead();
      });
      expect(
        (await store.readWorkflowEventsAfter(head, { limit: 1 })).events.map(row => row.event.id)
      ).toEqual([id]);
    } finally {
      await harness.close();
    }
  });
  test('archives deleted events after the events table gains a column', async () => {
    const harness = await makeOwnHarness();
    try {
      const { db, store } = harness;
      await db.query('ALTER TABLE remote_agent_workflow_events ADD COLUMN later_column TEXT');
      await db.query(getSchemaSQL());
      const run = await store.createWorkflowRun({
        workflow_name: 'later-column',
        user_message: '',
      });
      const id = randomUUID();
      await db.query(
        "INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, later_column) VALUES ($1, $2, 'workflow_started', 'kept')",
        [id, run.id]
      );
      await db.query('DELETE FROM remote_agent_workflow_events WHERE id = $1', [id]);
      expect(
        (
          await db.query(
            'SELECT later_column FROM remote_agent_workflow_event_archive WHERE id = $1',
            [id]
          )
        ).rows
      ).toEqual([{ later_column: 'kept' }]);
    } finally {
      await harness.close();
    }
  });
  test("the head includes events ordered by the previous binary's trigger", async () => {
    const harness = await makeOwnHarness();
    try {
      const { db, store } = harness;
      await db.query(`CREATE OR REPLACE FUNCTION archon_assign_workflow_event_order() RETURNS trigger AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(3334);
          UPDATE remote_agent_workflow_events
            SET event_order = nextval('remote_agent_workflow_events_event_order_seq') WHERE id = NEW.id;
          RETURN NULL;
        END;
        $$ LANGUAGE plpgsql`);
      const run = await store.createWorkflowRun({ workflow_name: 'old-writer', user_message: '' });
      await store.persistWorkflowEvent({ workflow_run_id: run.id, event_type: 'workflow_started' });
      const head = await store.getWorkflowEventHead();
      expect((await store.readWorkflowEventsAfter(head, { limit: 1 })).events).toEqual([]);
      await store.persistWorkflowEvent({ workflow_run_id: run.id, event_type: 'workflow_started' });
      expect((await store.readWorkflowEventsAfter(head, { limit: 1 })).events).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });
  test('trigger admission preserves atomic run/request/holder writes and origin-free claims', async () => {
    const harness = await makeOwnHarness();
    const { store, db } = harness;
    try {
      const launch = (id: string) => ({
        version: 2 as const,
        run: {
          id,
          workflow_name: 'trigger',
          codebase_id: CONFORMANCE_CODEBASE_ID,
          user_message: '',
          metadata: {},
        },
        execution: {
          cwd: `/conformance/${id}`,
          conversationId: id,
          isolation: { kind: 'in-place' as const },
        },
      });
      const first = randomUUID(),
        second = randomUUID(),
        rejected = randomUUID();
      const intent = (id: string) => ({
        resource: 'trigger',
        capacity: 1,
        hostId: 'host',
        overlap: 'queue' as const,
        launch: launch(id),
      });
      const decisions = await Promise.all([
        store.admitResourceStart(intent(first)),
        store.admitResourceStart(intent(second)),
      ]);
      expect(decisions.map(item => item.status).sort()).toEqual(['admitted', 'queued']);
      const admitted = decisions.find(item => item.status === 'admitted');
      if (!admitted) throw new Error('Expected one admitted request');
      const winner = admitted.requestId;
      const queued = winner === first ? second : first;
      expect(await store.getWorkflowRun(winner)).toMatchObject({
        status: 'pending',
        origin: null,
        conversation_id: null,
      });
      expect(await store.getWorkflowRun(queued)).toBeNull();
      expect(
        (
          await db.query(
            'SELECT holder_id FROM remote_agent_resource_slot_holders WHERE resource_key = $1',
            ['trigger']
          )
        ).rows
      ).toEqual([{ holder_id: winner }]);
      const claims = await Promise.all([
        store.claimPendingWorkflowRun(winner),
        store.claimPendingWorkflowRun(winner),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      await store.completeWorkflowRun(winner, { duration_ms: 1 });
      expect(await store.drainResourceStarts({ resource: 'trigger', hostId: 'host' })).toEqual([
        { status: 'admitted', requestId: queued, runId: queued },
      ]);
      await db.query(
        `ALTER TABLE remote_agent_workflow_runs ADD CONSTRAINT reject_trigger_run CHECK (id <> '${rejected}') NOT VALID`
      );
      await expect(
        store.admitResourceStart({ ...intent(rejected), resource: 'rollback' })
      ).rejects.toThrow();
      expect(await store.getResourceStartRequest(rejected)).toBeNull();
      expect(await store.getWorkflowRun(rejected)).toBeNull();
      expect(
        (
          await db.query('SELECT * FROM remote_agent_resource_slots WHERE resource_key = $1', [
            'rollback',
          ])
        ).rows
      ).toEqual([]);
    } finally {
      await harness.close();
    }
  });
  test('a claim or hand admission waits for an admission in flight on the same item', async () => {
    const harness = await makeHarness();
    const { store, db } = harness;
    try {
      const pending = async (item: string): Promise<string> =>
        (
          await store.createWorkflowRun({
            id: randomUUID(),
            workflow_name: 'build',
            codebase_id: CONFORMANCE_CODEBASE_ID,
            user_message: '',
            item_key: item,
          })
        ).id;
      // Another admission holds the lock and makes `holder` hold the item, then commits
      // once `attempt` is waiting on that lock. An implementation that skips the lock never
      // waits on it, and the test fails here instead of racing the commit.
      const racedBy = async <T>(holder: string, attempt: () => Promise<T>): Promise<T> => {
        let raced: Promise<T> | undefined;
        await db.withTransaction(async query => {
          await query('SELECT pg_advisory_xact_lock(1797)');
          await query("UPDATE remote_agent_workflow_runs SET status = 'running' WHERE id = $1", [
            holder,
          ]);
          raced = attempt();
          raced.catch(() => undefined);
          for (let tries = 0; ; tries++) {
            const waiting = await query<{ count: string | number }>(
              `SELECT COUNT(*) AS count FROM pg_locks
                WHERE locktype = 'advisory' AND classid = 0 AND objid = 1797 AND NOT granted`
            );
            if (Number(waiting.rows[0]?.count) > 0) break;
            if (tries > 200) throw new Error('attempt never waited on the admission lock');
            await Bun.sleep(10);
          }
        });
        if (!raced) throw new Error('attempt did not start');
        return raced;
      };
      const [holder, claim] = [await pending('issue-1'), await pending('issue-1')];
      await expect(
        racedBy(holder, () => store.claimPendingWorkflowRun(claim))
      ).rejects.toMatchObject({ name: 'WorkflowItemHeldError', holderRunId: holder });

      const [slotHolder, admit] = [await pending('issue-2'), await pending('issue-2')];
      expect(
        await racedBy(slotHolder, () =>
          store.admitPendingRun({
            resource: 'builds',
            capacity: 5,
            launch: {
              version: 2,
              run: {
                id: admit,
                workflow_name: 'build',
                codebase_id: CONFORMANCE_CODEBASE_ID,
                user_message: '',
                metadata: {},
              },
              execution: {
                cwd: '/conformance',
                conversationId: 'c',
                isolation: { kind: 'in-place' },
              },
            },
          })
        )
      ).toEqual({ kind: 'run', id: slotHolder, holds: 'item' });
    } finally {
      await harness.close();
    }
  });
  test('conversation reset rolls back all rows and events when a terminal insert fails', async () => {
    const harness = await makeOwnHarness();
    const { store, db } = harness;
    try {
      const paused = await store.createWorkflowRun({
        workflow_name: 'reset',
        user_message: 'test',
        origin: { conversationId: CONFORMANCE_CONVERSATION_ID },
      });
      await store.claimPendingWorkflowRun(paused.id);
      await pauseAtAttention(store, paused.id, { pauseId: 'first' });
      const failed = await store.createWorkflowRun({
        workflow_name: 'reset',
        user_message: 'test',
        origin: { parentConversationId: CONFORMANCE_CONVERSATION_ID },
      });
      await store.failWorkflowRun(failed.id, 'failed');
      const ids = [paused.id, failed.id];
      const before = await Promise.all(ids.map(id => store.getWorkflowRun(id)));
      const events = await Promise.all(ids.map(id => store.listWorkflowEvents(id)));
      const reports = harness.terminalReports();
      // Only the terminal INSERT fails; its preceding row update and projection reads succeed.
      await db.query(`ALTER TABLE remote_agent_workflow_events
        ADD CONSTRAINT reject_cancellation CHECK (event_type <> 'workflow_cancelled') NOT VALID`);
      await expect(
        store.cancelResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID)
      ).rejects.toThrow('Failed to cancel resumable runs for conversation');
      expect(await Promise.all(ids.map(id => store.getWorkflowRun(id)))).toEqual(before);
      expect(await Promise.all(ids.map(id => store.listWorkflowEvents(id)))).toEqual(events);
      expect(harness.terminalReports()).toEqual(reports);
    } finally {
      await harness.close();
    }
  });
});
