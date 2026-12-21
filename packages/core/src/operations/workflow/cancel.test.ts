// @archon-test-isolated
import { describe, test, expect, beforeEach, mock } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { createServer } from 'node:net';
import {
  RunLiveOwnerAlreadyOwnedError,
  probeRunOwnerEndpoint,
  runLiveOwnerPath,
  startRunLiveOwner,
} from '../../services/run-live-owner';
import { DetachedRunOwnerUnavailableError } from '../../services/run-owner-stop';
import {
  operator,
  mockGetWorkflowRun,
  mockReleaseRunResources,
  mockCancelWorkflowRun,
  mockFindChildRuns,
  noOwnerAnswers,
  mockRequestDetachedRunStop,
  makePausedRun,
  makeRunWithScratch,
  mockReclaimContainerEnv,
  isolationStore,
  CancelRefusedError,
  cancelWorkflow,
  createWorkflowOperations,
  operationsDeps,
} from './test-harness';

const trackTempRoot = trackTempRoots();
// Cooperative cancellation reports possible host-command leftovers only on POSIX hosts.
const posix = process.platform === 'win32' ? test.skip : test;

function expectHostCommandWarnings(cleanupWarnings: string[] | undefined): void {
  expect(mockCancelWorkflowRun.mock.calls[0]?.[1]?.warnings).toEqual(cleanupWarnings);
  if (process.platform === 'win32') expect(cleanupWarnings).toBeUndefined();
  else expect(cleanupWarnings?.join(' ')).toContain('Cooperative cancellation cannot rule out');
}

describe('cancelWorkflow', () => {
  beforeEach(() => {
    // Reset, not clear: a row a test queued and the code did not read must not reach the next.
    mockGetWorkflowRun.mockReset();
    mockGetWorkflowRun.mockImplementation(() => Promise.resolve(null));
    mockCancelWorkflowRun.mockClear();
    mockCancelWorkflowRun.mockImplementation(() => Promise.resolve({ cancelled: true }));
    mockFindChildRuns.mockClear();
    mockFindChildRuns.mockImplementation(() => Promise.resolve([]));
    mockRequestDetachedRunStop.mockClear();
    mockRequestDetachedRunStop.mockImplementation(noOwnerAnswers);
  });

  async function refusal(runId = 'run-1'): Promise<InstanceType<typeof CancelRefusedError>> {
    const error = await cancelWorkflow(runId, operator).then(
      () => undefined,
      (rejection: unknown) => rejection
    );
    expect(error).toBeInstanceOf(CancelRefusedError);
    return error as InstanceType<typeof CancelRefusedError>;
  }

  test('cancels cooperatively a run this process executes, without a stop request', async () => {
    // A real endpoint published by this process: the server's own runs look like this.
    const runId = `cancel-in-process-${crypto.randomUUID()}`;
    const owner = await startRunLiveOwner(runId);
    try {
      mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ id: runId, status: 'running' }));

      const result = await cancelWorkflow(runId, operator);

      expect(result).toMatchObject({ kind: 'cooperative', cancelled: true });
      expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
      expectHostCommandWarnings(result.cleanupWarnings);
    } finally {
      await owner.close();
    }
  });

  // A nested sub-run publishes no endpoint of its own, but the executor still stamps it
  // with an execution owner (its root's process), so the sub-run's own record cannot tell
  // "runs inside a live root" from "its owner is gone". The executor's endpoint can: the
  // root records no owner of its own here, so its endpoint counts (`runExecutor`).
  function nestedSubRun(rootRunId: string): WorkflowRun {
    const run = makePausedRun({
      status: 'running',
      parent_run_id: 'parent-run',
      metadata: { execution_owner: { host: 'build-box', pid: 4242 } },
    });
    mockGetWorkflowRun
      .mockResolvedValueOnce(run)
      .mockResolvedValueOnce(
        makePausedRun({ id: 'parent-run', status: 'running', parent_run_id: rootRunId })
      )
      .mockResolvedValueOnce(makePausedRun({ id: rootRunId, status: 'running' }));
    return run;
  }

  test('cancels a sub-run cooperatively when its root is executed by this process', async () => {
    const rootRunId = `cancel-root-${crypto.randomUUID()}`;
    const rootOwner = await startRunLiveOwner(rootRunId);
    try {
      nestedSubRun(rootRunId);

      const result = await cancelWorkflow('run-1', operator);

      expect(result).toMatchObject({ kind: 'cooperative', cancelled: true });
      expect(mockRequestDetachedRunStop).toHaveBeenCalledWith('run-1');
      expectHostCommandWarnings(result.cleanupWarnings);
    } finally {
      await rootOwner.close();
    }
  });

  test("cancels a sub-run cooperatively when its root's owner in another process answers", async () => {
    const rootRunId = `cancel-root-${crypto.randomUUID()}`;
    // Something listening at the root's endpoint that this process did not publish.
    const listener = createServer(socket => socket.destroy());
    await new Promise<void>(resolve => listener.listen(runLiveOwnerPath(rootRunId), resolve));
    try {
      nestedSubRun(rootRunId);

      const result = await cancelWorkflow('run-1', operator);

      expect(result).toMatchObject({ kind: 'cooperative', cancelled: true });
      expectHostCommandWarnings(result.cleanupWarnings);
    } finally {
      await new Promise(resolve => listener.close(resolve));
    }
  });

  posix('omits result warnings when cancellation loses the race', async () => {
    const id = `cancel-child-${crypto.randomUUID()}`;
    const owner = await startRunLiveOwner(id);
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ id, status: 'running' }));
    mockFindChildRuns.mockResolvedValueOnce([
      makePausedRun({ id: 'child', parent_run_id: id, status: 'completed' }),
    ]);
    mockCancelWorkflowRun.mockResolvedValueOnce({ cancelled: false });
    try {
      const result = await cancelWorkflow(id, operator);
      expect(result).toMatchObject({ kind: 'cooperative', cancelled: false });
      expect(result.cleanupWarnings).toBeUndefined();
      expect(mockCancelWorkflowRun.mock.calls[0]?.[1]?.warnings?.join(' ')).toContain(
        'untracked background work'
      );
    } finally {
      await owner.close();
    }
  });

  posix('reports every known host checkout without relying on command history', async () => {
    const id = `cancel-checkouts-${crypto.randomUUID()}`;
    const owner = await startRunLiveOwner(id);
    const parent = makePausedRun({ id, status: 'running', working_path: '/parent' });
    const child = makePausedRun({ id: 'child', parent_run_id: id, working_path: '/child' });
    const grandchild = makePausedRun({
      id: 'grandchild',
      parent_run_id: child.id,
      working_path: '/grandchild',
    });
    mockGetWorkflowRun.mockResolvedValueOnce(parent);
    mockFindChildRuns.mockImplementation(async runId =>
      runId === id ? [child] : runId === child.id ? [grandchild] : []
    );
    try {
      const result = await cancelWorkflow(id, operator);
      for (const run of [parent, child, grandchild]) {
        expect(result.cleanupWarnings).toContainEqual(
          expect.stringContaining(`Run ${run.id} checkout ${JSON.stringify(run.working_path)}`)
        );
      }
      expect(mockCancelWorkflowRun.mock.calls[0]?.[1]?.warnings).toEqual(result.cleanupWarnings);
    } finally {
      await owner.close();
    }
  });

  test('a completed container command produces no host cleanup warning', async () => {
    const id = `cancel-container-${crypto.randomUUID()}`;
    const owner = await startRunLiveOwner(id);
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({ id, status: 'running', metadata: { isolation: 'container' } })
    );
    try {
      expect((await cancelWorkflow(id, operator)).cleanupWarnings).toBeUndefined();
    } finally {
      await owner.close();
    }
  });

  // #2325: cancel refuses when no owner answers. A sub-run resumed on its own whose
  // process died, or one inside a root whose process died, has nobody to see the flip.
  test('refuses a sub-run when no owner answers for it or its root, showing the recorded owner', async () => {
    const rootRunId = `cancel-root-${crypto.randomUUID()}`;
    nestedSubRun(rootRunId);

    const error = await refusal();

    expect(error.reason).toBe('no_owner_answered');
    expect(error.message).toContain('Recorded owner: host build-box, pid 4242.');
    expect(error.message).toContain(
      'No live owner answered at any run of its tree that records the same process either.'
    );
    expect(error.message).toContain('abandon the run to release it');
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('refuses a sub-run whose ancestor rows are gone: no root is left to answer', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({ status: 'running', parent_run_id: 'deleted-parent' })
    );

    const error = await refusal();

    expect(error.reason).toBe('no_owner_answered');
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  // A process started on a sub-run publishes its endpoint for that sub-run alone, and once the
  // sub-run finishes it goes on to continue the parent (`runExecutor`). Cancelling that parent
  // must find the process through the finished sub-run's endpoint, without stopping it.
  describe('a parent its finished sub-run continued', () => {
    const owner = { host: hostname(), pid: 4242, uid: process.getuid?.() };
    const row = (overrides: Partial<WorkflowRun>): WorkflowRun =>
      makePausedRun({ status: 'running', metadata: { execution_owner: owner }, ...overrides });

    // As in a fan-out: `child` finished and its process continued the parent, which started
    // `next`. `next` can be continued apart from the parent (a durable wait `wake` resumes).
    function topLevel(): { parent: WorkflowRun; child: WorkflowRun; next: WorkflowRun } {
      const parent = row({ id: `cancel-parent-${crypto.randomUUID()}` });
      const child = row({
        id: `cancel-child-${crypto.randomUUID()}`,
        parent_run_id: parent.id,
        status: 'completed',
      });
      const next = row({ id: `cancel-next-${crypto.randomUUID()}`, parent_run_id: parent.id });
      mockGetWorkflowRun.mockResolvedValueOnce(parent);
      mockFindChildRuns.mockImplementation(async id => (id === parent.id ? [child, next] : []));
      return { parent, child, next };
    }

    test('cancels it and its unfinished sub-runs cooperatively while that process answers, stopping nothing', async () => {
      const { parent, child, next } = topLevel();
      const live = await startRunLiveOwner(child.id);
      try {
        const result = await cancelWorkflow(parent.id, operator);

        expect(result).toMatchObject({ kind: 'cooperative', cancelled: true });
        expect(mockCancelWorkflowRun.mock.calls.map(([id]) => id)).toEqual([parent.id, next.id]);
        expect(mockRequestDetachedRunStop.mock.calls).toEqual([[parent.id]]);
      } finally {
        await live.close();
      }
    });

    test('warns of a sub-run it could not cancel', async () => {
      const { parent, child, next } = topLevel();
      mockCancelWorkflowRun.mockImplementation(async id => ({ cancelled: id !== next.id }));
      const live = await startRunLiveOwner(child.id);
      try {
        const result = await cancelWorkflow(parent.id, operator);

        expect(result).toMatchObject({ kind: 'cooperative', cancelled: true });
        expect(result.cleanupWarnings).toContainEqual(
          `1 sub-run(s) of run ${parent.id} could not be cancelled and may still be running. ` +
            'Check its sub-runs, and cancel or abandon each one still running.'
        );
      } finally {
        await live.close();
      }
    });

    test('cancels an intermediate parent of a three-level nest the same way', async () => {
      const grandparent = row({ id: `cancel-grand-${crypto.randomUUID()}`, status: 'paused' });
      const parent = row({
        id: `cancel-mid-${crypto.randomUUID()}`,
        parent_run_id: grandparent.id,
      });
      const child = row({
        id: `cancel-leaf-${crypto.randomUUID()}`,
        parent_run_id: parent.id,
        status: 'completed',
      });
      mockGetWorkflowRun.mockResolvedValueOnce(parent).mockResolvedValueOnce(grandparent);
      mockFindChildRuns.mockImplementation(async id => (id === parent.id ? [child] : []));
      const live = await startRunLiveOwner(child.id);
      try {
        const result = await cancelWorkflow(parent.id, operator);

        expect(result).toMatchObject({ kind: 'cooperative', cancelled: true });
        expect(mockRequestDetachedRunStop.mock.calls).toEqual([[parent.id]]);
      } finally {
        await live.close();
      }
    });

    test('refuses it as orphaned once that process has gone', async () => {
      const { parent, child } = topLevel();
      const live = await startRunLiveOwner(child.id);
      await live.close();

      const error = await refusal(parent.id);

      expect(error.reason).toBe('no_owner_answered');
      expect(error.next).toBe('abandon');
      expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
    });

    // A socket this user may not open is a live listener that cannot be asked: it does not
    // prove the process gone. Root bypasses the permission check.
    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'refuses it, naming the sub-run, when that process cannot be asked',
      async () => {
        const { parent, child } = topLevel();
        const live = await startRunLiveOwner(child.id);
        chmodSync(runLiveOwnerPath(child.id), 0o000);
        try {
          // Not this process's own endpoint, as the operator's command sees it.
          const error = await createWorkflowOperations({
            ...operationsDeps,
            probeRunOwner: probeRunOwnerEndpoint,
          })
            .cancelWorkflow(parent.id, operator)
            .catch((rejection: unknown) => rejection);

          expect(error).toBeInstanceOf(CancelRefusedError);
          const refused = error as InstanceType<typeof CancelRefusedError>;
          expect(refused.reason).toBe('not_stopped');
          expect(refused.message).toContain(child.id);
          expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
        } finally {
          await live.close();
        }
      }
    );
  });

  // A sub-run resumed on its own (a durable wait or a scheduled quota resume) has a live
  // owner of its own, in whatever process resumed it. Its parent id says nothing about that.
  test('refuses a sub-run whose own live owner answered and cannot be stopped from here', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({ status: 'running', parent_run_id: 'root-run' })
    );
    mockRequestDetachedRunStop.mockImplementationOnce(() =>
      Promise.reject(new DetachedRunOwnerUnavailableError('run-1', 'detail', 'not_detached'))
    );

    const error = await refusal();

    expect(error.reason).toBe('not_stopped');
    expect(error.message).toContain('The run was not changed.');
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('stops a sub-run whose own detached owner answered before recording cancelled', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({ status: 'running', parent_run_id: 'root-run' })
    );
    const order: string[] = [];
    mockRequestDetachedRunStop.mockImplementationOnce(() =>
      Promise.resolve({
        pid: 42,
        stop: async () => {
          order.push('stop');
          return { warnings: [] };
        },
        release: () => undefined,
      })
    );
    mockCancelWorkflowRun.mockImplementationOnce(() => {
      order.push('cancel');
      return Promise.resolve({ cancelled: true });
    });

    const result = await cancelWorkflow('run-1', operator);

    expect(order).toEqual(['stop', 'cancel']);
    expect(result).toMatchObject({ kind: 'stopped', pid: 42 });
  });

  test('stops an owner in another process before recording cancelled', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'running' }));
    const order: string[] = [];
    mockRequestDetachedRunStop.mockImplementationOnce(() =>
      Promise.resolve({
        pid: 42,
        stop: async () => {
          order.push('stop');
          return { warnings: [] };
        },
        release: () => undefined,
      })
    );
    mockCancelWorkflowRun.mockImplementationOnce(() => {
      order.push('cancel');
      return Promise.resolve({ cancelled: true });
    });

    const result = await cancelWorkflow('run-1', operator);

    expect(order).toEqual(['stop', 'cancel']);
    expect(result).toMatchObject({ kind: 'stopped', pid: 42 });
  });

  // The stopped owner's nodes can no longer write, so its scratch goes; an output holder
  // that outlived the stop still could.
  test.each([
    [[], false],
    [['An output holder is still running.'], true],
  ] as const)('a stop with warnings %p keeps the run’s scratch: %p', async (warnings, kept) => {
    const root = trackTempRoot(join(getArchonWorkspacesPath(), '_cwd', `cancel-${randomUUID()}`));
    const { run, checkout } = makeRunWithScratch(root, { status: 'running' });
    mockGetWorkflowRun.mockResolvedValueOnce(run);
    mockRequestDetachedRunStop.mockImplementationOnce(() =>
      Promise.resolve({
        pid: 42,
        stop: async () => ({ warnings: [...warnings] }),
        release: () => undefined,
      })
    );

    mockReleaseRunResources.mockClear();
    if (!kept) mockReleaseRunResources.mockRejectedValueOnce(new Error('image removal denied'));
    const result = await cancelWorkflow(run.id, operator);
    if (!kept) expect(result.cleanupWarnings?.join(' ')).toContain('image removal denied');

    expect(mockReleaseRunResources.mock.calls).toEqual(kept ? [] : [[run.id]]);
    expect(existsSync(checkout)).toBe(kept);
  });

  test('refuses when no owner answers, showing the recorded owner facts', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({
        status: 'running',
        last_activity_at: new Date('2026-09-20T10:00:00.000Z'),
        metadata: { execution_owner: { host: 'build-box', pid: 4242 } },
      })
    );

    const error = await refusal();

    expect(error.reason).toBe('no_owner_answered');
    expect(error.message).toContain('Recorded owner: host build-box, pid 4242.');
    expect(error.message).toContain('Last activity: 2026-09-20T10:00:00.000Z.');
    expect(error.message).toContain('run run-1 was not changed');
    expect(error.next).toBe('abandon');
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  // Only an endpoint that could not be asked leaves abandon as the next step; an owner that
  // answered and cannot be stopped from here, or may still run, is not one abandon answers.
  for (const [reason, next] of [
    ['not_detached', undefined],
    ['unproven', undefined],
    [undefined, 'abandon'],
  ] as const) {
    test(`an owner endpoint that answered (${String(reason)}) is refused unchanged, next ${String(next)}`, async () => {
      mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'running' }));
      mockRequestDetachedRunStop.mockImplementationOnce(() =>
        Promise.reject(new DetachedRunOwnerUnavailableError('run-1', 'detail', reason))
      );

      const error = await refusal();

      expect(error.reason).toBe('not_stopped');
      expect(error.next).toBe(next);
      expect(error.message).toContain('The run was not changed.');
      expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
    });
  }

  test('an owner that cannot be stopped is refused unchanged', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'running' }));
    mockRequestDetachedRunStop.mockImplementationOnce(() =>
      Promise.resolve({
        pid: 42,
        stop: () => Promise.reject(new Error('process group 42 is still running')),
        release: () => undefined,
      })
    );

    const error = await refusal();

    expect(error.reason).toBe('not_stopped');
    expect(error.message).toContain('(pid 42): process group 42 is still running');
    expect(error.next).toBeUndefined();
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  // Invariant (#2325): no timer, age or PID decides liveness. An owner recorded as this
  // very process, active a moment ago, is still not an owner that answered.
  test('a recent, live-looking recorded owner does not stand in for an owner that answered', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({
        status: 'running',
        last_activity_at: new Date(),
        metadata: {
          execution_owner: { host: hostname(), pid: process.pid, uid: process.getuid?.() },
        },
      })
    );

    const error = await refusal();

    expect(error.reason).toBe('no_owner_answered');
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  // A queued run that no process is starting has nothing to stop: it is recorded
  // cancelled while still pending, so its start never claims it.
  test('cancels a pending run that no owner answers for, stopping nothing and warning of nothing', async () => {
    const root = trackTempRoot(join(getArchonWorkspacesPath(), '_cwd', `cancel-${randomUUID()}`));
    const { run, checkout: scratch } = makeRunWithScratch(root, {
      status: 'pending',
      working_path: '/repo/worktrees/pending',
    });
    mockGetWorkflowRun.mockResolvedValueOnce(run);
    mockReleaseRunResources.mockClear();

    const result = await cancelWorkflow(run.id, operator);

    expect(result).toEqual({ kind: 'pending', run });
    expect(mockCancelWorkflowRun.mock.calls).toEqual([
      [run.id, { cancel_reason: 'operator' }, { pendingOnly: true }],
    ]);
    expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
    expect(mockReleaseRunResources.mock.calls).toEqual([[run.id]]);
    expect(existsSync(scratch)).toBe(false);
  });

  test('refuses a pending run a live process is starting, leaving it unchanged', async () => {
    const runId = `cancel-starting-${crypto.randomUUID()}`;
    const owner = await startRunLiveOwner(runId);
    try {
      mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ id: runId, status: 'pending' }));

      const error = await refusal(runId);

      expect(error.reason).toBe('starting');
      expect(error.message).toContain('The run was not changed.');
      expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
    } finally {
      await owner.close();
    }
  });

  // A start waiting for a held checkout has prepared it and rechecks its own status at every
  // turn, so its live starter does not stop the cancel.
  test('withdraws a pending run that waits for its turn, though a live process is starting it', async () => {
    const runId = `cancel-waiting-${crypto.randomUUID()}`;
    const owner = await startRunLiveOwner(runId);
    try {
      const waiting = makePausedRun({
        id: runId,
        status: 'pending',
        metadata: {
          start_wait: { kind: 'checkout', heldBy: 'holder', since: '2026-12-08T10:00:00.000Z' },
        },
      });
      mockGetWorkflowRun.mockResolvedValueOnce(waiting);

      expect(await cancelWorkflow(runId, operator)).toMatchObject({ kind: 'pending' });
      expect(mockCancelWorkflowRun.mock.calls.at(-1)).toEqual([
        runId,
        { cancel_reason: 'operator' },
        { pendingOnly: true },
      ]);
    } finally {
      await owner.close();
    }
  });

  // An intermediate parent resumed on its own publishes its own endpoint and claims its
  // children; its root may have no owner at all.
  test('refuses a pending sub-run whose intermediate parent answers, though its root does not', async () => {
    const parentId = `cancel-parent-${crypto.randomUUID()}`;
    const parentOwner = await startRunLiveOwner(parentId);
    try {
      mockGetWorkflowRun
        .mockResolvedValueOnce(makePausedRun({ status: 'pending', parent_run_id: parentId }))
        .mockResolvedValueOnce(
          makePausedRun({ id: parentId, status: 'running', parent_run_id: 'dead-root' })
        )
        .mockResolvedValueOnce(makePausedRun({ id: 'dead-root', status: 'paused' }));

      const error = await refusal();

      expect(error.reason).toBe('starting');
      expect(error.message).toContain(parentId);
      expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
    } finally {
      await parentOwner.close();
    }
  });

  // The fence: a starter takes the run's owner lock and re-reads the run before it
  // prepares, so cancel must hold that lock while it writes.
  test('holds the run owner lock while it records a pending run cancelled', async () => {
    const runId = `cancel-fence-${crypto.randomUUID()}`;
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ id: runId, status: 'pending' }));
    let starterDuringWrite: unknown;
    mockCancelWorkflowRun.mockImplementationOnce(async () => {
      starterDuringWrite = await startRunLiveOwner(runId).catch((error: unknown) => error);
      return { cancelled: true };
    });

    expect(await cancelWorkflow(runId, operator)).toMatchObject({ kind: 'pending' });

    expect(starterDuringWrite).toBeInstanceOf(RunLiveOwnerAlreadyOwnedError);
    const later = await startRunLiveOwner(runId);
    await later.close();
  });

  test('refuses a pending run that started before the cancel was recorded', async () => {
    mockGetWorkflowRun
      .mockResolvedValueOnce(makePausedRun({ status: 'pending' }))
      .mockResolvedValueOnce(makePausedRun({ status: 'running' }));
    mockCancelWorkflowRun.mockResolvedValueOnce({ cancelled: false });

    const error = await refusal();

    expect(error.reason).toBe('starting');
    expect(error.message).toContain('it was not cancelled');
  });

  test('refuses a run that is not running without asking for an owner', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'paused' }));

    const error = await refusal();

    expect(error.reason).toBe('not_running');
    expect(error.next).toBeUndefined();
    expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('does not report a stopped run cancelled when another transition won it', async () => {
    mockGetWorkflowRun
      .mockResolvedValueOnce(makePausedRun({ status: 'running' }))
      .mockResolvedValueOnce(makePausedRun({ status: 'completed' }));
    mockRequestDetachedRunStop.mockImplementationOnce(() =>
      Promise.resolve({ pid: 42, stop: async () => ({ warnings: [] }), release: () => undefined })
    );
    mockCancelWorkflowRun.mockResolvedValueOnce({ cancelled: false });

    await expect(cancelWorkflow('run-1', operator)).rejects.toThrow(
      'The run status is completed; it was not reported as cancelled'
    );
  });

  describe('a container run', () => {
    const containerRun = (metadata: Record<string, unknown>) =>
      makePausedRun({ status: 'running', metadata: { isolation: 'container', ...metadata } });
    const getById = isolationStore.getById as ReturnType<typeof mock>;
    const answeringOwner = (order: string[]) => () =>
      Promise.resolve({
        pid: 42,
        stop: async () => {
          order.push('stop');
          return { warnings: [] };
        },
        release: () => undefined,
      });

    beforeEach(() => {
      getById.mockReset();
      getById.mockResolvedValue({ id: 'env-9', provider: 'container' });
      mockReclaimContainerEnv.mockReset();
      mockReclaimContainerEnv.mockResolvedValue();
    });

    test('stops its owner, then confirms its container stopped, before recording cancelled', async () => {
      mockGetWorkflowRun.mockResolvedValueOnce(containerRun({ isolation_env_id: 'env-9' }));
      const order: string[] = [];
      mockRequestDetachedRunStop.mockImplementationOnce(answeringOwner(order));
      mockReclaimContainerEnv.mockImplementation(async () => {
        order.push('reclaim');
      });
      mockCancelWorkflowRun.mockImplementationOnce(() => {
        order.push('cancel');
        return Promise.resolve({ cancelled: true });
      });

      expect(await cancelWorkflow('run-1', operator)).toMatchObject({ kind: 'stopped' });
      expect(order.slice(0, 3)).toEqual(['stop', 'reclaim', 'cancel']);
    });

    test('is refused unchanged when its container cannot be confirmed stopped', async () => {
      mockGetWorkflowRun.mockResolvedValueOnce(containerRun({ isolation_env_id: 'env-9' }));
      mockRequestDetachedRunStop.mockImplementationOnce(answeringOwner([]));
      mockReclaimContainerEnv.mockRejectedValue(new Error('docker daemon unavailable'));

      const error = await refusal();

      expect(error.reason).toBe('not_stopped');
      expect(error.message).toContain('could not be confirmed stopped. Run state was not changed');
      expect(error.next).toBe('abandon');
      expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
    });

    test.each([
      ['its container is not tracked', { isolation_env_id: 'missing-env' }],
      ['it has no tracking id', {}],
    ] as const)('is refused before its owner is stopped when %s', async (_case, metadata) => {
      getById.mockResolvedValue(null);
      mockGetWorkflowRun.mockResolvedValueOnce(containerRun(metadata));

      const error = await refusal();

      expect(error.reason).toBe('not_stopped');
      expect(error.message).toContain('Cannot confirm the isolation container');
      expect(error.next).toBe('abandon');
      expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
      expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
    });
  });
});
