import { mock } from 'bun:test';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { QueuedStart } from '@archon/core/workflows/waiting-start-read';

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
    waiters: [],
    items: null,
    queued: [],
  },
  holds: [],
  runHolds: [],
  usageLimit: null,
  itemsLimit: null,
} satisfies QueuedStart;

/** The receipt binding that made `QUEUED_START`, once a drain sent the start back to preparation. */
export const RETURNED_START = {
  receiptId: '22222222-2222-4222-8222-222222222222',
  bindingId: 'operator-start',
};

/**
 * `queueStart`, for a start a drain sent back to preparation: its request reads `withdrawn`, and
 * its receipt's binding is `binding`, still to be prepared unless that says otherwise.
 */
export function returnStart(host: WorkflowHost, binding: Record<string, unknown> = {}) {
  const { launch } = QUEUED_START.request;
  const { receiptId, bindingId } = RETURNED_START;
  const metadata = { resource_start: { receiptId, bindingId } };
  const queued = queueStart(host, {
    status: 'withdrawn',
    launch: { ...launch, run: { ...launch.run, metadata } },
  });
  const findStart = mock(async () => ({ receiptId, bindingId }));
  const getStartReceipt = mock(async () => ({
    id: receiptId,
    reason: null,
    damagedBindings: [],
    bindings: [
      {
        startId: launch.run.id,
        receiptId,
        bindingId,
        status: 'pending',
        intent: { launch: { workflowName: launch.run.workflow_name } },
        error: null,
        retry: null,
        requestId: null,
        ...binding,
      },
    ],
  }));
  Object.assign(host.deps.store, { findStart, getStartReceipt });
  return { ...queued, getStartReceipt };
}

/** Give `host` a store that holds no run for the start and answers its request, as `request` changes it. */
export function queueStart(host: WorkflowHost, request: Partial<QueuedStart['request']> = {}) {
  const { store } = host.deps;
  const getWorkflowRun = mock(async (): Promise<WorkflowRun | null> => null);
  const getResourceStartRequest = mock(async () => ({ ...QUEUED_START.request, ...request }));
  const listResourceSlots = mock(async () => [QUEUED_START.slot]);
  Object.assign(store, { getWorkflowRun, getResourceStartRequest, listResourceSlots });
  store.findStart = async () => null;
  store.listHeldStarts = async () => [];
  store.listHolds = async () => ({ holds: [], allows: [] });
  store.listUsageLimitedStarts = async () => [];
  store.listItemsLimitedStarts = async () => [];
  return { host, getWorkflowRun, getResourceStartRequest, listResourceSlots };
}
