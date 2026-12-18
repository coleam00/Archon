import { mock } from 'bun:test';
import { newNodeInvocation, startNodeExecution, finishNodeExecution } from '../node-execution';
import { serializeNodeStateRecord } from '../node-record-serialization';
import { dagNodeSchema } from '../schemas';
import type { IWorkflowStore, PersistedNodeOutput } from '../store';
import type { WorkflowWaitContext, WorkflowRunStatus } from '../schemas';
import { createMockStore, mockWorkflowRun, type MockWorkflowStore } from './test-utils';

/**
 * A store whose wait pause is seen by later reads of the run, which the default static
 * mocks do not give.
 */
export function createEscalationStore(
  runId: string,
  onWaitPaused?: (wait: WorkflowWaitContext) => WorkflowWaitContext
): MockWorkflowStore & {
  getState: () => { status: WorkflowRunStatus; metadata: Record<string, unknown> };
} {
  const base = createMockStore();
  let status: WorkflowRunStatus = 'running';
  let metadata: Record<string, unknown> = {};
  return {
    ...base,
    getWorkflowRunStatus: mock<IWorkflowStore['getWorkflowRunStatus']>(async _id => status),
    getWorkflowRun: mock<IWorkflowStore['getWorkflowRun']>(async _id => ({
      ...mockWorkflowRun(runId),
      status,
      metadata,
    })),
    pauseWorkflowRunForWait: mock<NonNullable<IWorkflowStore['pauseWorkflowRunForWait']>>(
      async (_id, waitContext) => {
        status = 'paused';
        metadata = {
          ...metadata,
          wait: { ...(onWaitPaused?.(waitContext) ?? waitContext) },
        };
      }
    ),
    getState: () => ({ status, metadata }),
  };
}

export function seedPreviousLoopGroupPass(
  store: MockWorkflowStore,
  runId: string,
  groupId: string,
  iteration: number,
  outputs: ReadonlyMap<string, PersistedNodeOutput>
): void {
  const rows = [...outputs].map(([path, output]) => {
    const parsed = dagNodeSchema.parse({ id: path.split('.').pop(), bash: 'true' });
    if (parsed.kind !== 'exec') throw new Error('Expected exec');
    const record = startNodeExecution({
      runId,
      path,
      node: parsed,
      invocation: newNodeInvocation([{ groupId, iteration }]),
    });
    return {
      ...serializeNodeStateRecord(
        finishNodeExecution(
          record,
          { status: 'completed' },
          {
            output: { text: output.output },
          }
        )
      ),
      id: record.attempt.id,
      step_index: null,
      created_at: record.timing.startedAt,
    };
  });
  store.listEventsForRuns.mockResolvedValue(new Map([[runId, rows]]));
}
