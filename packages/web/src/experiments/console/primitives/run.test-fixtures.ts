import type { components } from '@/lib/api.generated';

type Detail = components['schemas']['WorkflowRunDetail'];
export type TerminalRecord = NonNullable<Detail['run']['terminal_record']>;

const unknownCoverage: Detail['run']['usage']['coverage']['usd'] = {
  state: 'unknown',
  recordedNodes: 0,
  expectedNodes: null,
  gaps: [{ runId: 'run-1', reason: 'history_absent' }],
};

type RunUsage = Detail['run']['usage'];
type CostCoverage = RunUsage['coverage']['usd'];

/** A usage report that says this much about the run's cost, and nothing about its tokens. */
export function costReport(
  usd: number | null,
  state: CostCoverage['state'],
  gaps: readonly CostCoverage['gaps'][number][] = []
): RunUsage {
  return {
    totals: { usd, inputTokens: null, outputTokens: null },
    coverage: {
      usd: { state, recordedNodes: 0, expectedNodes: null, gaps: [...gaps] },
      inputTokens: unknownCoverage,
      outputTokens: unknownCoverage,
    },
  };
}

export function terminalRecord(
  returns: TerminalRecord['returns'],
  outcome: TerminalRecord['outcome'] = 'failed'
): TerminalRecord {
  return {
    run_id: 'run-1',
    status: 'completed',
    outcome,
    error: null,
    first_failed_node: null,
    nodes: [{ node_id: 'outcome', state: 'completed' }],
    returns,
    artifacts: { root: null, files: [], limitations: [] },
  };
}

export const detailFixture: Detail = {
  run: {
    origin: { conversationId: 'conversation-1' },
    id: 'run-1',
    workflow_name: 'review',
    conversation_id: 'conversation-1',
    parent_conversation_id: null,
    codebase_id: null,
    status: 'completed',
    attention: {
      kind: 'terminal',
      runId: 'run-1',
      status: 'completed',
      at: '2026-10-05T10:01:00Z',
    },
    operator_pause: null,
    stop_request: null,
    event_wait_ref: null,
    resume_refusal: null,
    outcome: 'failed',
    completed_outcome: 'failed',
    user_message: '',
    metadata: {},
    usage: {
      totals: { usd: null, inputTokens: null, outputTokens: null },
      coverage: {
        usd: unknownCoverage,
        inputTokens: unknownCoverage,
        outputTokens: unknownCoverage,
      },
    },
    supplied_inputs: {},
    started_at: '2026-10-05T10:00:00Z',
    active_phase_started_at: null,
    completed_at: '2026-10-05T10:01:00Z',
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
    platform_type: 'cli',
    conversation_platform_id: null,
    owner_observation: null,
    continued_from_run_id: null,
    adopted_by: [],
    current_item: null,
    terminal_record: terminalRecord({
      availability: 'available',
      node_id: 'outcome',
      value: { delivered: false, summary: 'An open PR already implements this fix.' },
    }),
    nodes: [{ node_id: 'outcome', state: 'completed' }],
    known_paths: [],
  },
  events: [
    {
      id: 'event-1',
      workflow_run_id: 'run-1',
      event_type: 'node_completed',
      step_index: null,
      step_name: 'outcome',
      data: {},
      created_at: '2026-10-05T10:01:00Z',
    },
  ],
};

type AbandonResult = components['schemas']['RunAbandonResult'];

/** The server's answer to an abandon of `run-1` that left `left` behind. */
export function abandonAnswer(left: Partial<AbandonResult['runs'][0]>): AbandonResult {
  return {
    runs: [
      {
        runId: 'run-1',
        workflowName: 'stage-build',
        cancelled: true,
        owner: { outcome: 'stopped', pid: 42 },
        releasedWorktrees: [],
        cleanupWarnings: [],
        ...left,
      },
    ],
  };
}
