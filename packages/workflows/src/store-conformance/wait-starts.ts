import { beforeEach, describe, expect, test } from 'bun:test';
import type { IWorkflowStore } from '../store';
import type { WorkflowWaitContext } from '../schemas/workflow-run';
import { CONFORMANCE_CODEBASE_ID, running, wait } from './fixtures';

export function describeWaitStartConformance(getStore: () => IWorkflowStore): void {
  describe('wait starts', () => {
    let store: IWorkflowStore;
    beforeEach(() => {
      store = getStore();
    });

    test('are listed for one kind and one project, over or not, a limit wait with its limit', async () => {
      const limited = await running(store, { codebase_id: CONFORMANCE_CODEBASE_ID });
      const elsewhere = await running(store);
      const timed = await running(store, { codebase_id: CONFORMANCE_CODEBASE_ID });
      const quota: Extract<WorkflowWaitContext, { kind: 'quota' }> = {
        owner: 'node',
        nodeId: 'implement',
        kind: 'quota',
        pauseId: 'limit-1',
        waitingSince: wait.waitingSince,
        resumeAt: wait.resumeAt,
      };
      for (const { id } of [limited, elsewhere])
        await store.pauseWorkflowRunForWait(id, quota, {
          kind: 'started',
          stepName: 'implement',
          limit: { provider: 'claude', limit_class: 'rate_limited' },
        });
      await store.pauseWorkflowRunForWait(timed.id, wait, { kind: 'started', stepName: 'wait' });
      // Over, and still listed.
      await store.cancelWorkflowRun(limited.id);
      const mine = [limited.id, elsewhere.id, timed.id];
      const listed = async (codebaseId?: string) =>
        (
          await store.listWaitStarts({
            kind: 'quota',
            ...(codebaseId === undefined ? {} : { codebaseId }),
          })
        ).filter(start => mine.includes(start.runId));
      expect((await listed()).map(start => start.runId).sort()).toEqual(
        [limited.id, elsewhere.id].sort()
      );
      expect(await listed(CONFORMANCE_CODEBASE_ID)).toEqual([
        {
          runId: limited.id,
          workflowName: limited.workflow_name,
          codebaseId: CONFORMANCE_CODEBASE_ID,
          startedAt: expect.any(String),
          data: {
            kind: 'quota',
            resume_at: quota.resumeAt,
            provider: 'claude',
            limit_class: 'rate_limited',
          },
        },
      ]);
    });
  });
}
