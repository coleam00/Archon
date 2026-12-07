import { resolve } from 'node:path';
import { IsolationFailure } from './errors';
import { GitFailure } from '@archon/git';
import { describe, test, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import * as git from '@archon/git';

const mockWarn = mock<(...args: unknown[]) => void>(() => undefined);
const mockCleanupError = mock<(...args: unknown[]) => void>(() => undefined);
const mockCleanupInfo = mock<(...args: unknown[]) => void>(() => undefined);

// Mock logger to suppress noisy output
mock.module('@archon/paths', () => ({
  createLogger: () => ({
    fatal: () => undefined,
    error: mockCleanupError,
    warn: mockWarn,
    info: mockCleanupInfo,
    debug: () => undefined,
    trace: () => undefined,
    child: () => undefined,
  }),
}));

import { IsolationResolver } from './resolver';
import { MissingProjectDirectoryError } from './errors';
import type { IsolationResolverDeps } from './resolver';
import type { IIsolationStore } from './store';
import type {
  DestroyResult,
  IsolationEnvironmentRow,
  WorktreeCreationEnvironment,
  IsolationRequest,
  ResolutionMethod,
} from './types';
import { readWorktreeBaseBranch, runHolder, WorktreeRegistrationChangedError } from './types';

function makeEnvRow(overrides?: Partial<IsolationEnvironmentRow>): IsolationEnvironmentRow {
  return {
    id: 'env-1',
    codebase_id: 'cb-1',
    workflow_type: 'issue',
    workflow_id: '42',
    provider: 'worktree',
    working_path: '/worktrees/issue-42',
    branch_name: 'issue-42',
    status: 'active',
    created_at: new Date(),
    created_by_platform: 'web',
    created_by_user_id: null,
    metadata: {},
    ...overrides,
  };
}

/** `markDestroyed` observes what the default removal claim retires. */
function makeMockStore(
  overrides?: Partial<IIsolationStore> & {
    markDestroyed?: (observed: IsolationEnvironmentRow) => Promise<void>;
  }
): IIsolationStore {
  const { markDestroyed, ...storeOverrides } = overrides ?? {};
  return {
    getById: async () => null,
    findActiveByWorkflow: async () => null,
    listActive: async () => [],
    create: async env =>
      makeEnvRow({
        codebase_id: env.codebase_id,
        workflow_type: env.workflow_type,
        workflow_id: env.workflow_id,
        working_path: env.working_path,
        branch_name: env.branch_name,
        ...(env.metadata ? { metadata: env.metadata } : {}),
      }),
    updateStatus: async () => undefined,
    readCheckoutHolder: async () => null,
    withCheckoutRemoval: async (observed, _lease, remove) => ({
      kind: 'claimed',
      result: await remove(() => markDestroyed?.(observed) ?? Promise.resolve()),
    }),
    updateMetadata: async () => undefined,
    countActiveByCodebase: async () => 0,
    ...storeOverrides,
  };
}

function makeMockProvider() {
  return {
    providerType: 'worktree' as const,
    create: async (_request: unknown): Promise<WorktreeCreationEnvironment> => ({
      id: '/worktrees/new-branch',
      provider: 'worktree',
      workingPath: '/worktrees/new-branch',
      branchName: git.toBranchName('new-branch'),
      status: 'active',
      createdAt: new Date(),
      metadata: {
        provenance: 'created',
        adopted: false,
        creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
        branchCreated: true,
      },
    }),
    destroy: async () => ({
      worktreeRemoved: true,
      branchDeleted: null,
      remoteBranchDeleted: null,
      directoryClean: true,
      warnings: [],
    }),
    healthCheck: async () => true,
  };
}

const defaultCodebase = { id: 'cb-1', defaultCwd: '/repos/myrepo', name: 'my-repo' };

describe('IsolationResolver', () => {
  test('refuses non-worktree records without adoption metadata or warnings', async () => {
    const exists = spyOn(git, 'worktreeExists').mockResolvedValue(true);
    const updateMetadata = mock(async () => {});
    const env = makeEnvRow({ provider: 'container' });
    const resolver = createResolver({
      store: makeMockStore({
        getById: async () => env,
        updateMetadata,
      }),
    });
    try {
      await expect(
        resolver.resolve({
          existingEnvId: env.id,
          codebase: defaultCodebase,
          platformType: 'cli',
        })
      ).rejects.toThrow('is not a worktree');
      expect(updateMetadata).not.toHaveBeenCalled();
      expect(mockWarn.mock.calls.filter(([, event]) => event === 'worktree_adopted')).toHaveLength(
        0
      );
    } finally {
      exists.mockRestore();
    }
  });

  test('a failed adoption write refuses reuse and emits no success warning', async () => {
    const exists = spyOn(git, 'worktreeExists').mockResolvedValue(true);
    const create = mock(async () => makeEnvRow());
    const resolver = createResolver({
      store: makeMockStore({
        getById: async () => makeEnvRow(),
        updateMetadata: async () => {
          throw new Error('adoption write failed');
        },
        create,
      }),
    });
    try {
      await expect(
        resolver.resolve({ existingEnvId: 'env-1', codebase: defaultCodebase, platformType: 'cli' })
      ).rejects.toThrow('adoption write failed');
      expect(create).not.toHaveBeenCalled();
      expect(mockWarn.mock.calls.filter(([, event]) => event === 'worktree_adopted')).toHaveLength(
        0
      );
    } finally {
      exists.mockRestore();
    }
  });

  let worktreeExistsSpy: ReturnType<typeof spyOn>;
  let getCanonicalSpy: ReturnType<typeof spyOn>;
  let findWorktreeByBranchSpy: ReturnType<typeof spyOn>;
  let isAncestorOfSpy: ReturnType<typeof spyOn>;
  let verifyWorktreeOwnershipSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    mockWarn.mockClear();
    worktreeExistsSpy = spyOn(git, 'worktreeExists').mockResolvedValue(true);
    getCanonicalSpy = spyOn(git, 'getCanonicalRepoPath').mockResolvedValue(
      '/repos/myrepo' as git.RepoPath
    );
    findWorktreeByBranchSpy = spyOn(git, 'findWorktreeByBranch').mockResolvedValue(null);
    isAncestorOfSpy = spyOn(git, 'isAncestorOf').mockResolvedValue(true);
    // Default: ownership verification passes. Tests that exercise cross-clone
    // behavior override this with a rejection.
    verifyWorktreeOwnershipSpy = spyOn(git, 'verifyWorktreeOwnership').mockResolvedValue(undefined);
  });

  afterEach(() => {
    worktreeExistsSpy.mockRestore();
    getCanonicalSpy.mockRestore();
    findWorktreeByBranchSpy.mockRestore();
    isAncestorOfSpy.mockRestore();
    verifyWorktreeOwnershipSpy.mockRestore();
  });

  function createResolver(overrides?: Partial<IsolationResolverDeps>): IsolationResolver {
    return new IsolationResolver({
      store: makeMockStore(),
      provider: makeMockProvider(),
      ...overrides,
    });
  }

  test('passes the setup executor as transient creation context', async () => {
    const provider = makeMockProvider();
    const create = spyOn(provider, 'create');
    const setupExecutor = async (): Promise<void> => {};
    const resolver = createResolver({ provider });
    await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      platformType: 'web',
      setupExecutor,
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ codebaseId: defaultCodebase.id }),
      setupExecutor
    );
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('setupExecutor');
  });

  test('existing env valid — returns resolved with method existing', async () => {
    const env = makeEnvRow();
    const resolver = createResolver({
      store: makeMockStore({ getById: async () => env }),
    });

    const result = await resolver.resolve({
      existingEnvId: 'env-1',
      codebase: defaultCodebase,
      platformType: 'web',
    });

    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.method.type).toBe('existing');
      expect(result.env.id).toBe('env-1');
      expect(result.cwd).toBe('/worktrees/issue-42');
    }
  });

  test.each(['existing', 'workflow', 'linked'] as const)(
    'refuses a container from %s lookup before missing-path reconciliation',
    async lookup => {
      const env = makeEnvRow({ provider: 'container', branch_name: '' });
      const updateStatus = mock(async () => {});
      const resolver = createResolver({
        store: makeMockStore({
          getById: async () => env,
          findActiveByWorkflow: async (_id, type) =>
            lookup === 'workflow' || type === 'issue' ? env : null,
          updateStatus,
        }),
      });
      worktreeExistsSpy.mockResolvedValue(false);
      await expect(
        resolver.resolve({
          existingEnvId: lookup === 'existing' ? env.id : null,
          codebase: defaultCodebase,
          platformType: 'web',
          hints: { workflowType: 'pr', workflowId: '42', linkedIssues: [10] },
        })
      ).rejects.toThrow('not a worktree');
      expect(worktreeExistsSpy).not.toHaveBeenCalled();
      expect(updateStatus).not.toHaveBeenCalled();
    }
  );

  test('existing env stale (not on disk) — returns stale_cleaned', async () => {
    const env = makeEnvRow();
    worktreeExistsSpy.mockResolvedValue(false);

    const resolver = createResolver({
      store: makeMockStore({ getById: async () => env }),
    });

    const result = await resolver.resolve({
      existingEnvId: 'env-1',
      codebase: defaultCodebase,
      platformType: 'web',
    });

    expect(result.status).toBe('stale_cleaned');
    if (result.status === 'stale_cleaned') {
      expect(result.previousEnvId).toBe('env-1');
    }
  });

  test('a missing checkout something still holds stops resolution instead of being replaced', async () => {
    const env = makeEnvRow({ workflow_type: 'issue', workflow_id: '42' });
    worktreeExistsSpy.mockResolvedValue(false);
    const created: unknown[] = [];
    const resolver = createResolver({
      store: makeMockStore({
        getById: async () => env,
        findActiveByWorkflow: async () => env,
        create: async (...args) => {
          created.push(args);
          return env;
        },
        withCheckoutRemoval: async () => ({
          kind: 'held',
          holder: runHolder({ id: 'run-holding-1', status: 'running' }),
        }),
      }),
    });
    for (const request of [
      { existingEnvId: 'env-1' },
      { existingEnvId: null, hints: { workflowType: 'issue' as const, workflowId: '42' } },
    ]) {
      await expect(
        resolver.resolve({ ...request, codebase: defaultCodebase, platformType: 'web' })
      ).rejects.toThrow('run run-hold is running; its registration is kept');
    }
    expect(created).toEqual([]);
  });

  test('a missing checkout another route already retired is cleaned, not a conflict', async () => {
    const env = makeEnvRow();
    worktreeExistsSpy.mockResolvedValue(false);
    let current = env;
    const resolver = createResolver({
      store: makeMockStore({
        getById: async () => current,
        withCheckoutRemoval: async observed => {
          current = { ...env, status: 'destroyed' };
          throw new WorktreeRegistrationChangedError(observed.id);
        },
      }),
    });
    const resolve = () =>
      resolver.resolve({ existingEnvId: 'env-1', codebase: defaultCodebase, platformType: 'web' });
    expect((await resolve()).status).toBe('stale_cleaned');
    // A registration replaced since it was read is still a conflict.
    current = env;
    const replaced = { ...env, metadata: { worktree_registration_id: 'other' } };
    const conflicting = createResolver({
      store: makeMockStore({
        getById: async () => current,
        withCheckoutRemoval: async observed => {
          current = { ...replaced, status: 'destroyed' };
          throw new WorktreeRegistrationChangedError(observed.id);
        },
      }),
    });
    await expect(
      conflicting.resolve({
        existingEnvId: 'env-1',
        codebase: defaultCodebase,
        platformType: 'web',
      })
    ).rejects.toBeInstanceOf(WorktreeRegistrationChangedError);
  });

  test('existing env stale with no DB record — returns stale_cleaned', async () => {
    worktreeExistsSpy.mockResolvedValue(false);

    const resolver = createResolver({
      store: makeMockStore({ getById: async () => null }),
    });

    const result = await resolver.resolve({
      existingEnvId: 'env-1',
      codebase: defaultCodebase,
      platformType: 'web',
    });

    expect(result.status).toBe('stale_cleaned');
  });

  test('no codebase — returns none', async () => {
    const resolver = createResolver();

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: null,
      platformType: 'web',
    });

    expect(result.status).toBe('none');
    if (result.status === 'none') {
      expect(result.cwd).toBe('/workspace');
    }
  });

  test('folder project routes through the in-place backend — result byte-identical to the pre-seam early-return', async () => {
    const resolver = createResolver();

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: {
        id: 'cb-folder',
        defaultCwd: '/srv/ops-client',
        name: 'ops-client',
        kind: 'folder',
      },
      platformType: 'web',
    });

    // The seam (resolveFolderBackend → InPlaceBackend.prepare) must reproduce
    // EXACTLY the { status: 'none', cwd: <folder root> } shape the resolver
    // returned before the backend seam existed. Full-object equality guards the
    // zero-behavior-change contract against future drift.
    expect(result).toEqual({ status: 'none', cwd: '/srv/ops-client' });
  });

  test('repo kind (explicit) — proceeds to normal worktree resolution', async () => {
    const env = makeEnvRow();
    const resolver = createResolver({
      store: makeMockStore({
        findActiveByWorkflow: async (_cid, wt, wid) =>
          wt === 'issue' && wid === '42' ? env : null,
      }),
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: { ...defaultCodebase, kind: 'repo' },
      hints: { workflowType: 'issue', workflowId: '42' },
      platformType: 'web',
    });

    // kind: 'repo' must NOT short-circuit — it resolves a worktree as usual.
    expect(result.status).toBe('resolved');
  });

  test('workflow reuse — returns resolved with workflow_reuse method', async () => {
    const env = makeEnvRow();
    const resolver = createResolver({
      store: makeMockStore({
        findActiveByWorkflow: async (_cid, wt, wid) =>
          wt === 'issue' && wid === '42' ? env : null,
      }),
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: { workflowType: 'issue', workflowId: '42' },
      platformType: 'web',
    });

    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.method.type).toBe('workflow_reuse');
    }
  });

  test('linked issue reuse — returns resolved with issueNumber', async () => {
    const linkedEnv = makeEnvRow({
      id: 'env-linked',
      workflow_type: 'issue',
      workflow_id: '10',
      working_path: '/worktrees/issue-10',
    });

    const resolver = createResolver({
      store: makeMockStore({
        findActiveByWorkflow: async (_cid, wt, wid) =>
          wt === 'issue' && wid === '10' ? linkedEnv : null,
      }),
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: { workflowType: 'pr', workflowId: '55', linkedIssues: [10] },
      platformType: 'web',
    });

    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.method.type).toBe('linked_issue_reuse');
      if (result.method.type === 'linked_issue_reuse') {
        expect(result.method.issueNumber).toBe(10);
      }
    }
  });

  test('PR branch adoption — returns resolved with branch_adoption', async () => {
    findWorktreeByBranchSpy.mockResolvedValue('/worktrees/feature-branch' as git.WorktreePath);

    const adoptedEnv = makeEnvRow({
      working_path: '/worktrees/feature-branch',
      branch_name: 'feature-branch',
    });
    const create = mock(async (_input: Parameters<IIsolationStore['create']>[0]) => adoptedEnv);
    const resolver = createResolver({
      store: makeMockStore({
        create,
      }),
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: { workflowType: 'pr', workflowId: '99', prBranch: git.toBranchName('feature-branch') },
      platformType: 'web',
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].metadata).toEqual({
      adopted: true,
      adopted_from: 'skill',
      worktree_creation_id: null,
      worktree_branch_created: false,
    });
    expect(
      mockWarn.mock.calls.filter(([, event]) => event === 'isolation_worktree_adopted')
    ).toEqual([
      [
        // Recorded in canonical form, which on Windows gives a rootless fixture path a drive.
        { adoptedPath: resolve('/worktrees/feature-branch'), prBranch: 'feature-branch' },
        'isolation_worktree_adopted',
      ],
    ]);
    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.method.type).toBe('branch_adoption');
      if (result.method.type === 'branch_adoption') {
        expect(result.method.branch).toBe('feature-branch');
      }
    }
  });

  test('create new — returns resolved with created method and records the base it was cut from', async () => {
    // A canonical path distinct from defaultCwd proves the rollback proof
    // carries the canonical repo path, not the codebase's working path.
    const canonicalRepoPath = git.toRepoPath('/repos/canonical-myrepo');
    getCanonicalSpy.mockResolvedValue(canonicalRepoPath);
    let capturedRequest: { canonicalRepoPath?: unknown } | undefined;
    const provider = makeMockProvider();
    const resolver = createResolver({
      provider: {
        ...provider,
        create: async request => {
          capturedRequest = request as { canonicalRepoPath?: unknown };
          return { ...(await provider.create(request)), resolvedBaseBranch: 'trunk' };
        },
      },
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: { workflowType: 'issue', workflowId: '100' },
      platformType: 'web',
    });

    expect(capturedRequest?.canonicalRepoPath).toBe(canonicalRepoPath);
    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.method).toEqual({
        type: 'created',
        creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
        canonicalRepoPath,
        branchCreated: true,
      });
      // The record keeps the base, so every later reuse of the worktree can report it.
      expect(readWorktreeBaseBranch(result.env.metadata)).toBe('trunk');
    }
  });

  test('passes new-branch selection when creating task isolation', async () => {
    let capturedRequest: unknown;
    const resolver = createResolver({
      provider: {
        ...makeMockProvider(),
        create: async request => {
          capturedRequest = request;
          return {
            id: '/worktrees/new-branch',
            provider: 'worktree',
            workingPath: '/worktrees/new-branch',
            branchName: git.toBranchName('new-branch'),
            status: 'active',
            createdAt: new Date(),
            metadata: {
              provenance: 'created',
              adopted: false,
              creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
              branchCreated: true,
            },
          };
        },
      },
    });

    await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: {
        workflowType: 'task',
        workflowId: 'test-adapters',
        taskBranch: {
          kind: 'new',
          fromBranch: git.toBranchName('feature/extract-adapters'),
        },
      },
      platformType: 'web',
    });

    expect(capturedRequest).toEqual(
      expect.objectContaining({
        workflowType: 'task',
        identifier: 'test-adapters',
        taskBranch: {
          kind: 'new',
          fromBranch: git.toBranchName('feature/extract-adapters'),
        },
      })
    );
  });

  test('passes exact existing-branch selection when adopting a task estate', async () => {
    let capturedRequest: unknown;
    const store = makeMockStore();
    const create = mock(store.create);
    const resolver = createResolver({
      store: { ...store, create },
      provider: {
        ...makeMockProvider(),
        create: async request => {
          capturedRequest = request;
          return {
            id: '/worktrees/existing',
            provider: 'worktree',
            workingPath: '/worktrees/existing',
            branchName: git.toBranchName('feature/live-pr'),
            status: 'active',
            createdAt: new Date(),
            metadata: { provenance: 'adopted', adopted: true },
          };
        },
      },
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: {
        workflowType: 'task',
        workflowId: 'adopt-run-1',
        taskBranch: {
          kind: 'existing',
          branch: git.toBranchName('feature/live-pr'),
        },
      },
      platformType: 'web',
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].metadata).toMatchObject({
      adopted: true,
      worktree_creation_id: null,
      worktree_branch_created: false,
    });
    expect(result.status).toBe('resolved');
    if (result.status !== 'resolved') throw new Error('expected resolved adoption');
    expect(result.method).toEqual({ type: 'provider_adoption' });
    expect(capturedRequest).toEqual(
      expect.objectContaining({
        workflowType: 'task',
        identifier: 'adopt-run-1',
        taskBranch: { kind: 'existing', branch: 'feature/live-pr' },
      })
    );
  });

  describe.each(['create', 'canonical'] as const)('unclassified failures at the %s gate', gate => {
    test.each(['timeout', 'permission denied', 'cannot adopt'])(
      'unclassified git and Docker failures with %s crash with original evidence',
      async text => {
        for (const failure of [
          new GitFailure(
            'unclassified',
            `git fetch failed: ${text}`,
            Object.assign(new Error(text), { code: 128, stderr: text })
          ),
          new IsolationFailure('unclassified', `docker failed: ${text}`),
          new TypeError(text),
        ]) {
          if (gate === 'canonical') getCanonicalSpy.mockRejectedValueOnce(failure);
          const resolver = createResolver({
            provider: {
              ...makeMockProvider(),
              create: async () => {
                throw failure;
              },
            },
          });
          await expect(
            resolver.resolve({
              existingEnvId: null,
              codebase: defaultCodebase,
              platformType: 'web',
              hints: { workflowType: 'issue', workflowId: '4271' },
            })
          ).rejects.toBe(failure);
        }
      }
    );
  });

  test('creation error — returns blocked with creation_failed', async () => {
    const resolver = createResolver({
      provider: {
        ...makeMockProvider(),
        create: async () => {
          throw new IsolationFailure('permission_denied', 'permission denied');
        },
      },
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: { workflowType: 'issue', workflowId: '400' },
      platformType: 'web',
    });

    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') {
      expect(result.reason).toBe('creation_failed');
      expect(result.userMessage).toContain('Permission denied');
    }
  });

  test('missing project directory — returns blocked with recovery guidance', async () => {
    const failure = new MissingProjectDirectoryError('/repos/gone', 'acme/widgets');
    const resolver = createResolver({
      provider: {
        ...makeMockProvider(),
        create: async () => {
          throw failure;
        },
      },
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: { ...defaultCodebase, defaultCwd: '/repos/gone', name: 'acme/widgets' },
      hints: { workflowType: 'issue', workflowId: '400' },
      platformType: 'web',
    });

    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') {
      expect(result.reason).toBe('creation_failed');
      expect(result.userMessage).toContain(failure.message);
      expect(result.userMessage).toContain('/repos/gone');
      expect(result.userMessage).toContain('acme/widgets');
      expect(result.userMessage).toContain('Restore');
      expect(result.userMessage).toContain('re-register');
    }
  });

  // --- Edge-case tests for stale cleanup ---

  test('checkExisting marks stale DB record as destroyed', async () => {
    const env = makeEnvRow();
    worktreeExistsSpy.mockResolvedValue(false);

    const retired: IsolationEnvironmentRow[] = [];
    const resolver = createResolver({
      store: makeMockStore({
        getById: async () => env,
        markDestroyed: async observed => {
          retired.push(observed);
        },
      }),
    });

    await resolver.resolve({
      existingEnvId: 'env-1',
      codebase: defaultCodebase,
      platformType: 'web',
    });

    expect(retired).toEqual([env]);
  });

  test('findReusable marks stale DB record as destroyed when worktree gone', async () => {
    const env = makeEnvRow({ workflow_type: 'issue', workflow_id: '42' });
    // worktreeExists returns false — worktree is gone
    worktreeExistsSpy.mockResolvedValue(false);

    const retired: IsolationEnvironmentRow[] = [];
    const resolver = createResolver({
      store: makeMockStore({
        findActiveByWorkflow: async (_cid, wt, wid) =>
          wt === 'issue' && wid === '42' ? env : null,
        markDestroyed: async observed => {
          retired.push(observed);
        },
      }),
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: { workflowType: 'issue', workflowId: '42' },
      platformType: 'web',
    });

    // Should have cleaned up the stale record and then created a new environment
    expect(retired).toEqual([env]);
    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.method.type).toBe('created');
    }
  });

  test('findLinkedIssueEnv marks stale DB record as destroyed when worktree gone', async () => {
    const linkedEnv = makeEnvRow({
      id: 'env-linked',
      workflow_type: 'issue',
      workflow_id: '10',
      working_path: '/worktrees/issue-10',
    });

    // worktreeExists returns false — worktree is gone
    worktreeExistsSpy.mockResolvedValue(false);

    const retired: IsolationEnvironmentRow[] = [];
    const resolver = createResolver({
      store: makeMockStore({
        findActiveByWorkflow: async (_cid, wt, wid) =>
          wt === 'issue' && wid === '10' ? linkedEnv : null,
        markDestroyed: async observed => {
          retired.push(observed);
        },
      }),
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: { workflowType: 'pr', workflowId: '55', linkedIssues: [10] },
      platformType: 'web',
    });

    expect(retired).toEqual([linkedEnv]);
    // Should proceed to create new since linked env was stale
    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.method.type).toBe('created');
    }
  });

  test('stale cleanup error in findReusable does not crash resolution', async () => {
    const env = makeEnvRow({ workflow_type: 'issue', workflow_id: '42' });
    worktreeExistsSpy.mockResolvedValue(false);

    const resolver = createResolver({
      store: makeMockStore({
        findActiveByWorkflow: async (_cid, wt, wid) =>
          wt === 'issue' && wid === '42' ? env : null,
        markDestroyed: async () => {
          throw new Error('DB connection lost');
        },
      }),
    });

    // Should not throw — cleanup errors are caught and logged
    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: { workflowType: 'issue', workflowId: '42' },
      platformType: 'web',
    });

    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.method.type).toBe('created');
    }
  });

  // --- Unknown error propagation tests ---

  test('unknown error from provider.create() propagates instead of returning blocked', async () => {
    const unexpectedError = new TypeError('cannot read property of null');
    const resolver = createResolver({
      provider: {
        ...makeMockProvider(),
        create: async () => {
          throw unexpectedError;
        },
      },
    });

    await expect(
      resolver.resolve({
        existingEnvId: null,
        codebase: defaultCodebase,
        hints: { workflowType: 'issue', workflowId: '600' },
        platformType: 'web',
      })
    ).rejects.toThrow(TypeError);
  });

  test('known infrastructure error from provider.create() returns blocked', async () => {
    const resolver = createResolver({
      provider: {
        ...makeMockProvider(),
        create: async () => {
          throw new IsolationFailure('permission_denied', 'permission denied');
        },
      },
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: { workflowType: 'issue', workflowId: '601' },
      platformType: 'web',
    });

    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') {
      expect(result.reason).toBe('creation_failed');
    }
  });

  for (const branchCreated of [true, false]) {
    test(`store.create() failure removes the orphan worktree, ${branchCreated ? 'deleting' : 'keeping'} its branch, and rethrows`, async () => {
      const destroyCalls: unknown[][] = [];
      const provider = makeMockProvider();
      const resolver = createResolver({
        provider: {
          ...provider,
          create: async request => {
            const env = await provider.create(request);
            return { ...env, metadata: { ...env.metadata, branchCreated } };
          },
          destroy: async (...args) => {
            destroyCalls.push(args);
            return {
              worktreeRemoved: true,
              branchDeleted: null,
              remoteBranchDeleted: null,
              directoryClean: true,
              warnings: [],
            };
          },
        },
        store: makeMockStore({
          create: async () => {
            throw new Error('DB constraint violation');
          },
        }),
      });

      await expect(
        resolver.resolve({
          existingEnvId: null,
          codebase: defaultCodebase,
          hints: { workflowType: 'issue', workflowId: '602' },
          platformType: 'web',
        })
      ).rejects.toThrow('DB constraint violation');
      expect(destroyCalls).toEqual([
        [
          '/worktrees/new-branch',
          {
            canonicalRepoPath: git.toRepoPath('/repos/myrepo'),
            creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
            ...(branchCreated ? { branchName: git.toBranchName('new-branch') } : {}),
            force: true,
          },
        ],
      ]);
    });
  }

  test('a failed final registration recheck preserves the checkout and original insert error', async () => {
    let attempted = false;
    const insertError = new Error('insert failed');
    const destroy = mock(makeMockProvider().destroy);
    const resolver = createResolver({
      provider: { ...makeMockProvider(), destroy },
      store: makeMockStore({
        create: async () => {
          attempted = true;
          throw insertError;
        },
        listActive: async () => {
          if (attempted) throw new Error('lookup failed');
          return [];
        },
      }),
    });
    await expect(
      resolver.resolve({
        existingEnvId: null,
        codebase: defaultCodebase,
        hints: { workflowType: 'issue', workflowId: '602' },
        platformType: 'web',
      })
    ).rejects.toBe(insertError);
    expect(destroy).not.toHaveBeenCalled();
  });

  test('incomplete rollback reports the leftover without masking the store failure', async () => {
    mockCleanupError.mockClear();
    mockCleanupInfo.mockClear();
    const resolver = createResolver({
      provider: {
        ...makeMockProvider(),
        destroy: async () => ({
          worktreeRemoved: true,
          directoryClean: false,
          branchDeleted: null,
          remoteBranchDeleted: null,
          warnings: ['Retained directory'],
        }),
      },
      store: makeMockStore({
        create: async () => {
          throw new Error('DB constraint violation');
        },
      }),
    });
    await expect(
      resolver.resolve({
        existingEnvId: null,
        codebase: defaultCodebase,
        hints: { workflowType: 'issue', workflowId: '602' },
        platformType: 'web',
      })
    ).rejects.toThrow('DB constraint violation');
    expect(mockCleanupError.mock.calls).toContainEqual([
      expect.objectContaining({
        err: expect.objectContaining({ message: expect.stringContaining('Retained directory') }),
      }),
      'isolation_orphan_cleanup_failed',
    ]);
    expect(
      mockCleanupInfo.mock.calls.some(args => args[1] === 'isolation_orphan_cleanup_completed')
    ).toBe(false);
  });

  test('store.create() failure still rethrows when orphan cleanup also fails', async () => {
    const resolver = createResolver({
      provider: {
        ...makeMockProvider(),
        destroy: async () => {
          throw new Error('cleanup failed');
        },
      },
      store: makeMockStore({
        create: async () => {
          throw new Error('DB constraint violation');
        },
      }),
    });

    // Should rethrow the original store error, not the cleanup error
    await expect(
      resolver.resolve({
        existingEnvId: null,
        codebase: defaultCodebase,
        hints: { workflowType: 'issue', workflowId: '603' },
        platformType: 'web',
      })
    ).rejects.toThrow('DB constraint violation');
  });

  describe('releaseUnlinked', () => {
    const canonicalRepoPath = git.toRepoPath('/repos/myrepo');
    const creationId = '58e2e55c-b565-4cca-8786-4bc9b86d6fa8';
    const created = {
      status: 'resolved' as const,
      env: makeEnvRow(),
      cwd: '/worktrees/issue-42',
      method: {
        type: 'created' as const,
        creationId,
        canonicalRepoPath,
        branchCreated: false,
      },
    };

    function releaseHarness(
      destroy: () => Promise<DestroyResult>,
      storeOverrides?: Partial<IIsolationStore>
    ): {
      resolver: IsolationResolver;
      destroyCalls: unknown[][];
      statusUpdates: unknown[][];
    } {
      const destroyCalls: unknown[][] = [];
      const statusUpdates: unknown[][] = [];
      const resolver = createResolver({
        provider: {
          ...makeMockProvider(),
          destroy: async (...args) => {
            destroyCalls.push(args);
            return destroy();
          },
        },
        store: makeMockStore({
          updateStatus: async (...args) => {
            statusUpdates.push(args);
          },
          markDestroyed: async observed => {
            statusUpdates.push([observed.id, 'destroyed']);
          },
          ...storeOverrides,
        }),
      });
      return { resolver, destroyCalls, statusUpdates };
    }

    const removed: DestroyResult = {
      worktreeRemoved: true,
      branchDeleted: true,
      remoteBranchDeleted: null,
      directoryClean: true,
      warnings: [],
    };

    const notCreated: ResolutionMethod[] = [
      { type: 'existing' },
      { type: 'workflow_reuse' },
      { type: 'linked_issue_reuse', issueNumber: 42 },
      { type: 'branch_adoption', branch: 'issue-42' },
      { type: 'provider_adoption' },
    ];
    for (const method of notCreated) {
      test(`leaves a ${method.type} environment untouched`, async () => {
        const { resolver, destroyCalls, statusUpdates } = releaseHarness(async () => removed);
        await resolver.releaseUnlinked({ ...created, method });
        expect(destroyCalls).toEqual([]);
        expect(statusUpdates).toEqual([]);
      });
    }

    test('removes a created worktree and marks it destroyed once removal is verified', async () => {
      const { resolver, destroyCalls, statusUpdates } = releaseHarness(async () => removed);
      await resolver.releaseUnlinked(created);
      expect(destroyCalls).toEqual([
        ['/worktrees/issue-42', { canonicalRepoPath, creationId, force: true }],
      ]);
      expect(statusUpdates).toEqual([['env-1', 'destroyed']]);
    });

    test('keeps a created checkout a run started on before the rollback claim', async () => {
      const { resolver, destroyCalls, statusUpdates } = releaseHarness(async () => removed, {
        // A lease that honors force: only an unforced claim reads the holder.
        withCheckoutRemoval: async (_observed, lease, remove) =>
          lease.force
            ? { kind: 'claimed', result: await remove(async () => {}) }
            : { kind: 'held', holder: runHolder({ id: 'run-holding-1', status: 'running' }) },
      });
      await resolver.releaseUnlinked(created);
      expect(destroyCalls).toEqual([]);
      expect(statusUpdates).toEqual([]);
    });

    for (const claim of ['same-row', 'other-workflow'] as const) {
      test(`preserves a created checkout adopted by ${claim} before unlink rollback`, async () => {
        const adopted = makeEnvRow({
          ...(claim === 'other-workflow' ? { id: 'env-2', workflow_id: 'other' } : {}),
          metadata: { worktree_registration_id: 'adopted-registration' },
        });
        const { resolver, destroyCalls, statusUpdates } = releaseHarness(async () => removed, {
          listActive: async () => [adopted],
        });
        mockWarn.mockClear();
        await resolver.releaseUnlinked(created);
        expect(destroyCalls).toEqual([]);
        expect(statusUpdates).toEqual([]);
        expect(mockWarn).toHaveBeenCalledWith(
          { isolationEnvId: created.env.id, worktreePath: created.env.working_path },
          'isolation_rollback_skipped_registered'
        );
      });
    }

    test('keeps a created checkout when its final registration lookup fails', async () => {
      const failure = new Error('store unavailable');
      const { resolver, destroyCalls, statusUpdates } = releaseHarness(async () => removed, {
        listActive: async () => {
          throw failure;
        },
      });
      mockCleanupError.mockClear();
      await resolver.releaseUnlinked(created);
      expect(destroyCalls).toEqual([]);
      expect(statusUpdates).toEqual([]);
      expect(mockCleanupError).toHaveBeenCalledWith(
        { err: failure, isolationEnvId: created.env.id },
        'isolation_rollback_failed'
      );
    });

    test('removes a created checkout still held by its original registration', async () => {
      const { resolver, destroyCalls, statusUpdates } = releaseHarness(async () => removed, {
        listActive: async () => [created.env],
      });
      await resolver.releaseUnlinked(created);
      expect(destroyCalls).toHaveLength(1);
      expect(statusUpdates).toEqual([['env-1', 'destroyed']]);
    });

    // `cutFromCommit` does not track branch ownership: PR checkouts create a branch
    // without one, and a reset pre-existing branch has one.
    const branchCases: [string, ResolutionMethod & { type: 'created' }, boolean][] = [
      [
        'a new branch it cut',
        { ...created.method, branchCreated: true, cutFromCommit: 'abc123' },
        true,
      ],
      ['a PR branch it created', { ...created.method, branchCreated: true }, true],
      [
        'a pre-existing branch it reset',
        { ...created.method, branchCreated: false, cutFromCommit: 'abc123' },
        false,
      ],
    ];
    for (const [shape, method, deletesBranch] of branchCases) {
      test(`${deletesBranch ? 'deletes' : 'keeps'} ${shape}`, async () => {
        const { resolver, destroyCalls } = releaseHarness(async () => removed);
        await resolver.releaseUnlinked({ ...created, method });
        expect(destroyCalls).toEqual([
          [
            '/worktrees/issue-42',
            {
              canonicalRepoPath,
              creationId,
              ...(deletesBranch ? { branchName: git.toBranchName('issue-42') } : {}),
              force: true,
            },
          ],
        ]);
      });
    }

    const unverified: [string, () => Promise<DestroyResult>][] = [
      ['the worktree is still registered', async () => ({ ...removed, worktreeRemoved: false })],
      ['the directory is still on disk', async () => ({ ...removed, directoryClean: false })],
      [
        'the provider refuses',
        async () => {
          throw new Error('Cannot verify worktree ownership');
        },
      ],
    ];
    for (const [condition, destroy] of unverified) {
      test(`keeps a created row active when ${condition}`, async () => {
        mockCleanupError.mockClear();
        const { resolver, destroyCalls, statusUpdates } = releaseHarness(destroy);
        await resolver.releaseUnlinked(created);
        expect(destroyCalls).toHaveLength(1);
        expect(statusUpdates).toEqual([]);
        expect(mockCleanupError.mock.calls.map(args => args[1])).toContain(
          'isolation_orphan_cleanup_failed'
        );
      });
    }
  });

  // --- Warnings propagation tests ---

  test('warnings from provider.create() are propagated in resolved result', async () => {
    const resolver = createResolver({
      provider: {
        ...makeMockProvider(),
        create: async (): Promise<WorktreeCreationEnvironment> => ({
          id: '/worktrees/new-branch',
          provider: 'worktree',
          workingPath: '/worktrees/new-branch',
          branchName: git.toBranchName('new-branch'),
          status: 'active',
          createdAt: new Date(),
          metadata: {
            provenance: 'created',
            adopted: false,
            creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
            branchCreated: true,
          },
          warnings: ['Config file could not be loaded — copyFiles not applied.'],
        }),
      },
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: { workflowType: 'issue', workflowId: '700' },
      platformType: 'web',
    });

    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.warnings).toEqual(['Config file could not be loaded — copyFiles not applied.']);
    }
  });

  test('resolved result has no warnings when provider.create() returns none', async () => {
    const resolver = createResolver();

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: { workflowType: 'issue', workflowId: '701' },
      platformType: 'web',
    });

    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.warnings).toBeUndefined();
    }
  });

  // --- codebaseName propagation test ---

  test('passes codebaseName from codebase to isolation request', async () => {
    const capturedRequests: unknown[] = [];
    const resolver = createResolver({
      provider: {
        ...makeMockProvider(),
        create: async (request: IsolationRequest): Promise<WorktreeCreationEnvironment> => {
          capturedRequests.push(request);
          return {
            id: '/worktrees/new-branch',
            provider: 'worktree' as const,
            workingPath: '/worktrees/new-branch',
            branchName: git.toBranchName('new-branch'),
            status: 'active' as const,
            createdAt: new Date(),
            metadata: {
              provenance: 'created',
              adopted: false,
              creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
              branchCreated: true,
            },
          };
        },
      },
    });

    worktreeExistsSpy.mockResolvedValue(false);

    await resolver.resolve({
      existingEnvId: null,
      codebase: { id: 'cb-1', name: 'owner/repo', defaultCwd: '/local/repo' },
      hints: { workflowType: 'task', workflowId: 'wf-1' },
      platformType: 'web',
    });

    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]).toMatchObject({ codebaseName: 'owner/repo' });
  });

  // --- defaultBranch → baseBranch threading tests ---

  test('passes defaultBranch from codebase as baseBranch on the isolation request', async () => {
    const capturedRequests: unknown[] = [];
    const resolver = createResolver({
      provider: {
        ...makeMockProvider(),
        create: async (request: IsolationRequest): Promise<WorktreeCreationEnvironment> => {
          capturedRequests.push(request);
          return {
            id: '/worktrees/new-branch',
            provider: 'worktree' as const,
            workingPath: '/worktrees/new-branch',
            branchName: git.toBranchName('new-branch'),
            status: 'active' as const,
            createdAt: new Date(),
            metadata: {
              provenance: 'created',
              adopted: false,
              creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
              branchCreated: true,
            },
          };
        },
      },
    });

    worktreeExistsSpy.mockResolvedValue(false);

    await resolver.resolve({
      existingEnvId: null,
      codebase: {
        id: 'cb-1',
        name: 'owner/repo',
        defaultCwd: '/local/repo',
        defaultBranch: git.toBranchName('develop'),
      },
      hints: { workflowType: 'task', workflowId: 'wf-1' },
      platformType: 'web',
    });

    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]).toMatchObject({ baseBranch: 'develop' });
  });

  test('omits baseBranch on the isolation request when defaultBranch is null', async () => {
    const capturedRequests: unknown[] = [];
    const resolver = createResolver({
      provider: {
        ...makeMockProvider(),
        create: async (request: IsolationRequest): Promise<WorktreeCreationEnvironment> => {
          capturedRequests.push(request);
          return {
            id: '/worktrees/new-branch',
            provider: 'worktree' as const,
            workingPath: '/worktrees/new-branch',
            branchName: git.toBranchName('new-branch'),
            status: 'active' as const,
            createdAt: new Date(),
            metadata: {
              provenance: 'created',
              adopted: false,
              creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
              branchCreated: true,
            },
          };
        },
      },
    });

    worktreeExistsSpy.mockResolvedValue(false);

    await resolver.resolve({
      existingEnvId: null,
      codebase: {
        id: 'cb-1',
        name: 'owner/repo',
        defaultCwd: '/local/repo',
        defaultBranch: null,
      },
      hints: { workflowType: 'task', workflowId: 'wf-1' },
      platformType: 'web',
    });

    expect(capturedRequests).toHaveLength(1);
    expect((capturedRequests[0] as { baseBranch?: string }).baseBranch).toBeUndefined();
  });

  test('folder project with defaultBranch still short-circuits to none (no provider call)', async () => {
    const capturedRequests: unknown[] = [];
    const resolver = createResolver({
      provider: {
        ...makeMockProvider(),
        create: async (request: IsolationRequest): Promise<WorktreeCreationEnvironment> => {
          capturedRequests.push(request);
          throw new Error('provider.create must not be called for folder projects');
        },
      },
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: {
        id: 'cb-folder',
        defaultCwd: '/tmp/platform',
        name: 'platform',
        defaultBranch: git.toBranchName('develop'),
        kind: 'folder',
      },
      hints: { workflowType: 'task', workflowId: 'wf-1' },
      platformType: 'web',
    });

    expect(result.status).toBe('none');
    expect(capturedRequests).toHaveLength(0);
  });

  test('existing env — emits warning when base branch mismatches', async () => {
    const env = makeEnvRow();
    isAncestorOfSpy.mockResolvedValue(false);
    const resolver = createResolver({
      store: makeMockStore({ getById: async () => env }),
    });

    const result = await resolver.resolve({
      existingEnvId: 'env-1',
      codebase: defaultCodebase,
      hints: { baseBranch: git.toBranchName('dev') },
      platformType: 'web',
    });

    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.warnings).toBeDefined();
      expect(result.warnings?.[0]).toContain("not based on 'dev'");
    }
  });

  test('existing env — no warning when base branch matches', async () => {
    const env = makeEnvRow();
    isAncestorOfSpy.mockResolvedValue(true);
    const resolver = createResolver({
      store: makeMockStore({ getById: async () => env }),
    });

    const result = await resolver.resolve({
      existingEnvId: 'env-1',
      codebase: defaultCodebase,
      hints: { baseBranch: git.toBranchName('dev') },
      platformType: 'web',
    });

    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.warnings).toBeUndefined();
    }
  });

  test('workflow reuse — emits warning when base branch mismatches', async () => {
    const env = makeEnvRow();
    isAncestorOfSpy.mockResolvedValue(false);
    const resolver = createResolver({
      store: makeMockStore({
        findActiveByWorkflow: async (_cid, wt, wid) =>
          wt === 'issue' && wid === '42' ? env : null,
      }),
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: defaultCodebase,
      hints: { workflowType: 'issue', workflowId: '42', baseBranch: git.toBranchName('dev') },
      platformType: 'web',
    });

    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.warnings).toBeDefined();
      expect(result.warnings?.[0]).toContain("not based on 'dev'");
    }
  });

  test('existing env — no base branch check when baseBranch not in hints', async () => {
    const env = makeEnvRow();
    const resolver = createResolver({
      store: makeMockStore({ getById: async () => env }),
    });

    await resolver.resolve({
      existingEnvId: 'env-1',
      codebase: defaultCodebase,
      platformType: 'web',
    });

    expect(isAncestorOfSpy).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Cross-checkout ownership guard (#1183, #1188 part 1)
  //
  // Two clones of the same remote share codebase_id because identity is
  // derived from owner/repo. Without these guards, clone B would adopt
  // worktrees owned by clone A via the DB-driven resolver paths, bypassing
  // the WorktreeProvider.findExisting guard.
  // -------------------------------------------------------------------------
  describe('cross-checkout guard', () => {
    test('findReusable throws when worktree belongs to a different clone', async () => {
      const env = makeEnvRow();
      const updateStatusSpy = mock(() => Promise.resolve());
      const resolver = createResolver({
        store: makeMockStore({
          findActiveByWorkflow: async () => env,
          updateStatus: updateStatusSpy,
        }),
      });
      // .git file points to a different clone than request.canonicalRepoPath
      verifyWorktreeOwnershipSpy.mockRejectedValue(
        new Error(
          'Worktree at /worktrees/issue-42 belongs to a different clone (/other/clone). ' +
            'Remove it from that clone or use a different codebase registration.'
        )
      );

      await expect(
        resolver.resolve({
          existingEnvId: null,
          codebase: defaultCodebase,
          hints: { workflowType: 'issue', workflowId: '42' },
          platformType: 'web',
        })
      ).rejects.toThrow(/belongs to a different clone/);

      // DB row is preserved — it legitimately belongs to the other clone
      expect(updateStatusSpy).not.toHaveBeenCalled();
    });

    test('findReusable succeeds when worktree belongs to the same clone', async () => {
      const env = makeEnvRow();
      const resolver = createResolver({
        store: makeMockStore({ findActiveByWorkflow: async () => env }),
      });
      // Default ownership spy resolves — same-clone match

      const result = await resolver.resolve({
        existingEnvId: null,
        codebase: defaultCodebase,
        hints: { workflowType: 'issue', workflowId: '42' },
        platformType: 'web',
      });

      expect(result.status).toBe('resolved');
      if (result.status === 'resolved') {
        expect(result.method.type).toBe('workflow_reuse');
      }
      expect(verifyWorktreeOwnershipSpy).toHaveBeenCalledWith(
        '/worktrees/issue-42',
        '/repos/myrepo'
      );
    });

    test('findLinkedIssueEnv throws when linked env belongs to a different clone', async () => {
      const linkedEnv = makeEnvRow({
        workflow_type: 'issue',
        workflow_id: '100',
        working_path: '/worktrees/issue-100',
        branch_name: 'issue-100',
      });
      const updateStatusSpy = mock(() => Promise.resolve());
      const resolver = createResolver({
        store: makeMockStore({
          // First path (findReusable) misses — no active env for requested workflowId
          // Second path (findLinkedIssueEnv) returns linkedEnv for issue 100
          findActiveByWorkflow: async (_c, type, id) =>
            type === 'issue' && id === '100' ? linkedEnv : null,
          updateStatus: updateStatusSpy,
        }),
      });
      verifyWorktreeOwnershipSpy.mockRejectedValue(
        new Error(
          'Worktree at /worktrees/issue-100 belongs to a different clone (/other/clone). ' +
            'Remove it from that clone or use a different codebase registration.'
        )
      );

      await expect(
        resolver.resolve({
          existingEnvId: null,
          codebase: defaultCodebase,
          hints: {
            workflowType: 'thread',
            workflowId: 'some-thread',
            linkedIssues: [100],
          },
          platformType: 'web',
        })
      ).rejects.toThrow(/belongs to a different clone/);

      // Linked DB row preserved — belongs to the other clone
      expect(updateStatusSpy).not.toHaveBeenCalled();
    });

    test('findLinkedIssueEnv succeeds when linked env belongs to the same clone', async () => {
      const linkedEnv = makeEnvRow({
        workflow_type: 'issue',
        workflow_id: '100',
        working_path: '/worktrees/issue-100',
        branch_name: 'issue-100',
      });
      const resolver = createResolver({
        store: makeMockStore({
          findActiveByWorkflow: async (_c, type, id) =>
            type === 'issue' && id === '100' ? linkedEnv : null,
        }),
      });
      // Default ownership spy resolves — same-clone match

      const result = await resolver.resolve({
        existingEnvId: null,
        codebase: defaultCodebase,
        hints: {
          workflowType: 'thread',
          workflowId: 'some-thread',
          linkedIssues: [100],
        },
        platformType: 'web',
      });

      expect(result.status).toBe('resolved');
      if (result.status === 'resolved') {
        expect(result.method.type).toBe('linked_issue_reuse');
      }
    });

    test('tryBranchAdoption throws when discovered worktree belongs to a different clone', async () => {
      findWorktreeByBranchSpy.mockResolvedValue('/worktrees/feature-auth');
      verifyWorktreeOwnershipSpy.mockRejectedValue(
        new Error(
          'Worktree at /worktrees/feature-auth belongs to a different clone (/other/clone). ' +
            'Remove it from that clone or use a different codebase registration.'
        )
      );
      const createSpy = mock(async () => makeEnvRow());
      const resolver = createResolver({ store: makeMockStore({ create: createSpy }) });

      await expect(
        resolver.resolve({
          existingEnvId: null,
          codebase: defaultCodebase,
          hints: {
            workflowType: 'pr',
            workflowId: 'pr-42',
            prBranch: git.toBranchName('feature-auth'),
          },
          platformType: 'web',
        })
      ).rejects.toThrow(/belongs to a different clone/);

      // Symmetry with paths 1+2: no DB mutation on cross-clone rejection.
      // Here it's create (vs updateStatus) because tryBranchAdoption writes
      // a new row rather than reusing an existing one.
      expect(createSpy).not.toHaveBeenCalled();
    });

    test('tryBranchAdoption succeeds when discovered worktree belongs to the same clone', async () => {
      findWorktreeByBranchSpy.mockResolvedValue('/worktrees/feature-auth');
      // Default ownership spy resolves — same-clone match

      const resolver = createResolver();

      const result = await resolver.resolve({
        existingEnvId: null,
        codebase: defaultCodebase,
        hints: {
          workflowType: 'pr',
          workflowId: 'pr-42',
          prBranch: git.toBranchName('feature-auth'),
        },
        platformType: 'web',
      });

      expect(result.status).toBe('resolved');
      if (result.status === 'resolved') {
        expect(result.method.type).toBe('branch_adoption');
      }
    });
  });

  // -------------------------------------------------------------------------
  // Canonical path resolution failures
  //
  // getCanonicalRepoPath() runs early in resolve() (before any adoption path)
  // because every downstream step needs the canonical repo root. Failures
  // must mirror createNewEnvironment's contract: known infrastructure errors
  // become a `blocked` result; unknown errors propagate as crashes.
  // -------------------------------------------------------------------------
  describe('canonical path resolution failure handling', () => {
    test('uses an exact registered external-git-dir checkout as the worktree anchor', async () => {
      const defaultCwd = '/workspace/external-linked';
      getCanonicalSpy.mockRejectedValue(
        new git.CanonicalRepoPathUnavailableError(defaultCwd, '/metadata/repository')
      );
      const createSpy = mock(
        async (_request: IsolationRequest): Promise<WorktreeCreationEnvironment> => ({
          id: '/worktrees/new-branch',
          provider: 'worktree',
          workingPath: '/worktrees/new-branch',
          branchName: git.toBranchName('new-branch'),
          status: 'active',
          createdAt: new Date(),
          metadata: {
            provenance: 'created',
            adopted: false,
            creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
            branchCreated: true,
          },
        })
      );
      const resolver = createResolver({
        provider: { ...makeMockProvider(), create: createSpy },
      });

      const result = await resolver.resolve({
        existingEnvId: null,
        codebase: { ...defaultCodebase, defaultCwd },
        hints: { workflowType: 'issue', workflowId: '42' },
        platformType: 'web',
      });

      expect(result.status).toBe('resolved');
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({ canonicalRepoPath: defaultCwd }),
        undefined
      );
    });

    test('known infrastructure error returns blocked with classified user message', async () => {
      const eaccesError = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
      eaccesError.code = 'EACCES';
      getCanonicalSpy.mockRejectedValue(eaccesError);

      const resolver = createResolver();

      const result = await resolver.resolve({
        existingEnvId: null,
        codebase: defaultCodebase,
        platformType: 'web',
      });

      expect(result.status).toBe('blocked');
      if (result.status === 'blocked') {
        expect(result.reason).toBe('creation_failed');
        expect(result.userMessage).toMatch(/Permission denied/);
        expect(result.userMessage).toMatch(/Execution blocked/);
      }
    });

    test('unknown error propagates as crash (programming bug visibility)', async () => {
      // Deliberately not a known isolation pattern so isKnownIsolationError returns false
      getCanonicalSpy.mockRejectedValue(new Error('Internal invariant violation: foo'));

      const resolver = createResolver();

      await expect(
        resolver.resolve({
          existingEnvId: null,
          codebase: defaultCodebase,
          platformType: 'web',
        })
      ).rejects.toThrow(/Internal invariant violation/);
    });
  });
});
