import { mock } from 'bun:test';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { QueuedStart } from '../commands/queued-start-text';

/** A start queued behind the one run that holds its full resource. */
export const QUEUED_START = {
  request: {
    id: '11111111-1111-4111-8111-111111111111',
    resource: 'plan-slot',
    hostId: 'host',
    overlap: 'queue',
    status: 'queued',
    runStatus: null,
    blocker: { kind: 'run', id: 'holder' },
    blockerRunStatus: 'running',
    launch: {
      version: 2,
      run: {
        id: '11111111-1111-4111-8111-111111111111',
        workflow_name: 'plan',
        codebase_id: 'project',
        user_message: '',
        metadata: {},
        working_path: '/checkout',
      },
      execution: { cwd: '/checkout', conversationId: 'c', isolation: { kind: 'in-place' } },
    },
  },
  slot: {
    resource: 'plan-slot',
    limit: 1,
    source: 'start',
    holders: [{ runId: 'holder', workflowName: 'plan' }],
    queued: [],
  },
  holds: [],
  runHolds: [],
} satisfies QueuedStart;

/** Give `host` a store that holds no run for the start and answers its request, as `request` changes it. */
export function queueStart(host: WorkflowHost, request: Partial<QueuedStart['request']> = {}) {
  const { store } = host.deps;
  const getWorkflowRun = mock(async (): Promise<WorkflowRun | null> => null);
  const getResourceStartRequest = mock(async () => ({ ...QUEUED_START.request, ...request }));
  const listResourceSlots = mock(async () => [QUEUED_START.slot]);
  Object.assign(store, { getWorkflowRun, getResourceStartRequest, listResourceSlots });
  store.listHeldStarts = async () => [];
  store.listHolds = async () => ({ holds: [], allows: [] });
  return { host, getWorkflowRun, getResourceStartRequest, listResourceSlots };
}
