/**
 * The joined run reads on both SQL stores: how a run's stored ending is read, and item naming: a run carries the key of the item
 * its own `item_id` names, and that item's title once one is recorded; a run on no item,
 * including a `workflow:` sub-run of a run on one, carries neither. Called from each backend's conformance test with its harness factory,
 * after `makeSqlConformanceHarness` has routed the store to that backend's database.
 */
import { expect, spyOn, test } from 'bun:test';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import {
  CONFORMANCE_CODEBASE_ID,
  type WorkflowStoreHarness,
} from '@archon/workflows/store-conformance';
import { namedOutcomeOf, runSaysFailed } from '@archon/workflows/run-ended-list';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IDatabase } from './adapters/types';

export function describeRunItemListingConformance(
  makeHarness: () => Promise<WorkflowStoreHarness & { db: IDatabase }>
): void {
  test('the ended-run list reads every stored ending by the one rule, older rows included', async () => {
    const harness = await makeHarness();
    try {
      const { db, store } = harness;
      // Every combination a row can hold. An older binary wrote `outcome` alone, and wrote it on
      // runs that then did not complete.
      const endings = (['completed', 'failed', 'cancelled', 'running'] as const).flatMap(status =>
        ([null, 'succeeded', 'failed'] as const).flatMap(outcome =>
          [null, 'succeeded', 'failed', 'replan'].map(completed_outcome => ({
            status,
            outcome,
            completed_outcome,
          }))
        )
      );
      const rows: Pick<WorkflowRun, 'id' | 'status' | 'outcome' | 'completed_outcome'>[] = [];
      for (const ending of endings) {
        const { id } = await store.createWorkflowRun({ workflow_name: 'build', user_message: '' });
        await db.query(
          'UPDATE remote_agent_workflow_runs SET status = $1, outcome = $2, completed_outcome = $3 WHERE id = $4',
          [ending.status, ending.outcome, ending.completed_outcome, id]
        );
        rows.push({ id, ...ending });
      }
      const listed = async (ending: Parameters<typeof store.listEndedRuns>[0]['ending']) => {
        const read = await store.listEndedRuns({ since: new Date(0), limit: 100, ending });
        return { ids: splitAttentionRead(read.runs).values.map(run => run.id), ...read };
      };
      const matching = (keep: (row: (typeof rows)[number]) => boolean): string[] =>
        rows.filter(keep).map(row => row.id);

      const failed = await listed({ kind: 'failed' });
      expect(failed.ids.sort()).toEqual(matching(runSaysFailed).sort());
      for (const outcome of ['succeeded', 'failed', 'replan']) {
        const named = matching(row => namedOutcomeOf(row) === outcome);
        expect((await listed({ kind: 'named', outcome })).ids).toEqual(named);
        expect(failed.namedOutcomes).toContainEqual({ outcome, runs: named.length });
      }

      // The status filter of the dashboard list keeps its own meaning: the status alone.
      const { listDashboardRuns } = await import('./workflow-run-lists');
      const byStatus = await listDashboardRuns({ status: 'failed', limit: 100 });
      expect(byStatus.runs.map(run => run.id).sort()).toEqual(
        matching(row => row.status === 'failed').sort()
      );

      // A row that cannot be read is reported in the list and stays in its total.
      const [unreadable = ''] = failed.ids;
      await db.query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [
        JSON.stringify({ conversationId: 7 }),
        unreadable,
      ]);
      const degraded = await listed({ kind: 'failed' });
      expect(degraded.total).toBe(failed.total);
      expect(splitAttentionRead(degraded.runs).degraded.map(row => row.runId)).toEqual([
        unreadable,
      ]);
    } finally {
      await harness.close();
    }
  });

  test('the run list reports a run it cannot read in its place, and pages past it', async () => {
    const harness = await makeHarness();
    try {
      const { db, store } = harness;
      const ids: string[] = [];
      for (let minute = 0; minute < 4; minute++) {
        const { id } = await store.createWorkflowRun({ workflow_name: 'build', user_message: '' });
        await harness.backdate(id, { started_at: new Date(Date.UTC(2026, 11, 1, 10, minute)) });
        ids.unshift(id);
      }
      const [newest = '', badStatus = '', badOrigin = '', oldest = ''] = ids;
      await db.query('UPDATE remote_agent_workflow_runs SET status = $1 WHERE id = $2', [
        'from-later',
        badStatus,
      ]);
      await db.query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [
        JSON.stringify({ conversationId: 7 }),
        badOrigin,
      ]);
      const first = await store.listRuns({ limit: 2 });
      const second = await store.listRuns({ after: first[1]?.position, limit: 2 });
      const listed = [...first, ...second];
      expect(listed.map(({ position }) => position.id)).toEqual(ids);
      const { values, degraded } = splitAttentionRead(listed.map(({ run }) => run));
      expect(values.map(run => run.id)).toEqual([newest, oldest]);
      expect(degraded.map(({ runId }) => runId)).toEqual([badStatus, badOrigin]);
      // A status this build does not know counts as a run and as no status.
      expect(await store.countRuns({})).toMatchObject({ all: 4, pending: 3 });
    } finally {
      await harness.close();
    }
  });

  test("joined run reads name a run's own item, and a sub-run of it names none", async () => {
    const harness = await makeHarness();
    try {
      const { db, store } = harness;
      const inserted = await db.query<{ id: string }>(
        "INSERT INTO remote_agent_items (project_key, key) VALUES ('acme/web', 'acme/web#7') RETURNING id"
      );
      const itemId = inserted.rows[0]?.id ?? '';
      const onItem = await store.createWorkflowRun({ workflow_name: 'review', user_message: '' });
      const child = await store.createWorkflowRun({
        workflow_name: 'assist',
        user_message: '',
        parent_run_id: onItem.id,
      });
      await db.query('UPDATE remote_agent_workflow_runs SET item_id = $1 WHERE id = $2', [
        itemId,
        onItem.id,
      ]);

      const untitled = (await store.listWorkflowRuns()).runs;
      expect(untitled.find(run => run.id === onItem.id)).toMatchObject({
        item_key: 'acme/web#7',
        item_title: null,
      });

      await store.recordItemTitle({
        projectKey: 'acme/web',
        key: 'acme/web#7',
        title: '#7 Version history',
      });
      const listed = (await store.listWorkflowRuns()).runs;
      expect(listed.find(run => run.id === onItem.id)).toMatchObject({
        item_key: 'acme/web#7',
        item_title: '#7 Version history',
      });
      expect(listed.find(run => run.id === child.id)).toMatchObject({
        item_key: null,
        item_title: null,
      });
      for (const search of ['ACME/web#7', 'VERSION history']) {
        const found = await store.listWorkflowRuns({ search });
        expect(found.runs.map(run => run.id)).toEqual([onItem.id]);
        expect([found.total, found.counts.all]).toEqual([1, 1]);
      }

      // The paused-run read the attention queue uses joins the item the same way.
      for (const id of [onItem.id, child.id]) {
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
      const { listAttentionQueueRows } = await import('./workflow-run-lists');
      const paused = splitAttentionRead(await listAttentionQueueRows()).values;
      expect(paused.find(run => run.id === onItem.id)).toMatchObject({
        item_key: 'acme/web#7',
        item_title: '#7 Version history',
      });
      expect(paused.find(run => run.id === child.id)).toMatchObject({
        item_key: null,
        item_title: null,
      });
    } finally {
      await harness.close();
    }
  });

  test('a list of runs on many items makes as many queries as one of runs on one item', async () => {
    const harness = await makeHarness();
    try {
      const { db, store } = harness;
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: '/conformance', storage_key: null },
        ''
      );
      const failedOn = async (key: string): Promise<void> => {
        const { id } = await store.createWorkflowRun({
          workflow_name: 'build',
          user_message: '',
          codebase_id: CONFORMANCE_CODEBASE_ID,
          item_key: key,
        });
        await store.failWorkflowRun(id, 'broke');
        const change = `https://forge.test/o/r/pull/${key}`;
        await store.recordItemChange({ projectKey, key, change, number: 1, fromRun: null });
      };
      const queriesOf = async (read: () => Promise<unknown>): Promise<number> => {
        const query = spyOn(db, 'query');
        try {
          await read();
          return query.mock.calls.length;
        } finally {
          query.mockRestore();
        }
      };
      const listed = () => store.listRuns({ limit: 50 });
      const ended = () =>
        store.listEndedRuns({ since: new Date(0), limit: 50, ending: { kind: 'failed' } });

      await failedOn('one');
      const onOneItem = [await queriesOf(listed), await queriesOf(ended)];
      expect(Math.min(...onOneItem)).toBeGreaterThan(0);
      for (const key of ['two', 'three', 'four']) await failedOn(key);
      const { values } = splitAttentionRead((await listed()).map(({ run }) => run));
      expect(values.map(run => run.item_pull_request?.number)).toEqual([1, 1, 1, 1]);
      expect([await queriesOf(listed), await queriesOf(ended)]).toEqual(onOneItem);
    } finally {
      await harness.close();
    }
  });
}
