import {
  RealDetachedRunOwnerUnavailableError,
  setSessionUserId,
  setRequireRunIdentity,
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
  mockDeleteWorkflowRun,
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
  MOCK_PENDING_RUN,
  makeApp,
  MOCK_PAUSED_RUN,
  TEST_WORKTREE,
} from '../test/api-workflow-runs-harness';
import { RUN_ACTIONS } from '@archon/core/operations/run-authorization';
import { describe, test, expect, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import { join } from 'node:path';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { WorkflowRunDeleteRefusedError } from '@archon/workflows/store';
import type { RunActor } from '@archon/core';
import * as sqlHost from '@archon/core/workflows/sql-host';
import * as resumeService from '../services/workflow-resume-service';
import { startRunLiveOwner } from '@archon/core/services/run-live-owner';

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

  test('returns 403 for a member who did not start the run', async () => {
    setSessionUserId('member-b');
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      user_id: 'starter-a',
      metadata: { tool_call_attention: [STALLED_CALL] },
    });
    try {
      const { app } = makeApp();
      const response = await app.request('/api/workflows/runs/run-uuid-1/end-turn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stalls: [STALLED_CALL] }),
      });
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('end a stalled turn on it');
      expect(mockUpdateWorkflowRunMetadataIfRunning).not.toHaveBeenCalled();
    } finally {
      setSessionUserId(undefined);
    }
  });
});

// ---------------------------------------------------------------------------
// Tests: POST /api/workflows/runs/:runId/cancel
// ---------------------------------------------------------------------------

describe('POST /api/workflows/runs/:runId/cancel', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockCancelWorkflowRun.mockReset();
    mockCancelWorkflowRun.mockResolvedValue({ cancelled: true });
    mockFindChildRuns.mockReset();
    mockFindChildRuns.mockResolvedValue([]);
    mockRequestDetachedRunStop.mockReset();
    mockRequestDetachedRunStop.mockImplementation(() =>
      Promise.reject(new RealDetachedRunOwnerUnavailableError('run', 'ENOENT', 'unreachable'))
    );
  });

  /** A running run this server process executes: it holds the run's real endpoint. */
  async function withRunInThisProcess(body: (runId: string) => Promise<void>): Promise<void> {
    const runId = `api-cancel-${crypto.randomUUID()}`;
    const owner = await startRunLiveOwner(runId);
    try {
      mockGetWorkflowRun.mockResolvedValue({ ...MOCK_RUNNING_RUN, id: runId });
      await body(runId);
    } finally {
      await owner.close();
    }
  }

  test('cancels cooperatively a run this server executes', async () => {
    await withRunInThisProcess(async runId => {
      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${runId}/cancel`, {
        method: 'POST',
      });
      expect(response.status).toBe(200);

      const body = (await response.json()) as { success: boolean; message: string };
      expect(body.success).toBe(true);
      // Cooperative cancellation reports possible host-command leftovers only on POSIX hosts.
      if (process.platform === 'win32') {
        expect(body.message).toBe('Cancelled workflow: deploy');
        expect(mockCancelWorkflowRun).toHaveBeenCalledWith(runId, { cancel_reason: 'operator' });
      } else {
        expect(body.message).toStartWith('Cancelled workflow: deploy — warning: ');
        expect(body.message).toContain('untracked background work');
        expect(mockCancelWorkflowRun).toHaveBeenCalledWith(runId, {
          cancel_reason: 'operator',
          reason: expect.stringContaining('untracked background work'),
          warnings: [expect.stringContaining('untracked background work')],
        });
      }
      expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
    });
  });

  test('reports "nothing to cancel" when the run finished in the cancel TOCTOU window', async () => {
    // The run passes the status check (running), but cancelWorkflowRun no-ops
    // because the run reached a terminal state first — the route must not claim
    // a false "Cancelled" (#1830 I1).
    await withRunInThisProcess(async runId => {
      mockCancelWorkflowRun.mockResolvedValue({ cancelled: false });
      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${runId}/cancel`, {
        method: 'POST',
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { success: boolean; message: string };
      expect(body.success).toBe(true);
      expect(body.message).toContain('nothing to cancel');
    });
  });

  test('stops an owner in another process before recording cancelled', async () => {
    mockGetWorkflowRun.mockResolvedValue(MOCK_RUNNING_RUN);
    const order: string[] = [];
    mockRequestDetachedRunStop.mockImplementationOnce(async () => ({
      pid: 4242,
      stop: async () => {
        order.push('stop');
        return {
          warnings: [
            'Some process still holds node output; it was not signalled. Use lsof on the checkout.',
          ],
        };
      },
      release: () => undefined,
    }));
    mockCancelWorkflowRun.mockImplementationOnce(async () => {
      order.push('cancel');
      return { cancelled: true };
    });

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/cancel', {
      method: 'POST',
    });

    expect(response.status).toBe(200);
    expect(order).toEqual(['stop', 'cancel']);
    const body = (await response.json()) as { message: string };
    expect(body.message).toContain(
      'Some process still holds node output; it was not signalled. Use lsof on the checkout.'
    );
    expect(body.message).toContain("Stopped the run's live owner process (pid 4242)");
  });

  test('returns 409 with the recorded owner facts when no owner answers, run unchanged', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      metadata: { execution_owner: { host: 'build-box', pid: 4242 } },
    });

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/cancel', {
      method: 'POST',
    });

    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Recorded owner: host build-box, pid 4242.');
    expect(body.error).toContain('abandon the run');
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('returns 409 when an owner answers but cannot be stopped, run unchanged', async () => {
    mockGetWorkflowRun.mockResolvedValue(MOCK_RUNNING_RUN);
    mockRequestDetachedRunStop.mockImplementationOnce(async () => ({
      pid: 4242,
      stop: () => Promise.reject(new Error('process still exists')),
      release: () => undefined,
    }));

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/cancel', {
      method: 'POST',
    });

    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Could not stop the live owner of run run-uuid-1 (pid 4242)');
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('cancels a pending run that no process is starting, before it starts', async () => {
    mockGetWorkflowRun.mockResolvedValue(MOCK_PENDING_RUN);

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-3/cancel', {
      method: 'POST',
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { success: boolean; message: string };
    expect(body).toMatchObject({ success: true });
    expect(body.message).toContain('had not started');
    expect(mockCancelWorkflowRun).toHaveBeenCalledTimes(1);
    expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
  });

  test('returns 404 when run not found', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => null);

    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/unknown-run/cancel', {
      method: 'POST',
    });
    expect(response.status).toBe(404);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('not found');
  });

  test.each(['completed', 'failed', 'cancelled'] as const)(
    'returns 400 when trying to cancel a %s run',
    async status => {
      mockGetWorkflowRun.mockImplementation(async () => ({ ...MOCK_COMPLETED_RUN, status }));

      const { app } = makeApp();
      const response = await app.request('/api/workflows/runs/run-uuid-2/cancel', {
        method: 'POST',
      });
      expect(response.status).toBe(400);

      const body = (await response.json()) as { error: string };
      expect(body.error).toContain(`status '${status}'`);
    }
  );

  test('returns 500 when DB throws during cancel', async () => {
    await withRunInThisProcess(async runId => {
      mockCancelWorkflowRun.mockImplementationOnce(async () => {
        throw new Error('DB locked');
      });

      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${runId}/cancel`, {
        method: 'POST',
      });
      expect(response.status).toBe(500);

      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('Failed to cancel');
    });
  });
});

// ---------------------------------------------------------------------------
// Tests: POST /api/workflows/runs/:runId/resume
// ---------------------------------------------------------------------------

describe('POST /api/workflows/runs/:runId/resume', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockGetConversationById.mockReset();
    mockHandleMessage.mockReset();
    mockResolveRunWorkflow.mockClear();
    mockHydrateResumableRun.mockClear();
    mockExecuteWorkflow.mockClear();
  });

  test('returns 404 when run not found', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(null);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-missing/resume', {
      method: 'POST',
    });
    expect(response.status).toBe(404);
  });

  test('returns 400 with the refusal when the run cannot be resumed', async () => {
    mockGetWorkflowRun.mockResolvedValue({ ...MOCK_RUNNING_RUN, status: 'completed' });
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/resume', {
      method: 'POST',
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Cannot resume');
  });

  test('resumes headlessly (no dispatch) when run has no parent_conversation_id (#2008)', async () => {
    mockGetConversationById.mockResolvedValueOnce({
      id: 'conv-uuid-1',
      platform_type: 'cli',
      platform_conversation_id: 'cli-thread',
    });
    // A CLI-launched run has no parent conversation to dispatch a chat
    // message through — it now resumes directly, in-process, instead of
    // being stranded until someone runs the CLI.
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
    });
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-4/resume', {
      method: 'POST',
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { success: boolean; message: string };
    expect(body.success).toBe(true);
    expect(body.message).toContain('Resuming workflow');
    expect(mockHandleMessage).not.toHaveBeenCalled();
    expect(mockGetConversationById).toHaveBeenCalledWith('conv-uuid-1');
    expect(mockHydrateResumableRun).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const cwd = mockExecuteWorkflow.mock.calls[0]?.[3];
    expect(cwd).toBe(TEST_WORKTREE);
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
    const response = await app.request('/api/workflows/runs/run-killed/resume', {
      method: 'POST',
    });
    expect(response.status).toBe(200);
    // The checked claim reaches the store with the live-owner lease the route opened.
    const cursor = mockHydrateResumableRun.mock.calls[0]?.[2];
    expect(cursor?.kind).toBe('ownerless');
    if (cursor?.kind !== 'ownerless') throw new Error('expected an ownerless cursor');
    expect(cursor.executionClaim).toBe('claim-checked');
    expect(cursor.lease.runId).toBe(runId);
  });

  test('returns 409 with the refusal when the run resource is busy', async () => {
    const { WorkflowResourceBusyError } = await import('@archon/workflows/store');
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
    const response = await app.request('/api/workflows/runs/run-busy/resume', { method: 'POST' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Workflow run 'run-busy' cannot resume while resource owner 'holder' has priority.",
      refusal: { kind: 'resource_busy', holderRunId: 'holder' },
    });
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('returns 409 with the refusal when the run checkout was released', async () => {
    const { ResumeCheckoutReleasedError } = await import('@archon/workflows/store');
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      origin: null,
      conversation_id: null,
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
    });
    const released = new ResumeCheckoutReleasedError('run-released', 'failed', true, null);
    mockHydrateResumableRun.mockRejectedValueOnce(released);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-released/resume', {
      method: 'POST',
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: released.message,
      refusal: { kind: 'checkout_released' },
    });
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test("returns 409 with the holder when another run holds the run's item", async () => {
    const { WorkflowItemHeldError } = await import('@archon/workflows/store');
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      origin: null,
      conversation_id: null,
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
    });
    const held = new WorkflowItemHeldError('run-held', 'holder-run', 'fix-issue', 'issue-7');
    mockHydrateResumableRun.mockRejectedValueOnce(held);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-held/resume', { method: 'POST' });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('holder-run');
    expect(body.error).not.toContain('outside the web UI');
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('returns 409 with the holder, and no path, when another run took the checkout', async () => {
    const { ResumeCheckoutHeldError } = await import('@archon/workflows/store');
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      origin: null,
      conversation_id: null,
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
    });
    mockHydrateResumableRun.mockRejectedValueOnce(
      new ResumeCheckoutHeldError('run-held', 'failed', 'holder-run')
    );
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-held/resume', { method: 'POST' });
    expect(response.status).toBe(409);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      error: expect.stringContaining('holder-run'),
      refusal: { kind: 'checkout_held', holderRunId: 'holder-run' },
    });
    expect(text).not.toContain(TEST_WORKTREE);
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('a run whose worktree is gone answers 409 with the path, and is not claimed', async () => {
    const gone = join(TEST_WORKTREE, 'removed-worktree');
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      origin: null,
      conversation_id: null,
      parent_conversation_id: null,
      working_path: gone,
    });
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-gone/resume', { method: 'POST' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: expect.stringContaining(`its working path no longer exists: ${gone}`),
      refusal: { kind: 'checkout_missing' },
    });
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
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
    const response = await app.request('/api/workflows/runs/run-db-down/resume', {
      method: 'POST',
    });
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string };
    expect(body.error).not.toContain('archon workflow resume');
  });

  const headlessFailedRun = (id: string) => ({
    ...MOCK_FAILED_RUN,
    id,
    origin: null,
    conversation_id: null,
    parent_conversation_id: null,
    working_path: TEST_WORKTREE,
  });

  test.each([
    [
      'retired run files',
      400,
      async () => {
        const { RunFilesRetiredError } = await import('@archon/workflows/schemas/workflow-run');
        return new RunFilesRetiredError('Run-file retention retired run run-x.');
      },
    ],
    [
      'a claim lost to a running owner',
      409,
      async () => {
        const { WorkflowNotResumableError } = await import('@archon/workflows/store');
        return new WorkflowNotResumableError('run-x', 'running');
      },
    ],
    [
      'a full run limit',
      409,
      async () => {
        const { RunLimitError } = await import('@archon/workflows/store');
        return new RunLimitError({ limit: 1, live: 1 });
      },
    ],
    [
      'the install hold',
      409,
      async () => {
        const { InstallHeldError } = await import('@archon/workflows/store');
        return new InstallHeldError({ setBy: 'operator', setAt: '2026-12-08T09:00:00.000Z' });
      },
    ],
  ] as const)(
    'a resume refused for %s after the precheck answers %i with the reason',
    async (_name, status, makeError) => {
      const thrown = await makeError();
      mockGetWorkflowRun.mockResolvedValue(headlessFailedRun('run-x'));
      mockHydrateResumableRun.mockRejectedValueOnce(thrown);
      const { app } = makeApp();
      const response = await app.request('/api/workflows/runs/run-x/resume', { method: 'POST' });
      expect(response.status).toBe(status);
      const body = (await response.json()) as { error: string };
      expect(body.error).not.toContain('outside the web UI');
      expect(body.error.length).toBeGreaterThan(0);
      expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    }
  );

  test('a precheck refusal answers 400 and neither dispatches nor executes', async () => {
    const answerWait = {
      ...MOCK_PAUSED_RUN,
      id: 'run-awaiting',
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'ask',
          kind: 'attention',
          waitingSince: '2026-10-14T10:00:00.000Z',
          message: 'Which base?',
          pauseId: 'pause-1',
          form: 'select',
          options: [{ id: 'main' }],
        },
      },
    };
    const unreachable = {
      ...MOCK_RUNNING_RUN,
      id: 'run-unreachable',
      parent_conversation_id: null,
      metadata: { execution_owner: { host: 'build-box', pid: 4242 } },
    };
    const liveId = `run-live-${crypto.randomUUID()}`;
    const owner = await startRunLiveOwner(liveId);
    try {
      for (const run of [
        answerWait,
        unreachable,
        { ...MOCK_RUNNING_RUN, id: liveId, parent_conversation_id: null },
      ]) {
        mockGetWorkflowRun.mockResolvedValue(run);
        const { app } = makeApp();
        const response = await app.request(`/api/workflows/runs/${run.id}/resume`, {
          method: 'POST',
        });
        expect(response.status).toBe(400);
        // The precheck refuses before the headless path looks up any conversation.
        expect(mockGetConversationById).not.toHaveBeenCalled();
      }
    } finally {
      await owner.close();
    }
    expect(mockHandleMessage).not.toHaveBeenCalled();
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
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
    const response = await app.request('/api/workflows/runs/run-config-eio/resume', {
      method: 'POST',
    });
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string };
    expect(body.error).not.toContain('archon workflow resume');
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
    const response = await app.request('/api/workflows/runs/run-local/resume', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(mockGetConversationById).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow.mock.calls[0]?.[6]).toBeUndefined();
  });

  test('returns 400 with CLI hint when the run has no parent conversation and cannot be resolved headlessly', async () => {
    mockGetConversationById.mockResolvedValueOnce({
      id: 'conv-uuid-1',
      platform_type: 'cli',
      platform_conversation_id: 'cli-thread',
    });
    // Safe degrade: the workflow source is unresolvable (e.g. deleted) —
    // falls back to the existing CLI-hint response instead of a silent 500.
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      parent_conversation_id: null,
      working_path: TEST_WORKTREE,
    });
    mockResolveRunWorkflow.mockResolvedValueOnce({
      ok: false,
      message: 'workflow deleted',
    });
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-4/resume', {
      method: 'POST',
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    // This host cannot resume the run; the run was not refused.
    expect(body).not.toHaveProperty('refusal');
    expect(body.error).toContain('workflow deleted');
    expect(body.error).toContain('archon workflow resume run-uuid-4');
    expect(mockHandleMessage).not.toHaveBeenCalled();
    expect(mockResolveRunWorkflow).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('returns 400 when parent conversation no longer exists', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      parent_conversation_id: 'deleted-conv-uuid',
    });
    mockGetConversationById.mockResolvedValueOnce(null);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-4/resume', {
      method: 'POST',
    });
    expect(response.status).toBe(400);
    expect(mockHandleMessage).not.toHaveBeenCalled();
  });

  test('returns 400 when parent conversation is non-web', async () => {
    // Slack/Telegram/GitHub-sourced runs cannot route through the web
    // adapter — the dispatcher is wired to webAdapter + lockManager.
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      parent_conversation_id: 'slack-parent-uuid',
    });
    mockGetConversationById.mockResolvedValueOnce({
      id: 'slack-parent-uuid',
      platform_conversation_id: '1234567890.123456',
      platform_type: 'slack',
    });
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-4/resume', {
      method: 'POST',
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('archon workflow resume run-uuid-4');
    expect(mockHandleMessage).not.toHaveBeenCalled();
  });

  test('refuses to resume a web run that never got a checkout', async () => {
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_FAILED_RUN,
      parent_conversation_id: 'parent-conv-uuid',
      working_path: null,
    });
    mockGetConversationById.mockResolvedValueOnce({
      id: 'parent-conv-uuid',
      platform_conversation_id: 'web-plat-abc',
      platform_type: 'web',
    });
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-4/resume', {
      method: 'POST',
    });
    expect(response.status).toBe(400);
    expect(mockHandleMessage).not.toHaveBeenCalled();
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
      const response = await app.request('/api/workflows/runs/run-uuid-4/resume', {
        method: 'POST',
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        success: true,
        message: `Resuming workflow: ${MOCK_FAILED_RUN.workflow_name}`,
      });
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
      const response = await app.request('/api/workflows/runs/run-uuid-4/resume', {
        method: 'POST',
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: expect.stringContaining('holder-run'),
        refusal: { kind: 'checkout_held', holderRunId: 'holder-run' },
      });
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
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      id: 'run-wait-1',
      status: 'paused',
      working_path: TEST_WORKTREE,
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'checks',
          kind: 'event',
          pauseId: 'first',
          event: 'checks.complete',
          waitingSince: '2026-08-24T10:00:00.000Z',
          resumeAt: '2026-08-25T10:00:00.000Z',
        },
      },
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
    expect(mockSignalWorkflowWait).toHaveBeenCalledWith(
      'run-wait-1',
      {
        owner: 'node',
        nodeId: 'checks',
        kind: 'event',
        pauseId: 'first',
        event: 'checks.complete',
        waitingSince: '2026-08-24T10:00:00.000Z',
        resumeAt: '2026-08-25T10:00:00.000Z',
      },
      { conclusion: 'success' }
    );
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
    mockGetWorkflowRun.mockResolvedValue({
      ...MOCK_RUNNING_RUN,
      id: 'run-loop-wait',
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
          pauseId: 'loop-occurrence',
          event: 'checks.complete',
          waitingSince: '2026-08-24T10:00:00.000Z',
          resumeAt: '2026-08-25T10:00:00.000Z',
        },
      },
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
    expect(mockSignalWorkflowWait).toHaveBeenCalledWith(
      'run-loop-wait',
      expect.objectContaining({
        owner: 'loop_group',
        nodeId: 'release',
        bodyWaitId: 'checks',
        iteration: 2,
        pauseId: 'loop-occurrence',
        event: 'checks.complete',
        resumeAt: '2026-08-25T10:00:00.000Z',
      }),
      undefined
    );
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
    { event: 'checks.complete' },
    { event: 'checks.complete', occurrence: '' },
    { event: 'checks.complete', occurrence: 'first', resumeAt: 'today' },
  ])('rejects invalid signal selectors before reading the run: %j', async body => {
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-wait-2/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(400);
    expect(mockGetWorkflowRun).not.toHaveBeenCalled();
    expect(mockSignalWorkflowWait).not.toHaveBeenCalled();
  });

  test('rejects a missing JSON body before reading the run', async () => {
    const { app } = makeApp();

    const response = await app.request('/api/workflows/runs/run-wait-2/signal', {
      method: 'POST',
    });

    expect(response.status).toBe(400);
    expect(mockGetWorkflowRun).not.toHaveBeenCalled();
    expect(mockSignalWorkflowWait).not.toHaveBeenCalled();
  });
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
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Cannot abandon');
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

  test('returns 200 and calls cancelWorkflowRun for running run', async () => {
    // Two lookups now: the route's pre-check + the shared abandonWorkflow op's own.
    mockGetWorkflowRun.mockResolvedValue(MOCK_RUNNING_RUN);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1/abandon', {
      method: 'POST',
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { success: boolean; message: string };
    expect(body.success).toBe(true);
    expect(body.message).toContain('Abandoned');
    expect(mockCancelWorkflowRun).toHaveBeenCalledWith('run-uuid-1', { cancel_reason: 'operator' });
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

  // #1887: a failed run is terminal but resumable, so it must remain
  // abandonable — the HTTP route previously rejected it, contradicting CLI/chat.
  test('returns 200 and calls cancelWorkflowRun for failed run', async () => {
    // Two lookups now: the route's pre-check + the shared abandonWorkflow op's own.
    mockGetWorkflowRun.mockResolvedValue(MOCK_FAILED_RUN);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-4/abandon', {
      method: 'POST',
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { success: boolean; message: string };
    expect(body.success).toBe(true);
    expect(body.message).toContain('Abandoned');
    expect(mockCancelWorkflowRun).toHaveBeenCalledWith('run-uuid-4', { cancel_reason: 'operator' });
  });
});

// ---------------------------------------------------------------------------
// Tests: DELETE /api/workflows/runs/:runId
// ---------------------------------------------------------------------------

describe('DELETE /api/workflows/runs/:runId', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockDeleteWorkflowRun.mockReset();
  });

  test('returns 404 when run not found', async () => {
    mockGetWorkflowRun.mockResolvedValue(null);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-missing', {
      method: 'DELETE',
    });
    expect(response.status).toBe(404);
  });

  test('returns 400 when run is not terminal', async () => {
    mockGetWorkflowRun.mockResolvedValue(MOCK_RUNNING_RUN);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-1', {
      method: 'DELETE',
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Cannot delete');
  });

  test('returns 200 and deletes a completed run', async () => {
    mockGetWorkflowRun.mockResolvedValue(MOCK_COMPLETED_RUN);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-2', {
      method: 'DELETE',
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { success: boolean; message: string };
    expect(body.success).toBe(true);
    expect(body.message).toContain('Deleted');
    expect(mockDeleteWorkflowRun).toHaveBeenCalledWith('run-uuid-2');
  });

  test('returns 200 and deletes a failed run', async () => {
    mockGetWorkflowRun.mockResolvedValue(MOCK_FAILED_RUN);
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-4', {
      method: 'DELETE',
    });
    expect(response.status).toBe(200);
    expect(mockDeleteWorkflowRun).toHaveBeenCalledWith('run-uuid-4');
  });

  test('reports the file paths it could not remove beside the deleted row', async () => {
    mockGetWorkflowRun.mockResolvedValue(MOCK_COMPLETED_RUN);
    const runFiles = await import('@archon/core/services/cleanup/run-files');
    const failed = [{ path: '/archon/workspaces/o/r/logs/x.jsonl', error: 'EACCES: denied' }];
    const removal = spyOn(runFiles, 'removeRunFiles').mockResolvedValueOnce({
      removedBytes: 10,
      removedSourceEntries: 0,
      failed,
      unlocated: [],
    });
    try {
      const { app } = makeApp();
      const response = await app.request('/api/workflows/runs/run-uuid-2', { method: 'DELETE' });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        success: boolean;
        message: string;
        files: { failed: unknown[] };
      };
      expect(body.success).toBe(true);
      expect(body.files.failed).toEqual(failed);
      expect(body.message).toContain('1 of its file path(s) could not be removed');
      expect(mockDeleteWorkflowRun).toHaveBeenCalledWith('run-uuid-2');
    } finally {
      removal.mockRestore();
    }
  });

  test("returns 400 with the store's reason when the store refuses the delete", async () => {
    mockGetWorkflowRun.mockResolvedValue(MOCK_COMPLETED_RUN);
    const reason =
      'Cannot delete workflow run run-uuid-2: its sub-runs have not ended: child (running).';
    mockDeleteWorkflowRun.mockRejectedValueOnce(new WorkflowRunDeleteRefusedError(reason));
    const { app } = makeApp();
    const response = await app.request('/api/workflows/runs/run-uuid-2', { method: 'DELETE' });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(reason);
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
    ['cancel', 'cancelWorkflow'],
    ['resume', 'resumeWorkflow'],
    ['abandon', 'abandonWorkflow'],
    ['approve', 'approveWorkflow'],
    ['reject', 'rejectWorkflow'],
    ['respond', 'respondToWorkflow'],
  ] as const;

  for (const identity of ['session', 'proxy'] as const) {
    for (const [action, operation] of actions) {
      test(`${action}: forwards the ${identity} user to operations and the resumed run`, async () => {
        setSessionUserId(identity === 'session' ? 'session-clicker' : undefined);
        const expectedActor: RunActor = { kind: 'user', userId: `user-from-${identity}-clicker` };
        const run = {
          ...MOCK_PAUSED_RUN,
          user_id: `user-from-${identity}-clicker`,
          status: action === 'cancel' ? 'running' : action === 'resume' ? 'failed' : 'paused',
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
        if (action === 'cancel') {
          operationSpy.mockResolvedValue({
            kind: 'cooperative',
            run: { ...MOCK_RUNNING_RUN, id: run.id },
            cancelled: true,
            cleanupWarnings: ['Possible untracked background work.'],
          });
        }
        const factorySpy = spyOn(sqlHost, 'createSqlWorkflowOperations').mockReturnValue(
          operations
        );
        try {
          const { app } = makeApp();
          const response = await app.request(`/api/workflows/runs/${run.id}/${action}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Archon-User': `${identity === 'session' ? 'ignored' : 'proxy'}-clicker`,
            },
            body: JSON.stringify({ comment: 'LGTM', reason: 'Fix tests', decision: 'approve' }),
          });
          expect(response.status).toBe(200);
          if (action === 'cancel')
            expect(await response.text()).toContain('Possible untracked background work.');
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
  });

  test("a persisted admin can delete another user's terminal run through the SQL host", async () => {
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
    const run = { ...MOCK_COMPLETED_RUN, user_id: 'starter-a' };
    mockGetWorkflowRun.mockResolvedValue(run);
    mockDeleteWorkflowRun.mockClear();
    try {
      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${run.id}`, { method: 'DELETE' });
      expect(response.status).toBe(200);
      expect(querySpy).toHaveBeenCalledWith('SELECT * FROM remote_agent_users WHERE id = $1', [
        'admin-b',
      ]);
      expect(mockDeleteWorkflowRun).toHaveBeenCalledWith(run.id);
    } finally {
      mockGetUserById.mockImplementation(async id => makeUser(id));
      querySpy.mockRestore();
      await database.close();
    }
  });

  test('auth enabled without a resolved identity refuses a run action', async () => {
    setRequireRunIdentity(true);
    setSessionUserId(undefined);
    mockGetWorkflowRun.mockResolvedValue({ ...MOCK_PAUSED_RUN, user_id: 'starter-a' });
    mockRequestDetachedRunStop.mockClear();
    try {
      const { app } = makeApp();
      const response = await app.request(`/api/workflows/runs/${MOCK_PAUSED_RUN.id}/abandon`, {
        method: 'POST',
      });
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('Only the user who started this run or an admin');
      expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
    } finally {
      setRequireRunIdentity(false);
    }
  });
  // `pause` has no HTTP route; its authorization is tested at the operation.
  // `end-turn` authorizes as a cancel-level run action but is not in RUN_ACTIONS.
  const httpRunActions = [...RUN_ACTIONS.filter(action => action !== 'pause'), 'end-turn'];
  for (const identity of ['another member', 'failed proxy identity'] as const) {
    for (const action of httpRunActions) {
      test(`${action} returns 403 and performs no mutation for ${identity}`, async () => {
        setSessionUserId(identity === 'another member' ? 'member-b' : undefined);
        if (identity === 'failed proxy identity')
          mockFindOrCreateUser.mockRejectedValueOnce(new Error('identity lookup unavailable'));
        const run = {
          ...MOCK_RUNNING_RUN,
          user_id: 'starter-a',
          metadata: { tool_call_attention: [STALLED_CALL] },
        };
        mockGetWorkflowRun.mockResolvedValue(run);
        mockCancelWorkflowRun.mockClear();
        mockDeleteWorkflowRun.mockClear();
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
            : action === 'respond'
              ? { decision: 'custom', text: 'contents' }
              : action === 'end-turn'
                ? { stalls: [STALLED_CALL] }
                : {};
        const response = await app.request(
          `/api/workflows/runs/${run.id}${action === 'delete' ? '' : `/${action}`}`,
          {
            method: action === 'delete' ? 'DELETE' : 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(identity === 'failed proxy identity' ? { 'X-Archon-User': 'proxy-member' } : {}),
            },
            ...(action === 'delete' ? {} : { body: JSON.stringify(body) }),
          }
        );
        expect(response.status).toBe(403);
        expect(await response.text()).toContain('Only the user who started this run or an admin');
        expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
        expect(mockDeleteWorkflowRun).not.toHaveBeenCalled();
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
