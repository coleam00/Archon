import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';
import * as chatScope from '../workflow-scope';
import {
  mockRunLiveOwnerClose,
  recordCapturedSourceCalls,
  mockCanonicalPath,
  mockDiscoverWorkflowsWithConfig,
  mockCreateWorkflowRun,
  captureError,
  createDetachedChildFixture,
  finishStartupWindow,
  createTestWorkflowHost,
  mockRefuseUnappliedStartPoint,
  mockLayeredDefinitions,
} from '../test-support/workflow-command-harness';
import { InvalidCodebaseDefaultCwdError } from '@archon/core/utils/codebase-path';
import { describe, it, expect, beforeEach, afterEach, spyOn, mock, jest } from 'bun:test';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { workflowRunCommand } from './workflow-run-owned';
import {
  folderRunsInContainer,
  resolveContainerBackendConfig,
  hasUnresolvedWriteback,
} from './workflow-isolation';

const scopeSpy = spyOn(chatScope, 'readChatProjectScope');

const git = await import('@archon/git');
const codebases = await import('@archon/core/db/codebases');
const core = await import('@archon/core');
const executor = await import('@archon/workflows/executor');
const isolation = await import('@archon/isolation');
const isolationDb = await import('@archon/core/db/isolation-environments');

const runConversationDb = await import('@archon/core/db/conversations');

describe('hasUnresolvedWriteback (H2 teardown-preserve decision)', () => {
  it('true when the gate was raised but never resolved (failed/partial apply)', () => {
    expect(hasUnresolvedWriteback({ pending_writeback: { envId: 'e' } })).toBe(true);
  });
  it('false once the write-back resolved (applied/discarded)', () => {
    expect(
      hasUnresolvedWriteback({ pending_writeback: { envId: 'e' }, writeback_resolved: true })
    ).toBe(false);
  });
  it('false for a run that never raised a write-back gate', () => {
    expect(hasUnresolvedWriteback({ isolation: 'container' })).toBe(false);
    expect(hasUnresolvedWriteback(undefined)).toBe(false);
  });
});

describe('folderRunsInContainer', () => {
  const containerRun = { metadata: { isolation: 'container' } };
  const inPlaceRun = { metadata: {} };
  const configOn = { container: { enabled: true } };

  it('a resume follows the run it resumes, not the current flag or config', () => {
    expect(folderRunsInContainer({ resume: true }, {}, {}, containerRun)).toBe(true);
    expect(
      folderRunsInContainer(
        { resume: true, container: true },
        { container: { enabled: true } },
        configOn,
        inPlaceRun
      )
    ).toBe(false);
  });

  it('a fresh run takes the flag, then the workflow, then the config', () => {
    expect(
      folderRunsInContainer({ container: false }, { container: { enabled: true } }, configOn, null)
    ).toBe(false);
    expect(folderRunsInContainer({}, { container: { enabled: false } }, configOn, null)).toBe(
      false
    );
    expect(folderRunsInContainer({}, {}, configOn, containerRun)).toBe(true);
    expect(folderRunsInContainer({}, {}, undefined, containerRun)).toBe(false);
  });

  it.each([null, undefined, { metadata: {} }])(
    'a resume without recorded isolation stays on the host: %j',
    resumable => {
      expect(
        folderRunsInContainer(
          { resume: true, container: true },
          { container: { enabled: true } },
          configOn,
          resumable
        )
      ).toBe(false);
    }
  );
});

describe('resolveContainerBackendConfig', () => {
  it('applies defaults when config is absent', () => {
    const cfg = resolveContainerBackendConfig(undefined);
    expect(cfg).toEqual({
      image: 'archon-runner:latest',
      network: 'bridge',
      memoryMb: 4096,
      pidsLimit: 512,
    });
  });

  it('passes through valid values', () => {
    const cfg = resolveContainerBackendConfig({
      image: '  my-runner:1  ',
      network: 'none',
      memoryMb: 2048,
      pidsLimit: 256,
    });
    expect(cfg).toEqual({
      image: 'my-runner:1',
      network: 'none',
      memoryMb: 2048,
      pidsLimit: 256,
    });
  });
});

describe('run codebase resolution', () => {
  const childRoot = '/parent/projects/child';
  const child = { id: 'cb-child', name: 'owner/child', default_cwd: childRoot, kind: 'repo' };
  const parent = { id: 'cb-parent', name: 'owner/parent', default_cwd: '/parent', kind: 'repo' };
  let consoleSpy: ReturnType<typeof spyOn>;

  function resetLookups(): void {
    (git.findRepoRoot as ReturnType<typeof mock>).mockReset().mockResolvedValue(null);
    (git.getCanonicalRepoPath as ReturnType<typeof mock>)
      .mockReset()
      .mockImplementation(async (path: string) => path);
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>)
      .mockReset()
      .mockResolvedValue(null);
    (codebases.findCodebaseByPathPrefix as ReturnType<typeof mock>)
      .mockReset()
      .mockResolvedValue(null);
    (codebases.getCodebase as ReturnType<typeof mock>).mockReset().mockResolvedValue(null);
    (core.registerRepository as ReturnType<typeof mock>).mockReset().mockResolvedValue({
      codebaseId: 'cb-auto',
      name: 'test/repo',
      defaultCwd: '/test/path',
      alreadyExisted: false,
    });
  }

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    resetLookups();
    (runConversationDb.getOrCreateConversation as ReturnType<typeof mock>).mockClear();
    mockCreateWorkflowRun.mockClear();
    (executor.executeWorkflow as ReturnType<typeof mock>).mockClear();
    mockDiscoverWorkflowsWithConfig.mockReset().mockResolvedValue({
      workflows: [makeTestWorkflowWithSource({ name: 'probe' })],
      errors: [],
    });
    (git.findRepoRoot as ReturnType<typeof mock>).mockResolvedValue(childRoot);
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockImplementation(
      async (path: string) => (path === '/parent' ? parent : null)
    );
    (codebases.findCodebaseByPathPrefix as ReturnType<typeof mock>).mockResolvedValue(parent);
    (core.registerRepository as ReturnType<typeof mock>).mockResolvedValue({
      codebaseId: child.id,
      name: child.name,
      defaultCwd: childRoot,
      alreadyExisted: false,
    });
    (codebases.getCodebase as ReturnType<typeof mock>).mockImplementation(async (id: string) =>
      id === child.id ? child : null
    );
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    resetLookups();
  });

  function expectChildExecution(): void {
    expect(runConversationDb.getOrCreateConversation).not.toHaveBeenCalled();
    expect(
      (executor.executeWorkflow as ReturnType<typeof mock>).mock.calls.at(-1)?.[7]
    ).toMatchObject({ codebaseId: child.id });
  }

  it.each([
    { noWorktree: true },
    { detach: true, codebaseId: child.id },
    { noWorktree: true, folder: true },
  ])('refuses foreign chat launches before registration or execution (%j)', async options => {
    scopeSpy.mockReturnValue(parent.id);
    (codebases.getCodebase as ReturnType<typeof mock>).mockImplementation(async (id: string) =>
      id === parent.id ? parent : child
    );
    (core.registerRepository as ReturnType<typeof mock>).mockClear();
    (core.registerFolder as ReturnType<typeof mock>).mockClear();
    try {
      await expect(
        workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', options)
      ).rejects.toThrow('/setproject');
      expect(core.registerRepository).not.toHaveBeenCalled();
      expect(core.registerFolder).not.toHaveBeenCalled();
      expect(mockCreateWorkflowRun).not.toHaveBeenCalled();
      expect(executor.executeWorkflow).not.toHaveBeenCalled();
    } finally {
      scopeSpy.mockReturnValue(undefined);
    }
  });

  it.each([
    { detach: true, pinned: false },
    { detach: false, pinned: true },
  ])(
    'refuses a selected project ID executing in a foreign checkout (%j)',
    async ({ detach, pinned }) => {
      scopeSpy.mockReturnValue(child.id);
      (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue(parent);
      if (pinned) {
        mockDiscoverWorkflowsWithConfig.mockResolvedValue({
          workflows: [makeTestWorkflowWithSource({ name: 'probe', worktree: { enabled: false } })],
          errors: [],
        });
      }
      try {
        await expect(
          workflowRunCommand(createTestWorkflowHost(), '/parent', 'probe', 'go', {
            codebaseId: child.id,
            noWorktree: !pinned,
            detach,
          })
        ).rejects.toThrow('/setproject');
        expect(mockCreateWorkflowRun).not.toHaveBeenCalled();
        expect(executor.executeWorkflow).not.toHaveBeenCalled();
      } finally {
        scopeSpy.mockReturnValue(undefined);
      }
    }
  );

  it.each(['reuse-worktree', 'checkout-branch', 'foreign-worktree'] as const)(
    'checks the resolved detached adoption checkout (%s)',
    async laneKind => {
      const { resolveWorkflowAdoption } = await import('@archon/core/operations/workflow-adoption');
      const workflowDb = await import('@archon/core/db/workflows');
      (workflowDb.findWorkflowRunsByIdPrefix as ReturnType<typeof mock>).mockResolvedValueOnce([
        makeContinuationRun({ id: 'run-adopted', codebase_id: child.id }),
      ]);
      scopeSpy.mockReturnValue(child.id);
      const workingPath = laneKind === 'foreign-worktree' ? '/parent' : `${childRoot}/worktree`;
      (git.findRepoRoot as ReturnType<typeof mock>).mockImplementation(async (path: string) =>
        path === '/parent' ? '/parent' : childRoot
      );
      (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockImplementation(
        async (path: string) => (path === childRoot ? child : path === '/parent' ? parent : null)
      );
      mockDiscoverWorkflowsWithConfig.mockResolvedValue({
        workflows: [makeTestWorkflowWithSource({ name: 'probe' })],
        errors: [],
      });
      (resolveWorkflowAdoption as ReturnType<typeof mock>).mockResolvedValueOnce({
        adoptedRun: { id: 'run-adopted', status: 'completed', codebase_id: child.id },
        lane:
          laneKind === 'checkout-branch'
            ? { kind: 'checkout-branch', taskBranch: { kind: 'existing', branch: 'feature/adopt' } }
            : {
                kind: 'reuse-worktree',
                environment: { id: 'env-adopted', working_path: workingPath },
              },
      });
      const spawnSpy = spyOn(Bun, 'spawn').mockReturnValue(createDetachedChildFixture().child);
      jest.useFakeTimers();
      try {
        const command = workflowRunCommand(createTestWorkflowHost(), '/parent', 'probe', 'go', {
          codebaseId: child.id,
          adoptRunId: 'run-adopted',
          detach: true,
        });
        if (laneKind === 'foreign-worktree') {
          await expect(command).rejects.toThrow('/setproject');
          expect(spawnSpy).not.toHaveBeenCalled();
          expect(mockCreateWorkflowRun).not.toHaveBeenCalled();
        } else {
          await finishStartupWindow(command, spawnSpy);
          expect(spawnSpy).toHaveBeenCalledTimes(1);
          expect(mockCreateWorkflowRun).toHaveBeenCalledWith(
            expect.objectContaining({ codebase_id: child.id, adopted_from_run_id: 'run-adopted' })
          );
        }
        expect(resolveWorkflowAdoption).toHaveBeenCalledWith(
          expect.objectContaining({ adoptedRunId: 'run-adopted', codebaseId: child.id })
        );
        expect(executor.executeWorkflow).not.toHaveBeenCalled();
      } finally {
        scopeSpy.mockReturnValue(undefined);
        jest.useRealTimers();
        spawnSpy.mockRestore();
        (resolveWorkflowAdoption as ReturnType<typeof mock>)
          .mockReset()
          .mockRejectedValue(new Error('adoption not expected'));
      }
    }
  );

  it.each([undefined, child.id])(
    'allows a launch in the selected chat checkout (id=%s)',
    async codebaseId => {
      scopeSpy.mockReturnValue(child.id);
      (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue(child);
      try {
        await workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', {
          codebaseId,
          noWorktree: true,
        });
        expectChildExecution();
      } finally {
        scopeSpy.mockReturnValue(undefined);
      }
    }
  );

  it('allows a detached explicit project launch in the selected chat checkout', async () => {
    scopeSpy.mockReturnValue(child.id);
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue(child);
    const spawnSpy = spyOn(Bun, 'spawn').mockReturnValue(createDetachedChildFixture().child);
    jest.useFakeTimers();
    try {
      const command = workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', {
        codebaseId: child.id,
        noWorktree: true,
        detach: true,
      });
      await finishStartupWindow(command, spawnSpy);
      expect(mockCreateWorkflowRun).toHaveBeenCalledWith(
        expect.objectContaining({ codebase_id: child.id })
      );
    } finally {
      jest.useRealTimers();
      spawnSpy.mockRestore();
      scopeSpy.mockReturnValue(undefined);
    }
  });

  it('refuses resuming a foreign project run before reading its source', async () => {
    scopeSpy.mockReturnValue(child.id);
    const { mockResolveContinuationWorkflow } = await import(
      '../test-support/workflow-command-harness'
    );
    mockResolveContinuationWorkflow.mockClear();
    try {
      await expect(
        workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', {
          resume: true,
          continuationRun: makeContinuationRun({
            id: 'foreign-run',
            codebase_id: parent.id,
            workflow_name: 'probe',
            status: 'paused',
          }),
        })
      ).rejects.toThrow('/setproject');
      expect(mockResolveContinuationWorkflow).not.toHaveBeenCalled();
      expect(mockCreateWorkflowRun).not.toHaveBeenCalled();
      expect(executor.executeWorkflow).not.toHaveBeenCalled();
    } finally {
      scopeSpy.mockReturnValue(undefined);
    }
  });

  it('passes the registration choice while leaving this run base unset', async () => {
    await workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', {
      noWorktree: true,
      registrationBaseBranch: 'release',
    });
    expect(core.registerRepository).toHaveBeenCalledWith(childRoot, { baseBranch: 'release' });
    expectChildExecution();
  });

  it.each([{ noWorktree: true }, { detach: true }])(
    'refuses to launch when a newly registered project cannot be read back (%j)',
    async options => {
      (codebases.getCodebase as ReturnType<typeof mock>).mockResolvedValue(null);
      await expect(
        workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', options)
      ).rejects.toThrow('cb-child');
      expect(mockCreateWorkflowRun).not.toHaveBeenCalled();
      expect(executor.executeWorkflow).not.toHaveBeenCalled();
    }
  );

  it.each(['missing', 'error'] as const)(
    'requires the supplied project ID when its lookup is %s',
    async mode => {
      const lookup = codebases.getCodebase as ReturnType<typeof mock>;
      if (mode === 'error') lookup.mockRejectedValue(new Error('stored project lookup failed'));
      else lookup.mockResolvedValue(null);
      (core.registerRepository as ReturnType<typeof mock>).mockClear();
      await expect(
        workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', {
          noWorktree: true,
          codebaseId: 'stored-project',
        })
      ).rejects.toThrow(mode === 'error' ? 'project lookup failed' : 'stored-project');
      expect(core.registerRepository).not.toHaveBeenCalled();
      expect(mockCreateWorkflowRun).not.toHaveBeenCalled();
      expect(executor.executeWorkflow).not.toHaveBeenCalled();
    }
  );

  it('uses the supplied project ID even when the path matches another project', async () => {
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue(parent);
    await workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', {
      noWorktree: true,
      codebaseId: child.id,
    });
    expectChildExecution();
  });

  it('a registration failure is fatal instead of running unregistered', async () => {
    (core.registerRepository as ReturnType<typeof mock>).mockRejectedValueOnce(
      new Error("EACCES: permission denied, mkdir '/w/_local/child'")
    );
    const error = await captureError(
      workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', { noWorktree: true })
    );
    expect(error.message).toContain('project registration failed');
    expect(executor.executeWorkflow).not.toHaveBeenCalled();
  });

  it('rejects a registration choice for an existing project', async () => {
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue(child);
    await expect(
      workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', {
        noWorktree: true,
        registrationBaseBranch: 'release',
      })
    ).rejects.toThrow('already registered');
    expect(core.registerRepository).not.toHaveBeenCalled();
  });

  it('rejects a registration choice for a folder project', async () => {
    (core.registerFolder as ReturnType<typeof mock>).mockClear();
    (git.findRepoRoot as ReturnType<typeof mock>).mockResolvedValue(null);
    await expect(
      workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', {
        noWorktree: true,
        folder: true,
        registrationBaseBranch: 'release',
      })
    ).rejects.toThrow('Folder projects have no base branch');
    expect(core.registerFolder).not.toHaveBeenCalled();
  });

  for (const incompatible of [
    { adoptRunId: 'old' },
    { supersedesRunId: 'old' },
    { dryRun: true },
  ]) {
    it(`rejects registration choice with ${Object.keys(incompatible)[0]}`, async () => {
      await expect(
        workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', {
          ...incompatible,
          registrationBaseBranch: 'release',
        })
      ).rejects.toThrow('initial registration');
      expect(core.registerRepository).not.toHaveBeenCalled();
    });
  }

  it('registers an unregistered child from its nearest Git root', async () => {
    await workflowRunCommand(createTestWorkflowHost(), `${childRoot}/tools`, 'probe', 'go', {
      noWorktree: true,
    });
    expect(core.registerRepository).toHaveBeenCalledWith(childRoot, { baseBranch: undefined });
    expectChildExecution();
  });

  it('registers the child even when the workflow disables worktrees', async () => {
    mockDiscoverWorkflowsWithConfig.mockResolvedValue({
      workflows: [makeTestWorkflowWithSource({ name: 'probe', worktree: { enabled: false } })],
      errors: [],
    });
    await workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go');
    expect(core.registerRepository).toHaveBeenCalledWith(childRoot, { baseBranch: undefined });
    expectChildExecution();
  });

  it('registers the child during detached preflight and attributes the pending run', async () => {
    const spawnSpy = spyOn(Bun, 'spawn').mockReturnValue(createDetachedChildFixture().child);
    jest.useFakeTimers();
    try {
      const command = workflowRunCommand(
        createTestWorkflowHost(),
        `${childRoot}/tools`,
        'probe',
        'go',
        {
          detach: true,
          noWorktree: true,
        }
      );
      await finishStartupWindow(command, spawnSpy);
      expect(runConversationDb.getOrCreateConversation).not.toHaveBeenCalled();
      expect(mockCreateWorkflowRun).toHaveBeenCalledWith(
        expect.objectContaining({ codebase_id: child.id })
      );
      expect(core.registerRepository).toHaveBeenCalledWith(childRoot, { baseBranch: undefined });
    } finally {
      jest.useRealTimers();
      spawnSpy.mockRestore();
    }
  });

  for (const cwd of [childRoot, `${childRoot}/tools`]) {
    it(`reuses the registered repository from ${cwd}`, async () => {
      (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockImplementation(
        async (path: string) => (path === childRoot ? child : path === '/parent' ? parent : null)
      );
      await workflowRunCommand(createTestWorkflowHost(), cwd, 'probe', 'go', { noWorktree: true });
      expect(core.registerRepository).not.toHaveBeenCalled();
      expectChildExecution();
    });
  }

  it('maps a linked worktree subdirectory to the registered primary checkout', async () => {
    const worktree = '/parent/worktrees/child-probe';
    (git.findRepoRoot as ReturnType<typeof mock>).mockResolvedValue(worktree);
    (git.getCanonicalRepoPath as ReturnType<typeof mock>).mockImplementation(
      async (path: string) => (path === worktree ? childRoot : path)
    );
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockImplementation(
      async (path: string) => (path === childRoot ? child : path === '/parent' ? parent : null)
    );
    await workflowRunCommand(createTestWorkflowHost(), `${worktree}/tools`, 'probe', 'go', {
      noWorktree: true,
    });
    expect(core.registerRepository).not.toHaveBeenCalled();
    expectChildExecution();
  });

  it('uses the resolver for canonical lookup and registers the repository root', async () => {
    // Git prints `C:/...` on Windows while `default_cwd` is stored canonically.
    const gitSpelling = 'C:/parent/projects/child';
    (git.findRepoRoot as ReturnType<typeof mock>).mockResolvedValue(gitSpelling);
    mockCanonicalPath.mockImplementation(async (path: string) =>
      path === gitSpelling ? childRoot : path
    );
    try {
      await workflowRunCommand(createTestWorkflowHost(), `${childRoot}/tools`, 'probe', 'go', {
        noWorktree: true,
      });
      expect(codebases.findCodebaseByDefaultCwd).toHaveBeenCalledWith(childRoot);
      expect(codebases.findCodebaseByDefaultCwd).not.toHaveBeenCalledWith(gitSpelling);
      expect(core.registerRepository).toHaveBeenCalledWith(childRoot, {
        name: undefined,
        baseBranch: undefined,
      });
      expectChildExecution();
    } finally {
      mockCanonicalPath.mockReset().mockImplementation(async (path: string) => path);
    }
  });

  for (const options of [
    { folder: true, noWorktree: true },
    { folder: true, detach: true },
  ]) {
    it(`explicit folder lookup failure stops execution before registration (${JSON.stringify(options)})`, async () => {
      const registerFolder = core.registerFolder as ReturnType<typeof mock>;
      registerFolder.mockClear();
      (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockRejectedValueOnce(
        new Error('registration lookup unavailable')
      );
      await expect(
        workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', options)
      ).rejects.toThrow('registration lookup unavailable');
      expect(registerFolder).not.toHaveBeenCalled();
      expect(core.registerRepository).not.toHaveBeenCalled();
      expect(executor.executeWorkflow).not.toHaveBeenCalled();
      expect(git.findRepoRoot).not.toHaveBeenCalled();
    });
  }

  it('retains prefix resolution for a non-Git folder subdirectory', async () => {
    (git.findRepoRoot as ReturnType<typeof mock>).mockResolvedValue(null);
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue(null);
    (codebases.findCodebaseByPathPrefix as ReturnType<typeof mock>).mockResolvedValue({
      id: 'cb-folder',
      name: 'folder',
      default_cwd: '/folder',
      kind: 'folder',
    });
    await workflowRunCommand(createTestWorkflowHost(), '/folder/tools', 'probe', 'go');
    expect(codebases.findCodebaseByPathPrefix).toHaveBeenCalledWith('/folder/tools');
    expect(core.registerRepository).not.toHaveBeenCalled();
    expect(
      (executor.executeWorkflow as ReturnType<typeof mock>).mock.calls.at(-1)?.[7]
    ).toMatchObject({ codebaseId: 'cb-folder' });
  });

  for (const options of [{ noWorktree: true }, { detach: true }, { codebaseId: 'legacy' }]) {
    it(`treats an invalid stored path as terminal with ${JSON.stringify(options)}`, async () => {
      const error = new InvalidCodebaseDefaultCwdError('legacy', 'projects/repo');
      if ('codebaseId' in options) {
        (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValue(null);
        (codebases.getCodebase as ReturnType<typeof mock>).mockRejectedValueOnce(error);
      } else {
        (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockRejectedValueOnce(
          error
        );
      }
      await expect(
        workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go', options)
      ).rejects.toThrow(error.message);
      expect(core.registerRepository).not.toHaveBeenCalled();
      expect(executor.executeWorkflow).not.toHaveBeenCalled();
    });
  }

  it('surfaces checkout identity errors without parent fallback or registration', async () => {
    (git.getCanonicalRepoPath as ReturnType<typeof mock>).mockRejectedValueOnce(
      new Error('checkout identity unavailable')
    );
    await expect(
      workflowRunCommand(createTestWorkflowHost(), childRoot, 'probe', 'go')
    ).rejects.toThrow('checkout identity unavailable');
    expect(core.registerRepository).not.toHaveBeenCalled();
  });
});

describe('workflowRunCommand — isolation and worktree flags', () => {
  type Mocked = ReturnType<typeof mock>;
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  const assist = makeTestWorkflowWithSource({ name: 'assist', description: 'Help' });
  const triage = makeTestWorkflowWithSource({ name: 'triage', worktree: { enabled: false } });

  function discovers(workflow = assist): void {
    mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({ workflows: [workflow], errors: [] });
  }

  /** Queues one run of `workflow` from /test/path, a registered repo project. */
  function primeRepoRun(project: Record<string, unknown> = {}, workflow = assist): void {
    discovers(workflow);
    (codebases.findCodebaseByDefaultCwd as Mocked).mockResolvedValueOnce({
      id: 'cb-123',
      default_cwd: '/test/path',
      ...project,
    });
  }

  function primeFolderProject(): void {
    (codebases.findCodebaseByDefaultCwd as Mocked).mockResolvedValueOnce({
      id: 'cb-folder',
      name: 'platform',
      default_cwd: '/test/path',
      kind: 'folder',
    });
  }

  /** Queues the active worktree `--branch my-feature` reuses. */
  function primeReusedWorktree(branchName: string): void {
    (git.getCurrentBranchStrict as Mocked).mockResolvedValueOnce('my-feature');
    (isolationDb.findActiveByWorkflow as Mocked).mockResolvedValueOnce({
      id: 'env-1',
      working_path: '/worktrees/feat',
      provider: 'worktree',
      branch_name: branchName,
      workflow_type: 'task',
      workflow_id: 'my-feature',
    });
  }

  function worktreesCreated(): number {
    return (isolation.getIsolationProvider as Mocked).mock.results.reduce(
      (count, result) =>
        count + ((result.value as { create?: Mocked }).create?.mock.calls.length ?? 0),
      0
    );
  }

  function lastCreateRequest(): Record<string, unknown> {
    const provider = (isolation.getIsolationProvider as Mocked).mock.results.at(-1)?.value as {
      create: Mocked;
    };
    return provider.create.mock.calls.at(-1)?.[0] as Record<string, unknown>;
  }

  function lastExecuteOptions(): Record<string, unknown> {
    const args = (executor.executeWorkflow as Mocked).mock.calls.at(-1) as unknown[];
    return args[args.length - 1] as Record<string, unknown>;
  }

  async function withWarnings(body: (warnings: () => string) => Promise<void>): Promise<void> {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await body(() => warnSpy.mock.calls.flat().join('\n'));
    } finally {
      warnSpy.mockRestore();
    }
  }

  it('should throw when codebase lookup fails (isolation is default)', async () => {
    // A worktree run looks its project up to plan its definitions, before discovery.
    (codebases.findCodebaseByDefaultCwd as Mocked).mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello')
    ).rejects.toThrow('Cannot run workflow: project lookup failed');
  });

  it('refuses a failed project lookup with --no-worktree before execution', async () => {
    discovers();
    (executor.executeWorkflow as Mocked).mockClear();
    (codebases.findCodebaseByDefaultCwd as Mocked).mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
        noWorktree: true,
      })
    ).rejects.toThrow('project lookup failed');
    expect(executor.executeWorkflow).not.toHaveBeenCalled();
  });

  it('passes --from as a new task branch start point', async () => {
    primeRepoRun();

    await workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
      branchName: 'test-adapters',
      fromBranch: 'feature/extract-adapters',
    });

    expect(lastCreateRequest()).toMatchObject({
      workflowType: 'task',
      identifier: 'test-adapters',
      taskBranch: { kind: 'new', branch: 'test-adapters', fromBranch: 'feature/extract-adapters' },
    });
  });

  it.each([
    [{ branchName: 'test-branch' }, 'mutually exclusive'],
    [{ fromBranch: 'dev' }, '--from/--from-branch has no effect'],
    [{ baseBranch: 'epic/foo' }, '--base has no effect'],
  ] as const)('refuses %j with --no-worktree', async (flag, refusal) => {
    discovers();
    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
        ...flag,
        noWorktree: true,
      })
    ).rejects.toThrow(refusal);
  });

  // ── Folder projects ──────────────────────────────────────────────────────
  it('registers a folder project and runs in place with --folder', async () => {
    discovers();
    // No codebase found → auto-register as folder (registerFolder mock returns cb-folder)
    (codebases.findCodebaseByDefaultCwd as Mocked).mockResolvedValueOnce(null);
    (codebases.getCodebase as Mocked).mockResolvedValueOnce({
      id: 'cb-folder',
      name: 'platform',
      default_cwd: '/test/path',
      kind: 'folder',
    });
    const registerBefore = (core.registerFolder as Mocked).mock.calls.length;
    const createdBefore = worktreesCreated();

    await workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'do it', {
      folder: true,
    });

    // Explicit folder registration also applies to git roots.
    expect((core.registerFolder as Mocked).mock.calls.length).toBe(registerBefore + 1);
    expect((executor.executeWorkflow as Mocked).mock.calls.at(-1)?.[3]).toBe('/test/path');
    expect(worktreesCreated()).toBe(createdBefore);
  });

  // A folder project creates no worktree, so --base cannot drive a cut-from, but it
  // would still reach $BASE_BRANCH. Half-applied is worse than rejected.
  it.each([{ branchName: 'feature-x' }, { baseBranch: 'epic/foo' }])(
    'rejects %j against a registered folder project',
    async flag => {
      discovers();
      primeFolderProject();
      await expect(
        workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', flag)
      ).rejects.toThrow('Worktree options require a git-repo project');
    }
  );

  it('rejects --folder --branch synchronously (flag-based, before any DB/registration)', async () => {
    discovers();
    const registerBefore = (core.registerFolder as Mocked).mock.calls.length;

    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
        folder: true,
        branchName: 'x',
      })
    ).rejects.toThrow('Worktree options require a git-repo project');
    expect((core.registerFolder as Mocked).mock.calls.length).toBe(registerBefore);
  });

  it('rejects a worktree-pinned workflow against a registered folder project', async () => {
    discovers(makeTestWorkflowWithSource({ name: 'assist', worktree: { enabled: true } }));
    primeFolderProject();

    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {})
    ).rejects.toThrow('requires a worktree');
  });

  it('gives two starts of one workflow at the same clock value different generated branches', async () => {
    // Each start captures its source under its own run id; the harness stub returns one fixed id.
    const prepareWorkflowSource = (await import('@archon/workflows/run-source'))
      .prepareWorkflowSource as Mocked;
    const capture = (await prepareWorkflowSource()) as { runId: string };
    const clock = spyOn(Date, 'now').mockReturnValue(1_794_000_000_000);
    const identifiers: string[] = [];
    try {
      for (const runId of ['run-first-start', 'run-second-start']) {
        prepareWorkflowSource.mockResolvedValueOnce({ ...capture, runId });
        primeRepoRun();
        await workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {});
        const request = lastCreateRequest();
        expect(request.workflowType).toBe('task');
        identifiers.push(request.identifier as string);
      }
    } finally {
      clock.mockRestore();
    }
    const branches = identifiers.map(identifier => isolation.generatedTaskBranch(identifier));
    expect(new Set(identifiers).size).toBe(2);
    expect(new Set(branches).size).toBe(2);
  });

  it('keeps a failed worktree launch queryable and retains its source without executing nodes', () =>
    recordCapturedSourceCalls(async capturedSourceOwnerCalls => {
      const workflowDb = await import('@archon/core/db/workflows');
      primeRepoRun({ id: 'cb-setup' });
      const create = mock(async () => {
        expect(mockCreateWorkflowRun.mock.calls.at(-1)?.[0]).toMatchObject({ id: 'test-run-id' });
        throw new Error('post-create failed with exit code 7');
      });
      (isolation.getIsolationProvider as Mocked).mockReturnValueOnce({
        create,
        healthCheck: async () => true,
      });
      const executeCount = (executor.executeWorkflow as Mocked).mock.calls.length;
      await expect(
        workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'go')
      ).rejects.toThrow('exit code 7');
      expect((executor.executeWorkflow as Mocked).mock.calls).toHaveLength(executeCount);
      expect(workflowDb.failWorkflowRun).toHaveBeenCalledWith(
        'test-run-id',
        expect.stringContaining('exit code 7'),
        { exitReason: 'launch_failed' }
      );
      expect(capturedSourceOwnerCalls).toContain('adopt');
      expect(capturedSourceOwnerCalls.some(call => call.startsWith('reclaim:'))).toBe(false);
    }));

  it('records a preparation failure before releasing its live-owner lock', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    primeRepoRun({ id: 'cb-owner' });
    (isolation.configureIsolation as Mocked)
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('child resolver configuration failed');
      });
    const closesBefore = mockRunLiveOwnerClose.mock.calls.length;
    (workflowDb.failWorkflowRun as Mocked).mockImplementationOnce(async () => {
      expect(mockRunLiveOwnerClose.mock.calls).toHaveLength(closesBefore);
      return { failed: true };
    });
    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'go')
    ).rejects.toThrow('child resolver configuration failed');
    expect(mockRunLiveOwnerClose.mock.calls).toHaveLength(closesBefore + 1);
  });

  it.each([
    { name: 'assist', options: { noWorktree: true } },
    { name: 'triage', options: {} },
    { name: 'triage', options: { noWorktree: true } },
  ])('runs $name in the live checkout with $options', async ({ name, options }) => {
    primeRepoRun({}, name === 'triage' ? triage : assist);
    const createdBefore = worktreesCreated();

    await workflowRunCommand(createTestWorkflowHost(), '/test/path', name, 'go', options);

    expect(worktreesCreated()).toBe(createdBefore);
  });

  // -------------------------------------------------------------------------
  // Auto-registration failure → truthful CLI error
  // -------------------------------------------------------------------------

  it('surfaces auto-registration failures on a continuation instead of claiming the repo is invalid', async () => {
    discovers();
    (codebases.findCodebaseByDefaultCwd as Mocked).mockResolvedValueOnce(null);
    // The run's project lookup and registration each ask Git for the repository root.
    (git.findRepoRoot as Mocked)
      .mockResolvedValueOnce('/test/path')
      .mockResolvedValueOnce('/test/path');
    (core.registerRepository as Mocked).mockRejectedValueOnce(
      new Error("EACCES: permission denied, mkdir '/home/test/.archon/workspaces/acme'")
    );

    const error = await captureError(
      workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
        resume: true,
      })
    );

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('Cannot run workflow: project registration failed.');
    expect(error.message).toContain('EACCES: permission denied');
    expect(error.message).not.toContain('Not in a git repository');
  });

  // -------------------------------------------------------------------------
  // Workflow-level `worktree.enabled` policy
  // -------------------------------------------------------------------------

  // A live-checkout run cuts no worktree, so --base can only half-apply: it would
  // still move $BASE_BRANCH. Reject it like --from.
  it.each([{ branchName: 'feat-x' }, { fromBranch: 'dev' }, { baseBranch: 'epic/foo' }])(
    'refuses %j for a workflow that pins worktree.enabled: false',
    async flag => {
      discovers(triage);
      await expect(
        workflowRunCommand(createTestWorkflowHost(), '/test/path', 'triage', 'go', flag)
      ).rejects.toThrow(/worktree\.enabled: false/);
    }
  );

  it('throws when workflow pins worktree.enabled: true but caller passes --no-worktree', async () => {
    discovers(makeTestWorkflowWithSource({ name: 'build', worktree: { enabled: true } }));

    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/test/path', 'build', 'go', {
        noWorktree: true,
      })
    ).rejects.toThrow(/worktree\.enabled: true/);
  });

  it('throws when isolation cannot be created due to missing codebase', async () => {
    discovers();
    (codebases.findCodebaseByDefaultCwd as Mocked).mockResolvedValueOnce(null);
    (git.findRepoRoot as Mocked).mockResolvedValueOnce(null);

    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {})
    ).rejects.toThrow('Cannot create worktree: not in a git repository');
  });

  it('warns about and adopts a reused worktree with a mismatched base branch', async () => {
    primeRepoRun();
    primeReusedWorktree('feature-old');
    (git.isAncestorOf as Mocked).mockResolvedValueOnce(false);

    await withWarnings(async warnings => {
      await workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
        branchName: 'my-feature',
      });
      expect(warnings()).toContain("not based on 'dev'");
    });
    expect(isolationDb.updateMetadata).toHaveBeenCalledWith(
      'env-1',
      { adopted: true, worktree_registration_id: expect.any(String) },
      expect.objectContaining({ id: 'env-1' })
    );
  });

  it('refuses a --from the reused worktree does not contain before recording adoption', async () => {
    primeRepoRun();
    primeReusedWorktree('my-feature');
    const refusal = new Error('--from dev is not in its history');
    mockRefuseUnappliedStartPoint.mockRejectedValueOnce(refusal);
    (isolationDb.updateMetadata as Mocked).mockClear();
    (executor.executeWorkflow as Mocked).mockClear();

    await expect(
      workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
        branchName: 'my-feature',
        fromBranch: ' dev ',
      })
    ).rejects.toBe(refusal);
    expect(mockRefuseUnappliedStartPoint).toHaveBeenLastCalledWith(
      '/test/path',
      '/worktrees/feat',
      'my-feature',
      'dev'
    );
    expect(isolationDb.updateMetadata).not.toHaveBeenCalled();
    expect(executor.executeWorkflow).not.toHaveBeenCalled();
  });

  // --base is partly applied on reuse: the cut-from is fixed, but $BASE_BRANCH still
  // moves, and the reused worktree is judged against the dispatched base, not repo config.
  it('validates a reused worktree against --base and says the cut-from did not change', async () => {
    primeRepoRun();
    primeReusedWorktree('feature-old');
    (git.isAncestorOf as Mocked).mockResolvedValueOnce(false);

    await withWarnings(async warnings => {
      await workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
        branchName: 'my-feature',
        baseBranch: 'epic/foo',
      });
      expect(git.isAncestorOf).toHaveBeenCalledWith('/worktrees/feat', 'origin/epic/foo');
      expect(warnings()).toContain('did not change the cut-from');
    });
  });

  it('validates an automatic reused worktree against the configured upstream remote', async () => {
    primeRepoRun();
    primeReusedWorktree('feature-valid');
    (core.loadRepoConfig as Mocked).mockResolvedValueOnce({ worktree: { remote: 'upstream' } });

    await withWarnings(async warnings => {
      await workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
        branchName: 'my-feature',
      });
      expect(git.getDefaultBranch).toHaveBeenCalledWith('/test/path', 'upstream');
      expect(git.isAncestorOf).toHaveBeenCalledWith('/worktrees/feat', 'upstream/dev');
      expect(warnings()).not.toContain('not based on');
    });
  });

  it('uses codebase default_branch for reuse validation instead of git auto-detection', async () => {
    primeRepoRun({ default_branch: 'develop' });
    primeReusedWorktree('feature-old');
    (git.isAncestorOf as Mocked).mockResolvedValueOnce(false);

    await withWarnings(async warnings => {
      await workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
        branchName: 'my-feature',
      });
      expect(warnings()).toContain("not based on 'develop'");
    });
  });

  it.each(['develop', null])(
    'threads the stored default branch (%s) into provider.create and executeWorkflow opts',
    async defaultBranch => {
      primeRepoRun({ default_branch: defaultBranch });

      await workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {});

      expect(lastCreateRequest().baseBranch).toBe(defaultBranch ?? undefined);
      // executeWorkflow opts carry the same fallback for $BASE_BRANCH
      expect(lastExecuteOptions().baseBranch).toBe(defaultBranch ?? undefined);
    }
  );

  it('cuts a run whose definitions came from the base branch at the commit they were read at', async () => {
    primeRepoRun();
    mockLayeredDefinitions.definitions = {
      from: 'base',
      remote: 'origin',
      branch: 'dev',
      commit: 'c'.repeat(40),
      merge_base: 'c'.repeat(40),
      checkout: '/test/path',
      local_files: [],
    };
    try {
      await workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {});
    } finally {
      mockLayeredDefinitions.definitions = undefined;
    }

    expect(lastCreateRequest()).toMatchObject({
      startCommit: { commit: 'c'.repeat(40), branch: 'dev' },
    });
  });

  it('threads --base override into provider.create (baseOverride) and executeWorkflow opts (PR target)', async () => {
    primeRepoRun({ default_branch: 'develop' });

    await workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
      baseBranch: 'epic/foo',
    });

    // The flag rides its own `baseOverride` channel so it outranks config and the
    // codebase default; `baseBranch` keeps the codebase default as the fallback, in
    // the provider request and in executeWorkflow alike. Asserting the flag in
    // `baseBranch` would pass while $BASE_BRANCH still resolved to repo config (see
    // the 'baseOverride over repo config' case in
    // packages/workflows/src/executor.dispatch.test.ts, which covers the resolution).
    expect(lastCreateRequest()).toMatchObject({ baseOverride: 'epic/foo', baseBranch: 'develop' });
    expect(lastExecuteOptions()).toMatchObject({ baseOverride: 'epic/foo', baseBranch: 'develop' });
  });

  it('lets --from win the cut-from while --base still drives the PR target', async () => {
    primeRepoRun({ default_branch: 'develop' });

    await workflowRunCommand(createTestWorkflowHost(), '/test/path', 'assist', 'hello', {
      fromBranch: 'origin/release/2.0',
      baseBranch: 'dev',
    });

    // Intentional: --from is the lever that decouples the cut-from from the PR target
    // ("branch from release/2.0, open the PR against dev"), so the pair is unguarded.
    expect(lastCreateRequest()).toMatchObject({
      taskBranch: { kind: 'new', fromBranch: 'origin/release/2.0' },
      baseOverride: 'dev',
    });
    expect(lastExecuteOptions().baseOverride).toBe('dev');
  });

  it('threads codebase name into provider.create so single-segment checkout paths resolve', async () => {
    // Single-segment checkout path: the stored owner/repo name must reach the provider
    // so worktrees use the registered identity, not the _local/<basename> fallback.
    discovers();
    (codebases.findCodebaseByDefaultCwd as Mocked).mockResolvedValueOnce({
      id: 'cb-123',
      name: 'owner/repo',
      default_cwd: '/workspace',
      default_branch: 'main',
    });

    await workflowRunCommand(createTestWorkflowHost(), '/workspace', 'assist', 'hello', {});

    expect(lastCreateRequest().codebaseName).toBe('owner/repo');
  });
});
