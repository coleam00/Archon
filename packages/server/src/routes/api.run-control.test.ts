import {
  setSessionUserId,
  setDistinctUsers,
  makeUser,
  mockFindOrCreateUser,
  realGetUserById,
  mockGetUserById,
  mockGetWorkflowRun,
  mockUpdateWorkflowRunMetadataIfRunning,
  mockCancelWorkflowRun,
  mockGetConversationById,
  mockHandleMessage,
  type MockWorkflowRun,
  mockResolveApprovalGate,
  mockResolveAndCancelApprovalGate,
  mockFindChildRuns,
  mockSignalWorkflowWait,
  mockResolveRunWorkflow,
  realResolveRunWorkflow,
  mockReclaimContainerEnv,
  mockRequestDetachedRunStop,
  mockHydrateResumableRun,
  mockExecuteWorkflow,
  MOCK_RUNNING_RUN,
  MOCK_COMPLETED_RUN,
  MOCK_FAILED_RUN,
  makeApp,
  MOCK_PAUSED_RUN,
  TEST_WORKTREE,
} from '../test/api-workflow-runs-harness';
import { RUN_ACTIONS } from '@archon/core/operations/run-authorization';
import { describe, test, expect, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import type { RunActor } from '@archon/core';
import * as sqlHost from '@archon/core/workflows/sql-host';
import * as resumeService from '../services/workflow-resume-service';

const STALLED_CALL = {
  streamId: 'stream',
  nodeId: 'review',
  provider: 'codex',
  toolCallId: 'tool',
  name: 'bash',
  startedAt: '2026-12-03T00:00:00.000Z',
  lastProgressAt: '2026-12-03T00:00:00.000Z',
  raisedAt: '2026-12-03T00:30:00.000Z',
  thresholdMs: 1_800_000,
};

describe('POST /api/workflows/runs/:runId/end-turn', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockUpdateWorkflowRunMetadataIfRunning.mockReset();
    mockUpdateWorkflowRunMetadataIfRunning.mockResolvedValue(true);
    mockCancelWorkflowRun.mockReset();
  });

  test('records a request without cancelling the run', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      metadata: { tool_call_attention: [STALLED_CALL] },
    });
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/end-turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stalls: [STALLED_CALL] }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      message:
        'Recorded an end-turn request for review. A live owner ends the observed stall if it is still active.',
    });
    expect(mockUpdateWorkflowRunMetadataIfRunning).toHaveBeenCalledTimes(1);
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('returns 400 when nothing is stalled', async () => {
    mockGetWorkflowRun.mockResolvedValue({ ...MOCK_RUNNING_RUN, metadata: {} });
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/end-turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stalls: [STALLED_CALL] }),
    });
    expect(response.status).toBe(400);
    expect(mockUpdateWorkflowRunMetadataIfRunning).not.toHaveBeenCalled();
  });

  test('returns 409 when the stalled tools changed after the operator looked', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      metadata: { tool_call_attention: [STALLED_CALL, { ...STALLED_CALL, toolCallId: 'tool-2' }] },
    });
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/end-turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stalls: [STALLED_CALL] }),
    });
    expect(response.status).toBe(409);
    expect(await response.text()).toContain('changed since this request was prepared');
    expect(mockUpdateWorkflowRunMetadataIfRunning).not.toHaveBeenCalled();
  });

  test('returns 409 when the run stops before the conditional write', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      metadata: { tool_call_attention: [STALLED_CALL] },
    });
    mockUpdateWorkflowRunMetadataIfRunning.mockResolvedValue(false);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/end-turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stalls: [STALLED_CALL] }),
    });
    expect(response.status).toBe(409);
  });

  test('returns 404 for an unknown run', async () => {
    mockGetWorkflowRun.mockResolvedValue(null);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/unknown/end-turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stalls: [STALLED_CALL] }),
    });
    expect(response.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Tests: how the server continues a resume the `run_resume` operation admitted
// (`serverContinueRun`). The operation's refusals are the conformance suite's.
// ---------------------------------------------------------------------------

/** Resume `runId` through the operator table's route, as the Web console does. */
function resumeThroughApp(app: ReturnType<typeof makeApp>['app'], runId: string) {
  return app.request('/api/workflows/runs/resume', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ run: runId }),
  });
}

describe('POST /api/workflows/runs/resume continues the run on the server', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockGetConversationById.mockReset();
    mockHandleMessage.mockReset();
    mockResolveRunWorkflow.mockClear();
    mockHydrateResumableRun.mockClear();
    mockExecuteWorkflow.mockClear();
  });

  test('resumes headlessly (no dispatch) when run has no parent_conversation_id (#2008)', async () => {
    mockGetConversationById.mockResolvedValueOnce({
      id: 'conv-uuid-1',
      platform_type: 'cli',
      platform_conversation_id: 'cli-thread',
    });
    // A CLI-launched run has no parent conversation to dispatch a chat message through; the
    // server resumes it directly, in-process.
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
    });
    const { app } = makeApp();
    const response = await resumeThroughApp(app, 'run-uuid-4');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      runs: [
        { runId: MOCK_FAILED_RUN.id, workflowName: MOCK_FAILED_RUN.workflow_name, from: 'failed' },
      ],
    });
    expect(mockHandleMessage).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow.mock.calls[0]?.[3]).toBe(TEST_WORKTREE);
  });

  test('resumes a running run whose owner is gone pinned to the claim it checked', async () => {
    mockGetConversationById.mockResolvedValueOnce({
      id: 'conv-uuid-1',
      platform_type: 'cli',
      platform_conversation_id: 'cli-thread',
    });
    // No live owner endpoint exists for this id, so the operation finds the owner gone.
    const runId = `run-killed-${crypto.randomUUID()}`;
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      id: runId,
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
      metadata: { execution_claim: 'claim-checked' },
    });
    const { app } = makeApp();
    const response = await resumeThroughApp(app, runId);
    expect(response.status).toBe(200);
    // The checked claim reaches the store with the live-owner lease the server opened.
    const cursor = mockHydrateResumableRun.mock.calls[0]?.[2];
    expect(cursor?.kind).toBe('ownerless');
    if (cursor?.kind !== 'ownerless') throw new Error('expected an ownerless cursor');
    expect(cursor.executionClaim).toBe('claim-checked');
    expect(cursor.lease.runId).toBe(runId);
  });

  test('a claim the store refuses comes back as the typed refusal, with its holder and final', async () => {
    const { WorkflowResourceBusyError, ResumeCheckoutReleasedError } = await import(
      '@archon/workflows/store'
    );
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      origin: null,
      conversation_id: null,
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
    });
    mockHydrateResumableRun.mockRejectedValueOnce(
      new WorkflowResourceBusyError('run-busy', { kind: 'run', id: 'holder' })
    );
    const { app } = makeApp();
    const busy = await resumeThroughApp(app, 'run-busy');
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({
      error: "Workflow run 'run-busy' cannot resume while resource owner 'holder' has priority.",
      refusal: {
        code: 'resource_busy',
        message:
          "Workflow run 'run-busy' cannot resume while resource owner 'holder' has priority.",
        final: false,
        holderRunId: 'holder',
      },
    });
    // A removed worktree is final; one still being removed may clear.
    for (const gone of [true, false]) {
      const released = new ResumeCheckoutReleasedError('run-released', 'failed', gone, null);
      mockHydrateResumableRun.mockRejectedValueOnce(released);
      const response = await resumeThroughApp(app, 'run-released');
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        refusal: { code: 'checkout_released', final: gone, gone },
      });
    }
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('an unexpected failure while resuming is a server error, not a refusal', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      origin: null,
      conversation_id: null,
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
    });
    mockHydrateResumableRun.mockRejectedValueOnce(new Error('connection refused'));
    const { app } = makeApp();
    const response = await resumeThroughApp(app, 'run-db-down');
    expect(response.status).toBe(500);
    expect(await response.json()).not.toHaveProperty('refusal');
  });

  test('a workflow discovery failure is a server error, not the CLI hint', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      origin: null,
      conversation_id: null,
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
    });
    // The real resolver runs; only discovery (mocked by the harness) fails, as a config read would.
    mockResolveRunWorkflow.mockImplementationOnce(realResolveRunWorkflow);
    (discoverWorkflowsWithConfig as Mock<typeof discoverWorkflowsWithConfig>).mockRejectedValueOnce(
      Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' })
    );
    const { app } = makeApp();
    const response = await resumeThroughApp(app, 'run-config-eio');
    expect(response.status).toBe(500);
    expect(await response.json()).not.toHaveProperty('refusal');
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('resumes an origin-free run without looking up a conversation', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      origin: null,
      conversation_id: null,
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
    });
    const { app } = makeApp();
    const response = await resumeThroughApp(app, 'run-local');
    expect(response.status).toBe(200);
    expect(mockGetConversationById).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow.mock.calls[0]?.[6]).toBeUndefined();
  });

  test('a run this server cannot continue is refused not_continuable_here, naming the CLI', async () => {
    mockGetConversationById.mockResolvedValueOnce({
      id: 'conv-uuid-1',
      platform_type: 'cli',
      platform_conversation_id: 'cli-thread',
    });
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
    });
    // The run's workflow no longer resolves on this host.
    mockResolveRunWorkflow.mockResolvedValueOnce({ ok: false, message: 'workflow deleted' });
    const { app } = makeApp();
    const response = await resumeThroughApp(app, 'run-uuid-4');
    expect(response.status).toBe(409);
    const body = (await response.json()) as { refusal: { code: string; message: string } };
    expect(body.refusal).toMatchObject({ code: 'not_continuable_here', final: true });
    expect(body.refusal.message).toContain('workflow deleted');
    expect(body.refusal.message).toContain(`archon workflow resume --run ${MOCK_FAILED_RUN.id}`);
    expect(mockHandleMessage).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('a run started from a conversation that is gone or not a web chat is not continued here', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      parent_conversation_id: 'slack-parent-uuid',
      working_path: TEST_WORKTREE,
    });
    const { app } = makeApp();
    for (const parent of [
      null,
      {
        id: 'slack-parent-uuid',
        platform_conversation_id: '1234567890.123456',
        platform_type: 'slack',
      },
    ]) {
      mockGetConversationById.mockResolvedValueOnce(parent);
      const response = await resumeThroughApp(app, 'run-uuid-4');
      expect(response.status).toBe(409);
      const body = (await response.json()) as { refusal: { code: string; message: string } };
      expect(body.refusal.code).toBe('not_continuable_here');
      expect(body.refusal.message).toContain(`archon workflow resume --run ${MOCK_FAILED_RUN.id}`);
    }
    expect(mockHandleMessage).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  describe('a run started from a web chat', () => {
    beforeEach(() => {
      mockGetWorkflowRun.mockResolvedValue({
        ...MOCK_FAILED_RUN,
        conversation_id: 'worker-conv-uuid',
        parent_conversation_id: 'parent-conv-uuid',
        working_path: TEST_WORKTREE,
      });
      mockGetConversationById.mockImplementation(async id => ({
        id,
        platform_conversation_id: id === 'parent-conv-uuid' ? 'web-chat' : 'web-worker',
        platform_type: 'web',
      }));
    });

    test('an accepted resume executes in its worker conversation and is told in its chat', async () => {
      const { app, mockWebAdapter } = makeApp();
      const response = await resumeThroughApp(app, 'run-uuid-4');
      expect(response.status).toBe(200);
      expect(mockExecuteWorkflow.mock.calls[0]?.[1]).toBe(mockWebAdapter);
      expect(mockExecuteWorkflow.mock.calls[0]?.[2]).toBe('web-worker');
      expect(mockWebAdapter.sendNotice).toHaveBeenCalledTimes(1);
      expect(mockWebAdapter.sendNotice).toHaveBeenCalledWith(
        'web-chat',
        expect.stringContaining('Resuming')
      );
      expect(mockHandleMessage).not.toHaveBeenCalled();
    });

    test('a refused resume answers 409 and tells its chat nothing', async () => {
      const { ResumeCheckoutHeldError } = await import('@archon/workflows/store');
      const held = new ResumeCheckoutHeldError('run-uuid-4', 'failed', 'holder-run');
      mockHydrateResumableRun.mockRejectedValueOnce(held);
      const { app, mockWebAdapter } = makeApp();
      const response = await resumeThroughApp(app, 'run-uuid-4');
      expect(response.status).toBe(409);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({
        refusal: { code: 'checkout_held', final: false, holderRunId: 'holder-run' },
      });
      // The holder's checkout path stays on the server.
      expect(text).not.toContain(TEST_WORKTREE);
      expect(mockWebAdapter.sendNotice).not.toHaveBeenCalled();
      expect(mockWebAdapter.sendMessage).not.toHaveBeenCalled();
      expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    });
  });
});

describe('POST /api/workflows/runs/:runId/signal', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockGetConversationById.mockReset();
    mockHandleMessage.mockReset();
    mockSignalWorkflowWait.mockReset();
    mockSignalWorkflowWait.mockResolvedValue({ signaled: true });
    mockHydrateResumableRun.mockClear();
    mockExecuteWorkflow.mockClear();
  });

  test('atomically signals the matching event wait and leaves continuation to the scheduler', async () => {
    const wait = {
      owner: 'node',
      nodeId: 'checks',
      kind: 'event',
      pauseId: 'first',
      event: 'checks.complete',
      waitingSince: '2026-08-24T10:00:00.000Z',
      resumeAt: '2026-08-25T10:00:00.000Z',
    };
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      id: 'run-wait-1',
      status: 'paused',
      working_path: TEST_WORKTREE,
      metadata: { wait },
    });
    const { app } = makeApp();

    const response = await app.request('/api/workflows/runs/run-wait-1/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'checks.complete',
        occurrence: 'first',
        payload: { conclusion: 'success' },
      }),
    });

    expect(response.status).toBe(200);
    expect(mockSignalWorkflowWait).toHaveBeenCalledWith('run-wait-1', wait, {
      conclusion: 'success',
    });
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockHandleMessage).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      message: "Signaled 'checks.complete'. The workflow will resume shortly.",
    });
  });

  test('acknowledges a web-parented signal without inline routing after commit', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      id: 'run-wait-web',
      status: 'paused',
      parent_conversation_id: 'parent-conv-uuid',
      working_path: TEST_WORKTREE,
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'checks',
          kind: 'event',
          pauseId: 'web-occurrence',
          event: 'checks.complete',
          waitingSince: '2026-08-24T10:00:00.000Z',
          resumeAt: '2026-08-25T10:00:00.000Z',
        },
      },
    });
    const { app } = makeApp();

    const response = await app.request('/api/workflows/runs/run-wait-web/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'checks.complete',
        resumeAt: '2026-08-25T10:00:00.000Z',
      }),
    });

    expect(response.status).toBe(200);
    expect(mockSignalWorkflowWait).toHaveBeenCalledWith(
      'run-wait-web',
      expect.objectContaining({ pauseId: 'web-occurrence' }),
      undefined
    );
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockHandleMessage).not.toHaveBeenCalled();
    expect(mockGetConversationById).not.toHaveBeenCalled();
  });

  test('forwards the exact loop-owned wait occurrence to the signal CAS', async () => {
    const wait = {
      owner: 'loop_group',
      nodeId: 'release',
      bodyWaitId: 'checks',
      iteration: 2,
      sessionId: null,
      sessionProvider: null,
      kind: 'event',
      pauseId: 'loop-occurrence',
      event: 'checks.complete',
      waitingSince: '2026-08-24T10:00:00.000Z',
      resumeAt: '2026-08-25T10:00:00.000Z',
    };
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      id: 'run-loop-wait',
      status: 'paused',
      metadata: { wait },
    });
    const { app } = makeApp();

    const response = await app.request('/api/workflows/runs/run-loop-wait/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'checks.complete',
        occurrence: 'loop-occurrence',
        resumeAt: '2026-08-25T10:00:00.000Z',
      }),
    });

    expect(response.status).toBe(200);
    expect(mockSignalWorkflowWait).toHaveBeenCalledWith('run-loop-wait', wait, undefined);
  });

  test('rejects a signal that does not match the run wait', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      id: 'run-wait-2',
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'checks',
          kind: 'event',
          event: 'checks.complete',
          waitingSince: '2026-08-24T10:00:00.000Z',
          resumeAt: '2026-08-25T10:00:00.000Z',
        },
      },
    });
    const { app } = makeApp();

    const response = await app.request('/api/workflows/runs/run-wait-2/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'deploy.complete',
        resumeAt: '2026-08-25T10:00:00.000Z',
      }),
    });

    expect(response.status).toBe(400);
    expect(mockSignalWorkflowWait).not.toHaveBeenCalled();
  });

  test('rejects a delayed signal for an earlier occurrence of the same event', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      id: 'run-wait-2',
      status: 'paused',
      metadata: {
        wait: {
          owner: 'loop_group',
          nodeId: 'release',
          bodyWaitId: 'checks',
          iteration: 2,
          sessionId: null,
          sessionProvider: null,
          kind: 'event',
          pauseId: 'second',
          event: 'checks.complete',
          waitingSince: '2026-08-24T10:01:00.000Z',
          resumeAt: '2026-08-25T10:00:00.000Z',
        },
      },
    });
    const { app } = makeApp();

    const response = await app.request('/api/workflows/runs/run-wait-2/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'checks.complete',
        resumeAt: '2026-08-25T10:00:00.000Z',
        occurrence: 'first',
        payload: { conclusion: 'stale' },
      }),
    });

    expect(response.status).toBe(400);
    expect(mockSignalWorkflowWait).not.toHaveBeenCalled();
  });

  test.each([
    undefined,
    { event: 'checks.complete' },
    { event: 'checks.complete', occurrence: '' },
    { event: 'checks.complete', occurrence: 'first', resumeAt: 'today' },
  ])(
    'rejects a missing body or invalid signal selectors before reading the run: %j',
    async body => {
      const { app } = makeApp();
      const response = await app.request('/api/workflows/runs/run-wait-2/signal', {
        method: 'POST',
        ...(body
          ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
          : {}),
      });
      expect(response.status).toBe(400);
      expect(mockGetWorkflowRun).not.toHaveBeenCalled();
      expect(mockSignalWorkflowWait).not.toHaveBeenCalled();
    }
  );
});

// ---------------------------------------------------------------------------
// Tests: POST /api/workflows/runs/:runId/abandon
// ---------------------------------------------------------------------------

describe('POST /api/workflows/runs/:runId/abandon', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockCancelWorkflowRun.mockReset();
    // The shared abandonWorkflow op destructures { cancelled } from this call —
    // a bare mockReset() would make it return undefined and 500 the route.
    mockCancelWorkflowRun.mockImplementation(async (_id: string) => ({ cancelled: true }));
    mockFindChildRuns.mockReset();
    mockFindChildRuns.mockImplementation(async (_parentRunId: string): Promise<unknown[]> => []);
  });

  test('returns 404 when run not found', async () => {
    mockGetWorkflowRun.mockResolvedValue(null);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-missing/abandon', {
      method: 'POST',
    });
    expect(response.status).toBe(404);
  });

  test('returns 409 when run is completed (non-resumable terminal)', async () => {
    mockGetWorkflowRun.mockResolvedValue(MOCK_COMPLETED_RUN);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-2/abandon', {
      method: 'POST',
    });
    expect(response.status).toBe(409);
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('reports container cleanup failure after successful abandonment', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      metadata: { isolation: 'container', isolation_env_id: 'env-a' },
    });
    mockReclaimContainerEnv.mockRejectedValueOnce(new Error('docker down'));
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/abandon', {
      method: 'POST',
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { message: string };
    expect(body.message).toContain('Could not reclaim container environment env-a');
    expect(body.message).toContain('resources may remain allocated');
  });

  // #1887: a failed run is terminal but resumable, so it must remain
  // abandonable — the HTTP route previously rejected it, contradicting CLI/chat.
  test.each([MOCK_RUNNING_RUN, MOCK_FAILED_RUN])('abandons a $status run', async run => {
    mockGetWorkflowRun.mockResolvedValue(run);
    const { app } = makeApp();
    const response = await app.request(`/api/workflows/runs/${run.id}/abandon`, {
      method: 'POST',
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { success: boolean; message: string };
    expect(body.success).toBe(true);
    expect(body.message).toContain('Abandoned');
    expect(mockCancelWorkflowRun).toHaveBeenCalledTimes(1);
  });

  test('returns 409 instead of success when cancellation loses its CAS', async () => {
    mockGetWorkflowRun.mockResolvedValue(MOCK_RUNNING_RUN);
    mockCancelWorkflowRun.mockResolvedValueOnce({ cancelled: false });
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/abandon', {
      method: 'POST',
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('changed before abandonment'),
    });
  });

  test('returns 409 with the reason and leaves the run when a live owner cannot be stopped', async () => {
    mockGetWorkflowRun.mockResolvedValue(MOCK_RUNNING_RUN);
    mockRequestDetachedRunStop.mockImplementationOnce(async () => ({
      pid: 4242,
      stop: () => Promise.reject(new Error('process still exists')),
      release: () => undefined,
    }));
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/abandon', {
      method: 'POST',
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Could not stop the live owner of run run-uuid-1 (pid 4242)');
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('reports the stopped owner in the success message', async () => {
    mockGetWorkflowRun.mockResolvedValue(MOCK_RUNNING_RUN);
    mockRequestDetachedRunStop.mockImplementationOnce(async () => ({
      pid: 4242,
      stop: () => Promise.resolve({ warnings: [] }),
      release: () => undefined,
    }));
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/abandon', {
      method: 'POST',
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { message: string };
    expect(body.message).toContain("Stopped the run's live owner process (pid 4242) first.");
  });
});

describe('authenticated web run-action actor forwarding', () => {
  const originalHeader = process.env.ARCHON_WEB_AUTH_HEADER;

  beforeEach(() => {
    delete process.env.ARCHON_WEB_AUTH_HEADER;
    mockGetWorkflowRun.mockReset();
    mockGetConversationById.mockReset();
    mockHandleMessage.mockReset();
    mockFindOrCreateUser.mockClear();
    mockCancelWorkflowRun.mockResolvedValue({ cancelled: true });
  });

  afterEach(() => {
    setSessionUserId(undefined);
    if (originalHeader === undefined) delete process.env.ARCHON_WEB_AUTH_HEADER;
    else process.env.ARCHON_WEB_AUTH_HEADER = originalHeader;
  });

  const actions = [
    ['resume', 'resumeWorkflow'],
    ['abandon', 'abandonWorkflow'],
  ] as const;

  for (const identity of ['session', 'proxy'] as const) {
    for (const [action, operation] of actions) {
      test(`${action}: forwards the ${identity} user to operations and the resumed run`, async () => {
        setSessionUserId(identity === 'session' ? 'session-clicker' : undefined);
        const expectedActor: RunActor = { kind: 'user', userId: `user-from-${identity}-clicker` };
        const run = {
          ...MOCK_PAUSED_RUN,
          user_id: `user-from-${identity}-clicker`,
          status: action === 'resume' ? 'failed' : 'paused',
          parent_conversation_id: 'parent-conv-uuid',
          metadata: {
            approval: {
              type: 'approval',
              nodeId: 'review-gate',
              message: 'Approve?',
              onRejectPrompt: 'Fix: $REJECTION_REASON',
              onRejectMaxAttempts: 3,
            },
            rejection_count: 0,
          },
        } satisfies MockWorkflowRun;
        mockGetWorkflowRun.mockResolvedValue(run);
        mockGetConversationById.mockResolvedValue({
          id: 'parent-conv-uuid',
          platform_conversation_id: 'web-parent',
          platform_type: 'web',
        });
        const operations = sqlHost.createSqlWorkflowOperations();
        const operationSpy = spyOn(operations, operation);
        const resumeSpy = spyOn(resumeService, 'resumeWorkflowRunFromServer').mockResolvedValue({
          kind: 'resumed',
        });
        const factorySpy = spyOn(sqlHost, 'createSqlWorkflowOperations').mockReturnValue(
          operations
        );
        try {
          const { app } = makeApp();
          const path =
            action === 'resume'
              ? '/api/workflows/runs/resume'
              : `/api/workflows/runs/${run.id}/abandon`;
          const response = await app.request(path, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Archon-User': `${identity === 'session' ? 'ignored' : 'proxy'}-clicker`,
            },
            body: JSON.stringify(action === 'resume' ? { run: run.id } : {}),
          });
          expect(response.status).toBe(200);
          expect(operationSpy).toHaveBeenCalledTimes(1);
          expect(operationSpy.mock.calls[0]).toContainEqual(expectedActor);
          expect(mockFindOrCreateUser).toHaveBeenCalledWith(
            'web',
            `${identity}-clicker`,
            identity === 'proxy' ? 'proxy-clicker' : undefined
          );
          if (action === 'resume') {
            expect(resumeSpy).toHaveBeenCalledTimes(1);
            expect(resumeSpy.mock.calls[0]?.[2]).toBe(expectedActor.userId);
          }
        } finally {
          factorySpy.mockRestore();
          operationSpy.mockRestore();
          resumeSpy.mockRestore();
        }
      });
    }
  }
});

describe('starter or admin authorization on every HTTP run action', () => {
  afterEach(() => {
    setSessionUserId(undefined);
    setDistinctUsers(false);
  });

  test("a persisted admin can abandon another user's run through the SQL host", async () => {
    const { SqliteAdapter } = await import('@archon/core/db/adapters/sqlite');
    const { pool } = await import('@archon/core/db/connection');
    const database = new SqliteAdapter(':memory:');
    await database.query("INSERT INTO remote_agent_users (id, role) VALUES ($1, 'admin')", [
      'admin-b',
    ]);
    const querySpy = spyOn(pool, 'query').mockImplementation(database.query.bind(database));
    mockGetUserById.mockImplementation(realGetUserById);
    mockFindOrCreateUser.mockResolvedValueOnce({ ...makeUser('admin-b'), role: 'member' });
    setSessionUserId('admin-session');
    const run = { ...MOCK_FAILED_RUN, user_id: 'starter-a' };
    mockGetWorkflowRun.mockResolvedValue(run);
    mockFindChildRuns.mockResolvedValue([]);
    mockCancelWorkflowRun.mockClear();
    mockCancelWorkflowRun.mockResolvedValue({ cancelled: true });
    try {
      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${run.id}/abandon`, {
        method: 'POST',
      });
      expect(response.status).toBe(200);
      expect(mockCancelWorkflowRun.mock.calls[0]?.[0]).toBe(run.id);
    } finally {
      mockGetUserById.mockImplementation(async id => makeUser(id));
      querySpy.mockRestore();
      await database.close();
    }
  });

  test('an install with distinct users refuses a caller with no identity on run routes as on conversation routes', async () => {
    setDistinctUsers(true);
    mockGetWorkflowRun.mockResolvedValue({ ...MOCK_RUNNING_RUN, user_id: 'starter-a' });
    mockCancelWorkflowRun.mockClear();
    mockRequestDetachedRunStop.mockClear();
    const { app } = makeApp();
    const conversations = await app.request('/api/conversations');
    expect(conversations.status).toBe(401);
    const abandon = await app.request(`/api/workflows/runs/${MOCK_RUNNING_RUN.id}/abandon`, {
      method: 'POST',
    });
    expect(abandon.status).toBe(403);
    expect(await abandon.text()).toContain('Only the user who started this run or an admin');
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
    expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
  });

  // `pause` has no HTTP route; its authorization is tested at the operation. `approve`,
  // `reject` and `respond` authorize a gate answer, which `/api/attention/answer` carries.
  // `cancel` and `resume` are operator-table routes: the engine's own check refuses a caller
  // there (the conformance suite), and the caller on the request reaches it (above).
  // `end-turn` authorizes as a cancel-level run action but is not in RUN_ACTIONS.
  const noRunRoute: readonly string[] = [
    'pause',
    'approve',
    'reject',
    'respond',
    'cancel',
    'resume',
  ];
  const httpRunActions = [
    ...RUN_ACTIONS.filter(action => !noRunRoute.includes(action)),
    'end-turn',
  ];
  for (const identity of ['another member', 'failed proxy identity', 'no identity'] as const) {
    for (const action of httpRunActions) {
      test(`${action} returns 403 and performs no mutation for ${identity}`, async () => {
        setSessionUserId(identity === 'another member' ? 'member-b' : undefined);
        // A caller with no identity is the operator on a solo install, so only one with
        // distinct users refuses it.
        setDistinctUsers(identity === 'no identity');
        if (identity === 'failed proxy identity')
          mockFindOrCreateUser.mockRejectedValueOnce(new Error('identity lookup unavailable'));
        const run = {
          ...MOCK_RUNNING_RUN,
          user_id: 'starter-a',
          metadata: { tool_call_attention: [STALLED_CALL] },
        };
        mockGetWorkflowRun.mockResolvedValue(run);
        mockCancelWorkflowRun.mockClear();
        mockSignalWorkflowWait.mockClear();
        mockResolveApprovalGate.mockClear();
        mockResolveAndCancelApprovalGate.mockClear();
        mockRequestDetachedRunStop.mockClear();
        mockUpdateWorkflowRunMetadataIfRunning.mockClear();
        const { app } = makeApp();
        const body =
          action === 'signal'
            ? {
                event: 'ready',
                resumeAt: new Date().toISOString(),
                payload: { secret: 'contents' },
              }
            : action === 'end-turn'
              ? { stalls: [STALLED_CALL] }
              : {};
        const response = await app.request(`/api/workflows/runs/${run.id}/${action}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(identity === 'failed proxy identity' ? { 'X-Archon-User': 'proxy-member' } : {}),
          },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(403);
        expect(await response.text()).toContain('Only the user who started this run or an admin');
        expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
        expect(mockSignalWorkflowWait).not.toHaveBeenCalled();
        expect(mockResolveApprovalGate).not.toHaveBeenCalled();
        expect(mockResolveAndCancelApprovalGate).not.toHaveBeenCalled();
        expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
        expect(mockUpdateWorkflowRunMetadataIfRunning).not.toHaveBeenCalled();
        expect(run).toEqual({
          ...MOCK_RUNNING_RUN,
          user_id: 'starter-a',
          metadata: { tool_call_attention: [STALLED_CALL] },
        });
      });
    }
  }
});
