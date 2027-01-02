import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import {
  finishNodeExecution,
  newNodeInvocation,
  startNodeExecution,
} from '@archon/workflows/node-execution';
import { serializeNodeStateRecord } from '@archon/workflows/node-record-serialization';
import type { resumeWorkflowContinuation } from '@archon/core/workflows/continuation-host';
import type { wakeDueWorkflowContinuations } from '@archon/core/workflows/continuation-resume';
import type { runWakePass } from '@archon/core/workflows/wake-pass';
import type { IWorkflowPlatform } from '@archon/workflows/deps';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowResumeCursor } from '@archon/workflows/store';
const workflow = makeTestResolvedWorkflow({ name: 'deliver' });
const scan = mock<typeof wakeDueWorkflowContinuations>(async () => []);
const NOT_ACCEPTED = {
  kind: 'refused',
  refusal: { kind: 'already_continuing', message: 'Run is already continuing.' },
} as const;
const resume = mock<typeof resumeWorkflowContinuation>(async () => NOT_ACCEPTED);
mock.module('@archon/core/workflows/continuation-host', () => ({
  resumeWorkflowContinuation: resume,
}));
// A pass with no question to expire, whose continuations `scan` answers for.
mock.module('@archon/core/workflows/wake-pass', () => ({
  runWakePass: (async (...args) => ({
    expired: [],
    expiryErrors: [],
    scan: await scan(...args).then(
      outcomes => ({ outcomes }),
      (error: unknown) => ({ error })
    ),
  })) satisfies typeof runWakePass,
}));
const recordWakePass = mock(
  async (_kind: 'watch' | 'once', _ok: boolean, _errors: readonly string[]) => undefined
);
// The rest stays real on purpose: only the pass's record write is replaced.
mock.module('@archon/core/workflows/wake-last-pass', async () => ({
  ...(await import('@archon/core/workflows/wake-last-pass')),
  recordWakePass,
}));
import { wakeAdmission } from '@archon/core/workflows/continuation-resume';
import {
  startWorkflowContinuationScheduler,
  stopWorkflowContinuationScheduler,
} from './workflow-resume-service';
afterEach(() => {
  stopWorkflowContinuationScheduler();
  mock.restore();
  scan.mockReset();
  scan.mockResolvedValue([]);
  resume.mockReset();
  resume.mockResolvedValue(NOT_ACCEPTED);
  recordWakePass.mockClear();
});

/** One executed node that is not an AI node: the run recorded no spend for a card to report. */
function executedNonAiNodeEvent(runId: string): WorkflowEventRow {
  const started = startNodeExecution({
    runId,
    path: 'build',
    node: { id: 'build', kind: 'exec', runtime: 'sh', script: 'true' },
    invocation: newNodeInvocation(),
  });
  return {
    ...serializeNodeStateRecord(finishNodeExecution(started, { status: 'completed' })),
    id: 'build',
    created_at: '2026-11-25T00:00:00Z',
    step_index: 0,
  };
}

test('routes a scheduled continuation to its execution destination and delivers the settled result', async () => {
  const due: WorkflowRun = {
    origin: { conversationId: 'worker-conversation', parentConversationId: 'parent-conversation' },
    id: 'scheduled-run',
    workflow_name: 'deliver',
    conversation_id: 'worker-conversation',
    parent_conversation_id: 'parent-conversation',
    codebase_id: null,
    status: 'paused',
    outcome: null,
    completed_outcome: null,
    user_message: 'deliver',
    metadata: {},
    active_phase_started_at: null,
    started_at: new Date(),
    completed_at: null,
    last_activity_at: null,
    working_path: '/tmp/worktree',
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
  };
  const freshRun = { ...due, user_message: 'fresh context' };
  const cursor: WorkflowResumeCursor = {
    kind: 'wait',
    nodeId: 'wait',
    resumeAt: '2026-10-04T10:00:00.000Z',
  };
  let delivered!: () => void;
  const delivery = new Promise<void>(resolve => {
    delivered = resolve;
  });
  const sendMessage = mock<IWorkflowPlatform['sendMessage']>(async () => {
    delivered();
  });
  const platform: IWorkflowPlatform = {
    sendMessage,
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'web',
  };
  const resolver = mock(async (_run: WorkflowRun) => ({
    kind: 'platform' as const,
    destination: {
      platform,
      conversationId: 'execution-worker',
      resultConversationId: 'visible-parent',
    },
  }));
  resume.mockImplementationOnce(async (_engine, runId, resolveContext, receivedCursor) => {
    expect(runId).toBe(due.id);
    expect(receivedCursor).toEqual(cursor);
    expect(await resolveContext(freshRun)).toMatchObject({
      kind: 'ready',
      platform,
      conversationId: 'execution-worker',
    });
    return {
      kind: 'accepted',
      run: freshRun,
      workflow,
      settled: Promise.resolve({
        success: true,
        workflowRunId: due.id,
        summary: 'Scheduled work finished',
      }),
    };
  });
  scan.mockImplementationOnce(async (_store, _now, admit) => [
    { runId: due.id, ...wakeAdmission(await admit(due, cursor)) },
  ]);
  spyOn(globalThis, 'setInterval').mockImplementation(
    () => ({ unref: () => undefined }) as unknown as ReturnType<typeof setInterval>
  );
  spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);
  const host = createSqlWorkflowHost();
  spyOn(host.deps.store, 'getWorkflowRun').mockResolvedValue({
    ...freshRun,
    status: 'completed',
    completed_at: new Date(),
  });
  spyOn(host.deps.store, 'listUsageHistories').mockResolvedValue(
    new Map([[due.id, [executedNonAiNodeEvent(due.id)]]])
  );
  startWorkflowContinuationScheduler({
    wake: { host, resolveDestination: resolver },
  });
  await delivery;
  expect(sendMessage).toHaveBeenCalledWith('visible-parent', 'Scheduled work finished', {
    category: 'workflow_result',
    segment: 'new',
    workflowResult: { workflowName: 'deliver', runId: due.id },
  });
});

test('delegates immediately, guards overlap, ticks other host work and stops the interval', async () => {
  let release!: () => void;
  scan.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => {
      release = resolve;
    });
    return [];
  });
  let tick: (() => void) | undefined;
  spyOn(globalThis, 'setInterval').mockImplementation((callback: () => void) => {
    tick = callback;
    return { unref: () => undefined } as unknown as ReturnType<typeof setInterval>;
  });
  const clear = spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);
  const otherHostWork = mock(() => undefined);
  startWorkflowContinuationScheduler({
    wake: { host: createSqlWorkflowHost() },
    onTick: otherHostWork,
  });
  expect(scan).toHaveBeenCalledTimes(1);
  tick?.();
  expect(scan).toHaveBeenCalledTimes(1);
  expect(otherHostWork).toHaveBeenCalledTimes(2);
  release();
  // The pass settles, records itself and frees the scheduler within one turn of the loop.
  await new Promise(resolve => setTimeout(resolve, 0));
  // Each pass records itself, so attention can tell that a waker passes.
  expect(recordWakePass.mock.calls).toEqual([['watch', true, []]]);
  tick?.();
  expect(scan).toHaveBeenCalledTimes(2);
  // A later pass records again, not only the first.
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(recordWakePass).toHaveBeenCalledTimes(2);
  stopWorkflowContinuationScheduler();
  expect(clear).toHaveBeenCalledTimes(1);
});

test('without a wake input the tick runs other host work but never wakes or records a pass', async () => {
  let tick: (() => void) | undefined;
  spyOn(globalThis, 'setInterval').mockImplementation((callback: () => void) => {
    tick = callback;
    return { unref: () => undefined } as unknown as ReturnType<typeof setInterval>;
  });
  spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);
  const otherHostWork = mock(() => undefined);
  startWorkflowContinuationScheduler({ onTick: otherHostWork });
  tick?.();
  tick?.();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(scan).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  expect(recordWakePass).not.toHaveBeenCalled();
  expect(otherHostWork).toHaveBeenCalledTimes(3);
});
