import {
  mockLogger,
  mockRunLiveOwnerClose,
  mockStartRunLiveOwner,
  testRunParents,
  commitTestEvent,
  createTestWorkflowHost,
  setMockDetachedStopRequested,
  setFailTestFeedReads,
  resetCommittedTestEvents,
} from '../test-support/workflow-command-harness';
import { trackTempRoots } from '@archon/paths/test-utils';
import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import type { ProviderEvent } from '@archon/provider-contract';
import { resolveWorkflow } from '@archon/workflows/graph-plan';
import {
  finishNodeExecution,
  newNodeInvocation,
  startNodeExecution,
} from '@archon/workflows/node-execution';
import { serializeNodeStateRecord } from '@archon/workflows/node-record-serialization';
import { serializeRunUsage } from '@archon/workflows/schemas/run-usage';
import type { NodeStateRecord } from '@archon/workflows/schemas/node-execution';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { usageEvents } from '../test-support/usage-fixtures';
import { resumeOwned } from '../test-support/resume-owned';
import { presentRunResult, workflowEventLine } from './workflow-run-output';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import { deadlineWaitCursor } from '@archon/workflows/store';
import { resolveCliExitCode, WorkflowRunFailedError } from '../utils/exit-codes';

const trackTempRootsForOutput = trackTempRoots();

/** Resume the failed run `test-run-id` in this process. Its row records no conversation. */
function runOwned(
  host: ReturnType<typeof createTestWorkflowHost>,
  workflowName: string
): Promise<void> {
  return resumeOwned(host, { id: 'test-run-id', workflow_name: workflowName });
}

it('foreground output says when a node waits for a provider slot and when it takes one', () => {
  const row = (state: 'waiting' | 'admitted', iteration?: number): WorkflowEventRow => ({
    id: `event-${state}`,
    workflow_run_id: 'run-1',
    event_type: 'provider_slot_wait',
    step_index: null,
    step_name: 'review',
    created_at: '2026-10-02T10:00:00.000Z',
    data: {
      state,
      nodeId: 'review',
      provider: 'codex',
      attemptId: 'a1',
      capacity: 2,
      ...(iteration !== undefined ? { iteration } : {}),
    },
  });
  const open = new Map<string, { name: string; observedAt: string }>();
  expect(workflowEventLine(row('waiting'), false, open)).toBe(
    '[review] waiting for a codex slot (cap 2)'
  );
  expect(workflowEventLine(row('admitted', 3), false, open)).toBe(
    '[review iteration 3] took a codex slot'
  );
});

it('foreground output identifies a refused tool without changing ordinary failures', () => {
  const row: WorkflowEventRow = {
    id: 'event-1',
    workflow_run_id: 'run-1',
    event_type: 'provider_event',
    step_index: null,
    step_name: 'build',
    created_at: '2026-10-02T10:00:00.000Z',
    data: {
      attemptId: 'attempt-1',
      seq: 0,
      observedAt: '2026-10-02T10:00:00.000Z',
      event: { type: 'tool_call', toolCallId: 'denied-id', name: 'Bash' },
    },
  };
  const open = new Map<string, { name: string; observedAt: string }>();
  workflowEventLine(row, true, open);
  const terminal = {
    ...row,
    data: {
      attemptId: 'attempt-1',
      seq: 1,
      observedAt: '2026-10-02T10:00:00.042Z',
      event: {
        type: 'tool_call_update',
        toolCallId: 'denied-id',
        status: 'failed',
        refused: true,
        output: 'Provider policy denied this call',
      },
    },
  };
  const refused = workflowEventLine(terminal, true, open);
  expect(refused).toContain('Bash');
  expect(refused).toContain('refused');
  expect(refused).toContain('Provider policy denied this call');
  expect(refused).not.toContain('failed');
  expect(open.size).toBe(0);
  const ordinary = workflowEventLine(
    {
      ...terminal,
      data: {
        ...terminal.data,
        event: {
          type: 'tool_call_update',
          toolCallId: 'denied-id',
          status: 'failed',
          output: 'ordinary failure output',
        },
      },
    },
    true,
    open
  );
  expect(ordinary).toContain('failed');
  expect(ordinary).not.toContain('refused');
  expect(ordinary).not.toContain('ordinary failure output');
  const silentRefusal = workflowEventLine(
    {
      ...terminal,
      data: {
        ...terminal.data,
        event: {
          type: 'tool_call_update',
          toolCallId: 'denied-id',
          status: 'failed',
          refused: true,
        },
      },
    },
    true,
    open
  );
  expect(silentRefusal).toContain('refused');
  expect(silentRefusal).not.toContain(': undefined');
});

describe('a resumed run — progress rendering', () => {
  let consoleSpy: ReturnType<typeof spyOn>;
  let stderrSpy: ReturnType<typeof spyOn>;

  function setupWorkflowMocks(withAuthoredOutcome = false): void {
    // The discovery a resume reads, queued for each test
    const discoverMock = require('@archon/workflows/workflow-discovery')
      .discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    const workflow = withAuthoredOutcome
      ? makeTestWorkflowWithSource({
          name: 'plan',
          description: 'Plan work',
          returns: 'result',
          result: { outcome: 'ready' },
          nodes: [
            {
              id: 'result',
              command: 'test-command',
              output_format: {
                type: 'object',
                properties: { ready: { type: 'boolean' } },
                required: ['ready'],
              },
            },
          ],
        })
      : makeTestWorkflowWithSource({ name: 'plan', description: 'Plan work' });
    discoverMock.mockResolvedValueOnce({
      workflows: [workflow],
      errors: [],
    });
  }

  async function runOutcomeFixture(
    execution: WorkflowExecutionResult,
    status: 'completed' | 'failed' | 'paused',
    outcome: 'succeeded' | 'failed' | null = null
  ): Promise<unknown> {
    setupWorkflowMocks(true);
    const { executeWorkflow } = require('@archon/workflows/executor');
    const workflowDb = require('@archon/core/db/workflows');
    (executeWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce(execution);
    // Paused runs are read for their pause, never for an authored outcome.
    const readsRun = !('handedOff' in execution);
    if (readsRun) {
      (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
        id: execution.workflowRunId,
        status,
        // The CLI reads completed_outcome; the legacy column stays empty so it cannot stand in.
        outcome: null,
        completed_outcome: outcome,
        metadata: serializeRunUsage({ costUsd: 0.024, tokens: { input: 8420, output: 2180 } }),
      });
    }

    const readsBefore = workflowDb.getWorkflowRun.mock.calls.length;
    try {
      const host = createTestWorkflowHost();
      host.deps.releaseRunResources = undefined;
      await runOwned(host, 'plan');
      return undefined;
    } catch (error) {
      return error;
    } finally {
      expect(workflowDb.getWorkflowRun.mock.calls.length - readsBefore).toBe(readsRun ? 1 : 0);
    }
  }

  async function runPauseFixture(
    metadata: Record<string, unknown> | Error | null,
    byOperator = false
  ): Promise<string> {
    setupWorkflowMocks();
    const { executeWorkflow } = require('@archon/workflows/executor');
    (executeWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
      success: true,
      workflowRunId: 'run-ask',
      paused: true,
      ...(byOperator ? { byOperator: true } : {}),
    });
    const { mockWorkflowRun } = await import('../../../core/src/test/mocks/workflow-run');
    const host = createTestWorkflowHost();
    host.deps.releaseRunResources = undefined;
    host.deps.store.getWorkflowRun = async () => {
      if (metadata instanceof Error) throw metadata;
      return metadata === null
        ? null
        : { ...mockWorkflowRun, id: 'run-ask', status: 'paused', metadata };
    };
    await runOwned(host, 'plan');
    return consoleSpy.mock.calls.flat().join('\n');
  }

  const attentionWait = {
    owner: 'node',
    nodeId: 'question',
    kind: 'attention',
    waitingSince: '2026-11-22T10:00:00.000Z',
    pauseId: 'ask-1',
    form: 'message',
    message: 'Which destination should receive the report?',
  } as const;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    stderrSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    resetCommittedTestEvents();
    testRunParents.clear();
    setFailTestFeedReads(false);
    setMockDetachedStopRequested(false);
    mockStartRunLiveOwner.mockClear();
    mockRunLiveOwnerClose.mockClear();
    delete process.env.ARCHON_DETACHED_RUN_OWNER;
    mockLogger.info.mockClear();
    mockLogger.warn.mockClear();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  it.each<WorkflowRunStatus | null>(['running', 'cancelled', null])(
    'reports ownership handoff with observed status %s without claiming approval or completion',
    async observedStatus => {
      const result: WorkflowExecutionResult =
        observedStatus === 'failed' || observedStatus === 'cancelled'
          ? {
              success: false,
              handedOff: true,
              observedStatus,
              workflowRunId: 'run-1',
              error: `Workflow ${observedStatus} after execution ownership changed`,
            }
          : { success: true, handedOff: true, observedStatus, workflowRunId: 'run-1' };
      const error = await runOutcomeFixture(result, 'completed', 'succeeded');
      expect(error instanceof WorkflowRunFailedError).toBe(!result.success);
      expect(consoleSpy).toHaveBeenCalledWith(
        `\nWorkflow execution handed off. Observed status: ${observedStatus ?? 'run removed'}.`
      );
      const text = consoleSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
      expect(text).not.toContain('Workflow completed successfully');
      expect(text).not.toContain('Authored outcome:');
    }
  );

  it.each(['succeeded', 'failed'] as const)(
    'reports a completed execution separately from its %s authored outcome',
    async outcome => {
      const error = await runOutcomeFixture(
        { success: true, workflowRunId: 'run-1' },
        'completed',
        outcome
      );

      expect(error).toBeUndefined();
      const text = consoleSpy.mock.calls.flat().join('\n');
      expect(text).toContain(`Authored outcome: ${outcome}`);
      expect(text).toContain('cost $0.024');
    }
  );

  it('exits 1 for a failed run and still reports its cost', async () => {
    const thrown = await runOutcomeFixture(
      { success: false, workflowRunId: 'run-1', error: 'later node failed' },
      'failed'
    );

    expect(resolveCliExitCode(thrown)).toBe(1);
    expect(consoleSpy.mock.calls.flat().join('\n')).toContain('cost $0.024');
  });

  it('distinguishes an unavailable outcome read from an undeclared outcome', async () => {
    setupWorkflowMocks(true);
    const { executeWorkflow } = require('@archon/workflows/executor');
    const workflowDb = require('@archon/core/db/workflows');
    (executeWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
      success: true,
      workflowRunId: 'run-1',
    });
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockRejectedValueOnce(
      new Error('database unavailable')
    );

    const host = createTestWorkflowHost();
    host.deps.releaseRunResources = undefined;
    await runOwned(host, 'plan');

    expect(consoleSpy.mock.calls.flat().join('\n')).toContain('Authored outcome: unavailable');
  });

  it('preserves a failure before run creation without claiming an outcome read failed', async () => {
    setupWorkflowMocks(true);
    const { executeWorkflow } = require('@archon/workflows/executor');
    (executeWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
      success: false,
      error: 'Database error creating workflow run',
    });
    let thrown: unknown;
    try {
      const host = createTestWorkflowHost();
      host.deps.releaseRunResources = undefined;
      await runOwned(host, 'plan');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(WorkflowRunFailedError);
    expect(resolveCliExitCode(thrown)).toBe(1);
    expect(consoleSpy.mock.calls.flat().join('\n')).not.toContain('Authored outcome');
  });

  it('reports an attention pause as an ask with its answer command', async () => {
    const text = await runPauseFixture({ pause_cause: 'wait', wait: attentionWait });
    expect(text).toContain('Needs attention');
    expect(text).toContain('archon workflow attention run-ask');
    expect(text).toContain('archon workflow answer --ref run-ask:ask-1 --text <your answer>');
    expect(text).not.toContain('Usage');
    expect(text).not.toContain('Authored outcome');
  });

  it.each([
    { pause_cause: 'gate', approval: { nodeId: 'review', message: 'Ready?', pauseId: 'gate-1' } },
    { approval: { nodeId: 'review', message: 'Ready?', type: 'approval', resolved: 'approved' } },
    { approval: { nodeId: 'sub', message: '', type: 'child_workflow', childRunId: 'child-1' } },
    { approval: { nodeId: 'review' } },
  ])(
    'offers only abandon for a run an older version paused at an approval gate: %j',
    async metadata => {
      const text = await runPauseFixture(metadata);
      expect(text).toContain('Needs the operator:');
      expect(text).toContain('archon workflow abandon --run run-ask');
      expect(text).not.toContain('resume');
      expect(text).not.toContain('answer');
    }
  );

  it.each([
    {
      form: 'approval',
      command: 'archon workflow answer --ref run-ask:ask-1 --choose approve [--text <text>]',
    },
    {
      form: 'select',
      command: 'archon workflow answer --ref run-ask:ask-1 --choose email [--text <text>]',
    },
    {
      form: 'multi_select',
      command: 'archon workflow answer --ref run-ask:ask-1 --choose email [--choose <id>]',
    },
  ] as const)('answers an attention $form by its ref', async ({ form, command }) => {
    const text = await runPauseFixture({
      wait: {
        ...attentionWait,
        form,
        options: [{ id: 'email', does: 'Send the report by email' }],
      },
    });
    expect(text).toContain('Needs attention');
    expect(text).toContain(command);
  });

  it('offers only abandon for an attention wait an older version recorded without a pause id', async () => {
    const { pauseId: _pauseId, form: _form, ...legacyWait } = attentionWait;
    const text = await runPauseFixture({ wait: legacyWait });
    expect(text).toContain('Needs the operator:');
    expect(text).toContain('archon workflow abandon --run run-ask');
    expect(text).not.toContain('resume');
    expect(text).not.toContain('archon workflow answer');
  });

  it.each(['operator', 'source_release'] as const)(
    'does not treat historical wait and gate metadata as the current %s pause',
    async pauseCause => {
      const text = await runPauseFixture({
        pause_cause: pauseCause,
        ...(pauseCause === 'source_release'
          ? { source_release: { nodeId: 'next', releasedAt: '2026-11-22T10:00:00.000Z' } }
          : {
              operator_pause: {
                requested: { by: null, via: 'cli', at: '2026-11-22T10:00:00.000Z' },
                pausedAt: '2026-11-22T10:01:00.000Z',
              },
            }),
        wait: attentionWait,
        approval: { nodeId: 'old-review', message: 'Old gate', type: 'interactive_loop' },
      });
      expect(text).not.toContain('Needs attention');
      if (pauseCause === 'operator') {
        expect(text).toContain('Paused by an operator');
        expect(text).toContain('archon workflow resume --run run-ask');
      } else expect(text).toContain('archon workflow get run-ask');
    }
  );

  it('preserves an explicit operator pause even when its row is unavailable', async () => {
    const text = await runPauseFixture(new Error('row must not be read'), true);
    expect(text).toContain('paused by an operator');
    expect(text).toContain('archon workflow resume --run run-ask');
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'missing row', metadata: null },
    { name: 'read failure', metadata: new Error('pause read failed') },
    { name: 'missing metadata', metadata: {} },
    { name: 'malformed wait', metadata: { wait: { kind: 'attention' } } },
  ])('does not invent approval when pause metadata is $name', async ({ metadata }) => {
    const text = await runPauseFixture(metadata);
    expect(text).toContain('Workflow paused');
    // A row that names no readable pause asks for a look, with the moves that clear it.
    expect(text).toContain(
      metadata === null || metadata instanceof Error
        ? 'archon workflow get run-ask'
        : 'Needs a look:'
    );
    expect(text).not.toContain('approve');
    expect(text).not.toContain('Needs attention');
    if (metadata instanceof Error)
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: metadata, workflowRunId: 'run-ask' }),
        'cli.workflow_summary_lookup_failed'
      );
  });

  it('does not ask again for an answered attention wait', async () => {
    const text = await runPauseFixture({ wait: { ...attentionWait, answer: { text: 'Email' } } });
    expect(text).not.toContain('Needs attention');
    expect(text).toContain('archon workflow get run-ask');
  });

  it('keeps the durable wait cursor', async () => {
    const { mockWorkflowRun } = await import('../../../core/src/test/mocks/workflow-run');
    const { CLIAdapter } = await import('../adapters/cli-adapter');
    const wait = {
      owner: 'node',
      nodeId: 'delay',
      kind: 'time',
      waitingSince: '2026-11-22T10:00:00.000Z',
      resumeAt: '2026-11-22T11:00:00.000Z',
      pauseId: 'delay-1',
    } as const;
    const run = { ...mockWorkflowRun, status: 'paused' as const, metadata: { wait } };
    const host = createTestWorkflowHost();
    host.deps.store.getWorkflowRun = mock(async () => run);
    const cursor = deadlineWaitCursor(wait);
    const continuation = await presentRunResult({
      host,
      workflow: resolveWorkflow({ name: 'delay', description: 'Wait', nodes: [] }),
      result: { success: true, workflowRunId: run.id, paused: true, waitCursor: cursor },
      adapter: new CLIAdapter(),
      conversationId: 'original-conversation',
      detachedProcessOwner: false,
    });
    expect(continuation).toEqual({
      run,
      wait: { stepName: 'delay', cursor, context: wait },
    });
    expect(host.deps.store.getWorkflowRun).toHaveBeenCalledTimes(1);
    expect(consoleSpy.mock.calls.flat().join('\n')).toContain("waiting for 'delay' until");
    expect(consoleSpy.mock.calls.flat().join('\n')).not.toContain('Waiting for a response');
  });

  const unrecordedLine = 'no run history was recorded';

  const completionUsageCases = [
    {
      kind: 'numbers',
      metadata: serializeRunUsage({ costUsd: 0, tokens: { input: 12, output: 4 } }),
      expected: ['0/? AI nodes recorded', 'cost $0', unrecordedLine],
    },
    {
      kind: 'empty',
      metadata: {},
      expected: ['0/? AI nodes recorded', unrecordedLine, 'total was not recorded'],
    },
    {
      kind: 'missing',
      metadata: null,
      expected: ['  Usage: unavailable (persisted run unavailable)'],
    },
    {
      kind: 'rejected',
      metadata: null,
      expected: ['  Usage: unavailable (persisted run unavailable)'],
    },
  ];

  it.each(completionUsageCases)(
    'shows usage without a declared outcome: $kind',
    async ({ kind, metadata, expected }) => {
      setupWorkflowMocks();
      const { executeWorkflow } = require('@archon/workflows/executor');
      const workflowDb = require('@archon/core/db/workflows');
      (executeWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
        success: true,
        workflowRunId: 'run-usage',
      });
      const lookup = workflowDb.getWorkflowRun as ReturnType<typeof mock>;
      if (kind === 'rejected') lookup.mockRejectedValueOnce(new Error('summary read failed'));
      else
        lookup.mockResolvedValueOnce(
          metadata === null
            ? null
            : {
                id: 'run-usage',
                status: 'completed',
                outcome: 'failed',
                completed_outcome: 'failed',
                metadata,
              }
        );
      const readsBefore = lookup.mock.calls.length;
      const host = createTestWorkflowHost();
      host.deps.releaseRunResources = undefined;
      await runOwned(host, 'plan');
      expect(lookup.mock.calls.length - readsBefore).toBe(1);
      expect(consoleSpy).toHaveBeenCalledWith('\nWorkflow completed successfully.');
      const text = consoleSpy.mock.calls.flat().join('\n');
      expect(text).not.toContain('Authored outcome');
      for (const line of expected) expect(text).toContain(line);
    }
  );

  it.each(['missing', 'rejected'] as const)(
    'keeps a failed execution nonzero when the summary is %s',
    async kind => {
      setupWorkflowMocks();
      const { executeWorkflow } = require('@archon/workflows/executor');
      const workflowDb = require('@archon/core/db/workflows');
      (executeWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
        success: false,
        workflowRunId: 'run-missing',
        error: 'execution failed',
      });
      const lookup = workflowDb.getWorkflowRun as ReturnType<typeof mock>;
      if (kind === 'rejected') lookup.mockRejectedValueOnce(new Error('summary unavailable'));
      else lookup.mockResolvedValueOnce(null);
      let thrown: unknown;
      try {
        const host = createTestWorkflowHost();
        host.deps.releaseRunResources = undefined;
        await runOwned(host, 'plan');
      } catch (error) {
        thrown = error;
      }
      expect(resolveCliExitCode(thrown)).toBe(1);
      expect(consoleSpy).toHaveBeenCalledWith('  Usage: unavailable (persisted run unavailable)');
    }
  );

  const OWNED_RUN = 'test-run-id';
  const CHILD_RUN = 'child-run-id';

  /** One run and its sub-run as the executor commits them, built by the real serializers. */
  function commitProgressRows(): void {
    const workflow = resolveWorkflow({
      name: 'plan',
      description: 'Plan work',
      nodes: [
        { id: 'plan', kind: 'agent', source: { kind: 'command', name: 'plan-cmd' } },
        { id: 'build', kind: 'exec', runtime: 'sh', script: 'make' },
        { id: 'deploy', kind: 'exec', runtime: 'sh', script: 'make deploy' },
      ],
    });
    const node = (id: string): (typeof workflow.nodes)[number] => {
      const found = workflow.nodes.find(candidate => candidate.id === id);
      if (!found) throw new Error(`fixture has no node ${id}`);
      return found;
    };
    const commitRecord = (record: NodeStateRecord): void => {
      const { workflow_run_id, event_type, step_name, data } = serializeNodeStateRecord(record);
      commitTestEvent({ workflow_run_id, event_type, step_name, data: { ...data } });
    };
    const runNode = (
      runId: string,
      id: string,
      lifecycle: Parameters<typeof finishNodeExecution>[1],
      durationMs: number,
      binding: { provider?: string; model?: string; tier?: 'large' } = {}
    ): void => {
      const start = startNodeExecution({
        runId,
        path: id,
        node: node(id),
        invocation: newNodeInvocation(),
        ...binding,
      });
      if (lifecycle.status !== 'skipped') commitRecord(start);
      commitRecord(finishNodeExecution(start, lifecycle, { durationMs }));
    };
    const providerEvent = (
      step: string,
      attemptId: string,
      seq: number,
      observedAt: string,
      event: ProviderEvent
    ): void => {
      commitTestEvent({
        workflow_run_id: OWNED_RUN,
        event_type: 'provider_event',
        step_name: step,
        data: { attemptId, seq, observedAt, event },
      });
    };

    testRunParents.set(CHILD_RUN, OWNED_RUN);
    commitTestEvent({
      workflow_run_id: OWNED_RUN,
      event_type: 'workflow_started',
      step_name: null,
      data: { workflowName: 'plan', transcriptPath: '/logs/test-run-id.jsonl' },
    });
    commitTestEvent({
      workflow_run_id: OWNED_RUN,
      event_type: 'container_created',
      step_name: 'container',
      data: { containerId: 'abcdef0123456789' },
    });
    runNode(OWNED_RUN, 'plan', { status: 'completed' }, 12_400, {
      provider: 'claude',
      model: 'opus',
      tier: 'large',
    });
    // A call id is unique only within its attempt, so two attempts can repeat one.
    providerEvent('plan', 'attempt-1', 0, '2026-10-02T10:00:00.000Z', {
      type: 'tool_call',
      toolCallId: 'call-1',
      name: 'Bash',
      title: 'ls -la',
    });
    providerEvent('build', 'attempt-2', 0, '2026-10-02T10:00:00.010Z', {
      type: 'tool_call',
      toolCallId: 'call-1',
      name: 'Read',
    });
    providerEvent('plan', 'attempt-1', 1, '2026-10-02T10:00:00.042Z', {
      type: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'failed',
      exitCode: 1,
    });
    providerEvent('build', 'attempt-2', 1, '2026-10-02T10:00:00.110Z', {
      type: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
    });
    // A completion whose start the subscription never saw still names its call.
    providerEvent('plan', 'attempt-1', 2, '2026-10-02T10:00:01.000Z', {
      type: 'tool_call_update',
      toolCallId: 'call-2',
      status: 'completed',
    });
    providerEvent('plan', 'attempt-1', 3, '2026-10-02T10:00:01.000Z', {
      type: 'agent_message_chunk',
      text: 'not a tool line',
    });
    runNode(OWNED_RUN, 'build', { status: 'completed' }, 90_000);
    runNode(
      CHILD_RUN,
      'build',
      { status: 'failed', error: 'output missed its schema', failureKind: 'schema_unmet' },
      1_000
    );
    commitTestEvent({
      workflow_run_id: 'unrelated-run-id',
      event_type: 'node_started',
      step_name: 'unrelated',
      data: {},
    });
    runNode(
      OWNED_RUN,
      'deploy',
      {
        status: 'skipped',
        reason: 'when_condition',
        cause: { kind: 'condition', expr: '$plan.output == deploy' },
      },
      0
    );
    commitRecord({
      runId: OWNED_RUN,
      path: 'plan',
      node: { id: 'plan', kind: 'agent', source: { kind: 'command', name: 'plan-cmd' } },
      cache: { action: 'replayed', output: { text: 'cached plan' } },
    });
    // Rows written before node execution metadata existed are labelled by step name.
    commitTestEvent({
      workflow_run_id: OWNED_RUN,
      event_type: 'node_completed',
      step_name: 'review',
      data: { duration_ms: 500, node_output: 'approved' },
    });
    commitTestEvent({
      workflow_run_id: OWNED_RUN,
      event_type: 'pause_notice_undelivered',
      step_name: 'review',
      data: { nodeId: 'review', platform: 'cli' },
    });
    commitTestEvent({
      workflow_run_id: OWNED_RUN,
      event_type: 'container_stopped',
      step_name: 'container',
      data: { containerId: 'abcdef0123456789' },
    });
    commitTestEvent({
      workflow_run_id: OWNED_RUN,
      event_type: 'writeback_requested',
      step_name: 'container',
      data: { total_count: 2 },
    });
    commitTestEvent({
      workflow_run_id: OWNED_RUN,
      event_type: 'workflow_completed',
      step_name: null,
      data: {},
    });
  }

  // Recorded from the emitter renderer this replaced, fed the same run's events. The
  // undelivered pause notice line has no emitter counterpart; it reads its row only.
  const PLAIN_PROGRESS = [
    '[workflow] Transcript: /logs/test-run-id.jsonl',
    '[container] created abcdef012345',
    '[plan-cmd] Started  (claude/opus ← large)',
    '[plan-cmd] Completed (12.4s)',
    '[build] Started',
    '[build] Completed (1m30s)',
    '[build] Started',
    '[build] Failed (schema_unmet): output missed its schema',
    '[deploy] Skipped (condition: $plan.output == deploy)',
    '[plan-cmd] Skipped (prior_success)',
    '[review] Completed (500ms)',
    '[review] Pause notice not delivered; the run is still waiting',
    '[container] stopped abcdef012345',
    '[container] writeback_requested',
  ];
  const progressLines = (): string[] =>
    stderrSpy.mock.calls
      .map(([chunk]: [unknown]) => String(chunk))
      .filter((chunk: string) => chunk.startsWith('['))
      .map((chunk: string) => chunk.replace(/\n$/, ''));

  function executeCommitting(commit: () => void): void {
    const { executeWorkflow } = require('@archon/workflows/executor');
    (executeWorkflow as ReturnType<typeof mock>).mockImplementationOnce(async () => {
      commit();
      return { success: true, workflowRunId: OWNED_RUN };
    });
  }

  it('renders the committed rows of the run and its sub-runs', async () => {
    setupWorkflowMocks();
    executeCommitting(commitProgressRows);

    await runOwned(createTestWorkflowHost(), 'plan');

    expect(progressLines()).toEqual(PLAIN_PROGRESS);
  });

  it.each([false, true])(
    'prints recorded coverage on completion and keeps failure semantics, failure=%s',
    async failure => {
      const { createScratchWorkflowStore } = await import('../test-support/workflow-store');
      const store = await createScratchWorkflowStore(trackTempRootsForOutput);
      const run = await store.createWorkflowRun({
        workflow_name: 'usage',
        user_message: '',
        metadata: { total_cost_usd: 0.25, total_tokens_in: 8, total_tokens_out: 4 },
      });
      await store.claimPendingWorkflowRun(run.id, '/tmp/usage-fixture');
      for (const event of usageEvents(run.id, true)) await store.persistWorkflowEvent(event);
      if (failure) await store.failWorkflowRun(run.id, 'failed');
      else await store.completeWorkflowRun(run.id, { duration_ms: 1 });
      const host = createTestWorkflowHost();
      host.deps.store = store;
      const { CLIAdapter } = await import('../adapters/cli-adapter');
      const result = failure
        ? { success: false as const, workflowRunId: run.id, error: 'failed' }
        : { success: true as const, workflowRunId: run.id, summary: 'Authored summary' };
      const promise = presentRunResult({
        host,
        workflow: resolveWorkflow({ name: 'usage', description: '', nodes: [] }),
        result,
        adapter: new CLIAdapter(),
        conversationId: 'conversation',
        detachedProcessOwner: false,
      });
      if (failure) await expect(promise).rejects.toBeInstanceOf(WorkflowRunFailedError);
      else await promise;
      const text = consoleSpy.mock.calls.flat().join('\n');
      expect(text).toContain('cost $0.25 (partial; 1/2 AI nodes recorded)');
    }
  );

  it('sends the result card before reading usage', async () => {
    const { createScratchWorkflowStore } = await import('../test-support/workflow-store');
    const store = await createScratchWorkflowStore(trackTempRootsForOutput);
    const run = await store.createWorkflowRun({
      workflow_name: 'usage',
      user_message: '',
      metadata: { total_cost_usd: 0.25, total_tokens_in: 8, total_tokens_out: 4 },
    });
    await store.claimPendingWorkflowRun(run.id, '/tmp/usage-fixture');
    for (const event of usageEvents(run.id, true)) await store.persistWorkflowEvent(event);
    await store.completeWorkflowRun(run.id, { duration_ms: 1 });

    const order: string[] = [];
    const listHistories = store.listUsageHistories.bind(store);
    spyOn(store, 'listUsageHistories').mockImplementation(async (...args) => {
      order.push('usage');
      return listHistories(...args);
    });
    const { CLIAdapter } = await import('../adapters/cli-adapter');
    const adapter = new CLIAdapter();
    spyOn(adapter, 'sendMessage').mockImplementation(async () => {
      order.push('card');
    });
    const host = createTestWorkflowHost();
    host.deps.store = store;

    await presentRunResult({
      host,
      workflow: resolveWorkflow({ name: 'usage', description: '', nodes: [] }),
      result: { success: true, workflowRunId: run.id, summary: 'Authored summary' },
      adapter,
      conversationId: 'conversation',
      detachedProcessOwner: false,
    });

    expect(order).toEqual(['card', 'usage']);
  });

  it('renders rows committed before the executor throws', async () => {
    setupWorkflowMocks();
    const { executeWorkflow } = require('@archon/workflows/executor');
    (executeWorkflow as ReturnType<typeof mock>).mockImplementationOnce(async () => {
      commitTestEvent({
        workflow_run_id: OWNED_RUN,
        event_type: 'workflow_started',
        step_name: null,
        data: { transcriptPath: '/logs/test-run-id.jsonl' },
      });
      throw new Error('executor crashed');
    });

    await expect(runOwned(createTestWorkflowHost(), 'plan')).rejects.toThrow('executor crashed');

    expect(progressLines()).toEqual(['[workflow] Transcript: /logs/test-run-id.jsonl']);
  });

  it('reports a failed final drain without masking the run outcome', async () => {
    setupWorkflowMocks();
    executeCommitting(() => {
      setFailTestFeedReads(true);
    });

    await runOwned(createTestWorkflowHost(), 'plan');

    expect(progressLines()).toEqual([
      '[workflow] Progress output may be incomplete: event feed unavailable',
    ]);
    expect(consoleSpy).toHaveBeenCalledWith('\nWorkflow completed successfully.');
  });

  it('runs the workflow when the progress subscription cannot start', async () => {
    setupWorkflowMocks();
    executeCommitting(commitProgressRows);
    const host = createTestWorkflowHost();
    host.deps.store.getWorkflowEventHead = async () => {
      throw new Error('event feed unavailable');
    };

    await runOwned(host, 'plan');

    expect(progressLines()).toEqual([
      '[workflow] Progress output unavailable: event feed unavailable',
    ]);
    expect(consoleSpy).toHaveBeenCalledWith('\nWorkflow completed successfully.');
  });
});

describe('a resumed run — result cards', () => {
  type Mocked = ReturnType<typeof mock>;
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  /** Resumes `assist`, queuing `execution` as its result. */
  async function runAssist(execution: WorkflowExecutionResult): Promise<void> {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    const { executeWorkflow } = await import('@archon/workflows/executor');
    (discoverWorkflowsWithConfig as Mocked).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'assist', description: 'Help' })],
      errors: [],
    });
    (executeWorkflow as Mocked).mockResolvedValueOnce(execution);
    await runOwned(createTestWorkflowHost(), 'assist');
  }

  it('sends result card when executeWorkflow returns a summary', async () => {
    const { CLIAdapter } = await import('../adapters/cli-adapter');
    const sendMessage = spyOn(CLIAdapter.prototype, 'sendMessage').mockResolvedValue(undefined);
    try {
      await runAssist({
        success: true,
        workflowRunId: 'run-42',
        summary: 'All steps completed. Branch pushed.',
      });
      expect(sendMessage).toHaveBeenCalledWith(
        expect.any(String),
        'All steps completed. Branch pushed.',
        expect.objectContaining({
          category: 'workflow_result',
          workflowResult: { workflowName: 'assist', runId: 'run-42' },
        })
      );
    } finally {
      sendMessage.mockRestore();
    }
  });

  it.each([
    { name: 'has no summary', paused: false, summary: undefined },
    { name: 'is paused even with a summary', paused: true, summary: 'Steps completed so far.' },
  ])('does not send a result card when the run $name', async ({ paused, summary }) => {
    const { CLIAdapter } = await import('../adapters/cli-adapter');
    const sendMessage = spyOn(CLIAdapter.prototype, 'sendMessage').mockResolvedValue(undefined);
    try {
      await runAssist({
        success: true,
        workflowRunId: 'run-1',
        ...(paused ? { paused: true } : {}),
        ...(summary ? { summary } : {}),
      });
      const categories = sendMessage.mock.calls.map(
        call => (call[2] as { category?: string } | undefined)?.category
      );
      expect(categories).not.toContain('workflow_result');
    } finally {
      sendMessage.mockRestore();
    }
  });
});
