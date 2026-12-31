/**
 * Conformance for the runs an event can signal on the SQL stores, run by the SQLite and
 * PostgreSQL integration tests: the runs still waiting for that event, each with the typed
 * outputs it recorded. A run asked to stop is none, so it cannot keep another run waiting on
 * the same pull request from being signaled.
 */
import { expect, test } from 'bun:test';
import type { WorkflowEventWaitContext } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';
import { listWorkflowEventSignalCandidates } from './workflow-run-waits';

const PULL_REQUEST = { repo: { host: 'github.com', path: 'example/repo' }, number: 42 };
const PULL_REQUEST_OUTPUT = { output_type: 'pull-request', structured_output: PULL_REQUEST };

/** A run that recorded `outputs`, one per completed node, then paused for an event at `now`. */
export async function waitingForEvent(
  store: IWorkflowStore,
  now: Date,
  {
    event = 'checks.complete',
    dueInMs = 3_600_000,
    outputs = [PULL_REQUEST_OUTPUT],
  }: { event?: string; dueInMs?: number; outputs?: Record<string, unknown>[] } = {}
): Promise<{ id: string; wait: WorkflowEventWaitContext }> {
  const { id } = await store.createWorkflowRun({ workflow_name: 'deliver', user_message: '' });
  await store.claimPendingWorkflowRun(id);
  for (const [index, data] of outputs.entries())
    await store.persistWorkflowEvent({
      workflow_run_id: id,
      event_type: 'node_completed',
      step_name: `output-${String(index)}`,
      data,
    });
  const wait: WorkflowEventWaitContext = {
    owner: 'node',
    nodeId: 'await-checks',
    kind: 'event',
    event,
    pauseId: `checks-${id}`,
    waitingSince: now.toISOString(),
    resumeAt: new Date(now.getTime() + dueInMs).toISOString(),
  };
  await store.pauseWorkflowRunForWait(id, wait, { kind: 'started', stepName: wait.nodeId });
  return { id, wait };
}

export function describeSqlEventSignalCandidateConformance(
  makeHarness: () => Promise<WorkflowStoreHarness & { db: IDatabase }>
): void {
  test('an event signals only runs still waiting for it, with each output they recorded', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const now = new Date();
      const report = { output_type: 'report', structured_output: { passed: true, notes: ['a'] } };
      const { id, wait } = await waitingForEvent(store, now, {
        outputs: [
          PULL_REQUEST_OUTPUT,
          report,
          { output_type: '', structured_output: PULL_REQUEST },
          { structured_output: PULL_REQUEST },
          { output_type: 'pull-request' },
          { output_type: 'pull-request', structured_output: null },
        ],
      });
      const signaled = await waitingForEvent(store, now);
      expect(await store.signalWorkflowWait(signaled.id, signaled.wait)).toEqual({
        signaled: true,
      });
      await waitingForEvent(store, now, { event: 'deploy.complete' });
      await waitingForEvent(store, now, { dueInMs: -1000 });

      const candidates = await listWorkflowEventSignalCandidates('checks.complete', now);
      expect(candidates.sort((a, b) => a.outputType.localeCompare(b.outputType))).toEqual([
        { runId: id, wait, outputType: 'pull-request', structuredOutput: PULL_REQUEST },
        { runId: id, wait, outputType: 'report', structuredOutput: report.structured_output },
      ]);
    } finally {
      await harness.close();
    }
  });

  test('a run asked to stop is no signal candidate beside another waiting on the same pull request', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const now = new Date();
      const candidates = async (): Promise<string[]> =>
        (await listWorkflowEventSignalCandidates('checks.complete', now)).map(({ runId }) => runId);
      const stopping = (await waitingForEvent(store, now)).id;
      const replacement = (await waitingForEvent(store, now)).id;
      expect((await candidates()).sort()).toEqual([stopping, replacement].sort());

      await store.requestRunStop(stopping, { at: now.toISOString(), by: null });

      expect(await candidates()).toEqual([replacement]);
    } finally {
      await harness.close();
    }
  });
}
