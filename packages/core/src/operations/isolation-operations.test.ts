// @archon-test-isolated
import { setPlatformPolicies } from '../platforms/registry';
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type * as IsolationDb from '../db/isolation-environments';
import type { CheckoutHolder } from '@archon/isolation';

beforeEach(() => setPlatformPolicies([{ id: 'web', workspaceRetention: 'age-based' }]));

// ---------------------------------------------------------------------------
// Mock modules before importing the module under test
// ---------------------------------------------------------------------------

const mockLstat = mock(() => Promise.resolve());
mock.module('node:fs/promises', () => ({ lstat: mockLstat }));

const mockListAllActiveWithCodebase = mock<typeof IsolationDb.listAllActiveWithCodebase>(() =>
  Promise.resolve([])
);
const mockListByCodebaseWithAge = mock<typeof IsolationDb.listByCodebaseWithAge>(() =>
  Promise.resolve([])
);
const mockListByCodebase = mock<typeof IsolationDb.listByCodebase>(() => Promise.resolve([]));
/** Retirement the removal claim performs; `holder` is what the claim's read finds. */
const mockMarkDestroyed = mock((_id: string) => Promise.resolve());
let holder: CheckoutHolder | null = null;
const mockWithCheckoutRemoval = mock<typeof IsolationDb.withCheckoutRemoval>(
  async (observed, _lease, remove) =>
    holder
      ? { kind: 'held', holder }
      : { kind: 'claimed', result: await remove(() => mockMarkDestroyed(observed.id)) }
);
mock.module('../db/isolation-environments', () => ({
  listAllActiveWithCodebase: mockListAllActiveWithCodebase,
  listByCodebaseWithAge: mockListByCodebaseWithAge,
  listByCodebase: mockListByCodebase,
  updateStatus: mock(() => Promise.resolve()),
  withCheckoutRemoval: mockWithCheckoutRemoval,
}));

// Re-exported by the module under test; listing never sweeps.
mock.module('../services/cleanup/merged-sweep', () => ({
  cleanupMergedWorktrees: mock(),
  recordCleanupRemoval: mock(),
}));
mock.module('../services/cleanup/run-lock', () => ({
  listRemoteTips: mock(),
  sweepRemoteTips: mock(),
  checkOnRemoteRemoval: mock(),
  getCleanupRunLock: mock(),
  toUnpushedLock: mock(),
  countUnpushedCommits: mock(),
  readLiveRemoteTips: mock(),
  checkRemoval: mock(),
}));

const mockLogger = {
  fatal: mock(() => undefined),
  error: mock(() => undefined),
  warn: mock(() => undefined),
  info: mock(() => undefined),
  debug: mock(() => undefined),
  trace: mock(() => undefined),
};
mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
}));

// Import AFTER mocks
const { listEnvironments, listWorktreeCodebases } = await import('./isolation-operations');

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type ActiveEnv = Awaited<ReturnType<typeof IsolationDb.listAllActiveWithCodebase>>[number];
type EnvWithAge = Awaited<ReturnType<typeof IsolationDb.listByCodebaseWithAge>>[number];

function makeActiveEnv(overrides: Partial<ActiveEnv> = {}): ActiveEnv {
  return {
    id: 'env-1',
    codebase_id: 'cb-1',
    workflow_type: 'issue',
    workflow_id: 'wf-1',
    provider: 'worktree',
    working_path: '/worktrees/feat',
    branch_name: 'feat',
    status: 'active',
    created_at: new Date(),
    created_by_platform: 'web',
    created_by_user_id: null,
    metadata: {},
    codebase_repository_url: 'https://github.com/owner/repo',
    codebase_name: 'test-project',
    codebase_default_cwd: '/repo',
    ...overrides,
  };
}

function makeEnvWithAge(overrides: Partial<EnvWithAge> = {}): EnvWithAge {
  return {
    ...makeActiveEnv(),
    days_since_activity: 1,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('listEnvironments', () => {
  beforeEach(() => {
    mockListAllActiveWithCodebase.mockClear();
    mockListByCodebaseWithAge.mockClear();
    mockLstat.mockReset();
    mockLstat.mockImplementation(() => Promise.resolve());
    mockMarkDestroyed.mockClear();
    holder = null;
  });

  test('returns empty result when no active environments', async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([]);

    const result = await listEnvironments();

    expect(result.codebases).toHaveLength(0);
    expect(result.totalEnvironments).toBe(0);
    expect(result.ghostsReconciled).toBe(0);
    expect(mockListByCodebaseWithAge).not.toHaveBeenCalled();
  });

  test('keeps and reports a missing worktree from an uninstalled chat platform', async () => {
    const env = makeEnvWithAge({ id: 'removed-chat-env', created_by_platform: 'removed-chat' });
    mockListAllActiveWithCodebase.mockResolvedValueOnce([makeActiveEnv()]);
    mockListByCodebaseWithAge.mockResolvedValueOnce([env]);
    mockLstat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    const result = await listEnvironments();
    expect(result.ghostsReconciled).toBe(0);
    expect(result.codebases[0]?.environments[0]?.cleanupSkipReason).toContain(
      "platform 'removed-chat' is not registered"
    );
    expect(mockMarkDestroyed).not.toHaveBeenCalled();
    expect(mockLstat).not.toHaveBeenCalled();
  });

  test('keeps containers visible without inspecting their host paths', async () => {
    const env = makeEnvWithAge({ provider: 'container', working_path: '/missing' });
    mockListAllActiveWithCodebase.mockResolvedValueOnce([makeActiveEnv({ provider: 'container' })]);
    mockListByCodebaseWithAge.mockResolvedValueOnce([env]);
    mockLstat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    const result = await listEnvironments();
    expect(result.ghostsReconciled).toBe(0);
    expect(result.codebases[0]?.environments).toEqual([env]);
    expect(mockMarkDestroyed).not.toHaveBeenCalled();
    expect(mockLstat).not.toHaveBeenCalled();
  });

  test('marks missing worktree as destroyed and increments ghostsReconciled', async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([makeActiveEnv()]);
    mockListByCodebaseWithAge
      .mockResolvedValueOnce([
        makeEnvWithAge({ id: 'env-ghost', working_path: '/worktrees/ghost' }),
      ])
      // Re-fetch after ghost cleanup returns empty
      .mockResolvedValueOnce([]);
    mockLstat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' })); // ghost

    const result = await listEnvironments();

    expect(mockMarkDestroyed).toHaveBeenCalledWith('env-ghost');
    expect(result.ghostsReconciled).toBe(1);
    expect(result.totalEnvironments).toBe(0); // re-fetch returned empty
  });

  // Ghosting a row a run can still claim would invalidate its resume handle.
  test('leaves a missing worktree active when a run can still claim it', async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([makeActiveEnv()]);
    const env = makeEnvWithAge({ id: 'env-owned', working_path: '/worktrees/gone' });
    mockListByCodebaseWithAge.mockResolvedValueOnce([env]);
    mockLstat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    holder = {
      reason: 'live_run',
      display: 'run run-abcd is failed',
      runId: 'run-abcdef12',
      runStatus: 'failed',
    };

    const result = await listEnvironments();

    expect(mockMarkDestroyed).not.toHaveBeenCalled();
    expect(result.ghostsReconciled).toBe(0);
    // No re-fetch, and the env stays visible so the operator can act on it.
    expect(mockListByCodebaseWithAge).toHaveBeenCalledTimes(1);
    expect(result.totalEnvironments).toBe(1);
  });

  test('handles filesystem error in reconcileGhosts without crashing', async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([makeActiveEnv()]);
    mockListByCodebaseWithAge.mockResolvedValue([makeEnvWithAge({ id: 'env-err' })]);
    mockLstat.mockRejectedValueOnce(new Error('permission denied'));

    // Should not throw — error is swallowed per the try/catch in reconcileGhosts
    await expect(listEnvironments()).resolves.toBeDefined();
    expect(mockMarkDestroyed).not.toHaveBeenCalled();
  });

  test('returns live environments grouped by codebase', async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([
      makeActiveEnv({ codebase_id: 'cb-1', codebase_repository_url: 'https://github.com/a/b' }),
    ]);
    const env = makeEnvWithAge({ id: 'env-live' });
    mockListByCodebaseWithAge.mockResolvedValueOnce([env]);
    mockLstat.mockResolvedValueOnce(undefined);

    const result = await listEnvironments();

    expect(result.codebases).toHaveLength(1);
    expect(result.codebases[0].codebaseId).toBe('cb-1');
    expect(result.codebases[0].environments).toHaveLength(1);
    expect(result.totalEnvironments).toBe(1);
    expect(result.ghostsReconciled).toBe(0);
  });
});

describe('listWorktreeCodebases', () => {
  beforeEach(() => {
    mockLstat.mockReset();
    mockWithCheckoutRemoval.mockClear();
  });

  // The merged sweep's inventory: a gone repository's records must reach the sweep, which
  // reports them, or releases them only on --release-gone. Nothing here may retire them.
  test('lists a project whose checkout and worktree are both gone without retiring it', async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([
      makeActiveEnv({ codebase_default_cwd: '/gone', working_path: '/gone/.worktrees/feat' }),
    ]);
    mockLstat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));

    expect(await listWorktreeCodebases()).toEqual([
      { codebaseId: 'cb-1', repositoryUrl: 'https://github.com/owner/repo', defaultCwd: '/gone' },
    ]);
    expect(mockWithCheckoutRemoval).not.toHaveBeenCalled();
  });

  test('leaves out a project whose only active records are containers', async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([
      makeActiveEnv({ id: 'env-c', codebase_id: 'cb-containers', provider: 'container' }),
      makeActiveEnv({ id: 'env-w', codebase_id: 'cb-worktrees' }),
    ]);

    expect((await listWorktreeCodebases()).map(codebase => codebase.codebaseId)).toEqual([
      'cb-worktrees',
    ]);
  });
});
