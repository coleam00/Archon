/**
 * Plain run, event and conversation fixtures for the workflow-run route tests. They hold no
 * mocks, so they live apart from the harness that registers them.
 */
import type { DashboardWorkflowRun } from '@archon/core/db/workflows';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { MockWorkflowEvent, MockWorkflowRun } from './api-workflow-runs-harness';

/**
 * A directory that exists, for a run's worktree: a resume refuses a run whose working path is
 * gone. Execution is mocked in these suites, so nothing writes to it.
 */
export const TEST_WORKTREE = import.meta.dir;

export const NOW = new Date().toISOString();
export const NOW_DATE = new Date(NOW);

export const MOCK_RUNNING_RUN = {
  origin: { conversationId: 'conv-uuid-1' },
  id: 'run-uuid-1',
  workflow_name: 'deploy',
  conversation_id: 'conv-uuid-1',
  parent_conversation_id: null,
  codebase_id: 'cb-uuid-1',
  status: 'running',
  outcome: null,
  completed_outcome: null,
  user_message: 'Deploy to staging',
  active_phase_started_at: null,
  started_at: NOW_DATE,
  completed_at: null,
  metadata: {},
  working_path: TEST_WORKTREE,
  last_activity_at: NOW_DATE,
  user_id: null,
  parent_run_id: null,
  adopted_from_run_id: null,
  output_root: null,
  checkout_baseline: null,
  files_retired_at: null,
  item_id: null,
} satisfies MockWorkflowRun;

export const MOCK_COMPLETED_RUN = {
  ...MOCK_RUNNING_RUN,
  id: 'run-uuid-2',
  status: 'completed',
  outcome: 'failed',
  completed_at: NOW_DATE,
} satisfies MockWorkflowRun;

export const MOCK_FAILED_RUN: MockWorkflowRun = {
  ...MOCK_RUNNING_RUN,
  id: 'run-uuid-4',
  status: 'failed',
  outcome: 'succeeded',
  completed_at: NOW_DATE,
};

export const MOCK_PENDING_RUN: MockWorkflowRun = {
  ...MOCK_RUNNING_RUN,
  id: 'run-uuid-3',
  status: 'pending',
};

export function makeDashboardWorkflowRun(run: WorkflowRun): DashboardWorkflowRun {
  return {
    ...run,
    codebase_name: null,
    item_key: null,
    item_title: null,
    start_origin: null,
    platform_type: null,
    worker_platform_id: null,
    parent_platform_id: null,
    active_nodes: [],
    queued_nodes: [],
    current_step_name: null,
    total_steps: null,
    current_step_status: null,
    agents_completed: null,
    agents_failed: null,
    agents_total: null,
  };
}

export const MOCK_EVENTS: MockWorkflowEvent[] = [
  {
    id: 'evt-1',
    workflow_run_id: 'run-uuid-1',
    event_type: 'step_started',
    step_index: 0,
    step_name: 'plan',
    data: {},
    created_at: NOW,
  },
  {
    id: 'evt-2',
    workflow_run_id: 'run-uuid-1',
    event_type: 'step_completed',
    step_index: 0,
    step_name: 'plan',
    data: { duration_ms: 1234 },
    created_at: NOW,
  },
  {
    id: 'evt-3',
    workflow_run_id: 'run-uuid-1',
    event_type: 'tool_called',
    step_index: 0,
    step_name: 'plan',
    data: { tool_name: 'Read', tool_input: { file_path: '/tmp/test.ts' } },
    created_at: NOW,
  },
];

export const MOCK_CONV = {
  id: 'internal-uuid-123',
  platform_conversation_id: 'web-test-abc',
  title: null,
  ai_assistant_type: 'claude',
  created_at: new Date(),
  updated_at: new Date(),
  platform_type: 'web',
  deleted_at: null,
  codebase_id: null,
};

export const MOCK_PAUSED_RUN: MockWorkflowRun = {
  ...MOCK_RUNNING_RUN,
  id: 'run-paused-1',
  status: 'paused',
  metadata: {
    approval: {
      type: 'approval',
      nodeId: 'review-gate',
      message: 'Review the plan',
    },
  },
};
