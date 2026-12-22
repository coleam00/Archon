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
