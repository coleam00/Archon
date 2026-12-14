/**
 * Conformance for the usage-history reads on the SQL stores, run by the SQLite and PostgreSQL
 * integration tests. PostgreSQL hands JSONB back decoded and SQLite hands text back as text,
 * so a stored JSON string holding record text must read as unreadable on both, never as the
 * record it spells.
 */
import { randomUUID } from 'node:crypto';
import { expect, test } from 'bun:test';
import { readRunUsageReport } from '@archon/workflows/run-usage-read';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';

type Harness = WorkflowStoreHarness & { db: IDatabase };

export function describeSqlUsageHistoryConformance(makeHarness: () => Promise<Harness>): void {
  test('a stored JSON string is an unreadable usage row on every read, not the record it spells', async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      const run = await store.createWorkflowRun({ workflow_name: 'usage', user_message: '' });
      await store.claimPendingWorkflowRun(run.id);
      await store.persistWorkflowEvent({
        workflow_run_id: run.id,
        event_type: 'node_completed',
        step_name: 'build',
        data: { cost_usd: 0.25 },
      });
      // The data is a JSON string whose text is a deferred usage record.
      await db.query(
        `INSERT INTO remote_agent_workflow_events (id, workflow_run_id, event_type, step_name, data)
         VALUES ($1, $2, 'node_deferred_usage', 'review', $3)`,
        [randomUUID(), run.id, JSON.stringify(JSON.stringify({ cost_usd: 0.25 }))]
      );

      const stored = await store.getWorkflowRun(run.id);
      if (!stored) throw new Error('missing run');
      const report = await readRunUsageReport(store, stored);
      expect(report.coverage.usd.gaps).toContainEqual({
        path: 'review',
        reason: 'record_unreadable',
      });
      expect(await store.getDagResumeSnapshot(run.id)).toMatchObject({
        costUsd: 0.25,
        costPartial: true,
      });
    } finally {
      await harness.close();
    }
  });
}
