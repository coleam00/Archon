// @archon-test-isolated
import * as sqlIsolation from '@archon/core/db/isolation-environments';
/**
 * Child-isolation resolver — identifier uniqueness (#2121 slice 2, PR-A).
 *
 * The identifier becomes the child's branch name and its
 * `isolation_environments.workflow_id`. `WorktreeProvider.create()` ADOPTS an
 * existing worktree at the computed path with a WARN log and no error, so a
 * collision does not fail — it hands two children one checkout. These
 * tests pin the key at the granularity of the thing it names.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

/** Flipped per-test to simulate the provider adopting an existing worktree. */
let nextCreateAdopts = false;

const mockProviderCreate = mock((_req: { identifier: string }) =>
  Promise.resolve({
    ...(nextCreateAdopts ? {} : { resolvedBaseBranch: 'provider-selected' }),
    id: '/wt/path',
    provider: 'worktree' as const,
    workingPath: '/wt/path',
    branchName: 'archon/task-stub',
    status: 'active' as const,
    createdAt: new Date(),
    metadata: nextCreateAdopts
      ? { provenance: 'adopted' as const, adopted: true as const }
      : {
          provenance: 'created' as const,
          adopted: false as const,
          creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
          branchCreated: true,
        },
  })
);

/** Records the loader the resolver hands to the isolation factory (see the M1 test). */
const mockConfigureIsolation = mock((_loader: (repoPath: string) => Promise<unknown>) => undefined);

const actualIsolation = await import('@archon/isolation');
const { worktreeRegistrationMetadata } = await import('@archon/isolation');
mock.module('@archon/isolation', () => ({
  ...actualIsolation,
  worktreeRegistrationMetadata,
  getIsolationProvider: () => ({ create: mockProviderCreate }),
  configureIsolation: mockConfigureIsolation,
  // Distinctive prefix, not identity: proves the resolver actually routes provider
  // failures through classifyIsolationError rather than rethrowing the raw error.
  classifyIsolationError: (err: Error) => `classified: ${err.message}`,
}));

const mockIsolationDbCreate = mock((_env: { metadata: Record<string, unknown> }) =>
  Promise.resolve({ id: 'env-1' })
);

mock.module('../db/isolation-environments', () => ({
  withCheckoutRemoval: mock(),
  create: mockIsolationDbCreate,
}));

const { buildChildIdentifier, createCodebaseChildResolver } = await import(
  './child-isolation-resolver'
);

const setupDeps = {
  store: { getCodebase: async () => null, persistWorkflowEvent: async () => {} },
};

const REPO_CODEBASE = {
  id: 'cb-1',
  name: 'owner/repo',
  default_cwd: '/repo',
  storage_key: null,
  repository_url: null,
  kind: 'repo' as const,
};

function repoResolver(): NonNullable<ReturnType<typeof createCodebaseChildResolver>> {
  const resolver = createCodebaseChildResolver(
    sqlIsolation.createIsolationStore(),
    REPO_CODEBASE,
    {
      baseBranch: 'main',
      createdByPlatform: 'cli',
      createdByUserId: undefined,
    },
    setupDeps
  );
  if (!resolver) throw new Error('a repo codebase must get a resolver');
  return resolver;
}

/** Mirrors `WorktreeProvider.slugify()` — the cap the identifier has to survive. */
const PROVIDER_SLUG_CAP = 50;

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, PROVIDER_SLUG_CAP);
}

const PARENT_RUN_ID = '3f9a1c2b-1111-2222-3333-444455556666';

describe('buildChildIdentifier', () => {
  test('two nodes under the same parent get different identifiers', () => {
    const a = buildChildIdentifier(PARENT_RUN_ID, 'refactor-auth', 0);
    const b = buildChildIdentifier(PARENT_RUN_ID, 'refactor-billing', 0);

    expect(a).not.toBe(b);
    // The bug being fixed: both used to be `<parent8>-child-0`.
    expect(a).toContain('refactor-auth');
    expect(b).toContain('refactor-billing');
  });

  test('long node ids sharing a prefix survive the provider slug cap', () => {
    // Both exceed NODE_SLUG_MAX and are identical for the first 30 characters, so
    // a verbatim node id would truncate to the same branch — the same silent
    // adoption, just rarer. The hash suffix is what keeps them apart.
    const nodeA = 'implement-the-authentication-subsystem-part-one';
    const nodeB = 'implement-the-authentication-subsystem-part-two';

    const a = buildChildIdentifier(PARENT_RUN_ID, nodeA, 0);
    const b = buildChildIdentifier(PARENT_RUN_ID, nodeB, 0);

    expect(a).not.toBe(b);
    // Uniqueness has to hold AFTER the provider slugifies and truncates.
    expect(slugify(a)).not.toBe(slugify(b));
  });

  test('fan-out siblings on one node get different identifiers', () => {
    const first = buildChildIdentifier(PARENT_RUN_ID, 'review', 0);
    const second = buildChildIdentifier(PARENT_RUN_ID, 'review', 1);

    expect(first).not.toBe(second);
    expect(slugify(first)).not.toBe(slugify(second));
  });

  test('different parent runs do not collide on the same node', () => {
    const other = 'aaaaaaaa-1111-2222-3333-444455556666';

    expect(buildChildIdentifier(PARENT_RUN_ID, 'review', 0)).not.toBe(
      buildChildIdentifier(other, 'review', 0)
    );
  });

  test('stays inside the provider slug cap in the worst case', () => {
    // Longest realistic shape: a long node id and a 4-digit fan-out index. If this
    // ever exceeds the cap the child index gets truncated away and fan-out siblings
    // silently collide, so the assertion is on the SLUGIFIED length.
    const identifier = buildChildIdentifier(
      PARENT_RUN_ID,
      'an-extremely-long-node-identifier-that-an-author-might-plausibly-write',
      9999
    );

    expect(identifier.length).toBeLessThanOrEqual(PROVIDER_SLUG_CAP);
    expect(slugify(identifier)).toBe(identifier);
    expect(identifier.endsWith('-child-9999')).toBe(true);
  });

  test('is deterministic — resume recomputes the same branch', () => {
    expect(buildChildIdentifier(PARENT_RUN_ID, 'review', 2)).toBe(
      buildChildIdentifier(PARENT_RUN_ID, 'review', 2)
    );
  });

  test('is already slug-shaped, so workflow_id matches the branch suffix', () => {
    // The env row is stored under the identifier while the branch is derived by
    // slugifying it. If the two differ, an env row stops being findable from its
    // own branch name. 'abcdefghijklmno-p' truncates mid-separator, which is the
    // case that used to leave a '--' for slugify to collapse.
    for (const nodeId of [
      'review',
      'refactor-module',
      'abcdefghijklmno-p',
      'Review_Diff Node',
      'implement-the-authentication-subsystem-part-one',
      // Node ids whose readable slug is EMPTY. `id: z.string()` carries no pattern,
      // so all four load today, and each used to leave a doubled separator
      // ('3f9a1c2b--56dc6d47-child-0') for the provider's slugify to collapse.
      '###',
      '___',
      '日本語',
      '🚀',
    ]) {
      const identifier = buildChildIdentifier(PARENT_RUN_ID, nodeId, 0);
      expect(slugify(identifier)).toBe(identifier);
    }
  });

  test('node ids that slugify to nothing stay unique and slug-shaped', () => {
    // Dropping the empty readable segment must not collapse these onto one branch —
    // the hash of the full node id is what keeps them apart.
    const identifiers = ['###', '___', '日本語', '🚀'].map(nodeId =>
      buildChildIdentifier(PARENT_RUN_ID, nodeId, 0)
    );

    expect(new Set(identifiers).size).toBe(identifiers.length);
    for (const identifier of identifiers) {
      expect(identifier).not.toContain('--');
      expect(identifier.startsWith(`${PARENT_RUN_ID.slice(0, 8)}-`)).toBe(true);
      expect(identifier.endsWith('-child-0')).toBe(true);
    }
  });
});

const parentRun = { id: PARENT_RUN_ID } as Parameters<
  ReturnType<typeof repoResolver>['resolve']
>[0]['parentRun'];

describe('createCodebaseChildResolver', () => {
  beforeEach(() => {
    mockProviderCreate.mockClear();
    mockIsolationDbCreate.mockClear();
    mockConfigureIsolation.mockClear();
  });

  test('a repo codebase gets a resolver bound to it and to the surface attribution', async () => {
    const resolver = createCodebaseChildResolver(
      sqlIsolation.createIsolationStore(),
      {
        id: 'cb-7',
        name: 'acme/api',
        default_cwd: '/repos/api',
        storage_key: null,
        repository_url: null,
        kind: 'repo',
      },
      { baseBranch: 'develop', createdByPlatform: 'slack', createdByUserId: 'user-42' },
      setupDeps
    );

    await resolver?.resolve({
      setupEnvironment: {},
      parentRun,
      nodeId: 'build',
      codebaseId: 'cb-7',
    });

    expect(mockProviderCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        codebaseId: 'cb-7',
        project: expect.objectContaining({ name: 'acme/api', storage_key: null }),
        canonicalRepoPath: '/repos/api',
        baseBranch: 'develop',
      }),
      expect.any(Function)
    );
    expect(mockIsolationDbCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        codebase_id: 'cb-7',
        created_by_platform: 'slack',
        created_by_user_id: 'user-42',
      })
    );
  });

  test('a folder codebase gets no resolver', () => {
    const resolver = createCodebaseChildResolver(
      sqlIsolation.createIsolationStore(),
      {
        id: 'cb-8',
        name: 'ops',
        default_cwd: '/ops',
        storage_key: null,
        repository_url: null,
        kind: 'folder',
      },
      { baseBranch: undefined, createdByPlatform: 'cli', createdByUserId: 'user-42' },
      setupDeps
    );

    expect(resolver).toBeUndefined();
    expect(mockConfigureIsolation).not.toHaveBeenCalled();
  });
});

describe('child worktree resolver', () => {
  const resolver = repoResolver();

  beforeEach(() => {
    nextCreateAdopts = false;
    mockProviderCreate.mockClear();
    mockIsolationDbCreate.mockClear();
    mockConfigureIsolation.mockClear();
  });

  test('constructing a resolver configures the isolation provider with a repo-config loader', () => {
    // M1: without this, a process that never called configureIsolation itself — the
    // `--no-worktree` parent the authoring guide endorses, or a first orchestrator
    // dispatch pinned to `worktree.enabled: false` — builds the child's worktree with
    // the factory's no-op loader, silently dropping the repo's entire `worktree:`
    // block (baseBranch, path, remote, and copyFiles, which is what actually bites:
    // seeded files like .env never reach the child and its build fails confusingly).
    // Binding it to the resolver covers every construction site, present and future.
    repoResolver();

    expect(mockConfigureIsolation).toHaveBeenCalledTimes(1);
    expect(typeof mockConfigureIsolation.mock.calls[0][0]).toBe('function');
  });

  test('a provider failure is routed through classifyIsolationError, not rethrown raw', async () => {
    // The resolver's catch block had no coverage: a refactor that dropped the
    // classify call, or renamed the paired `_failed` log event, would have passed CI
    // while turning an actionable message back into raw git stderr.
    mockProviderCreate.mockImplementationOnce(() =>
      Promise.reject(new Error('No space left on device'))
    );

    await expect(
      resolver.resolve({
        setupEnvironment: {},
        parentRun,
        nodeId: 'refactor-auth',
        codebaseId: 'cb-1',
      })
    ).rejects.toThrow('classified: No space left on device');

    // Failure happens before registration — no orphan environment row.
    expect(mockIsolationDbCreate).not.toHaveBeenCalled();
  });

  test('a codebase mismatch fails loudly before any worktree is created', async () => {
    // The resolver is bound to one codebase; a sub-run carrying a different one means
    // it was wired to the wrong project, and creating a checkout in the wrong repo is
    // worse than failing. Guard had no coverage.
    await expect(
      resolver.resolve({
        setupEnvironment: {},
        parentRun,
        nodeId: 'refactor-auth',
        codebaseId: 'cb-OTHER',
      })
    ).rejects.toThrow(/bound to codebase 'cb-1'.*carries codebase 'cb-OTHER'/s);

    expect(mockProviderCreate).not.toHaveBeenCalled();
    expect(mockIsolationDbCreate).not.toHaveBeenCalled();
  });

  test('two isolated sub-run nodes in one parent request distinct worktrees', async () => {
    await resolver.resolve({
      setupEnvironment: {},
      parentRun,
      nodeId: 'refactor-auth',
      codebaseId: 'cb-1',
    });
    await resolver.resolve({
      setupEnvironment: {},
      parentRun,
      nodeId: 'refactor-billing',
      codebaseId: 'cb-1',
    });

    expect(mockProviderCreate).toHaveBeenCalledTimes(2);
    const [first, second] = mockProviderCreate.mock.calls.map(call => call[0].identifier);
    // Before the fix both were `<parent8>-child-0`, so the second create() adopted
    // the first child's worktree and the two children shared one checkout.
    expect(first).not.toBe(second);
  });

  test('a re-used worktree is recorded without a creation proof on the environment row', async () => {
    nextCreateAdopts = true;

    const result = await resolver.resolve({
      setupEnvironment: {},
      parentRun,
      nodeId: 'refactor-auth',
      codebaseId: 'cb-1',
    });

    expect(mockIsolationDbCreate).toHaveBeenCalledTimes(1);
    expect(mockIsolationDbCreate.mock.calls[0][0].metadata).toMatchObject({
      adopted: true,
      worktree_creation_id: null,
      worktree_branch_created: false,
      parent_run_id: PARENT_RUN_ID,
      child_index: 0,
    });
    expect(result.baseBranch).toBeUndefined();
    expect(result.ownedWorktree).toBeUndefined();
  });

  test('a freshly created worktree is recorded with its creation proof', async () => {
    const result = await resolver.resolve({
      setupEnvironment: {},
      parentRun,
      nodeId: 'refactor-auth',
      codebaseId: 'cb-1',
    });

    expect(result.baseBranch).toBe('provider-selected');
    expect(result.ownedWorktree).toEqual({
      envId: 'env-1',
      creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
    });
    expect(mockIsolationDbCreate.mock.calls[0][0].metadata.worktree_creation_id).toBe(
      result.ownedWorktree?.creationId
    );
  });
});
