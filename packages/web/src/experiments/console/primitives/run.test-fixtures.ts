import type { components } from '@/lib/api.generated';

type Detail = components['schemas']['WorkflowRunDetail'];
/** A run as `GET /api/dashboard/runs` sends it. */
export type ListedRun = components['schemas']['ListedWorkflowRun'];
/** A run as `GET /api/runs/attention` sends it. */
export type AttentionRun = components['schemas']['DashboardWorkflowRun'];
/** A run as `GET /api/workflows/runs/{runId}` sends it. */
export type DetailRun = Detail['run'];
export type TerminalRecord = NonNullable<Detail['run']['terminal_record']>;

const unknownCoverage: Detail['run']['usage']['coverage']['usd'] = {
  state: 'unknown',
  recordedNodes: 0,
  expectedNodes: null,
  gaps: [{ runId: 'run-1', reason: 'history_absent' }],
};

type RunUsage = Detail['run']['usage'];
type CostCoverage = RunUsage['coverage']['usd'];

/** `usage` with these token totals, each covered as `state` and `gaps` say. */
export function withTokens(
  usage: RunUsage,
  tokens: { input: number; output: number } | null,
  state: CostCoverage['state'],
  gaps: readonly CostCoverage['gaps'][number][] = []
): RunUsage {
  const coverage = { state, recordedNodes: 0, expectedNodes: null, gaps: [...gaps] };
  return {
    totals: {
      usd: usage.totals.usd,
      inputTokens: tokens?.input ?? null,
      outputTokens: tokens?.output ?? null,
    },
    coverage: { usd: usage.coverage.usd, inputTokens: coverage, outputTokens: coverage },
  };
}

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

/** What every route sends about a run that completed and has nothing else to say. */
const SENT_BY_ALL: Pick<DetailRun, keyof DetailRun & keyof ListedRun & keyof AttentionRun> = {
  origin: null,
  id: 'run-1',
  workflow_name: 'review',
  conversation_id: null,
  parent_conversation_id: null,
  codebase_id: null,
  status: 'completed',
  attention: null,
  operator_pause: null,
  stop_request: null,
  event_wait_ref: null,
  resume_refusal: null,
  outcome: null,
  completed_outcome: null,
  displayed_outcome: null,
  user_message: '',
  metadata: {},
  started_at: '2026-10-05T10:00:00Z',
  active_phase_started_at: null,
  completed_at: null,
  last_activity_at: null,
  working_path: null,
  user_id: null,
  parent_run_id: null,
  adopted_from_run_id: null,
  output_root: null,
  checkout_baseline: null,
  files_retired_at: null,
  item_id: null,
  platform_type: null,
  owner_observation: null,
};

const SENT_BY_LISTS = {
  ...SENT_BY_ALL,
  codebase_name: null,
  item_key: null,
  item_title: null,
  worker_platform_id: null,
  parent_platform_id: null,
  active_nodes: [],
  queued_nodes: [],
  progress: null,
};

/** A run as the run list sends it, with `over` in place of the neutral values. */
export function listedRun(over: Partial<ListedRun> = {}): ListedRun {
  return {
    ...SENT_BY_LISTS,
    start_origin: null,
    awaiting_execution: null,
    launch_error: null,
    ...over,
  };
}

/** A run as the attention list sends it, with `over` in place of the neutral values. */
export function attentionRun(over: Partial<AttentionRun> = {}): AttentionRun {
  return { ...SENT_BY_LISTS, supplied_inputs: {}, ...over };
}

/** A run as the run page reads it, with `over` in place of the neutral values. */
export function detailRun(over: Partial<DetailRun> = {}): DetailRun {
  return {
    ...SENT_BY_ALL,
    supplied_inputs: {},
    usage: costReport(null, 'unknown', unknownCoverage.gaps),
    conversation_platform_id: null,
    awaiting_execution: null,
    terminal_record: null,
    continued_from_run_id: null,
    adopted_by: [],
    sub_runs: [],
    current_item: null,
    repair: null,
    refused_resume: null,
    failure_closed: null,
    stop_facts_lines: [],
    attention_items: [],
    nodes: [],
    known_paths: [],
    ...over,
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
  run: detailRun({
    origin: { conversationId: 'conversation-1' },
    conversation_id: 'conversation-1',
    attention: {
      kind: 'terminal',
      runId: 'run-1',
      status: 'completed',
      at: '2026-10-05T10:01:00Z',
    },
    outcome: 'failed',
    completed_outcome: 'failed',
    displayed_outcome: 'failed',
    completed_at: '2026-10-05T10:01:00Z',
    platform_type: 'cli',
    terminal_record: terminalRecord({
      availability: 'available',
      node_id: 'outcome',
      value: { delivered: false, summary: 'An open PR already implements this fix.' },
    }),
    nodes: [{ node_id: 'outcome', state: 'completed' }],
  }),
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
