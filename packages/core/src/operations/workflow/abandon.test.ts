// @archon-test-isolated
import { RunActionForbiddenError } from '../run-authorization';
import { describe, test, expect, mock, beforeEach, spyOn } from 'bun:test';
import { workflowEventRowSchema } from '@archon/workflows/schemas/workflow-event';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import { getRunArtifactsDirForRoot } from '@archon/paths';
import { commit, createFileWorkflowStore } from '@archon/workflows/file-store';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowOperationsDeps } from '../workflow-operations';
import {
  releaseRunVerificationImages,
  type IIsolationStore,
  type IsolationEnvironmentRow,
} from '@archon/isolation';
import {
  createRunResourceRelease,
  VERIFICATION_IMAGE_RECORD_DIR,
} from '../../services/cleanup/run-verification-images';
import {
  probeRunOwnerEndpoint,
  runLiveOwnerPath,
  startRunLiveOwner,
} from '../../services/run-live-owner';
import { DetachedRunOwnerUnavailableError } from '../../services/run-owner-stop';
import {
  operator,
  mockGetWorkflowRun,
  mockReleaseRunResources,
  mockPersistWorkflowEvent,
  mockListWorkflowRuns,
  mockCancelWorkflowRun,
  mockCancelResumableRunsForConversation,
  mockListResumableRunsForConversation,
  mockFindChildRuns,
  mockGetRunAncestry,
  mockReclaimContainerEnv,
  noOwnerAnswers,
  mockRequestDetachedRunStop,
  mockSetRunHold,
  isolationStore,
  operationsDeps,
  store,
  makePausedRun,
  makeRunWithScratch,
  createWorkflowOperations,
  AbandonRefusedError,
  isRunOwnedByThisProcess,
  probeRunOwner,
  abandonWorkflow,
  abandonResumableRunsForConversation,
} from './test-harness';

const trackTempRoot = trackTempRoots();
const scratchRoot = () =>
  trackTempRoot(join(getArchonWorkspacesPath(), '_cwd', `abandon-${randomUUID()}`));

/** The spend read for each cancel; what it holds is `readRunEndUsage`'s, tested with real stores. */
const readSpend = { usage: expect.anything() };

describe('abandonWorkflow', () => {
  beforeEach(() => {
    mockSetRunHold.mockClear();
    mockListWorkflowRuns.mockReset();
    mockGetWorkflowRun.mockClear();
    mockCancelWorkflowRun.mockClear();
    mockCancelWorkflowRun.mockImplementation(() => Promise.resolve({ cancelled: true }));
    mockReclaimContainerEnv.mockClear();
    mockReclaimContainerEnv.mockImplementation(() => Promise.resolve());
    mockFindChildRuns.mockClear();
    mockFindChildRuns.mockImplementation(() => Promise.resolve([]));
    mockRequestDetachedRunStop.mockClear();
    mockRequestDetachedRunStop.mockImplementation(noOwnerAnswers);
  });

  test.each(['running', 'failed'] as const)('cancels a %s run', async status => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status }));

    const { run, cancelled, cascadeFailures, blockedParentRunId } = await abandonWorkflow(
      'run-1',
      operator
    );
    expect(run.id).toBe('run-1');
    expect(cancelled).toBe(true);
    expect(cascadeFailures).toBe(0);
    expect(blockedParentRunId).toBeNull();
    expect(mockCancelWorkflowRun).toHaveBeenCalledWith(
      'run-1',
      { cancel_reason: 'operator' },
      readSpend
    );
  });

  test.each(['completed', 'cancelled'] as const)('refuses a %s run', async status => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status }));
    await expect(abandonWorkflow('run-1', operator)).rejects.toThrow('Cannot abandon');
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('returns host inventory recovery warnings for the abandoned run and its cancelled child', async () => {
    const output_root = scratchRoot();
    const root = makePausedRun({
      output_root,
      metadata: { execution_owner: { host: hostname(), pid: process.pid } },
    });
    const child = makePausedRun({
      id: 'child-inventory',
      parent_run_id: root.id,
      output_root,
      metadata: { execution_owner: { host: hostname(), pid: process.pid } },
    });
    // Both runs recorded a verification build, so cleanup asks Docker about them.
    for (const run of [root, child]) {
      const record = join(
        getRunArtifactsDirForRoot(output_root, run.id),
        VERIFICATION_IMAGE_RECORD_DIR
      );
      mkdirSync(record, { recursive: true });
      writeFileSync(join(record, 'check'), 'sha256:built');
    }
    const runs = new Map([root, child].map(run => [run.id, run]));
    const operationStore: WorkflowOperationsDeps['store'] = {
      ...store,
      getWorkflowRun: async id => runs.get(id) ?? null,
      findChildRuns: async id => (id === root.id ? [child] : []),
      cancelWorkflowRun: async id => {
        const run = runs.get(id);
        if (!run) throw new Error(`Missing run ${id}`);
        run.status = 'cancelled';
        return { cancelled: true };
      },
    };
    const inventory = mock(async () => {
      throw new Error('inventory unavailable');
    });
    const operations = createWorkflowOperations({
      getUserRole: async () => undefined,
      store: operationStore,
      hostStore: { isolation: isolationStore },
      requestDetachedRunStop: noOwnerAnswers,
      isRunOwnedByThisProcess: () => false,
      probeRunOwner: async () => 'absent',
      reclaimRunWorktree: async () => ({ warnings: [] }),
      reclaimContainerEnv: mockReclaimContainerEnv,
      releaseRunResources: createRunResourceRelease(operationStore, (id, env) =>
        releaseRunVerificationImages(id, env, inventory)
      ),
    });
    const stderr = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await operations.abandonWorkflow(root.id, operator);
      expect(result.cancelled).toBe(true);
      for (const run of [root, child]) {
        const warning = result.cleanupWarnings?.find(text => text.includes(`Run ${run.id} `));
        expect(warning).toContain('inventory failed');
      }
    } finally {
      stderr.mockRestore();
    }
  });

  // #2121 Phase 2 (D7): abandoning a parent cascade-cancels its non-terminal
  // sub-run descendants (children AND grandchildren), skipping already-terminal ones.
  test('cascade-cancels non-terminal sub-run descendants', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'running' }));
    // run-1 → [child-a (paused), child-done (completed)]; child-a → [grandchild (running)].
    mockFindChildRuns.mockImplementation(parentId => {
      if (parentId === 'run-1') {
        return Promise.resolve([
          makePausedRun({ id: 'child-a', status: 'paused' }),
          makePausedRun({ id: 'child-done', status: 'completed' }),
        ]);
      }
      if (parentId === 'child-a') {
        return Promise.resolve([makePausedRun({ id: 'grandchild', status: 'running' })]);
      }
      return Promise.resolve([]);
    });

    await abandonWorkflow('run-1', operator);

    const cancelled = mockCancelWorkflowRun.mock.calls.map(c => c[0]);
    expect(cancelled).toContain('run-1'); // the parent itself
    expect(cancelled).toContain('child-a'); // non-terminal child
    expect(cancelled).toContain('grandchild'); // non-terminal grandchild
    expect(cancelled).not.toContain('child-done'); // already terminal — skipped
  });

  // A sub-run resumed on its own runs in another process, on the parent's slots. Its row does not
  // say whether that process still runs its nodes: a gate pauses it beside a node that works.
  describe('a sub-run executed in its own process', () => {
    const SUBRUN = 'child-live';
    /** The tree, and every stop, hold and record of it in the order they happen. */
    function tree(status: WorkflowRun['status'], unconfirmed: string[] = []) {
      const root = makePausedRun({ status: 'paused' });
      const child = makePausedRun({ id: SUBRUN, status, parent_run_id: root.id });
      mockGetWorkflowRun.mockResolvedValueOnce(root);
      mockFindChildRuns.mockImplementation(async id => (id === root.id ? [child] : []));
      mockGetRunAncestry.mockImplementation(async id =>
        id === SUBRUN ? [child, root] : id === root.id ? [root] : []
      );
      const order: string[] = [];
      const lease = (id: string) => ({
        pid: 42,
        stop: async () => {
          order.push(`stop ${id}`);
          return { warnings: id === SUBRUN ? unconfirmed : [] };
        },
        release: () => order.push(`release ${id}`),
      });
      mockRequestDetachedRunStop.mockImplementation(async id => lease(id));
      const operations = createWorkflowOperations({
        ...operationsDeps,
        store: {
          ...store,
          setRunHold: async (id, reason) => {
            order.push(`hold ${id}`);
            return mockSetRunHold(id, reason);
          },
          cancelWorkflowRun: async (id, options) => {
            order.push(`record ${id}`);
            return mockCancelWorkflowRun(id, options);
          },
        },
      });
      return { operations, order, lease };
    }

    test.each(['running', 'paused', 'failed'] as const)(
      'is stopped, its row %s, before anything is recorded, and a clean stop holds nothing',
      async status => {
        const { operations, order } = tree(status);
        const result = await operations.abandonWorkflow('run-1', operator);

        expect(order.slice(0, 2).sort()).toEqual(['stop child-live', 'stop run-1']);
        expect(order.slice(2)).toEqual(['record run-1', 'record child-live']);
        expect(result.cascadeFailures).toBe(0);
        expect(result.cleanupWarnings).toBeUndefined();
      }
    );

    test.each(['running', 'paused'] as const)(
      'holds itself and its parent, its row %s, when its stop left a process unconfirmed',
      async status => {
        const { operations, order } = tree(status, ['process group 77 (still running)']);
        const result = await operations.abandonWorkflow('run-1', operator);

        expect(order.slice(2)).toEqual([
          'hold child-live',
          'hold run-1',
          'record run-1',
          'record child-live',
        ]);
        const reasons = new Map(mockSetRunHold.mock.calls);
        expect(reasons.get(SUBRUN)).toContain('process group 77');
        expect(reasons.get('run-1')).toContain('sub-run child-live, which has its own hold');
        expect(result.cleanupWarnings?.join(' ')).toContain('sub-run child-live');
      }
    );

    test.each(['running', 'paused'] as const)(
      'refuses the abandon, its row %s, and changes nothing when it cannot be stopped',
      async status => {
        for (const reason of ['not_detached', 'unproven'] as const) {
          const { operations, order, lease } = tree(status);
          mockRequestDetachedRunStop.mockImplementation(async id => {
            if (id === SUBRUN) throw new DetachedRunOwnerUnavailableError(id, 'detail', reason);
            return lease(id);
          });
          const error = await operations.abandonWorkflow('run-1', operator).catch(e => e);

          expect(error).toBeInstanceOf(AbandonRefusedError);
          expect(error.reason).toBe('not_stopped');
          expect(error.message).toContain('Run run-1 was not changed');
          expect(error.message).toContain('Then try run run-1 again');
          // The command it names is one that takes the run in this state.
          expect(error.message.includes(`archon workflow cancel --run ${SUBRUN}`)).toBe(
            reason === 'not_detached'
          );
          expect(order).toEqual(['release run-1']);
        }
      }
    );

    test('refuses the abandon when its executor answers at a run this one does not stop', async () => {
      const { operations, order, lease } = tree('paused');
      const row = makePausedRun({
        id: SUBRUN,
        parent_run_id: 'run-1',
        metadata: { execution_owner: { host: hostname(), pid: 77 } },
      });
      const finished = makePausedRun({
        id: 'finished',
        status: 'completed',
        parent_run_id: SUBRUN,
        metadata: { execution_owner: { host: hostname(), pid: 77 } },
      });
      mockFindChildRuns.mockImplementation(async id =>
        id === 'run-1' ? [row] : id === SUBRUN ? [finished] : []
      );
      mockRequestDetachedRunStop.mockImplementation(async id =>
        id === 'run-1' ? lease(id) : noOwnerAnswers()
      );
      const live = await startRunLiveOwner('finished');
      try {
        await expect(operations.abandonWorkflow('run-1', operator)).rejects.toThrow(
          `archon workflow cancel --run ${SUBRUN}`
        );
        expect(order).toEqual(['release run-1']);
      } finally {
        await live.close();
      }
    });
  });

  test('refuses, changing nothing, when the sub-runs of a run could not be read', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'running' }));
    mockFindChildRuns.mockImplementation(async id => {
      if (id === 'child') throw new Error('child lookup unavailable');
      return [makePausedRun({ id: 'child', status: 'running' })];
    });
    await expect(abandonWorkflow('run-1', operator)).rejects.toThrow(
      'the sub-runs of run child could not be read'
    );
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  // Best-effort resilience: one descendant's cancel throwing must not abort the
  // walk — siblings still get cancelled, and the failure count is surfaced.
  test('cascade continues past a failing descendant and reports the failure count', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'running' }));
    mockFindChildRuns.mockImplementation(parentId => {
      if (parentId === 'run-1') {
        return Promise.resolve([
          makePausedRun({ id: 'child-a', status: 'running' }),
          makePausedRun({ id: 'child-b', status: 'paused' }),
          makePausedRun({ id: 'child-c', status: 'running' }),
        ]);
      }
      return Promise.resolve([]);
    });
    const err = new Error('db blip');
    mockCancelWorkflowRun.mockImplementation(id =>
      id === 'child-b' ? Promise.reject(err) : Promise.resolve({ cancelled: true })
    );

    const { cascadeFailures } = await abandonWorkflow('run-1', operator);

    expect(cascadeFailures).toBe(1);
    const cancelled = mockCancelWorkflowRun.mock.calls.map(c => c[0]);
    expect(cancelled).toContain('child-a');
    expect(cancelled).toContain('child-c'); // sibling AFTER the failure still cancelled
  });

  for (const status of ['completed', 'cancelled'] as const) {
    test(`a child becoming ${status} during cancellation is not a failure and is still traversed`, async () => {
      mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'running' }));
      mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ id: 'child', status }));
      mockFindChildRuns.mockImplementation(async parentId => {
        if (parentId === 'run-1') return [makePausedRun({ id: 'child', status: 'running' })];
        if (parentId === 'child') return [makePausedRun({ id: 'grandchild', status: 'paused' })];
        return [];
      });
      mockCancelWorkflowRun.mockImplementation(async id => ({ cancelled: id !== 'child' }));
      const result = await abandonWorkflow('run-1', operator);
      expect(result.cascadeFailures).toBe(0);
      expect(mockCancelWorkflowRun).toHaveBeenCalledWith(
        'grandchild',
        {
          cancel_reason: 'operator',
        },
        readSpend
      );
    });
  }

  for (const status of ['failed', null, 'lookup-error'] as const) {
    test(`a false child cancellation remains a failure when the re-read is ${status}`, async () => {
      mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'running' }));
      const err = new Error('state unavailable');
      if (status === 'lookup-error') mockGetWorkflowRun.mockRejectedValueOnce(err);
      else
        mockGetWorkflowRun.mockResolvedValueOnce(
          status ? makePausedRun({ id: 'child', status }) : null
        );
      mockFindChildRuns.mockImplementation(async parentId =>
        parentId === 'run-1' ? [makePausedRun({ id: 'child', status: 'running' })] : []
      );
      mockCancelWorkflowRun.mockImplementation(async id => ({ cancelled: id !== 'child' }));
      const result = await abandonWorkflow('run-1', operator);
      expect(result.cancelled).toBe(true);
      expect(result.cascadeFailures).toBe(1);
      expect(mockFindChildRuns).toHaveBeenCalledWith('child');
    });
  }

  test.each(['wide', 'deep'] as const)('cancels every sub-run of a %s tree', async shape => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'running' }));
    const children = Array.from({ length: 1000 }, (_, i) =>
      makePausedRun({ id: `child-${i}`, status: 'running' })
    );
    mockFindChildRuns.mockImplementation(async parentId => {
      if (shape === 'wide') return parentId === 'run-1' ? children : [];
      return children.slice(...(parentId === 'run-1' ? [0, 1] : nextOf(parentId)));
    });
    const nextOf = (id: string): [number, number] => {
      const next = Number(id.slice('child-'.length)) + 1;
      return [next, next + 1];
    };

    const { cascadeFailures } = await abandonWorkflow('run-1', operator);

    expect(cascadeFailures).toBe(0);
    expect(mockCancelWorkflowRun.mock.calls.map(call => call[0])).toEqual([
      'run-1',
      ...children.map(child => child.id),
    ]);
  });

  // Abandoning a CHILD directly strands a parent paused on it — the op surfaces
  // the blocked parent's id so callers can point the user at it.
  test('surfaces the parent run id when abandoning a child its parent is blocked on', async () => {
    const child = makePausedRun({
      id: 'child-1',
      status: 'running',
      parent_run_id: 'parent-1',
    });
    const parent = makePausedRun({
      id: 'parent-1',
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'sub',
          kind: 'children',
          pauseId: 'pause-sub',
          waitingSince: '2026-01-01T00:00:00.000Z',
          childRunIds: ['child-1'],
        },
      },
    });
    mockGetWorkflowRun.mockImplementation((id: unknown) =>
      Promise.resolve(id === 'child-1' ? child : id === 'parent-1' ? parent : null)
    );

    const { blockedParentRunId } = await abandonWorkflow('child-1', operator);
    expect(blockedParentRunId).toBe('parent-1');

    // Parent paused on a DIFFERENT child → not blocked on us → null.
    (parent.metadata as { wait: { childRunIds: string[] } }).wait.childRunIds = ['other-child'];
    const second = await abandonWorkflow('child-1', operator);
    expect(second.blockedParentRunId).toBeNull();
    mockGetWorkflowRun.mockReset();
    mockGetWorkflowRun.mockImplementation(() => Promise.resolve(null));
  });

  test('surfaces the parent run id when abandoning one of the children a fan-out waits on', async () => {
    const child = makePausedRun({ id: 'child-2', status: 'paused', parent_run_id: 'parent-1' });
    const parent = makePausedRun({
      id: 'parent-1',
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'work',
          kind: 'children',
          pauseId: 'pause-work',
          waitingSince: '2026-01-01T00:00:00.000Z',
          childRunIds: ['child-1', 'child-2'],
          unspawnedItems: 0,
        },
      },
    });
    mockGetWorkflowRun.mockImplementation((id: unknown) =>
      Promise.resolve(id === 'child-2' ? child : id === 'parent-1' ? parent : null)
    );

    const { blockedParentRunId } = await abandonWorkflow('child-2', operator);
    expect(blockedParentRunId).toBe('parent-1');
    mockGetWorkflowRun.mockReset();
    mockGetWorkflowRun.mockImplementation(() => Promise.resolve(null));
  });

  // M2 — abandoning a CONTAINER run reclaims its container + volume in the SHARED op
  // (so web and Slack, not just the CLI, free the resources immediately).
  test('reclaims a container run’s env on abandon', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({
        status: 'paused',
        metadata: { isolation: 'container', isolation_env_id: 'env-9' },
      })
    );
    await abandonWorkflow('run-1', operator);
    expect(mockReclaimContainerEnv).toHaveBeenCalledWith('env-9', isolationStore);
  });

  test('does not reclaim for a non-container run', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'running' }));
    await abandonWorkflow('run-1', operator);
    expect(mockReclaimContainerEnv).not.toHaveBeenCalled();
  });

  // Race: a concurrent transition already took the run terminal, so our cancel CAS
  // no-ops (`cancelled: false`). The winner owns the run: no cascade, no reclaim.
  test('neither cascades nor reclaims when the cancel loses the race', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({
        status: 'paused',
        metadata: { isolation: 'container', isolation_env_id: 'env-9' },
      })
    );
    mockFindChildRuns.mockImplementation(async parentId =>
      parentId === 'run-1' ? [makePausedRun({ id: 'child', status: 'running' })] : []
    );
    mockCancelWorkflowRun.mockImplementationOnce(() => Promise.resolve({ cancelled: false }));
    await expect(abandonWorkflow('run-1', operator)).rejects.toThrow('changed before abandonment');
    expect(mockCancelWorkflowRun).toHaveBeenCalledTimes(1);
    expect(mockReclaimContainerEnv).not.toHaveBeenCalled();
  });

  // --- live owner (#2325) ---
  // The stop path itself (lease, commit, process-tree termination) is proven against
  // real processes in run-owner-stop.test.ts and the CLI integration specs. Here the
  // operation's own decision is under test: which answers stop, fall through, or refuse.

  test('preserves owner warnings alongside reclamation warnings and in the cancellation reason', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({
        status: 'running',
        metadata: { isolation: 'container', isolation_env_id: 'env-9' },
      })
    );
    mockRequestDetachedRunStop.mockResolvedValueOnce({
      pid: 42,
      stop: async () => ({ warnings: ['Owner cleanup warning'] }),
      release: () => undefined,
    });
    mockReclaimContainerEnv.mockRejectedValueOnce(new Error('fixture reclamation failure'));
    const result = await abandonWorkflow('run-1', operator);
    expect(result.cleanupWarnings).toHaveLength(2);
    // The run is held for what the stop left, and the hold's reason carries the evidence.
    expect(result.cleanupWarnings?.[0]).toContain('Owner cleanup warning');
    expect(result.cleanupWarnings?.[0]).toContain('archon hold withdraw --run run-1');
    expect(result.cleanupWarnings?.[1]).toContain('env-9');
    expect(result.owner).toMatchObject({
      kind: 'stopped',
      unconfirmed: ['Owner cleanup warning'],
    });
    expect(mockCancelWorkflowRun).toHaveBeenCalledWith(
      'run-1',
      {
        cancel_reason: 'operator',
        reason: 'Owner cleanup warning',
        warnings: ['Owner cleanup warning'],
      },
      readSpend
    );
  });

  test('stops a live owner before recording cancelled', async () => {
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

    const { cancelled, owner } = await abandonWorkflow('run-1', operator);

    expect(order).toEqual(['stop', 'cancel']);
    expect(cancelled).toBe(true);
    expect(owner).toEqual({ kind: 'stopped', pid: 42, unconfirmed: [] });
  });

  test('records cancelled with the recorded owner facts when no owner answers', async () => {
    const lastActivity = new Date('2026-09-20T10:00:00.000Z');
    mockGetWorkflowRun.mockResolvedValueOnce(
      makePausedRun({
        status: 'running',
        last_activity_at: lastActivity,
        metadata: { execution_owner: { host: hostname(), pid: 4242, uid: 501 } },
      })
    );

    const { cancelled, owner } = await abandonWorkflow('run-1', operator);

    expect(cancelled).toBe(true);
    expect(owner).toEqual({
      kind: 'no_owner_answered',
      detail: 'ENOENT',
      recordedOwner: { host: hostname(), pid: 4242, uid: 501 },
      lastActivityAt: lastActivity,
      thisHost: hostname(),
      thisUid: process.getuid?.(),
    });
  });

  // Only an owner process on this host that is gone, or this process once it no longer
  // executes the run, proves nothing of the run can still write its scratch.
  test.each([
    ['this process, not executing it', hostname(), process.pid, false],
    ['a live process', hostname(), process.ppid, true],
    ['a process on another host', 'other-host', process.pid, true],
  ] as const)('a silent owner that is %s keeps its scratch: %p', async (_case, host, pid, kept) => {
    const { run, checkout } = makeRunWithScratch(scratchRoot(), {
      status: 'running',
      metadata: { execution_owner: { host, pid, uid: process.getuid?.() } },
    });
    mockGetWorkflowRun.mockImplementation(async id => (id === run.id ? run : null));

    if (!kept)
      mockReleaseRunResources.mockRejectedValueOnce(new Error('root image removal denied'));
    const result = await abandonWorkflow(run.id, operator);
    if (!kept) expect(result.cleanupWarnings?.join(' ')).toContain('root image removal denied');

    expect(existsSync(checkout)).toBe(kept);
  });

  // A cascaded descendant executes in the stopped root's process, unless an output
  // holder the stop left running can still write.
  test.each([
    [[], false],
    [['An output holder is still running.'], true],
  ] as const)(
    'a stop with warnings %p keeps a cancelled child’s scratch: %p',
    async (warnings, kept) => {
      const root = makePausedRun({ status: 'running' });
      const { run: child, checkout } = makeRunWithScratch(scratchRoot(), {
        id: `child-${randomUUID()}`,
        parent_run_id: root.id,
      });
      mockGetWorkflowRun.mockImplementation(
        async id => [root, child].find(run => run.id === id) ?? null
      );
      mockFindChildRuns.mockImplementation(async parentId => (parentId === root.id ? [child] : []));
      mockGetRunAncestry.mockResolvedValueOnce([root]);
      mockRequestDetachedRunStop.mockImplementationOnce(() =>
        Promise.resolve({
          pid: 42,
          stop: async () => ({ warnings: [...warnings] }),
          release: () => undefined,
        })
      );

      mockReleaseRunResources.mockClear();
      if (!kept)
        mockReleaseRunResources.mockRejectedValueOnce(new Error('child image removal denied'));
      const result = await abandonWorkflow(root.id, operator);
      if (!kept) expect(result.cleanupWarnings?.join(' ')).toContain('child image removal denied');

      expect(existsSync(checkout)).toBe(kept);
    }
  );

  test('an owner endpoint that answered (not_detached) leaves the run unchanged', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'running' }));
    mockRequestDetachedRunStop.mockImplementationOnce(() =>
      Promise.reject(new DetachedRunOwnerUnavailableError('run-1', 'detail', 'not_detached'))
    );

    const error = await abandonWorkflow('run-1', operator).then(
      () => undefined,
      (rejection: unknown) => rejection
    );

    expect(error).toBeInstanceOf(AbandonRefusedError);
    expect((error as InstanceType<typeof AbandonRefusedError>).reason).toBe('not_stopped');
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
  });

  test('an owner that answers but cannot be stopped fails with the reason', async () => {
    mockGetWorkflowRun.mockResolvedValueOnce(makePausedRun({ status: 'running' }));
    mockRequestDetachedRunStop.mockImplementationOnce(() =>
      Promise.resolve({
        pid: 42,
        stop: () =>
          Promise.reject(new Error('Detached workflow process group 42 is still running')),
        release: () => undefined,
      })
    );

    await expect(abandonWorkflow('run-1', operator)).rejects.toThrow('is still running');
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

    const { cancelled, owner } = await abandonWorkflow('run-1', operator);

    expect(cancelled).toBe(true);
    expect(owner.kind).toBe('no_owner_answered');
    expect(mockCancelWorkflowRun).toHaveBeenCalledWith(
      'run-1',
      { cancel_reason: 'operator' },
      readSpend
    );
  });
});

describe('abandonResumableRunsForConversation', () => {
  beforeEach(() => {
    mockSetRunHold.mockClear();
    mockCancelResumableRunsForConversation.mockClear();
    mockCancelResumableRunsForConversation.mockImplementation(() => Promise.resolve([]));
    mockGetWorkflowRun.mockClear();
    mockGetWorkflowRun.mockImplementation(() => Promise.resolve(makePausedRun()));
    mockFindChildRuns.mockClear();
    mockFindChildRuns.mockImplementation(() => Promise.resolve([]));
    mockReclaimContainerEnv.mockClear();
    mockReclaimContainerEnv.mockImplementation(() => Promise.resolve());
  });

  test('authorizes only the runs it would abandon, so an unidentified reset of no runs proceeds', async () => {
    const resetLocked = (locked: WorkflowRun[]) => {
      mockCancelResumableRunsForConversation.mockImplementationOnce(async (_id, authorize) => {
        authorize?.(locked);
        return locked;
      });
      return abandonResumableRunsForConversation('conv-1', { kind: 'unidentified' });
    };

    expect((await resetLocked([])).abandoned).toBe(0);
    await expect(resetLocked([makePausedRun({ user_id: 'starter' })])).rejects.toBeInstanceOf(
      RunActionForbiddenError
    );
  });

  test('counts the rows cancelled by the conversation-scoped mutation', async () => {
    mockCancelResumableRunsForConversation.mockResolvedValueOnce([
      makePausedRun({ id: 'run-a' }),
      makePausedRun({ id: 'run-b' }),
    ]);

    const result = await abandonResumableRunsForConversation('conv-1', operator);

    expect(result).toEqual({
      abandoned: 2,
      blockedParentRunId: null,
    });
    expect(mockFindChildRuns).not.toHaveBeenCalled();
  });

  // A paused run may still be executing a gate's sibling nodes; its executor removes its
  // scratch when it exits.
  test.each([
    ['this process, not executing it', process.pid, false],
    ['a live process', process.ppid, true],
  ] as const)('a reset run whose owner is %s keeps its scratch: %p', async (_case, pid, kept) => {
    const { run, checkout } = makeRunWithScratch(scratchRoot(), {
      id: `reset-${randomUUID()}`,
      metadata: { execution_owner: { host: hostname(), pid, uid: process.getuid?.() } },
    });
    mockCancelResumableRunsForConversation.mockResolvedValueOnce([run]);
    mockGetWorkflowRun.mockImplementation(async id => (id === run.id ? run : null));

    mockReleaseRunResources.mockClear();
    mockReleaseRunResources.mockRejectedValueOnce(new Error('reset image removal denied'));
    const result = await abandonResumableRunsForConversation('conv-1', operator);
    expect(result.cleanupWarnings?.join(' ')).toContain('reset image removal denied');

    // The host effect independently checks the fresh owner before touching Docker.
    expect(mockReleaseRunResources).toHaveBeenCalledWith(run.id);
    expect(existsSync(checkout)).toBe(kept);
  });

  test('reset uses its supplied isolation store and reports each failed reclaim while continuing', async () => {
    const sentinel: IIsolationStore = { ...isolationStore };
    const reclaim = mock<WorkflowOperationsDeps['reclaimContainerEnv']>(async () => {});
    reclaim.mockRejectedValueOnce(new Error('docker down'));
    const operations = createWorkflowOperations({
      getUserRole: async () => undefined,
      store,
      hostStore: { isolation: sentinel },
      requestDetachedRunStop: mockRequestDetachedRunStop,
      isRunOwnedByThisProcess,
      probeRunOwner,
      reclaimRunWorktree: async () => ({ warnings: [] }),
      reclaimContainerEnv: reclaim,
    });
    mockCancelResumableRunsForConversation.mockResolvedValueOnce([
      makePausedRun({
        id: 'container-a',
        metadata: { isolation: 'container', isolation_env_id: 'env-a' },
      }),
      makePausedRun({
        id: 'container-b',
        metadata: { isolation: 'container', isolation_env_id: 'env-b' },
      }),
    ]);
    const result = await operations.abandonResumableRunsForConversation('conv-1', operator);
    expect(reclaim).toHaveBeenNthCalledWith(1, 'env-a', sentinel);
    expect(reclaim).toHaveBeenNthCalledWith(2, 'env-b', sentinel);
    expect(result.abandoned).toBe(2);
    expect(result.cleanupWarnings).toHaveLength(1);
    expect(result.cleanupWarnings?.[0]).toContain('env-a');
  });

  // Cancelling a paused run would leave its live sub-run running under a cancelled parent.
  describe('a run reset would cancel has a live sub-run', () => {
    beforeEach(() => {
      mockListResumableRunsForConversation.mockReset();
      mockListResumableRunsForConversation.mockResolvedValue([]);
      mockRequestDetachedRunStop.mockReset();
      mockRequestDetachedRunStop.mockImplementation(noOwnerAnswers);
    });
    const refused = async () => {
      const error = await abandonResumableRunsForConversation('conv-1', operator).then(
        () => {
          throw new Error('expected reset to be refused');
        },
        (rejection: unknown) => rejection
      );
      expect(error).toBeInstanceOf(AbandonRefusedError);
      expect(mockCancelResumableRunsForConversation).not.toHaveBeenCalled();
      const refusal = error as InstanceType<typeof AbandonRefusedError>;
      expect(refusal.reason).toBe('not_stopped');
      expect(refusal.message).toStartWith('Reset refused; no run was changed');
      return refusal.message;
    };

    test.each(['running', 'pending'] as const)(
      'refuses, naming the %s sub-run and its paused ancestor, and changes nothing',
      async status => {
        // #2731 R4's tree: run-c is paused under run-b, which runs under paused run-a.
        mockListResumableRunsForConversation.mockResolvedValue([
          makePausedRun({ id: 'run-a' }),
          makePausedRun({ id: 'run-c', parent_run_id: 'run-b' }),
        ]);
        const live = makePausedRun({ id: 'run-b', parent_run_id: 'run-a', status });
        mockFindChildRuns.mockImplementation(async id =>
          id === 'run-a' ? [live] : id === 'run-b' ? [makePausedRun({ id: 'run-c' })] : []
        );

        const message = await refused();

        expect(message).toContain(`Run run-a (paused) has sub-run run-b still ${status}`);
        expect(message).toContain('archon workflow abandon --run run-a');
      }
    );

    test.each(['server', 'detached'] as const)(
      'names what works for a running sub-run on a %s process, stopping nothing',
      async host => {
        const parent = makePausedRun({ id: 'run-a' });
        const live = makePausedRun({ id: 'run-b', parent_run_id: 'run-a', status: 'running' });
        mockListResumableRunsForConversation.mockResolvedValue([parent]);
        mockGetWorkflowRun.mockImplementation(async id => (id === 'run-a' ? parent : live));
        mockFindChildRuns.mockImplementation(async id => (id === 'run-a' ? [live] : []));
        const stop = mock(async () => ({ warnings: [] }));
        const release = mock(() => undefined);
        mockRequestDetachedRunStop.mockImplementation(async id => {
          if (id !== live.id) return noOwnerAnswers();
          if (host === 'server')
            throw new DetachedRunOwnerUnavailableError(id, 'a server', 'not_detached');
          return { pid: 5151, stop, release };
        });

        const message = await refused();

        const commands = ['cancel --run run-b', 'abandon --run run-a'];
        const [works, refusedNow] = host === 'server' ? commands : commands.reverse();
        expect(message).toContain(works);
        expect(message).not.toContain(refusedNow);
        expect(release).toHaveBeenCalledTimes(host === 'server' ? 0 : 1);
        expect(stop).not.toHaveBeenCalled();
      }
    );

    test('refuses when the sub-runs cannot be read', async () => {
      mockListResumableRunsForConversation.mockResolvedValue([makePausedRun({ id: 'run-a' })]);
      mockFindChildRuns.mockRejectedValue(new Error('db down'));

      const message = await refused();
      expect(message).toContain('the sub-runs of run run-a could not be read (db down)');
      expect(message).not.toContain('bandon');
    });

    test('a running run outside every reset tree neither blocks nor is touched', async () => {
      const parent = makePausedRun({ id: 'run-a' });
      mockListResumableRunsForConversation.mockResolvedValue([parent]);
      mockFindChildRuns.mockImplementation(async id =>
        id === 'run-a'
          ? [makePausedRun({ id: 'done', parent_run_id: 'run-a', status: 'completed' })]
          : []
      );
      // The store cancels only the probed resumable rows; the conversation's CLI run is not one.
      mockCancelResumableRunsForConversation.mockImplementationOnce(async (_id, authorize) => {
        authorize?.([parent]);
        return [parent];
      });

      const result = await abandonResumableRunsForConversation('conv-1', operator);

      expect(result.abandoned).toBe(1);
      expect(mockFindChildRuns).toHaveBeenCalledWith('done');
    });
  });

  test('surfaces a blocked parent outside the selected run tree', async () => {
    mockCancelResumableRunsForConversation.mockResolvedValueOnce([
      makePausedRun({ id: 'child', parent_run_id: 'parent-paused' }),
    ]);
    mockGetWorkflowRun.mockImplementation((id: unknown) => {
      if (id === 'parent-paused') {
        // The parent is paused blocked on the child: a children wait naming it.
        // isRunBlockedOnChild is the shared predicate findParentBlockedOn uses.
        return Promise.resolve(
          makePausedRun({
            id: 'parent-paused',
            metadata: {
              wait: {
                owner: 'node',
                nodeId: 'workflow',
                kind: 'children',
                pauseId: 'pause-workflow',
                waitingSince: '2026-01-01T00:00:00.000Z',
                childRunIds: ['child'],
              },
            },
          })
        );
      }
      return Promise.resolve(null);
    });

    const result = await abandonResumableRunsForConversation('conv-1', operator);

    expect(result.abandoned).toBe(1);
    expect(result.blockedParentRunId).toBe('parent-paused');
  });

  test('propagates an atomic cancellation failure rather than reporting a false all-clear', async () => {
    mockCancelResumableRunsForConversation.mockRejectedValueOnce(new Error('Connection refused'));

    await expect(abandonResumableRunsForConversation('conv-1', operator)).rejects.toThrow(
      'Connection refused'
    );
  });
});

describe('abandon owned worktrees', () => {
  const reclaim = mock<WorkflowOperationsDeps['reclaimRunWorktree']>(async () => ({
    warnings: [],
  }));
  const operations = createWorkflowOperations({
    getUserRole: async () => undefined,
    store,
    hostStore: { isolation: isolationStore },
    requestDetachedRunStop: mockRequestDetachedRunStop,
    isRunOwnedByThisProcess,
    probeRunOwner,
    reclaimContainerEnv: mockReclaimContainerEnv,
    reclaimRunWorktree: reclaim,
  });
  const owned = (id = 'run-1', overrides: Partial<WorkflowRun> = {}): WorkflowRun =>
    makePausedRun({
      id,
      metadata: {
        owned_worktree: { envId: `env-${id}`, creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8' },
        execution_owner: { host: hostname(), pid: 4242, uid: process.getuid?.() },
      },
      ...overrides,
    });
  beforeEach(() => {
    mockSetRunHold.mockClear();
    reclaim.mockReset();
    reclaim.mockResolvedValue({ warnings: [] });
    mockGetWorkflowRun.mockReset();
    mockGetWorkflowRun.mockResolvedValue(owned());
    mockFindChildRuns.mockReset();
    mockFindChildRuns.mockResolvedValue([]);
    mockCancelWorkflowRun.mockReset();
    mockCancelWorkflowRun.mockResolvedValue({ cancelled: true });
    mockRequestDetachedRunStop.mockReset();
    mockRequestDetachedRunStop.mockRejectedValue(
      new DetachedRunOwnerUnavailableError('run-1', 'ENOENT', 'unreachable')
    );
  });

  // A process started on a sub-run publishes its endpoint for that sub-run alone, and once the
  // sub-run finishes it goes on to continue the parent (`runExecutor`). Abandoning that parent
  // must find the process through the finished sub-run's endpoint and refuse: the run is not dead.
  describe('a parent its finished sub-run continued', () => {
    function parentAndChild(status: WorkflowRun['status']): {
      parent: WorkflowRun;
      child: WorkflowRun;
    } {
      const parent = owned(`abandon-parent-${randomUUID()}`, { status });
      const child = owned(`abandon-child-${randomUUID()}`, {
        parent_run_id: parent.id,
        status: 'completed',
      });
      mockGetWorkflowRun.mockResolvedValue(parent);
      mockFindChildRuns.mockImplementation(async id => (id === parent.id ? [child] : []));
      mockRequestDetachedRunStop.mockImplementation(noOwnerAnswers);
      return { parent, child };
    }
    const refusal = (abandon: Promise<unknown>) =>
      abandon.then(
        () => {
          throw new Error('expected abandon to be refused');
        },
        (rejection: unknown) => {
          expect(rejection).toBeInstanceOf(AbandonRefusedError);
          return rejection as InstanceType<typeof AbandonRefusedError>;
        }
      );

    test.each(['running', 'paused'] as const)(
      'refuses a %s parent while that process answers, naming it and the cancel that ends it',
      async status => {
        const { parent, child } = parentAndChild(status);
        const live = await startRunLiveOwner(child.id);
        try {
          const error = await refusal(operations.abandonWorkflow(parent.id, operator));

          expect(error.reason).toBe('not_stopped');
          expect(error.message).toContain(child.id);
          expect(error.message).toContain('pid 4242');
          expect(error.message).toContain(`archon workflow cancel --run ${parent.id}`);
          expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
          expect(reclaim).not.toHaveBeenCalled();
          expect(mockRequestDetachedRunStop.mock.calls).toEqual([[parent.id]]);
        } finally {
          await live.close();
        }
      }
    );

    // A finished sub-run executes nothing, but its parent's process may still continue from
    // its outcome (a `join: all_done` fan-out reads a failed child), so it is not dead either.
    test("refuses a failed sub-run while its parent's process answers, saying why", async () => {
      const parent = owned(`abandon-parent-${randomUUID()}`, { status: 'running' });
      const child = owned(`abandon-child-${randomUUID()}`, {
        parent_run_id: parent.id,
        status: 'failed',
      });
      mockGetWorkflowRun.mockImplementation(async id => (id === parent.id ? parent : child));
      mockRequestDetachedRunStop.mockImplementation(noOwnerAnswers);
      const live = await startRunLiveOwner(parent.id);
      try {
        const error = await refusal(operations.abandonWorkflow(child.id, operator));

        expect(error.reason).toBe('not_stopped');
        expect(error.message).toContain(
          `may still continue its parent run ${parent.id} from this sub-run's outcome`
        );
        expect(error.message).toContain(
          `Abandon it once that process no longer executes run ${parent.id} and no longer answers at run ${parent.id}`
        );
        expect(error.message).not.toContain('has exited');
        expect(error.message).not.toContain('still executed');
        expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
        expect(reclaim).not.toHaveBeenCalled();
      } finally {
        await live.close();
      }
    });

    test('refuses a failed run without a parent while its own process answers', async () => {
      const run = owned(`abandon-root-${randomUUID()}`, { status: 'failed' });
      mockGetWorkflowRun.mockResolvedValue(run);
      mockRequestDetachedRunStop.mockImplementation(noOwnerAnswers);
      const live = await startRunLiveOwner(run.id);
      try {
        const error = await refusal(operations.abandonWorkflow(run.id, operator));

        expect(error.reason).toBe('not_stopped');
        expect(error.message).toContain(
          `Abandon it once that process no longer answers at run ${run.id}`
        );
        expect(error.message).not.toContain('exited');
        expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
      } finally {
        await live.close();
      }
    });

    test('abandons it and releases its checkout once that process has gone', async () => {
      const { parent, child } = parentAndChild('running');
      const live = await startRunLiveOwner(child.id);
      await live.close();

      const result = await operations.abandonWorkflow(parent.id, operator);

      expect(result.owner.kind).toBe('no_owner_answered');
      expect(result.cancelled).toBe(true);
      expect(mockCancelWorkflowRun).toHaveBeenCalledWith(
        parent.id,
        { cancel_reason: 'operator' },
        readSpend
      );
      expect(reclaim.mock.calls.map(([run]) => run.id)).toEqual([parent.id]);
    });

    // A socket this user may not open is a live listener that cannot be asked: it does not
    // prove the process gone. Root bypasses the permission check.
    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'refuses it, naming the sub-run, when that process cannot be asked',
      async () => {
        const { parent, child } = parentAndChild('running');
        const live = await startRunLiveOwner(child.id);
        chmodSync(runLiveOwnerPath(child.id), 0o000);
        try {
          // Not this process's own endpoint, as the operator's command sees it.
          const error = await refusal(
            createWorkflowOperations({
              getUserRole: async () => undefined,
              store,
              hostStore: { isolation: isolationStore },
              requestDetachedRunStop: mockRequestDetachedRunStop,
              isRunOwnedByThisProcess,
              probeRunOwner: probeRunOwnerEndpoint,
              reclaimContainerEnv: mockReclaimContainerEnv,
              reclaimRunWorktree: reclaim,
            }).abandonWorkflow(parent.id, operator)
          );

          expect(error.reason).toBe('not_stopped');
          expect(error.message).toContain(child.id);
          expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
          expect(reclaim).not.toHaveBeenCalled();
        } finally {
          await live.close();
        }
      }
    );
  });

  // `/reset` judges each run's executor the way single abandon does, and refuses the whole
  // reset while one answers or cannot be asked: nothing is cancelled or released.
  describe('/reset of a paused parent its finished sub-run may continue', () => {
    const resetOperations = (probe: WorkflowOperationsDeps['probeRunOwner']) =>
      createWorkflowOperations({
        getUserRole: async () => undefined,
        store,
        hostStore: { isolation: isolationStore },
        requestDetachedRunStop: mockRequestDetachedRunStop,
        isRunOwnedByThisProcess,
        probeRunOwner: probe,
        reclaimContainerEnv: mockReclaimContainerEnv,
        reclaimRunWorktree: reclaim,
        releaseRunResources: mockReleaseRunResources,
      });
    function pausedParentAndChild(): { parent: WorkflowRun; child: WorkflowRun } {
      const parent = owned(`reset-parent-${randomUUID()}`, { status: 'paused' });
      const child = owned(`reset-child-${randomUUID()}`, {
        parent_run_id: parent.id,
        status: 'completed',
      });
      mockFindChildRuns.mockImplementation(async id => (id === parent.id ? [child] : []));
      mockListResumableRunsForConversation.mockResolvedValue([parent]);
      return { parent, child };
    }
    const refusedReset = async (reset: Promise<unknown>) => {
      const error = await reset.then(
        () => {
          throw new Error('expected reset to be refused');
        },
        (rejection: unknown) => rejection
      );
      expect(error).toBeInstanceOf(AbandonRefusedError);
      expect(mockCancelResumableRunsForConversation).not.toHaveBeenCalled();
      expect(reclaim).not.toHaveBeenCalled();
      expect(mockReleaseRunResources).not.toHaveBeenCalled();
      return error as InstanceType<typeof AbandonRefusedError>;
    };
    beforeEach(() => {
      mockCancelResumableRunsForConversation.mockReset();
      mockCancelResumableRunsForConversation.mockResolvedValue([]);
      mockListResumableRunsForConversation.mockReset();
      mockListResumableRunsForConversation.mockResolvedValue([]);
      mockReleaseRunResources.mockClear();
    });

    test('refuses while that process answers, naming the parent and the endpoint', async () => {
      const { parent, child } = pausedParentAndChild();
      const live = await startRunLiveOwner(child.id);
      try {
        const error = await refusedReset(
          resetOperations(probeRunOwner).abandonResumableRunsForConversation('conv-1', operator)
        );

        expect(error.reason).toBe('not_stopped');
        expect(error.message).toStartWith('Reset refused; no run was changed');
        expect(error.message).toContain(`Run ${parent.id} is still executed`);
        expect(error.message).toContain(`at run ${child.id}`);
      } finally {
        await live.close();
      }
    });

    // Root bypasses the socket permission check.
    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'refuses when that process cannot be asked',
      async () => {
        const { parent, child } = pausedParentAndChild();
        const live = await startRunLiveOwner(child.id);
        chmodSync(runLiveOwnerPath(child.id), 0o000);
        try {
          const error = await refusedReset(
            resetOperations(probeRunOwnerEndpoint).abandonResumableRunsForConversation(
              'conv-1',
              operator
            )
          );

          expect(error.reason).toBe('not_stopped');
          expect(error.message).toContain(
            `Run ${parent.id} is executed by the process listening at run ${child.id}, which could not be asked`
          );
        } finally {
          await live.close();
        }
      }
    );

    // The probe runs outside the store's lock: a snapshot that is not the probed set refuses.
    test.each([
      ['a run joined', (run: WorkflowRun) => [run, owned('joined', { status: 'failed' })]],
      ['a run changed status', (run: WorkflowRun) => [{ ...run, status: 'failed' as const }]],
    ])('refuses when %s between the probe and the lock', async (_case, lockedFrom) => {
      const run = owned(`reset-${randomUUID()}`);
      mockListResumableRunsForConversation.mockResolvedValue([run]);
      mockCancelResumableRunsForConversation.mockImplementationOnce(
        async (_id, assertMayCancel) => {
          assertMayCancel?.(lockedFrom(run));
          return lockedFrom(run);
        }
      );

      const error = await resetOperations(probeRunOwner)
        .abandonResumableRunsForConversation('conv-1', operator)
        .catch((rejection: unknown) => rejection);

      expect(error).toBeInstanceOf(AbandonRefusedError);
      expect((error as InstanceType<typeof AbandonRefusedError>).reason).toBe('not_running');
      expect(reclaim).not.toHaveBeenCalled();
      expect(mockReleaseRunResources).not.toHaveBeenCalled();
    });

    test('a file-store parent stays paused with its checkout while that process answers', async () => {
      const root = scratchRoot();
      const fileStore = await createFileWorkflowStore({ root });
      const parent = await fileStore.createWorkflowRun({
        workflow_name: 'parent',
        user_message: '',
        origin: { conversationId: 'conv-1' },
        metadata: owned().metadata,
      });
      const child = await fileStore.createWorkflowRun({
        workflow_name: 'child',
        user_message: '',
        parent_run_id: parent.id,
        metadata: owned().metadata,
      });
      await commit(root, [parent.id, child.id], async runs => {
        const paused = runs.get(parent.id);
        const completed = runs.get(child.id);
        if (!paused || !completed) throw new Error('Missing run');
        paused.status = 'paused';
        completed.status = 'completed';
        return { result: undefined, changes: { runs: [{ run: paused }, { run: completed }] } };
      });
      const live = await startRunLiveOwner(child.id);
      try {
        const error = await createWorkflowOperations({
          getUserRole: async () => undefined,
          store: fileStore,
          hostStore: { isolation: isolationStore },
          requestDetachedRunStop: mockRequestDetachedRunStop,
          isRunOwnedByThisProcess,
          probeRunOwner,
          reclaimContainerEnv: mockReclaimContainerEnv,
          reclaimRunWorktree: reclaim,
          releaseRunResources: mockReleaseRunResources,
        })
          .abandonResumableRunsForConversation('conv-1', operator)
          .catch((rejection: unknown) => rejection);

        expect(error).toBeInstanceOf(AbandonRefusedError);
        expect((await fileStore.getWorkflowRun(parent.id))?.status).toBe('paused');
        expect(reclaim).not.toHaveBeenCalled();
        expect(mockReleaseRunResources).not.toHaveBeenCalled();
      } finally {
        await live.close();
      }
    });
  });

  test('cancels before release, releases children before root, and reports each removal', async () => {
    const child = owned('child', { parent_run_id: 'run-1' });
    mockFindChildRuns.mockImplementation(async id => (id === 'run-1' ? [child] : []));
    mockRequestDetachedRunStop.mockResolvedValue({
      pid: 4242,
      stop: async () => ({ warnings: [] }),
      release: () => undefined,
    });
    const order: string[] = [];
    mockCancelWorkflowRun.mockImplementation(async id => {
      order.push(`cancel ${id}`);
      return { cancelled: true };
    });
    reclaim.mockImplementation(async (run, store) => {
      expect(store).toBe(isolationStore);
      order.push(`release ${run.id}`);
      return {
        released: { path: `/wt/${run.id}`, branch: `b-${run.id}`, branchDeleted: false },
        warnings: [],
      };
    });
    const result = await operations.abandonWorkflow('run-1', operator);
    expect(order).toEqual(['cancel run-1', 'cancel child', 'release child', 'release run-1']);
    expect(result.releasedWorktrees).toEqual([
      { path: '/wt/child', branch: 'b-child', branchDeleted: false },
      { path: '/wt/run-1', branch: 'b-run-1', branchDeleted: false },
    ]);
  });

  test.each(
    (['silent sibling', 'cancellation failure', 'silent retry'] as const).flatMap(mode =>
      [false, true].map(reversed => [mode, reversed] as const)
    )
  )(
    'protects the root checkout through shared descendants with %s: reversed=%s',
    async (mode, reversed) => {
      const retry = mode.endsWith('retry');
      const root = owned('run-1', { status: retry ? 'cancelled' : 'running' });
      const shared = owned('shared', {
        parent_run_id: root.id,
        status: retry ? 'cancelled' : 'running',
      });
      shared.metadata.owned_worktree = root.metadata.owned_worktree;
      const unresolved = owned('unresolved', {
        parent_run_id: root.id,
        status: retry ? 'cancelled' : 'running',
      });
      const independent = owned('independent', {
        parent_run_id: root.id,
        status: retry ? 'cancelled' : 'running',
      });
      independent.metadata.owned_worktree = {
        envId: 'env-run-1',
        creationId: '63124212-4e48-4a1f-965c-82a7bc8fd345',
      };
      const children = [shared, unresolved, independent];
      mockGetWorkflowRun.mockResolvedValue(root);
      mockFindChildRuns.mockImplementation(async id => {
        if (id === root.id) return reversed ? [...children].reverse() : children;
        return [];
      });
      mockCancelWorkflowRun.mockImplementation(async id => {
        if (id === unresolved.id && mode === 'cancellation failure')
          throw new Error('descendant cancellation failed');
        return { cancelled: true };
      });
      mockRequestDetachedRunStop.mockImplementation(async id => {
        if (id === unresolved.id && mode.startsWith('silent'))
          throw new DetachedRunOwnerUnavailableError(id, 'ENOENT', 'unreachable');
        return { pid: 4242, stop: async () => ({ warnings: [] }), release: () => undefined };
      });
      reclaim.mockImplementation(async row => ({
        released: { path: `/wt/${row.id}`, branch: `b-${row.id}`, branchDeleted: false },
        warnings: [],
      }));

      const result = await operations.abandonWorkflow(root.id, operator);

      expect(result.cancelled).toBe(!retry);
      expect(result.cascadeFailures).toBe(mode.startsWith('silent') ? 0 : 1);
      expect(reclaim.mock.calls.map(call => call[0].id)).toEqual([independent.id]);
      expect(result.releasedWorktrees).toHaveLength(1);
      expect(mockCancelWorkflowRun.mock.calls.map(call => call[0])).toEqual(
        retry ? [] : [root, ...(reversed ? [...children].reverse() : children)].map(row => row.id)
      );
      const rootWarning = result.cleanupWarnings?.at(-1);
      expect(rootWarning).toStartWith(`Retained checkout ${root.working_path} of run ${root.id}:`);
      expect(rootWarning).toContain(
        mode.startsWith('silent')
          ? 'No owner answered for sub-run unresolved'
          : '1 sub-run(s) of run run-1 could not be recorded cancelled. Abandon run run-1 again'
      );
      if (mode.startsWith('silent')) {
        expect(result.cleanupWarnings?.join(' ')).toContain('owning execution');
        expect(mockPersistWorkflowEvent).toHaveBeenCalledWith({
          workflow_run_id: unresolved.id,
          event_type: 'workflow_cleanup_warning',
          data: { warnings: expect.arrayContaining([expect.stringContaining('owning execution')]) },
        });
      }
    }
  );

  test.each([
    'different proof',
    'same proof',
    'successful shared release',
    'successful distinct release',
  ] as const)(
    'tree release deduplicates only a successfully released creation proof: %s',
    async mode => {
      const root = owned('run-1');
      const child = owned('child', { parent_run_id: root.id });
      child.metadata.owned_worktree = {
        envId: 'env-run-1',
        creationId:
          mode === 'different proof' || mode === 'successful distinct release'
            ? '63124212-4e48-4a1f-965c-82a7bc8fd345'
            : '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
      };
      mockFindChildRuns.mockImplementation(async id => (id === root.id ? [child] : []));
      mockRequestDetachedRunStop.mockResolvedValue({
        pid: 4242,
        stop: async () => ({ warnings: [] }),
        release: () => undefined,
      });
      reclaim.mockImplementation(async row => {
        if (row.id === child.id) {
          if (mode === 'different proof')
            throw new Error('creation proof does not match its isolation record');
          if (mode === 'same proof') return { warnings: ['worktree removal refused'] };
        }
        return {
          released: { path: '/wt/shared', branch: 'kept', branchDeleted: false },
          warnings: [],
        };
      });

      const result = await operations.abandonWorkflow(root.id, operator);

      expect(result.cancelled).toBe(true);
      expect(mockCancelWorkflowRun.mock.calls.map(call => call[0])).toEqual([root.id, child.id]);
      expect(reclaim.mock.calls.map(call => call[0].id)).toEqual(
        mode === 'successful shared release' ? [child.id] : [child.id, root.id]
      );
      expect(result.releasedWorktrees).toEqual(
        Array.from({ length: mode === 'successful distinct release' ? 2 : 1 }, () => ({
          path: '/wt/shared',
          branch: 'kept',
          branchDeleted: false,
        }))
      );
      if (mode.startsWith('successful')) expect(result.cleanupWarnings).toBeUndefined();
      else
        expect(result.cleanupWarnings?.join(' ')).toContain(
          mode === 'different proof'
            ? 'creation proof does not match its isolation record'
            : 'worktree removal refused'
        );
    }
  );

  test.each(['abandon', 'reset'] as const)(
    '%s releases a silent file-store top-level checkout with caller-supplied child metadata',
    async operation => {
      const fileStore = await createFileWorkflowStore({ root: scratchRoot() });
      const root = await fileStore.createWorkflowRun({
        workflow_name: 'root',
        user_message: '',
        origin: { conversationId: 'conv-1' },
        metadata: { ...owned().metadata, parent_node_id: 'caller-value' },
      });
      const fileOperations = createWorkflowOperations({
        getUserRole: async () => undefined,
        store: fileStore,
        hostStore: { isolation: isolationStore },
        requestDetachedRunStop: mockRequestDetachedRunStop,
        isRunOwnedByThisProcess,
        probeRunOwner,
        reclaimContainerEnv: mockReclaimContainerEnv,
        reclaimRunWorktree: reclaim,
      });
      reclaim.mockResolvedValue({
        released: { path: '/wt/root', branch: 'kept', branchDeleted: false },
        warnings: [],
      });
      if (operation === 'reset') await fileStore.failWorkflowRun(root.id, 'interrupted');

      const result =
        operation === 'abandon'
          ? await fileOperations.abandonWorkflow(root.id, operator)
          : await fileOperations.abandonResumableRunsForConversation('conv-1', operator);

      expect((await fileStore.getWorkflowRun(root.id))?.status).toBe('cancelled');
      expect(reclaim.mock.calls.map(call => call[0].id)).toEqual([root.id]);
      expect(result.cleanupWarnings).toBeUndefined();
      expect(result.releasedWorktrees).toEqual([
        { path: '/wt/root', branch: 'kept', branchDeleted: false },
      ]);
    }
  );

  test.each(
    (['root', 'child'] as const).flatMap(selected =>
      (['previously cancelled', 'cancelled concurrently'] as const).flatMap(state =>
        [1, 2].map(depth => [selected, state, depth] as const)
      )
    )
  )(
    'retains a %s checkout with a %s silent descendant at depth %s',
    async (selected, state, depth) => {
      const root = owned('selected', {
        status: 'running',
        parent_run_id: selected === 'child' ? 'ancestor' : null,
        working_path: '/wt/shared',
      });
      const intermediate = owned('intermediate', { parent_run_id: root.id, status: 'running' });
      const child = owned('silent', {
        parent_run_id: depth === 1 ? root.id : intermediate.id,
        status: state === 'previously cancelled' ? 'cancelled' : 'running',
        working_path: root.working_path,
      });
      delete child.metadata.owned_worktree;
      mockGetWorkflowRun.mockImplementation(async id =>
        id === child.id ? { ...child, status: 'cancelled' } : id === root.id ? root : null
      );
      mockFindChildRuns.mockImplementation(async id => {
        if (id === root.id) return depth === 1 ? [child] : [intermediate];
        return id === intermediate.id ? [child] : [];
      });
      mockCancelWorkflowRun.mockImplementation(async id => ({ cancelled: id !== child.id }));
      mockRequestDetachedRunStop.mockImplementation(async id => {
        if (id === child.id)
          throw new DetachedRunOwnerUnavailableError(id, 'ENOENT', 'unreachable');
        return { pid: 4242, stop: async () => ({ warnings: [] }), release: () => undefined };
      });

      const result = await operations.abandonWorkflow(root.id, operator);

      expect(result.cancelled).toBe(true);
      expect(result.cascadeFailures).toBe(0);
      expect(reclaim.mock.calls.some(call => call[0].id === root.id)).toBe(false);
      expect(mockRequestDetachedRunStop.mock.calls).toContainEqual([child.id]);
      expect(mockCancelWorkflowRun.mock.calls.map(call => call[0])).toEqual([
        root.id,
        ...(depth === 2 ? [intermediate.id] : []),
        ...(state === 'cancelled concurrently' ? [child.id] : []),
      ]);
      expect(result.cleanupWarnings).toEqual([expect.stringContaining('owning execution')]);
      expect(result.cleanupWarnings?.[0]).toContain('No owner answered for sub-run silent');
      expect(mockPersistWorkflowEvent).toHaveBeenCalledWith({
        workflow_run_id: child.id,
        event_type: 'workflow_cleanup_warning',
        data: { warnings: expect.arrayContaining([expect.stringContaining('owning execution')]) },
      });
    }
  );

  test.each(['previously cancelled', 'cancelled concurrently'] as const)(
    'releases a stopped descendant that was %s without repeating cancellation',
    async state => {
      const root = owned('run-1', { status: 'running' });
      const child = owned('child', {
        parent_run_id: root.id,
        status: state === 'previously cancelled' ? 'cancelled' : 'running',
      });
      mockGetWorkflowRun.mockImplementation(async id =>
        id === child.id ? { ...child, status: 'cancelled' } : id === root.id ? root : null
      );
      mockFindChildRuns.mockImplementation(async id => (id === root.id ? [child] : []));
      mockCancelWorkflowRun.mockImplementation(async id => ({ cancelled: id !== child.id }));
      mockRequestDetachedRunStop.mockResolvedValue({
        pid: 4242,
        stop: async () => ({ warnings: [] }),
        release: () => undefined,
      });

      const result = await operations.abandonWorkflow(root.id, operator);

      expect(result.cancelled).toBe(true);
      expect(result.cascadeFailures).toBe(0);
      expect(result.cleanupWarnings).toBeUndefined();
      expect(reclaim.mock.calls.map(call => call[0].id)).toEqual([child.id, root.id]);
      expect(mockCancelWorkflowRun.mock.calls.map(call => call[0])).toEqual(
        state === 'previously cancelled' ? [root.id] : [root.id, child.id]
      );
    }
  );

  test('a warned root retains a shared checkout even when its child stops cleanly', async () => {
    const root = owned('run-1', { status: 'running' });
    const child = owned('child', { parent_run_id: root.id, status: 'running' });
    child.metadata.owned_worktree = root.metadata.owned_worktree;
    child.metadata.execution_owner = { host: hostname(), pid: 8181, uid: process.getuid?.() };
    mockGetWorkflowRun.mockImplementation(async id => (id === root.id ? root : null));
    mockFindChildRuns.mockImplementation(async id => (id === root.id ? [child] : []));
    mockRequestDetachedRunStop.mockImplementation(async id => ({
      pid: id === root.id ? 4242 : 8181,
      stop: async () => ({ warnings: id === root.id ? ['Held root output'] : [] }),
      release: () => undefined,
    }));

    const result = await operations.abandonWorkflow(root.id, operator);

    expect(result.cancelled).toBe(true);
    expect(mockCancelWorkflowRun.mock.calls.map(call => call[0])).toEqual([root.id, child.id]);
    expect(mockRequestDetachedRunStop.mock.calls).toEqual([[root.id], [child.id]]);
    expect(reclaim).not.toHaveBeenCalled();
    expect(result.cleanupWarnings?.join('\n')).toContain('Held root output');
  });

  test.each([false, true])(
    'reset separates checkout incarnations with one environment ID: reversed=%s',
    async reversed => {
      const stale = owned('stale', { parent_run_id: 'old-root' });
      const current = owned('current');
      current.metadata.owned_worktree = {
        envId: 'env-stale',
        creationId: '63124212-4e48-4a1f-965c-82a7bc8fd345',
      };
      const rows = reversed ? [current, stale] : [stale, current];
      mockCancelResumableRunsForConversation.mockResolvedValueOnce(rows);
      mockRequestDetachedRunStop.mockImplementation(async id => {
        if (id === stale.id)
          throw new DetachedRunOwnerUnavailableError(id, 'ENOENT', 'unreachable');
        return { pid: 4242, stop: async () => ({ warnings: [] }), release: () => undefined };
      });

      const result = await operations.abandonResumableRunsForConversation('conv-1', operator);

      expect(result.abandoned).toBe(2);
      expect(reclaim.mock.calls.map(call => call[0].id)).toEqual([current.id]);
      expect(result.cleanupWarnings?.join(' ')).toContain('owning execution');
    }
  );

  test.each(['fresh root', 'retry root', 'fresh child', 'retry child'])(
    'retains silent descendants despite a stopped matching tuple on %s abandon',
    async mode => {
      mockPersistWorkflowEvent.mockClear();
      const retry = mode.startsWith('retry');
      const root = owned('selected', {
        status: retry ? 'cancelled' : 'running',
        parent_run_id: mode.endsWith('child') ? 'ancestor' : null,
      });
      const child = owned('child', {
        parent_run_id: root.id,
        status: retry ? 'cancelled' : 'running',
      });
      const grandchild = owned('grandchild', {
        parent_run_id: child.id,
        status: retry ? 'cancelled' : 'running',
      });
      mockGetWorkflowRun.mockImplementation(async id => (id === root.id ? root : null));
      mockFindChildRuns.mockImplementation(async id =>
        id === root.id ? [child] : id === child.id ? [grandchild] : []
      );
      mockRequestDetachedRunStop.mockImplementation(async id => {
        if (id !== root.id) throw new DetachedRunOwnerUnavailableError(id, 'ENOENT', 'unreachable');
        return { pid: 4242, stop: async () => ({ warnings: [] }), release: () => undefined };
      });

      const result = await operations.abandonWorkflow(root.id, operator);

      expect(result.cancelled).toBe(!retry);
      expect(mockRequestDetachedRunStop.mock.calls).toEqual([
        [root.id],
        [child.id],
        [grandchild.id],
      ]);
      expect(reclaim).not.toHaveBeenCalled();
      const rootWarning = result.cleanupWarnings?.at(-1);
      expect(rootWarning).toContain('of run selected:');
      expect(rootWarning).toContain('sub-run child (parent selected)');
      expect(rootWarning).toContain('sub-run grandchild (parent child)');
      for (const row of [child, grandchild]) {
        expect(mockPersistWorkflowEvent).toHaveBeenCalledWith({
          workflow_run_id: row.id,
          event_type: 'workflow_cleanup_warning',
          data: { warnings: expect.arrayContaining([expect.stringContaining('owning execution')]) },
        });
      }
    }
  );

  test.each([
    ['running', 'live'],
    ['cancelled', 'live'],
    ['running', 'unavailable'],
    ['cancelled', 'unavailable'],
  ] as const)('retains a silent %s child with %s ancestry', async (status, ancestry) => {
    mockPersistWorkflowEvent.mockClear();
    const ancestor = owned('ancestor', { status: 'running' });
    const child = owned('child', {
      parent_run_id: ancestor.id,
      status,
      working_path: '/wt/child',
    });
    mockGetWorkflowRun.mockImplementation(async id =>
      id === child.id ? child : ancestry === 'live' ? ancestor : null
    );

    const result = await operations.abandonWorkflow(child.id, operator);

    expect(result.cancelled).toBe(status !== 'cancelled');
    expect(result.owner.kind).toBe('no_owner_answered');
    expect(reclaim).not.toHaveBeenCalled();
    expect(mockRequestDetachedRunStop.mock.calls).toEqual([[child.id]]);
    expect(mockCancelWorkflowRun.mock.calls.map(call => call[0])).toEqual(
      status === 'cancelled' ? [] : [child.id]
    );
    expect(ancestor.status).toBe('running');
    const warning = result.cleanupWarnings?.join(' ');
    expect(warning).toContain('/wt/child');
    expect(warning).toContain('child');
    expect(warning).toContain('ancestor');
    expect(warning).toContain('owning execution');
    expect(mockPersistWorkflowEvent).toHaveBeenCalledWith({
      workflow_run_id: child.id,
      event_type: 'workflow_cleanup_warning',
      data: { warnings: expect.arrayContaining([expect.stringContaining('owning execution')]) },
    });
  });

  test.each(
    (['abandon', 'reset'] as const).flatMap(operation =>
      (['clean', 'malformed-output', 'erase', 'running-erase', 'unstamped'] as const).map(
        mutation => [operation, mutation] as const
      )
    )
  )(
    '%s retains a file-store child checkout after parent cleanup with metadata mutation: %s',
    async (operation, mutation) => {
      const root = scratchRoot();
      const fileStore = await createFileWorkflowStore({ root });
      const parent = await fileStore.createWorkflowRun({
        workflow_name: 'parent',
        user_message: '',
      });
      const child = await fileStore.createWorkflowRun({
        workflow_name: 'child',
        user_message: '',
        parent_run_id: parent.id,
        origin: { conversationId: 'conv-1' },
        metadata: {
          ...owned().metadata,
          ...(mutation === 'unstamped' ? {} : { parent_node_id: 'nested-workflow' }),
        },
      });
      if (mutation === 'malformed-output')
        await fileStore.updateWorkflowRun(child.id, {
          metadata: { summary_declared_output_paths: 'invalid' },
        });
      if (mutation === 'erase')
        await fileStore.updateWorkflowRun(child.id, { metadata: { parent_node_id: null } });
      if (mutation === 'running-erase') {
        await fileStore.claimPendingWorkflowRun(child.id);
        expect(
          await fileStore.updateWorkflowRunMetadataIfRunning(child.id, { parent_node_id: null })
        ).toBe(true);
      }
      // Cleanup deletes a parent only once its sub-runs have ended, so the child that abandon
      // and reset meet after the deletion is one that failed. Only the parent is old.
      await fileStore.failWorkflowRun(child.id, 'interrupted');
      await fileStore.cancelWorkflowRun(parent.id);
      await commit(root, [parent.id], async runs => {
        const run = runs.get(parent.id);
        if (!run) throw new Error('Missing run');
        run.started_at = new Date(Date.now() - 10 * 86_400_000);
        run.completed_at = run.started_at;
        return { result: undefined, changes: { runs: [{ run }] } };
      });
      expect(
        (await fileStore.deleteOldWorkflowRuns(7, { limit: 100 })).runs.map(run => run.id)
      ).toEqual([parent.id]);
      expect((await fileStore.getWorkflowRun(child.id))?.parent_run_id).toBeNull();
      const fileOperations = createWorkflowOperations({
        getUserRole: async () => undefined,
        store: fileStore,
        hostStore: { isolation: isolationStore },
        requestDetachedRunStop: mockRequestDetachedRunStop,
        isRunOwnedByThisProcess,
        probeRunOwner,
        reclaimContainerEnv: mockReclaimContainerEnv,
        reclaimRunWorktree: reclaim,
      });
      const result =
        operation === 'abandon'
          ? await fileOperations.abandonWorkflow(child.id, operator)
          : await fileOperations.abandonResumableRunsForConversation('conv-1', operator);
      expect((await fileStore.getWorkflowRun(child.id))?.status).toBe('cancelled');
      expect(result.cleanupWarnings?.join(' ')).toContain('owning execution');
      expect(await fileStore.listWorkflowEvents(child.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event_type: 'workflow_cleanup_warning',
            data: {
              warnings: expect.arrayContaining([expect.stringContaining('owning execution')]),
            },
          }),
        ])
      );
      expect(reclaim).not.toHaveBeenCalled();
    }
  );

  test.each(['abandon', 'reset'] as const)(
    '%s retains a silent child after parent deletion clears its foreign key',
    async operation => {
      const child = owned('child', { parent_run_id: null, status: 'cancelled' });
      child.metadata.parent_node_id = 'nested-workflow';
      mockGetWorkflowRun.mockResolvedValue(child);
      if (operation === 'reset')
        mockCancelResumableRunsForConversation.mockResolvedValueOnce([child]);

      const result =
        operation === 'abandon'
          ? await operations.abandonWorkflow(child.id, operator)
          : await operations.abandonResumableRunsForConversation('conv-1', operator);

      expect(reclaim).not.toHaveBeenCalled();
      expect(result.cleanupWarnings?.join(' ')).toContain('owning execution');
      expect(result.cleanupWarnings?.join(' ')).toContain('parent record deleted');
      expect(mockRequestDetachedRunStop.mock.calls).toEqual([[child.id]]);
    }
  );

  test.each([false, true])(
    'reset retains silent sub-runs despite a matching stopped owner in either row order: reversed=%s',
    async reversed => {
      for (const answering of ['run-1', 'child', 'grandchild']) {
        for (const warned of [false, true]) {
          reclaim.mockClear();
          const rows = [
            owned('run-1'),
            owned('child', { parent_run_id: 'run-1' }),
            owned('grandchild', { parent_run_id: 'child' }),
          ];
          if (reversed) rows.reverse();
          mockCancelResumableRunsForConversation.mockResolvedValueOnce(rows);
          mockRequestDetachedRunStop.mockImplementation(async id => {
            if (id !== answering)
              throw new DetachedRunOwnerUnavailableError(id, 'ENOENT', 'unreachable');
            return {
              pid: 4242,
              stop: async () => ({ warnings: warned ? ['Held output'] : [] }),
              release: () => undefined,
            };
          });

          const result = await operations.abandonResumableRunsForConversation('conv-1', operator);

          expect(result.abandoned).toBe(3);
          expect(reclaim.mock.calls.map(call => call[0].id)).toEqual(
            rows
              .filter(
                row =>
                  (row.id === answering && !warned) || (row.id === 'run-1' && answering !== row.id)
              )
              .map(row => row.id)
          );
          expect(result.cleanupWarnings?.join(' ')).toContain('owning execution');
          if (warned) expect(result.cleanupWarnings?.join('\n')).toContain('Held output');
        }
      }
    }
  );

  test.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    'reset retains a stale child and protects only its checkout: reversed=%s shared=%s',
    async (reversed, shared) => {
      mockPersistWorkflowEvent.mockClear();
      const staleChild = owned('stale-child', { parent_run_id: 'previous-root' });
      const currentRoot = owned('current-root');
      if (shared) currentRoot.metadata.owned_worktree = staleChild.metadata.owned_worktree;
      reclaim.mockImplementation(async run => ({
        released: { path: `/wt/${run.id}`, branch: `b-${run.id}`, branchDeleted: false },
        warnings: [],
      }));
      expect(staleChild.metadata.execution_owner).toEqual(currentRoot.metadata.execution_owner);
      const rows = reversed ? [staleChild, currentRoot] : [currentRoot, staleChild];
      mockCancelResumableRunsForConversation.mockResolvedValueOnce(rows);
      const stop = mock(async () => ({ warnings: [] }));
      mockRequestDetachedRunStop.mockImplementation(async id => {
        if (id === staleChild.id)
          throw new DetachedRunOwnerUnavailableError(id, 'ENOENT', 'unreachable');
        expect(id).toBe(currentRoot.id);
        return { pid: 4242, stop, release: () => undefined };
      });

      const result = await operations.abandonResumableRunsForConversation('conv-1', operator);

      expect(result.abandoned).toBe(2);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(mockRequestDetachedRunStop.mock.calls).toEqual(rows.map(row => [row.id]));
      expect(reclaim.mock.calls.map(call => call[0].id)).toEqual(shared ? [] : [currentRoot.id]);
      expect(result.releasedWorktrees).toEqual(
        shared
          ? undefined
          : [{ path: '/wt/current-root', branch: 'b-current-root', branchDeleted: false }]
      );
      expect(result.cleanupWarnings?.join(' ')).toContain('Cancellation is recorded');
      expect(result.cleanupWarnings?.join(' ')).toContain('previous-root');
      expect(result.cleanupWarnings?.join(' ')).toContain('Inspect the owning execution');
      expect(mockPersistWorkflowEvent).toHaveBeenCalledWith({
        workflow_run_id: staleChild.id,
        event_type: 'workflow_cleanup_warning',
        data: { warnings: expect.arrayContaining([expect.stringContaining('owning execution')]) },
      });
    }
  );

  test.each([true, false])(
    'retains a silent selected subtree when the target has creation proof: %s',
    async hasProof => {
      mockPersistWorkflowEvent.mockClear();
      const child = owned('child', { parent_run_id: 'ancestor' });
      if (!hasProof) delete child.metadata.owned_worktree;
      const grandchild = owned('grandchild', { parent_run_id: child.id });
      grandchild.metadata.execution_owner = {
        host: hostname(),
        pid: 5252,
        uid: process.getuid?.(),
      };
      mockGetWorkflowRun.mockImplementation(async id => (id === child.id ? child : null));
      mockFindChildRuns.mockImplementation(async id => (id === child.id ? [grandchild] : []));

      const result = await operations.abandonWorkflow(child.id, operator);

      expect(result.cancelled).toBe(true);
      expect(reclaim).not.toHaveBeenCalled();
      expect(mockRequestDetachedRunStop.mock.calls).toEqual([[child.id], [grandchild.id]]);
      expect(mockCancelWorkflowRun.mock.calls.map(call => call[0])).toEqual([
        child.id,
        grandchild.id,
      ]);
      expect(mockPersistWorkflowEvent).toHaveBeenCalledWith({
        workflow_run_id: grandchild.id,
        event_type: 'workflow_cleanup_warning',
        data: { warnings: expect.arrayContaining([expect.stringContaining('owning execution')]) },
      });
    }
  );

  test.each([false, true])(
    'a stopped direct child and descendants are recorded and released only after both stopped, and kept when warned: %s',
    async warned => {
      const ancestor = owned('ancestor', { status: 'running' });
      ancestor.metadata.execution_owner = { host: hostname(), pid: 6262, uid: process.getuid?.() };
      const child = owned('child', { parent_run_id: ancestor.id });
      const grandchild = owned('grandchild', { parent_run_id: child.id });
      mockGetWorkflowRun.mockImplementation(async id => (id === child.id ? child : ancestor));
      mockFindChildRuns.mockImplementation(async id => (id === child.id ? [grandchild] : []));
      const order: string[] = [];
      mockRequestDetachedRunStop.mockImplementation(async id => {
        expect([child.id, grandchild.id]).toContain(id);
        return {
          pid: 4242,
          stop: async () => {
            order.push('stop');
            return { warnings: warned ? ['Held child output'] : [] };
          },
          release: () => undefined,
        };
      });
      mockCancelWorkflowRun.mockImplementation(async id => {
        order.push(`cancel ${id}`);
        return { cancelled: true };
      });
      reclaim.mockImplementation(async run => {
        order.push(`release ${run.id}`);
        return { warnings: [] };
      });

      const result = await operations.abandonWorkflow(child.id, operator);

      expect(result.cancelled).toBe(true);
      expect(mockRequestDetachedRunStop.mock.calls).toEqual([[child.id], [grandchild.id]]);
      expect(order).toEqual([
        'stop',
        'stop',
        'cancel child',
        'cancel grandchild',
        ...(warned ? [] : ['release grandchild', 'release child']),
      ]);
      if (warned) expect(result.cleanupWarnings?.join('\n')).toContain('Held child output');
      expect(ancestor.status).toBe('running');
    }
  );

  test.each([false, true])(
    'reset retains a nested checkout unless its exact owner stops: %s',
    async stopped => {
      mockPersistWorkflowEvent.mockClear();
      const child = owned('child', { parent_run_id: 'ancestor', status: 'cancelled' });
      const independent = owned('independent', { status: 'cancelled' });
      independent.metadata.execution_owner = {
        host: hostname(),
        pid: 5252,
        uid: process.getuid?.(),
      };
      if (stopped)
        mockRequestDetachedRunStop.mockResolvedValueOnce({
          pid: 4242,
          stop: async () => ({ warnings: [] }),
          release: () => undefined,
        });
      mockCancelResumableRunsForConversation.mockResolvedValueOnce([child, independent]);
      mockGetWorkflowRun.mockResolvedValue(owned('ancestor', { status: 'running' }));

      const result = await operations.abandonResumableRunsForConversation('conv-1', operator);

      expect(result.abandoned).toBe(2);
      expect(reclaim.mock.calls.map(call => call[0].id)).toEqual(
        stopped ? [child.id, independent.id] : [independent.id]
      );
      expect(mockRequestDetachedRunStop.mock.calls).toEqual([[child.id], [independent.id]]);
      if (stopped) {
        expect(result.cleanupWarnings).toBeUndefined();
        expect(mockPersistWorkflowEvent).not.toHaveBeenCalled();
        return;
      }
      expect(result.cleanupWarnings?.join(' ')).toContain('owning execution');
      expect(mockPersistWorkflowEvent).toHaveBeenCalledWith({
        workflow_run_id: child.id,
        event_type: 'workflow_cleanup_warning',
        data: { warnings: expect.arrayContaining([expect.stringContaining('owning execution')]) },
      });
    }
  );

  test('a release failure never blocks cancellation; it is a cancelled-run warning', async () => {
    reclaim.mockRejectedValueOnce(new Error('git removal failed; retry abandon run-1'));
    const result = await operations.abandonWorkflow('run-1', operator);
    expect(result.cancelled).toBe(true);
    expect(mockCancelWorkflowRun).toHaveBeenCalledTimes(1);
    expect(result.cleanupWarnings).toEqual([
      expect.stringContaining('git removal failed; retry abandon run-1 The run remains cancelled.'),
    ]);
  });

  test('CAS loss never releases', async () => {
    mockCancelWorkflowRun.mockResolvedValueOnce({ cancelled: false });
    await expect(operations.abandonWorkflow('run-1', operator)).rejects.toThrow(
      'changed before abandonment'
    );
    expect(reclaim).not.toHaveBeenCalled();
  });

  test('cancelled cleanup retry stops and records the sub-runs an earlier abandon left', async () => {
    mockGetWorkflowRun.mockResolvedValue(owned('run-1', { status: 'cancelled' }));
    mockFindChildRuns.mockImplementation(async id =>
      id === 'run-1' ? [owned('child', { parent_run_id: 'run-1', status: 'running' })] : []
    );
    mockRequestDetachedRunStop.mockImplementation(async () => ({
      pid: 4242,
      stop: async () => ({ warnings: [] }),
      release: () => undefined,
    }));
    const result = await operations.abandonWorkflow('run-1', operator);
    expect(result.cancelled).toBe(false);
    expect(mockCancelWorkflowRun.mock.calls.map(([id]) => id)).toEqual(['child']);
    expect(reclaim.mock.calls.map(call => call[0].id)).toEqual(['child', 'run-1']);
  });

  describe('a kept checkout is reported once, with the step that removes it', () => {
    /** The active isolation record behind `run`'s creation proof. */
    const recordOf = (run: WorkflowRun): IsolationEnvironmentRow => ({
      id: `env-${run.id}`,
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: run.id,
      provider: 'worktree',
      working_path: run.working_path ?? '',
      branch_name: `archon/task-${run.id}`,
      status: 'active',
      created_at: new Date(),
      created_by_platform: 'cli',
      created_by_user_id: null,
      metadata: { worktree_creation_id: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8' },
    });
    const withRecords = (...records: IsolationEnvironmentRow[]) =>
      createWorkflowOperations({
        ...operationsDeps,
        hostStore: {
          isolation: {
            ...isolationStore,
            getById: async id => records.find(record => record.id === id) ?? null,
          },
        },
        reclaimRunWorktree: reclaim,
      });
    /** A sub-run that works in its parent's checkout holds no creation proof of its own. */
    const inheriting = (id: string, parent: WorkflowRun): WorkflowRun => {
      const run = owned(id, {
        parent_run_id: parent.id,
        status: parent.status,
        working_path: parent.working_path,
      });
      delete run.metadata.owned_worktree;
      return run;
    };
    const complete = (run: WorkflowRun) =>
      `isolationComplete (on the CLI: \`archon isolation complete --branch archon/task-${run.id}\`)`;
    const abandonAgain = (run: WorkflowRun) => `\`archon workflow abandon --run ${run.id}\``;
    const stops = (pid: number, warnings: string[] = []) => ({
      pid,
      stop: async () => ({ warnings }),
      release: () => undefined,
    });
    beforeEach(() => mockPersistWorkflowEvent.mockClear());

    test.each(
      (['first abandon', 'repeat'] as const).flatMap(mode =>
        [1, 2].map(subruns => [mode, subruns] as const)
      )
    )('over silent sub-runs in the checkout of their parent: %s, %s', async (mode, subruns) => {
      const root = owned('run-1', {
        status: mode === 'repeat' ? 'cancelled' : 'running',
        working_path: '/wt/shared',
      });
      const children = ['child-a', 'child-b'].slice(0, subruns).map(id => inheriting(id, root));
      mockGetWorkflowRun.mockResolvedValue(root);
      mockFindChildRuns.mockImplementation(async id => (id === root.id ? children : []));
      mockRequestDetachedRunStop.mockImplementation(async id => {
        if (id === root.id && mode === 'first abandon') return stops(4242);
        throw new DetachedRunOwnerUnavailableError(id, 'ENOENT', 'unreachable');
      });

      const result = await withRecords(recordOf(root)).abandonWorkflow(root.id, operator);

      expect(result.cleanupWarnings).toHaveLength(1);
      const [warning = ''] = result.cleanupWarnings ?? [];
      expect(warning.split('/wt/shared')).toHaveLength(2);
      expect(warning).toContain(complete(root));
      for (const child of children) {
        expect(warning).toContain(`No owner answered for sub-run ${child.id} (parent run-1)`);
      }
      expect(warning).not.toContain('workflow abandon');
      expect(
        mockPersistWorkflowEvent.mock.calls.map(([event]) => [event.workflow_run_id, event.data])
      ).toEqual([root, ...children].map(({ id }) => [id, { warnings: [warning] }]));
      expect(reclaim).not.toHaveBeenCalled();
    });

    test('separately for a silent sub-run in a checkout of its own', async () => {
      const root = owned('run-1', { status: 'running', working_path: '/wt/root' });
      const child = owned('child', {
        parent_run_id: root.id,
        status: 'running',
        working_path: '/wt/child',
      });
      mockGetWorkflowRun.mockResolvedValue(root);
      mockFindChildRuns.mockImplementation(async id => (id === root.id ? [child] : []));

      const result = await withRecords(recordOf(root), recordOf(child)).abandonWorkflow(
        root.id,
        operator
      );

      expect(result.cleanupWarnings).toHaveLength(2);
      for (const [index, run] of [child, root].entries()) {
        const warning = result.cleanupWarnings?.[index];
        expect(warning).toStartWith(`Retained checkout ${run.working_path} of run ${run.id}:`);
        expect(warning).toContain(complete(run));
      }
    });

    test('by abandoning again for an owner on another host', async () => {
      const run = owned();
      run.metadata.execution_owner = { host: 'another-host', pid: 4242 };
      mockGetWorkflowRun.mockResolvedValue(run);
      const result = await withRecords(recordOf(run)).abandonWorkflow(run.id, operator);
      expect(result.cleanupWarnings).toHaveLength(1);
      expect(result.cleanupWarnings?.[0]).toContain(`${abandonAgain(run)}) from its host and user`);
      expect(result.cleanupWarnings?.[0]).not.toContain('isolation complete');
    });

    test('by withdrawing the hold and abandoning again for a held run', async () => {
      const run = owned();
      mockGetWorkflowRun.mockResolvedValue(run);
      mockRequestDetachedRunStop.mockResolvedValue(stops(4242, ['Held output']));
      const result = await withRecords(recordOf(run)).abandonWorkflow(run.id, operator);
      const [hold, warning, ...rest] = result.cleanupWarnings ?? [];
      expect(rest).toEqual([]);
      expect(hold).toContain('Held output');
      expect(warning).toContain('withdraw the hold');
      expect(warning).toContain(abandonAgain(run));
      expect(warning).not.toContain('isolation complete');
    });

    test.each(['unreadable', 'missing', 'destroyed'] as const)(
      'with its path and cause when its isolation record is %s',
      async state => {
        const root = owned('run-1', { status: 'running', working_path: '/wt/shared' });
        const child = inheriting('child', root);
        mockGetWorkflowRun.mockResolvedValue(root);
        mockFindChildRuns.mockImplementation(async id => (id === root.id ? [child] : []));
        const getById = async (): Promise<IsolationEnvironmentRow | null> => {
          if (state === 'unreadable') throw new Error('database is locked');
          return state === 'missing' ? null : { ...recordOf(root), status: 'destroyed' };
        };
        const result = await createWorkflowOperations({
          ...operationsDeps,
          hostStore: { isolation: { ...isolationStore, getById } },
          reclaimRunWorktree: reclaim,
        }).abandonWorkflow(root.id, operator);

        expect(result.cleanupWarnings).toHaveLength(1);
        const warning = result.cleanupWarnings?.[0];
        expect(warning).toStartWith('Retained checkout /wt/shared of run run-1:');
        expect(warning).toContain('No owner answered for sub-run child');
        expect(warning).toContain('`archon isolation list`');
        expect(warning).not.toContain('--branch');
        if (state === 'unreadable') expect(warning).toContain('database is locked');
      }
    );

    test('by /reset of two runs that share it', async () => {
      const root = owned('run-1', { working_path: '/wt/shared' });
      const child = owned('child', { parent_run_id: root.id, working_path: '/wt/shared' });
      child.metadata.owned_worktree = root.metadata.owned_worktree;
      mockCancelResumableRunsForConversation.mockResolvedValueOnce([child, root]);

      const result = await withRecords(recordOf(root)).abandonResumableRunsForConversation(
        'conv-1',
        operator
      );

      expect(result.cleanupWarnings).toEqual([expect.stringContaining(complete(root))]);
      expect(mockPersistWorkflowEvent).toHaveBeenCalledTimes(2);
      expect(reclaim).not.toHaveBeenCalled();
    });

    const ownerStates = [
      [
        'on another host',
        { host: 'another-host', pid: 4242 },
        'The execution owner belongs to host another-host for sub-run child (parent run-1)',
      ],
      [
        'not recorded',
        undefined,
        'No execution owner is recorded for sub-run child (parent run-1)',
      ],
      [
        'silent on this host',
        { host: hostname(), pid: 4242, uid: process.getuid?.() },
        'No owner answered for sub-run child (parent run-1)',
      ],
    ] as const;
    test.each(
      ownerStates.flatMap(([state, execution_owner, reason]) =>
        (['parent first', 'sub-run first', 'sub-run cancelled before'] as const).map(
          order => [state, order, execution_owner, reason] as const
        )
      )
    )(
      'by /reset over a sub-run in the checkout of its parent, its owner %s: %s',
      async (_state, order, execution_owner, reason) => {
        // This process's pid is an owner whose scratch would go if nothing kept the checkout.
        const { run: root, checkout: scratch } = makeRunWithScratch(scratchRoot(), {
          id: 'run-1',
          working_path: '/wt/shared',
          metadata: { owned_worktree: owned('run-1').metadata.owned_worktree },
        });
        const child = inheriting('child', root);
        child.metadata.execution_owner = execution_owner;
        mockGetWorkflowRun.mockImplementation(async id => (id === root.id ? root : child));
        const before = order === 'sub-run cancelled before';
        if (before) {
          child.status = 'cancelled';
          mockListResumableRunsForConversation.mockResolvedValueOnce([root]);
          mockFindChildRuns.mockImplementation(async id => (id === root.id ? [child] : []));
        }
        mockCancelResumableRunsForConversation.mockResolvedValueOnce(
          before ? [root] : order === 'parent first' ? [root, child] : [child, root]
        );

        const result = await withRecords(recordOf(root)).abandonResumableRunsForConversation(
          'conv-1',
          operator
        );

        expect(result.abandoned).toBe(before ? 1 : 2);
        expect(reclaim).not.toHaveBeenCalled();
        expect(result.cleanupWarnings).toHaveLength(1);
        const [warning = ''] = result.cleanupWarnings ?? [];
        expect(warning).toStartWith('Retained checkout /wt/shared of run run-1:');
        expect(warning).toContain(reason);
        expect(warning).toContain(complete(root));
        expect(
          mockPersistWorkflowEvent.mock.calls
            .map(([event]) => [event.workflow_run_id, event.data])
            .sort()
        ).toEqual([child, root].map(({ id }) => [id, { warnings: [warning] }]));
        expect(existsSync(scratch)).toBe(true);
      }
    );

    test('but not by /reset once the owner of a sub-run in it stops cleanly', async () => {
      const root = owned('run-1', { working_path: '/wt/shared' });
      const child = inheriting('child', root);
      mockCancelResumableRunsForConversation.mockResolvedValueOnce([child, root]);
      mockRequestDetachedRunStop.mockResolvedValue(stops(4242));

      const result = await operations.abandonResumableRunsForConversation('conv-1', operator);

      expect(mockRequestDetachedRunStop.mock.calls).toEqual([[child.id], [root.id]]);
      expect(reclaim.mock.calls.map(([run]) => run.id)).toEqual([root.id]);
      expect(result.cleanupWarnings).toBeUndefined();
    });

    test('but /reset asks no owner over a checkout none of its runs created', async () => {
      const root = owned('run-1', { working_path: '/wt/adopted' });
      delete root.metadata.owned_worktree;
      const child = inheriting('child', root);
      mockCancelResumableRunsForConversation.mockResolvedValueOnce([root, child]);

      const result = await operations.abandonResumableRunsForConversation('conv-1', operator);

      expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
      expect(reclaim.mock.calls.map(([run]) => run.id)).toEqual([root.id]);
      expect(result.cleanupWarnings).toBeUndefined();
    });

    test('by abandoning its creator here when another top-level run has an owner elsewhere', async () => {
      const creator = owned('run-1', { working_path: '/wt/shared' });
      const other = owned('other', { working_path: '/wt/shared' });
      other.metadata = { execution_owner: { host: 'another-host', pid: 4242 } };
      mockCancelResumableRunsForConversation.mockResolvedValueOnce([other, creator]);

      const result = await operations.abandonResumableRunsForConversation('conv-1', operator);

      expect(reclaim).not.toHaveBeenCalled();
      expect(result.cleanupWarnings).toHaveLength(1);
      const warning = result.cleanupWarnings?.[0];
      expect(warning).toContain('The execution owner belongs to host another-host for run other');
      expect(warning).toContain(`Stop that owner, then abandon run ${creator.id} again`);
      expect(warning).toContain(abandonAgain(creator));
      expect(warning).not.toContain('from its host and user');
    });

    test('when a silent sub-run works in the checkout of another sub-run', async () => {
      const root = owned('run-1', { status: 'running', working_path: '/wt/root' });
      const child = owned('child', {
        parent_run_id: root.id,
        status: 'running',
        working_path: '/wt/child',
      });
      const grandchild = inheriting('grandchild', child);
      mockGetWorkflowRun.mockResolvedValue(root);
      mockFindChildRuns.mockImplementation(async id =>
        id === root.id ? [child] : id === child.id ? [grandchild] : []
      );
      mockRequestDetachedRunStop.mockImplementation(async id => {
        if (id !== grandchild.id) return stops(4242);
        throw new DetachedRunOwnerUnavailableError(id, 'ENOENT', 'unreachable');
      });

      const result = await operations.abandonWorkflow(root.id, operator);

      expect(reclaim).not.toHaveBeenCalled();
      expect(result.cleanupWarnings).toHaveLength(2);
      for (const [index, run] of [child, root].entries()) {
        const warning = result.cleanupWarnings?.[index];
        expect(warning).toStartWith(`Retained checkout ${run.working_path} of run ${run.id}:`);
        expect(warning).toContain('No owner answered for sub-run grandchild (parent child)');
      }
    });
  });

  describe('a cancelled run is refused once its worktree is released', () => {
    const creationId = '58e2e55c-b565-4cca-8786-4bc9b86d6fa8';
    // A real scratch repository that never registered the checkout, so the predicate's
    // Git read runs; the checkout is a plain directory the fake release removes.
    function setup(status: 'active' | 'destroyed') {
      const root = scratchRoot();
      const repo = join(root, 'repo');
      const checkout = join(root, 'checkout');
      mkdirSync(repo, { recursive: true });
      mkdirSync(checkout);
      execFileSync('git', ['init', '-q', repo]);
      const env: IsolationEnvironmentRow = {
        id: 'env-run-1',
        codebase_id: 'cb-1',
        workflow_type: 'task',
        workflow_id: 'run-1',
        provider: 'worktree',
        working_path: checkout,
        branch_name: 'archon/task-run-1',
        status,
        created_at: new Date(),
        created_by_platform: 'cli',
        created_by_user_id: null,
        metadata: { worktree_creation_id: creationId },
      };
      const release = mock<WorkflowOperationsDeps['reclaimRunWorktree']>(async () => {
        rmSync(checkout, { recursive: true });
        env.status = 'destroyed';
        return {
          released: { path: checkout, branch: env.branch_name, branchDeleted: false },
          warnings: [],
        };
      });
      const ops = createWorkflowOperations({
        getUserRole: async () => undefined,
        store: {
          ...store,
          getCodebase: async () => ({ id: 'cb-1', default_cwd: repo, kind: 'git' }) as never,
        },
        hostStore: { isolation: { ...isolationStore, getById: async () => env } },
        requestDetachedRunStop: mockRequestDetachedRunStop,
        isRunOwnedByThisProcess,
        probeRunOwner,
        reclaimContainerEnv: mockReclaimContainerEnv,
        reclaimRunWorktree: release,
      });
      mockGetWorkflowRun.mockResolvedValue(
        owned('run-1', { status: 'cancelled', working_path: checkout })
      );
      return { ops, release, checkout };
    }

    test('a second abandon after a successful release is refused as not_running', async () => {
      const { ops, release, checkout } = setup('active');
      const first = await ops.abandonWorkflow('run-1', operator);
      expect(first.releasedWorktrees).toEqual([
        { path: checkout, branch: 'archon/task-run-1', branchDeleted: false },
      ]);
      expect(existsSync(checkout)).toBe(false);
      mockRequestDetachedRunStop.mockClear();

      const second = ops.abandonWorkflow('run-1', operator);
      await expect(second).rejects.toBeInstanceOf(AbandonRefusedError);
      await expect(second).rejects.toMatchObject({ reason: 'not_running' });
      await expect(second).rejects.toThrow('no worktree left to release');
      expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    });

    test('a cancelled run whose release failed and whose checkout exists is retried', async () => {
      // A failed release leaves the record active and the checkout on disk.
      const { ops, release } = setup('active');
      const retry = await ops.abandonWorkflow('run-1', operator);
      expect(retry.cancelled).toBe(false);
      expect(release).toHaveBeenCalledTimes(1);
    });

    test('a destroyed record whose checkout is still on disk goes to reclaim to report', async () => {
      const { ops, release } = setup('destroyed');
      release.mockResolvedValueOnce({ warnings: [] });
      const result = await ops.abandonWorkflow('run-1', operator);
      expect(result.cancelled).toBe(false);
      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  test.each(['foreign-host', 'missing'])('retains %s owner estate', async kind => {
    const run = owned();
    if (kind === 'missing') delete run.metadata.execution_owner;
    else run.metadata.execution_owner = { host: 'another-host', pid: 4242 };
    mockGetWorkflowRun.mockResolvedValue(run);
    const result = await operations.abandonWorkflow('run-1', operator);
    expect(result.cancelled).toBe(true);
    expect(result.cleanupWarnings?.[0]).toContain('execution owner');
    expect(reclaim).not.toHaveBeenCalled();
  });

  // POSIX owner endpoints live under a per-uid directory, so abandon cannot reach
  // another user's owner and keeps its checkout. Windows records no uid (process.getuid
  // is absent) and its owner pipe is machine-wide, so the endpoint decides there.
  test('a same-host owner under another uid is retained on POSIX; on Windows uid is not an ownership signal', async () => {
    const run = owned();
    run.metadata.execution_owner = {
      host: hostname(),
      pid: 4242,
      uid: (process.getuid?.() ?? 0) + 1,
    };
    mockGetWorkflowRun.mockResolvedValue(run);
    const result = await operations.abandonWorkflow('run-1', operator);
    expect(result.cancelled).toBe(true);
    if (process.getuid) {
      expect(result.cleanupWarnings?.[0]).toContain('execution owner belongs to uid');
      expect(reclaim).not.toHaveBeenCalled();
    } else {
      expect(result.cleanupWarnings).toBeUndefined();
      expect(reclaim).toHaveBeenCalledTimes(1);
    }
  });

  test('an unaccounted inherited child prevents removing its root checkout', async () => {
    mockFindChildRuns.mockImplementation(async id =>
      id === 'run-1' ? [makePausedRun({ id: 'child', parent_run_id: 'run-1', metadata: {} })] : []
    );
    const result = await operations.abandonWorkflow('run-1', operator);
    expect(result.cleanupWarnings).toEqual([
      expect.stringContaining('No execution owner is recorded for sub-run child (parent run-1)'),
    ]);
    expect(reclaim).not.toHaveBeenCalled();
  });

  test('an unexpected error asking a sub-run for its owner changes nothing', async () => {
    const release = mock(() => undefined);
    mockFindChildRuns.mockImplementation(async id =>
      id === 'run-1' ? [owned('child', { parent_run_id: 'run-1' })] : []
    );
    mockRequestDetachedRunStop.mockResolvedValueOnce({
      pid: 4242,
      stop: async () => {
        throw new Error('Unexpected stop');
      },
      release,
    });
    mockRequestDetachedRunStop.mockRejectedValueOnce(new Error('endpoint inspection failed'));
    await expect(operations.abandonWorkflow('run-1', operator)).rejects.toThrow(
      'endpoint inspection failed'
    );
    expect(release).toHaveBeenCalledTimes(1);
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
    expect(reclaim).not.toHaveBeenCalled();
  });

  test('reset releases an owned worktree through its supplied store and reports a failure', async () => {
    const sentinel: IIsolationStore = { ...isolationStore };
    const resetReclaim = mock<WorkflowOperationsDeps['reclaimRunWorktree']>(async () => ({
      released: { path: '/wt/run-a', branch: 'b-a', branchDeleted: false },
      warnings: [],
    }));
    resetReclaim.mockRejectedValueOnce(new Error('removal failed for run-b'));
    const resetOperations = createWorkflowOperations({
      getUserRole: async () => undefined,
      store,
      hostStore: { isolation: sentinel },
      requestDetachedRunStop: mockRequestDetachedRunStop,
      isRunOwnedByThisProcess,
      probeRunOwner,
      reclaimContainerEnv: mockReclaimContainerEnv,
      reclaimRunWorktree: resetReclaim,
    });
    const runB = owned('run-b');
    const runA = owned('run-a');
    mockCancelResumableRunsForConversation.mockResolvedValueOnce([runB, runA]);
    const result = await resetOperations.abandonResumableRunsForConversation('conv-1', operator);
    expect(resetReclaim.mock.calls).toEqual([
      [runB, sentinel],
      [runA, sentinel],
    ]);
    expect(result.cleanupWarnings).toEqual([
      expect.stringContaining('removal failed for run-b The run remains cancelled.'),
    ]);
    expect(result.releasedWorktrees).toEqual([
      { path: '/wt/run-a', branch: 'b-a', branchDeleted: false },
    ]);
  });

  test.each(['root', 'retry', 'descendant', 'shared-owner descendant', 'reset'] as const)(
    'retains the checkout and reports owner warnings on %s abandonment',
    async mode => {
      mockPersistWorkflowEvent.mockClear();
      const ownerWarnings = ['Output is still held; inspect checkout'];
      mockRequestDetachedRunStop.mockResolvedValue({
        pid: 4242,
        stop: async () => ({ warnings: ownerWarnings }),
        release: () => undefined,
      });
      if (mode === 'retry')
        mockGetWorkflowRun.mockResolvedValue(owned('run-1', { status: 'cancelled' }));
      if (mode === 'descendant' || mode === 'shared-owner descendant') {
        const child = owned('child', {
          parent_run_id: 'run-1',
          metadata: {
            owned_worktree: {
              envId: 'env-child',
              creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
            },
            execution_owner: {
              host: hostname(),
              pid: mode === 'descendant' ? 5252 : 4242,
              uid: process.getuid?.(),
            },
          },
        });
        mockFindChildRuns.mockImplementation(async id => (id === 'run-1' ? [child] : []));
        if (mode === 'descendant')
          mockRequestDetachedRunStop.mockRejectedValueOnce(
            new DetachedRunOwnerUnavailableError('run-1', 'ENOENT', 'unreachable')
          );
      }
      if (mode === 'reset') mockCancelResumableRunsForConversation.mockResolvedValueOnce([owned()]);
      const result =
        mode === 'reset'
          ? await operations.abandonResumableRunsForConversation('conv-1', operator)
          : await operations.abandonWorkflow('run-1', operator);
      expect(result.cleanupWarnings?.join('\n')).toContain(
        'Output is still held; inspect checkout'
      );
      // Every run of a kept checkout keeps why. The root's own hold is stored by the
      // cancellation, or on a retry by an event of its own.
      const held = expect.stringContaining('Output is still held; inspect checkout');
      const kept = (id: string) =>
        expect.stringContaining(`Retained checkout /workspace/worktree of run ${id}:`);
      const child = [
        ['child', { warnings: [held, kept('child')] }],
        ['run-1', { warnings: [kept('run-1')] }],
      ];
      const stored = {
        root: [['run-1', { warnings: [kept('run-1')] }]],
        retry: [
          ['run-1', { warnings: [held] }],
          ['run-1', { warnings: [kept('run-1')] }],
        ],
        descendant: child,
        'shared-owner descendant': child,
        reset: [['run-1', { warnings: [held, kept('run-1')] }]],
      };
      expect(
        mockPersistWorkflowEvent.mock.calls.map(([event]) => [event.workflow_run_id, event.data])
      ).toEqual(stored[mode]);
      if (mode !== 'root') {
        const persisted = mockPersistWorkflowEvent.mock.calls[0][0];
        const wireEvent = workflowEventRowSchema.parse(
          JSON.parse(
            JSON.stringify({
              id: 'cleanup-warning',
              step_index: null,
              step_name: null,
              created_at: '2026-10-21T00:00:00Z',
              ...persisted,
            })
          )
        );
        expect(wireEvent.data).toEqual({ ...persisted.data });
      }
      expect(reclaim).not.toHaveBeenCalled();
      if (mode === 'root')
        expect(mockCancelWorkflowRun).toHaveBeenCalledWith(
          'run-1',
          {
            cancel_reason: 'operator',
            reason: 'Output is still held; inspect checkout',
            warnings: ownerWarnings,
          },
          readSpend
        );
    }
  );

  test.each(['fresh', 'retry'] as const)(
    'checks a separately resumed child owner before releasing its descendants on %s abandon',
    async mode => {
      const root = owned('run-1', { status: mode === 'retry' ? 'cancelled' : 'paused' });
      const child = owned('child', {
        parent_run_id: 'run-1',
        status: mode === 'retry' ? 'cancelled' : 'running',
      });
      child.metadata.execution_owner = { host: hostname(), pid: 5252, uid: process.getuid?.() };
      const sibling = owned('sibling', {
        parent_run_id: root.id,
        status: mode === 'retry' ? 'cancelled' : 'running',
      });
      const grandchild = owned('grandchild', {
        parent_run_id: child.id,
        status: mode === 'retry' ? 'cancelled' : 'running',
        metadata: {
          ...owned('grandchild').metadata,
          execution_owner: child.metadata.execution_owner,
        },
      });
      mockGetWorkflowRun.mockResolvedValue(root);
      mockFindChildRuns.mockImplementation(async id =>
        id === root.id ? [child, sibling] : id === child.id ? [grandchild] : []
      );
      mockRequestDetachedRunStop.mockImplementation(async id => {
        if (id !== child.id && id !== sibling.id)
          throw new DetachedRunOwnerUnavailableError(id, 'ENOENT', 'unreachable');
        return {
          pid: 5252,
          stop: async () => ({ warnings: id === child.id ? ['Held output from child owner'] : [] }),
          release: () => undefined,
        };
      });

      const result = await operations.abandonWorkflow(root.id, operator);

      expect(reclaim.mock.calls.map(call => call[0].id)).toEqual(['sibling']);
      expect(result.cleanupWarnings?.join('\n')).toContain('Held output from child owner');
      expect(mockPersistWorkflowEvent).toHaveBeenCalledWith({
        workflow_run_id: grandchild.id,
        event_type: 'workflow_cleanup_warning',
        data: { warnings: expect.arrayContaining([expect.stringContaining('owning execution')]) },
      });
    }
  );

  test.each(['retry', 'descendant'] as const)(
    '%s abandon returns a warning when its cleanup event cannot be written',
    async mode => {
      mockGetWorkflowRun.mockResolvedValue(
        owned('run-1', {
          status: mode === 'retry' ? 'cancelled' : 'paused',
        })
      );
      if (mode === 'descendant') {
        mockFindChildRuns.mockImplementation(async id =>
          id === 'run-1' ? [owned('child', { parent_run_id: 'run-1' })] : []
        );
        mockRequestDetachedRunStop.mockRejectedValueOnce(
          new DetachedRunOwnerUnavailableError('run-1', 'ENOENT', 'unreachable')
        );
      }
      mockRequestDetachedRunStop.mockResolvedValue({
        pid: 4242,
        stop: async () => ({ warnings: ['Held output'] }),
        release: () => undefined,
      });
      mockPersistWorkflowEvent.mockRejectedValueOnce(new Error('event storage unavailable'));

      const result = await operations.abandonWorkflow('run-1', operator);

      expect(result.cleanupWarnings?.join(' ')).toContain('event storage unavailable');
      expect(result.cleanupWarnings?.join('\n')).toContain('Held output');
      expect(reclaim).not.toHaveBeenCalled();
    }
  );

  test('reset continues independent cleanup when a warning event cannot be written', async () => {
    const foreign = owned('foreign');
    foreign.metadata.execution_owner = { host: 'foreign-host', pid: 4242 };
    const local = owned('local', {
      metadata: {
        ...owned('local').metadata,
        isolation: 'container',
        isolation_env_id: 'local-container',
      },
    });
    mockCancelResumableRunsForConversation.mockResolvedValueOnce([foreign, local]);
    mockPersistWorkflowEvent.mockRejectedValueOnce(new Error('event storage unavailable'));
    mockReclaimContainerEnv.mockClear();

    const result = await operations.abandonResumableRunsForConversation('conv-1', operator);

    expect(result.abandoned).toBe(2);
    expect(reclaim.mock.calls.map(call => call[0].id)).toEqual(['local']);
    expect(mockReclaimContainerEnv).toHaveBeenCalledWith('local-container', isolationStore);
    expect(result.cleanupWarnings?.join(' ')).toContain('event storage unavailable');
    expect(result.cleanupWarnings?.join(' ')).toContain('foreign');
  });

  test.each(['root-first', 'child-first'] as const)(
    'reset shares retention warnings within one checkout despite different owner tuples, %s',
    async order => {
      mockPersistWorkflowEvent.mockClear();
      const root = owned();
      const child = owned('child', { parent_run_id: 'run-1' });
      child.metadata.owned_worktree = root.metadata.owned_worktree;
      child.metadata.execution_owner = { host: hostname(), pid: 5252, uid: process.getuid?.() };
      const runs = order === 'root-first' ? [root, child] : [child, root];
      mockCancelResumableRunsForConversation.mockResolvedValueOnce(runs);
      mockRequestDetachedRunStop.mockImplementation(async runId => {
        if (runId !== root.id)
          throw new DetachedRunOwnerUnavailableError(runId, 'ENOENT', 'unreachable');
        return {
          pid: 4242,
          stop: async () => ({ warnings: ['Output is still held; inspect checkout'] }),
          release: () => undefined,
        };
      });
      const result = await operations.abandonResumableRunsForConversation('conv-1', operator);
      expect(result.abandoned).toBe(2);
      expect(result.cleanupWarnings?.join('\n')).toContain(
        'Output is still held; inspect checkout'
      );
      expect(result.cleanupWarnings?.join(' ')).toContain('owning execution');
      expect(reclaim).not.toHaveBeenCalled();
      for (const run of runs)
        expect(mockPersistWorkflowEvent).toHaveBeenCalledWith({
          workflow_run_id: run.id,
          event_type: 'workflow_cleanup_warning',
          data: { warnings: [...new Set(result.cleanupWarnings)] },
        });
      expect(mockPersistWorkflowEvent).toHaveBeenCalledTimes(2);
    }
  );

  test('reset releases warning-free shared owners and keeps unrelated owners independent', async () => {
    mockPersistWorkflowEvent.mockClear();
    const warned = owned('warned');
    const clean = owned('clean');
    clean.metadata.execution_owner = { host: hostname(), pid: 5252, uid: process.getuid?.() };
    const sibling = owned('clean-sibling', {
      metadata: {
        ...clean.metadata,
        owned_worktree: {
          envId: 'env-sibling',
          creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
        },
      },
    });
    mockCancelResumableRunsForConversation.mockResolvedValueOnce([warned, clean, sibling]);
    const checked: string[] = [];
    mockRequestDetachedRunStop.mockImplementation(async runId => {
      checked.push(runId);
      return {
        pid: runId === 'warned' ? 4242 : 5252,
        stop: async () => ({ warnings: runId === 'warned' ? ['Held output'] : [] }),
        release: () => undefined,
      };
    });
    reclaim.mockImplementation(async () => {
      expect(checked).toEqual(['warned', 'clean', 'clean-sibling']);
      return { warnings: [] };
    });
    await operations.abandonResumableRunsForConversation('conv-1', operator);
    expect(reclaim.mock.calls.map(call => call[0].id)).toEqual(['clean', 'clean-sibling']);
    expect(mockPersistWorkflowEvent).toHaveBeenCalledTimes(1);
    expect(mockPersistWorkflowEvent).toHaveBeenCalledWith({
      workflow_run_id: 'warned',
      event_type: 'workflow_cleanup_warning',
      data: {
        warnings: [
          expect.stringContaining('Held output'),
          expect.stringContaining('Retained checkout'),
        ],
      },
    });
  });

  test('reset keeps equal PIDs on different hosts independent', async () => {
    mockPersistWorkflowEvent.mockClear();
    const foreign = owned('foreign');
    foreign.metadata.execution_owner = {
      host: `${hostname()}-foreign`,
      pid: 4242,
      uid: process.getuid?.(),
    };
    const local = owned('local');
    mockCancelResumableRunsForConversation.mockResolvedValueOnce([foreign, local]);
    const released = { path: '/wt/local', branch: 'b-local', branchDeleted: false };
    reclaim.mockResolvedValueOnce({ released, warnings: [] });

    const result = await operations.abandonResumableRunsForConversation('conv-1', operator);

    expect(result.abandoned).toBe(2);
    expect(result.cleanupWarnings).toEqual([
      expect.stringContaining(`execution owner belongs to host ${hostname()}-foreign`),
    ]);
    expect(reclaim.mock.calls).toEqual([[local, isolationStore]]);
    expect(result.releasedWorktrees).toEqual([released]);
    expect(mockRequestDetachedRunStop).toHaveBeenCalledTimes(1);
    expect(mockRequestDetachedRunStop).toHaveBeenCalledWith(local.id);
    expect(mockPersistWorkflowEvent.mock.calls).toEqual([
      [
        {
          workflow_run_id: foreign.id,
          event_type: 'workflow_cleanup_warning',
          data: { warnings: result.cleanupWarnings },
        },
      ],
    ]);
  });

  test('ordinary cancel retains worktrees', async () => {
    mockGetWorkflowRun.mockResolvedValue(owned('run-1', { status: 'running' }));
    mockRequestDetachedRunStop.mockResolvedValueOnce({
      pid: 4242,
      stop: async () => ({ warnings: [] }),
      release: () => {},
    });
    await operations.cancelWorkflow('run-1', operator);
    expect(reclaim).not.toHaveBeenCalled();
  });
});

describe('what a run had spent when it is abandoned', () => {
  /** A parent that spent $0.01, paused on a child that spent $0.02; no process runs either. */
  async function pausedTree() {
    const fileStore = await createFileWorkflowStore({ root: scratchRoot() });
    const pausedRun = async (
      input: Partial<Parameters<typeof fileStore.createWorkflowRun>[0]>,
      cost_usd: number
    ): Promise<WorkflowRun> => {
      const run = await fileStore.createWorkflowRun({
        workflow_name: 'spends',
        user_message: '',
        ...input,
      });
      await fileStore.claimPendingWorkflowRun(run.id);
      await fileStore.persistWorkflowEvent({
        workflow_run_id: run.id,
        event_type: 'node_completed',
        step_name: 'build',
        data: { type: 'agent', cost_usd },
      });
      // What the run stored when it paused, before its child had spent anything.
      await fileStore.updateWorkflowRun(run.id, { metadata: { total_cost_usd: 0.01 } });
      return run;
    };
    const pause = (id: string): Promise<void> =>
      fileStore.updateWorkflowRun(id, { status: 'paused' });
    const parent = await pausedRun({ origin: { conversationId: 'conv-1' } }, 0.01);
    const child = await pausedRun(
      { parent_run_id: parent.id, metadata: { parent_node_id: 'sub' } },
      0.02
    );
    await fileStore.persistWorkflowEvent({
      workflow_run_id: parent.id,
      event_type: 'node_started',
      step_name: 'sub',
      data: { type: 'workflow' },
    });
    await pause(child.id);
    await pause(parent.id);
    const stored = async (id: string) =>
      (await fileStore.getWorkflowRun(id))?.metadata.total_cost_usd;
    const operations = createWorkflowOperations({
      ...operationsDeps,
      store: fileStore,
      requestDetachedRunStop: noOwnerAnswers,
      isRunOwnedByThisProcess: () => false,
      probeRunOwner: async () => 'absent',
    });
    return { fileStore, parent, child, stored, operations };
  }

  test('abandon stores it for the run and its child', async () => {
    const { parent, child, stored, operations } = await pausedTree();
    await operations.abandonWorkflow(parent.id, operator);
    expect(await stored(parent.id)).toBeCloseTo(0.03, 9);
    expect(await stored(child.id)).toBe(0.02);
  });

  test('reset stores it, child included', async () => {
    const { parent, stored, operations } = await pausedTree();
    const { abandoned } = await operations.abandonResumableRunsForConversation('conv-1', operator);
    expect(abandoned).toBe(1);
    expect(await stored(parent.id)).toBeCloseTo(0.03, 9);
  });

  test('a run whose spend cannot be read is still abandoned, with an unknown total', async () => {
    const { fileStore, parent, operations } = await pausedTree();
    fileStore.listUsageHistories = async () => {
      throw new Error('disk gone');
    };
    const { cancelled, cascadeFailures } = await operations.abandonWorkflow(parent.id, operator);
    expect({ cancelled, cascadeFailures }).toEqual({ cancelled: true, cascadeFailures: 0 });
    const ended = await fileStore.getWorkflowRun(parent.id);
    expect(ended?.metadata.total_cost_usd).toBeUndefined();
    expect(ended?.metadata.total_tokens_unknown).toBe(true);
  });
});
