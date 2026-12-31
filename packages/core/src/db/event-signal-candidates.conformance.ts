/**
 * Conformance for the runs an event can signal on the SQL stores, run by the SQLite and
 * PostgreSQL integration tests: a run asked to stop is none, so it cannot keep another run
 * waiting on the same pull request from being signaled.
 */
import { expect, test } from 'bun:test';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';
import { listWorkflowEventSignalCandidates } from './workflow-run-waits';

export function describeSqlEventSignalCandidateConformance(
  makeHarness: () => Promise<WorkflowStoreHarness & { db: IDatabase }>
): void {
  test('a run asked to stop is no signal candidate beside another waiting on the same pull request', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const pullRequest = { repo: { host: 'github.com', path: 'example/repo' }, number: 42 };
      const now = new Date();
      const waiting = async (): Promise<string> => {
        const run = await store.createWorkflowRun({ workflow_name: 'deliver', user_message: '' });
        await store.claimPendingWorkflowRun(run.id);
        await store.persistWorkflowEvent({
          workflow_run_id: run.id,
          event_type: 'node_completed',
          step_name: 'pr',
          data: { output_type: 'pull-request', structured_output: pullRequest },
        });
        await store.pauseWorkflowRunForWait(
          run.id,
          {
            owner: 'node',
            nodeId: 'await-checks',
            kind: 'event',
            event: 'checks.complete',
            pauseId: `checks-${run.id}`,
            waitingSince: now.toISOString(),
            resumeAt: new Date(now.getTime() + 3_600_000).toISOString(),
          },
          { kind: 'started', stepName: 'await-checks' }
        );
        return run.id;
      };
      const candidates = async (): Promise<string[]> =>
        (await listWorkflowEventSignalCandidates('checks.complete', now)).map(({ runId }) => runId);
      const [stopping, replacement] = [await waiting(), await waiting()];
      expect((await candidates()).sort()).toEqual([stopping, replacement].sort());

      await store.requestRunStop(stopping, { at: now.toISOString(), by: null });

      expect(await candidates()).toEqual([replacement]);
    } finally {
      await harness.close();
    }
  });
}
