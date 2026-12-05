import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';
import {
  mockCreateWorkflowRun,
  firstDetachedSpawnOptions,
  createDetachedChildFixture,
  finishStartupWindow,
  createTestWorkflowHost,
} from '../test-support/workflow-command-harness';
import { describe, it, expect, beforeEach, afterEach, spyOn, mock, jest } from 'bun:test';
import {
  makeTestComposedWorkflow,
  makeTestWorkflow,
  makeTestWorkflowWithSource,
} from '@archon/workflows/test-utils';
import { workflowRunCommand } from './workflow-run-owned';
import { maybePrintTierNotice } from './workflow-run-preflight';

describe('workflowRunCommand — requires: [github] gate', () => {
  let consoleSpy: ReturnType<typeof spyOn>;
  let priorArchonUserId: string | undefined;

  beforeEach(async () => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    // Deterministic CLI identity (resolveCliUserId reads ARCHON_USER_ID).
    priorArchonUserId = process.env.ARCHON_USER_ID;
    process.env.ARCHON_USER_ID = 'cli-tester';

    const { executeWorkflow } = await import('@archon/workflows/executor');
    const { isPerUserGitHubEnabled, getDecryptedAccessToken } = await import('@archon/core');
    const usersDb = await import('@archon/core/db/users');
    (executeWorkflow as ReturnType<typeof mock>).mockClear();
    (isPerUserGitHubEnabled as ReturnType<typeof mock>).mockClear();
    (getDecryptedAccessToken as ReturnType<typeof mock>).mockClear();
    (usersDb.findOrCreateUserByPlatformIdentity as ReturnType<typeof mock>).mockClear();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    if (priorArchonUserId === undefined) delete process.env.ARCHON_USER_ID;
    else process.env.ARCHON_USER_ID = priorArchonUserId;
  });

  it('blocks a requires:[github] workflow before any cost when enabled and not connected', async () => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    const { isPerUserGitHubEnabled, getDecryptedAccessToken } = await import('@archon/core');
    const { executeWorkflow } = await import('@archon/workflows/executor');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'ship', requires: ['github'] }, 'project')],
      errors: [],
    });
    (isPerUserGitHubEnabled as ReturnType<typeof mock>).mockReturnValueOnce(true);
    (getDecryptedAccessToken as ReturnType<typeof mock>).mockResolvedValueOnce(null);

    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/repo/root', 'ship', 'go', { noWorktree: true })
    ).rejects.toThrow(/connected github identity/i);

    // Hard-blocked before any worktree/AI cost — executeWorkflow never ran.
    expect(executeWorkflow).not.toHaveBeenCalled();
  });

  it('blocks a parent whose requirement came only from a COMPOSED block', async () => {
    // The parent declares no `requires:` of its own — the requirement unions upward from
    // the block during expansion (#1764). Without that union this refusal never happens
    // and the run fails mid-block instead, inside a file the parent cannot inspect.
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    const { isPerUserGitHubEnabled, getDecryptedAccessToken } = await import('@archon/core');
    const { executeWorkflow } = await import('@archon/workflows/executor');
    const composed = makeTestComposedWorkflow(
      [
        makeTestWorkflow({
          name: 'gh-block',
          requires: ['github'],
          nodes: [{ id: 'work', prompt: 'work' }],
        }),
        makeTestWorkflow({ name: 'composes-gh', nodes: [{ id: 'sub', include: 'gh-block' }] }),
      ],
      'composes-gh'
    );
    // The union is what the gate reads — assert it before relying on it.
    expect(composed.requires).toEqual(['github']);

    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [{ workflow: composed, source: 'project' }],
      errors: [],
    });
    (isPerUserGitHubEnabled as ReturnType<typeof mock>).mockReturnValueOnce(true);
    (getDecryptedAccessToken as ReturnType<typeof mock>).mockResolvedValueOnce(null);

    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/repo/root', 'composes-gh', 'go', {
        noWorktree: true,
      })
    ).rejects.toThrow(/connected github identity/i);
    expect(executeWorkflow).not.toHaveBeenCalled();
  });

  it('allows the run when the acting CLI user has a connected GitHub identity', async () => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    const { isPerUserGitHubEnabled, getDecryptedAccessToken } = await import('@archon/core');
    const { executeWorkflow } = await import('@archon/workflows/executor');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'ship', requires: ['github'] }, 'project')],
      errors: [],
    });
    (isPerUserGitHubEnabled as ReturnType<typeof mock>).mockReturnValueOnce(true);
    (getDecryptedAccessToken as ReturnType<typeof mock>).mockResolvedValueOnce('gho_token');
    (executeWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
      success: true,
      workflowRunId: 'run-ok',
    });

    await workflowRunCommand(createTestWorkflowHost(), '/repo/root', 'ship', 'go', {
      noWorktree: true,
    });

    expect(executeWorkflow).toHaveBeenCalledTimes(1);
  });

  it('is a no-op on solo installs (per-user GitHub disabled) even when github is required', async () => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    const { isPerUserGitHubEnabled, getDecryptedAccessToken } = await import('@archon/core');
    const { executeWorkflow } = await import('@archon/workflows/executor');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'ship', requires: ['github'] }, 'project')],
      errors: [],
    });
    // Default mock returns false; be explicit for readability.
    (isPerUserGitHubEnabled as ReturnType<typeof mock>).mockReturnValueOnce(false);
    (executeWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
      success: true,
      workflowRunId: 'run-ok',
    });

    await workflowRunCommand(createTestWorkflowHost(), '/repo/root', 'ship', 'go', {
      noWorktree: true,
    });

    expect(executeWorkflow).toHaveBeenCalledTimes(1);
    // Gate short-circuited on the env check — no token lookup happened.
    expect(getDecryptedAccessToken).not.toHaveBeenCalled();
  });

  it('does not resolve GitHub connection for a workflow without requires', async () => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    const { isPerUserGitHubEnabled, getDecryptedAccessToken } = await import('@archon/core');
    const { executeWorkflow } = await import('@archon/workflows/executor');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'assist' }, 'project')],
      errors: [],
    });
    // Even with per-user GitHub enabled, a workflow with no `requires` skips the lookup.
    (isPerUserGitHubEnabled as ReturnType<typeof mock>).mockReturnValueOnce(true);
    (executeWorkflow as ReturnType<typeof mock>).mockResolvedValueOnce({
      success: true,
      workflowRunId: 'run-ok',
    });

    await workflowRunCommand(createTestWorkflowHost(), '/repo/root', 'assist', 'go', {
      noWorktree: true,
    });

    expect(executeWorkflow).toHaveBeenCalledTimes(1);
    expect(getDecryptedAccessToken).not.toHaveBeenCalled();
  });

  it('fails closed when the acting CLI user identity cannot be resolved', async () => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    const { isPerUserGitHubEnabled, getDecryptedAccessToken } = await import('@archon/core');
    const { executeWorkflow } = await import('@archon/workflows/executor');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'ship', requires: ['github'] }, 'project')],
      errors: [],
    });
    (isPerUserGitHubEnabled as ReturnType<typeof mock>).mockReturnValueOnce(true);

    // No resolvable CLI identity → resolveCliUserId() returns null → treated as
    // "not connected" (fail closed). Clear every identity source for this test.
    const savedUser = process.env.USER;
    const savedUsername = process.env.USERNAME;
    delete process.env.ARCHON_USER_ID;
    delete process.env.USER;
    delete process.env.USERNAME;
    try {
      await expect(
        workflowRunCommand(createTestWorkflowHost(), '/repo/root', 'ship', 'go', {
          noWorktree: true,
        })
      ).rejects.toThrow(/connected github identity/i);
    } finally {
      if (savedUser !== undefined) process.env.USER = savedUser;
      if (savedUsername !== undefined) process.env.USERNAME = savedUsername;
    }

    // Never resolved a token, and never reached execution.
    expect(getDecryptedAccessToken).not.toHaveBeenCalled();
    expect(executeWorkflow).not.toHaveBeenCalled();
  });

  it('fails closed when the identity/token lookup throws', async () => {
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    const { isPerUserGitHubEnabled } = await import('@archon/core');
    const { executeWorkflow } = await import('@archon/workflows/executor');
    const usersDb = await import('@archon/core/db/users');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'ship', requires: ['github'] }, 'project')],
      errors: [],
    });
    (isPerUserGitHubEnabled as ReturnType<typeof mock>).mockReturnValueOnce(true);
    (usersDb.findOrCreateUserByPlatformIdentity as ReturnType<typeof mock>).mockRejectedValueOnce(
      new Error('db unavailable')
    );

    // Lookup failure is swallowed inside the gate and defaults to "not connected".
    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/repo/root', 'ship', 'go', { noWorktree: true })
    ).rejects.toThrow(/connected github identity/i);

    expect(executeWorkflow).not.toHaveBeenCalled();
  });
});

describe('maybePrintTierNotice', () => {
  const { loadConfig, getUserAiPrefs } = require('@archon/core') as {
    loadConfig: ReturnType<typeof mock>;
    getUserAiPrefs: ReturnType<typeof mock>;
  };
  const { readTierNoticeState, markTierNoticeShown } = require('@archon/paths') as {
    readTierNoticeState: ReturnType<typeof mock>;
    markTierNoticeShown: ReturnType<typeof mock>;
  };

  let stderrSpy: ReturnType<typeof spyOn>;

  function makeTierWorkflow(nodeModel?: string | string[], workflowModel?: string) {
    return makeTestWorkflow({
      name: 'tier-test',
      ...(workflowModel !== undefined ? { model: workflowModel } : {}),
      nodes: [
        { id: 'n1', command: 'test-cmd', ...(nodeModel !== undefined ? { model: nodeModel } : {}) },
      ],
    });
  }

  beforeEach(() => {
    stderrSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    (readTierNoticeState as ReturnType<typeof mock>).mockReturnValue(null);
    (markTierNoticeShown as ReturnType<typeof mock>).mockClear();
    // assistant: 'claude' — a provider WITH built-in tier defaults, so the
    // notice has something truthful to announce (the no-built-ins case is
    // covered by its own test below).
    (loadConfig as ReturnType<typeof mock>).mockResolvedValue({
      defaults: {},
      tiers: {},
      assistant: 'claude',
    });
    (getUserAiPrefs as ReturnType<typeof mock>).mockResolvedValue({});
  });

  afterEach(() => {
    stderrSpy.mockRestore();
  });

  it('prints nothing and returns when quiet=true', async () => {
    const workflow = makeTierWorkflow('large');
    await maybePrintTierNotice(createTestWorkflowHost(), workflow, '/cwd', undefined, true);
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(markTierNoticeShown).not.toHaveBeenCalled();
  });

  it('prints nothing when no nodes use tier keywords', async () => {
    const workflow = makeTierWorkflow(undefined);
    await maybePrintTierNotice(createTestWorkflowHost(), workflow, '/cwd', undefined, false);
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(markTierNoticeShown).not.toHaveBeenCalled();
  });

  it('detects workflow-level tier keyword even when no per-node model is set', async () => {
    const workflow = makeTierWorkflow(undefined, 'large');
    await maybePrintTierNotice(createTestWorkflowHost(), workflow, '/cwd', undefined, false);
    expect(stderrSpy).toHaveBeenCalled();
    expect(markTierNoticeShown).toHaveBeenCalledWith('0.0.0-test');
  });

  it('prints nothing when the used tier is explicitly configured in install config', async () => {
    (loadConfig as ReturnType<typeof mock>).mockResolvedValue({
      defaults: {},
      tiers: { large: { provider: 'claude', model: 'opus' } },
    });
    const workflow = makeTierWorkflow('large');
    await maybePrintTierNotice(createTestWorkflowHost(), workflow, '/cwd', undefined, false);
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(markTierNoticeShown).not.toHaveBeenCalled();
  });

  it('prints nothing when the notice was already shown for this version', async () => {
    (readTierNoticeState as ReturnType<typeof mock>).mockReturnValue({
      shownForVersion: '0.0.0-test',
    });
    const workflow = makeTierWorkflow('large');
    await maybePrintTierNotice(createTestWorkflowHost(), workflow, '/cwd', undefined, false);
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(markTierNoticeShown).not.toHaveBeenCalled();
  });

  it('counts a preference list by its tier when none of its aliases is configured', async () => {
    const workflow = makeTierWorkflow(['@reviewer', 'medium']);
    await maybePrintTierNotice(createTestWorkflowHost(), workflow, '/cwd', undefined, false);
    expect(stderrSpy).toHaveBeenCalled();
    expect(markTierNoticeShown).toHaveBeenCalledWith('0.0.0-test');
  });

  it('prints nothing when a preference list runs on its configured alias', async () => {
    (loadConfig as ReturnType<typeof mock>).mockResolvedValue({
      defaults: {},
      tiers: {},
      aliases: { '@reviewer': { provider: 'codex', model: 'gpt-5.5' } },
      assistant: 'claude',
    });
    const workflow = makeTierWorkflow(['@reviewer', 'medium']);
    await maybePrintTierNotice(createTestWorkflowHost(), workflow, '/cwd', undefined, false);
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(markTierNoticeShown).not.toHaveBeenCalled();
  });

  it('prints the notice and marks shown when tier is unconfigured and not yet shown', async () => {
    const workflow = makeTierWorkflow('large');
    await maybePrintTierNotice(createTestWorkflowHost(), workflow, '/cwd', undefined, false);
    expect(stderrSpy).toHaveBeenCalled();
    const written = stderrSpy.mock.calls[0][0] as string;
    expect(written).toContain('model tiers');
    expect(markTierNoticeShown).toHaveBeenCalledWith('0.0.0-test');
  });

  it('prints nothing for a provider with no built-in tier defaults (and keeps the notice unshown)', async () => {
    (loadConfig as ReturnType<typeof mock>).mockResolvedValue({
      defaults: {},
      tiers: {},
      assistant: 'pi',
    });
    const workflow = makeTierWorkflow('large');
    await maybePrintTierNotice(createTestWorkflowHost(), workflow, '/cwd', undefined, false);
    // No built-ins exist, so claiming "using built-in defaults" would be false —
    // the run's tier-resolution error owns the guidance. Not marked shown, so a
    // later provider switch still gets its one-time notice.
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(markTierNoticeShown).not.toHaveBeenCalled();
  });

  it('returns silently when loadConfig throws', async () => {
    (loadConfig as ReturnType<typeof mock>).mockRejectedValue(new Error('parse error'));
    const workflow = makeTierWorkflow('large');
    await expect(
      maybePrintTierNotice(createTestWorkflowHost(), workflow, '/cwd', undefined, false)
    ).resolves.toBeUndefined();
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(markTierNoticeShown).not.toHaveBeenCalled();
  });

  it('prints nothing when user prefs already configure the tier', async () => {
    (getUserAiPrefs as ReturnType<typeof mock>).mockResolvedValue({
      tiers: { large: { provider: 'claude', model: 'claude-opus-4-8' } },
    });
    const workflow = makeTierWorkflow('large');
    await maybePrintTierNotice(createTestWorkflowHost(), workflow, '/cwd', 'user-1', false);
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(markTierNoticeShown).not.toHaveBeenCalled();
  });
});

describe('workflowRunCommand — supersedes run-id prefix resolution (#2990)', () => {
  let consoleSpy: ReturnType<typeof spyOn>;

  // The suites above leave queued mockOnce values and call history behind on the shared
  // module mocks. Re-install the module-mock defaults so this describe starts from a
  // clean queue and leaves one behind for the suites after it.
  function resetSharedMocks(): void {
    const discoverMock = require('@archon/workflows/workflow-discovery')
      .discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverMock.mockReset();
    discoverMock.mockImplementation(() => Promise.resolve({ workflows: [], errors: [] }));
    const codebaseDb = require('@archon/core/db/codebases');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockReset();
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockImplementation(() =>
      Promise.resolve(null)
    );
    (codebaseDb.findCodebaseByPathPrefix as ReturnType<typeof mock>).mockReset();
    (codebaseDb.findCodebaseByPathPrefix as ReturnType<typeof mock>).mockImplementation(() =>
      Promise.resolve(null)
    );
    const conversationDb = require('@archon/core/db/conversations');
    (conversationDb.getOrCreateConversation as ReturnType<typeof mock>).mockReset();
    (conversationDb.getOrCreateConversation as ReturnType<typeof mock>).mockImplementation(() =>
      Promise.resolve({
        id: 'conv-123',
        platform_type: 'cli',
        platform_conversation_id: 'cli-123',
      })
    );
    (conversationDb.updateConversation as ReturnType<typeof mock>).mockReset();
    (conversationDb.updateConversation as ReturnType<typeof mock>).mockImplementation(() =>
      Promise.resolve(undefined)
    );
    const workflowDb = require('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockReset();
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockImplementation(() =>
      Promise.resolve(null)
    );
    (workflowDb.findWorkflowRunsByIdPrefix as ReturnType<typeof mock>).mockReset();
    (workflowDb.findWorkflowRunsByIdPrefix as ReturnType<typeof mock>).mockImplementation(() =>
      Promise.resolve([])
    );
    mockCreateWorkflowRun.mockReset();
    mockCreateWorkflowRun.mockImplementation(
      (data: {
        workflow_name: string;
        origin?: import('@archon/workflows/schemas/workflow-run').WorkflowRunOrigin;
      }) =>
        Promise.resolve({
          origin: data.origin ?? null,
          id: 'run-detached-created',
          workflow_name: data.workflow_name,
          conversation_id: data.origin?.conversationId ?? null,
          status: 'pending',
          working_path: null,
          started_at: new Date(),
          metadata: {},
        })
    );
    const adoption = require('@archon/core/operations/workflow-adoption');
    (adoption.resolveWorkflowAdoption as ReturnType<typeof mock>).mockReset();
    (adoption.resolveWorkflowAdoption as ReturnType<typeof mock>).mockImplementation(() =>
      Promise.reject(new Error('adoption not expected'))
    );
  }

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    resetSharedMocks();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    resetSharedMocks();
  });

  function setupSupersedesMocks(): void {
    const discoverMock = require('@archon/workflows/workflow-discovery')
      .discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverMock.mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'assist', description: 'Help' })],
      errors: [],
    });
    const codebaseDb = require('@archon/core/db/codebases');
    // Not once: the launch resolves the prefix for the item's run config, then again for
    // the supersession itself.
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue({
      id: 'cb-sup',
      name: 'test-repo',
      default_cwd: '/test/path',
      kind: 'repo',
    });
  }

  async function runBranchAdoption({
    detached,
    discover,
    discoveryCwd,
    expectedRefusal,
  }: {
    detached: boolean;
    discover: (cwd: string) => ReturnType<typeof makeTestWorkflowWithSource>[];
    discoveryCwd?: string;
    /** `undefined` when the preflight must admit the start. */
    expectedRefusal: string | undefined;
  }): Promise<string> {
    const adoptedRunId = '0b1ee8da-1111-2222-3333-444455556666';
    const discoverMock = require('@archon/workflows/workflow-discovery')
      .discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverMock.mockImplementation(async (cwd: string) => ({
      workflows: discover(cwd),
      errors: [],
    }));
    const codebase = {
      id: 'cb-sup',
      name: 'test-repo',
      default_cwd: '/test/path',
      kind: 'repo',
    };
    const codebaseDb = require('@archon/core/db/codebases');
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue(codebase);
    (codebaseDb.findCodebaseByPathPrefix as ReturnType<typeof mock>).mockResolvedValue(codebase);
    const workflowDb = require('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValue(
      makeContinuationRun({ id: adoptedRunId, codebase_id: codebase.id })
    );
    const adoption = require('@archon/core/operations/workflow-adoption');
    (adoption.resolveWorkflowAdoption as ReturnType<typeof mock>).mockResolvedValue({
      adoptedRun: makeContinuationRun({ id: adoptedRunId, codebase_id: codebase.id }),
      lane: { kind: 'checkout-branch', taskBranch: { kind: 'existing', branch: 'feature/x' } },
    });

    const { executeWorkflow } = require('@archon/workflows/executor');
    (executeWorkflow as ReturnType<typeof mock>).mockClear();
    const spawnSpy = spyOn(Bun, 'spawn').mockReturnValue(createDetachedChildFixture().child);
    const savedArgv = process.argv;
    if (detached) process.argv = ['bun', '/abs/cli.ts', 'workflow', 'run', 'assist', '--detach'];
    const command = workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', '', {
      adoptRunId: adoptedRunId,
      detach: detached,
      discoveryCwd,
    }).then(
      () => '',
      (error: Error) => error.message
    );
    const launches = expectedRefusal === undefined;
    try {
      if (detached && launches) {
        jest.useFakeTimers();
        await finishStartupWindow(command, spawnSpy);
      }
      const refusal = await command;
      if (launches) {
        // A launch that resolves must reach its executor, never an unrelated preflight error.
        expect(refusal).toBe('');
        expect(executeWorkflow).toHaveBeenCalledTimes(detached ? 0 : 1);
        expect(spawnSpy).toHaveBeenCalledTimes(detached ? 1 : 0);
      } else {
        expect(refusal).toContain(expectedRefusal);
        expect(executeWorkflow).not.toHaveBeenCalled();
        expect(spawnSpy).not.toHaveBeenCalled();
      }
      return refusal;
    } finally {
      jest.useRealTimers();
      process.argv = savedArgv;
      spawnSpy.mockRestore();
    }
  }

  // The adopted branch carries its own definition, and its worktree setting decides, in
  // both launch modes, before anything is launched. The checkout and branch disagree here.
  it.each([
    [false, true, false],
    [false, false, true],
    [true, true, false],
    [true, false, true],
  ])(
    'judges an adoption on the adopted branch definition, detached=%p (checkout %p, branch %p)',
    async (detached, checkoutEnabled, branchEnabled) => {
      const failure = await runBranchAdoption({
        detached,
        expectedRefusal: branchEnabled ? undefined : 'disables worktrees',
        discover: cwd => [
          makeTestWorkflowWithSource({
            name: 'assist',
            worktree: { enabled: cwd === '/adopted/snapshot' ? branchEnabled : checkoutEnabled },
          }),
        ],
      });

      if (branchEnabled) expect(failure).toBe('');
      else expect(failure).toContain('disables worktrees');
    }
  );

  it.each([false, true])(
    'refuses an adopted branch that lacks the workflow before launch, detached=%s',
    async detached => {
      const failure = await runBranchAdoption({
        detached,
        expectedRefusal: 'does not define workflow',
        discover: cwd =>
          cwd === '/adopted/snapshot' ? [] : [makeTestWorkflowWithSource({ name: 'assist' })],
      });
      expect(failure).toContain("does not define workflow 'assist'");
    }
  );

  it.each([false, true])(
    'keeps an explicit workflow source authoritative on the adopted lane, detached=%s',
    async detached => {
      const failure = await runBranchAdoption({
        detached,
        expectedRefusal: 'disables worktrees',
        discoveryCwd: '/declared/source',
        discover: cwd => [
          makeTestWorkflowWithSource(
            {
              name: 'assist',
              worktree: { enabled: cwd === '/adopted/snapshot' },
            },
            'project'
          ),
        ],
      });
      expect(failure).toContain('disables worktrees');
    }
  );

  it('supersedes a run from a unique short run-id prefix', async () => {
    const supersededRunId = '0b1ee8da-1111-2222-3333-444455556666';
    const workflowDb = await import('@archon/core/db/workflows');
    setupSupersedesMocks();
    (workflowDb.findWorkflowRunsByIdPrefix as ReturnType<typeof mock>).mockResolvedValue([
      makeContinuationRun({ id: supersededRunId }),
    ]);

    const host = createTestWorkflowHost();
    const submit = spyOn(host.engine, 'submit');
    await workflowRunCommand(host, '/test/path', 'assist', 'hello', {
      supersedesRunId: '0b1ee8da',
      noWorktree: true,
    });

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          adoptedFromRunId: supersededRunId,
          continuationMode: 'supersede',
        }),
      })
    );
    expect(workflowDb.findWorkflowRunsByIdPrefix).toHaveBeenCalledWith('0b1ee8da', 'cb-sup');
    expect(workflowDb.getWorkflowRun).not.toHaveBeenCalledWith('0b1ee8da');
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining(`Superseding run ${supersededRunId}`)
    );
  });

  it('still refuses a supersedes run that is not terminal', async () => {
    const supersededRunId = '0b1ee8da-1111-2222-3333-444455556666';
    const workflowDb = await import('@archon/core/db/workflows');
    setupSupersedesMocks();
    (workflowDb.findWorkflowRunsByIdPrefix as ReturnType<typeof mock>).mockResolvedValue([
      makeContinuationRun({ id: supersededRunId, status: 'running' }),
    ]);

    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
        supersedesRunId: '0b1ee8da',
        noWorktree: true,
      })
    ).rejects.toThrow(`Cannot supersede run '${supersededRunId}': it is still running.`);
  });

  it('resolves a supersedes run prefix before passing it to the detached child', async () => {
    const supersededRunId = '0b1ee8da-1111-2222-3333-444455556666';
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    const codebaseDb = await import('@archon/core/db/codebases');
    const workflowDb = await import('@archon/core/db/workflows');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'assist', description: 'Help' })],
      errors: [],
    });
    // The detach pre-flight resolves the project the same way the adopt pre-flight
    // does: a subdir cwd misses the exact default-cwd lookup, then the path-prefix
    // lookup resolves the covering folder project. Not once: the item's run config
    // resolves the project and the prefix too, before the supersession does.
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue(null);
    (codebaseDb.findCodebaseByPathPrefix as ReturnType<typeof mock>).mockResolvedValue({
      id: 'cb-1',
      name: 'test/folder',
      default_cwd: '/test/path',
      kind: 'folder',
    });
    (workflowDb.findWorkflowRunsByIdPrefix as ReturnType<typeof mock>).mockResolvedValue([
      makeContinuationRun({ id: supersededRunId }),
    ]);

    const child = createDetachedChildFixture();
    const spawnSpy = spyOn(Bun, 'spawn').mockReturnValue(child.child);
    const savedArgv = process.argv;
    process.argv = ['bun', '/abs/cli.ts', 'workflow', 'run', 'assist', 'hello', '--detach'];

    let spawnCmd: string[] = [];
    // finishStartupWindow advances the 500 ms startup window on fake timers.
    jest.useFakeTimers();
    try {
      const commandPromise = workflowRunCommand(
        createTestWorkflowHost(),
        '/test/path/subdir',
        'assist',
        'hello',
        {
          detach: true,
          supersedesRunId: '0b1ee8da',
        }
      );
      await finishStartupWindow(commandPromise, spawnSpy);
      spawnCmd = firstDetachedSpawnOptions(spawnSpy).cmd.slice();
    } finally {
      jest.useRealTimers();
      process.argv = savedArgv;
      spawnSpy.mockRestore();
    }

    const supIndex = spawnCmd.indexOf('--supersedes');
    expect(supIndex).toBeGreaterThan(-1);
    expect(spawnCmd[supIndex + 1]).toBe(supersededRunId);
    expect(workflowDb.findWorkflowRunsByIdPrefix).toHaveBeenCalledWith('0b1ee8da', 'cb-1');
    expect(mockCreateWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        adopted_from_run_id: supersededRunId,
        metadata: expect.objectContaining({ continuation: { mode: 'supersede' } }),
      })
    );
  });

  it('refuses a non-terminal supersedes run in the detach pre-flight before forking', async () => {
    const supersededRunId = '0b1ee8da-1111-2222-3333-444455556666';
    const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
    const codebaseDb = await import('@archon/core/db/codebases');
    const workflowDb = await import('@archon/core/db/workflows');
    (discoverWorkflowsWithConfig as ReturnType<typeof mock>).mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'assist', description: 'Help' })],
      errors: [],
    });
    (codebaseDb.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue(null);
    (codebaseDb.findCodebaseByPathPrefix as ReturnType<typeof mock>).mockResolvedValue({
      id: 'cb-1',
      name: 'test/folder',
      default_cwd: '/test/path',
      kind: 'folder',
    });
    (workflowDb.findWorkflowRunsByIdPrefix as ReturnType<typeof mock>).mockResolvedValue([
      makeContinuationRun({ id: supersededRunId, status: 'running' }),
    ]);

    const spawnSpy = spyOn(Bun, 'spawn');
    try {
      // The refusal names the resolved full id, so terminality is checked on the
      // resolution, not on the raw prefix.
      await expect(
        workflowRunCommand(createTestWorkflowHost(), '/test/path/subdir', 'assist', 'hello', {
          detach: true,
          supersedesRunId: '0b1ee8da',
        })
      ).rejects.toThrow(`Cannot supersede run '${supersededRunId}': it is still running.`);
    } finally {
      spawnSpy.mockRestore();
    }

    // The refusal reached the parent: no child was forked and no pending run row
    // was left behind for a launch that cannot proceed (#2872).
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(mockCreateWorkflowRun).not.toHaveBeenCalled();
  });
});
