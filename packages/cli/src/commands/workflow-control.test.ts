/**
 * Tests for the control commands: resume, abandon, cancel, answer, approve, reject, respond.
 */
import {
  mockLogger,
  mockDetachedTargetStop,
  mockDetachedTargetRelease,
  mockReclaimContainerEnv,
  mockRequestDetachedRunStop,
  noOwnerAnswers,
  mockProbeRunOwner,
  mockDiscoverWorkflowsWithConfig,
  mockLookupWorkflowRun,
  mockCancelWorkflowRunCommand,
  spyOnJsonStdout,
  firstJsonPayload,
  createTestWorkflowHost,
} from '../test-support/workflow-command-harness';
import { describe, it, expect, beforeEach, afterAll, afterEach, spyOn, mock } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import {
  workflowResumeCommand,
  workflowAbandonCommand,
  workflowCancelCommand,
  workflowApproveCommand,
  workflowRejectCommand,
  workflowRespondCommand,
} from './workflow-control';
import { ResumeCheckoutReleasedError } from '@archon/workflows/store';

/** Each discovery call's path, and whether it judged an already admitted run. */
function discoveries(spy: ReturnType<typeof mock>): { cwd: unknown; admitted: boolean }[] {
  return spy.mock.calls.map(call => ({
    cwd: call[0],
    admitted: (call[4] as { admittedRun?: boolean } | undefined)?.admittedRun === true,
  }));
}

// A resume refuses a run whose checkout is gone, so the runs these suites resume point at a
// directory that exists.
const CHECKOUT = mkdtempSync(join(tmpdir(), 'archon-control-checkout-'));
afterAll(() => removeTempTree(CHECKOUT));

describe('write command --json output', () => {
  let consoleSpy: ReturnType<typeof spyOn>;
  let stdoutSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    stdoutSpy = spyOnJsonStdout();
    mockCancelWorkflowRunCommand.mockReset();
    mockCancelWorkflowRunCommand.mockResolvedValue({ cancelled: true });
    mockRequestDetachedRunStop.mockReset();
    mockRequestDetachedRunStop.mockImplementation(noOwnerAnswers);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    stdoutSpy.mockRestore();
  });

  it('JSON reports failure when abandonment loses cancellation', async () => {
    mockLookupWorkflowRun.mockResolvedValueOnce({
      id: 'run-1',
      workflow_name: 'test',
      conversation_id: 'conv',
      parent_conversation_id: null,
      codebase_id: null,
      status: 'running',
      outcome: null,
      completed_outcome: null,
      user_message: '',
      metadata: {},
      active_phase_started_at: null,
      started_at: new Date(),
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
      origin: null,
    });
    mockCancelWorkflowRunCommand.mockResolvedValueOnce({ cancelled: false });
    await workflowAbandonCommand(createTestWorkflowHost(), 'run-1', true);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: false,
      error: expect.stringContaining('changed before abandonment'),
    });
  });

  it('abandon --json emits a structured cancelled result', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-ab',
      workflow_name: 'implement',
      status: 'running',
      last_activity_at: new Date('2026-09-20T10:00:00.000Z'),
      parent_run_id: null,
      metadata: { execution_owner: { host: 'build-box', pid: 4242 } },
    });
    (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      cancelled: true,
    });

    await workflowAbandonCommand(createTestWorkflowHost(), 'run-ab', true);

    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
      ok: true,
      runId: 'run-ab',
      action: 'abandon',
      status: 'cancelled',
      workflowName: 'implement',
      owner: {
        outcome: 'no_owner_answered',
        thisHost: hostname(),
        recordedHost: 'build-box',
        recordedPid: 4242,
        recordedUid: null,
        lastActivityAt: '2026-09-20T10:00:00.000Z',
      },
      restartCommand: 'archon workflow run --supersedes run-ab',
    });
  });

  it('abandon --json reports the stopped live owner and cancelled status', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-ab',
      workflow_name: 'implement',
      status: 'running',
      parent_run_id: null,
      metadata: {},
    });
    (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      cancelled: true,
    });
    mockRequestDetachedRunStop.mockImplementationOnce(async () => ({
      pid: 42,
      stop: mockDetachedTargetStop,
      release: mockDetachedTargetRelease,
    }));

    expect(await workflowAbandonCommand(createTestWorkflowHost(), 'run-ab', true)).toBe(0);

    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toEqual({
      ok: true,
      runId: 'run-ab',
      action: 'abandon',
      status: 'cancelled',
      workflowName: 'implement',
      owner: { outcome: 'stopped', pid: 42 },
      restartCommand: 'archon workflow run --supersedes run-ab',
    });
  });

  it('abandon --json emits {ok:false} on a not-found run (never throws)', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(null);

    const exitCode = await workflowAbandonCommand(createTestWorkflowHost(), 'missing', true);

    expect(exitCode).toBe(1);
    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as {
      ok: boolean;
      error: string;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain('Workflow run not found');
  });

  it('approve --json records the decision and does NOT auto-resume', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const discovery = await import('@archon/workflows/workflow-discovery');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      origin: { conversationId: 'conv' },
      id: 'run-ap',
      workflow_name: 'implement',
      status: 'paused',
      working_path: CHECKOUT,
      codebase_id: 'cb',
      conversation_id: 'conv',
      user_message: 'go',
      metadata: { approval: { nodeId: 'gate', message: 'ok?' } },
    });
    const discoverSpy = discovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();

    await workflowApproveCommand(createTestWorkflowHost(), 'run-ap', 'lgtm', true);

    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      ok: true,
      runId: 'run-ap',
      action: 'approve',
      type: 'approval_gate',
      resumable: true,
    });
    // No inline resume → workflowRunCommand (whose first step is discovery) never ran
    expect(discoverSpy).not.toHaveBeenCalled();
  });

  it('reject --json reports cancelled + resumable correctly without auto-resume', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const discovery = await import('@archon/workflows/workflow-discovery');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      origin: { conversationId: 'conv' },
      id: 'run-rj',
      workflow_name: 'implement',
      status: 'paused',
      working_path: CHECKOUT,
      codebase_id: 'cb',
      conversation_id: 'conv',
      user_message: 'go',
      metadata: { approval: { nodeId: 'gate', message: 'ok?' } },
    });
    (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      cancelled: true,
    });
    const discoverSpy = discovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();

    await workflowRejectCommand(createTestWorkflowHost(), 'run-rj', 'nope', true);

    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as Record<string, unknown>;
    // No onRejectPrompt in approval metadata → run is cancelled, not resumable
    expect(parsed).toMatchObject({
      ok: true,
      runId: 'run-rj',
      action: 'reject',
      cancelled: true,
      resumable: false,
    });
    expect(discoverSpy).not.toHaveBeenCalled();
  });

  it('resume --json validates resumability without executing (executed:false)', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const discovery = await import('@archon/workflows/workflow-discovery');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-rs',
      workflow_name: 'implement',
      status: 'failed',
      working_path: CHECKOUT,
    });
    const discoverSpy = discovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();

    const exitCode = await workflowResumeCommand(createTestWorkflowHost(), 'run-rs', true);

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(firstJsonPayload(stdoutSpy)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      ok: true,
      runId: 'run-rs',
      action: 'resume',
      executed: false,
      status: 'failed',
    });
    expect(discoverSpy).not.toHaveBeenCalled();
  });

  it('resume --json exits nonzero with {ok:false} on a not-found run', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(null);

    const exitCode = await workflowResumeCommand(createTestWorkflowHost(), 'missing', true);

    expect(exitCode).toBe(1);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: false,
      action: 'resume',
    });
  });
});

describe('control commands on an unknown run', () => {
  it.each([
    ['resume', workflowResumeCommand],
    ['approve', workflowApproveCommand],
    ['abandon', workflowAbandonCommand],
    ['reject', workflowRejectCommand],
  ] as const)('%s throws when the run is not found', async (_, command) => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(null);
    await expect(command(createTestWorkflowHost(), 'missing-id')).rejects.toThrow(
      'Workflow run not found: missing-id'
    );
  });
});

describe('workflowResumeCommand', () => {
  const trackTempRoot = trackTempRoots();
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    mockLogger.error.mockClear();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it('should throw when run is not resumable', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-1',
      workflow_name: 'test',
      status: 'completed',
    });

    await expect(workflowResumeCommand(createTestWorkflowHost(), 'run-1')).rejects.toThrow(
      "Cannot resume run with status 'completed'"
    );
  });

  it('refuses a run with no working path, naming the command that starts it again', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-no-path',
      workflow_name: 'implement',
      status: 'failed',
      working_path: null,
      parent_run_id: null,
      metadata: {},
    });

    await expect(workflowResumeCommand(createTestWorkflowHost(), 'run-no-path')).rejects.toThrow(
      'Start it again with: archon workflow run --supersedes run-no-path'
    );
  });

  it('refuses a cancelled run, naming the command that starts it again', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const cancelled = {
      id: 'run-gone',
      workflow_name: 'implement',
      status: 'cancelled',
      parent_run_id: null,
      metadata: {},
    };
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(cancelled);

    await expect(workflowResumeCommand(createTestWorkflowHost(), 'run-gone')).rejects.toThrow(
      'with: archon workflow run --supersedes run-gone'
    );

    const stdoutSpy = spyOnJsonStdout();
    try {
      (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(cancelled);
      expect(await workflowResumeCommand(createTestWorkflowHost(), 'run-gone', true)).toBe(1);
      expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
        ok: false,
        action: 'resume',
        restartCommand: 'archon workflow run --supersedes run-gone',
      });
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it.each([
    ['a top-level run', null, 'run-top'],
    ['a sub-run', 'run-parent', 'run-parent'],
  ] as const)(
    'resume --json of %s whose checkout was released refuses, carrying the restart its text names',
    async (_, parent, restarted) => {
      const workflowDb = await import('@archon/core/db/workflows');
      const runId = parent === null ? 'run-top' : 'run-child';
      (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
        id: runId,
        workflow_name: 'implement',
        status: 'failed',
        working_path: '/tmp/test-worktree',
        parent_run_id: parent,
        metadata: {},
      });
      const host = createTestWorkflowHost();
      host.deps.store.readCheckoutRefusal = async id =>
        new ResumeCheckoutReleasedError(id, 'failed', true, parent);
      const stdoutSpy = spyOnJsonStdout();
      try {
        expect(await workflowResumeCommand(host, runId, true)).toBe(1);
        const json = JSON.parse(firstJsonPayload(stdoutSpy)) as Record<string, unknown>;
        const command = `archon workflow run --supersedes ${restarted}`;
        expect(json).toMatchObject({ ok: false, action: 'resume', restartCommand: command });
        expect(json.error).toContain(command);
        // A sub-run restarted alone runs outside its parent: it is never offered its own.
        expect(json.error).not.toContain('--supersedes run-child');
      } finally {
        stdoutSpy.mockRestore();
      }
    }
  );

  it('forwards the codebase recorded on the run to the resumed run', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const runOwned = await import('./workflow-run-owned');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-1',
      workflow_name: 'implement',
      status: 'failed',
      user_message: 'add auth',
      working_path: CHECKOUT,
      codebase_id: 'cb-existing',
    });
    (codebaseDb.getCodebase as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-existing',
      name: 'owner/repo',
      default_cwd: '/path/to/main-checkout',
    });
    const runSpy = spyOn(runOwned, 'workflowRunCommand').mockResolvedValueOnce(undefined);
    try {
      await workflowResumeCommand(createTestWorkflowHost(), 'run-1');
      expect(runSpy.mock.calls[0]?.[4]).toMatchObject({ resume: true, codebaseId: 'cb-existing' });
    } finally {
      runSpy.mockRestore();
    }
  });

  it('fails loudly when getCodebase throws during resume', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const workflowDiscovery = await import('@archon/workflows/workflow-discovery');

    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-err',
      workflow_name: 'implement',
      status: 'failed',
      user_message: 'add auth',
      working_path: CHECKOUT,
      codebase_id: 'cb-bad',
    });

    // getCodebase throws — simulates DB hiccup
    (codebaseDb.getCodebase as ReturnType<typeof mock>).mockRejectedValueOnce(
      new Error('connection refused')
    );

    const discoverSpy = workflowDiscovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();

    await expect(workflowResumeCommand(createTestWorkflowHost(), 'run-err')).rejects.toThrow(
      "Failed to load codebase 'cb-bad' for workflow run 'run-err'"
    );

    expect(discoveries(discoverSpy).map(call => call.cwd)).not.toContain(CHECKOUT);
  });

  it('fails loudly when codebase row is missing during resume', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const workflowDiscovery = await import('@archon/workflows/workflow-discovery');

    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-missing-codebase',
      workflow_name: 'implement',
      status: 'failed',
      user_message: 'add auth',
      working_path: CHECKOUT,
      codebase_id: 'cb-missing',
    });
    (codebaseDb.getCodebase as ReturnType<typeof mock>).mockResolvedValueOnce(null);

    const discoverSpy = workflowDiscovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();

    await expect(
      workflowResumeCommand(createTestWorkflowHost(), 'run-missing-codebase')
    ).rejects.toThrow("references codebase 'cb-missing', but that codebase no longer exists");
    expect(discoveries(discoverSpy).map(call => call.cwd)).not.toContain(CHECKOUT);
  });

  it('should discover workflows from codebase.default_cwd, not working_path', async () => {
    // Regression test for #1663: when working_path is a worktree or workspace
    // clone that lacks the user's local workflow YAML, discovery must fall back
    // to codebase.default_cwd so the file is still found.
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const workflowDiscovery = await import('@archon/workflows/workflow-discovery');

    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-1663',
      workflow_name: 'my-approval-workflow',
      status: 'failed',
      user_message: 'go',
      working_path: trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-worktree-without-yaml-'))),
      codebase_id: 'cb-with-yaml',
    });

    (codebaseDb.getCodebase as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-with-yaml',
      name: 'owner/repo',
      default_cwd: '/users/me/source-repo-with-yaml',
    });

    const discoverSpy = workflowDiscovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();
    discoverSpy.mockResolvedValueOnce({ workflows: [], errors: [] });

    try {
      await workflowResumeCommand(createTestWorkflowHost(), 'run-1663');
    } catch {
      // downstream failure is acceptable — we only need to assert the discovery cwd
    }

    // A continuation takes no new capture, so discovery still reads the codebase source
    // path directly — #1663's guarantee, unchanged.
    expect(discoveries(discoverSpy)).toContainEqual({
      cwd: '/users/me/source-repo-with-yaml',
      admitted: true,
    });
  });

  it('should fall back to working_path for discovery when codebase_id is missing', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const workflowDiscovery = await import('@archon/workflows/workflow-discovery');

    const worktree = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-old-worktree-')));
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-no-codebase',
      workflow_name: 'legacy',
      status: 'failed',
      user_message: 'go',
      working_path: worktree,
      codebase_id: null,
    });

    const discoverSpy = workflowDiscovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();
    discoverSpy.mockResolvedValueOnce({ workflows: [], errors: [] });

    try {
      await workflowResumeCommand(createTestWorkflowHost(), 'run-no-codebase');
    } catch {
      // downstream failure is acceptable
    }

    // No codebase → falls back to working_path (preserves existing behavior)
    expect(discoveries(discoverSpy)).toContainEqual({ cwd: worktree, admitted: true });
  });

  it('resolves a resumed worktree through its Git-proven source checkout (#2127)', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const git = await import('@archon/git');
    const { registerRepository } = await import('@archon/core');
    const worktree = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-resume-2127-')));
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-2127',
      workflow_name: 'implement',
      status: 'failed',
      user_message: 'go',
      working_path: worktree,
      codebase_id: null,
    });
    mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'implement' })],
      errors: [],
    });
    (git.findRepoRoot as ReturnType<typeof mock>).mockResolvedValueOnce(worktree);
    (git.getCanonicalRepoPath as ReturnType<typeof mock>).mockResolvedValueOnce('/registered/root');
    const exact = codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>;
    exact.mockImplementation(async (path: string) =>
      path === '/registered/root'
        ? { id: 'cb-registered', name: 'coleam00/Archon', default_cwd: path, kind: 'repo' }
        : null
    );
    (codebaseDb.findCodebaseByPathPrefix as ReturnType<typeof mock>).mockClear();
    (registerRepository as ReturnType<typeof mock>).mockClear();
    try {
      await workflowResumeCommand(createTestWorkflowHost(), 'run-2127').catch(() => {
        // Only the codebase resolution is under test; what runs after it is not.
      });
      expect(exact).toHaveBeenCalledWith('/registered/root');
      expect(codebaseDb.findCodebaseByPathPrefix).toHaveBeenCalledWith(worktree);
      expect(registerRepository).not.toHaveBeenCalled();
    } finally {
      exact.mockReset().mockResolvedValue(null);
    }
  });

  // Cleanup removes a failed run's worktree once its outcome is settled (#4090). Codebase
  // resolution on the missing path used to fail first, as "Database lookup failed".
  it('refuses a run whose worktree is gone before resolving its codebase (#4090)', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const git = await import('@archon/git');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-4090',
      workflow_name: 'implement',
      status: 'failed',
      user_message: 'go',
      working_path: join(tmpdir(), 'archon-removed-worktree-4090'),
      codebase_id: null,
    });
    const findRepoRoot = git.findRepoRoot as ReturnType<typeof mock>;
    findRepoRoot.mockClear();

    await expect(workflowResumeCommand(createTestWorkflowHost(), 'run-4090')).rejects.toThrow(
      'its working path no longer exists'
    );
    expect(findRepoRoot).not.toHaveBeenCalled();
  });
});

describe('workflowApproveCommand', () => {
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    mockLogger.error.mockClear();
    // Earlier suites can leave queued run lookups behind; each test queues its own.
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockReset();
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue(null);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  // #3488: the refusal core throws names no command, so the CLI adds its own spelling
  // on both of its error surfaces — propagation (human) and the --json envelope.
  it('sends a blocked parent to its sub-run item on both error surfaces', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const blockedParent = {
      id: 'run-blocked',
      workflow_name: 'implement',
      status: 'paused',
      user_message: 'add auth',
      working_path: CHECKOUT,
      codebase_id: 'cb-existing',
      metadata: {
        approval: {
          nodeId: 'sub',
          message: 'blocked',
          type: 'child_workflow',
          childRunId: 'child-42',
        },
      },
    };

    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(blockedParent);
    await expect(workflowApproveCommand(createTestWorkflowHost(), 'run-blocked')).rejects.toThrow(
      'What it needs, and how to answer it: `archon workflow attention child-42`'
    );

    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(blockedParent);
    const stdoutSpy = spyOnJsonStdout();
    try {
      await workflowApproveCommand(createTestWorkflowHost(), 'run-blocked', undefined, true);
      const payload = JSON.parse(firstJsonPayload(stdoutSpy)) as { ok: boolean; error: string };
      expect(payload.ok).toBe(false);
      expect(payload.error).toContain('archon workflow attention child-42');
      expect(payload.error).not.toMatch(/approve|reject|respond/);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  // Approve and reject continue through one helper, so approve stands for both.
  it('auto-resume forwards the codebase and platform conversation recorded on the run', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const conversationsDb = await import('@archon/core/db/conversations');
    const core = await import('@archon/core');
    const runOwned = await import('./workflow-run-owned');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      origin: { conversationId: 'db-uuid-original' },
      id: 'run-approve-1',
      workflow_name: 'implement',
      status: 'paused',
      user_message: 'add auth',
      working_path: CHECKOUT,
      codebase_id: 'cb-existing',
      conversation_id: 'db-uuid-original',
      metadata: { approval: { nodeId: 'review-node', message: 'Approve?' } },
    });
    (conversationsDb.getConversationById as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'db-uuid-original',
      platform_type: 'cli',
      platform_conversation_id: 'cli-original-123',
    });
    (core.createWorkflowStore as ReturnType<typeof mock>).mockReturnValueOnce({
      createWorkflowEvent: mock(() => Promise.resolve()),
    });
    (codebaseDb.getCodebase as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-existing',
      name: 'owner/repo',
      default_cwd: '/path/to/main-checkout',
    });
    const runSpy = spyOn(runOwned, 'workflowRunCommand').mockResolvedValueOnce(undefined);
    try {
      await workflowApproveCommand(createTestWorkflowHost(), 'run-approve-1');
      expect(runSpy.mock.calls[0]?.[4]).toMatchObject({
        resume: true,
        codebaseId: 'cb-existing',
        conversationId: 'cli-original-123',
      });
    } finally {
      runSpy.mockRestore();
    }
  });

  it('fails with recorded-approval recovery when getCodebase throws during approve auto-resume', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const workflowDiscovery = await import('@archon/workflows/workflow-discovery');
    const core = await import('@archon/core');

    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-approve-codebase-error',
      workflow_name: 'implement',
      status: 'paused',
      user_message: 'add auth',
      working_path: CHECKOUT,
      codebase_id: 'cb-bad',
      metadata: { approval: { type: 'approval', nodeId: 'review-node', message: 'Approve?' } },
    });
    (workflowDb.updateWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(undefined);
    (core.createWorkflowStore as ReturnType<typeof mock>).mockReturnValueOnce({
      createWorkflowEvent: mock(() => Promise.resolve()),
    });
    const getCodebaseMock = codebaseDb.getCodebase as ReturnType<typeof mock>;
    getCodebaseMock.mockReset();
    getCodebaseMock.mockRejectedValueOnce(new Error('database offline'));

    const discoverSpy = workflowDiscovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();

    await expect(
      workflowApproveCommand(createTestWorkflowHost(), 'run-approve-codebase-error')
    ).rejects.toThrow(
      "The approval was recorded. Run 'archon workflow resume run-approve-codebase-error' to retry."
    );
    expect(discoveries(discoverSpy).map(call => call.cwd)).not.toContain(CHECKOUT);
  });

  it('should discover workflows from codebase.default_cwd, not working_path', async () => {
    // Regression test for #1663: auto-resume after approve must look up the
    // workflow YAML in the source repo (codebase.default_cwd), not the
    // worktree/workspace working_path that may lack the file.
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const workflowDiscovery = await import('@archon/workflows/workflow-discovery');
    const core = await import('@archon/core');

    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-approve-1663',
      workflow_name: 'my-approval-workflow',
      status: 'paused',
      user_message: 'go',
      working_path: CHECKOUT,
      codebase_id: 'cb-with-yaml',
      metadata: { approval: { nodeId: 'gate', message: 'Approve?' } },
    });

    (core.createWorkflowStore as ReturnType<typeof mock>).mockReturnValueOnce({
      createWorkflowEvent: mock(() => Promise.resolve()),
    });

    (codebaseDb.getCodebase as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-with-yaml',
      name: 'owner/repo',
      default_cwd: '/users/me/source-repo-with-yaml',
    });

    const discoverSpy = workflowDiscovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();
    discoverSpy.mockResolvedValueOnce({ workflows: [], errors: [] });

    try {
      await workflowApproveCommand(createTestWorkflowHost(), 'run-approve-1663');
    } catch {
      // downstream failure is acceptable
    }

    expect(discoveries(discoverSpy).map(call => call.cwd)).toContain(
      '/users/me/source-repo-with-yaml'
    );
  });
});

describe('workflowAbandonCommand', () => {
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    mockRequestDetachedRunStop.mockReset();
    mockRequestDetachedRunStop.mockImplementation(noOwnerAnswers);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it('should throw when run is not abandonable', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-1',
      workflow_name: 'test',
      status: 'completed',
    });

    await expect(workflowAbandonCommand(createTestWorkflowHost(), 'run-1')).rejects.toThrow(
      "Cannot abandon run with status 'completed'"
    );
  });

  for (const json of [false, true]) {
    it(`reports container reclaim failure in ${json ? 'JSON' : 'text'} output`, async () => {
      const workflowDb = await import('@archon/core/db/workflows');
      (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
        id: 'run-1',
        workflow_name: 'implement',
        status: 'paused',
        metadata: { isolation: 'container', isolation_env_id: 'env-a' },
      });
      (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
        cancelled: true,
      });
      mockReclaimContainerEnv.mockRejectedValueOnce(new Error('docker down'));
      const stdout = spyOnJsonStdout();
      try {
        await workflowAbandonCommand(createTestWorkflowHost(), 'run-1', json);
        const output = json
          ? stdout.mock.calls.map((call: unknown[]) => String(call[0])).join('')
          : consoleSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
        expect(output).toContain('Could not reclaim container environment env-a');
        expect(output).toContain('resources may remain allocated');
        if (json) expect(JSON.parse(output).cleanupWarnings).toHaveLength(1);
      } finally {
        stdout.mockRestore();
      }
    });
  }

  it('stops a live owner before recording cancelled and says so', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const order: string[] = [];
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-1',
      workflow_name: 'implement',
      status: 'running',
    });
    (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockReset();
    (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockImplementation(async () => {
      order.push('cancel-state');
      return { cancelled: true };
    });
    mockRequestDetachedRunStop.mockImplementationOnce(async () => ({
      pid: 42,
      stop: async () => {
        order.push('terminate');
        return { warnings: [] };
      },
      release: mockDetachedTargetRelease,
    }));

    await workflowAbandonCommand(createTestWorkflowHost(), 'run-1');

    expect(order).toEqual(['terminate', 'cancel-state']);
    expect(consoleSpy).toHaveBeenCalledWith("Stopped the run's live owner process (pid 42) first.");
    expect(consoleSpy).toHaveBeenCalledWith('Abandoned workflow run: run-1');
  });

  it('prints the recorded owner facts when no owner answers', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-1',
      workflow_name: 'implement',
      status: 'running',
      last_activity_at: new Date('2026-09-20T10:00:00.000Z'),
      metadata: { execution_owner: { host: 'build-box', pid: 4242 } },
    });
    (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      cancelled: true,
    });

    await workflowAbandonCommand(createTestWorkflowHost(), 'run-1');

    const printed = (consoleSpy.mock.calls as unknown[][]).map(call => String(call[0]));
    expect(printed).toContain('Recorded owner: host build-box, pid 4242.');
    expect(printed).toContain('Last activity: 2026-09-20T10:00:00.000Z.');
    expect(printed.some(line => line.startsWith('The recorded owner is on another host'))).toBe(
      true
    );
    // The facts come before the cancellation line.
    expect(printed.indexOf('Recorded owner: host build-box, pid 4242.')).toBeLessThan(
      printed.indexOf('Abandoned workflow run: run-1')
    );
  });

  it('fails with the reason and leaves the run when the owner cannot be stopped', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-1',
      workflow_name: 'implement',
      status: 'running',
    });
    (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockClear();
    mockRequestDetachedRunStop.mockImplementationOnce(async () => ({
      pid: 42,
      stop: () => Promise.reject(new Error('process still exists')),
      release: mockDetachedTargetRelease,
    }));

    await expect(workflowAbandonCommand(createTestWorkflowHost(), 'run-1')).rejects.toThrow(
      'Could not stop the live owner of run run-1 (pid 42): process still exists. The run was not changed.'
    );
    expect(workflowDb.cancelWorkflowRun).not.toHaveBeenCalled();
  });
});

describe('workflowCancelCommand', () => {
  const runId = '12345678-1234-1234-1234-123456789abc';
  let consoleSpy: ReturnType<typeof spyOn>;
  let stdoutSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    stdoutSpy = spyOnJsonStdout();
    mockRequestDetachedRunStop.mockReset();
    mockRequestDetachedRunStop.mockResolvedValue({
      pid: 4242,
      stop: mockDetachedTargetStop,
      release: mockDetachedTargetRelease,
    });
    mockDetachedTargetStop.mockReset();
    mockDetachedTargetStop.mockResolvedValue({ warnings: [] });
    mockDetachedTargetRelease.mockClear();
    mockReclaimContainerEnv.mockReset();
    mockReclaimContainerEnv.mockResolvedValue();

    const workflowDb = require('@archon/core/db/workflows');
    const isolationDb = require('@archon/core/db/isolation-environments');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockReset();
    (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockReset();
    (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
      cancelled: true,
    });
    (workflowDb.findChildRuns as ReturnType<typeof mock>).mockReset();
    (workflowDb.findChildRuns as ReturnType<typeof mock>).mockResolvedValue([]);
    (isolationDb.getById as ReturnType<typeof mock>).mockReset();
    (isolationDb.getById as ReturnType<typeof mock>).mockResolvedValue(null);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    stdoutSpy.mockRestore();
  });

  it('stops the live process tree before recording cancellation', async () => {
    const workflowDb = require('@archon/core/db/workflows');
    const order: string[] = [];
    const row = { id: runId, workflow_name: 'implement', status: 'running' };
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue(row);
    mockRequestDetachedRunStop.mockImplementation(async () => {
      order.push('owner');
      return {
        pid: 4242,
        stop: async () => {
          order.push('terminate');
          return { warnings: [] };
        },
        release: mockDetachedTargetRelease,
      };
    });
    (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockImplementation(async () => {
      order.push('cancel-state');
      return { cancelled: true };
    });

    await workflowCancelCommand(createTestWorkflowHost(), runId);

    expect(order).toEqual(['owner', 'terminate', 'cancel-state']);
    expect(consoleSpy).toHaveBeenCalledWith('Run owner stopped before run state was changed.');
  });

  it('leaves run state unchanged when no live detached owner answers', async () => {
    const workflowDb = require('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
      id: runId,
      workflow_name: 'implement',
      status: 'running',
    });
    mockRequestDetachedRunStop.mockRejectedValue(
      new Error('No live detached owner; run unchanged')
    );

    const exitCode = await workflowCancelCommand(createTestWorkflowHost(), runId, true);

    expect(exitCode).toBe(1);
    expect(mockDetachedTargetStop).not.toHaveBeenCalled();
    expect(workflowDb.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: false,
      runId,
      action: 'cancel',
      error: 'No live detached owner; run unchanged',
    });
  });

  it('leaves run state unchanged when process-tree termination fails', async () => {
    const workflowDb = require('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
      id: runId,
      workflow_name: 'implement',
      status: 'running',
    });
    mockDetachedTargetStop.mockRejectedValue(new Error('process still exists'));

    const exitCode = await workflowCancelCommand(createTestWorkflowHost(), runId, true);

    expect(exitCode).toBe(1);

    expect(workflowDb.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: false,
      action: 'cancel',
      error: expect.stringContaining('(pid 4242): process still exists. The run was not changed.'),
    });
  });

  it('confirms container teardown before recording cancellation', async () => {
    const workflowDb = require('@archon/core/db/workflows');
    const isolationDb = require('@archon/core/db/isolation-environments');
    const order: string[] = [];
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
      id: runId,
      workflow_name: 'implement',
      status: 'running',
      metadata: { isolation: 'container', isolation_env_id: 'container-env-1' },
    });
    (isolationDb.getById as ReturnType<typeof mock>).mockResolvedValue({
      id: 'container-env-1',
      provider: 'container',
    });
    mockDetachedTargetStop.mockImplementation(async () => {
      order.push('terminate-owner');
      return { warnings: [] };
    });
    mockReclaimContainerEnv.mockImplementation(async (): Promise<void> => {
      order.push('reclaim-container');
    });
    (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockImplementation(
      async (): Promise<{ cancelled: boolean }> => {
        order.push('cancel-state');
        return { cancelled: true };
      }
    );

    await workflowCancelCommand(createTestWorkflowHost(), runId, true);

    expect(order).toEqual([
      'terminate-owner',
      'reclaim-container',
      'cancel-state',
      'reclaim-container',
    ]);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: true,
      processStopped: true,
      status: 'cancelled',
    });
  });

  it('leaves state unchanged when container teardown cannot be confirmed', async () => {
    const workflowDb = require('@archon/core/db/workflows');
    const isolationDb = require('@archon/core/db/isolation-environments');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
      id: runId,
      workflow_name: 'implement',
      status: 'running',
      metadata: { isolation: 'container', isolation_env_id: 'container-env-1' },
    });
    (isolationDb.getById as ReturnType<typeof mock>).mockResolvedValue({
      id: 'container-env-1',
      provider: 'container',
    });
    mockReclaimContainerEnv.mockRejectedValue(new Error('docker daemon unavailable'));

    await workflowCancelCommand(createTestWorkflowHost(), runId, true);

    expect(workflowDb.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: false,
      action: 'cancel',
      error: expect.stringContaining(
        'isolation container could not be confirmed stopped. Run state was not changed'
      ),
    });
  });

  it('does not stop the owner when container tracking is unavailable', async () => {
    const workflowDb = require('@archon/core/db/workflows');
    const isolationDb = require('@archon/core/db/isolation-environments');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
      id: runId,
      workflow_name: 'implement',
      status: 'running',
      metadata: { isolation: 'container', isolation_env_id: 'missing-env' },
    });
    (isolationDb.getById as ReturnType<typeof mock>).mockResolvedValue(null);

    await workflowCancelCommand(createTestWorkflowHost(), runId, true);

    expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
    expect(workflowDb.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: false,
      action: 'cancel',
      error: expect.stringContaining('Cannot confirm the isolation container'),
    });
  });

  it('does not stop the owner when a container run has no tracking ID', async () => {
    const workflowDb = require('@archon/core/db/workflows');
    const isolationDb = require('@archon/core/db/isolation-environments');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
      id: runId,
      workflow_name: 'implement',
      status: 'running',
      metadata: { isolation: 'container' },
    });

    await workflowCancelCommand(createTestWorkflowHost(), runId, true);

    expect(isolationDb.getById).not.toHaveBeenCalled();
    expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
    expect(workflowDb.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: false,
      action: 'cancel',
      error: expect.stringContaining('container tracking ID is missing'),
    });
  });

  it('does not report cancellation when the state transition loses a race', async () => {
    const workflowDb = require('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>)
      .mockResolvedValueOnce({
        id: runId,
        workflow_name: 'implement',
        status: 'running',
      })
      .mockResolvedValueOnce({
        id: runId,
        workflow_name: 'implement',
        status: 'completed',
      });
    (workflowDb.cancelWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
      cancelled: false,
    });

    await workflowCancelCommand(createTestWorkflowHost(), runId, true);

    expect(mockDetachedTargetStop).toHaveBeenCalledTimes(1);
    expect(JSON.parse(firstJsonPayload(stdoutSpy))).toMatchObject({
      ok: false,
      action: 'cancel',
      error: expect.stringContaining(
        'The run status is completed; it was not reported as cancelled'
      ),
    });
  });

  it('refuses a non-running run without contacting a process owner', async () => {
    const workflowDb = require('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
      id: runId,
      workflow_name: 'implement',
      status: 'cancelled',
    });

    await expect(workflowCancelCommand(createTestWorkflowHost(), runId)).rejects.toThrow(
      "Cannot cancel run with status 'cancelled'"
    );
    expect(mockRequestDetachedRunStop).not.toHaveBeenCalled();
    expect(workflowDb.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it('points at abandon, with the recorded owner facts, when no owner answers', async () => {
    const workflowDb = require('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
      id: runId,
      workflow_name: 'implement',
      status: 'running',
      last_activity_at: null,
      metadata: { execution_owner: { host: 'build-box', pid: 4242 } },
    });
    mockRequestDetachedRunStop.mockImplementation(noOwnerAnswers);

    await workflowCancelCommand(createTestWorkflowHost(), runId, true);

    expect(workflowDb.cancelWorkflowRun).not.toHaveBeenCalled();
    const { error } = JSON.parse(firstJsonPayload(stdoutSpy)) as { error: string };
    expect(error).toContain('Recorded owner: host build-box, pid 4242.');
    expect(error).toContain(`Abandon it: archon workflow abandon ${runId}`);
  });

  it.each([true, false])(
    'cooperative sub-run cancellation preserves warnings (json=%s)',
    async json => {
      const workflowDb = require('@archon/core/db/workflows');
      (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue({
        id: runId,
        workflow_name: 'implement',
        status: 'running',
        parent_run_id: 'root-run',
      });
      (workflowDb.getRunAncestry as ReturnType<typeof mock>).mockResolvedValueOnce([
        { id: 'root-run', status: 'running', parent_run_id: null },
      ]);
      mockRequestDetachedRunStop.mockImplementation(noOwnerAnswers);
      mockProbeRunOwner.mockResolvedValueOnce('answers');

      await workflowCancelCommand(createTestWorkflowHost(), runId, json);

      expect(mockRequestDetachedRunStop).toHaveBeenCalledWith(runId);
      expect(mockProbeRunOwner).toHaveBeenCalledWith('root-run');
      // Cooperative cancellation reports possible host-command leftovers only on POSIX hosts.
      const posixHost = process.platform !== 'win32';
      if (json) {
        const payload = JSON.parse(firstJsonPayload(stdoutSpy)) as Record<string, unknown>;
        expect(payload).toMatchObject({ ok: true, status: 'cancelled', processStopped: false });
        expect(payload.cleanupWarnings).toEqual(
          posixHost ? [expect.stringContaining('untracked background work')] : undefined
        );
      } else {
        expect(consoleSpy.mock.calls.flat().join(' ').includes('untracked background work')).toBe(
          posixHost
        );
      }
    }
  );
});

describe('workflowRejectCommand', () => {
  const trackTempRoot = trackTempRoots();
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    mockLogger.error.mockClear();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it('should throw when run is not paused', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-1',
      workflow_name: 'my-wf',
      status: 'running',
      metadata: {},
    });

    await expect(workflowRejectCommand(createTestWorkflowHost(), 'run-1')).rejects.toThrow(
      'Cannot reject run'
    );
  });

  for (const json of [false, true]) {
    it(`reports a failed container reclaim after a cancelling reject in ${json ? 'JSON' : 'text'} output`, async () => {
      const workflowDb = await import('@archon/core/db/workflows');
      (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
        id: 'run-plain',
        workflow_name: 'plain-wf',
        status: 'paused',
        working_path: CHECKOUT,
        metadata: {
          approval: { type: 'approval', nodeId: 'gate', message: 'Approve?' },
          isolation: 'container',
          isolation_env_id: 'env-a',
          execution_owner: { host: hostname(), pid: process.pid, uid: process.getuid?.() },
        },
      });
      mockReclaimContainerEnv.mockRejectedValueOnce(new Error('docker down'));
      const stdout = spyOnJsonStdout();
      try {
        await workflowRejectCommand(createTestWorkflowHost(), 'run-plain', 'not good', json);
        const output = json
          ? stdout.mock.calls.map((call: unknown[]) => String(call[0])).join('')
          : consoleSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
        expect(output).toContain('Could not reclaim container environment env-a');
        if (json) {
          expect(JSON.parse(output)).toMatchObject({ ok: true, cancelled: true });
          expect(JSON.parse(output).cleanupWarnings).toHaveLength(1);
        } else {
          expect(output).toContain('Rejected and cancelled: plain-wf');
        }
      } finally {
        stdout.mockRestore();
      }
    });
  }

  it('rejecting with no reason records "Rejected" as the structured output text (#2740)', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const jsonStdoutSpy = spyOnJsonStdout();

    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-new-mode-json',
      workflow_name: 'new-mode-wf',
      status: 'paused',
      user_message: 'build it',
      working_path: CHECKOUT,
      codebase_id: null,
      metadata: {
        approval: {
          type: 'approval',
          nodeId: 'gate',
          message: 'Approve?',
          decisions: [{ id: 'approve' }, { id: 'reject' }],
          decisionsAuthored: true,
        },
      },
    });

    await workflowRejectCommand(createTestWorkflowHost(), 'run-new-mode-json', undefined, true);

    const structuredOutput = { decision: 'reject', text: 'Rejected' };
    expect(workflowDb.resolveApprovalGate).toHaveBeenCalledWith(
      'run-new-mode-json',
      expect.objectContaining({
        approval: expect.objectContaining({ resolved: 'rejected' }),
      }),
      expect.arrayContaining([
        expect.objectContaining({
          event_type: 'node_completed',
          step_name: 'gate',
          data: expect.objectContaining({ structured_output: structuredOutput }),
        }),
      ]),
      undefined
    );
    const parsed = JSON.parse(firstJsonPayload(jsonStdoutSpy)) as Record<string, unknown>;
    expect(parsed).toMatchObject({ ok: true, runId: 'run-new-mode-json', action: 'reject' });
    jsonStdoutSpy.mockRestore();
  });

  it('throws when on_reject configured but working_path is null', async () => {
    const workflowDb = await import('@archon/core/db/workflows');

    const runData = {
      id: 'run-no-path',
      workflow_name: 'my-wf',
      status: 'paused',
      user_message: 'build it',
      working_path: null,
      codebase_id: null,
      metadata: {
        approval: {
          type: 'approval',
          nodeId: 'gate',
          message: 'Approve?',
          onRejectPrompt: 'Fix: $REJECTION_REASON',
          onRejectMaxAttempts: 3,
        },
        rejection_count: 0,
      },
    };
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(runData);
    (workflowDb.updateWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(undefined);

    await expect(
      workflowRejectCommand(createTestWorkflowHost(), 'run-no-path', 'bad')
    ).rejects.toThrow('no working path');
  });

  it('fails with recorded-rejection recovery when codebase row is missing during reject auto-resume', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const codebaseDb = await import('@archon/core/db/codebases');
    const workflowDiscovery = await import('@archon/workflows/workflow-discovery');

    const runData = {
      id: 'run-reject-missing-codebase',
      workflow_name: 'my-approval-workflow',
      status: 'paused',
      user_message: 'go',
      working_path: CHECKOUT,
      codebase_id: 'cb-missing',
      metadata: {
        approval: {
          type: 'approval',
          nodeId: 'gate',
          message: 'Approve?',
          onRejectPrompt: 'Fix: $REJECTION_REASON',
          onRejectMaxAttempts: 3,
        },
        rejection_count: 0,
      },
    };
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(runData);
    (workflowDb.updateWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(undefined);
    const getCodebaseMock = codebaseDb.getCodebase as ReturnType<typeof mock>;
    getCodebaseMock.mockReset();
    getCodebaseMock.mockResolvedValueOnce(null);

    const discoverSpy = workflowDiscovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();

    await expect(
      workflowRejectCommand(createTestWorkflowHost(), 'run-reject-missing-codebase', 'needs work')
    ).rejects.toThrow(
      "The rejection was recorded. Run 'archon workflow resume run-reject-missing-codebase' to retry."
    );
    expect(discoveries(discoverSpy).map(call => call.cwd)).not.toContain(CHECKOUT);
  });

  it('should fall back to working_path for discovery on reject when codebase_id is missing', async () => {
    const worktree = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-old-worktree-')));
    const workflowDb = await import('@archon/core/db/workflows');
    const workflowDiscovery = await import('@archon/workflows/workflow-discovery');

    const runData = {
      id: 'run-reject-no-codebase',
      workflow_name: 'legacy',
      status: 'paused',
      user_message: 'go',
      working_path: worktree,
      codebase_id: null,
      metadata: {
        approval: {
          type: 'approval',
          nodeId: 'gate',
          message: 'Approve?',
          onRejectPrompt: 'Fix: $REJECTION_REASON',
          onRejectMaxAttempts: 3,
        },
        rejection_count: 0,
      },
    };
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(runData);
    (workflowDb.updateWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(undefined);

    const discoverSpy = workflowDiscovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();
    discoverSpy.mockResolvedValueOnce({ workflows: [], errors: [] });

    try {
      await workflowRejectCommand(createTestWorkflowHost(), 'run-reject-no-codebase', 'bad');
    } catch {
      // downstream failure is acceptable
    }

    // No codebase → falls back to working_path (preserves existing behavior)
    expect(discoveries(discoverSpy)).toContainEqual({ cwd: worktree, admitted: true });
  });
});

// #2707 step 2 — the general drive verb. `approve`/`reject` are sugar (delegated
// directly to the existing commands); any other decision resolves through the new
// declared-decision path.
describe('workflowRespondCommand', () => {
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  // Core respond.test owns the inline refusal; --detach answers from the CLI's own precheck.
  it.each([
    ['approve', true],
    ['reject', true],
  ] as const)('refuses undeclared %s through commands (detach=%s)', async (decision, detach) => {
    const workflowDb = await import('@archon/core/db/workflows');
    const run = {
      id: 'run-undeclared',
      workflow_name: 'guided',
      status: 'paused',
      user_message: 'go',
      working_path: CHECKOUT,
      codebase_id: null,
      metadata: {
        approval: {
          type: 'approval',
          nodeId: 'gate',
          message: 'Choose',
          decisions: [{ id: 'accept' }, { id: 'revise' }],
          decisionsAuthored: true,
        },
      },
    };
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue(run);
    const resolve = workflowDb.resolveApprovalGate as ReturnType<typeof mock>;
    const cancel = workflowDb.resolveAndCancelApprovalGate as ReturnType<typeof mock>;
    resolve.mockClear();
    cancel.mockClear();
    const host = createTestWorkflowHost();
    const dedicated = decision === 'approve' ? workflowApproveCommand : workflowRejectCommand;
    for (const respond of [
      () => dedicated(host, run.id, 'feedback', false, undefined, detach),
      () => workflowRespondCommand(host, run.id, decision, 'feedback', false, undefined, detach),
    ]) {
      await expect(respond()).rejects.toThrow(
        `does not declare decision '${decision}'. Declared decisions: accept, revise.`
      );
      expect(run.status).toBe('paused');
      expect(resolve).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['revise', false],
    ['approve', true],
    ['reject', true],
    ['revise', true],
  ] as const)(
    'refuses a stale --occurrence for %s before acknowledging anything (detach=%s)',
    async (decision, detach) => {
      const workflowDb = await import('@archon/core/db/workflows');
      const run = {
        id: 'run-stale-occurrence',
        workflow_name: 'guided',
        status: 'paused',
        user_message: 'go',
        working_path: CHECKOUT,
        codebase_id: null,
        metadata: {
          approval: {
            type: 'approval',
            nodeId: 'gate',
            pauseId: 'pause-two',
            message: 'Choose',
            decisions: [{ id: 'approve' }, { id: 'reject' }, { id: 'revise' }],
            decisionsAuthored: true,
          },
        },
      };
      (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue(run);
      const resolve = workflowDb.resolveApprovalGate as ReturnType<typeof mock>;
      const cancel = workflowDb.resolveAndCancelApprovalGate as ReturnType<typeof mock>;
      resolve.mockClear();
      cancel.mockClear();
      await expect(
        workflowRespondCommand(
          createTestWorkflowHost(),
          run.id,
          decision,
          'feedback',
          false,
          undefined,
          detach,
          'pause-one'
        )
      ).rejects.toThrow("It is now awaiting occurrence 'pause-two'.");
      expect(resolve).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
    }
  );

  it('sends respond on a blocked parent to its sub-run item', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-respond-blocked',
      workflow_name: 'guided',
      status: 'paused',
      user_message: 'go',
      working_path: CHECKOUT,
      codebase_id: null,
      metadata: {
        approval: {
          type: 'child_workflow',
          nodeId: 'sub',
          message: 'blocked',
          childRunId: 'child-55',
        },
      },
    });

    await expect(
      workflowRespondCommand(
        createTestWorkflowHost(),
        'run-respond-blocked',
        'revise',
        'needs more detail'
      )
    ).rejects.toThrow('What it needs, and how to answer it: `archon workflow attention child-55`');
  });

  it('--detach validates read-only via assertRespondable before forking', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-respond-detach',
      workflow_name: 'guided',
      status: 'completed',
      working_path: CHECKOUT,
      metadata: {},
    });
    const spawnSpy = spyOn(Bun, 'spawn');

    try {
      await expect(
        workflowRespondCommand(
          createTestWorkflowHost(),
          'run-respond-detach',
          'revise',
          undefined,
          false,
          undefined,
          true
        )
      ).rejects.toThrow(/Only paused runs can be approved/);
    } finally {
      spawnSpy.mockRestore();
    }
    expect(spawnSpy).not.toHaveBeenCalled();
  });
});
