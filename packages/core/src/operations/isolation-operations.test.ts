// @archon-test-isolated
import { setPlatformPolicies } from '../platforms/registry';
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type * as IsolationDb from '../db/isolation-environments';
import type * as Containers from '../services/cleanup/containers';
import type * as MergedSweep from '../services/cleanup/merged-sweep';
import type * as RemoveEnvironment from '../services/cleanup/remove-environment';
import type * as RunLock from '../services/cleanup/run-lock';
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
const mockFindStaleEnvironments = mock<typeof IsolationDb.findStaleEnvironments>(() =>
  Promise.resolve([])
);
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
  findStaleEnvironments: mockFindStaleEnvironments,
  updateStatus: mock(() => Promise.resolve()),
  withCheckoutRemoval: mockWithCheckoutRemoval,
}));

// The sweeps' owners, each judged in its own tests: here only what the sweeps do with them.
const mockCleanupMergedWorktrees = mock<typeof MergedSweep.cleanupMergedWorktrees>();
const mergedSweep = await import('../services/cleanup/merged-sweep');
mock.module('../services/cleanup/merged-sweep', () => ({
  ...mergedSweep,
  cleanupMergedWorktrees: mockCleanupMergedWorktrees,
}));
/** The one reader a sweep builds; every removal check in the sweep must read through it. */
const sweepTipsReader: RunLock.RemoteTipsReader = async () => [];
const freeRemoval: RunLock.RemovalCheck = {
  blocker: null,
  released: null,
  release: { kind: 'stale', staleDays: 7 },
  removeUntouchedCopies: false,
};
const mockCheckRemoval = mock<typeof RunLock.checkRemoval>();
const runLock = await import('../services/cleanup/run-lock');
mock.module('../services/cleanup/run-lock', () => ({
  ...runLock,
  sweepRemoteTips: () => sweepTipsReader,
  checkRemoval: mockCheckRemoval,
}));
const mockRemoveEnvironment = mock<typeof RemoveEnvironment.removeEnvironment>();
const removal = await import('../services/cleanup/remove-environment');
mock.module('../services/cleanup/remove-environment', () => ({
  ...removal,
  removeEnvironment: mockRemoveEnvironment,
}));
const mockReapContainerEnvironments = mock<typeof Containers.reapContainerEnvironments>();
const containers = await import('../services/cleanup/containers');
mock.module('../services/cleanup/containers', () => ({
  ...containers,
  reapContainerEnvironments: mockReapContainerEnvironments,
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
const { listEnvironments, listWorktreeCodebases, sweepMergedCleanup, sweepStaleCleanup } =
  await import('./isolation-operations');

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

type MergedOutcome = Awaited<ReturnType<typeof MergedSweep.cleanupMergedWorktrees>>;

function swept(
  result: Partial<Extract<MergedOutcome, { kind: 'swept' }>['result']> = {}
): MergedOutcome {
  return {
    kind: 'swept',
    result: {
      removed: [],
      skipped: [],
      errors: [],
      releasedFailedRuns: [],
      warnings: [],
      ...result,
    },
  };
}

describe('sweepMergedCleanup', () => {
  beforeEach(() => {
    mockCleanupMergedWorktrees.mockReset();
    mockCleanupMergedWorktrees.mockResolvedValue(swept());
  });

  function codebases(...ids: string[]): void {
    mockListAllActiveWithCodebase.mockResolvedValueOnce(
      ids.map(id => makeActiveEnv({ id: `env-${id}`, codebase_id: id }))
    );
  }

  test('reports a failed project and still sweeps the next one', async () => {
    codebases('broken', 'later');
    mockCleanupMergedWorktrees.mockRejectedValueOnce(new Error('cannot inspect repository'));
    mockCleanupMergedWorktrees.mockResolvedValueOnce(swept({ removed: ['done'] }));

    const { projects, totals } = await sweepMergedCleanup({ releaseGone: false });

    expect(projects.map(project => [project.codebaseId, project.kind])).toEqual([
      ['broken', 'failed'],
      ['later', 'swept'],
    ]);
    expect(projects[0]).toMatchObject({ error: 'cannot inspect repository' });
    expect(mockCleanupMergedWorktrees).toHaveBeenLastCalledWith('later', '/repo', {
      releaseGone: false,
    });
    expect(totals).toEqual({ cleaned: 1, skipped: 0, failed: 1, notChecked: 0 });
  });

  test("counts a gone repository's records as not checked, or by what releasing did", async () => {
    codebases('gone');
    mockCleanupMergedWorktrees.mockResolvedValueOnce({
      kind: 'repository-gone',
      released: false,
      environments: [
        { branchName: 'probe/x', workingPath: '/worktrees/x' },
        { branchName: 'probe/y', workingPath: '/worktrees/y' },
      ],
    });
    expect((await sweepMergedCleanup({})).totals).toEqual({
      cleaned: 0,
      skipped: 0,
      failed: 0,
      notChecked: 2,
    });

    codebases('gone');
    const record = (name: string) => ({ branchName: `gone/${name}`, workingPath: `/w/${name}` });
    mockCleanupMergedWorktrees.mockResolvedValueOnce({
      kind: 'repository-gone',
      released: true,
      releases: [
        { ...record('removed'), kind: 'released', directory: 'removed' },
        { ...record('outside'), kind: 'released', directory: 'kept-outside-base' },
        { ...record('held'), kind: 'held', reason: 'run abc12345 is running; checkout kept' },
        { ...record('refused'), kind: 'refused', reason: "platform 'gone' is not registered" },
        { ...record('failed'), kind: 'failed', error: 'EACCES' },
      ],
    });
    expect((await sweepMergedCleanup({ releaseGone: true })).totals).toEqual({
      cleaned: 2,
      skipped: 2,
      failed: 1,
      notChecked: 0,
    });
    expect(mockCleanupMergedWorktrees).toHaveBeenLastCalledWith('gone', '/repo', {
      releaseGone: true,
    });
  });

  test("names a project's remote without its credential", async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([
      makeActiveEnv({ codebase_repository_url: 'https://user:synthetic-secret@git.example/a/b' }),
    ]);
    const [project] = (await sweepMergedCleanup({})).projects;
    expect(project?.repositoryUrl).toBe('https://***@git.example/a/b');
  });
});

describe('sweepStaleCleanup', () => {
  const stale = makeActiveEnv({ id: 'env-stale', branch_name: 'stale-branch' });

  beforeEach(() => {
    mockListAllActiveWithCodebase.mockResolvedValue([]);
    mockFindStaleEnvironments.mockReset();
    mockFindStaleEnvironments.mockResolvedValue([stale]);
    mockCheckRemoval.mockReset();
    mockCheckRemoval.mockResolvedValue(freeRemoval);
    mockRemoveEnvironment.mockReset();
    mockRemoveEnvironment.mockResolvedValue({
      outcome: { kind: 'removed' },
      worktreeRemoved: true,
      branchDeleted: true,
      warnings: [],
    });
    mockReapContainerEnvironments.mockReset();
    mockReapContainerEnvironments.mockResolvedValue({ removed: [], skipped: [], errors: [] });
  });

  test('decides each worktree against the days it swept with, and reaps containers by them', async () => {
    mockFindStaleEnvironments.mockResolvedValueOnce([
      stale,
      makeActiveEnv({ id: 'env-container', provider: 'container' }),
    ]);

    const result = await sweepStaleCleanup(3);

    expect(mockFindStaleEnvironments).toHaveBeenCalledWith(3);
    expect(mockCheckRemoval).toHaveBeenCalledTimes(1);
    expect(mockCheckRemoval).toHaveBeenCalledWith(stale, '/repo', {
      kind: 'stale',
      staleDays: 3,
      remoteTips: sweepTipsReader,
    });
    expect(mockRemoveEnvironment).toHaveBeenCalledWith(stale, { release: freeRemoval.release });
    expect(mockReapContainerEnvironments).toHaveBeenCalledWith(3);
    expect(result.worktrees).toMatchObject({ cleaned: 1, skipped: 0, failed: 0 });
  });

  test('keeps a worktree the check blocks, or the removal claim refuses or holds', async () => {
    mockFindStaleEnvironments.mockResolvedValueOnce([stale, stale]);
    mockCheckRemoval.mockResolvedValueOnce({
      blocker: { reason: 'uncommitted_changes', display: 'has uncommitted changes' },
    });
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: { kind: 'refused', reason: 'has uncommitted changes' },
      worktreeRemoved: false,
      branchDeleted: false,
      warnings: [],
    });

    const { worktrees } = await sweepStaleCleanup(7);

    expect(mockRemoveEnvironment).toHaveBeenCalledTimes(1);
    expect(worktrees.environments.map(env => [env.outcome, 'reason' in env && env.reason])).toEqual(
      [
        ['skipped', 'has uncommitted changes'],
        ['skipped', 'has uncommitted changes'],
      ]
    );
    expect(worktrees).toMatchObject({ cleaned: 0, skipped: 2, failed: 0 });
  });

  test('reports a failed check or an incomplete removal and goes on to the next', async () => {
    mockFindStaleEnvironments.mockResolvedValueOnce([stale, stale, stale]);
    mockCheckRemoval.mockRejectedValueOnce(new Error('rev-list failed'));
    mockRemoveEnvironment.mockResolvedValueOnce({
      outcome: {
        kind: 'incomplete',
        reason: 'filesystem removal incomplete; environment remains active',
      },
      worktreeRemoved: false,
      branchDeleted: false,
      warnings: ['Retained directory'],
    });

    const { worktrees } = await sweepStaleCleanup(7);

    expect(worktrees.environments).toMatchObject([
      { outcome: 'failed', reason: 'rev-list failed' },
      {
        outcome: 'failed',
        reason: 'filesystem removal incomplete; environment remains active',
        warnings: ['Retained directory'],
      },
      { outcome: 'cleaned' },
    ]);
    expect(worktrees).toMatchObject({ cleaned: 1, skipped: 0, failed: 2 });
    expect(mockReapContainerEnvironments).toHaveBeenCalled();
  });

  test('names the failed run whose lock the age released', async () => {
    mockCheckRemoval.mockResolvedValueOnce({
      ...freeRemoval,
      released: { runId: 'run-failed-1', reason: 'stale' },
    });
    const [env] = (await sweepStaleCleanup(7)).worktrees.environments;
    expect(env).toMatchObject({
      outcome: 'cleaned',
      released: { runId: 'run-failed-1', reason: 'stale' },
    });
  });

  test('reports what the listing before it reconciled and kept for its platform', async () => {
    mockListAllActiveWithCodebase.mockResolvedValueOnce([makeActiveEnv()]);
    mockListByCodebaseWithAge.mockResolvedValueOnce([
      makeEnvWithAge({ branch_name: 'orphaned', created_by_platform: 'removed-chat' }),
    ]);
    mockFindStaleEnvironments.mockResolvedValueOnce([]);

    const { reconciliation } = await sweepStaleCleanup(7);

    expect(reconciliation.unknownPlatform).toEqual([
      { branchName: 'orphaned', reason: expect.stringContaining("platform 'removed-chat'") },
    ]);
  });
});
