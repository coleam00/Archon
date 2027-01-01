/**
 * Conformance for the metric read on the SQL stores, run by the SQLite and PostgreSQL
 * integration tests. The store suite holds which records a named read returns; this holds what
 * the database sends for a whole named report, which filtering after the read would not change.
 */
import { expect, spyOn, test } from 'bun:test';
import { queryMetrics } from '@archon/workflows/metrics';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';

type Harness = WorkflowStoreHarness & { db: IDatabase };

export function describeSqlMetricRecordConformance(makeHarness: () => Promise<Harness>): void {
  test('a named metrics report loads no unrelated metric record payloads', async () => {
    const harness = await makeHarness();
    try {
      const { store, db } = harness;
      const complete = async (name: string, value: number, payload: string): Promise<void> => {
        const run = await store.createWorkflowRun({ workflow_name: 'count', user_message: '' });
        await store.persistWorkflowEvent({
          workflow_run_id: run.id,
          event_type: 'node_completed',
          step_name: 'count',
          data: {
            type: 'bash',
            structured_output: {
              metrics: [{ name, kind: 'count', unit: 'prs', value, subject: null }],
              payload,
            },
          },
        });
      };
      await complete('factory.merged', 3, 'payload-of-the-queried-metric');
      await complete('factory.opened', 5, 'payload-of-another-metric');

      const query = db.query.bind(db);
      const sent: unknown[] = [];
      const spy = spyOn(db, 'query').mockImplementation(async (sql, params) => {
        const result = await query(sql, params);
        sent.push(...result.rows);
        return result as never;
      });
      const day = 86_400_000;
      const report = await queryMetrics(store, {
        name: 'factory.merged',
        since: new Date(Date.now() - day),
        until: new Date(Date.now() + day),
      }).finally(() => spy.mockRestore());

      expect(report.refused).toEqual([]);
      expect(report.metrics.map(metric => [metric.name, metric.instruments[0]?.value])).toEqual([
        ['factory.merged', 3],
      ]);
      const rows = JSON.stringify(sent);
      // The queried metric's payload shows the spy sees what the report reads.
      expect(rows).toContain('payload-of-the-queried-metric');
      expect(rows).not.toContain('payload-of-another-metric');
    } finally {
      await harness.close();
    }
  });
}
