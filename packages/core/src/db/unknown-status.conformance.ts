import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  type WorkflowStoreHarness,
} from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';
import { WorkflowStatusReadError } from './workflow-run-status';

/** A stored run status this version does not know, met by a call that locks or moves the run. */
export function describeSqlUnknownStatusConformance(
  makeHarness: () => Promise<WorkflowStoreHarness & { db: IDatabase }>
): void {
  test.each(['direct', 'parent'] as const)(
    'partial status reads validate %s runs',
    async association => {
      const harness = await makeHarness();
      try {
        const { db, store } = harness;
        const { listConversationDetachBlockers } = await import('./workflow-run-reads');
        const { lockedRunRow } = await import('./workflow-run-shared');
        const run = await store.createWorkflowRun({
          workflow_name: 'partial-status-read',
          user_message: '',
          origin:
            association === 'direct'
              ? { conversationId: CONFORMANCE_CONVERSATION_ID }
              : { parentConversationId: CONFORMANCE_CONVERSATION_ID },
          metadata: { keep: 'value' },
        });
        const locked = (id: string) => db.withTransaction(query => lockedRunRow(query, id));
        const blockers = (id: string) =>
          db.withTransaction(query => listConversationDetachBlockers(query, id));
        const writes = (id: string) => [
          { write: () => store.setToolCallAttention(id, 'stream', []), unchanged: false },
          {
            write: () =>
              store.answerAttentionWait(id, {
                pauseId: 'ask',
                answer: { decision: 'proceed', text: '' },
                answeredVia: 'cli',
                answeredAt: '2026-01-01T00:05:00.000Z',
              }),
            unchanged: { answered: false as const },
          },
          {
            write: () =>
              store.labelAttentionWait(id, {
                pauseId: 'ask',
                set: { priority: 'high' },
                unset: [],
                via: 'cli',
              }),
            unchanged: { labeled: false as const },
          },
        ];
        const missing = randomUUID();
        expect(await locked(missing)).toBeUndefined();
        expect(await blockers(missing)).toEqual([]);
        for (const { write, unchanged } of writes(missing)) {
          expect(await write()).toEqual(unchanged);
        }
        expect(await locked(run.id)).toMatchObject({ status: 'pending' });
        expect(await blockers(CONFORMANCE_CONVERSATION_ID)).toEqual([
          { id: run.id, status: 'pending' },
        ]);
        const status = 'unexpected';
        await db.query('UPDATE remote_agent_workflow_runs SET status = $1 WHERE id = $2', [
          status,
          run.id,
        ]);
        for (const read of [
          () => locked(run.id),
          () => blockers(CONFORMANCE_CONVERSATION_ID),
          ...writes(run.id).map(({ write }) => write),
        ]) {
          const result = read();
          await expect(result).rejects.toBeInstanceOf(WorkflowStatusReadError);
          await expect(result).rejects.toMatchObject({
            workflowRunId: run.id,
            storedStatus: status,
            message: `Unsupported workflow run status for run ${run.id}: ${JSON.stringify(status)}`,
          });
        }
      } finally {
        await harness.close();
      }
    }
  );
  test('every call that reads or moves a run refuses an unknown status by type and writes nothing', async () => {
    const harness = await makeHarness();
    try {
      const { db, store } = harness;
      const origin = await store.createWorkflowRun({ workflow_name: 'older', user_message: '' });
      const run = await store.createWorkflowRun({
        workflow_name: 'newer',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        parent_run_id: origin.id,
        adopted_from_run_id: origin.id,
      });
      const child = await store.createWorkflowRun({
        workflow_name: 'newer-child',
        user_message: '',
        parent_run_id: run.id,
      });
      await store.claimPendingWorkflowRun(run.id);
      const status = 'newer';
      await db.query('UPDATE remote_agent_workflow_runs SET status = $1 WHERE id = $2', [
        status,
        run.id,
      ]);
      const at = '2026-01-01T00:00:00.000Z';
      const wait = {
        owner: 'node' as const,
        nodeId: 'wait',
        kind: 'time' as const,
        waitingSince: '2026-01-01T00:00:00.000Z',
        resumeAt: '2026-01-02T00:00:00.000Z',
      };
      const calls: Record<string, () => Promise<unknown>> = {
        read: () => store.getWorkflowRun(run.id),
        readSeveral: () => store.getWorkflowRunsByIds([run.id, child.id]),
        readParents: () => store.getRunAncestry(child.id),
        readChildren: () => store.findChildRuns(origin.id),
        readAdopters: () => store.findAdoptingRuns(origin.id),
        readByPrefix: () =>
          store.findWorkflowRunsByIdPrefix(run.id.slice(0, 8), CONFORMANCE_CODEBASE_ID),
        answer: () =>
          store.answerAttentionWait(run.id, {
            pauseId: 'ask',
            answer: { decision: 'proceed', text: '' },
            answeredVia: 'cli',
            answeredAt: '2026-01-01T00:05:00.000Z',
          }),
        fail: () => store.failWorkflowRun(run.id, 'boom'),
        cancel: () => store.cancelWorkflowRun(run.id),
        cancelFanOut: () => store.cancelFanOutRun(run.id, 'fan_out_orphan'),
        requestStop: () => store.requestRunStop(run.id, { at, by: null }),
        requestPause: () =>
          store.requestOperatorPause(run.id, {
            at,
            via: 'cli',
            by: null,
            byProof: null,
            fromRun: null,
          }),
        pauseForOperator: () => store.pauseWorkflowRunForOperator(run.id, null),
        pauseForWait: () =>
          store.pauseWorkflowRunForWait(run.id, wait, { kind: 'started', stepName: 'wait' }),
        resume: () => store.resumeWorkflowRun(run.id),
        recoverFanOut: () => store.recoverCancelledFanOutRun(run.id),
        complete: () => store.completeWorkflowRun(run.id, { duration_ms: 1 }),
        completeWithMetadata: () =>
          store.completeWorkflowRun(run.id, { duration_ms: 1 }, { extra: true }),
      };
      const snapshot = async () => ({
        rows: (await db.query('SELECT * FROM remote_agent_workflow_runs ORDER BY id')).rows,
        events: await store.listWorkflowEvents(run.id),
        reports: harness.terminalReports(),
      });
      const before = await snapshot();
      for (const [name, call] of Object.entries(calls)) {
        const error = await call().catch((e: unknown) => e);
        expect([name, error instanceof WorkflowStatusReadError]).toEqual([name, true]);
        expect(error).toMatchObject({ workflowRunId: run.id, storedStatus: status });
        expect(await snapshot()).toEqual(before);
      }
    } finally {
      await harness.close();
    }
  });
}
