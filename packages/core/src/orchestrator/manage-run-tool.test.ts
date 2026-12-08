// @archon-test-isolated
import type { RunActor } from '../operations/run-authorization';
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { DashboardWorkflowRun } from '@archon/workflows/schemas/workflow-run-listing';
import { pausedAttentionWait, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { runAttentionLines } from '@archon/workflows/attention-text';
import { AUTHORED_DECISIONS_GATE_RUN, RUN_ATTENTION_CASES } from '@archon/workflows/test-utils';
import type {
  ApprovalOperationResult,
  RejectionOperationResult,
  WorkflowOperations,
} from '../operations/workflow-operations';

const operator: RunActor = { kind: 'operator' };

const { hydrateResumableRun: realHydrateResumableRun } = await import(
  '@archon/workflows/run-resume'
);
const { createWorkflowDeps: realCreateWorkflowDeps } = await import('../workflows/store-adapter');

const CODEBASE_ID = 'proj-1';

const mockFindByPrefix = mock<WorkflowOperations['findWorkflowRunsByIdPrefix']>(async () => []);
const counts = { all: 0, running: 0, paused: 0, pending: 0, completed: 0, failed: 0, cancelled: 0 };
const mockListDashboardRuns = mock<WorkflowOperations['listWorkflowRuns']>(async () => ({
  runs: [],
  total: 0,
  counts,
}));

const noOwnerAnswered = {
  kind: 'no_owner_answered',
  detail: 'ENOENT',
  recordedOwner: { host: 'build-box', pid: 4242 },
  lastActivityAt: null,
  thisHost: 'here',
  thisUid: 501,
} as const;
const mockAbandon = mock<WorkflowOperations['abandonWorkflow']>((_id: string) =>
  Promise.resolve({
    run: makeRun({ id: 'r1abcdef', workflow_name: 'wf' }),
    cancelled: true,
    cascadeFailures: 0,
    blockedParentRunId: null,
    owner: noOwnerAnswered,
  })
);
function approvalResult(type: ApprovalOperationResult['type']): ApprovalOperationResult {
  return {
    workflowName: 'wf',
    workingPath: null,
    userMessage: null,
    codebaseId: CODEBASE_ID,
    conversationId: 'conv-1',
    type,
  };
}

function rejectionResult(
  overrides: Partial<RejectionOperationResult> = {}
): RejectionOperationResult {
  return {
    workflowName: 'wf',
    workingPath: null,
    userMessage: null,
    codebaseId: CODEBASE_ID,
    conversationId: 'conv-1',
    cancelled: true,
    maxAttemptsReached: false,
    writeBack: false,
    newMode: false,
    ...overrides,
  };
}

const mockApprove = mock<(_id: string, _comment?: string) => Promise<ApprovalOperationResult>>(() =>
  Promise.resolve(approvalResult('approval_gate'))
);
const mockReject = mock<(_id: string, _reason?: string) => Promise<RejectionOperationResult>>(() =>
  Promise.resolve(rejectionResult())
);
const mockResume = mock<WorkflowOperations['resumeWorkflow']>(() =>
  Promise.resolve(makeRun({ id: 'r1abcdef', workflow_name: 'wf' }))
);
// #2707 step 2 — respondToWorkflow can return either result shape depending on
// `decision`; each test sets its own resolved/rejected value explicitly (mockReset()
// in beforeEach clears any per-test override, same as every other mock here).
const mockRespond = mock<
  (
    _id: string,
    _decision: string,
    _text?: string
  ) => Promise<ApprovalOperationResult | RejectionOperationResult>
>(() => Promise.resolve(approvalResult('approval_gate')));

// The shared cancel is proven in workflow-operations; this proves the tool routes to it.
import {
  attentionAnswerFor,
  CancelRefusedError,
  ChildRunRedirectError,
} from '../operations/workflow-operations';
const mockCancel = mock<WorkflowOperations['cancelWorkflow']>((_id: string) =>
  Promise.resolve({
    kind: 'stopped' as const,
    pid: 4242,
    run: makeRun(),
    cascadeFailures: 0,
    blockedParentRunId: null,
  })
);

const mockLabel = mock<WorkflowOperations['labelAttentionWait']>(runId =>
  Promise.resolve({ runId, occurrence: 'ask-1', revision: 2, labels: { class: 'ci-other' } })
);

// Runs the real answer validation, so the test sees what the operation would record.
const mockAnswer = mock<WorkflowOperations['answerWorkflow']>(async () => {
  throw new Error('answerWorkflow not configured');
});

const operations = {
  answerWorkflow: mockAnswer,
  listWorkflowRuns: mockListDashboardRuns,
  findWorkflowRunsByIdPrefix: mockFindByPrefix,
  abandonWorkflow: mockAbandon,
  cancelWorkflow: mockCancel,
  approveWorkflow: mockApprove,
  rejectWorkflow: mockReject,
  respondToWorkflow: mockRespond,
  resumeWorkflow: mockResume,
  labelAttentionWait: mockLabel,
} satisfies Pick<
  WorkflowOperations,
  | 'answerWorkflow'
  | 'labelAttentionWait'
  | 'abandonWorkflow'
  | 'cancelWorkflow'
  | 'approveWorkflow'
  | 'rejectWorkflow'
  | 'respondToWorkflow'
  | 'resumeWorkflow'
  | 'listWorkflowRuns'
  | 'findWorkflowRunsByIdPrefix'
>;

const mockLogger = {
  fatal: mock(() => undefined),
  error: mock(() => undefined),
  warn: mock(() => undefined),
  info: mock(() => undefined),
  debug: mock(() => undefined),
  trace: mock(() => undefined),
};
mock.module('@archon/paths', () => ({
  captureApprovalResolved: () => undefined,
  createLogger: mock(() => mockLogger),
}));

const { buildManageRunTool } = await import('./manage-run-tool');

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    origin: { conversationId: 'conv-1' },
    id: 'r1abcdef-1234',
    workflow_name: 'archon-investigate',
    status: 'running',
    active_phase_started_at: null,
    started_at: new Date('2026-06-01T00:00:00.000Z'),
    completed_at: null,
    metadata: {},
    codebase_id: CODEBASE_ID,
    conversation_id: 'conv-1',
    parent_conversation_id: null,
    outcome: null,
    completed_outcome: null,
    user_message: 'Run the workflow',
    last_activity_at: new Date('2026-06-01T00:00:00.000Z'),
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
    ...overrides,
  };
}

function makeDashboardRun(): DashboardWorkflowRun {
  return {
    ...makeRun(),
    codebase_name: null,
    item_key: null,
    item_title: null,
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

// A run paused on an interactive_loop gate. The node and prompt are fixed so each
// test varies only the signalling state the tool is meant to report on.
function makeLoopGateRun(gate: {
  iteration: number;
  completionSignaled: boolean;
  signaledOutput: string | null;
}): WorkflowRun {
  return makeRun({
    status: 'paused',
    metadata: {
      approval: { nodeId: 'refine', message: 'gate', type: 'interactive_loop', ...gate },
    },
  });
}

beforeEach(() => {
  for (const m of [
    mockFindByPrefix,
    mockListDashboardRuns,
    mockAbandon,
    mockApprove,
    mockReject,
    mockRespond,
    mockResume,
    mockLabel,
    mockAnswer,
  ]) {
    m.mockReset();
  }
  mockResume.mockImplementation(id => Promise.resolve(makeRun({ id, status: 'paused' })));
});

describe('manage_run — progressive disclosure', () => {
  test('help overview lists every action', async () => {
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'help' });
    expect(out).toContain('manage_run');
    for (const a of ['list', 'get', 'resume', 'cancel', 'abandon', 'approve', 'reject']) {
      expect(out).toContain(a);
    }
  });

  test('help with subtool returns that action’s detail', async () => {
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'help', subtool: 'approve' });
    expect(out).toContain('approve');
    expect(out).toContain('confirm=true');
  });

  test('help with unknown subtool is explicit', async () => {
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'help', subtool: 'nope' });
    expect(out).toContain("no help for 'nope'");
  });

  test('unknown action points to help', async () => {
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'frobnicate' });
    expect(out).toContain('unknown action');
  });
});

describe('manage_run — reads', () => {
  test('resolves an undashed full UUID within the selected project', async () => {
    const id = 'abcdef00-1111-2222-3333-444455556666';
    mockFindByPrefix.mockImplementation(async (prefix, codebaseId) =>
      codebaseId === CODEBASE_ID && id.startsWith(prefix.toLowerCase()) ? [makeRun({ id })] : []
    );
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'get', runId: id.replaceAll('-', '').toUpperCase() });
    expect(out).toContain('Run abcdef00');
    expect(mockFindByPrefix).toHaveBeenLastCalledWith(id, CODEBASE_ID);
  });

  test('list renders runs scoped to the project', async () => {
    mockListDashboardRuns.mockResolvedValue({
      total: 1,
      counts,
      runs: [
        {
          ...makeDashboardRun(),
          id: 'abcdef1234',
          workflow_name: 'wf',
          status: 'running',
          active_nodes: ['plan', 'implement'],
        },
      ],
    });
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'list' });
    expect(out).toContain('abcdef12');
    expect(out).toContain('active node(s): plan, implement');
    expect(mockListDashboardRuns).toHaveBeenCalledWith({ codebaseId: CODEBASE_ID, limit: 20 });
  });

  test('list renders authored outcome beside contradictory execution status', async () => {
    mockListDashboardRuns.mockResolvedValue({
      total: 1,
      counts,
      runs: [
        {
          ...makeDashboardRun(),
          id: 'abcdef1234',
          workflow_name: 'wf',
          status: 'completed',
          outcome: 'failed',
          active_nodes: [],
        },
      ],
    });
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'list' });
    expect(out).toContain('completed');
    expect(out).toContain('authored outcome: failed');
  });

  test('list with no runs is friendly', async () => {
    mockListDashboardRuns.mockResolvedValue({ runs: [], total: 0, counts });
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    expect(await tool.handler({ action: 'list' })).toContain('No workflow runs');
  });

  test('get requires a runId', async () => {
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    expect(await tool.handler({ action: 'get' })).toContain('requires a runId');
  });

  // Project scoping is proven by the undashed-UUID test, whose lookup answers only for CODEBASE_ID.
  test('get with no match in the project says so', async () => {
    mockFindByPrefix.mockResolvedValue([]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    expect(await tool.handler({ action: 'get', runId: 'r1abcdef' })).toContain('no run found');
  });

  test('get with an ambiguous prefix asks for more characters', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ id: 'r1ab1111' }), makeRun({ id: 'r1ab2222' })]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'get', runId: 'r1ab' });
    expect(out).toContain('matches more than one run');
  });

  test('get returns detail for an in-project run resolved by short prefix', async () => {
    mockFindByPrefix.mockResolvedValue([
      makeRun({ status: 'completed', completed_at: new Date('2026-06-01T01:00:00.000Z') }),
    ]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'get', runId: 'r1abcdef' });
    expect(out).toBe(
      'Run r1abcdef · archon-investigate\n' +
        'status: completed\n' +
        'started: 2026-06-01T00:00:00.000Z\n' +
        'finished: 2026-06-01T01:00:00.000Z'
    );
  });

  test('get renders the outcome a run completed with, and none for a paused run', async () => {
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    mockFindByPrefix.mockResolvedValue([
      makeRun({ status: 'completed', outcome: null, completed_outcome: 'built' }),
    ]);
    expect(await tool.handler({ action: 'get', runId: 'r1abcdef' })).toContain(
      'authored outcome: built'
    );
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused', outcome: 'succeeded' })]);
    expect(await tool.handler({ action: 'get', runId: 'r1abcdef' })).not.toContain(
      'authored outcome'
    );
  });

  test('get sends a wait paused before answers to resume and abandon', async () => {
    mockFindByPrefix.mockResolvedValue([
      makeRun({
        status: 'paused',
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'rerun-ci',
            kind: 'attention',
            waitingSince: '2026-08-28T10:00:00.000Z',
            message: 'Re-run CI, then resume.',
          },
        },
      }),
    ]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'get', runId: 'r1abcdef' });

    expect(out).toContain('Needs attention: Re-run CI, then resume.');
    expect(out).toContain('When it is done, resume: `/workflow resume r1abcdef-1234`');
    expect(out).toContain('Abandon: `/workflow abandon r1abcdef-1234`');
  });

  test('get describes an attention wait by its form, options and occurrence', async () => {
    mockFindByPrefix.mockResolvedValue([
      makeRun({
        status: 'paused',
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'ask',
            kind: 'attention',
            waitingSince: '2026-08-28T10:00:00.000Z',
            message: 'Which base?',
            pauseId: 'pause-1',
            form: 'select',
            options: [{ id: 'use-main' }, { id: 'use-dev' }],
            labels: { ci: 'other' },
            revision: 3,
          },
        },
      }),
    ]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'get', runId: 'r1abcdef' });

    expect(out).toBe(
      'Run r1abcdef · archon-investigate\n' +
        'status: paused\n' +
        'started: 2026-06-01T00:00:00.000Z\n' +
        'Needs attention: Which base?\n' +
        'use-main: `/workflow respond r1abcdef-1234 use-main [text]`\n' +
        'use-dev: `/workflow respond r1abcdef-1234 use-dev [text]`\n' +
        'Abandon: `/workflow abandon r1abcdef-1234`\n' +
        'occurrence: pause-1\n' +
        'form: select\n' +
        'options: use-main, use-dev\n' +
        'labels: ci=other\n' +
        'revision: 3'
    );
  });

  describe('respond at a multi_select attention wait', () => {
    const multiSelectRun = (): WorkflowRun =>
      makeRun({
        status: 'paused',
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'ask',
            kind: 'attention',
            waitingSince: '2026-08-28T10:00:00.000Z',
            message: 'Which checks?',
            pauseId: 'pause-1',
            form: 'multi_select',
            options: [{ id: 'lint' }, { id: 'tests' }, { id: 'build' }],
          },
        },
      });
    // The real answer validation, so a passing test shows what the operation would record.
    const recordAnswer: WorkflowOperations['answerWorkflow'] = async (_id, request) => {
      const run = multiSelectRun();
      const wait = pausedAttentionWait(run);
      if (wait === undefined) throw new Error('fixture is not an attention wait');
      const answer = attentionAnswerFor(run, wait, request);
      return { ...approvalResult('attention'), type: 'attention', answer };
    };

    test('get tells the agent how to choose several options', async () => {
      mockFindByPrefix.mockResolvedValue([multiSelectRun()]);
      const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
      const out = await tool.handler({ action: 'get', runId: 'r1abcdef' });
      expect(out).toContain('options: lint, tests, build');
      expect(out).toContain('Choose one or more of: lint, tests, build');
      expect(out).toContain('action=respond, decisions=<JSON array of option ids>');
    });

    test('records every chosen option id with the text', async () => {
      mockFindByPrefix.mockResolvedValue([multiSelectRun()]);
      mockAnswer.mockImplementation(recordAnswer);
      const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
      const out = await tool.handler({
        action: 'respond',
        runId: 'r1abcdef',
        decisions: '["lint","tests"]',
        message: 'skip build',
        confirm: true,
        occurrence: 'pause-1',
      });
      expect(out).toContain("Responded 'lint', 'tests'");
      expect(mockAnswer).toHaveBeenCalledWith(
        'r1abcdef-1234',
        { choose: ['lint', 'tests'], text: 'skip build' },
        operator,
        { via: 'manage_run', expectedGate: expect.anything() }
      );
      const recorded = await mockAnswer.mock.results[0]?.value;
      expect(recorded).toMatchObject({
        answer: { decisions: ['lint', 'tests'], text: 'skip build' },
      });
    });

    test('refuses an undeclared option with the valid list', async () => {
      mockFindByPrefix.mockResolvedValue([multiSelectRun()]);
      mockAnswer.mockImplementation(recordAnswer);
      const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
      const out = await tool.handler({
        action: 'respond',
        runId: 'r1abcdef',
        decisions: '["lint","deploy"]',
        confirm: true,
      });
      expect(out).toContain("does not declare option 'deploy'");
      expect(out).toContain('Declared options: lint, tests, build');
    });

    test.each(['not json', '{"a":1}', '[]', '[1]'])('refuses malformed decisions %s', async raw => {
      mockFindByPrefix.mockResolvedValue([multiSelectRun()]);
      const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
      const out = await tool.handler({
        action: 'respond',
        runId: 'r1abcdef',
        decisions: raw,
        confirm: true,
      });
      expect(out).toContain('decisions must be a JSON array of option ids');
      expect(mockAnswer).not.toHaveBeenCalled();
    });

    test('refuses decision and decisions together', async () => {
      mockFindByPrefix.mockResolvedValue([multiSelectRun()]);
      const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
      const out = await tool.handler({
        action: 'respond',
        runId: 'r1abcdef',
        decision: 'lint',
        decisions: '["tests"]',
        confirm: true,
      });
      expect(out).toContain('either decision or decisions');
      expect(mockAnswer).not.toHaveBeenCalled();
    });
  });

  test('get does not crash on SQLite rows where timestamps are strings (#2078)', async () => {
    // SQLite hydrates started_at/completed_at as 'YYYY-MM-DD HH:MM:SS' TEXT
    // even though the schema type says Date. formatRunDetail must not call
    // Date methods unguarded — this used to throw and fail interactive resume.
    mockFindByPrefix.mockResolvedValue([
      makeRun({
        status: 'completed',
        active_phase_started_at: null,
        started_at: '2026-07-10 18:26:36' as unknown as Date,
        completed_at: '2026-07-10 18:30:00' as unknown as Date,
      }),
    ]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'get', runId: 'r1abcdef' });
    expect(out).not.toContain('manage_run error');
    expect(out).toContain('started: 2026-07-10 18:26:36');
    expect(out).toContain('finished: 2026-07-10 18:30:00');
  });

  test('get surfaces the structured gate state on a paused interactive_loop run (#2074 E)', async () => {
    mockFindByPrefix.mockResolvedValue([
      makeLoopGateRun({
        iteration: 3,
        completionSignaled: true,
        signaledOutput: 'validation PASS — all 42 checks green',
      }),
    ]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'get', runId: 'r1abcdef' });
    expect(out).toContain("Waiting for a response at gate 'refine'");
    expect(out).toContain('loop iteration: 3');
    expect(out).toContain('completionSignaled: true');
    // The finalize hint tells an AI approver how to accept without re-running.
    expect(out).toContain('FINALIZE');
    expect(out).toContain('output: validation PASS');
  });

  test('get shows completionSignaled: false with no finalize hint on a non-signaled gate (#2074 E)', async () => {
    mockFindByPrefix.mockResolvedValue([
      makeLoopGateRun({ iteration: 1, completionSignaled: false, signaledOutput: null }),
    ]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'get', runId: 'r1abcdef' });
    expect(out).toContain('completionSignaled: false');
    expect(out).not.toContain('FINALIZE');
  });

  test.each(RUN_ATTENTION_CASES)(
    'get shows the shared attention lines for %s',
    async (_, fields) => {
      const run = makeRun(fields);
      mockFindByPrefix.mockResolvedValue([run]);
      const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
      const out = await tool.handler({ action: 'get', runId: 'r1abcdef' });
      const lines = runAttentionLines({}, run);
      expect(lines.length).toBeGreaterThan(0);
      // Stall durations move with the clock; compare the call line up to them.
      for (const line of lines) expect(out).toContain(line.replace(/ \(running .*$/u, ''));
    }
  );

  test('get advises approve and reject at a plain gate', async () => {
    mockFindByPrefix.mockResolvedValue([
      makeRun({
        status: 'paused',
        metadata: { approval: { nodeId: 'review', message: 'Ready?' } },
      }),
    ]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'get', runId: 'r1abcdef' });
    expect(out).toContain('`/workflow approve r1abcdef-1234 [text]`');
    expect(out).toContain('`/workflow reject r1abcdef-1234 <reason>`');
  });

  test('get advises the declared decisions, not approve', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun(AUTHORED_DECISIONS_GATE_RUN)]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'get', runId: 'r1abcdef' });
    expect(out).toContain('`/workflow respond r1abcdef-1234 ship [text]`');
    expect(out).toContain('`/workflow respond r1abcdef-1234 rework [text]`');
    expect(out).not.toContain('approve');
  });
});

describe('manage_run — label', () => {
  test('writes labels through the operation, as the manage_run surface, without a confirm', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ id: 'r1abcdef-full', status: 'paused' })]);
    mockLabel.mockResolvedValue({
      runId: 'r1abcdef-full',
      occurrence: 'pause-1',
      revision: 2,
      labels: { class: 'ci-other' },
    });
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({
      action: 'label',
      runId: 'r1abcdef',
      occurrence: 'pause-1',
      set: '{"class":"ci-other"}',
      unset: '["urgency"]',
    });

    expect(mockLabel).toHaveBeenCalledWith(
      'r1abcdef-full',
      { occurrence: 'pause-1', set: { class: 'ci-other' }, unset: ['urgency'] },
      operator,
      'manage_run'
    );
    expect(out).toContain('revision 2: class=ci-other');
  });

  test.each([
    [{ set: '{"class":"x"}' }, 'requires the occurrence'],
    [{ occurrence: 'pause-1', set: 'class=x' }, 'set is not valid JSON'],
    [{ occurrence: 'pause-1', set: '{"class":1}' }, 'set must be a JSON object'],
    [{ occurrence: 'pause-1', unset: '"urgency"' }, 'unset must be a JSON array'],
  ])('refuses %p before touching the run', async (params, message) => {
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'label', runId: 'r1abcdef', ...params });
    expect(out).toContain(message);
    expect(mockFindByPrefix).not.toHaveBeenCalled();
    expect(mockLabel).not.toHaveBeenCalled();
  });
});

describe('manage_run — destructive confirmation gate', () => {
  // Every destructive action must preview (and NOT mutate) without confirm.
  // This covers the whole DESTRUCTIVE_ACTIONS set so dropping a member is caught.
  test('cancel without confirm previews and does NOT mutate', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun()]);
    mockCancel.mockClear();
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'cancel', runId: 'r1abcdef' });
    expect(out).toContain('confirm: true');
    expect(out).toContain('irreversible');
    expect(mockCancel).not.toHaveBeenCalled();
  });

  test('abandon without confirm previews and does NOT mutate', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'failed' })]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'abandon', runId: 'r1abcdef' });
    expect(out).toContain('confirm: true');
    expect(mockAbandon).not.toHaveBeenCalled();
  });

  test('approve without confirm previews the paused gate or attention wait and does NOT mutate', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'approve', runId: 'r1abcdef' });
    expect(out).toContain('confirm: true');
    expect(out).toContain('the paused gate or attention wait');
    expect(mockApprove).not.toHaveBeenCalled();
  });

  test('reject without confirm previews the paused gate or attention wait and does NOT mutate', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'reject', runId: 'r1abcdef' });
    expect(out).toContain('confirm: true');
    expect(out).toContain('the paused gate or attention wait');
    expect(mockReject).not.toHaveBeenCalled();
  });

  test('cancel with confirm goes through the shared cancel using the verified full id', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun()]);
    mockAbandon.mockClear();
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'cancel', runId: 'r1abcdef', confirm: true });
    expect(out).toContain("Stopped the run's live owner process (pid 4242), then cancelled run");
    // Operations are called with the resolved full id, not the short prefix.
    expect(mockCancel).toHaveBeenCalledWith('r1abcdef-1234', operator);
    expect(mockAbandon).not.toHaveBeenCalled();
  });

  test('a cancel refused for want of an owner tells the agent to offer abandon', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun()]);
    mockCancel.mockRejectedValueOnce(
      new CancelRefusedError(
        'no_owner_answered',
        'No live owner answered. The run was not changed.'
      )
    );
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'cancel', runId: 'r1abcdef', confirm: true });
    expect(out).toContain('No live owner answered. The run was not changed.');
    expect(out).toContain("action='abandon'");
  });

  test('abandon with confirm relays the owner facts', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun()]);
    mockAbandon.mockResolvedValue({
      cancelled: true,
      run: makeRun(),
      cascadeFailures: 0,
      blockedParentRunId: null,
      owner: noOwnerAnswered,
    });
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'abandon', runId: 'r1abcdef', confirm: true });
    expect(out).toContain('Cancelled');
    expect(out).toContain('Recorded owner: host build-box, pid 4242.');
    expect(mockAbandon).toHaveBeenCalledWith('r1abcdef-1234', operator);
  });

  test('approve with confirm passes the comment through (approval gate)', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockApprove.mockResolvedValue(approvalResult('approval_gate'));
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({
      action: 'approve',
      runId: 'r1abcdef',
      confirm: true,
      message: 'lgtm',
    });
    expect(out).toContain('Approved');
    expect(mockApprove).toHaveBeenCalledWith('r1abcdef-1234', 'lgtm', operator, {
      via: 'manage_run',
    });
  });

  test('a child-run redirect is spelled for the calling surface, not the chat default', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockApprove.mockRejectedValueOnce(
      new ChildRunRedirectError('r1abcdef-1234', ['child-77'], 'sub', 'approve')
    );
    const tool = buildManageRunTool({
      actor: operator,
      operations,
      codebaseId: CODEBASE_ID,
      surface: { formatWorkflowCommand: command => `/archon-workflow ${command}` },
    });
    const out = await tool.handler({ action: 'approve', runId: 'r1abcdef', confirm: true });
    expect(out).toContain('/archon-workflow approve child-77');
    expect(out.replaceAll('/archon-workflow ', '')).not.toContain('/workflow ');
  });

  test('approve with confirm and no message on an interactive loop reports the finalize semantics (#2074)', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockApprove.mockResolvedValue(approvalResult('interactive_loop'));
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'approve', runId: 'r1abcdef', confirm: true });
    expect(mockApprove).toHaveBeenCalledWith('r1abcdef-1234', undefined, operator, {
      via: 'manage_run',
    });
    expect(out).toContain('no feedback');
    expect(out).toContain('completion condition was met');
    expect(out).not.toContain('completion signal');
  });

  test('approve with accept:true finalizes even when a message is present (#2074 E)', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockApprove.mockResolvedValue(approvalResult('interactive_loop'));
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({
      action: 'approve',
      runId: 'r1abcdef',
      confirm: true,
      accept: true,
      message: 'looks good',
    });
    // accept forces the finalize path: no feedback reaches the gate.
    expect(mockApprove).toHaveBeenCalledWith('r1abcdef-1234', undefined, operator, {
      via: 'manage_run',
    });
    expect(out).toContain('finalizes');
  });

  test('approve with a message on an interactive loop records feedback (iterate) (#2074 E)', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockApprove.mockResolvedValue(approvalResult('interactive_loop'));
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({
      action: 'approve',
      runId: 'r1abcdef',
      confirm: true,
      message: 'redo the check',
    });
    expect(mockApprove).toHaveBeenCalledWith('r1abcdef-1234', 'redo the check', operator, {
      via: 'manage_run',
    });
    expect(out).toContain('another iteration');
  });

  test('approve preview on a completed-condition gate states the finalize/iterate effect (#2074 E)', async () => {
    mockFindByPrefix.mockResolvedValue([
      makeLoopGateRun({ iteration: 1, completionSignaled: true, signaledOutput: 'REPORT' }),
    ]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    // No confirm → preview. Bare args would finalize.
    const bare = await tool.handler({ action: 'approve', runId: 'r1abcdef' });
    expect(bare).toContain('completion condition was met');
    expect(bare).not.toContain('completionSignaled');
    expect(bare).toContain('FINALIZE');
    // A message would iterate.
    const withMsg = await tool.handler({ action: 'approve', runId: 'r1abcdef', message: 'redo' });
    expect(withMsg).toContain('completion condition was met');
    expect(withMsg).not.toContain('completionSignaled');
    expect(withMsg).toContain('ANOTHER iteration');
    expect(mockApprove).not.toHaveBeenCalled();
  });

  test('reject with confirm and no on-reject prompt reports cancellation', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockReject.mockResolvedValue(rejectionResult());
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({
      action: 'reject',
      runId: 'r1abcdef',
      confirm: true,
      message: 'no',
    });
    expect(out).toContain('Rejected and cancelled');
    expect(mockReject).toHaveBeenCalledWith('r1abcdef-1234', 'no', operator, { via: 'manage_run' });
  });

  test('reject that cancels reports cleanup warnings', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockReject.mockResolvedValue(rejectionResult({ cleanupWarnings: ['container env-a remains'] }));
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'reject', runId: 'r1abcdef', confirm: true });
    expect(out).toContain('Rejected and cancelled');
    expect(out).toContain('Warning: container env-a remains');
  });

  test('reject with no message leaves the default reason to rejectWorkflow', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockReject.mockResolvedValue(rejectionResult());
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    await tool.handler({ action: 'reject', runId: 'r1abcdef', confirm: true });
    expect(mockReject).toHaveBeenCalledWith('r1abcdef-1234', '', operator, {
      via: 'manage_run',
    });
  });

  test('reject with confirm and an on-reject prompt records rejection, not cancellation', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockReject.mockResolvedValue(rejectionResult({ cancelled: false }));
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({
      action: 'reject',
      runId: 'r1abcdef',
      confirm: true,
      message: 'redo it',
    });
    expect(out).toContain('Rejected wf');
    expect(out).not.toContain('cancelled');
  });

  // #2707 step 2 — the general drive verb, extended to manage_run so an agent's only
  // "not this" affordance on a gate declaring decisions beyond approve/reject isn't a
  // full cancel it never asked for.
  test('respond without confirm previews the paused gate or attention wait and does NOT mutate', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'respond', runId: 'r1abcdef', decision: 'revise' });
    expect(out).toContain('confirm: true');
    expect(out).toContain('the paused gate or attention wait');
    expect(mockRespond).not.toHaveBeenCalled();
  });

  test('respond requires a decision even with confirm:true', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'respond', runId: 'r1abcdef', confirm: true });
    expect(out).toContain('requires a decision');
    expect(mockRespond).not.toHaveBeenCalled();
  });

  test('respond with a non-default decision resolves through respondToWorkflow, not a cancel', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockRespond.mockResolvedValue(approvalResult('approval_gate'));
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({
      action: 'respond',
      runId: 'r1abcdef',
      decision: 'revise',
      confirm: true,
      message: 'needs more detail',
    });
    expect(mockRespond).toHaveBeenCalledWith(
      'r1abcdef-1234',
      'revise',
      'needs more detail',
      operator,
      { via: 'manage_run' }
    );
    expect(out).toContain("Responded 'revise'");
    expect(out).not.toContain('cancel');
  });

  test('an answer naming an earlier occurrence is checked against that exact pause', async () => {
    mockFindByPrefix.mockResolvedValue([
      makeRun({
        status: 'paused',
        metadata: { approval: { nodeId: 'review', pauseId: 'pause-two', message: 'Choose' } },
      }),
    ]);
    mockRespond.mockResolvedValue(approvalResult('approval_gate'));
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    expect(await tool.handler({ action: 'get', runId: 'r1abcdef' })).toContain(
      'occurrence: pause-two'
    );
    await tool.handler({
      action: 'respond',
      runId: 'r1abcdef',
      decision: 'revise',
      confirm: true,
      occurrence: 'pause-one',
    });
    expect(mockRespond).toHaveBeenCalledWith('r1abcdef-1234', 'revise', '', operator, {
      via: 'manage_run',
      expectedGate: { nodeId: 'review', pauseId: 'pause-one' },
    });
  });

  test('an empty occurrence is passed through and refused, not treated as absent', async () => {
    mockFindByPrefix.mockResolvedValue([
      makeRun({
        status: 'paused',
        metadata: { approval: { nodeId: 'review', pauseId: 'pause-two', message: 'Choose' } },
      }),
    ]);
    mockRespond.mockResolvedValue(approvalResult('approval_gate'));
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    await tool.handler({
      action: 'respond',
      runId: 'r1abcdef',
      decision: 'revise',
      confirm: true,
      occurrence: '  ',
    });
    // An expected gate no pause can match, so the operation refuses it as stale, as the CLI does.
    expect(mockRespond).toHaveBeenCalledWith('r1abcdef-1234', 'revise', '', operator, {
      via: 'manage_run',
      expectedGate: { nodeId: 'review', pauseId: '' },
    });
  });

  test('respond with decision=reject still cancels — sugar produces the same outcome shape as action=reject', async () => {
    // respondToWorkflow('reject', ...) delegates internally to rejectWorkflow — from
    // the tool's perspective this is just the RejectionOperationResult shape coming
    // back through respondToWorkflow instead of rejectWorkflow directly.
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockRespond.mockResolvedValue(rejectionResult());
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({
      action: 'respond',
      runId: 'r1abcdef',
      decision: 'reject',
      confirm: true,
      message: 'no',
    });
    expect(out).toContain('Rejected and cancelled');
    expect(mockRespond).toHaveBeenCalledWith('r1abcdef-1234', 'reject', 'no', operator, {
      via: 'manage_run',
    });
  });

  test('an undeclared decision surfaces as an error, never a silent cancel', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockRespond.mockImplementation(() =>
      Promise.reject(
        new Error(
          "Run r1abcdef-1234's gate does not declare decision 'bogus'. Declared decisions: approve, revise."
        )
      )
    );
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({
      action: 'respond',
      runId: 'r1abcdef',
      decision: 'bogus',
      confirm: true,
    });
    expect(out).toContain("does not declare decision 'bogus'");
    expect(out).toContain('Declared decisions: approve, revise');
  });
});

test('abandon exposes cleanup warnings from the supplied operation', async () => {
  mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
  mockAbandon.mockResolvedValueOnce({
    run: makeRun(),
    cancelled: true,
    cascadeFailures: 0,
    blockedParentRunId: null,
    owner: noOwnerAnswered,
    cleanupWarnings: ['Container env-a remains allocated.'],
  });
  const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
  const out = await tool.handler({ action: 'abandon', runId: 'r1abcdef', confirm: true });
  expect(out).toContain('Warning: Container env-a remains allocated.');
});

// Resolving a gate and continuing the run are two halves of one action (#2565).
// A tool that only resolved would leave every gate the agent decides stranded.
describe('manage_run — gate continuation', () => {
  /** `accepts: false` models an orchestrator that already has a run queued. */
  function makeCtx(accepts = true) {
    const resolved: { run: WorkflowRun; action: 'approve' | 'reject' | 'respond' }[] = [];
    return {
      resolved,
      ctx: {
        actor: operator,
        operations,
        codebaseId: CODEBASE_ID,
        onGateResolved: (run: WorkflowRun, action: 'approve' | 'reject' | 'respond') => {
          resolved.push({ run, action });
          return accepts;
        },
      },
    };
  }

  function makeHydrationDeps(reloadedRun: WorkflowRun) {
    const deps = realCreateWorkflowDeps();
    const resumeClaim = mock(async () => ({ ...reloadedRun, status: 'running' as const }));
    return {
      deps: {
        ...deps,
        store: {
          ...deps.store,
          getDagResumeSnapshot: async () => ({
            completedNodeOutputs: new Map(),
            fanOutSnapshots: new Map(),
            failedNodes: new Map(),
            unresolvedNodeStarts: new Set<string>(),
            budget: { workUnits: 0, spendUsd: 0 },
            costUsd: 0,
          }),
          listWorkflowRunNodeSessions: async () => [],
          resumeWorkflowRun: resumeClaim,
        },
      },
      resumeClaim,
    };
  }

  test('approve, reject, and respond callbacks receive the reloaded post-decision run', async () => {
    const actions = [
      {
        action: 'approve' as const,
        arrange: () => mockApprove.mockResolvedValue(approvalResult('approval_gate')),
        input: {},
      },
      {
        action: 'reject' as const,
        arrange: () => mockReject.mockResolvedValue(rejectionResult({ cancelled: false })),
        input: { message: 'redo' },
      },
      {
        action: 'respond' as const,
        arrange: () => mockRespond.mockResolvedValue(approvalResult('approval_gate')),
        input: { decision: 'revise' },
      },
      {
        action: 'respond' as const,
        arrange: () => mockRespond.mockResolvedValue(rejectionResult({ cancelled: false })),
        input: { decision: 'reject', message: 'redo' },
      },
    ];

    for (const [index, scenario] of actions.entries()) {
      const stale = makeRun({ status: 'paused', metadata: { approval: { nodeId: 'gate' } } });
      const reloaded = makeRun({
        status: 'paused',
        metadata: { approval: { nodeId: 'gate', resolved: 'approved' }, marker: index },
      });
      mockFindByPrefix.mockResolvedValueOnce([stale]);
      mockResume.mockResolvedValueOnce(reloaded);
      scenario.arrange();
      const received: WorkflowRun[] = [];

      const out = await buildManageRunTool({
        actor: operator,
        operations,
        codebaseId: CODEBASE_ID,
        onGateResolved: run => {
          received.push(run);
          return true;
        },
      }).handler({
        action: scenario.action,
        runId: 'r1abcdef',
        confirm: true,
        ...scenario.input,
      });

      expect(received).toEqual([reloaded]);
      expect(out).toContain('Continuation requested');
    }
  });

  test('legacy first-node rejection hydrates from the committed rejection state', async () => {
    const stale = makeRun({
      status: 'paused',
      metadata: {
        approval: {
          nodeId: 'gate',
          message: 'Review',
          onRejectPrompt: 'Rework the plan',
        },
      },
    });
    const reloaded = makeRun({
      status: 'paused',
      metadata: {
        approval: {
          nodeId: 'gate',
          message: 'Review',
          onRejectPrompt: 'Rework the plan',
          resolved: 'rejected',
        },
        rejection_reason: 'Needs revision',
        rejection_count: 1,
      },
    });
    mockFindByPrefix.mockResolvedValue([stale]);
    mockReject.mockResolvedValue(rejectionResult({ cancelled: false }));
    mockResume.mockResolvedValue(reloaded);
    let hydration: ReturnType<typeof realHydrateResumableRun> | undefined;
    const { deps, resumeClaim } = makeHydrationDeps(reloaded);

    await buildManageRunTool({
      actor: operator,
      operations,
      codebaseId: CODEBASE_ID,
      onGateResolved: run => {
        hydration = realHydrateResumableRun(deps, run);
        return true;
      },
    }).handler({
      action: 'reject',
      runId: 'r1abcdef',
      confirm: true,
      message: 'Needs revision',
    });

    expect(hydration).toBeDefined();
    expect(await hydration).not.toBeNull();
    expect(resumeClaim).toHaveBeenCalledWith(reloaded.id, undefined, undefined);
  });

  test('approve hands the run to the continuation and acknowledges the request', async () => {
    const run = makeRun({ status: 'paused' });
    mockFindByPrefix.mockResolvedValue([run]);
    mockApprove.mockResolvedValue(approvalResult('approval_gate'));
    const { resolved, ctx } = makeCtx();

    const out = await buildManageRunTool(ctx).handler({
      action: 'approve',
      runId: 'r1abcdef',
      confirm: true,
    });

    expect(resolved).toEqual([{ run, action: 'approve' }]);
    expect(out).toContain('Continuation requested');
  });

  test('a reject that stages a rework continues; one that cancels does not', async () => {
    const run = makeRun({ status: 'paused' });
    mockFindByPrefix.mockResolvedValue([run]);
    const { resolved, ctx } = makeCtx();

    mockReject.mockResolvedValue(rejectionResult({ cancelled: false }));
    const rework = await buildManageRunTool(ctx).handler({
      action: 'reject',
      runId: 'r1abcdef',
      confirm: true,
      message: 'redo',
    });
    expect(resolved).toEqual([{ run, action: 'reject' }]);
    expect(rework).toContain('Continuation requested');

    // A cancelled run is already in its terminal state — nothing to continue.
    mockReject.mockResolvedValue(rejectionResult());
    const cancelled = await buildManageRunTool(ctx).handler({
      action: 'reject',
      runId: 'r1abcdef',
      confirm: true,
      message: 'drop it',
    });
    expect(resolved).toHaveLength(1);
    expect(cancelled).toContain('Nothing further runs');
    expect(mockResume).toHaveBeenCalledTimes(1);
  });

  test('a recorded decision stays successful when the post-decision reload fails', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockApprove.mockResolvedValue(approvalResult('approval_gate'));
    mockResume.mockRejectedValue(new Error('database unavailable'));
    const { resolved, ctx } = makeCtx();

    const out = await buildManageRunTool(ctx).handler({
      action: 'approve',
      runId: 'r1abcdef',
      confirm: true,
    });

    expect(mockApprove).toHaveBeenCalled();
    expect(resolved).toHaveLength(0);
    expect(out).toContain('Approved');
    expect(out).toContain('decision is recorded');
    expect(out).toContain('database unavailable');
    expect(out).toContain('/workflow get r1abcdef-1234');
    expect(out).toContain('/workflow resume r1abcdef-1234');
  });

  test('a preview call resolves nothing, so it never schedules a continuation', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    const { resolved, ctx } = makeCtx();

    await buildManageRunTool(ctx).handler({ action: 'approve', runId: 'r1abcdef' });

    expect(resolved).toHaveLength(0);
    expect(mockApprove).not.toHaveBeenCalled();
  });

  test('a container run is never handed to the continuation — it points at the CLI', async () => {
    // executeWorkflow fails a resume it cannot rewire, so scheduling one would
    // fail the run to say what the reply says for free.
    mockFindByPrefix.mockResolvedValue([
      makeRun({ status: 'paused', metadata: { isolation: 'container' } }),
    ]);
    mockApprove.mockResolvedValue(approvalResult('approval_gate'));
    const { resolved, ctx } = makeCtx();

    const out = await buildManageRunTool(ctx).handler({
      action: 'approve',
      runId: 'r1abcdef',
      confirm: true,
    });

    expect(mockApprove).toHaveBeenCalled(); // the decision is still recorded
    expect(resolved).toHaveLength(0);
    expect(mockResume).not.toHaveBeenCalled();
    expect(out).toContain('isolation container');
    expect(out).toContain('archon workflow resume r1abcdef-1234');
    expect(out).not.toContain('continues from here');
  });

  test('a declined continuation is reported as a manual resume, not as silence', async () => {
    // The orchestrator continues ONE run per turn. A gate it declines must reach
    // the agent as words, or the run is resolved and stranded with no signal.
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockApprove.mockResolvedValue(approvalResult('approval_gate'));
    const { ctx } = makeCtx(false);

    const out = await buildManageRunTool(ctx).handler({
      action: 'approve',
      runId: 'r1abcdef',
      confirm: true,
    });

    expect(out).toContain('stays paused');
    expect(out).toContain('/workflow resume r1abcdef-1234');
    expect(mockResume).toHaveBeenCalledTimes(1);
  });

  test('without a continuation the tool names the manual resume instead of implying one', async () => {
    // Silence here would read as "handled" and strand the run invisibly.
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockApprove.mockResolvedValue(approvalResult('approval_gate'));

    const out = await buildManageRunTool({
      actor: operator,
      operations,
      codebaseId: CODEBASE_ID,
    }).handler({
      action: 'approve',
      runId: 'r1abcdef',
      confirm: true,
    });

    expect(out).toContain('stays paused');
    expect(out).toContain('/workflow resume r1abcdef-1234');
    expect(mockResume).not.toHaveBeenCalled();
  });
});

describe('manage_run — resume (recoverable, no confirm)', () => {
  test('resume validates eligibility without confirm and does not restart the run', async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'failed' })]);
    mockResume.mockResolvedValue(makeRun());
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'resume', runId: 'r1abcdef' });
    expect(out).toContain('can resume');
    expect(out).toContain('does not restart automatically');
    expect(mockResume).toHaveBeenCalledWith('r1abcdef-1234', operator);
  });
});

describe('manage_run — error handling', () => {
  test('a thrown DB error is returned as text, never thrown into the agent loop', async () => {
    mockFindByPrefix.mockImplementation(() => Promise.reject(new Error('db down')));
    const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
    const out = await tool.handler({ action: 'get', runId: 'r1abcdef' });
    expect(out).toContain('manage_run error: db down');
  });
});

for (const actor of [
  operator,
  { kind: 'user', userId: 'acting-user' },
  { kind: 'unidentified' },
] satisfies RunActor[]) {
  test(`manage_run forwards ${actor.kind} actor to the action and continuation`, async () => {
    mockFindByPrefix.mockResolvedValue([makeRun({ status: 'paused' })]);
    mockApprove.mockResolvedValue(approvalResult('approval_gate'));
    await buildManageRunTool({
      actor,
      operations,
      codebaseId: CODEBASE_ID,
      onGateResolved: () => true,
    }).handler({
      action: 'approve',
      runId: 'r1abcdef',
      confirm: true,
    });
    expect(mockApprove).toHaveBeenCalledWith('r1abcdef-1234', undefined, actor, {
      via: 'manage_run',
    });
    expect(mockResume).toHaveBeenCalledWith('r1abcdef-1234', actor);
  });
}

describe('manage_run authorization refusal', () => {
  for (const action of ['approve', 'reject', 'respond', 'cancel', 'abandon', 'resume'] as const) {
    test(`${action} relays the core refusal for another member`, async () => {
      const { createWorkflowOperations } = await import('../operations/workflow-operations');
      const run = makeRun({ id: 'auth-run', user_id: 'starter', status: 'paused' });
      const unexpected = async (): Promise<never> => {
        throw new Error('Unexpected side effect');
      };
      const governed = createWorkflowOperations({
        getUserRole: async () => 'member',
        store: {
          getWorkflowRun: async () => run,
          findChildRuns: async () => [],
          getRunAncestry: async () => [],
          listWorkflowRuns: async () => ({ runs: [], total: 0, counts }),
          findWorkflowRunsByIdPrefix: async () => [run],
          persistWorkflowEvent: unexpected,
          cancelWorkflowRun: unexpected,
          requestOperatorPause: unexpected,
          resolveApprovalGate: unexpected,
          resolveAndCancelApprovalGate: unexpected,
          answerAttentionWait: unexpected,
          labelAttentionWait: unexpected,
          cancelResumableRunsForConversation: unexpected,
          deleteWorkflowNodeSessions: unexpected,
          signalWorkflowWait: unexpected,
          deleteWorkflowRun: unexpected,
          getCodebase: unexpected,
        },
        hostStore: {
          isolation: {
            getById: async () => null,
            findActiveByWorkflow: unexpected,
            listActive: unexpected,
            create: unexpected,
            updateStatus: unexpected,
            readCheckoutHolder: unexpected,
            withCheckoutRemoval: async () => {
              throw new Error('Unexpected worktree removal');
            },
            updateMetadata: unexpected,
            countActiveByCodebase: unexpected,
          },
        },
        requestDetachedRunStop: unexpected,
        isRunOwnedByThisProcess: () => false,
        probeRunOwner: async () => 'absent',
        reclaimRunWorktree: unexpected,
        reclaimContainerEnv: unexpected,
      });
      const tool = buildManageRunTool({
        actor: { kind: 'user', userId: 'other' },
        operations: governed,
        codebaseId: CODEBASE_ID,
      });
      const out = await tool.handler({ action, runId: run.id, decision: 'custom', confirm: true });
      expect(out).toContain('Only the user who started this run or an admin');
    });
  }
});

test('cooperative cancel exposes cleanup warnings from the supplied operation', async () => {
  mockFindByPrefix.mockResolvedValue([makeRun({ status: 'running' })]);
  mockCancel.mockResolvedValueOnce({
    kind: 'cooperative',
    run: makeRun(),
    cancelled: true,
    cleanupWarnings: ['Exited host commands may have left untracked background work.'],
  });
  const tool = buildManageRunTool({ actor: operator, operations, codebaseId: CODEBASE_ID });
  const out = await tool.handler({ action: 'cancel', runId: 'r1abcdef', confirm: true });
  expect(out).toContain('Warning: Exited host commands');
});
