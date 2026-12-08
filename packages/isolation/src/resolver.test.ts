import { resolve } from 'node:path';
import { IsolationFailure } from './errors';
import { GitFailure } from '@archon/git';
import { describe, test, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import * as git from '@archon/git';

const mockCleanupError = mock<(...args: unknown[]) => void>(() => undefined);

// Mock logger to suppress noisy output
mock.module('@archon/paths', () => ({
  createLogger: () => ({
    fatal: () => undefined,
    error: mockCleanupError,
    warn: () => undefined,
    info: () => undefined,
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
  let worktreeExistsSpy: ReturnType<typeof spyOn>;
  let getCanonicalSpy: ReturnType<typeof spyOn>;
  let findWorktreeByBranchSpy: ReturnType<typeof spyOn>;
  let isAncestorOfSpy: ReturnType<typeof spyOn>;
  let verifyWorktreeOwnershipSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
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

  test('a failed adoption write refuses reuse', async () => {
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
    await expect(
      resolver.resolve({ existingEnvId: 'env-1', codebase: defaultCodebase, platformType: 'cli' })
    ).rejects.toThrow('adoption write failed');
    expect(create).not.toHaveBeenCalled();
  });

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
      const retired: IsolationEnvironmentRow[] = [];
      const updateMetadata = mock(async () => {});
      const resolver = createResolver({
        store: makeMockStore({
          getById: async () => env,
          findActiveByWorkflow: async (_id, type) =>
            lookup === 'workflow' || type === 'issue' ? env : null,
          updateMetadata,
          markDestroyed: async observed => {
            retired.push(observed);
          },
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
      expect(retired).toEqual([]);
      expect(updateMetadata).not.toHaveBeenCalled();
    }
  );

  test('existing env stale (not on disk) — retires the record and returns stale_cleaned', async () => {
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

    const result = await resolver.resolve({
      existingEnvId: 'env-1',
      codebase: defaultCodebase,
      platformType: 'web',
    });

    expect(result).toEqual({ status: 'stale_cleaned', previousEnvId: 'env-1' });
    expect(retired).toEqual([env]);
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
      ).rejects.toThrow('registration is kept');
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

    expect(result).toEqual({ status: 'none', cwd: '/workspace' });
  });

  test('a folder project runs in its own directory without creating a worktree', async () => {
    const provider = makeMockProvider();
    const create = spyOn(provider, 'create');
    const resolver = createResolver({ provider });

    const result = await resolver.resolve({
      existingEnvId: null,
      codebase: {
        id: 'cb-folder',
        defaultCwd: '/srv/ops-client',
        name: 'ops-client',
        defaultBranch: git.toBranchName('develop'),
        kind: 'folder',
      },
      hints: { workflowType: 'task', workflowId: 'wf-1' },
      platformType: 'web',
    });

    expect(result).toEqual({ status: 'none', cwd: '/srv/ops-client' });
    expect(create).not.toHaveBeenCalled();
  });

  test('workflow reuse — a repo project returns resolved with workflow_reuse method', async () => {
    const env = makeEnvRow();
    const resolver = createResolver({
      store: makeMockStore({
        findActiveByWorkflow: async (_cid, wt, wid) =>
          wt === 'issue' && wid === '42' ? env : null,
      }),
    });

    const result = await resolver.resolve({
      existingEnvId: null,
      // kind: 'repo' must not take the folder short-circuit.
      codebase: { ...defaultCodebase, kind: 'repo' },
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
      expect(result.method).toEqual({ type: 'linked_issue_reuse', issueNumber: 10 });
    }
  });

  test('PR branch adoption — records the canonical path and returns branch_adoption', async () => {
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

    const record = create.mock.calls[0][0];
    // Recorded in canonical form, which on Windows gives a rootless fixture path a drive.
    expect(record.working_path).toBe(resolve('/worktrees/feature-branch'));
    expect(record.metadata).toEqual({
      adopted: true,
      adopted_from: 'skill',
      worktree_creation_id: null,
      worktree_branch_created: false,
    });
    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.method).toEqual({ type: 'branch_adoption', branch: 'feature-branch' });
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
      expect(result.warnings).toBeUndefined();
    }
  });

  test.each([
    ['passes defaultBranch as baseBranch', git.toBranchName('develop'), 'develop'],
    ['omits baseBranch when defaultBranch is null', null, undefined],
  ] as const)(
    '%s, with codebaseName, on the isolation request',
    async (_name, defaultBranch, baseBranch) => {
      const provider = makeMockProvider();
      const create = spyOn(provider, 'create');
      const resolver = createResolver({ provider });

      await resolver.resolve({
        existingEnvId: null,
        codebase: { id: 'cb-1', name: 'owner/repo', defaultCwd: '/local/repo', defaultBranch },
        hints: { workflowType: 'task', workflowId: 'wf-1' },
        platformType: 'web',
      });

      const request = create.mock.calls[0]?.[0] as { codebaseName?: string; baseBranch?: string };
      expect(request.codebaseName).toBe('owner/repo');
      expect(request.baseBranch).toBe(baseBranch);
    }
  );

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

  // Text-insensitivity of the classifier itself is covered in errors.test.ts.
  test.each(['create', 'canonical'] as const)(
    'unclassified git, Docker and programming failures at the %s gate crash with original evidence',
    async gate => {
      const text = 'permission denied';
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
    }
  });

  // --- Edge-case tests for stale cleanup ---

  test.each([
    ['findReusable', { workflowType: 'issue' as const, workflowId: '42' }, '42'],
    [
      'findLinkedIssueEnv',
      { workflowType: 'pr' as const, workflowId: '55', linkedIssues: [10] },
      '10',
    ],
  ])(
    '%s retires a stale record when its worktree is gone, then creates a new one',
    async (_path, hints, issueId) => {
      const env = makeEnvRow({ workflow_type: 'issue', workflow_id: issueId });
      worktreeExistsSpy.mockResolvedValue(false);

      const retired: IsolationEnvironmentRow[] = [];
      const resolver = createResolver({
        store: makeMockStore({
          findActiveByWorkflow: async (_cid, wt, wid) =>
            wt === 'issue' && wid === issueId ? env : null,
          markDestroyed: async observed => {
            retired.push(observed);
          },
        }),
      });

      const result = await resolver.resolve({
        existingEnvId: null,
        codebase: defaultCodebase,
        hints,
        platformType: 'web',
      });

      expect(retired).toEqual([env]);
      expect(result.status).toBe('resolved');
      if (result.status === 'resolved') {
        expect(result.method.type).toBe('created');
      }
    }
  );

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
            return provider.destroy();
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
        await resolver.releaseUnlinked(created);
        expect(destroyCalls).toEqual([]);
        expect(statusUpdates).toEqual([]);
      });
    }

    test('keeps a created checkout when its final registration lookup fails', async () => {
      const { resolver, destroyCalls, statusUpdates } = releaseHarness(async () => removed, {
        listActive: async () => {
          throw new Error('store unavailable');
        },
      });
      mockCleanupError.mockClear();
      await resolver.releaseUnlinked(created);
      expect(destroyCalls).toEqual([]);
      expect(statusUpdates).toEqual([]);
      expect(mockCleanupError).toHaveBeenCalled();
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
        expect(mockCleanupError).toHaveBeenCalled();
      });
    }
  });

  test('warnings from provider.create() are propagated in resolved result', async () => {
    const provider = makeMockProvider();
    const resolver = createResolver({
      provider: {
        ...provider,
        create: async request => ({
          ...(await provider.create(request)),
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

  // --- Base branch mismatch warnings on reuse ---

  test.each([
    ['existing env', { existingEnvId: 'env-1' }],
    ['workflow reuse', { existingEnvId: null, workflowType: 'issue' as const, workflowId: '42' }],
  ])('%s — warns when the worktree is not based on the requested base', async (_name, route) => {
    const env = makeEnvRow();
    isAncestorOfSpy.mockResolvedValue(false);
    const resolver = createResolver({
      store: makeMockStore({ getById: async () => env, findActiveByWorkflow: async () => env }),
    });

    const { existingEnvId, ...workflow } = route;
    const result = await resolver.resolve({
      existingEnvId,
      codebase: defaultCodebase,
      hints: { ...workflow, baseBranch: git.toBranchName('dev') },
      platformType: 'web',
    });

    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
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

  // Two clones of the same remote share codebase_id because identity is derived
  // from owner/repo. Without these guards, clone B would adopt worktrees owned by
  // clone A via the DB-driven resolver paths.
  test.each([
    ['workflow reuse', { workflowType: 'issue' as const, workflowId: '42' }],
    ['linked issue', { workflowType: 'thread' as const, workflowId: 't', linkedIssues: [42] }],
    [
      'PR branch adoption',
      { workflowType: 'pr' as const, workflowId: 'pr-42', prBranch: git.toBranchName('issue-42') },
    ],
  ])('%s refuses a worktree that belongs to a different clone', async (_route, hints) => {
    const env = makeEnvRow();
    findWorktreeByBranchSpy.mockResolvedValue('/worktrees/issue-42');
    verifyWorktreeOwnershipSpy.mockRejectedValue(
      new IsolationFailure('different_clone', 'Worktree at /worktrees/issue-42 belongs to /other')
    );
    const updateMetadata = mock(async () => {});
    const create = mock(async () => env);
    const resolver = createResolver({
      store: makeMockStore({
        findActiveByWorkflow: async (_c, type) => (type === 'issue' ? env : null),
        updateMetadata,
        create,
      }),
    });

    await expect(
      resolver.resolve({
        existingEnvId: null,
        codebase: defaultCodebase,
        hints,
        platformType: 'web',
      })
    ).rejects.toThrow('belongs to /other');
    // The other clone's row is neither adopted nor duplicated.
    expect(updateMetadata).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  describe('canonical path resolution failure handling', () => {
    test('uses an exact registered external-git-dir checkout as the worktree anchor', async () => {
      const defaultCwd = '/workspace/external-linked';
      getCanonicalSpy.mockRejectedValue(
        new git.CanonicalRepoPathUnavailableError(defaultCwd, '/metadata/repository')
      );
      const provider = makeMockProvider();
      const create = spyOn(provider, 'create');
      const resolver = createResolver({ provider });

      const result = await resolver.resolve({
        existingEnvId: null,
        codebase: { ...defaultCodebase, defaultCwd },
        hints: { workflowType: 'issue', workflowId: '42' },
        platformType: 'web',
      });

      expect(result.status).toBe('resolved');
      expect(create.mock.calls[0]?.[0]).toMatchObject({ canonicalRepoPath: defaultCwd });
    });

    test('known infrastructure error returns blocked', async () => {
      const eaccesError = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
      eaccesError.code = 'EACCES';
      getCanonicalSpy.mockRejectedValue(eaccesError);

      const result = await createResolver().resolve({
        existingEnvId: null,
        codebase: defaultCodebase,
        platformType: 'web',
      });

      expect(result.status).toBe('blocked');
      if (result.status === 'blocked') {
        expect(result.reason).toBe('creation_failed');
      }
    });
  });
});
