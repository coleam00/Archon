// @archon-test-isolated
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import { describeWorkflowStoreConformance } from '@archon/workflows/store-conformance';
import type { NodeStateEventInput } from '@archon/workflows/store';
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
import { describeLinkedStartConformance } from './linked-starts.conformance-harness';
import { describeSqlItemAskStartConformance } from './item-ask-starts.conformance';
import { describeSqlItemAskConformance } from './item-asks.conformance';
import { describeSqlAttentionClaimConformance } from './attention-claims.conformance';
import { describeSqlAttentionObserverConformance } from './attention-observers.conformance';
import { describeSqlAttentionRuleConformance } from './attention-rules.conformance';
import { describeSqlClockRuleConformance } from './clock-rules.conformance';
import {
  describeSqlAttentionSequenceConformance,
  describeSqliteAttentionReadTablesConformance,
} from './attention-sequence.conformance';
import { describeSqlRunEventRetentionConformance } from './run-event-retention.conformance';
import { describeSqlUsageHistoryConformance } from './usage-history.conformance';
import { describeSqlMetricRecordConformance } from './metric-records.conformance';
import { describeSqlItemStopConformance } from './item-stops.conformance';
import { describeSqlItemStopPreservationConformance } from './item-stop-preservation.conformance';
import { describeSqlItemStopHandOffConformance } from './item-stop-handoff.conformance';
import { describeSqlRefusedRestartStopConformance } from './refused-restart-stops.conformance';
import { describeSqlFoldedRefusedStartConformance } from './folded-refused-starts.conformance';
import { describeSqlStartProjectConformance } from './start-project.conformance';
import { describeSqlDerivedItemStopConformance } from './item-derived-stops.conformance';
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
import { describeSqlItemEndConformance } from './item-ends.conformance';
import { describeSqlGuardedStartConformance } from './guarded-starts.conformance';
import { describeSqlStartLimitConformance } from './start-limits.conformance';
import { describeKeptMessageConformance } from './kept-messages.conformance';
import { describeRefusalStandingConformance } from './refused-starts.conformance';
import { describeReplacedStartConformance } from './replaced-starts.conformance';
import { describeSqlLaunchRecordConformance } from './launch-records.conformance';
import {
  describeSqlEventSignalCandidateConformance,
  waitingForEvent,
} from './event-signal-candidates.conformance';
import { listWorkflowEventSignalCandidates } from './workflow-run-waits';
import { describeSqlItemWaitConformance } from './item-waits.conformance';
import { describeSqlAdmissionOrderConformance } from './admission-order.conformance';
import { describeSqlAdmissionReportConformance } from './admission-reports.conformance';
import { describeEngineResumeCheckoutConformance } from '../workflows/engine-resume-checkout.conformance';
import { describeSqlChildItemRefusalConformance } from './child-item-refusal.conformance';
import { SqliteAdapter, sqliteDialect } from './adapters/sqlite';
import { rootLogger, setLogSink } from '@archon/paths';
import { readOpenRuns } from '../operations/open-work';

const trackTempRoot = trackTempRoots();

const makeHarness = async () => {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'workflow-store-conformance-')));
  const path = join(root, 'store.db');
  const db = new SqliteAdapter(path);
  const close = async () => {
    await db.close();
    await removeTempTree(root);
  };
  // Admission's lock on SQLite is the writer lock, which every write transaction takes at BEGIN.
  const holdAdmission = async () => {
    // A zero busy timeout keeps a read that wrongly waits on the lock in the adapter's async
    // backoff, so the event loop stays free to time it out.
    await db.query('PRAGMA busy_timeout = 0');
    const holder = new Database(path);
    holder.run('BEGIN IMMEDIATE');
    return {
      held: async () => holder.inTransaction,
      release: async () => {
        if (holder.inTransaction) holder.run('ROLLBACK');
        holder.close();
      },
    };
  };
  try {
    const harness = await makeSqlConformanceHarness(db, sqliteDialect, 'sqlite', close);
    return { ...harness, db, holdAdmission };
  } catch (error) {
    await close();
    throw error;
  }
};
describeWorkflowStoreConformance('SQLite', makeHarness);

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
describeSqlItemAskConformance(makeHarness);
describeSqlAttentionClaimConformance(makeHarness);
describeSqlAttentionObserverConformance(makeHarness);
describeSqlClockRuleConformance(makeHarness);
describeSqlAttentionRuleConformance(makeHarness);
describeSqlAttentionSequenceConformance(makeHarness);
describeSqliteAttentionReadTablesConformance(makeHarness);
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
describeSqlRunWriteFailureConformance(makeHarness);
describeSqlRunReadConformance(makeHarness);
describeSqlRunReadFailureConformance(makeHarness);
describeSqlNoItemFailureConformance(makeHarness);
describeSqlItemEndConformance(makeHarness);
describeSqlItemAskStartConformance(makeHarness);
describeSqlRunEventRetentionConformance(makeHarness);
describeSqlUsageHistoryConformance(makeHarness);
describeSqlMetricRecordConformance(makeHarness);
describeSqlGuardedStartConformance(makeHarness);
describeSqlStartLimitConformance(makeHarness);
describeRefusalStandingConformance(makeHarness);
describeReplacedStartConformance(makeHarness);
describeKeptMessageConformance(makeHarness);
describeSqlLaunchRecordConformance(makeHarness);
describeSqlEventSignalCandidateConformance(makeHarness);
describeSqlChildItemRefusalConformance(makeHarness);
describeSqlAdmissionOrderConformance(makeHarness);
describeSqlAdmissionReportConformance(makeHarness);
describeEngineResumeCheckoutConformance(makeHarness);

test('open work skips a newer invalid start time before the eligible limit', async () => {
  const harness = await makeHarness();
  const previousRootLevel = rootLogger.level;
  const logs: string[] = [];
  rootLogger.level = 'error';
  try {
    const healthy = await harness.store.createWorkflowRun({
      workflow_name: 'healthy',
      user_message: '',
    });
    const malformed = await harness.store.createWorkflowRun({
      workflow_name: 'malformed',
      user_message: '',
    });
    await harness.store.failWorkflowRun(healthy.id, 'failed');
    await harness.store.failWorkflowRun(malformed.id, 'failed');
    await harness.db.query('UPDATE remote_agent_workflow_runs SET started_at = $1 WHERE id = $2', [
      '9999-invalid-private-time',
      malformed.id,
    ]);
    setLogSink(line => logs.push(line));
    const runs = await readOpenRuns(harness.store, { limit: 1 });
    expect(runs.map(run => run.id)).toEqual([healthy.id]);
    expect(runs[0]?.started_at.toISOString()).toBe(healthy.started_at.toISOString());
    // The run list reports it instead, in the place its stored text gives it.
    const listed = await harness.store.listRuns({ limit: 10 });
    expect(listed.map(({ position }) => position.id)).toEqual([malformed.id, healthy.id]);
    expect(listed[0]?.run).toMatchObject({ reason: 'run_unreadable', runId: malformed.id });
    expect(await harness.store.listRuns({ after: listed[0]?.position, limit: 10 })).toHaveLength(1);
    expect(logs.map(line => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        msg: 'attention_run_normalization_failed',
        workflowRunId: malformed.id,
      })
    );
    expect(logs.join('')).not.toContain('9999-invalid-private-time');
  } finally {
    setLogSink(undefined);
    rootLogger.level = previousRootLevel;
    await harness.close();
  }
});

// SQLite only: JSONB holds no malformed text.
test('malformed run metadata or event data is skipped by the event signal scan, beside a healthy candidate', async () => {
  const harness = await makeHarness();
  try {
    const { store, db } = harness;
    const now = new Date();
    const badMetadata = await waitingForEvent(store, now);
    const badEvent = await waitingForEvent(store, now);
    const healthy = await waitingForEvent(store, now);
    await db.query("UPDATE remote_agent_workflow_runs SET metadata = '{' WHERE id = $1", [
      badMetadata.id,
    ]);
    // This index reads every completed node's data as JSON, so today it refuses the malformed
    // row that a database written before the index can hold.
    await db.query('DROP INDEX idx_workflow_events_metrics');
    await db.query(
      `UPDATE remote_agent_workflow_events SET data = '{'
       WHERE workflow_run_id = $1 AND event_type = 'node_completed'`,
      [badEvent.id]
    );
    const candidates = await listWorkflowEventSignalCandidates('checks.complete', now);
    expect(candidates.map(({ runId }) => runId)).toEqual([healthy.id]);
  } finally {
    await harness.close();
  }
});

test('a cancel node whose terminal event is refused rolls back the status, the cancelling node and the completion together', async () => {
  const harness = await makeHarness();
  try {
    const { store, db } = harness;
    const run = await store.createWorkflowRun({ workflow_name: 'refused', user_message: '' });
    expect((await store.claimPendingWorkflowRun(run.id))?.status).toBe('running');
    const nodeEvent: NodeStateEventInput = {
      workflow_run_id: run.id,
      event_type: 'node_completed',
      step_name: 'stop',
      data: { node_output: '' },
    };
    const cancel = () =>
      store.cancelWorkflowRun(
        run.id,
        { step_name: 'stop', reason: 'rejected on purpose', cancel_reason: 'halt_node' },
        { nodeEvent }
      );
    await db.query(
      `CREATE TRIGGER refuse_cancelled BEFORE INSERT ON remote_agent_workflow_events
       WHEN NEW.event_type = 'workflow_cancelled'
       BEGIN SELECT RAISE(ABORT, 'terminal event refused'); END`,
      []
    );
    await expect(cancel()).rejects.toThrow('terminal event refused');
    const after = await store.getWorkflowRun(run.id);
    expect(after?.status).toBe('running');
    expect(after?.metadata).not.toHaveProperty('cancelled_by_node');
    expect((await store.listWorkflowEvents(run.id)).map(event => event.event_type)).not.toContain(
      'node_completed'
    );
    // The same cancel, once the terminal event is accepted, commits the completion it rolled back.
    await db.query('DROP TRIGGER refuse_cancelled', []);
    expect(await cancel()).toEqual({ cancelled: true, nodeEvent });
    expect((await store.listWorkflowEvents(run.id)).map(event => event.event_type)).toEqual([
      'node_completed',
      'workflow_cancelled',
    ]);
  } finally {
    await harness.close();
  }
});

test.each(['nested-workflow', null])(
  'parent deletion preserves child provenance after metadata erasure attempts (node: %s)',
  async marker => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const parent = await store.createWorkflowRun({ workflow_name: 'parent', user_message: '' });
      const child = await store.createWorkflowRun({
        workflow_name: 'child',
        user_message: '',
        parent_run_id: parent.id,
        metadata: marker === null ? {} : { parent_node_id: marker },
      });
      await store.claimPendingWorkflowRun(child.id);
      await store.updateWorkflowRun(child.id, { metadata: { parent_node_id: null } });
      expect(
        await store.updateWorkflowRunMetadataIfRunning(child.id, { parent_node_id: 'replacement' })
      ).toBe(true);
      // A parent is deleted only once its sub-runs have ended.
      await store.completeWorkflowRun(child.id, { duration_ms: 1 });
      await store.cancelWorkflowRun(parent.id);
      const old = new Date(Date.now() - 10 * 86_400_000);
      await harness.backdate(parent.id, {
        started_at: old,
        active_phase_started_at: old,
        completed_at: old,
      });
      // The child ended just now, so the sweep keeps it.
      expect(
        (await store.deleteOldWorkflowRuns(7, { limit: 100 })).runs.map(run => run.id)
      ).toEqual([parent.id]);
      const surviving = await store.getWorkflowRun(child.id);
      expect(surviving?.parent_run_id).toBeNull();
      expect(surviving?.metadata).toHaveProperty('parent_node_id', marker);
    } finally {
      await harness.close();
    }
  }
);

test('a shipped row upgrades, resumes and remains readable after reopen', async () => {
  const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'workflow-clock-upgrade-')));
  const path = join(root, 'store.db');
  let db = new SqliteAdapter(path);
  // A shipped database has no attention triggers, and the update trigger names every column.
  const attentionTriggers = ['insert', 'delete', 'update'].map(
    event => `archon_attention_remote_agent_workflow_runs_${event}`
  );
  for (const trigger of attentionTriggers) await db.query(`DROP TRIGGER ${trigger}`);
  // SQLite, unlike PostgreSQL, refuses to drop a column an index reads.
  await db.query('DROP INDEX idx_workflow_runs_ended');
  await db.query('DROP INDEX idx_workflow_runs_ended_failed');
  await db.query('DROP INDEX idx_workflow_runs_ended_named');
  await db.query('ALTER TABLE remote_agent_workflow_runs DROP COLUMN active_phase_started_at');
  await db.query(
    "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ('legacy-clock', 'test', 'legacy-clock')"
  );
  await db.query(
    "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, started_at, status) VALUES ('legacy-clock', 'legacy-clock', 'legacy', '', '2020-01-01 00:00:00', 'failed')"
  );
  await db.close();
  db = new SqliteAdapter(path);
  const harness = await makeSqlConformanceHarness(db, sqliteDialect, 'sqlite', async () =>
    db.close()
  );
  try {
    // The reopen converges the triggers again, over the columns the upgrade added back.
    const { rows: restored } = await db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'remote_agent_workflow_runs' AND name LIKE 'archon_attention_%' ORDER BY name"
    );
    expect(restored.map(row => row.name)).toEqual([...attentionTriggers].sort());
    expect(
      (await harness.store.getWorkflowRun('legacy-clock'))?.active_phase_started_at
    ).toBeNull();
    await db.query(
      "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message) VALUES ('old-writer-clock', 'legacy-clock', 'legacy', '')"
    );
    expect(
      (await harness.store.getWorkflowRun('old-writer-clock'))?.active_phase_started_at
    ).toBeNull();
    const resumed = await harness.store.resumeWorkflowRun('legacy-clock');
    expect(resumed.started_at).toEqual(new Date('2020-01-01T00:00:00.000Z'));
    expect(resumed.active_phase_started_at).toBeInstanceOf(Date);
    await db.close();
    db = new SqliteAdapter(path);
    const row = (
      await db.query<{ started_at: string; active_phase_started_at: string }>(
        "SELECT started_at, active_phase_started_at FROM remote_agent_workflow_runs WHERE id = 'legacy-clock'"
      )
    ).rows[0];
    if (!row) throw new Error('Missing upgraded row');
    expect(new Date(row.started_at.replace(' ', 'T') + 'Z')).toEqual(resumed.started_at);
    expect(row.active_phase_started_at).not.toBeNull();
  } finally {
    await harness.close();
  }
});
