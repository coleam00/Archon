import {
  mockRunLiveOwnerClose,
  mockClaimDetachedRunProcessOwner,
  mockStartRunLiveOwner,
  createTestWorkflowHost,
  setMockDetachedStopRequested,
} from '../test-support/workflow-command-harness';

import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';

import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { executeResumedRun } from './workflow-run-owned';

describe('executeResumedRun — signal cleanup guard (#1123)', () => {
  let tempRoot: string;
  let consoleSpy: ReturnType<typeof spyOn>;
  let stderrSpy: ReturnType<typeof spyOn>;
  let exitSpy: ReturnType<typeof spyOn>;

  /** Stub discovery and the project of the failed run `resume` continues. */
  function setupWorkflowMocks(): void {
    const discoverMock = require('@archon/workflows/workflow-discovery')
      .discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverMock.mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'plan', description: 'Plan work' })],
      errors: [],
    });

    const codebaseDb = require('@archon/core/db/codebases');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-1',
      name: 'test-repo',
      default_cwd: '/test/path',
    });
  }

  /** Resume the failed run `run-dead` in this process. */
  function resume(): Promise<void> {
    return executeResumedRun(createTestWorkflowHost(), '/test/path', 'plan', 'hello', {
      continuationRun: makeContinuationRun({
        id: 'run-dead',
        working_path: tempRoot,
        workflow_name: 'plan',
        codebase_id: null,
        status: 'failed',
      }),
    });
  }

  /** The row the signal handler reads before it fails the run: running, under this claim. */
  function stubClaimedRun(): void {
    const workflowsDb = require('@archon/core/db/workflows');
    (workflowsDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-dead',
      status: 'running',
      metadata: {},
      working_path: null,
    });
  }

  /** Flush the cleanup handler's fire-and-forget promise chain. */
  async function settleCleanup(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  /** The SIGTERM listeners added since `baseline` (i.e. by the command under test). */
  function addedSigtermListeners(baseline: readonly unknown[]): Array<() => void> {
    return process.listeners('SIGTERM').filter(listener => !baseline.includes(listener)) as Array<
      () => void
    >;
  }

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'archon-cli-resume-signals-'));
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    stderrSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    // The cleanup chain ends in process.exit(1) — neuter it so invoking the
    // handler in-process doesn't kill the test runner.
    exitSpy = spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    setMockDetachedStopRequested(false);
    mockClaimDetachedRunProcessOwner.mockReset();
    mockClaimDetachedRunProcessOwner.mockImplementation(() => Promise.resolve(undefined));
    mockStartRunLiveOwner.mockClear();
    mockRunLiveOwnerClose.mockClear();

    const workflowsDb = require('@archon/core/db/workflows');
    (workflowsDb.failWorkflowRun as ReturnType<typeof mock>).mockClear();
    (workflowsDb.getActiveWorkflowRun as ReturnType<typeof mock>).mockClear();
    (workflowsDb.getWorkflowRun as ReturnType<typeof mock>).mockClear();
  });

  afterEach(async () => {
    consoleSpy.mockRestore();
    stderrSpy.mockRestore();
    exitSpy.mockRestore();
    delete process.env.ARCHON_DETACHED_RUN_OWNER;
    await removeTempTree(tempRoot);
  });

  it('removes SIGTERM/SIGINT handlers once executeWorkflow settles (no leak, no stacking)', async () => {
    const sigtermBaseline = process.listenerCount('SIGTERM');
    const sigintBaseline = process.listenerCount('SIGINT');

    let duringRunSigterm = 0;
    const { executeWorkflow } = require('@archon/workflows/executor');
    (executeWorkflow as ReturnType<typeof mock>).mockImplementation(async () => {
      duringRunSigterm = process.listenerCount('SIGTERM');
      return { success: true, workflowRunId: 'run-1' };
    });

    setupWorkflowMocks();
    await resume();
    expect(duringRunSigterm).toBe(sigtermBaseline + 1);
    expect(mockStartRunLiveOwner).toHaveBeenCalledWith('run-dead', {});
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBaseline);
    expect(process.listenerCount('SIGINT')).toBe(sigintBaseline);

    // A second invocation in the same process must not stack handlers either.
    setupWorkflowMocks();
    await resume();
    expect(duringRunSigterm).toBe(sigtermBaseline + 1);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBaseline);
    expect(process.listenerCount('SIGINT')).toBe(sigintBaseline);

    (executeWorkflow as ReturnType<typeof mock>).mockImplementation(() =>
      Promise.resolve({ success: true, workflowRunId: 'run-dead' })
    );
  });

  it('passes its claim to the failure writer when a gate wins before the signal', async () => {
    const workflowsDb = require('@archon/core/db/workflows');
    const sigtermBefore = process.listeners('SIGTERM');
    const { executeWorkflow } = require('@archon/workflows/executor');
    (executeWorkflow as ReturnType<typeof mock>).mockImplementationOnce(
      async (...args: Parameters<typeof import('@archon/workflows/executor').executeWorkflow>) => {
        args[7]?.onExecutionClaimed?.(null);
        stubClaimedRun();
        // The signal lands while the handler is still registered.
        const [handler] = addedSigtermListeners(sigtermBefore);
        expect(handler).toBeDefined();
        (workflowsDb.failWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
          failed: false,
        });
        handler();
        await settleCleanup();
        return { success: true, workflowRunId: 'run-1', paused: true };
      }
    );

    setupWorkflowMocks();
    await resume();

    expect(workflowsDb.failWorkflowRun).toHaveBeenCalledWith(
      'run-dead',
      'Process terminated (SIGTERM)',
      {
        exitReason: 'process_terminated',
        signal: 'SIGTERM',
        expectedExecutionClaim: null,
        usage: { rows: [] },
      }
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('still fails the run on a genuine mid-run interrupt (legacy behavior)', async () => {
    const workflowsDb = require('@archon/core/db/workflows');
    const shutdownOrder: string[] = [];
    mockRunLiveOwnerClose.mockImplementationOnce(async () => {
      shutdownOrder.push('owner-close');
    });
    exitSpy.mockImplementationOnce((() => {
      shutdownOrder.push('exit');
    }) as never);

    const sigtermBefore = process.listeners('SIGTERM');
    const { executeWorkflow } = require('@archon/workflows/executor');
    (executeWorkflow as ReturnType<typeof mock>).mockImplementationOnce(
      async (...args: Parameters<typeof import('@archon/workflows/executor').executeWorkflow>) => {
        args[7]?.onExecutionClaimed?.(null);
        stubClaimedRun();
        const [handler] = addedSigtermListeners(sigtermBefore);
        expect(handler).toBeDefined();
        handler();
        await settleCleanup();
        return { success: false, workflowRunId: 'run-1', error: 'interrupted' };
      }
    );

    setupWorkflowMocks();
    await expect(resume()).rejects.toThrow('Workflow failed');

    expect(workflowsDb.failWorkflowRun).toHaveBeenCalledWith(
      'run-dead',
      'Process terminated (SIGTERM)',
      {
        exitReason: 'process_terminated',
        signal: 'SIGTERM',
        expectedExecutionClaim: null,
        usage: { rows: [] },
      }
    );
    expect(shutdownOrder).toEqual(['owner-close', 'exit']);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('lets an exact-run cancel controller own the lifecycle transition', async () => {
    const workflowsDb = require('@archon/core/db/workflows');
    // The detached owner a resume starts (`archon workflow run --internal-resume-run`).
    process.env.ARCHON_DETACHED_RUN_OWNER = '1';

    const sigtermBefore = process.listeners('SIGTERM');
    const { executeWorkflow } = require('@archon/workflows/executor');
    let runReadsAtSignalTime = -1;
    let failureWritesAtSignalTime = -1;
    (executeWorkflow as ReturnType<typeof mock>).mockImplementationOnce(
      async (...args: Parameters<typeof import('@archon/workflows/executor').executeWorkflow>) => {
        args[7]?.onExecutionClaimed?.(null);
        setMockDetachedStopRequested(true);
        const readsBefore = (workflowsDb.getWorkflowRun as ReturnType<typeof mock>).mock.calls
          .length;
        const [handler] = addedSigtermListeners(sigtermBefore);
        expect(handler).toBeDefined();
        handler();
        await settleCleanup();
        runReadsAtSignalTime =
          (workflowsDb.getWorkflowRun as ReturnType<typeof mock>).mock.calls.length - readsBefore;
        failureWritesAtSignalTime = (workflowsDb.failWorkflowRun as ReturnType<typeof mock>).mock
          .calls.length;
        return { success: false, workflowRunId: 'run-dead', error: 'interrupted' };
      }
    );

    setupWorkflowMocks();
    await expect(resume()).rejects.toThrow('Workflow failed');

    expect(mockStartRunLiveOwner).toHaveBeenCalledWith('run-dead', {
      detachedProcessPid: process.pid,
    });
    expect(runReadsAtSignalTime).toBe(0);
    expect(failureWritesAtSignalTime).toBe(0);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockRunLiveOwnerClose).toHaveBeenCalledTimes(1);
  });

  it('starts nothing when the detached owner claim is refused', async () => {
    const message = 'does not own process group';
    process.env.ARCHON_DETACHED_RUN_OWNER = '1';
    mockClaimDetachedRunProcessOwner.mockRejectedValueOnce(new Error(message));

    await expect(resume()).rejects.toThrow(message);

    expect(mockStartRunLiveOwner).not.toHaveBeenCalled();
    expect(process.env.ARCHON_DETACHED_RUN_OWNER).toBeUndefined();
  });
});
